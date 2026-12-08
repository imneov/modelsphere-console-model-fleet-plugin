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
	proxyMatchers := map[string]string{
		"console-fleetd":      "/api/inference-fleets/*",
		"console-fleetd-oapi": "/oapis/inference-fleets.modelsphere.dev/v1alpha1/*",
	}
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
			name, _, _ := unstructured.NestedString(object, "metadata", "name")
			host, _, _ := unstructured.NestedString(object, "spec", "upstream", "host")
			prefix, _, _ := unstructured.NestedString(object, "spec", "matcher", "path")
			method, _, _ := unstructured.NestedString(object, "spec", "matcher", "method")
			auth, _, _ := unstructured.NestedBool(object, "spec", "directives", "authProxy")
			if host != "console-fleetd.modelsphere.svc" || prefix == "" || prefix != proxyMatchers[name] || method != "*" || !auth {
				t.Fatalf("unexpected Fleet proxy: %v", object)
			}
			delete(proxyMatchers, name)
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
			if name == "console-fleetd-modelsphere-iam-read" {
				t.Fatalf("obsolete fleetd IAM read grant: %v", object)
			}
			continue
		case "IAMRole":
			name, _, _ := unstructured.NestedString(object, "metadata", "name")
			backend, _, _ := unstructured.NestedSlice(object, "spec", "rules")
			wantRules := 2
			if name == "inference-fleets-plugin-reader" {
				wantRules = 1
			}
			if len(backend) != wantRules {
				t.Fatalf("unexpected IAM rules on %s: %v", name, backend)
			}
			if len(backend) == 2 {
				directSwiss := backend[1].(map[string]any)
				verbs := []any{"get"}
				if name == "inference-fleets-plugin-creator" {
					verbs = append(verbs, "create")
				}
				want := map[string]any{"apiGroups": []any{"iam.theriseunion.io"}, "resources": []any{"backends"}, "resourceNames": []any{"swiss"}, "verbs": verbs}
				if !reflect.DeepEqual(directSwiss, want) {
					t.Fatalf("unexpected direct Swiss rule on %s: %v", name, directSwiss)
				}
			}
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
	if len(proxyMatchers) != 0 {
		t.Errorf("missing Fleet reverse proxies: %v", proxyMatchers)
	}
	for _, kind := range []string{"NetworkPolicy", "ReverseProxy", "ConfigMap", "RoleBinding"} {
		if !found[kind] {
			t.Errorf("missing %s", kind)
		}
	}
}
