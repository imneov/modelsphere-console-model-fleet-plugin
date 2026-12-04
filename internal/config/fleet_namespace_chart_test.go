package config

import (
	"fmt"
	"reflect"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func TestFleetChartNamespacePermissions(t *testing.T) {
	for _, tc := range []struct {
		name                    string
		create, remove, cleanup bool
		namespaceVerbs          []any
		inventory               bool
	}{
		{name: "reader"},
		{name: "create", create: true, namespaceVerbs: []any{"get", "create"}},
		{name: "fleet deletion", create: true, remove: true, namespaceVerbs: []any{"get", "create", "patch"}},
		{name: "namespace cleanup without deletion", cleanup: true},
		{name: "namespace cleanup", remove: true, cleanup: true, namespaceVerbs: []any{"get", "patch", "delete"}, inventory: true},
		{name: "full lifecycle", create: true, remove: true, cleanup: true, namespaceVerbs: []any{"get", "create", "patch", "delete"}, inventory: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			values := fmt.Sprintf("inferenceFleets:\n  namespace: llm-route\n  rbac:\n    allowCreate: %t\n    allowDelete: %t\n    allowNamespaceCleanup: %t\n", tc.create, tc.remove, tc.cleanup)
			foundRole, foundBinding := false, false
			for _, obj := range renderFleetChart(t, values) {
				name, _, _ := unstructured.NestedString(obj, "metadata", "name")
				if name != "console-fleetd-modelsphere-fleet-namespaces" {
					continue
				}
				switch obj["kind"] {
				case "ClusterRole":
					foundRole = true
					want := []any{map[string]any{"apiGroups": []any{""}, "resources": []any{"namespaces"}, "verbs": tc.namespaceVerbs}}
					if tc.inventory {
						want = append(want, map[string]any{"apiGroups": []any{"*"}, "resources": []any{"*"}, "verbs": []any{"list"}})
					}
					if !reflect.DeepEqual(obj["rules"], want) {
						t.Fatalf("namespace permissions = %v, want %v", obj["rules"], want)
					}
				case "ClusterRoleBinding":
					foundBinding = true
					ref, _, _ := unstructured.NestedString(obj, "roleRef", "name")
					want := []any{map[string]any{"kind": "ServiceAccount", "name": "console-fleetd", "namespace": "modelsphere"}}
					if ref != name || !reflect.DeepEqual(obj["subjects"], want) {
						t.Fatalf("incorrect namespace permission binding: %v", obj)
					}
				}
			}
			wantGrant := tc.namespaceVerbs != nil
			if foundRole != wantGrant || foundBinding != wantGrant {
				t.Fatalf("role=%t binding=%t, want grant=%t", foundRole, foundBinding, wantGrant)
			}
		})
	}
}
