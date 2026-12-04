package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/util/validation"
)

const (
	fleetCreationAnnotation = "console.modelsphere.dev/fleet-creation"
	fleetCreatorAnnotation  = "fleet.modelsphere.dev/created-by"
)

type fleetMemberInput struct {
	Name      string `json:"name"`
	Namespace string `json:"namespace"`
	Release   string `json:"release"`
}

type fleetRequest struct {
	Name      string             `json:"name"`
	ModelName string             `json:"modelName"`
	Members   []fleetMemberInput `json:"members"`
}

type fleetCreateRequest struct {
	fleetRequest
	OperationID         *string `json:"operationId,omitempty"`
	ManagedNamespaceUID string  `json:"managedNamespaceUID,omitempty"`
}

type fleetCreation struct {
	ManagedNamespaceUID string       `json:"managedNamespaceUID,omitempty"`
	NamespaceClaim      string       `json:"namespaceClaim,omitempty"`
	OperationID         string       `json:"operationId,omitempty"`
	Request             fleetRequest `json:"request"`
}

type fleetError struct {
	Status  int    `json:"-"`
	Message string `json:"error"`
	Code    string `json:"code"`
	Member  string `json:"member,omitempty"`
}

func (e *fleetError) Error() string { return e.Message }

func fleetFailure(status int, code, message string) *fleetError {
	return &fleetError{Status: status, Code: code, Message: message}
}

func writeFleetError(w http.ResponseWriter, err error) {
	var failure *fleetError
	if !errors.As(err, &failure) {
		failure = fleetFailure(http.StatusInternalServerError, "InternalError", "could not process inference fleet")
	}
	writeJSON(w, failure.Status, failure)
}

func (s *Server) mountInferenceFleets(mux *http.ServeMux) {
	for _, path := range []string{"/api/inference-fleets", "/api/inference-fleets/{$}"} {
		mux.HandleFunc("GET "+path, s.handleListInferenceFleets)
		mux.HandleFunc("POST "+path, s.handleCreateInferenceFleet)
	}
	mux.HandleFunc("POST /api/inference-fleets/validate-name", s.handleValidateFleetName)
	mux.HandleFunc("POST /api/inference-fleets/prepare-namespace", s.handlePrepareFleetNamespace)
	mux.HandleFunc("GET /api/inference-fleets/{namespace}/{name}", s.handleGetInferenceFleet)
	mux.HandleFunc("PATCH /api/inference-fleets/{namespace}/{name}/withdraw", s.handleWithdrawInferenceFleet)
	mux.HandleFunc("GET /api/inference-fleets/{namespace}/{name}/shutdown", s.handleFleetShutdown)
	mux.HandleFunc("PATCH /api/inference-fleets/{namespace}/{name}/shutdown", s.handleStartFleetShutdown)
	mux.HandleFunc("GET /api/inference-fleets/{namespace}/{name}/deletion", s.handleFleetDeletion)
	mux.HandleFunc("DELETE /api/inference-fleets/{namespace}/{name}/deletion", s.handleStartFleetDeletion)
	mux.HandleFunc("GET /api/inference-fleets/{namespace}/{name}/startup", s.handleFleetStartup)
	mux.HandleFunc("PATCH /api/inference-fleets/{namespace}/{name}/startup", s.handleStartFleetStartup)
	mux.HandleFunc("GET "+fleetTargetsPath, s.handleFleetTargets)
	mux.HandleFunc(fleetTargetsPath+"/{target}/deploy/{path...}", s.handleFleetSwissProxy)
}

func (s *Server) handleListInferenceFleets(w http.ResponseWriter, r *http.Request) {
	if !s.authorize(w, r, "list", "modelfleets", "") {
		return
	}
	scope, kube, ok := s.requestFleetScope(w, r)
	if !ok {
		return
	}
	cfg := &scope.config
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	objects, err := kube.ListModelFleets(ctx, cfg.Namespace)
	if err != nil {
		writeFleetError(w, fleetClusterError(err))
		return
	}
	items := make([]map[string]any, 0, len(objects))
	shutdowns := s.fleetShutdownViews(ctx, scope)
	for i := range objects {
		obj := &objects[i]
		view := fleetView(obj)
		if operation, found := shutdowns[string(obj.GetUID())]; found && operation.visibleFor(obj) {
			if operation.Deleting {
				view["deletion"] = operation.fleetShutdownView
			} else {
				view["shutdown"] = operation.fleetShutdownView
			}
		} else if result := readFleetShutdownSummary(obj); result != nil {
			view["shutdown"] = result
		}
		shutdowns[string(obj.GetUID())].addStartupView(view, obj)
		items = append(items, view)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"namespace": cfg.Namespace, "items": items})
}

func (s *Server) handleGetInferenceFleet(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !s.authorize(w, r, "get", "modelfleets", name) {
		return
	}
	scope, kube, ok := s.requestFleetScope(w, r)
	if !ok {
		return
	}
	cfg := &scope.config
	if r.PathValue("namespace") != cfg.Namespace || len(validation.IsDNS1123Subdomain(name)) != 0 {
		writeFleetError(w, fleetFailure(http.StatusNotFound, "FleetNotFound", "inference fleet not found"))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	obj, err := kube.GetModelFleet(ctx, cfg.Namespace, name)
	if apierrors.IsNotFound(err) {
		// A resource-level 404 means the CRD is unavailable, not an absent Fleet.
		if _, listErr := kube.ListModelFleets(ctx, cfg.Namespace); listErr != nil {
			err = listErr
		} else {
			writeFleetError(w, fleetFailure(http.StatusNotFound, "FleetNotFound", "inference fleet not found"))
			return
		}
	}
	if err != nil {
		writeFleetError(w, fleetClusterError(err))
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	view := fleetView(obj)
	if result := readFleetShutdownSummary(obj); result != nil {
		view["shutdown"] = result
	}
	if s.fleetShutdown != nil {
		record, err := s.fleetShutdown.get(ctx, scope.id, string(obj.GetUID()))
		if err == nil && record != nil {
			if record.Operation.visibleFor(obj) {
				if record.Operation.Deleting {
					delete(view, "shutdown")
					view["deletion"] = record.Operation.fleetShutdownView
				} else {
					view["shutdown"] = record.Operation.fleetShutdownView
				}
			}
			record.Operation.addStartupView(view, obj)
		}
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleCreateInferenceFleet(w http.ResponseWriter, r *http.Request) {
	if !s.authorize(w, r, "create", "modelfleets", "") {
		return
	}
	scope, kube, ok := s.requestFleetScope(w, r)
	if !ok {
		return
	}
	cfg := &scope.config
	if cfg.SwissBackend == "" {
		writeFleetError(w, fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "inferenceFleets.swissBackend is required for creation"))
		return
	}
	if (!s.multiFleetTargets() && !s.authorize(w, r, "get", backendResource, cfg.SwissBackend)) ||
		(s.multiFleetTargets() && !s.authorize(w, r, "create", backendResource, cfg.SwissBackend)) {
		return
	}
	var input fleetCreateRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "invalid fleet request: "+err.Error()))
		return
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "request must contain one JSON object"))
		return
	}
	if err := validateFleetInput(input); err != nil {
		writeFleetError(w, err)
		return
	}
	if protectedFleetNamespace(scope, input.Name) {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "service name is reserved"))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	existing, err := kube.ListModelFleets(ctx, cfg.Namespace)
	if err != nil {
		writeFleetError(w, fleetClusterError(err))
		return
	}
	for _, obj := range existing {
		if obj.GetName() == input.Name {
			writeFleetError(w, fleetFailure(http.StatusConflict, "FleetAlreadyExists", "inference fleet already exists"))
			return
		}
	}
	client, err := s.newFleetSwissClient(ctx, r, cfg)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	if s.multiFleetTargets() {
		if err := client.verifyCluster(ctx, kube); err != nil {
			writeFleetError(w, err)
			return
		}
	}
	gateway, profile, err := client.gateway(ctx, cfg)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	for _, obj := range existing {
		model, _, _ := unstructured.NestedString(obj.Object, "spec", "modelName")
		if model == "" {
			model = obj.GetName()
		}
		gatewayNS, _, _ := unstructured.NestedString(obj.Object, "spec", "gateway", "namespace")
		if gatewayNS == "" {
			gatewayNS = "higress-system"
		}
		if model == input.ModelName && gatewayNS == cfg.Gateway.Namespace {
			writeFleetError(w, fleetFailure(http.StatusConflict, "ModelNameConflict", "another inference fleet uses this model name on the gateway"))
			return
		}
	}
	members := make([]any, 0, len(input.Members))
	routes := map[string]bool{}
	for _, member := range input.Members {
		resolved, ref, err := client.member(ctx, cfg.Namespace, input.ModelName, member, profile)
		if err != nil {
			var failure *fleetError
			if errors.As(err, &failure) {
				failure.Member = member.Name
			}
			writeFleetError(w, err)
			return
		}
		if input.ManagedNamespaceUID != "" && !strings.HasPrefix(ref, input.Name+"/") {
			writeFleetError(w, &fleetError{Status: http.StatusConflict, Code: "NamespaceConflict", Message: "member ModelRoute is outside the managed namespace", Member: member.Name})
			return
		}
		if routes[ref] {
			writeFleetError(w, &fleetError{Status: http.StatusBadRequest, Code: "InvalidRequest", Message: "members must reference different ModelRoutes", Member: member.Name})
			return
		}
		routes[ref] = true
		members = append(members, resolved)
	}
	operationID := ""
	if input.OperationID != nil {
		operationID = *input.OperationID
	}
	creator := identityFrom(r.Context()).Name
	record := fleetCreation{OperationID: operationID, Request: input.fleetRequest}
	if input.ManagedNamespaceUID != "" {
		if !s.authorize(w, r, "create", backendResource, cfg.SwissBackend) {
			return
		}
		if err := captureFleetNamespace(ctx, kube, scope, creator, input.ManagedNamespaceUID, &record); err != nil {
			writeFleetError(w, err)
			return
		}
	}
	creation, err := json.Marshal(record)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	obj := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "routing.modelsphere.dev/v1alpha1", "kind": "ModelFleet",
		"metadata": map[string]any{"name": input.Name, "namespace": cfg.Namespace, "annotations": map[string]any{fleetCreationAnnotation: string(creation), fleetCreatorAnnotation: creator}},
		"spec":     map[string]any{"modelName": input.ModelName, "gateway": gateway, "members": members},
	}}
	created, err := kube.CreateModelFleet(ctx, cfg.Namespace, obj)
	if err != nil {
		writeFleetError(w, fleetClusterError(err))
		return
	}
	location := url.URL{Path: "/api/inference-fleets/" + cfg.Namespace + "/" + input.Name}
	if scope.explicit {
		location.RawQuery = url.Values{"target": {scope.id}}.Encode()
	}
	w.Header().Set("Location", location.String())
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusCreated, fleetView(created))
}

func validateFleetInput(input fleetCreateRequest) error {
	invalid := func(message string) error { return fleetFailure(http.StatusBadRequest, "InvalidRequest", message) }
	if !validFleetServiceName(input.Name) {
		return invalid(fleetServiceNameRule)
	}
	if strings.TrimSpace(input.ModelName) == "" || utf8.RuneCountInString(input.ModelName) > 200 {
		return invalid("modelName must contain 1 to 200 characters and cannot be blank")
	}
	if input.OperationID != nil && (*input.OperationID == "" || utf8.RuneCountInString(*input.OperationID) > 128) {
		return invalid("operationId must contain 1 to 128 characters when provided")
	}
	if len(input.Members) < 1 || len(input.Members) > 32 {
		return invalid("members must contain 1 to 32 entries")
	}
	names, releases := map[string]bool{}, map[string]bool{}
	for _, member := range input.Members {
		if len(validation.IsDNS1123Label(member.Name)) != 0 || len(validation.IsDNS1123Label(member.Namespace)) != 0 || len(validation.IsDNS1123Subdomain(member.Release)) != 0 || len(member.Release) > 53 {
			return invalid(fmt.Sprintf("member %q needs a valid name, namespace and Helm release name", member.Name))
		}
		ref := member.Namespace + "/" + member.Release
		if names[member.Name] || releases[ref] {
			return invalid("member names and release references must be unique")
		}
		names[member.Name], releases[ref] = true, true
	}
	return nil
}

func fleetView(obj *unstructured.Unstructured) map[string]any {
	view := map[string]any{}
	fields := map[string][]string{
		"metadata": {"name", "namespace", "uid", "generation", "creationTimestamp"},
		"spec":     {"modelName", "members"},
		"status":   {"endpoint", "observedGeneration", "conditions", "totalCapacity", "members"},
	}
	for section, names := range fields {
		values := map[string]any{}
		for _, name := range names {
			if value, found, err := unstructured.NestedFieldCopy(obj.Object, section, name); err == nil && found {
				values[name] = value
			}
		}
		if len(values) != 0 {
			view[section] = values
		}
	}
	if record := fleetCreationRecord(obj); record != nil {
		view["creation"] = record
	}
	return view
}

func fleetCreationRecord(obj *unstructured.Unstructured) *fleetCreation {
	var record fleetCreation
	if raw := obj.GetAnnotations()[fleetCreationAnnotation]; raw != "" && json.Unmarshal([]byte(raw), &record) == nil && record.Request.Name == obj.GetName() && len(record.Request.Members) != 0 {
		return &record
	}
	return nil
}

func fleetClusterError(err error) error {
	switch {
	case apierrors.IsAlreadyExists(err):
		return fleetFailure(http.StatusConflict, "FleetAlreadyExists", "inference fleet already exists")
	case apierrors.IsNotFound(err):
		return fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "ModelFleet API or configured namespace is unavailable")
	case apierrors.IsForbidden(err):
		return fleetFailure(http.StatusBadGateway, "ClusterAccessDenied", "Console ServiceAccount lacks ModelFleet access in the configured namespace")
	case apierrors.IsInvalid(err):
		return fleetFailure(http.StatusBadRequest, "InvalidRequest", err.Error())
	default:
		return fleetFailure(http.StatusBadGateway, "UpstreamError", "Kubernetes ModelFleet request failed")
	}
}
