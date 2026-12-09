package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/util/uuid"
)

const (
	startupPending    = "pending"
	startupRestoring  = "restoring"
	startupPublishing = "publishing"
	startupCompleted  = "completed"
	startupBlocked    = "blocked"
)

type fleetStartupMember struct {
	fleetMemberInput
	Phase string `json:"phase"`
	Error string `json:"error,omitempty"`
}

type fleetStartupView struct {
	ID               string               `json:"id"`
	FleetUID         string               `json:"fleetUID"`
	Phase            string               `json:"phase"`
	Message          string               `json:"message,omitempty"`
	UpdatedAt        time.Time            `json:"updatedAt"`
	CompletedAt      time.Time            `json:"completedAt,omitzero"`
	GatewayPublished bool                 `json:"gatewayPublished,omitempty"`
	Members          []fleetStartupMember `json:"members"`
}

type fleetStartupMemberState struct {
	StoppedRevision int                     `json:"stoppedRevision"`
	Attempt         fleetShutdownAttempt    `json:"attempt,omitzero"`
	Restore         fleetStartupRestorePlan `json:"restore,omitzero"`
	BeforeHash      string                  `json:"beforeHash,omitempty"`
	RepairApproved  bool                    `json:"repairApproved,omitempty"`
}

type fleetStartupOperation struct {
	fleetStartupView
	Actor                 string                    `json:"actor"`
	PublishSince          time.Time                 `json:"publishSince,omitzero"`
	PublishFromGeneration int64                     `json:"publishFromGeneration,omitempty"`
	ReadinessFrom         time.Time                 `json:"readinessFrom,omitzero"`
	OriginalDefaultMember string                    `json:"originalDefaultMember,omitempty"`
	CompletedGeneration   int64                     `json:"completedGeneration,omitempty"`
	MemberStates          []fleetStartupMemberState `json:"memberStates"`
}

func (op fleetShutdownOperation) startupSnapshot(obj *unstructured.Unstructured) ([]string, error) {
	unavailable := fleetFailure(http.StatusConflict, "FleetStartupUnavailable", "no verified pre-shutdown deployment is available for this Fleet")
	if op.Phase != shutdownCompleted || !op.Prepared || len(op.Members) == 0 || len(op.Members) != len(op.MemberStates) {
		return nil, unavailable
	}
	enabled, err := fleetStartupEnabledMembers(obj, op)
	if err != nil {
		return nil, err
	}
	for i, state := range op.MemberStates {
		if state.StartRevision < 1 || state.StartPlan == "" || state.StopPlan == "" || state.RouteUID == "" ||
			state.Backend != "helm" && state.Backend != "llmsvc" ||
			slices.Contains(enabled, op.Members[i].Name) && state.StartPlan == state.StopPlan {
			return nil, unavailable
		}
	}
	return enabled, nil
}

func (op fleetShutdownOperation) addStartupView(view map[string]any, obj *unstructured.Unstructured) {
	if op.Startup != nil {
		if op.Startup.Phase == startupCompleted {
			return
		}
		view["startup"] = op.Startup.fleetStartupView
	}
	enabled, err := op.startupSnapshot(obj)
	if err != nil {
		return
	}
	if _, err := startupFleetGatewayState(obj, op, enabled); err == nil {
		view["startupAvailable"] = true
	}
}

func (s *Server) handleFleetStartup(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	scope, _, obj := s.fleetShutdownTarget(w, r.WithContext(ctx), false)
	if obj == nil {
		return
	}
	notFound := fleetFailure(http.StatusNotFound, "FleetStartupNotFound", "no startup operation for this Fleet")
	if s.fleetShutdown == nil {
		writeFleetError(w, notFound)
		return
	}
	record, err := s.fleetShutdown.get(ctx, scope.id, string(obj.GetUID()))
	if apierrors.IsNotFound(err) || err == nil && (record == nil || record.Operation.Startup == nil) {
		writeFleetError(w, notFound)
		return
	}
	if err != nil {
		s.writeFleetShutdownStoreError(w, err)
		return
	}
	op := record.Operation
	completedGeneration := op.Startup.CompletedGeneration
	if completedGeneration == 0 {
		completedGeneration = op.WithdrawGeneration + 1
	}
	if op.Startup.Phase == startupCompleted && obj.GetGeneration() != completedGeneration {
		writeFleetError(w, notFound)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, op.Startup.fleetStartupView)
}

func (s *Server) handleStartFleetStartup(w http.ResponseWriter, r *http.Request) {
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
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "startup requires a Fleet UID and generation"))
		return
	}
	if string(obj.GetUID()) != input.UID {
		writeFleetError(w, fleetFailure(http.StatusConflict, "FleetStateConflict", "Fleet changed since startup was checked"))
		return
	}
	uid, err := kube.ClusterUID(ctx)
	if err != nil {
		writeFleetError(w, fleetFailure(http.StatusServiceUnavailable, "FleetClusterUnverified", "could not verify the Fleet Kubernetes cluster"))
		return
	}
	startup, err := s.queueFleetStartup(ctx, scope.id, uid, identityFrom(r.Context()).Name, obj, input.Generation)
	if err != nil {
		var failure *fleetError
		if errors.As(err, &failure) {
			writeFleetError(w, failure)
		} else {
			s.writeFleetShutdownStoreError(w, err)
		}
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusAccepted, startup.fleetStartupView)
}

func (s *Server) queueFleetStartup(ctx context.Context, target, clusterUID, actor string, obj *unstructured.Unstructured, generation int64) (*fleetStartupOperation, error) {
	changed := fleetFailure(http.StatusConflict, "FleetStateConflict", "Fleet changed since startup was checked")
	for range 3 {
		record, err := s.fleetShutdown.get(ctx, target, string(obj.GetUID()))
		if apierrors.IsNotFound(err) {
			return nil, fleetFailure(http.StatusConflict, "FleetStartupUnavailable", "no verified pre-shutdown deployment is available for this Fleet")
		}
		if err != nil {
			return nil, err
		}
		op := record.Operation.copy()
		if op.Deleting {
			return nil, fleetDeletionConflict()
		}
		if op.ClusterUID != clusterUID {
			return nil, changed
		}
		enabled, err := op.startupSnapshot(obj)
		if err != nil {
			return nil, err
		}
		now := time.Now().UTC()
		startup := op.Startup
		existing := startup != nil
		if startup == nil {
			if generation != obj.GetGeneration() {
				return nil, changed
			}
			startup = &fleetStartupOperation{
				fleetStartupView: fleetStartupView{ID: string(uuid.NewUUID()), FleetUID: op.FleetUID, Phase: startupPending},
				Actor:            actor, MemberStates: make([]fleetStartupMemberState, len(op.Members)),
			}
			for _, member := range op.Members {
				startup.Members = append(startup.Members, fleetStartupMember{fleetMemberInput: member.fleetMemberInput, Phase: startupPending})
			}
		}
		op.Startup = startup
		if _, err := startupFleetGatewayState(obj, op, enabled); err != nil {
			return nil, err
		}
		if existing {
			if len(startup.Members) != len(op.Members) || len(startup.MemberStates) != len(op.Members) {
				return nil, fleetFailure(http.StatusConflict, "FleetStartupUnavailable", "stored startup member progress is invalid")
			}
			if startup.Phase != startupBlocked {
				return startup, nil
			}
			if generation != obj.GetGeneration() {
				return nil, changed
			}
			startup.resume(now)
		}
		startup.UpdatedAt, op.Startup = now, startup
		if _, err := s.fleetShutdown.update(ctx, record, op); apierrors.IsConflict(err) {
			continue
		} else if err != nil {
			return nil, err
		}
		s.log.Info("fleet startup queued", "operation", startup.ID, "target", target, "fleet", op.Namespace+"/"+op.FleetName, "actor", actor)
		return startup, nil
	}
	return nil, changed
}

func (startup *fleetStartupOperation) resume(now time.Time) {
	startup.Message = ""
	switch {
	case !startup.PublishSince.IsZero():
		startup.Phase, startup.PublishSince = startupPublishing, now
	case slices.ContainsFunc(startup.MemberStates, func(state fleetStartupMemberState) bool { return state.StoppedRevision > 0 }):
		startup.Phase, startup.ReadinessFrom = startupRestoring, time.Time{}
	default:
		startup.Phase = startupPending
	}
	for i := range startup.Members {
		state := &startup.MemberStates[i]
		if state.Attempt.Note != "" && state.Restore.PlanHash == "" {
			state.RepairApproved = true
		}
		if startup.Members[i].Phase == startupBlocked {
			startup.Members[i].Phase, startup.Members[i].Error = startupPending, ""
		}
	}
}
