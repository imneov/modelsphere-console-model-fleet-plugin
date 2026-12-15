package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/util/validation"
)

const (
	deletionDraining     = "draining"
	deletionUninstalling = "uninstalling"
	deletionNamespace    = "cleaning-namespace"
	deletionAccess       = "cleaning-access"
	deletionFleet        = "deleting-fleet"
	fleetDeletionGrace   = 30 * time.Second
)

func fleetDeletionConflict() *fleetError {
	return fleetFailure(http.StatusConflict, "FleetDeletionInProgress", "resolve the Fleet deletion before changing its power state")
}

func (s *Server) handleFleetDeletion(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	scope, _, ok := s.requestFleetScope(w, r.WithContext(ctx))
	if !ok {
		return
	}
	name, uid := r.PathValue("name"), r.URL.Query().Get("uid")
	if r.PathValue("namespace") != scope.config.Namespace || len(validation.IsDNS1123Subdomain(name)) != 0 || uid == "" {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "deletion progress requires namespace, name and Fleet UID"))
		return
	}
	if s.fleetShutdown == nil {
		writeFleetError(w, fleetFailure(http.StatusNotFound, "FleetDeletionNotFound", "no deletion operation for this Fleet"))
		return
	}
	record, err := s.fleetShutdown.get(ctx, scope.id, uid)
	if apierrors.IsNotFound(err) || err == nil && (!record.Operation.Deleting || record.Operation.Namespace != scope.config.Namespace || record.Operation.FleetName != name) {
		writeFleetError(w, fleetFailure(http.StatusNotFound, "FleetDeletionNotFound", "no deletion operation for this Fleet"))
		return
	}
	if err != nil {
		s.writeFleetShutdownStoreError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, record.Operation.fleetShutdownView)
}

func (s *Server) handleStartFleetDeletion(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !s.fleetDeletionEnabled {
		writeFleetError(w, fleetFailure(http.StatusServiceUnavailable, "FleetDeletionUnavailable", "server-side Fleet deletion is not enabled"))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	scope, kube, obj := s.fleetShutdownTarget(w, r.WithContext(ctx), true)
	if obj == nil {
		return
	}
	var input struct {
		UID         string `json:"uid"`
		Generation  int64  `json:"generation"`
		ConfirmName string `json:"confirmName"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF || input.UID == "" || input.Generation < 1 || input.ConfirmName != name {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "deletion requires Fleet UID, generation and exact confirmation name"))
		return
	}
	if input.UID != string(obj.GetUID()) {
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
	op, err := s.queueFleetDeletion(ctx, scope.id, clusterUID, identityFrom(r.Context()).Name, obj, input.Generation)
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
	writeJSON(w, http.StatusAccepted, op.fleetShutdownView)
}

func (s *Server) queueFleetDeletion(ctx context.Context, target, clusterUID, actor string, obj *unstructured.Unstructured, generation int64) (fleetShutdownOperation, error) {
	var empty fleetShutdownOperation
	for range 3 {
		record, err := s.fleetShutdown.get(ctx, target, string(obj.GetUID()))
		if err != nil && !apierrors.IsNotFound(err) {
			return empty, err
		}
		if record != nil && record.Operation.Deleting {
			op := record.Operation.copy()
			if op.ClusterUID != clusterUID || op.SpecHash != shutdownSpecHash(obj) {
				return empty, fleetShutdownChanged()
			}
			if op.Phase != shutdownBlocked {
				return op, nil
			}
			if generation != obj.GetGeneration() || !op.acceptsGeneration(obj) {
				return empty, fleetShutdownChanged()
			}
			op.Message = ""
			switch {
			case obj.GetDeletionTimestamp() != nil:
				op.Phase, op.DeleteAfter = deletionFleet, time.Now().UTC()
			case op.AccessNextPhase != "" && op.AccessCleanedAt.IsZero():
				op.Phase, op.Message = deletionAccess, "Clearing Console API key bindings"
			case !op.NamespaceCleanupStarted.IsZero():
				op.Phase, op.NamespaceCleanupStarted = deletionNamespace, time.Now().UTC()
			case !op.Prepared:
				op.Phase = shutdownPending
			case op.WithdrawGeneration == 0 || op.Gateway.State != "withdrawn" || op.DeleteAfter.IsZero():
				op.Phase = shutdownWithdrawing
				op.WithdrawalStarted = time.Time{}
			default:
				op.Phase = deletionUninstalling
			}
			for i := range op.Members {
				op.Members[i].Error = ""
				if op.Members[i].Phase == shutdownBlocked {
					op.Members[i].Phase = shutdownPending
				}
				op.MemberStates[i].Retry = true
			}
			op.UpdatedAt = time.Now().UTC()
			if _, err = s.fleetShutdown.update(ctx, record, op); apierrors.IsConflict(err) {
				continue
			}
			return op, err
		}
		if generation != obj.GetGeneration() || obj.GetDeletionTimestamp() != nil {
			return empty, fleetShutdownChanged()
		}
		if record != nil {
			op := record.Operation
			starting := op.Startup != nil && op.Startup.Phase != startupCompleted && op.Startup.Phase != startupBlocked
			if starting || op.Phase != shutdownCompleted && op.Phase != shutdownBlocked {
				return empty, fleetFailure(http.StatusConflict, "FleetPowerOperationInProgress", "finish the Fleet power operation before deletion")
			}
		}
		op, err := newFleetShutdownOperation(target, clusterUID, actor, obj, time.Now().UTC())
		if err != nil {
			return empty, err
		}
		op.Deleting = true
		if access := s.consoleAccess(target); access != nil {
			op.AccessSite = access.Site
		}
		if record == nil {
			_, err = s.fleetShutdown.create(ctx, target, op.FleetUID, op)
		} else {
			_, err = s.fleetShutdown.update(ctx, record, op)
		}
		if apierrors.IsConflict(err) || apierrors.IsAlreadyExists(err) {
			continue
		}
		if err == nil {
			s.log.Info("fleet deletion queued", "operation", op.ID, "target", target, "fleet", op.Namespace+"/"+op.FleetName, "actor", actor)
		}
		return op, err
	}
	return empty, fleetShutdownChanged()
}
