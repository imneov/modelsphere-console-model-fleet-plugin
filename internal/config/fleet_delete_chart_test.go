package config

import (
	"slices"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func TestFleetChartDeletionToggle(t *testing.T) {
	for _, enabled := range []string{"false", "true"} {
		t.Run(enabled, func(t *testing.T) {
			objects := renderFleetChart(t, "inferenceFleets:\n  namespace: llm-route\n  rbac:\n    memberNamespaces: [qwen-service]\n    allowNamespaceCleanup: false\n    allowShutdown: false\n    allowDelete: "+enabled+"\n")
			foundRole, foundEnv, foundSecretGet := false, false, false
			for _, obj := range objects {
				kind, _, _ := unstructured.NestedString(obj, "kind")
				name, _, _ := unstructured.NestedString(obj, "metadata", "name")
				if kind == "Role" && name == "console-fleetd-fleet-members" {
					namespace, _, _ := unstructured.NestedString(obj, "metadata", "namespace")
					if namespace != "qwen-service" {
						t.Fatalf("member role in %q", namespace)
					}
					rules, _, _ := unstructured.NestedSlice(obj, "rules")
					for _, raw := range rules {
						rule := raw.(map[string]any)
						resources, _, _ := unstructured.NestedStringSlice(rule, "resources")
						if slices.Contains(resources, "secrets") {
							groups, _, _ := unstructured.NestedStringSlice(rule, "apiGroups")
							verbs, _, _ := unstructured.NestedStringSlice(rule, "verbs")
							if !slices.Equal(groups, []string{""}) || !slices.Equal(verbs, []string{"get"}) {
								t.Fatalf("unexpected Secret grant: %v", rule)
							}
							foundSecretGet = true
						}
					}
				}
				if kind == "Role" && name == "console-fleetd-fleets" {
					rules, _, _ := unstructured.NestedSlice(obj, "rules")
					verbs, _, _ := unstructured.NestedStringSlice(rules[0].(map[string]any), "verbs")
					deletes, patches := false, false
					for _, verb := range verbs {
						deletes = deletes || verb == "delete"
						patches = patches || verb == "patch"
					}
					if deletes != (enabled == "true") || patches != (enabled == "true") {
						t.Fatalf("unexpected verbs: %v", verbs)
					}
					foundRole = true
				}
				if kind == "ConfigMap" && name == "console-fleetd" {
					cfg := loadRenderedConfig(t, obj)
					if cfg.Operations.Delete != (enabled == "true") || cfg.Operations.Shutdown != (enabled == "true") {
						t.Fatalf("unexpected worker configuration: %+v", cfg.Operations)
					}
					foundEnv = true
				}
			}
			if !foundRole || !foundEnv {
				t.Fatal("missing Fleet role or Deployment")
			}
			if foundSecretGet != (enabled == "true") {
				t.Fatalf("member Secret get = %v with allowDelete=%s", foundSecretGet, enabled)
			}
		})
	}
}
