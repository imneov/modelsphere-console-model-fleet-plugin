package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"testing"
)

const testFleetGPULabel = "nvidia.com/gpu.product"

func hardwareProfile() *fleetSwissProfile {
	p := &fleetSwissProfile{}
	p.Nodes.GPUs = []fleetGPU{{
		Vendor: "nvidia", Resource: "nvidia.com/gpu", LabelKey: testFleetGPULabel,
		Products: []fleetGPUProduct{{Product: "H800", Values: []string{"NVIDIA-H800-SXM5-80GB", "NVIDIA-H800-PCIe"}}},
	}, {
		Vendor: "ascend", Resource: "huawei.com/Ascend910", LabelKey: "accelerator/huawei-ascend910",
		Products: []fleetGPUProduct{{Product: "Ascend-910B4", Values: []string{"Ascend910B4-1"}}},
	}}
	return p
}

func gpuExpression(operator string, values ...string) map[string]any {
	return map[string]any{"key": testFleetGPULabel, "operator": operator, "values": values}
}

func gpuTerm(expressions ...map[string]any) any {
	list := make([]any, len(expressions))
	for i, expression := range expressions {
		list[i] = expression
	}
	return map[string]any{"matchExpressions": list}
}

func gpuAffinity(terms ...any) map[string]any {
	return map[string]any{"affinity": map[string]any{"nodeAffinity": map[string]any{
		"requiredDuringSchedulingIgnoredDuringExecution": map[string]any{"nodeSelectorTerms": terms},
	}}}
}

func TestFleetHardwareProductConstraints(t *testing.T) {
	for _, tc := range []struct {
		name   string
		values map[string]any
		model  string
	}{
		{"default resource", gpuAffinity(gpuTerm(gpuExpression("In", "H800"))), "H800"},
		{"aliases in one term", gpuAffinity(gpuTerm(gpuExpression("In", "NVIDIA-H800-SXM5-80GB", "H800"))), "H800"},
		{"aliases in OR terms", gpuAffinity(gpuTerm(gpuExpression("In", "NVIDIA-H800-SXM5-80GB")), gpuTerm(gpuExpression("In", "NVIDIA-H800-PCIe"))), "H800"},
		{"node selector", map[string]any{"nodeSelector": map[string]any{testFleetGPULabel: "NVIDIA-H800-PCIe"}}, "H800"},
		{"intersection", gpuAffinity(gpuTerm(gpuExpression("In", "H800", "A100"), gpuExpression("In", "H800"))), "H800"},
		{"exclusion", gpuAffinity(gpuTerm(gpuExpression("NotIn", "A100"), gpuExpression("In", "H800", "A100"))), "H800"},
		{"multiple products", gpuAffinity(gpuTerm(gpuExpression("In", "H800", "A100"))), ""},
		{"multiple OR products", gpuAffinity(gpuTerm(gpuExpression("In", "H800")), gpuTerm(gpuExpression("In", "A100"))), ""},
		{"unconstrained OR branch", gpuAffinity(gpuTerm(gpuExpression("In", "H800")), gpuTerm(map[string]any{"key": "zone", "operator": "In", "values": []any{"west"}})), ""},
		{"empty OR branch", gpuAffinity(gpuTerm(gpuExpression("In", "H800")), map[string]any{}), ""},
		{"notin cannot imply one model", gpuAffinity(gpuTerm(gpuExpression("NotIn", "A100"))), ""},
		{"no required product", map[string]any{"nodeSelector": map[string]any{"pool": "gpu"}}, ""},
		{"preferred not binding", map[string]any{"affinity": map[string]any{"nodeAffinity": map[string]any{"preferredDuringSchedulingIgnoredDuringExecution": []any{map[string]any{"weight": int64(100), "preference": gpuTerm(gpuExpression("In", "H800"))}}}}}, ""},
		{"contradictory In", gpuAffinity(gpuTerm(gpuExpression("In", "H800"), gpuExpression("In", "A100"))), ""},
		{"malformed operator", gpuAffinity(gpuTerm(map[string]any{"key": testFleetGPULabel, "operator": map[string]any{}, "values": []any{"H800"}})), ""},
		{"empty product", gpuAffinity(gpuTerm(gpuExpression("In", ""))), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := fleetHardware(fleetSwissPlan{Layers: map[string]map[string]any{"form": tc.values}}, hardwareProfile())
			if tc.model == "" {
				assertHardwareFailure(t, err)
				return
			}
			if err != nil || got["model"] != tc.model || got["vendor"] != "nvidia" {
				t.Fatalf("hardware = %v, err %v", got, err)
			}
		})
	}
}

func TestFleetHardwareNodeSelectorAndAffinityConjoinRawValues(t *testing.T) {
	values := gpuAffinity(gpuTerm(map[string]any{"key": "zone", "operator": "In", "values": []any{"west"}}))
	values["nodeSelector"] = map[string]any{testFleetGPULabel: "H800"}
	got, err := fleetHardware(fleetSwissPlan{Layers: map[string]map[string]any{"form": values}}, hardwareProfile())
	if err != nil || got["model"] != "H800" {
		t.Fatalf("global product bound lost: %v, %v", got, err)
	}
	values = gpuAffinity(gpuTerm(gpuExpression("In", "H800")))
	values["nodeSelector"] = map[string]any{testFleetGPULabel: "NVIDIA-H800-PCIe"}
	_, err = fleetHardware(fleetSwissPlan{Layers: map[string]map[string]any{"form": values}}, hardwareProfile())
	assertHardwareFailure(t, err)
}

func TestFleetHardwareUsesSelectedResourceAndSiteAliases(t *testing.T) {
	values := map[string]any{
		"model":        map[string]any{"gpuResource": "huawei.com/Ascend910"},
		"nodeSelector": map[string]any{"accelerator/huawei-ascend910": "Ascend910B4-1"},
	}
	plan := fleetSwissPlan{Layers: map[string]map[string]any{"form": values}}
	got, err := fleetHardware(plan, hardwareProfile())
	if err != nil || got["vendor"] != "ascend" || got["model"] != "Ascend-910B4" {
		t.Fatalf("hardware = %v, err %v", got, err)
	}
	values["model"] = map[string]any{"gpuResource": "unknown/gpu"}
	_, err = fleetHardware(plan, hardwareProfile())
	assertHardwareFailure(t, err)
	_, err = fleetHardware(plan, nil)
	assertHardwareFailure(t, err)
	values["model"] = map[string]any{}
	profile := hardwareProfile()
	profile.Nodes.GPUs[0].Products = append(profile.Nodes.GPUs[0].Products, fleetGPUProduct{Product: "A100", Values: []string{"H800"}})
	_, err = fleetHardware(plan, profile)
	assertHardwareFailure(t, err)
}

func TestFleetHardwareReplicasAndLayerOverrides(t *testing.T) {
	plan := fleetSwissPlan{Layers: map[string]map[string]any{
		"catalog": gpuAffinity(gpuTerm(gpuExpression("In", "A100", "H800"))),
		"form":    gpuAffinity(gpuTerm(gpuExpression("In", "H800"))),
	}}
	plan.Layers["catalog"]["replicaCount"] = json.Number("1")
	plan.Layers["edit"] = map[string]any{"replicaCount": json.Number("3")}
	got, err := fleetHardware(plan, hardwareProfile())
	if err != nil || got["model"] != "H800" || got["replicas"] != int64(3) {
		t.Fatalf("layer override = %v, err %v", got, err)
	}
	plan.Layers["form"]["scaler"] = map[string]any{"enabled": true, "minReplicas": json.Number("2"), "maxReplicas": json.Number("5")}
	plan.Layers["edit"]["replicaCount"] = nil
	got, err = fleetHardware(plan, hardwareProfile())
	if err != nil {
		t.Fatal(err)
	}
	if _, present := got["replicas"]; present {
		t.Fatalf("minReplicas became desired replicas: %v", got)
	}
	plan.Layers["autoscale"] = map[string]any{"replicaCount": json.Number("4")}
	got, err = fleetHardware(plan, hardwareProfile())
	if err != nil || got["replicas"] != int64(4) {
		t.Fatalf("explicit autoscale target = %v, err %v", got, err)
	}
	for _, count := range []any{json.Number("0"), int64(2), float64(2)} {
		plan.Layers["autoscale"]["replicaCount"] = count
		if _, err := fleetHardware(plan, hardwareProfile()); err != nil {
			t.Fatalf("valid count %v: %v", count, err)
		}
	}
	for _, count := range []any{json.Number("-1"), json.Number("1.5"), json.Number("2147483648"), "2", true} {
		plan.Layers["autoscale"]["replicaCount"] = count
		_, err := fleetHardware(plan, hardwareProfile())
		assertHardwareFailure(t, err)
	}
}

func TestMergeFleetValuesPreservesSwissSemanticsWithoutMutation(t *testing.T) {
	layers := map[string]map[string]any{
		"defaults":      {"model": map[string]any{"localPath": "/models", "name": "base"}, "extraArgs": []any{"old", "removed"}},
		"site":          {"model": map[string]any{"localPath": "/site/models"}},
		"form":          {"extraArgs": []any{"new"}},
		"edit":          {"model": nil},
		"autoscale":     {"replicaCount": json.Number("3")},
		"canary-system": {"replicaCount": json.Number("4")},
	}
	merged := mergeFleetValues(layers)
	if merged["model"] != nil || !reflect.DeepEqual(merged["extraArgs"], []any{"new"}) || merged["replicaCount"] != json.Number("4") {
		t.Fatalf("merged = %#v", merged)
	}
	merged["extraArgs"].([]any)[0] = "mutated"
	if layers["form"]["extraArgs"].([]any)[0] != "new" || layers["defaults"]["model"].(map[string]any)["localPath"] != "/models" {
		t.Fatal("merge changed its source layers")
	}
	delete(layers, "edit")
	merged = mergeFleetValues(layers)
	if !reflect.DeepEqual(merged["model"], map[string]any{"localPath": "/site/models", "name": "base"}) {
		t.Fatalf("recursive map merge = %v", merged["model"])
	}
}

func assertHardwareFailure(t *testing.T, err error) {
	t.Helper()
	var failure *fleetError
	if !errors.As(err, &failure) || failure.Status != http.StatusUnprocessableEntity || failure.Code != "HardwareUnresolved" || failure.Member != "" {
		t.Fatalf("hardware error = %#v", err)
	}
}
