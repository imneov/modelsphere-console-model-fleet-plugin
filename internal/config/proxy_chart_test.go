package config

import (
	"reflect"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func TestFleetChartProxyAndNetworkPolicy(t *testing.T) {
	objects := renderFleetChart(t, `
console:
  namespace: console-system
  podLabels:
    app.kubernetes.io/instance: site
operations:
  namespace: old-console
  owner: old-console-console
inferenceFleets:
  rbac:
    allowShutdown: true
consumed:
  modelsphere.dev/swiss:
    endpoint: http://swissd.console-system.svc:80
    apiKeyRef: swiss-proxy-key
    apiKeyKey: key
`)
	t.Setenv("FLEET_SWISS_KEY_0", "test-key")
	found := make(map[string]bool)
	roleVerbs := map[string][]string{
		"inference-fleets-plugin-reader":   {"get"},
		"inference-fleets-plugin-creator":  {"get", "create"},
		"inference-fleets-plugin-operator": {"get", "update"},
		"inference-fleets-plugin-deleter":  {"get", "delete"},
	}
	for _, object := range objects {
		kind := object["kind"].(string)
		switch kind {
		case "NetworkPolicy":
			name, _, _ := unstructured.NestedString(object, "metadata", "name")
			if name != "console-fleetd" {
				continue
			}
			rendered, _, _ := unstructured.NestedFieldNoCopy(object, "spec", "ingress")
			ingress, ok := rendered.([]any)
			if !ok || len(ingress) != 1 {
				t.Fatalf("unexpected fleetd ingress: %v", rendered)
			}
			peers, _, _ := unstructured.NestedSlice(ingress[0].(map[string]any), "from")
			want := []any{map[string]any{
				"namespaceSelector": map[string]any{"matchLabels": map[string]any{"kubernetes.io/metadata.name": "console-system"}},
				"podSelector":       map[string]any{"matchLabels": map[string]any{"app.kubernetes.io/name": "console", "app.kubernetes.io/instance": "site"}},
			}}
			if !reflect.DeepEqual(peers, want) {
				t.Fatalf("unexpected fleetd ingress: %v", ingress)
			}
		case "ReverseProxy":
			host, _, _ := unstructured.NestedString(object, "spec", "upstream", "host")
			prefix, _, _ := unstructured.NestedString(object, "spec", "matcher", "path")
			auth, _, _ := unstructured.NestedBool(object, "spec", "directives", "authProxy")
			if host != "console-fleetd.modelsphere.svc" || prefix != "/api/inference-fleets/*" || !auth {
				t.Fatalf("unexpected Fleet proxy: %v", object)
			}
		case "ConfigMap":
			name, _, _ := unstructured.NestedString(object, "metadata", "name")
			if name != "console-fleetd" {
				continue
			}
			cfg := loadRenderedConfig(t, object)
			if !cfg.TrustConsoleProxy || cfg.ConsoleURL != "" ||
				cfg.Operations.Namespace != "old-console" || cfg.Operations.Owner != "old-console-console" {
				t.Fatalf("unexpected Fleet configuration: %+v", cfg)
			}
			if len(cfg.Backends) != 1 || cfg.Backends[0].URL != "http://swissd.console-system.svc:80/api" || cfg.Backends[0].APIKeyEnv != "FLEET_SWISS_KEY_0" {
				t.Fatalf("unexpected Swiss capability binding: %+v", cfg.Backends)
			}
		case "RoleBinding":
			name, _, _ := unstructured.NestedString(object, "metadata", "name")
			if name != "console-fleetd-fleet-shutdown" {
				continue
			}
			ns, _, _ := unstructured.NestedString(object, "metadata", "namespace")
			if ns != "old-console" {
				t.Fatalf("worker permissions are in %q, want old-console", ns)
			}
		case "ClusterRole", "ClusterRoleBinding":
			name, _, _ := unstructured.NestedString(object, "metadata", "name")
			if name != "console-fleetd-modelsphere-iam-read" {
				continue
			}
			if kind == "ClusterRole" {
				rules, _, _ := unstructured.NestedSlice(object, "rules")
				want := []any{
					map[string]any{"apiGroups": []any{"iam.theriseunion.io"}, "resources": []any{"iamrolebindings"}, "verbs": []any{"list"}},
					map[string]any{"apiGroups": []any{"iam.theriseunion.io"}, "resources": []any{"iamroles"}, "verbs": []any{"get"}},
				}
				if !reflect.DeepEqual(rules, want) {
					t.Fatalf("unexpected Fleet IAM read rules: %v", rules)
				}
			} else {
				subjects, _, _ := unstructured.NestedSlice(object, "subjects")
				want := []any{map[string]any{"kind": "ServiceAccount", "name": "console-fleetd", "namespace": "modelsphere"}}
				ref, _, _ := unstructured.NestedString(object, "roleRef", "name")
				if !reflect.DeepEqual(subjects, want) || ref != name {
					t.Fatalf("unexpected Fleet IAM read binding: %v", object)
				}
			}
		case "IAMRole":
			name, _, _ := unstructured.NestedString(object, "metadata", "name")
			backend, _, _ := unstructured.NestedSlice(object, "spec", "rules")
			rule := backend[0].(map[string]any)
			resources, _, _ := unstructured.NestedStringSlice(rule, "resources")
			resourceNames, _, _ := unstructured.NestedStringSlice(rule, "resourceNames")
			verbs, _, _ := unstructured.NestedStringSlice(rule, "verbs")
			if !reflect.DeepEqual(resources, []string{"backends"}) ||
				!reflect.DeepEqual(resourceNames, []string{"inference-fleets"}) ||
				!reflect.DeepEqual(verbs, roleVerbs[name]) {
				t.Fatalf("unexpected plugin permissions on %s: %v", name, rule)
			}
			delete(roleVerbs, name)
		default:
			continue
		}
		found[kind] = true
	}
	if len(roleVerbs) != 0 {
		t.Errorf("missing Fleet IAM roles: %v", roleVerbs)
	}
	for _, kind := range []string{"NetworkPolicy", "ReverseProxy", "ConfigMap", "RoleBinding", "ClusterRole", "ClusterRoleBinding"} {
		if !found[kind] {
			t.Errorf("missing %s", kind)
		}
	}
}
