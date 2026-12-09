package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
)

const (
	fleetStartupGatewayAnnotation    = "console.modelsphere.dev/fleet-startup"
	fleetStartupGenerationAnnotation = "console.modelsphere.dev/fleet-startup-generation"
)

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

func startupFleetGatewayState(obj *unstructured.Unstructured, shutdown fleetShutdownOperation, enabled []string) ([]string, error) {
	changed := fleetFailure(http.StatusConflict, "FleetStateConflict", "Fleet changed since startup was checked")
	if obj == nil || obj.GetDeletionTimestamp() != nil || string(obj.GetUID()) != shutdown.FleetUID ||
		obj.GetName() != shutdown.FleetName || obj.GetNamespace() != shutdown.Namespace || shutdown.WithdrawGeneration < 1 {
		return nil, changed
	}
	current, desired, err := fleetStartupMemberIndexes(obj, enabled)
	if err != nil {
		return nil, err
	}
	startup, annotations := shutdown.Startup, obj.GetAnnotations()
	marker := annotations[fleetStartupGatewayAnnotation]
	generation := obj.GetGeneration()
	if generation == shutdown.WithdrawGeneration && len(current) == 0 && (startup == nil || marker != startup.ID) &&
		shutdownSpecHash(obj) == shutdown.SpecHash {
		return nil, nil
	}
	if startup == nil || startup.ID == "" || startup.PublishSince.IsZero() || marker != startup.ID ||
		generation <= shutdown.WithdrawGeneration || len(current) == 0 {
		return nil, changed
	}
	members, _, _ := unstructured.NestedSlice(obj.Object, "spec", "members")
	published := make([]string, 0, len(current))
	for _, index := range current {
		if !slices.Contains(desired, index) {
			return nil, changed
		}
		published = append(published, members[index].(map[string]any)["name"].(string))
	}
	// Old workers published the whole gateway in one generation and only wrote the operation ID.
	if annotations[fleetStartupGenerationAnnotation] == "" && generation == shutdown.WithdrawGeneration+1 &&
		slices.Equal(current, desired) && shutdownSpecHash(obj) == shutdown.SpecHash {
		return published, nil
	}
	if annotations[fleetStartupGenerationAnnotation] != strconv.FormatInt(generation, 10) {
		return nil, changed
	}
	original := obj
	if startup.OriginalDefaultMember != "" {
		configured, _, _ := unstructured.NestedString(obj.Object, "spec", "defaultMember")
		if configured != startupGatewayDefault(startup.OriginalDefaultMember, published, enabled) {
			return nil, changed
		}
		original = obj.DeepCopy()
		if err := unstructured.SetNestedField(original.Object, startup.OriginalDefaultMember, "spec", "defaultMember"); err != nil {
			return nil, changed
		}
	}
	if shutdownSpecHash(original) != shutdown.SpecHash {
		return nil, changed
	}
	return published, nil
}

func startupGatewayDefault(original string, published, enabled []string) string {
	if original == "" || len(published) == len(enabled) || slices.Contains(published, original) {
		return original
	}
	return published[0]
}

func publishFleetStartupGateway(ctx context.Context, kube *cluster.Kube, obj *unstructured.Unstructured, shutdown fleetShutdownOperation, enabled, ready []string) error {
	published, err := startupFleetGatewayState(obj, shutdown, enabled)
	if err != nil {
		return err
	}
	if obj.GetResourceVersion() == "" || len(published) == 0 && !confirmShutdownGateway(&shutdown, obj) {
		return errors.New("could not verify the Fleet gateway before publishing ready members")
	}
	_, desired, err := fleetStartupMemberIndexes(obj, append(published, ready...))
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
		{Op: "add", Path: "/metadata/annotations/console.modelsphere.dev~1fleet-startup", Value: shutdown.Startup.ID},
		{Op: "add", Path: "/metadata/annotations/console.modelsphere.dev~1fleet-startup-generation", Value: strconv.FormatInt(obj.GetGeneration()+1, 10)},
	}
	members, _, _ := unstructured.NestedSlice(obj.Object, "spec", "members")
	next := make([]string, 0, len(desired))
	for _, index := range desired {
		name := members[index].(map[string]any)["name"].(string)
		next = append(next, name)
		if !slices.Contains(published, name) {
			patch = append(patch, operation{Op: "replace", Path: fmt.Sprintf("/spec/members/%d/disabled", index), Value: false})
		}
	}
	if fallback := startupGatewayDefault(shutdown.Startup.OriginalDefaultMember, next, enabled); fallback != "" {
		configured, _, _ := unstructured.NestedString(obj.Object, "spec", "defaultMember")
		if fallback != configured {
			patch = append(patch, operation{Op: "replace", Path: "/spec/defaultMember", Value: fallback})
		}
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
