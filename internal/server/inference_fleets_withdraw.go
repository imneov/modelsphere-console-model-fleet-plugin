package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/util/validation"
)

func (s *Server) handleWithdrawInferenceFleet(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !s.authorize(w, r, "get", "modelfleets", name) || !s.authorize(w, r, "update", "modelfleets", name) {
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
	if cfg.SwissBackend == "" {
		writeFleetError(w, fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "inferenceFleets.swissBackend is required for withdrawal"))
		return
	}
	if (!s.multiFleetTargets() && !s.authorize(w, r, "get", backendResource, cfg.SwissBackend)) || !s.authorize(w, r, "create", backendResource, cfg.SwissBackend) {
		return
	}
	var input struct {
		UID        string `json:"uid"`
		Generation int64  `json:"generation"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil || decoder.Decode(new(any)) != io.EOF || input.UID == "" || input.Generation < 1 {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "withdrawal requires a Fleet UID and generation"))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	obj, err := kube.GetModelFleet(ctx, cfg.Namespace, name)
	if apierrors.IsNotFound(err) {
		writeFleetError(w, fleetFailure(http.StatusNotFound, "FleetNotFound", "inference fleet not found"))
		return
	}
	if err != nil {
		writeFleetError(w, fleetClusterError(err))
		return
	}
	if string(obj.GetUID()) != input.UID || obj.GetGeneration() != input.Generation || obj.GetDeletionTimestamp() != nil {
		writeFleetError(w, fleetFailure(http.StatusConflict, "FleetStateConflict", "inference fleet changed since it was checked"))
		return
	}
	indexes, err := fleetWithdrawalMembers(obj)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	if s.fleetShutdown != nil {
		record, err := s.fleetShutdown.get(ctx, scope.id, string(obj.GetUID()))
		if err != nil && !apierrors.IsNotFound(err) {
			s.writeFleetShutdownStoreError(w, err)
			return
		}
		if record != nil && record.Operation.Deleting {
			writeFleetError(w, fleetDeletionConflict())
			return
		}
		if record != nil && record.Operation.Startup != nil && record.Operation.Startup.Phase != startupCompleted {
			writeFleetError(w, fleetFailure(http.StatusConflict, "FleetStartupInProgress", "resolve the Fleet startup before withdrawing its gateway"))
			return
		}
	}
	if len(indexes) != 0 {
		if s.multiFleetTargets() {
			client, err := s.newFleetSwissClient(ctx, r, cfg)
			if err != nil {
				writeFleetError(w, err)
				return
			}
			if err := client.verifyCluster(ctx, kube); err != nil {
				writeFleetError(w, err)
				return
			}
		}
		obj, err = kube.DisableModelFleetMembers(ctx, obj, indexes)
		if apierrors.IsConflict(err) || apierrors.IsInvalid(err) || apierrors.IsNotFound(err) {
			writeFleetError(w, fleetFailure(http.StatusConflict, "FleetStateConflict", "inference fleet changed or its withdrawal patch was rejected"))
			return
		}
		if err != nil {
			writeFleetError(w, fleetClusterError(err))
			return
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, fleetView(obj))
}

func fleetWithdrawalMembers(obj *unstructured.Unstructured) ([]int, error) {
	invalid := fleetFailure(http.StatusConflict, "FleetNotManaged", "inference fleet does not match a Console creation record")
	record := fleetCreationRecord(obj)
	if record == nil || validateFleetInput(fleetCreateRequest{fleetRequest: record.Request}) != nil {
		return nil, invalid
	}
	model, _, _ := unstructured.NestedString(obj.Object, "spec", "modelName")
	members, _, err := unstructured.NestedSlice(obj.Object, "spec", "members")
	if err != nil || model != record.Request.ModelName || len(members) != len(record.Request.Members) {
		return nil, invalid
	}
	names := make(map[string]bool, len(members))
	for _, member := range record.Request.Members {
		names[member.Name] = true
	}
	var indexes []int
	for i, item := range members {
		member, ok := item.(map[string]any)
		name, _, _ := unstructured.NestedString(member, "name")
		disabled, _, err := unstructured.NestedBool(member, "disabled")
		if !ok || !names[name] || err != nil {
			return nil, invalid
		}
		delete(names, name)
		if !disabled {
			indexes = append(indexes, i)
		}
	}
	return indexes, nil
}
