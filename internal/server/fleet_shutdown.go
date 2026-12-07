package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/util/uuid"
	"k8s.io/apimachinery/pkg/util/validation"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
)

const (
	shutdownPending               = "pending"
	shutdownWithdrawing           = "withdrawing"
	shutdownScaling               = "scaling"
	shutdownVerifying             = "verifying"
	shutdownCompleted             = "completed"
	shutdownBlocked               = "blocked"
	shutdownStopped               = "stopped"
	fleetShutdownResultAnnotation = "console.modelsphere.dev/last-fleet-shutdown"
)

type fleetShutdownGateway struct {
	State   string `json:"state"`
	Message string `json:"message,omitempty"`
}

type fleetShutdownMemberView struct {
	fleetMemberInput
	Phase  string                 `json:"phase"`
	Error  string                 `json:"error,omitempty"`
	Engine *fleetShutdownWorkload `json:"engine,omitempty"`
	Cart   *fleetShutdownWorkload `json:"cart,omitempty"`
}

type fleetShutdownView struct {
	ID          string                    `json:"id"`
	FleetUID    string                    `json:"fleetUID"`
	Phase       string                    `json:"phase"`
	Message     string                    `json:"message,omitempty"`
	UpdatedAt   time.Time                 `json:"updatedAt"`
	CompletedAt time.Time                 `json:"completedAt,omitzero"`
	Gateway     fleetShutdownGateway      `json:"gateway"`
	Members     []fleetShutdownMemberView `json:"members"`
}

type fleetShutdownAttempt struct {
	Note         string    `json:"note"`
	Revision     int       `json:"revision"`
	StartedAt    time.Time `json:"startedAt"`
	Acknowledged bool      `json:"acknowledged,omitempty"`
	Error        string    `json:"error,omitempty"`
}

type fleetShutdownMemberState struct {
	Route             string               `json:"route"`
	RouteUID          string               `json:"routeUID,omitempty"`
	ReleaseUID        string               `json:"releaseUID,omitempty"`
	HelmSecretUID     string               `json:"helmSecretUID,omitempty"`
	Backend           string               `json:"backend,omitempty"`
	StartRevision     int                  `json:"startRevision,omitempty"`
	StartPlan         string               `json:"startPlan,omitempty"`
	StopPlan          string               `json:"stopPlan,omitempty"`
	Attempt           fleetShutdownAttempt `json:"attempt,omitzero"`
	VerifiedRevision  int                  `json:"verifiedRevision,omitempty"`
	DeleteSelectors   []string             `json:"deleteSelectors,omitempty"`
	CartLease         fleetCartLease       `json:"cartLease,omitzero"`
	DeleteRequestedAt time.Time            `json:"deleteRequestedAt,omitzero"`
	Retry             bool                 `json:"retry,omitempty"`
	VerifiedFrom      time.Time            `json:"verifiedFrom,omitzero"`
}

type fleetShutdownOperation struct {
	fleetShutdownView
	TargetID                string                     `json:"targetID"`
	ClusterUID              string                     `json:"clusterUID"`
	Namespace               string                     `json:"namespace"`
	FleetName               string                     `json:"fleetName"`
	Model                   string                     `json:"model"`
	Actor                   string                     `json:"actor"`
	SpecHash                string                     `json:"specHash"`
	StartGeneration         int64                      `json:"startGeneration"`
	WithdrawGeneration      int64                      `json:"withdrawGeneration,omitempty"`
	WithdrawalStarted       time.Time                  `json:"withdrawalStarted,omitzero"`
	Prepared                bool                       `json:"prepared,omitempty"`
	EnabledMembers          []string                   `json:"enabledMembers"`
	MemberStates            []fleetShutdownMemberState `json:"memberStates"`
	Deleting                bool                       `json:"deleting,omitempty"`
	DeleteAfter             time.Time                  `json:"deleteAfter,omitzero"`
	NamespaceCleanupStarted time.Time                  `json:"namespaceCleanupStarted,omitzero"`
	NamespaceCleanupResult  string                     `json:"namespaceCleanupResult,omitempty"`
	Startup                 *fleetStartupOperation     `json:"startup,omitempty"`
}

type fleetShutdownSummary struct {
	Generation int64             `json:"generation"`
	Result     fleetShutdownView `json:"result"`
}

func readFleetShutdownSummary(obj *unstructured.Unstructured) *fleetShutdownView {
	var summary fleetShutdownSummary
	raw := obj.GetAnnotations()[fleetShutdownResultAnnotation]
	if raw == "" || json.Unmarshal([]byte(raw), &summary) != nil || summary.Generation != obj.GetGeneration() ||
		summary.Result.Phase != shutdownCompleted || summary.Result.FleetUID != string(obj.GetUID()) || !fleetMembersDisabled(obj) {
		return nil
	}
	return &summary.Result
}

func (op fleetShutdownOperation) copy() fleetShutdownOperation {
	op.Members = slices.Clone(op.Members)
	op.MemberStates = slices.Clone(op.MemberStates)
	if op.Startup != nil {
		startup := *op.Startup
		startup.Members = slices.Clone(startup.Members)
		startup.MemberStates = slices.Clone(startup.MemberStates)
		op.Startup = &startup
	}
	return op
}

func (op fleetShutdownOperation) visibleFor(obj *unstructured.Unstructured) bool {
	if op.FleetUID != string(obj.GetUID()) {
		return false
	}
	return op.Phase != shutdownCompleted || op.WithdrawGeneration == obj.GetGeneration()
}

func (op *fleetShutdownOperation) resume(now time.Time) {
	op.Message = ""
	switch {
	case !op.Prepared:
		op.Phase = shutdownPending
	case op.WithdrawGeneration == 0 || op.Gateway.State != "withdrawn":
		op.Phase = shutdownWithdrawing
	default:
		op.Phase = shutdownScaling
	}
	if !op.WithdrawalStarted.IsZero() {
		op.WithdrawalStarted = now
	}
	for i := range op.Members {
		if op.Members[i].Phase == shutdownBlocked {
			op.Members[i].Phase, op.Members[i].Error = shutdownPending, ""
			state := &op.MemberStates[i]
			state.Retry = state.Attempt.Note != ""
			state.VerifiedFrom = time.Time{}
		}
	}
	op.UpdatedAt = now
}

func (s *Server) fleetShutdownViews(ctx context.Context, scope fleetScope) map[string]fleetShutdownOperation {
	if s.fleetShutdown == nil {
		return nil
	}
	records, _ := s.fleetShutdown.list(ctx)
	views := make(map[string]fleetShutdownOperation)
	for _, record := range records {
		op := record.Operation
		if op.TargetID == scope.id && op.Namespace == scope.config.Namespace {
			views[op.FleetUID] = op
		}
	}
	return views
}

func (s *Server) fleetShutdownTarget(w http.ResponseWriter, r *http.Request, requireWrite bool) (fleetScope, *cluster.Kube, *unstructured.Unstructured) {
	name := r.PathValue("name")
	if !s.authorize(w, r, "get", "modelfleets", name) || requireWrite && !s.authorize(w, r, "update", "modelfleets", name) {
		return fleetScope{}, nil, nil
	}
	scope, kube, ok := s.requestFleetScope(w, r)
	if !ok {
		return fleetScope{}, nil, nil
	}
	if r.PathValue("namespace") != scope.config.Namespace || len(validation.IsDNS1123Subdomain(name)) != 0 {
		writeFleetError(w, fleetFailure(http.StatusNotFound, "FleetNotFound", "inference fleet not found"))
		return fleetScope{}, nil, nil
	}
	if requireWrite && s.fleetShutdown == nil {
		writeFleetError(w, fleetFailure(http.StatusServiceUnavailable, "FleetShutdownUnavailable", "server-side fleet shutdown is not enabled"))
		return fleetScope{}, nil, nil
	}
	if requireWrite {
		backend, configured := s.fleetSwissBackend(scope.config.SwissBackend)
		if !configured {
			writeFleetError(w, fleetFailure(http.StatusServiceUnavailable, "FleetShutdownUnavailable", "the Fleet needs a configured Swiss backend"))
			return fleetScope{}, nil, nil
		}
		if (!s.multiFleetTargets() && !s.authorize(w, r, "get", backendResource, backend.Name)) || !s.authorize(w, r, "create", backendResource, backend.Name) {
			return fleetScope{}, nil, nil
		}
		if backend.APIKey() == "" {
			writeFleetError(w, fleetFailure(http.StatusServiceUnavailable, "FleetShutdownUnavailable", "the Swiss backend needs a server credential for shutdown"))
			return fleetScope{}, nil, nil
		}
	}
	obj, err := kube.GetModelFleet(r.Context(), scope.config.Namespace, name)
	if apierrors.IsNotFound(err) {
		writeFleetError(w, fleetFailure(http.StatusNotFound, "FleetNotFound", "inference fleet not found"))
		return fleetScope{}, nil, nil
	}
	if err != nil {
		writeFleetError(w, fleetClusterError(err))
		return fleetScope{}, nil, nil
	}
	return scope, kube, obj
}

func (s *Server) handleFleetShutdown(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	scope, _, obj := s.fleetShutdownTarget(w, r.WithContext(ctx), false)
	if obj == nil {
		return
	}
	var record *fleetShutdownRecord
	var err error
	if s.fleetShutdown != nil {
		record, err = s.fleetShutdown.get(ctx, scope.id, string(obj.GetUID()))
	}
	switch {
	case apierrors.IsNotFound(err), err == nil && (record == nil || record.Operation.Deleting || !record.Operation.visibleFor(obj)):
		if saved := readFleetShutdownSummary(obj); saved != nil {
			w.Header().Set("Cache-Control", "no-store")
			writeJSON(w, http.StatusOK, saved)
			return
		}
		writeFleetError(w, fleetFailure(http.StatusNotFound, "FleetShutdownNotFound", "no shutdown operation for this fleet"))
	case err != nil:
		s.writeFleetShutdownStoreError(w, err)
	default:
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, record.Operation.fleetShutdownView)
	}
}

func (s *Server) handleStartFleetShutdown(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	scope, kube, obj := s.fleetShutdownTarget(w, r.WithContext(ctx), true)
	if obj == nil {
		return
	}
	var input struct {
		UID        string `json:"uid"`
		Generation int64  `json:"generation"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil || decoder.Decode(new(any)) != io.EOF || input.UID == "" || input.Generation < 1 {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "shutdown requires a Fleet UID and generation"))
		return
	}
	if string(obj.GetUID()) != input.UID || obj.GetDeletionTimestamp() != nil {
		writeFleetError(w, fleetShutdownChanged())
		return
	}
	if _, err := fleetWithdrawalMembers(obj); err != nil {
		writeFleetError(w, err)
		return
	}
	clusterUID, err := kube.ClusterUID(ctx)
	if err != nil {
		writeFleetError(w, fleetFailure(http.StatusServiceUnavailable, "FleetClusterUnverified", "could not verify the Fleet Kubernetes cluster"))
		return
	}
	actor := identityFrom(r.Context()).Name
	op, changed, err := s.queueFleetShutdown(ctx, scope.id, clusterUID, obj, input.Generation, actor)
	if err != nil {
		if _, ok := err.(*fleetError); ok {
			writeFleetError(w, err)
		} else {
			s.writeFleetShutdownStoreError(w, err)
		}
		return
	}
	if changed {
		s.log.Info("fleet shutdown queued", "operation", op.ID, "target", op.TargetID, "fleet", op.Namespace+"/"+op.FleetName, "actor", actor)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusAccepted, op.fleetShutdownView)
}

func (s *Server) queueFleetShutdown(ctx context.Context, targetID, clusterUID string, obj *unstructured.Unstructured, generation int64, actor string) (fleetShutdownOperation, bool, error) {
	var empty fleetShutdownOperation
	uid := string(obj.GetUID())
	for range 3 {
		record, err := s.fleetShutdown.get(ctx, targetID, uid)
		if err != nil && !apierrors.IsNotFound(err) {
			return empty, false, err
		}
		if record != nil && record.Operation.Deleting {
			return empty, false, fleetDeletionConflict()
		}
		if record != nil && record.Operation.Startup != nil && record.Operation.Startup.Phase != startupCompleted {
			return empty, false, fleetFailure(http.StatusConflict, "FleetStartupInProgress", "resolve the Fleet startup before shutting it down again")
		}
		now := time.Now().UTC()
		if record != nil && record.Operation.visibleFor(obj) {
			op := record.Operation.copy()
			if len(op.Members) == 0 || len(op.Members) != len(op.MemberStates) {
				return empty, false, fleetFailure(http.StatusConflict, "FleetShutdownInvalid", "stored member progress is invalid")
			}
			if op.ClusterUID != clusterUID || op.SpecHash != shutdownSpecHash(obj) {
				return empty, false, fleetShutdownChanged()
			}
			if op.Phase != shutdownBlocked {
				if generation != obj.GetGeneration() && generation != op.StartGeneration {
					return empty, false, fleetShutdownChanged()
				}
				return op, false, nil
			}
			if generation != obj.GetGeneration() || !op.acceptsGeneration(obj) {
				return empty, false, fleetShutdownChanged()
			}
			op.resume(now)
			_, err = s.fleetShutdown.update(ctx, record, op)
			if apierrors.IsConflict(err) {
				continue
			}
			return op, err == nil, err
		}
		if generation != obj.GetGeneration() {
			return empty, false, fleetShutdownChanged()
		}
		if saved := readFleetShutdownSummary(obj); saved != nil {
			return fleetShutdownOperation{fleetShutdownView: *saved}, false, nil
		}
		op, err := newFleetShutdownOperation(targetID, clusterUID, actor, obj, now)
		if err != nil {
			return empty, false, err
		}
		if record == nil {
			_, err = s.fleetShutdown.create(ctx, targetID, uid, op)
		} else {
			_, err = s.fleetShutdown.update(ctx, record, op)
		}
		if apierrors.IsConflict(err) || apierrors.IsAlreadyExists(err) {
			continue
		}
		return op, err == nil, err
	}
	return empty, false, fleetShutdownChanged()
}

func newFleetShutdownOperation(targetID, clusterUID, actor string, obj *unstructured.Unstructured, now time.Time) (fleetShutdownOperation, error) {
	request := fleetCreationRecord(obj).Request
	op := fleetShutdownOperation{
		fleetShutdownView: fleetShutdownView{
			ID: string(uuid.NewUUID()), FleetUID: string(obj.GetUID()), Phase: shutdownPending, UpdatedAt: now,
			Gateway: fleetShutdownGateway{State: "pending"},
		},
		TargetID: targetID, ClusterUID: clusterUID, Namespace: obj.GetNamespace(), FleetName: obj.GetName(),
		Model: request.ModelName, Actor: actor, SpecHash: shutdownSpecHash(obj), StartGeneration: obj.GetGeneration(),
	}
	routes, err := shutdownFleetRoutes(obj)
	if err != nil {
		return fleetShutdownOperation{}, err
	}
	indexes, err := fleetWithdrawalMembers(obj)
	if err != nil {
		return fleetShutdownOperation{}, err
	}
	members, _, _ := unstructured.NestedSlice(obj.Object, "spec", "members")
	op.EnabledMembers = make([]string, 0, len(indexes))
	for _, index := range indexes {
		name, _, _ := unstructured.NestedString(members[index].(map[string]any), "name")
		op.EnabledMembers = append(op.EnabledMembers, name)
	}
	for _, member := range request.Members {
		op.Members = append(op.Members, fleetShutdownMemberView{fleetMemberInput: member, Phase: shutdownPending})
		op.MemberStates = append(op.MemberStates, fleetShutdownMemberState{Route: routes[member.Name]})
	}
	return op, nil
}

func fleetShutdownChanged() *fleetError {
	return fleetFailure(http.StatusConflict, "FleetStateConflict", "Fleet changed since the shutdown was checked")
}

func (s *Server) writeFleetShutdownStoreError(w http.ResponseWriter, err error) {
	s.log.Warn("fleet shutdown storage unavailable", "error", err)
	writeFleetError(w, fleetFailure(http.StatusServiceUnavailable, "FleetShutdownUnavailable", "could not access fleet shutdown progress"))
}

func shutdownSpecHash(obj *unstructured.Unstructured) string {
	spec, _, _ := unstructured.NestedMap(obj.Object, "spec")
	members, _ := spec["members"].([]any)
	for _, item := range members {
		if member, ok := item.(map[string]any); ok {
			delete(member, "disabled")
		}
	}
	data, _ := json.Marshal(spec)
	return fmt.Sprintf("%x", sha256.Sum256(append(data, obj.GetAnnotations()[fleetCreationAnnotation]...)))
}

func shutdownFleetRoutes(obj *unstructured.Unstructured) (map[string]string, error) {
	members, _, _ := unstructured.NestedSlice(obj.Object, "spec", "members")
	routes := make(map[string]string, len(members))
	for _, item := range members {
		member, ok := item.(map[string]any)
		if !ok {
			return nil, fleetFailure(http.StatusConflict, "FleetNotManaged", "Fleet contains an invalid member")
		}
		name, _, _ := unstructured.NestedString(member, "name")
		raw, _, _ := unstructured.NestedString(member, "backend", "modelRouteRef")
		ns, route, err := fleetReference(raw, obj.GetNamespace())
		if err != nil {
			return nil, fleetFailure(http.StatusConflict, "FleetNotManaged", "Fleet contains an invalid member route")
		}
		routes[name] = ns + "/" + route
	}
	return routes, nil
}

func (op fleetShutdownOperation) acceptsGeneration(obj *unstructured.Unstructured) bool {
	generation := obj.GetGeneration()
	if op.WithdrawGeneration > 0 {
		return generation == op.WithdrawGeneration && fleetMembersDisabled(obj)
	}
	return generation == op.StartGeneration ||
		(!op.WithdrawalStarted.IsZero() && generation == op.StartGeneration+1 && fleetMembersDisabled(obj))
}

func fleetMembersDisabled(obj *unstructured.Unstructured) bool {
	indexes, err := fleetWithdrawalMembers(obj)
	return err == nil && len(indexes) == 0
}
