package config

import (
	"reflect"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func TestFleetChartShutdownPersistence(t *testing.T) {
	for _, enabled := range []string{"false", "true"} {
		t.Run(enabled, func(t *testing.T) {
			objects := renderFleetChart(t, "inferenceFleets:\n  namespace: llm-route\n  rbac:\n    allowShutdown: "+enabled+"\n")
			resources := map[string]string{
				"Role/console-fleetd-fleet-shutdown":                                   "modelsphere",
				"RoleBinding/console-fleetd-fleet-shutdown":                            "modelsphere",
				"ClusterRole/console-fleetd-modelsphere-fleet-shutdown-members":        "",
				"ClusterRoleBinding/console-fleetd-modelsphere-fleet-shutdown-members": "",
				"ClusterRole/console-fleetd-fleet-identity":                            "",
				"ClusterRoleBinding/console-fleetd-fleet-identity":                     "",
			}
			foundEnv := false
			for _, obj := range objects {
				name, _, _ := unstructured.NestedString(obj, "metadata", "name")
				kind, _, _ := unstructured.NestedString(obj, "kind")
				key := kind + "/" + name
				if want, ok := resources[key]; ok {
					namespace, _, _ := unstructured.NestedString(obj, "metadata", "namespace")
					if enabled != "true" || namespace != want {
						t.Fatalf("unexpected shutdown grant %s in namespace %q", key, namespace)
					}
					delete(resources, key)
					if key == "ClusterRole/console-fleetd-modelsphere-fleet-shutdown-members" {
						want := []any{
							map[string]any{"apiGroups": []any{"routing.modelsphere.dev"}, "resources": []any{"modelroutes"}, "verbs": []any{"get"}},
							map[string]any{"apiGroups": []any{"apps"}, "resources": []any{"deployments"}, "verbs": []any{"list"}},
							map[string]any{"apiGroups": []any{""}, "resources": []any{"pods"}, "verbs": []any{"list"}},
						}
						if !reflect.DeepEqual(obj["rules"], want) {
							t.Fatalf("member checks = %+v, want %+v", obj["rules"], want)
						}
					}
					if key == "Role/console-fleetd-fleet-shutdown" {
						wantRules := []any{
							map[string]any{"apiGroups": []any{""}, "resources": []any{"configmaps"}, "verbs": []any{"get", "list", "create", "update", "delete"}},
							map[string]any{"apiGroups": []any{"coordination.k8s.io"}, "resources": []any{"leases"}, "verbs": []any{"get", "create", "update"}},
						}
						if !reflect.DeepEqual(obj["rules"], wantRules) {
							t.Fatalf("storage rules = %+v, want %+v", obj["rules"], wantRules)
						}
					}
				}
				if key == "Deployment/console-fleetd" {
					containers, _, _ := unstructured.NestedFieldNoCopy(obj, "spec", "template", "spec", "containers")
					env, _, _ := unstructured.NestedSlice(containers.([]any)[0].(map[string]any), "env")
					values := map[string]map[string]any{}
					for _, raw := range env {
						entry := raw.(map[string]any)
						values[entry["name"].(string)] = entry
					}
					namespace, _, _ := unstructured.NestedString(values["POD_NAMESPACE"], "valueFrom", "fieldRef", "fieldPath")
					if namespace != "metadata.namespace" {
						t.Fatalf("unexpected namespace field %q", namespace)
					}
					foundEnv = true
				}
			}
			if enabled == "true" && len(resources) != 0 {
				t.Fatalf("missing shutdown RBAC grants: %+v", resources)
			}
			if !foundEnv {
				t.Fatal("missing Console Deployment")
			}
		})
	}
}
