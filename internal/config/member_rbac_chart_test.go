package config

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func TestFleetMemberRBACIsNamespaceScoped(t *testing.T) {
	for i, namespaces := range []string{"[]", "[qwen-one, qwen-two, qwen-one]"} {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			objects := renderFleetChart(t, "inferenceFleets:\n  rbac:\n    allowDelete: true\n    allowNamespaceCleanup: true\n    memberNamespaces: "+namespaces+"\n")
			want := []string{}
			if namespaces != "[]" {
				want = []string{"qwen-one", "qwen-two"}
			}
			roles, bindings := []string{}, []string{}
			for _, obj := range objects {
				name, _, _ := unstructured.NestedString(obj, "metadata", "name")
				ns, _, _ := unstructured.NestedString(obj, "metadata", "namespace")
				kind := obj["kind"]
				rules, _, _ := unstructured.NestedSlice(obj, "rules")
				for _, raw := range rules {
					rule := raw.(map[string]any)
					groups, _, _ := unstructured.NestedStringSlice(rule, "apiGroups")
					resources, _, _ := unstructured.NestedStringSlice(rule, "resources")
					verbs, _, _ := unstructured.NestedStringSlice(rule, "verbs")
					if slices.Contains(groups, "*") || slices.Contains(resources, "*") || slices.Contains(verbs, "*") || slices.Contains(verbs, "bind") || slices.Contains(verbs, "escalate") {
						t.Fatalf("unbounded rule in %s: %v", name, rule)
					}
					if kind == "ClusterRole" {
						if !reflect.DeepEqual(resources, []string{"namespaces"}) {
							t.Fatalf("cluster-wide member resource grant: %v", obj)
						}
						if slices.Contains(verbs, "patch") || slices.Contains(verbs, "delete") {
							names, _, _ := unstructured.NestedStringSlice(rule, "resourceNames")
							if len(want) == 0 || !reflect.DeepEqual(names, want) {
								t.Fatalf("unscoped namespace write: %v", rule)
							}
						}
					}
					if slices.Contains(resources, "secrets") && (kind != "Role" || !slices.Contains(want, ns)) {
						t.Fatalf("Secret grant outside member namespaces: %v", obj)
					}
				}
				if name == "console-fleetd-fleet-members" {
					switch kind {
					case "Role":
						roles = append(roles, ns)
					case "RoleBinding":
						bindings = append(bindings, ns)
						ref, _, _ := unstructured.NestedMap(obj, "roleRef")
						subjects, _, _ := unstructured.NestedSlice(obj, "subjects")
						if !reflect.DeepEqual(ref, map[string]any{"apiGroup": "rbac.authorization.k8s.io", "kind": "Role", "name": name}) ||
							!reflect.DeepEqual(subjects, []any{map[string]any{"kind": "ServiceAccount", "name": "console-fleetd", "namespace": "modelsphere"}}) {
							t.Fatalf("incorrect member binding: %v", obj)
						}
					}
				}
				if kind == "ConfigMap" && name == "console-fleetd" {
					cfg := loadRenderedConfig(t, obj)
					access := cfg.InferenceFleets.MemberAccess
					if access == nil || access.Name != "console-fleetd-fleet-members" || access.ServiceAccount != "console-fleetd" || access.ServiceAccountNamespace != "modelsphere" || len(access.Rules) == 0 {
						t.Fatalf("missing cleanup RBAC identity: %+v", access)
					}
				}
			}
			if !reflect.DeepEqual(roles, want) || !reflect.DeepEqual(bindings, want) {
				t.Fatalf("roles=%v bindings=%v, want %v", roles, bindings, want)
			}
		})
	}
}

func TestFleetDeploymentUsesTheBoundServiceAccount(t *testing.T) {
	objects := renderFleetChart(t, "inferenceFleets:\n  rbac:\n    allowDelete: true\n    memberNamespaces: [qwen-service]\n")
	var account, deployment bool
	for _, obj := range objects {
		switch obj["kind"] {
		case "ServiceAccount":
			name, _, _ := unstructured.NestedString(obj, "metadata", "name")
			account = name == "console-fleetd"
		case "Deployment":
			name, _, _ := unstructured.NestedString(obj, "spec", "template", "spec", "serviceAccountName")
			if name != "console-fleetd" {
				t.Fatalf("fleetd does not use its own ServiceAccount: %q", name)
			}
			mount, present, _ := unstructured.NestedBool(obj, "spec", "template", "spec", "automountServiceAccountToken")
			if present && !mount {
				t.Fatal("fleetd cannot receive the in-cluster ServiceAccount credential")
			}
			deployment = true
		case "RoleBinding", "ClusterRoleBinding":
			subjects, _, _ := unstructured.NestedSlice(obj, "subjects")
			if !reflect.DeepEqual(subjects, []any{map[string]any{"kind": "ServiceAccount", "name": "console-fleetd", "namespace": "modelsphere"}}) {
				t.Fatalf("RBAC does not bind fleetd's ServiceAccount: %v", obj)
			}
		}
	}
	if !account || !deployment {
		t.Fatalf("automatic identity provisioning missing: account=%t deployment=%t", account, deployment)
	}
}

func TestFleetMemberRBACRejectsUnboundedValues(t *testing.T) {
	if _, err := exec.LookPath("helm"); err != nil {
		t.Skip("helm is not installed")
	}
	for i, value := range []string{
		"memberNamespaces: ['*']",
		"namespaceCleanupResources: [{apiGroup: '*', resources: [pods]}]",
		"namespaceCleanupResources: [{apiGroup: '', resources: ['*']}]",
		"namespaceCleanupResources: [{apiGroup: '', resources: ['pods/exec']}]",
	} {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			file := filepath.Join(t.TempDir(), "values.yaml")
			data := "inferenceFleets:\n  rbac:\n    allowDelete: true\n    allowNamespaceCleanup: true\n    " + value + "\n"
			if err := os.WriteFile(file, []byte(data), 0o600); err != nil {
				t.Fatal(err)
			}
			out, err := exec.Command("helm", "template", "console", "../..", "-f", file).CombinedOutput()
			if err == nil || !strings.Contains(string(out), "execution error") {
				t.Fatalf("unsafe values accepted: %v\n%s", err, out)
			}
		})
	}
}
