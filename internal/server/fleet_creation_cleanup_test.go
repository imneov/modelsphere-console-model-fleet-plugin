package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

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

func cleanupTestServer(t *testing.T, swissHandler http.HandlerFunc, objects ...runtime.Object) (*Server, *dynamicfake.FakeDynamicClient) {
	t.Helper()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/cluster" {
			writeJSON(w, http.StatusOK, map[string]any{"name": "testenv", "allowDeploy": true, "kubeSystemUID": ""})
			return
		}
		if swissHandler != nil {
			swissHandler(w, r)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(upstream.Close)
	srv := newTestServer(&config.Config{
		InferenceFleets: &config.InferenceFleets{
			Namespace:    fleetTestNamespace,
			SwissBackend: "swiss",
			Gateway:      config.FleetGateway{Namespace: "higress-system", AuthConsumers: []string{"ops"}, UpstreamAuthSecretRef: "llm-route/keys:keys"},
		},
		Backends: []config.Backend{{Name: "swiss", Prefix: "/api/deploy", URL: upstream.URL + "/api"}},
	})
	listKinds := map[schema.GroupVersionResource]string{
		cluster.ModelFleetsGVR:                       "ModelFleetList",
		shutdownPodsGVR:                              "PodList",
		{Version: "v1", Resource: "configmaps"}:      "ConfigMapList",
		{Version: "v1", Resource: "serviceaccounts"}: "ServiceAccountList",
	}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), listKinds, objects...)
	typed := kfake.NewClientset()
	dc := typed.Discovery().(*fake.FakeDiscovery)
	dc.Resources = []*metav1.APIResourceList{{
		GroupVersion: "v1",
		APIResources: []metav1.APIResource{
			{Name: "pods", Namespaced: true, Verbs: metav1.Verbs{"list"}},
			{Name: "configmaps", Namespaced: true, Verbs: metav1.Verbs{"list"}},
			{Name: "serviceaccounts", Namespaced: true, Verbs: metav1.Verbs{"list"}},
		},
	}}
	typed.PrependReactor("create", "selfsubjectaccessreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
		return true, &authv1.SelfSubjectAccessReview{Status: authv1.SubjectAccessReviewStatus{Allowed: true}}, nil
	})
	srv.kube = cluster.NewKubeFrom(dyn).WithTyped(typed)
	return srv, dyn
}

func TestCleanupFailedCreationUninstallsMembersAndDeletesNamespace(t *testing.T) {
	deletedReleases := []string{}
	srv, dyn := cleanupTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/releases/qwen-fail/qwen-fail-01/status" {
			writeJSON(w, http.StatusOK, map[string]any{
				"release": "qwen-fail-01", "namespace": "qwen-fail", "exists": true, "revision": 1, "backend": "helm", "helmStatus": "failed",
				"planStatus": map[string]any{"phase": "failed", "action": "install", "note": "inference-fleets:op-1:member-01"},
			})
			return
		}
		if r.Method == http.MethodDelete && r.URL.Path == "/api/releases/qwen-fail/qwen-fail-01" {
			deletedReleases = append(deletedReleases, r.URL.Path)
			writeJSON(w, http.StatusOK, map[string]any{"status": "uninstalled"})
			return
		}
		http.NotFound(w, r)
	})
	dyn.PrependReactor("create", "namespaces", func(a ktesting.Action) (bool, runtime.Object, error) {
		obj := a.(ktesting.CreateAction).GetObject().(*unstructured.Unstructured)
		obj.SetUID("ns-fail-uid")
		obj.SetResourceVersion("3")
		return false, nil, nil
	})

	h := srv.Handler()
	token := "admin"
	prepPath := fleetOAPIPrefix + "/model-fleet-namespace-preparations"
	cleanPath := fleetOAPIPrefix + "/model-fleet-namespace-cleanups"

	r := do(h, "POST", prepPath, token, `{"name":"qwen-fail","operationId":"op-1"}`)
	if r.Code != http.StatusOK {
		t.Fatalf("prepare failed: %d %s", r.Code, r.Body)
	}

	// Wrong operationId must be rejected with 409 NamespaceConflict.
	fleetTestError(t, do(h, "POST", cleanPath, token, `{"name":"qwen-fail","operationId":"op-other"}`), http.StatusConflict, "NamespaceConflict")

	// Wrong user must also be rejected with 409 NamespaceConflict.
	fleetTestError(t, do(h, "POST", cleanPath, "bob", `{"name":"qwen-fail","operationId":"op-1"}`), http.StatusConflict, "NamespaceConflict")

	// Matching owner + operationId uninstalls the partial member and deletes the managed namespace.
	body := `{"name":"qwen-fail","operationId":"op-1","members":[{"name":"member-01","namespace":"qwen-fail","release":"qwen-fail-01"}]}`
	res := do(h, "POST", cleanPath, token, body)
	var got fleetCreationCleanupResult
	if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &got) != nil {
		t.Fatalf("cleanup failed: %d %s", res.Code, res.Body)
	}
	if len(deletedReleases) != 1 || !strings.HasSuffix(deletedReleases[0], "/qwen-fail/qwen-fail-01") {
		t.Fatalf("expected 1 release deleted via Swiss, got %v", deletedReleases)
	}
	if got.NamespaceStatus != "terminating" && got.NamespaceStatus != "removed" {
		t.Fatalf("expected namespace removed/terminating, got %+v", got)
	}
	if len(got.Members) != 1 || got.Members[0].Status != "uninstalled" {
		t.Fatalf("unexpected member cleanup result: %+v", got.Members)
	}
	if _, err := dyn.Resource(fleetNamespacesGVR).Get(t.Context(), "qwen-fail", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("expected namespace qwen-fail to be deleted, err=%v", err)
	}

	// Repeating cleanup after deletion returns not-found cleanly.
	again := do(h, "POST", cleanPath, token, body)
	var gotAgain fleetCreationCleanupResult
	if again.Code != http.StatusOK || json.Unmarshal(again.Body.Bytes(), &gotAgain) != nil || gotAgain.NamespaceStatus != "not-found" {
		t.Fatalf("idempotent cleanup failed: %d %s", again.Code, again.Body)
	}
}

func TestCleanupFailedCreationKeepsNamespaceWhenMemberUninstallFails(t *testing.T) {
	srv, dyn := cleanupTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/releases/qwen-stuck/qwen-stuck-01/status" {
			writeJSON(w, http.StatusOK, map[string]any{
				"release": "qwen-stuck-01", "namespace": "qwen-stuck", "exists": true, "revision": 1, "backend": "helm",
				"planStatus": map[string]any{"phase": "applied", "action": "install", "note": "inference-fleets:op-2:member-01"},
			})
			return
		}
		if r.Method == http.MethodDelete && r.URL.Path == "/api/releases/qwen-stuck/qwen-stuck-01" {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "helm uninstall timeout"})
			return
		}
		http.NotFound(w, r)
	})
	dyn.PrependReactor("create", "namespaces", func(a ktesting.Action) (bool, runtime.Object, error) {
		obj := a.(ktesting.CreateAction).GetObject().(*unstructured.Unstructured)
		obj.SetUID("ns-stuck-uid")
		obj.SetResourceVersion("1")
		return false, nil, nil
	})

	h := srv.Handler()
	r := do(h, "POST", fleetOAPIPrefix+"/model-fleet-namespace-preparations", "admin", `{"name":"qwen-stuck","operationId":"op-2"}`)
	if r.Code != http.StatusOK {
		t.Fatalf("prepare failed: %d %s", r.Code, r.Body)
	}

	body := `{"name":"qwen-stuck","operationId":"op-2","members":[{"name":"member-01","namespace":"qwen-stuck","release":"qwen-stuck-01"}]}`
	res := do(h, "POST", fleetOAPIPrefix+"/model-fleet-namespace-cleanups", "admin", body)
	var got fleetCreationCleanupResult
	if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &got) != nil {
		t.Fatalf("cleanup request failed: %d %s", res.Code, res.Body)
	}
	if got.NamespaceStatus != "blocked" || len(got.Members) != 1 || got.Members[0].Status != "error" {
		t.Fatalf("expected blocked cleanup with member error, got %+v", got)
	}
	if _, err := dyn.Resource(fleetNamespacesGVR).Get(t.Context(), "qwen-stuck", metav1.GetOptions{}); err != nil {
		t.Fatalf("namespace must be kept when member uninstall fails, err=%v", err)
	}
}

func TestCleanupFailedCreationRetainsNamespaceWithUnrelatedResources(t *testing.T) {
	extra := nsTestObject("ConfigMap", "user-manual-config")
	extra.SetNamespace("qwen-busy")
	srv, dyn := cleanupTestServer(t, nil, extra)
	dyn.PrependReactor("create", "namespaces", func(a ktesting.Action) (bool, runtime.Object, error) {
		obj := a.(ktesting.CreateAction).GetObject().(*unstructured.Unstructured)
		obj.SetUID("ns-busy-uid")
		obj.SetResourceVersion("2")
		return false, nil, nil
	})

	h := srv.Handler()
	r := do(h, "POST", fleetOAPIPrefix+"/model-fleet-namespace-preparations", "admin", `{"name":"qwen-busy","operationId":"op-3"}`)
	if r.Code != http.StatusOK {
		t.Fatalf("prepare failed: %d %s", r.Code, r.Body)
	}

	res := do(h, "POST", fleetOAPIPrefix+"/model-fleet-namespace-cleanups", "admin", `{"name":"qwen-busy","operationId":"op-3","members":[]}`)
	var got fleetCreationCleanupResult
	if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &got) != nil {
		t.Fatalf("cleanup request failed: %d %s", res.Code, res.Body)
	}
	if got.NamespaceStatus != "retained" {
		t.Fatalf("expected retained namespace when unrelated ConfigMap exists, got %+v", got)
	}
	ns, err := dyn.Resource(fleetNamespacesGVR).Get(t.Context(), "qwen-busy", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("expected namespace qwen-busy to remain, err=%v", err)
	}
	if ns.GetAnnotations()[namespaceClaimAnnotation] != "" {
		t.Fatalf("expected claim annotation to be cleared on retained namespace, got %v", ns.GetAnnotations())
	}
}

func TestCleanupFailedCreationRetainsNamespaceOnDiscoveryError(t *testing.T) {
	srv, dyn := cleanupTestServer(t, nil)
	dc := srv.kube.Typed().Discovery().(*fake.FakeDiscovery)
	dc.PrependReactor("get", "resource", func(a ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("aggregated API unavailable")
	})
	dyn.PrependReactor("create", "namespaces", func(a ktesting.Action) (bool, runtime.Object, error) {
		obj := a.(ktesting.CreateAction).GetObject().(*unstructured.Unstructured)
		obj.SetUID("ns-disc-uid")
		obj.SetResourceVersion("4")
		return false, nil, nil
	})

	h := srv.Handler()
	r := do(h, "POST", fleetOAPIPrefix+"/model-fleet-namespace-preparations", "admin", `{"name":"qwen-disc","operationId":"op-4"}`)
	if r.Code != http.StatusOK {
		t.Fatalf("prepare failed: %d %s", r.Code, r.Body)
	}

	res := do(h, "POST", fleetOAPIPrefix+"/model-fleet-namespace-cleanups", "admin", `{"name":"qwen-disc","operationId":"op-4","members":[]}`)
	var got fleetCreationCleanupResult
	if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &got) != nil {
		t.Fatalf("cleanup request failed: %d %s", res.Code, res.Body)
	}
	if got.NamespaceStatus != "retained" {
		t.Fatalf("expected retained namespace when discovery fails, got %+v", got)
	}
	ns, err := dyn.Resource(fleetNamespacesGVR).Get(t.Context(), "qwen-disc", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("namespace must be retained on discovery failure, err=%v", err)
	}
	if ns.GetAnnotations()[namespaceClaimAnnotation] != "" {
		t.Fatalf("expected claim annotation to be cleared on retained namespace, got %v", ns.GetAnnotations())
	}
}

func TestCleanupFailedCreationRefusesForeignRelease(t *testing.T) {
	deleteCalled := false
	srv, dyn := cleanupTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/releases/qwen-foreign/qwen-foreign-01/status" {
			writeJSON(w, http.StatusOK, map[string]any{
				"release": "qwen-foreign-01", "namespace": "qwen-foreign", "exists": true, "revision": 2, "backend": "helm",
				"planStatus": map[string]any{"phase": "applied", "action": "apply", "note": "manual-repurpose"},
			})
			return
		}
		if r.Method == http.MethodDelete {
			deleteCalled = true
			writeJSON(w, http.StatusOK, map[string]any{"status": "uninstalled"})
			return
		}
		http.NotFound(w, r)
	})
	dyn.PrependReactor("create", "namespaces", func(a ktesting.Action) (bool, runtime.Object, error) {
		obj := a.(ktesting.CreateAction).GetObject().(*unstructured.Unstructured)
		obj.SetUID("ns-foreign-uid")
		obj.SetResourceVersion("5")
		return false, nil, nil
	})

	h := srv.Handler()
	r := do(h, "POST", fleetOAPIPrefix+"/model-fleet-namespace-preparations", "admin", `{"name":"qwen-foreign","operationId":"op-5"}`)
	if r.Code != http.StatusOK {
		t.Fatalf("prepare failed: %d %s", r.Code, r.Body)
	}

	body := `{"name":"qwen-foreign","operationId":"op-5","members":[{"name":"member-01","namespace":"qwen-foreign","release":"qwen-foreign-01"}]}`
	res := do(h, "POST", fleetOAPIPrefix+"/model-fleet-namespace-cleanups", "admin", body)
	var got fleetCreationCleanupResult
	if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &got) != nil {
		t.Fatalf("cleanup request failed: %d %s", res.Code, res.Body)
	}
	if deleteCalled {
		t.Fatal("must not delete a release owned by another operation")
	}
	if got.NamespaceStatus != "blocked" || len(got.Members) != 1 || got.Members[0].Status != "error" {
		t.Fatalf("expected blocked cleanup for foreign release, got %+v", got)
	}
	if _, err := dyn.Resource(fleetNamespacesGVR).Get(t.Context(), "qwen-foreign", metav1.GetOptions{}); err != nil {
		t.Fatalf("namespace must be kept when release ownership check fails, err=%v", err)
	}
}

func TestCleanupFailedCreationRetainsNamespaceWhenCleanupDisabled(t *testing.T) {
	srv, dyn := cleanupTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/releases/qwen-noclean/qwen-noclean-01/status" {
			writeJSON(w, http.StatusOK, map[string]any{
				"release": "qwen-noclean-01", "namespace": "qwen-noclean", "exists": true, "revision": 1, "backend": "helm", "helmStatus": "failed",
				"planStatus": map[string]any{"phase": "failed", "action": "install", "note": "inference-fleets:op-6:member-01"},
			})
			return
		}
		if r.Method == http.MethodDelete && r.URL.Path == "/api/releases/qwen-noclean/qwen-noclean-01" {
			writeJSON(w, http.StatusOK, map[string]any{"status": "uninstalled"})
			return
		}
		http.NotFound(w, r)
	})
	// Simulate default least-privilege install: automatic member access enabled, NamespaceVerbs empty (allowNamespaceCleanup=false).
	srv.cfg.InferenceFleets.MemberAccess = &config.MemberAccess{
		Automatic:               true,
		Name:                    "fleet-members",
		ClusterRole:             "fleet-members-role",
		ServiceAccount:          "fleetd",
		ServiceAccountNamespace: "console",
	}
	dyn.PrependReactor("create", "namespaces", func(a ktesting.Action) (bool, runtime.Object, error) {
		obj := a.(ktesting.CreateAction).GetObject().(*unstructured.Unstructured)
		obj.SetUID("ns-noclean-uid")
		obj.SetResourceVersion("6")
		return false, nil, nil
	})

	h := srv.Handler()
	r := do(h, "POST", fleetOAPIPrefix+"/model-fleet-namespace-preparations", "admin", `{"name":"qwen-noclean","operationId":"op-6"}`)
	if r.Code != http.StatusOK {
		t.Fatalf("prepare failed: %d %s", r.Code, r.Body)
	}

	body := `{"name":"qwen-noclean","operationId":"op-6","members":[{"name":"member-01","namespace":"qwen-noclean","release":"qwen-noclean-01"}]}`
	res := do(h, "POST", fleetOAPIPrefix+"/model-fleet-namespace-cleanups", "admin", body)
	var got fleetCreationCleanupResult
	if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &got) != nil {
		t.Fatalf("cleanup failed: %d %s", res.Code, res.Body)
	}
	if got.NamespaceStatus != "retained" {
		t.Fatalf("expected retained namespace when automatic cleanup is disabled, got %+v", got)
	}
	if len(got.Members) != 1 || got.Members[0].Status != "uninstalled" {
		t.Fatalf("expected failed member release uninstalled, got %+v", got.Members)
	}
}
