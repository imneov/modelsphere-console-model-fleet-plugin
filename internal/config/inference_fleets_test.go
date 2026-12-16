package config

import (
	"bytes"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestFleetConfigKeepsPublicationState(t *testing.T) {
	for _, tc := range []struct {
		name, document string
		configured     bool
		consumers      []string
	}{
		{name: "namespace only", document: "inferenceFleets:\n  namespace: llm-route\n", configured: true},
		{name: "consumers absent", document: "inferenceFleets:\n  namespace: llm-route\n  gateway:\n    namespace: higress-system\n", configured: true},
		{name: "consumers null", document: "inferenceFleets:\n  namespace: llm-route\n  gateway:\n    authConsumers: null\n", configured: true},
		{name: "explicit deny all", document: "inferenceFleets:\n  namespace: llm-route\n  gateway:\n    authConsumers: []\n", configured: true, consumers: []string{}},
		{name: "named consumers", document: "inferenceFleets:\n  namespace: llm-route\n  gateway:\n    authConsumers: [ops]\n", configured: true, consumers: []string{"ops"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			file := filepath.Join(t.TempDir(), "fleetd.yaml")
			if err := os.WriteFile(file, []byte("consoleURL: http://console.example:8080\n"+tc.document), 0o600); err != nil {
				t.Fatal(err)
			}
			cfg, err := Load(file)
			if err != nil {
				t.Fatal(err)
			}
			if err := cfg.Validate(); err != nil {
				t.Fatalf("incomplete Fleet publication must not block Console: %v", err)
			}
			if (cfg.InferenceFleets != nil) != tc.configured {
				t.Fatalf("inferenceFleets = %+v", cfg.InferenceFleets)
			}
			if tc.configured && !reflect.DeepEqual(cfg.InferenceFleets.Gateway.AuthConsumers, tc.consumers) {
				t.Fatalf("consumers = %#v, want %#v", cfg.InferenceFleets.Gateway.AuthConsumers, tc.consumers)
			}
		})
	}
}

func TestFleetTargetsRequireExplicitDistinctBindings(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func(*InferenceFleets, *FleetTarget)
		want string
	}{
		{name: "two valid targets"},
		{name: "invalid default ID", edit: func(f *InferenceFleets, _ *FleetTarget) { f.DefaultTarget = "bad/id" }, want: "defaultTarget"},
		{name: "same ID", edit: func(_ *InferenceFleets, t *FleetTarget) { t.ID = "east" }, want: "unique DNS label"},
		{name: "same Swiss", edit: func(_ *InferenceFleets, t *FleetTarget) { t.SwissBackend = "swiss-east" }, want: "distinct configured"},
		{name: "unregistered Swiss", edit: func(_ *InferenceFleets, t *FleetTarget) { t.SwissBackend = "missing" }, want: "distinct configured"},
		{name: "missing expected backend", edit: func(f *InferenceFleets, _ *FleetTarget) { f.SwissBackend = "missing" }, want: "default target"},
		{name: "implicit kubeconfig", edit: func(_ *InferenceFleets, t *FleetTarget) { t.Kubeconfig = "" }, want: "explicit file"},
		{name: "invalid namespace", edit: func(_ *InferenceFleets, t *FleetTarget) { t.Namespace = "bad/name" }, want: "namespace must be a DNS label"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fleets := &InferenceFleets{
				DefaultTarget: "east", Namespace: "llm-route", SwissBackend: "swiss-east",
				Targets: []FleetTarget{{ID: "west", Namespace: "llm-route", Kubeconfig: "/etc/fleets/west/kubeconfig", SwissBackend: "swiss-west"}},
			}
			if tc.edit != nil {
				tc.edit(fleets, &fleets.Targets[0])
			}
			cfg := Config{ConsoleURL: "http://console.example:8080", InferenceFleets: fleets, Backends: []Backend{
				{Name: "swiss-east", Prefix: "/api/deploy", URL: "https://swiss-east.example/api"},
				{Name: "swiss-west", Prefix: "/api/deploy-west", URL: "https://swiss-west.example/api"},
			}}
			err := cfg.Validate()
			if (err == nil) != (tc.want == "") || err != nil && !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("Validate() = %v, want %q", err, tc.want)
			}
		})
	}
}

func renderFleetChart(t *testing.T, values string) []map[string]any {
	if _, err := exec.LookPath("helm"); err != nil {
		t.Skip("helm is not installed")
	}
	dir := filepath.Join("..", "..")
	valuesFile := filepath.Join(t.TempDir(), "fleet-values.yaml")
	if err := os.WriteFile(valuesFile, []byte(values), 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(
		"helm", "template", "console", dir,
		"--namespace", "modelsphere",
		"--api-versions", "modelsphere.dev/v1alpha1/Plugin",
		"--api-versions", "iam.theriseunion.io/v1alpha1/ReverseProxy",
		"--api-versions", "iam.theriseunion.io/v1alpha1/IAMRole",
		"--values", valuesFile,
	).CombinedOutput()
	if err != nil {
		t.Fatalf("helm template: %v\n%s", err, out)
	}
	var objects []map[string]any
	dec := yaml.NewDecoder(bytes.NewReader(out))
	for {
		var obj map[string]any
		if err := dec.Decode(&obj); err == io.EOF {
			break
		} else if err != nil {
			t.Fatal(err)
		}
		if obj != nil {
			objects = append(objects, obj)
		}
	}
	return objects
}

func TestFleetChartReadAndCreateGrants(t *testing.T) {
	for _, tc := range []struct {
		name, values string
		configured   bool
		verbs        []any
		consumers    []string
	}{
		{name: "defaults", values: "{}", configured: true, verbs: []any{"get", "list", "create", "patch", "delete"}},
		{name: "read only", values: "inferenceFleets:\n  rbac:\n    allowCreate: false\n    allowShutdown: false\n    allowDelete: false\n", configured: true, verbs: []any{"get", "list"}},
		{name: "publication", values: "inferenceFleets:\n  gateway:\n    namespace: higress-system\n    authConsumers: [ops]\n    upstreamAuthSecretRef: llm-route/openresty-api-keys:keys\n  rbac:\n    allowShutdown: false\n    allowDelete: false\n", configured: true, verbs: []any{"get", "list", "create"}, consumers: []string{"ops"}},
		{name: "shutdown", values: "inferenceFleets:\n  rbac:\n    allowCreate: false\n    allowDelete: false\n", configured: true, verbs: []any{"get", "list", "patch"}},
		{name: "explicit deny all", values: "inferenceFleets:\n  gateway:\n    authConsumers: []\n", configured: true, verbs: []any{"get", "list", "create", "patch", "delete"}, consumers: []string{}},
		{name: "external rbac", values: "inferenceFleets:\n  namespace: llm-route\n  rbac:\n    create: false\n", configured: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			objects := renderFleetChart(t, tc.values)
			var configFound, roleFound, bindingFound bool
			for _, obj := range objects {
				meta, _ := obj["metadata"].(map[string]any)
				if obj["kind"] == "ConfigMap" && meta["name"] == "console-fleetd" {
					configFound = true
					data := obj["data"].(map[string]any)
					file := filepath.Join(t.TempDir(), "fleetd.yaml")
					if err := os.WriteFile(file, []byte(data["fleetd.yaml"].(string)), 0o600); err != nil {
						t.Fatal(err)
					}
					cfg, err := Load(file)
					if err != nil {
						t.Fatal(err)
					}
					if (cfg.InferenceFleets != nil) != tc.configured {
						t.Fatalf("inferenceFleets = %+v", cfg.InferenceFleets)
					}
					if tc.configured {
						fleet := cfg.InferenceFleets
						if fleet.Namespace != "llm-route" || fleet.SwissBackend != "" || !reflect.DeepEqual(fleet.Gateway.AuthConsumers, tc.consumers) {
							t.Fatalf("inferenceFleets = %+v, consumers %#v", fleet, fleet.Gateway.AuthConsumers)
						}
						if tc.name == "publication" && (fleet.Gateway.Namespace != "higress-system" || fleet.Gateway.UpstreamAuthSecretRef != "llm-route/openresty-api-keys:keys") {
							t.Fatalf("gateway = %+v", fleet.Gateway)
						}
					}
				}
				if meta["name"] != "console-fleetd-fleets" {
					continue
				}
				if meta["namespace"] != "llm-route" {
					t.Fatalf("Fleet grant escaped namespace: %+v", meta)
				}
				switch obj["kind"] {
				case "Role":
					roleFound = true
					rules := obj["rules"].([]any)
					want := map[string]any{"apiGroups": []any{"routing.modelsphere.dev"}, "resources": []any{"modelfleets"}, "verbs": tc.verbs}
					if len(rules) != 1 || !reflect.DeepEqual(rules[0], want) {
						t.Fatalf("Fleet role = %+v, want %+v", rules, want)
					}
				case "RoleBinding":
					bindingFound = true
					want := []any{map[string]any{"kind": "ServiceAccount", "name": "console-fleetd", "namespace": "modelsphere"}}
					if !reflect.DeepEqual(obj["subjects"], want) {
						t.Fatalf("subjects = %+v", obj["subjects"])
					}
					ref := obj["roleRef"].(map[string]any)
					if ref["kind"] != "Role" || ref["name"] != "console-fleetd-fleets" {
						t.Fatalf("roleRef = %+v", ref)
					}
				}
			}
			wantGrant := tc.verbs != nil
			if !configFound || roleFound != wantGrant || bindingFound != wantGrant {
				t.Fatalf("config=%v, role=%v, binding=%v, want grant=%v", configFound, roleFound, bindingFound, wantGrant)
			}
		})
	}
}

func loadRenderedConfig(t *testing.T, obj map[string]any) *Config {
	t.Helper()
	data := obj["data"].(map[string]any)
	file := filepath.Join(t.TempDir(), "fleetd.yaml")
	if err := os.WriteFile(file, []byte(data["fleetd.yaml"].(string)), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(file)
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func TestPrometheusConfigValidationAndChartRender(t *testing.T) {
	cfg := Config{
		InferenceFleets: &InferenceFleets{Namespace: "llm-route"},
		Prometheus:      Prometheus{URL: "http://prometheus.monitoring.svc:9090"},
	}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("valid prometheus.url rejected: %v", err)
	}

	bad := Config{
		InferenceFleets: &InferenceFleets{Namespace: "llm-route"},
		Prometheus:      Prometheus{URL: "ftp://prometheus.monitoring.svc:9090"},
	}
	if err := bad.Validate(); err == nil || !strings.Contains(err.Error(), "invalid prometheus.url") {
		t.Fatalf("invalid prometheus.url = %v, want invalid prometheus.url", err)
	}

	objects := renderFleetChart(t, "prometheus:\n  url: http://kube-prometheus-stack-prometheus.monitoring.svc:9090\n")
	for _, obj := range objects {
		meta, _ := obj["metadata"].(map[string]any)
		if obj["kind"] == "ConfigMap" && meta["name"] == "console-fleetd" {
			rendered := loadRenderedConfig(t, obj)
			if rendered.Prometheus.URL != "http://kube-prometheus-stack-prometheus.monitoring.svc:9090" {
				t.Fatalf("rendered prometheus.url = %q", rendered.Prometheus.URL)
			}
			return
		}
	}
	t.Fatal("console-fleetd ConfigMap not found in rendered chart")
}

func TestFleetChartLeastPrivilegeDefaultsAndOptInCleanup(t *testing.T) {
	defaultObjs := renderFleetChart(t, "{}")
	var foundAccessRole bool
	for _, obj := range defaultObjs {
		meta, _ := obj["metadata"].(map[string]any)
		if obj["kind"] == "Namespace" {
			t.Fatalf("default chart render must not create Namespace unless inferenceFleets.createNamespace=true: %+v", meta)
		}
		if obj["kind"] == "ClusterRole" && meta["name"] == "console-fleetd-access-modelsphere" {
			foundAccessRole = true
			for _, rawRule := range obj["rules"].([]any) {
				rule := rawRule.(map[string]any)
				resources := rule["resources"].([]any)
				verbs := rule["verbs"].([]any)
				_, hasResourceNames := rule["resourceNames"]
				for _, res := range resources {
					if res == "namespaces" {
						for _, v := range verbs {
							if v == "patch" || v == "delete" {
								t.Fatalf("default access ClusterRole must not grant namespaces %v: %+v", v, rule)
							}
						}
					}
					if (res == "clusterroles" || res == "clusterrolebindings") && !hasResourceNames {
						t.Fatalf("default access ClusterRole must not grant unrestricted %v access: %+v", res, rule)
					}
				}
			}
		}
	}
	if !foundAccessRole {
		t.Fatal("expected member-access ClusterRole in default render")
	}

	optInObjs := renderFleetChart(t, "inferenceFleets:\n  createNamespace: true\n  rbac:\n    allowNamespaceCleanup: true\n")
	var foundNS, foundCleanupDelete bool
	for _, obj := range optInObjs {
		meta, _ := obj["metadata"].(map[string]any)
		if obj["kind"] == "Namespace" && meta["name"] == "llm-route" {
			foundNS = true
		}
		if obj["kind"] == "ClusterRole" && meta["name"] == "console-fleetd-access-modelsphere" {
			for _, rawRule := range obj["rules"].([]any) {
				rule := rawRule.(map[string]any)
				for _, res := range rule["resources"].([]any) {
					if res == "namespaces" {
						for _, v := range rule["verbs"].([]any) {
							if v == "delete" {
								foundCleanupDelete = true
							}
						}
					}
				}
			}
		}
	}
	if !foundNS || !foundCleanupDelete {
		t.Fatalf("opt-in render missing expected resources: foundNS=%v foundCleanupDelete=%v", foundNS, foundCleanupDelete)
	}
}

func TestFleetChartDefaultRendersWithoutSecretsOrVAPOnOlderKube(t *testing.T) {
	if _, err := exec.LookPath("helm"); err != nil {
		t.Skip("helm is not installed")
	}
	objs := renderFleetChart(t, "{}")
	for _, obj := range objs {
		kind, _ := obj["kind"].(string)
		if kind == "ValidatingAdmissionPolicy" || kind == "ValidatingAdmissionPolicyBinding" {
			t.Fatalf("chart must not render %s", kind)
		}
		if kind == "Role" || kind == "ClusterRole" {
			rules, _ := obj["rules"].([]any)
			for _, raw := range rules {
				rule := raw.(map[string]any)
				for _, res := range rule["resources"].([]any) {
					if res == "secrets" {
						t.Fatalf("unexpected secrets RBAC rule in %s %v: %v", kind, obj["metadata"], rule)
					}
				}
			}
		}
	}
	dir := filepath.Join("..", "..")
	if out, err := exec.Command("helm", "template", "console", dir, "--namespace", "modelsphere", "--kube-version", "1.28.0").CombinedOutput(); err != nil {
		t.Fatalf("expected Kubernetes 1.28 render to succeed: %v\n%s", err, out)
	}
}

func TestFleetChartDefaultSwissBackendPrefix(t *testing.T) {
	objs := renderFleetChart(t, "swiss:\n  endpoint: http://swissd.modelsphere.svc:8080\n")
	for _, obj := range objs {
		meta, _ := obj["metadata"].(map[string]any)
		if obj["kind"] == "ConfigMap" && meta["name"] == "console-fleetd" {
			cfg := loadRenderedConfig(t, obj)
			if len(cfg.Backends) != 1 || cfg.Backends[0].Prefix != "/oapis/swiss.modelsphere.dev/v1alpha1" {
				t.Fatalf("rendered swiss backends = %+v, want /oapis/swiss.modelsphere.dev/v1alpha1", cfg.Backends)
			}
			bad := *cfg
			bad.Backends = []Backend{{Name: "swiss", URL: "http://swissd.modelsphere.svc:8080/api", Prefix: "/oapis/other.modelsphere.dev/v1alpha1"}}
			if err := bad.Validate(); err == nil {
				t.Fatal("expected non-canonical /oapis prefix to be rejected")
			}
			return
		}
	}
	t.Fatal("console-fleetd ConfigMap not found")
}
