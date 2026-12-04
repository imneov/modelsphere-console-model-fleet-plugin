package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
)

const fleetStartupGatewayAnnotation = "console.modelsphere.dev/fleet-startup"

func fleetStartupEnabledMembers(obj *unstructured.Unstructured, shutdown fleetShutdownOperation) ([]string, error) {
	enabled := slices.Clone(shutdown.EnabledMembers)
	if enabled == nil {
		// Older records can establish the previous flag only for a single member.
		if len(shutdown.Members) != 1 || shutdown.WithdrawGeneration != shutdown.StartGeneration+1 {
			return nil, fleetFailure(http.StatusConflict, "FleetStartupUnavailable", "the shutdown record does not identify previously enabled members")
		}
		enabled = []string{shutdown.Members[0].Name}
	}
	if len(enabled) == 0 {
		return nil, fleetFailure(http.StatusConflict, "FleetStartupUnavailable", "the Fleet had no enabled members before shutdown")
	}
	_, _, err := fleetStartupMemberIndexes(obj, enabled)
	return enabled, err
}

func fleetStartupMemberIndexes(obj *unstructured.Unstructured, enabled []string) (current, desired []int, err error) {
	current, err = fleetWithdrawalMembers(obj)
	if err != nil {
		return nil, nil, err
	}
	names := make(map[string]bool, len(enabled))
	for _, name := range enabled {
		names[name] = true
	}
	members, _, _ := unstructured.NestedSlice(obj.Object, "spec", "members")
	for i := range members {
		member, _ := members[i].(map[string]any)
		name, _, _ := unstructured.NestedString(member, "name")
		if names[name] {
			desired = append(desired, i)
		}
	}
	if len(desired) == 0 || len(desired) != len(enabled) {
		return nil, nil, fleetFailure(http.StatusConflict, "FleetStartupUnavailable", "the shutdown member flags do not match the current Fleet")
	}
	return current, desired, nil
}

func startupFleetGatewayState(obj *unstructured.Unstructured, shutdown fleetShutdownOperation, enabled []string, startupID string, publishing bool) (bool, error) {
	changed := fleetFailure(http.StatusConflict, "FleetStateConflict", "Fleet changed since startup was checked")
	if obj == nil || obj.GetDeletionTimestamp() != nil || string(obj.GetUID()) != shutdown.FleetUID ||
		obj.GetName() != shutdown.FleetName || obj.GetNamespace() != shutdown.Namespace || shutdownSpecHash(obj) != shutdown.SpecHash ||
		shutdown.WithdrawGeneration < 1 || startupID == "" {
		return false, changed
	}
	current, desired, err := fleetStartupMemberIndexes(obj, enabled)
	if err != nil {
		return false, err
	}
	marker := obj.GetAnnotations()[fleetStartupGatewayAnnotation]
	switch {
	case obj.GetGeneration() == shutdown.WithdrawGeneration && len(current) == 0 && marker != startupID:
		return false, nil
	case publishing && obj.GetGeneration() == shutdown.WithdrawGeneration+1 && marker == startupID && slices.Equal(current, desired):
		return true, nil
	default:
		return false, changed
	}
}

func publishFleetStartupGateway(ctx context.Context, kube *cluster.Kube, obj *unstructured.Unstructured, shutdown fleetShutdownOperation, enabled []string, startupID string) error {
	published, err := startupFleetGatewayState(obj, shutdown, enabled, startupID, true)
	if err != nil || published {
		return err
	}
	if obj.GetResourceVersion() == "" || !confirmShutdownGateway(&shutdown, obj) {
		return errors.New("could not verify the Fleet gateway was withdrawn before startup")
	}
	_, desired, err := fleetStartupMemberIndexes(obj, enabled)
	if err != nil {
		return err
	}
	type operation struct {
		Op    string `json:"op"`
		Path  string `json:"path"`
		Value any    `json:"value"`
	}
	patch := []operation{
		{Op: "test", Path: "/metadata/uid", Value: obj.GetUID()},
		{Op: "test", Path: "/metadata/resourceVersion", Value: obj.GetResourceVersion()},
		{Op: "add", Path: "/metadata/annotations/console.modelsphere.dev~1fleet-startup", Value: startupID},
	}
	for _, index := range desired {
		patch = append(patch, operation{Op: "replace", Path: fmt.Sprintf("/spec/members/%d/disabled", index), Value: false})
	}
	data, err := json.Marshal(patch)
	if err != nil {
		return err
	}
	write, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	fleets := kube.Dynamic().Resource(cluster.ModelFleetsGVR).Namespace(obj.GetNamespace())
	_, err = fleets.Patch(write, obj.GetName(), types.JSONPatchType, data, metav1.PatchOptions{
		FieldManager:    "console-inference-fleet-startup",
		FieldValidation: metav1.FieldValidationStrict,
	})
	return err
}

func confirmFleetStartupGateway(obj *unstructured.Unstructured) (bool, error) {
	generation := obj.GetGeneration()
	observed, _, _ := unstructured.NestedInt64(obj.Object, "status", "observedGeneration")
	conditions, _, _ := unstructured.NestedSlice(obj.Object, "status", "conditions")
	var gatewayReady, fleetReady bool
	for _, item := range conditions {
		condition, ok := item.(map[string]any)
		if !ok {
			continue
		}
		conditionGeneration, found, _ := unstructured.NestedInt64(condition, "observedGeneration")
		if !found {
			conditionGeneration = observed
		}
		if generation != conditionGeneration {
			continue
		}
		switch condition["type"] {
		case "GatewaySynced":
			if condition["status"] == "False" {
				return false, errors.New("the Fleet gateway reported that publication failed")
			}
			gatewayReady = condition["status"] == "True" && condition["reason"] != "AllMembersDisabled"
		case "Ready":
			fleetReady = condition["status"] == "True"
		case "PolicyApplied":
			if condition["status"] == "False" {
				return false, errors.New("the Fleet gateway could not apply its traffic policy")
			}
		}
	}
	endpoint, _, _ := unstructured.NestedString(obj.Object, "status", "endpoint")
	return gatewayReady && fleetReady && endpoint != "", nil
}
