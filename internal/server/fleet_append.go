package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/memberaccess"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/util/validation"
)

func fleetAllSpecMembersDisabled(obj *unstructured.Unstructured) bool {
	members, found, err := unstructured.NestedSlice(obj.Object, "spec", "members")
	if err != nil || !found || len(members) == 0 {
		return false
	}
	for _, item := range members {
		member, ok := item.(map[string]any)
		if !ok {
			return false
		}
		disabled, _, err := unstructured.NestedBool(member, "disabled")
		if err != nil || !disabled {
			return false
		}
	}
	return true
}

// Block member appends while the Fleet is deleting, shutting down, starting up, or stopped
// so lifecycle snapshots and pre-shutdown restart state remain intact.
func (s *Server) fleetAppendAvailable(ctx context.Context, scope fleetScope, obj *unstructured.Unstructured) error {
	if obj.GetDeletionTimestamp() != nil {
		return fleetFailure(http.StatusConflict, "FleetDeleting", "inference fleet is being deleted")
	}
	if s.fleetShutdown != nil {
		record, err := s.fleetShutdown.get(ctx, scope.id, string(obj.GetUID()))
		if err != nil && !apierrors.IsNotFound(err) {
			s.log.Warn("fleet shutdown storage unavailable during append check", "error", err)
			return fleetFailure(http.StatusServiceUnavailable, "FleetShutdownUnavailable", "could not access fleet shutdown progress")
		}
		if err == nil && record != nil {
			op := record.Operation
			if op.Deleting && op.visibleFor(obj) {
				return fleetFailure(http.StatusConflict, "FleetDeleting", "inference fleet is being deleted")
			}
			if op.Startup != nil && op.Startup.Phase != startupCompleted {
				return fleetFailure(http.StatusConflict, "FleetStartupInProgress", "inference fleet is starting up; wait until startup completes before adding members")
			}
			if !op.Deleting && op.visibleFor(obj) {
				if op.Phase == shutdownCompleted {
					return fleetFailure(http.StatusConflict, "FleetStopped", "inference fleet is stopped; start it before adding members")
				}
				return fleetFailure(http.StatusConflict, "FleetShuttingDown", "inference fleet is shutting down")
			}
		}
	}
	if readFleetShutdownSummary(obj) != nil || fleetAllSpecMembersDisabled(obj) {
		return fleetFailure(http.StatusConflict, "FleetStopped", "inference fleet is stopped; start it before adding members")
	}
	return nil
}

func (s *Server) handleAppendInferenceFleetMembers(w http.ResponseWriter, r *http.Request) {
	scope, kube, ok := s.requestFleetScope(w, r)
	if !ok {
		return
	}
	cfg := &scope.config
	name := r.PathValue("name")
	if r.PathValue("namespace") != cfg.Namespace || len(validation.IsDNS1123Subdomain(name)) != 0 {
		writeFleetError(w, fleetFailure(http.StatusNotFound, "FleetNotFound", "inference fleet not found"))
		return
	}
	var input struct {
		ModelName   *string            `json:"modelName,omitempty"`
		OperationID *string            `json:"operationId,omitempty"`
		ExpectedUID *string            `json:"expectedUid,omitempty"`
		Members     []fleetMemberInput `json:"members"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "request must contain one valid JSON object"))
		return
	}
	if input.ExpectedUID != nil && (strings.TrimSpace(*input.ExpectedUID) == "" || len(*input.ExpectedUID) > 128) {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "expectedUid must be a non-empty string up to 128 characters"))
		return
	}
	// Use the same member and operation boundary validation as creation. The path
	// identifies this Fleet, which can also have a historical non-service name.
	check := fleetCreateRequest{fleetRequest: fleetRequest{Name: "append", ModelName: "append", Members: input.Members}, OperationID: input.OperationID}
	if err := validateFleetInput(check); err != nil {
		writeFleetError(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	obj, err := kube.GetModelFleet(ctx, cfg.Namespace, name)
	if apierrors.IsNotFound(err) {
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
	if input.ExpectedUID != nil && string(obj.GetUID()) != *input.ExpectedUID {
		writeFleetError(w, fleetFailure(http.StatusConflict, "FleetChanged", "inference fleet was replaced; reload and retry"))
		return
	}
	if err := s.fleetAppendAvailable(ctx, scope, obj); err != nil {
		writeFleetError(w, err)
		return
	}
	record := fleetCreationRecord(obj)
	if input.OperationID != nil && record != nil {
		for _, previous := range record.Appends {
			if previous.OperationID == *input.OperationID {
				if !slices.Equal(previous.Members, input.Members) {
					writeFleetError(w, fleetFailure(http.StatusConflict, "OperationConflict", "append operation ID was already used with different members"))
					return
				}
				w.Header().Set("Cache-Control", "no-store")
				writeJSON(w, http.StatusOK, fleetView(obj))
				return
			}
		}
	}
	model, _, _ := unstructured.NestedString(obj.Object, "spec", "modelName")
	if model == "" {
		model = obj.GetName()
	}
	if input.ModelName != nil && *input.ModelName != model {
		writeFleetError(w, fleetFailure(http.StatusUnprocessableEntity, "ModelNameMismatch", "modelName differs from the inference fleet"))
		return
	}
	gatewayNS, _, _ := unstructured.NestedString(obj.Object, "spec", "gateway", "namespace")
	if gatewayNS == "" {
		gatewayNS = "higress-system"
	}
	if gatewayNS != cfg.Gateway.Namespace {
		writeFleetError(w, fleetFailure(http.StatusUnprocessableEntity, "GatewayMismatch", "inference fleet uses a different gateway namespace"))
		return
	}
	existing, _, _ := unstructured.NestedSlice(obj.Object, "spec", "members")
	if len(existing)+len(input.Members) > 32 {
		writeFleetError(w, fleetFailure(http.StatusConflict, "FleetMemberLimitReached", "inference fleet cannot contain more than 32 members"))
		return
	}
	names, routes, releases := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for _, raw := range existing {
		member, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		memberName, _, _ := unstructured.NestedString(member, "name")
		names[memberName] = true
		ref, _, _ := unstructured.NestedString(member, "backend", "modelRouteRef")
		if ns, route, err := fleetReference(ref, cfg.Namespace); err == nil {
			routes[ns+"/"+route] = true
		}
	}
	if record != nil {
		for _, member := range record.Request.Members {
			releases[member.Namespace+"/"+member.Release] = true
		}
	}
	for _, member := range input.Members {
		if names[member.Name] || releases[member.Namespace+"/"+member.Release] {
			writeFleetError(w, &fleetError{Status: http.StatusConflict, Code: "MemberAlreadyExists", Message: "member name or release already belongs to the inference fleet", Member: member.Name})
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
	_, profile, err := client.gateway(ctx, cfg)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	checkedNamespaces := map[string]bool{}
	for _, member := range input.Members {
		if checkedNamespaces[member.Namespace] {
			continue
		}
		ready, err := fleetMemberAccessReady(ctx, kube, member.Namespace, cfg.MemberAccess, memberAccessOperate)
		if err != nil {
			writeFleetError(w, err)
			return
		}
		if !ready {
			writeFleetError(w, fleetFailure(http.StatusConflict, "NamespaceUnmanaged", "service namespace exists but is not managed by the inference fleet plugin"))
			return
		}
		checkedNamespaces[member.Namespace] = true
	}
	members := make([]any, 0, len(input.Members))
	for _, member := range input.Members {
		resolved, ref, err := client.member(ctx, cfg.Namespace, model, member, profile)
		if err != nil {
			var failure *fleetError
			if errors.As(err, &failure) {
				failure.Member = member.Name
			}
			writeFleetError(w, err)
			return
		}
		if routes[ref] {
			writeFleetError(w, &fleetError{Status: http.StatusConflict, Code: "MemberAlreadyExists", Message: "member ModelRoute already belongs to the inference fleet", Member: member.Name})
			return
		}
		routes[ref] = true
		members = append(members, resolved)
	}
	if record == nil {
		record = &fleetCreation{Request: fleetRequest{Name: obj.GetName(), ModelName: model}}
	}
	if record.NamespaceClaim == "" && input.OperationID != nil && !protectedFleetNamespace(scope, obj.GetName()) &&
		slices.ContainsFunc(input.Members, func(member fleetMemberInput) bool { return member.Namespace == obj.GetName() }) {
		claim := fleetNamespaceClaim(scope, identityFrom(ctx).Name, obj.GetName(), *input.OperationID)
		if ns, nsErr := kube.Dynamic().Resource(fleetNamespacesGVR).Get(ctx, obj.GetName(), metav1.GetOptions{}); nsErr == nil &&
			ns.GetDeletionTimestamp() == nil && ns.GetLabels()[managedByLabel] == namespaceManager &&
			ns.GetAnnotations()[namespaceClaimAnnotation] == claim &&
			(cfg.MemberAccess == nil || !cfg.MemberAccess.Automatic ||
				ns.GetAnnotations()[memberaccess.OwnerAnnotation] == "" ||
				ns.GetAnnotations()[memberaccess.OwnerAnnotation] == cfg.MemberAccess.Owner()) {
			record.NamespaceClaim = claim
		}
	}
	record.Request.Members = append(record.Request.Members, input.Members...)
	if input.OperationID != nil {
		record.Appends = append(record.Appends, fleetAppendRecord{OperationID: *input.OperationID, Members: input.Members})
	}
	creation, err := json.Marshal(record)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	updated, err := kube.AppendModelFleetMembers(ctx, obj, members, string(creation))
	if apierrors.IsConflict(err) || apierrors.IsInvalid(err) {
		writeFleetError(w, fleetFailure(http.StatusConflict, "FleetChanged", "inference fleet changed concurrently; retry"))
		return
	}
	if err != nil {
		writeFleetError(w, fleetClusterError(err))
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, fleetView(updated))
}
