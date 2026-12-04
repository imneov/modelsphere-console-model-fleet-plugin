package config

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func TestFleetChartAdditionalTarget(t *testing.T) {
	objects := renderFleetChart(t, `
swiss:
  endpoint: http://swiss-default:8080
backends:
  - name: swiss-test
    prefix: /api/deploy-test
    url: http://swiss-test:8080/api
inferenceFleets:
  namespace: llm-route
  defaultTarget: production
  targets:
    - id: test
      label: Test cluster
      namespace: test-models
      swissBackend: swiss-test
      context: test-gpu
      kubeconfigSecret: {name: test-fleet-credential, key: connection}
`)
	var configFound, volumeFound, grantFound, bindingFound bool
	for _, obj := range objects {
		name, _, _ := unstructured.NestedString(obj, "metadata", "name")
		switch {
		case obj["kind"] == "ConfigMap" && name == "console-fleetd":
			configFound = true
			contents, _, _ := unstructured.NestedString(obj, "data", "fleetd.yaml")
			file := filepath.Join(t.TempDir(), "fleetd.yaml")
			if err := os.WriteFile(file, []byte(contents), 0o600); err != nil {
				t.Fatal(err)
			}
			cfg, err := Load(file)
			if err != nil {
				t.Fatal(err)
			}
			want := FleetTarget{ID: "test", Label: "Test cluster", Namespace: "test-models", SwissBackend: "swiss-test", Context: "test-gpu", Kubeconfig: "/etc/fleet-targets/test/kubeconfig"}
			if cfg.InferenceFleets.DefaultTarget != "production" || !reflect.DeepEqual(cfg.InferenceFleets.Targets, []FleetTarget{want}) {
				t.Fatalf("unexpected Fleet configuration: %+v", cfg.InferenceFleets)
			}
		case obj["kind"] == "Deployment" && name == "console-fleetd":
			volumes, _, _ := unstructured.NestedFieldNoCopy(obj, "spec", "template", "spec", "volumes")
			for _, value := range volumes.([]any) {
				volume := value.(map[string]any)
				if volume["name"] != "fleet-target-kubeconfigs" {
					continue
				}
				volumeFound = true
				sources, _, _ := unstructured.NestedSlice(volume, "projected", "sources")
				want := []any{map[string]any{"secret": map[string]any{
					"name":  "test-fleet-credential",
					"items": []any{map[string]any{"key": "connection", "path": "test/kubeconfig"}},
				}}}
				if !reflect.DeepEqual(sources, want) {
					t.Fatalf("projected sources = %+v, want %+v", sources, want)
				}
			}
		case obj["kind"] == "ClusterRole" && name == "console-fleetd-fleet-identity":
			grantFound = true
			want := []any{map[string]any{"apiGroups": []any{""}, "resources": []any{"namespaces"}, "resourceNames": []any{"kube-system"}, "verbs": []any{"get"}}}
			if !reflect.DeepEqual(obj["rules"], want) {
				t.Fatalf("identity grant = %+v, want %+v", obj["rules"], want)
			}
		case obj["kind"] == "ClusterRoleBinding" && name == "console-fleetd-fleet-identity":
			bindingFound = true
		}
	}
	if !configFound || !volumeFound || !grantFound || !bindingFound {
		t.Fatalf("found config=%v, volume=%v, grant=%v, binding=%v", configFound, volumeFound, grantFound, bindingFound)
	}
}
