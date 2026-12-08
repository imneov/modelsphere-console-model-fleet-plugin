package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
	authv1 "k8s.io/api/authorization/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery/fake"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	kfake "k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

func TestFleetNamespacePrepareAndCapture(t *testing.T) {
	srv, dyn := fleetCreateTestServer(t, nil)
	typed := kfake.NewClientset()
	typed.PrependReactor("create", "selfsubjectaccessreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
		return true, &authv1.SelfSubjectAccessReview{Status: authv1.SubjectAccessReviewStatus{Allowed: true}}, nil
	})
	srv.kube.WithTyped(typed)
	dyn.PrependReactor("create", "namespaces", func(a ktesting.Action) (bool, runtime.Object, error) {
		obj := a.(ktesting.CreateAction).GetObject().(*unstructured.Unstructured)
		obj.SetUID("managed-ns")
		obj.SetResourceVersion("7")
		return false, nil, nil
	})
	h := srv.Handler()
	token := "admin"
	req := `{"name":"qwen-dual","operationId":"operation-1"}`
	path := fleetOAPIPrefix + "/model-fleet-namespace-preparations"
	namespace := func(path string) {
		t.Helper()
		r := do(h, "POST", path, token, req)
		var result fleetNamespaceResult
		if r.Code != 200 || json.Unmarshal(r.Body.Bytes(), &result) != nil || result.Namespace != "qwen-dual" || result.ManagedNamespaceUID != "managed-ns" {
			t.Fatalf("prepare: %v %s", r.Code, r.Body)
		}
	}
	namespace(path)
	namespace(fleetOAPIPrefix + "/modelfleet-namespace-preparations")
	namespace(fleetOAPIPrefix + "/modelfleetnamespacepreparations")
	namespace("/api/inference-fleets/prepare-namespace")
	fleetTestError(t, do(h, "POST", path, token, strings.Replace(req, "operation-1", "second", 1)), 409, "NamespaceConflict")
	fleetTestError(t, do(h, "POST", path, token, strings.Replace(req, "qwen-dual", "llm-route", 1)), 400, "InvalidRequest")
	// Namespace receipts from another operation cannot authorize namespace cleanup.
	final := strings.Replace(strings.Replace(fleetTestRequest(), `"models"`, `"qwen-dual"`, 1), `"modelName"`, `"managedNamespaceUID":"managed-ns","modelName"`, 1)
	fleetTestError(t, do(h, "POST", "/api/inference-fleets", token, strings.Replace(final, "operation-1", "second", 1)), 409, "NamespaceConflict")
	res := do(h, "POST", "/api/inference-fleets", token, final)
	var view struct {
		Creation fleetCreation `json:"creation"`
	}
	if res.Code != http.StatusCreated || json.Unmarshal(res.Body.Bytes(), &view) != nil || view.Creation.ManagedNamespaceUID != "managed-ns" || view.Creation.NamespaceClaim == "" {
		t.Fatalf("capture: %v %s", res.Code, res.Body)
	}
	fleetTestError(t, do(h, "POST", path, token, req), 409, "FleetAlreadyExists")
}

func nsTestObject(kind, name string) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": kind, "metadata": map[string]any{"name": name}}}
}

func TestFleetNamespaceUnmanagedAndActor(t *testing.T) {
	scope := fleetScope{id: "east"}
	external := nsTestObject("Namespace", "external")
	external.SetUID("existing")
	dyn := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), external)
	kube := cluster.NewKubeFrom(dyn)
	got, err := prepareFleetNamespace(t.Context(), kube, "external", "claim", nil)
	if err == nil || got.ManagedNamespaceUID != "" || len(dyn.Actions()) != 1 || dyn.Actions()[0].GetVerb() != "get" {
		t.Fatalf("external namespace claimed: %+v, %v", got, err)
	}
	external.SetLabels(map[string]string{managedByLabel: namespaceManager})
	external.SetAnnotations(map[string]string{namespaceClaimAnnotation: fleetNamespaceClaim(scope, "alice", "external", "operation")})
	if _, err := dyn.Resource(fleetNamespacesGVR).Update(t.Context(), external, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	r := fleetCreation{OperationID: "operation", Request: fleetRequest{Name: "external", Members: []fleetMemberInput{{Namespace: "external"}}}}
	if err := captureFleetNamespace(t.Context(), kube, scope, "bob", "existing", &r); err == nil {
		t.Fatal("accepted a claim from a different actor")
	}
}

func TestFleetNamespaceCleanup(t *testing.T) {
	for _, test := range []struct {
		name     string
		mutate   string
		retained bool
	}{
		{"empty with standard objects", "", false},
		{"unknown custom object", "cr", true},
		{"customized default service account", "sa", true},
		{"additional root certificate data", "cm", true},
		{"modified ca.crt", "custom-ca", true},
		{"unreadable resource", "forbidden", true},
		{"automatic cleanup retries unreadable resource", "temporary-forbidden", false},
		{"incomplete discovery", "discovery", true},
		{"replacement namespace", "uid", true},
		{"external namespace", "unclaimed", true},
		{"modified member role", "role", true},
		{"member binding grants another subject", "binding", true},
		{"unrelated role", "other-role", true},
	} {
		t.Run(test.name, func(t *testing.T) {
			scope := fleetScope{}
			scope.config.Namespace = fleetTestNamespace
			scope.config.MemberAccess = &config.MemberAccess{
				Name: "fleetd-fleet-members", ServiceAccount: "fleetd", ServiceAccountNamespace: "modelsphere",
				Rules: []config.MemberAccessRule{{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"list"}}},
			}
			if test.mutate == "temporary-forbidden" || test.mutate == "cr" {
				scope.config.MemberAccess.Automatic = true
				scope.config.MemberAccess.ListAllNamespaceResources = true
				scope.config.MemberAccess.NamespaceVerbs = []string{"patch", "delete"}
			}
			const name = "qwen-dual"
			ns := nsTestObject("Namespace", name)
			ns.SetUID("uid-ns")
			ns.SetResourceVersion("7")
			ns.SetLabels(map[string]string{managedByLabel: namespaceManager})
			ns.SetAnnotations(map[string]string{namespaceClaimAnnotation: "claim"})
			fleet := fleetTestObject(name)
			record := fleetCreation{ManagedNamespaceUID: "uid-ns", NamespaceClaim: "claim", OperationID: "op", Request: fleetRequest{Name: name, Members: []fleetMemberInput{{Name: "member-01", Namespace: name, Release: name + "-01"}}}}
			defaultSA := nsTestObject("ServiceAccount", "default")
			defaultSA.SetNamespace(name)
			ca := nsTestObject("ConfigMap", "kube-root-ca.crt")
			ca.SetNamespace(name)
			ca.Object["data"] = map[string]any{"ca.crt": "certificate"}
			referenceCA := ca.DeepCopy()
			referenceCA.SetNamespace(fleetTestNamespace)
			role := nsTestObject("Role", scope.config.MemberAccess.Name)
			role.SetAPIVersion("rbac.authorization.k8s.io/v1")
			role.SetNamespace(name)
			role.Object["rules"] = []any{map[string]any{"apiGroups": []any{""}, "resources": []any{"pods"}, "verbs": []any{"list"}}}
			binding := nsTestObject("RoleBinding", role.GetName())
			binding.SetAPIVersion(role.GetAPIVersion())
			binding.SetNamespace(name)
			binding.Object["roleRef"] = map[string]any{"apiGroup": "rbac.authorization.k8s.io", "kind": "Role", "name": role.GetName()}
			binding.Object["subjects"] = []any{map[string]any{"kind": "ServiceAccount", "name": "fleetd", "namespace": "modelsphere"}}
			objects := []runtime.Object{ns, defaultSA, ca, referenceCA, role, binding}
			gadget := schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "gadgets"}
			switch test.mutate {
			case "cr":
				obj := nsTestObject("Gadget", "do-not-delete")
				obj.SetAPIVersion("example.com/v1")
				obj.SetNamespace(name)
				objects = append(objects, obj)
			case "sa":
				defaultSA.SetAnnotations(map[string]string{"example.com/iam": "role"})
			case "cm":
				ca.Object["data"].(map[string]any)["backup"] = "backup"
			case "custom-ca":
				ca.Object["data"].(map[string]any)["ca.crt"] = "changed"
			case "uid":
				ns.SetUID("replacement")
			case "unclaimed":
				record.ManagedNamespaceUID = ""
			case "role":
				role.Object["rules"].([]any)[0].(map[string]any)["resources"] = []any{"secrets"}
			case "binding":
				binding.Object["subjects"].([]any)[0].(map[string]any)["name"] = "other-service"
			case "other-role":
				other := role.DeepCopy()
				other.SetName("unrelated")
				objects = append(objects, other)
			}
			data, _ := json.Marshal(record)
			fleet.SetAnnotations(map[string]string{fleetCreationAnnotation: string(data)})
			listKinds := map[schema.GroupVersionResource]string{shutdownPodsGVR: "PodList", gadget: "GadgetList", {Version: "v1", Resource: "serviceaccounts"}: "ServiceAccountList", {Version: "v1", Resource: "configmaps"}: "ConfigMapList"}
			listKinds[schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "roles"}] = "RoleList"
			listKinds[schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "rolebindings"}] = "RoleBindingList"
			dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), listKinds, objects...)
			discover := kfake.NewSimpleClientset()
			dc := discover.Discovery().(*fake.FakeDiscovery)
			resources := func(names ...string) []metav1.APIResource {
				var result []metav1.APIResource
				for _, v := range names {
					result = append(result, metav1.APIResource{Name: v, Namespaced: true, Verbs: metav1.Verbs{"list"}})
				}
				return result
			}
			dc.Resources = []*metav1.APIResourceList{{GroupVersion: "v1", APIResources: resources("pods", "serviceaccounts", "configmaps", "events")}, {GroupVersion: "example.com/v1", APIResources: resources("gadgets")}}
			dc.Resources = append(dc.Resources, &metav1.APIResourceList{GroupVersion: "rbac.authorization.k8s.io/v1", APIResources: resources("roles", "rolebindings")})
			if test.mutate == "discovery" {
				dc.PrependReactor("get", "resource", func(a ktesting.Action) (bool, runtime.Object, error) {
					return true, nil, errors.New("discovery partial")
				})
			}
			if test.mutate == "forbidden" || test.mutate == "temporary-forbidden" {
				attempts := 0
				dyn.PrependReactor("list", "gadgets", func(a ktesting.Action) (bool, runtime.Object, error) {
					attempts++
					if test.mutate == "temporary-forbidden" && attempts > 1 {
						return false, nil, nil
					}
					return true, nil, apierrors.NewForbidden(gadget.GroupResource(), "", errors.New("unavailable"))
				})
			}
			deletes := 0
			dyn.PrependReactor("delete", "namespaces", func(a ktesting.Action) (bool, runtime.Object, error) {
				deletes++
				p := a.(ktesting.DeleteAction).GetDeleteOptions().Preconditions
				if p == nil || p.UID == nil || string(*p.UID) != "uid-ns" || p.ResourceVersion == nil || *p.ResourceVersion != "7" {
					t.Fatalf("namespace delete lacks original preconditions: %+v", p)
				}
				return false, nil, nil
			})
			kube := cluster.NewKubeFrom(dyn).WithTyped(discover)
			done, message, err := cleanupFleetNamespace(t.Context(), kube, scope, fleet, fleetShutdownOperation{})
			if test.mutate == "temporary-forbidden" {
				if done || err != nil || deletes != 0 || !strings.Contains(message, "gadgets.example.com") {
					t.Fatalf("unreadable namespace did not stay pending: %t, %q, %v", done, message, err)
				}
				kept, err := dyn.Resource(fleetNamespacesGVR).Get(t.Context(), name, metav1.GetOptions{})
				if err != nil || kept.GetAnnotations()[namespaceClaimAnnotation] != record.NamespaceClaim {
					t.Fatalf("retry lost the namespace claim: %v", err)
				}
				done, message, err = cleanupFleetNamespace(t.Context(), kube, scope, fleet, fleetShutdownOperation{})
			}
			if err != nil || test.retained != done || test.retained != (deletes == 0) {
				t.Fatalf("done=%t deletes=%d message=%s err=%v", done, deletes, message, err)
			}
			if done && strings.Contains(message, "ownership released") {
				result, err := prepareFleetNamespace(t.Context(), kube, name, "next-operation", nil)
				if err == nil || result.ManagedNamespaceUID != "" {
					t.Fatalf("retained namespace was accepted by another creation: %+v error=%v", result, err)
				}
			}
			if !done {
				done, message, err = cleanupFleetNamespace(t.Context(), kube, scope, fleet, fleetShutdownOperation{})
				if !done || err != nil || !strings.Contains(message, "removed") {
					t.Fatalf("retry did not observe deletion: %t, %s, %v", done, message, err)
				}
			}
		})
	}
}

func TestFleetServiceNameValidationAtEveryEntry(t *testing.T) {
	for _, name := range []string{"", "Qwen", "模型", "qwen/chat", "qwen_chat", "qwen.chat", "1qwen", "-qwen", "qwen-", strings.Repeat("a", 51), "default", "llm-route", "kube-custom"} {
		for _, endpoint := range []string{"validate-name", "prepare-namespace", ""} {
			t.Run(name+"/"+endpoint, func(t *testing.T) {
				srv, dyn := fleetTestServer(t, nil)
				input := map[string]any{"name": name}
				if endpoint == "prepare-namespace" {
					input["operationId"] = "op"
				}
				if endpoint == "" {
					input["modelName"] = name
					input["members"] = []fleetMemberInput{{Name: "member-01", Namespace: "models", Release: "qwen-01"}}
				}
				body, _ := json.Marshal(input)
				fleetTestError(t, do(srv.Handler(), "POST", "/api/inference-fleets/"+endpoint, "admin", string(body)), 400, "InvalidRequest")
				if len(dyn.Actions()) != 0 {
					t.Fatal("invalid name accessed Kubernetes")
				}
			})
		}
	}
	for _, name := range []string{"a", "qwen-chat", strings.Repeat("a", 50)} {
		srv, dyn := fleetTestServer(t, nil)
		body, _ := json.Marshal(map[string]string{"name": name})
		r := do(srv.Handler(), "POST", "/api/inference-fleets/validate-name", "admin", string(body))
		if r.Code != 200 {
			t.Fatalf("valid name %q: %d %s", name, r.Code, r.Body)
		}
		for _, action := range dyn.Actions() {
			if action.GetVerb() != "list" && action.GetVerb() != "get" {
				t.Fatal("validation wrote resources")
			}
		}
	}
}

func TestFleetNameAvailabilityConflicts(t *testing.T) {
	for _, endpoint := range []string{"validate-name", "prepare-namespace"} {
		for _, kind := range []string{"fleet", "alias", "namespace"} {
			t.Run(endpoint+"/"+kind, func(t *testing.T) {
				srv, dyn := fleetCreateTestServer(t, nil)
				name, code := "qwen-dual", "FleetAlreadyExists"
				if kind == "namespace" {
					code = "NamespaceConflict"
					_, err := dyn.Resource(fleetNamespacesGVR).Create(t.Context(), nsTestObject("Namespace", name), metav1.CreateOptions{})
					if err != nil {
						t.Fatal(err)
					}
				} else {
					fleet := fleetTestObject(name)
					if kind == "alias" {
						fleet.SetName("legacy-hash")
						_ = unstructured.SetNestedField(fleet.Object, name, "spec", "modelName")
					}
					if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), fleet, metav1.CreateOptions{}); err != nil {
						t.Fatal(err)
					}
				}
				dyn.ClearActions()
				body := `{"name":"qwen-dual"}`
				if endpoint == "prepare-namespace" {
					body = `{"name":"qwen-dual","operationId":"op"}`
				}
				fleetTestError(t, do(srv.Handler(), "POST", "/api/inference-fleets/"+endpoint, "admin", body), 409, code)
				for _, action := range dyn.Actions() {
					if action.GetVerb() != "list" && action.GetVerb() != "get" {
						t.Fatal("conflict wrote resources")
					}
				}
			})
		}
	}
}

func TestMemberAccessWaitChecksAllGrants(t *testing.T) {
	for _, denied := range []string{"", "deployments", "secrets", "configmaps"} {
		t.Run(denied, func(t *testing.T) {
			typed := kfake.NewClientset()
			seen := map[string]bool{}
			var seenMu sync.Mutex
			typed.PrependReactor("create", "selfsubjectaccessreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
				r := a.(ktesting.CreateAction).GetObject().(*authv1.SelfSubjectAccessReview)
				attrs := r.Spec.ResourceAttributes
				seenMu.Lock()
				seen[attrs.Resource] = true
				seenMu.Unlock()
				return true, &authv1.SelfSubjectAccessReview{Status: authv1.SubjectAccessReviewStatus{Allowed: attrs.Resource != denied}}, nil
			})
			access := &config.MemberAccess{Rules: []config.MemberAccessRule{{APIGroups: []string{""}, Resources: []string{"secrets", "configmaps"}, Verbs: []string{"get", "list"}}}}
			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
			defer cancel()
			err := waitFleetMemberAccess(ctx, cluster.NewKubeFrom(nil).WithTyped(typed), "qwen", access)
			if (err != nil) != (denied != "") {
				t.Fatalf("denied=%s error=%v", denied, err)
			}
			if denied == "" {
				for _, r := range []string{"modelroutes", "deployments", "pods", "secrets", "configmaps"} {
					if !seen[r] {
						t.Fatal("unchecked resource", r)
					}
				}
			}
		})
	}
}

func TestManualMemberAccessStillVerified(t *testing.T) {
	typed := kfake.NewClientset()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := waitFleetMemberAccess(ctx, cluster.NewKubeFrom(nil).WithTyped(typed), "qwen", nil); err == nil {
		t.Fatal("missing configuration bypassed permission verification")
	}
}

func TestAutomaticNamespaceCleanupChecksTheScopedListGrant(t *testing.T) {
	for _, grant := range []bool{false, true} {
		typed := kfake.NewClientset()
		typed.PrependReactor("create", "selfsubjectaccessreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
			attrs := a.(ktesting.CreateAction).GetObject().(*authv1.SelfSubjectAccessReview).Spec.ResourceAttributes
			if attrs.Resource != "*" {
				return true, &authv1.SelfSubjectAccessReview{Status: authv1.SubjectAccessReviewStatus{Allowed: true}}, nil
			}
			if attrs.Namespace != "qwen" || attrs.Group != "*" || attrs.Verb != "list" {
				t.Errorf("incorrect Namespace cleanup grant: %+v", attrs)
			}
			return true, &authv1.SelfSubjectAccessReview{Status: authv1.SubjectAccessReviewStatus{Allowed: grant}}, nil
		})
		access := &config.MemberAccess{Automatic: true, ListAllNamespaceResources: true, NamespaceVerbs: []string{"delete"}}
		ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
		err := waitFleetMemberAccess(ctx, cluster.NewKubeFrom(nil).WithTyped(typed), "qwen", access)
		cancel()
		if grant != (err == nil) {
			t.Fatalf("list grant %t, got %v", grant, err)
		}
	}
}

func TestMemberRulesReviewRequiresCompleteUnrestrictedRules(t *testing.T) {
	attrs := authv1.ResourceAttributes{Namespace: "qwen", Group: "apps", Resource: "deployments", Verb: "list"}
	rule := authv1.ResourceRule{APIGroups: []string{"apps"}, Resources: []string{"deployments"}, Verbs: []string{"list"}, ResourceNames: []string{"one"}}
	if memberRuleAllows([]authv1.ResourceRule{rule}, attrs) {
		t.Fatal("named grant authorized namespace-wide list")
	}
	rule.ResourceNames = nil
	if !memberRuleAllows([]authv1.ResourceRule{rule}, attrs) {
		t.Fatal("valid rule not matched")
	}
	attrs.Group = "other"
	if memberRuleAllows([]authv1.ResourceRule{rule}, attrs) {
		t.Fatal("wrong API group matched")
	}
	for _, incomplete := range []bool{false, true} {
		typed := kfake.NewClientset()
		accessReviews := 0
		typed.PrependReactor("create", "selfsubjectrulesreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
			return true, &authv1.SelfSubjectRulesReview{Status: authv1.SubjectRulesReviewStatus{Incomplete: incomplete, ResourceRules: []authv1.ResourceRule{{APIGroups: []string{"*"}, Resources: []string{"*"}, Verbs: []string{"*"}}}}}, nil
		})
		var mu sync.Mutex
		typed.PrependReactor("create", "selfsubjectaccessreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
			mu.Lock()
			accessReviews++
			mu.Unlock()
			return true, &authv1.SelfSubjectAccessReview{Status: authv1.SubjectAccessReviewStatus{Allowed: true}}, nil
		})
		if err := waitFleetMemberAccess(t.Context(), cluster.NewKubeFrom(nil).WithTyped(typed), "qwen", nil); err != nil {
			t.Fatal(err)
		}
		if (accessReviews > 0) != incomplete {
			t.Fatalf("incomplete=%t individual reviews=%d", incomplete, accessReviews)
		}
	}
}

func TestNamespaceWriteUsesExactAccessReview(t *testing.T) {
	typed := kfake.NewClientset()
	typed.PrependReactor("create", "selfsubjectrulesreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
		return true, &authv1.SelfSubjectRulesReview{Status: authv1.SubjectRulesReviewStatus{ResourceRules: []authv1.ResourceRule{{APIGroups: []string{"*"}, Resources: []string{"*"}, Verbs: []string{"*"}}}}}, nil
	})
	checked := false
	typed.PrependReactor("create", "selfsubjectaccessreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
		attrs := a.(ktesting.CreateAction).GetObject().(*authv1.SelfSubjectAccessReview).Spec.ResourceAttributes
		if attrs.Namespace != "" || attrs.Resource != "namespaces" || attrs.Name != "qwen" || attrs.Verb != "delete" {
			t.Errorf("wrong cluster-scoped permission check: %+v", attrs)
		}
		checked = true
		return true, &authv1.SelfSubjectAccessReview{Status: authv1.SubjectAccessReviewStatus{Allowed: false}}, nil
	})
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if err := waitFleetMemberAccess(ctx, cluster.NewKubeFrom(nil).WithTyped(typed), "qwen", &config.MemberAccess{NamespaceVerbs: []string{"delete"}}); err == nil || !checked {
		t.Fatalf("namespace write was not verified: checked=%t error=%v", checked, err)
	}
}
