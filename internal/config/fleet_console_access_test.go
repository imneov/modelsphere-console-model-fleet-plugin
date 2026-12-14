package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func TestFleetChartConsoleCleanupUsesSecretReference(t *testing.T) {
	token := strings.Repeat("test-cleanup-", 4)
	t.Setenv("FLEET_CONSOLE_CLEANUP_TOKEN", token)
	values := `inferenceFleets:
  consoleAccess:
    site: pilot
    url: http://console.modelsphere.svc:8080
    cleanupTokenSecret:
      name: fleet-cleanup
      key: secret-token
`
	var configSeen, credentialSeen bool
	for _, obj := range renderFleetChart(t, values) {
		switch obj["kind"] {
		case "ConfigMap":
			name, _, _ := unstructured.NestedString(obj, "metadata", "name")
			if name != "console-fleetd" {
				continue
			}
			raw, _, _ := unstructured.NestedString(obj, "data", "fleetd.yaml")
			if raw == "" {
				continue
			}
			if strings.Contains(raw, token) {
				t.Fatal("cleanup credential leaked into fleetd.yaml")
			}
			path := filepath.Join(t.TempDir(), "fleetd.yaml")
			if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
				t.Fatal(err)
			}
			cfg, err := Load(path)
			if err != nil {
				t.Fatal(err)
			}
			access := cfg.InferenceFleets.ConsoleAccess
			if access == nil || access.Site != "pilot" || access.TokenEnv != "FLEET_CONSOLE_CLEANUP_TOKEN" {
				t.Fatal("cleanup configuration was not forwarded")
			}
			configSeen = true
		case "Deployment":
			rawContainers, _, _ := unstructured.NestedFieldNoCopy(obj, "spec", "template", "spec", "containers")
			containers, _ := rawContainers.([]any)
			for _, container := range containers {
				rawEnv, _, _ := unstructured.NestedFieldNoCopy(container.(map[string]any), "env")
				envs, _ := rawEnv.([]any)
				for _, raw := range envs {
					env := raw.(map[string]any)
					if env["name"] != "FLEET_CONSOLE_CLEANUP_TOKEN" {
						continue
					}
					name, _, _ := unstructured.NestedString(env, "valueFrom", "secretKeyRef", "name")
					key, _, _ := unstructured.NestedString(env, "valueFrom", "secretKeyRef", "key")
					credentialSeen = name == "fleet-cleanup" && key == "secret-token"
				}
			}
		}
	}
	if !configSeen || !credentialSeen {
		t.Fatalf("cleanup configuration present %v, credential reference present %v", configSeen, credentialSeen)
	}
}
