package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
	authv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery/fake"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

const fleetDeletionPath = fleetOAPIPrefix + "/namespaces/llm-route/model-fleets/qwen-dual/deletion"
const fleetDeletionBody = `{"uid":"uid-qwen-dual","generation":1,"confirmName":"qwen-dual"}`

type deletionFixture struct {
	s                   *Server
	dyn                 *dynamicfake.FakeDynamicClient
	handler             http.Handler
	token               string
	deletes             int
	fail                bool
	exists              bool
	omitExists          bool
	revision            int
	namespace           string
	typed               *k8sfake.Clientset
	backend             string
	uid                 string
	helmStatus          string
	omitPlanStatus      bool
	uninstalling        bool
	extraObjects        []map[string]any
	manifestSummary     map[string]any
	omitManifestSummary bool
}

func newDeletionFixture(t *testing.T) *deletionFixture {
	t.Helper()
	return newDeletionFixtureInNamespace(t, "models")
}

func newDeletionFixtureInNamespace(t *testing.T, memberNS string) *deletionFixture {
	t.Helper()
	t.Setenv("POD_NAMESPACE", "console-system")
	t.Setenv("FLEET_DELETE_TEST_KEY", "server-delete-key")
	fleet := fleetTestObject("qwen-dual")
	fleet.SetResourceVersion("1")
	creation := fleetCreation{Request: fleetRequest{Name: "qwen-dual", ModelName: "qwen3-8b", Members: []fleetMemberInput{{Name: "h800", Namespace: memberNS, Release: "qwen"}}}}
	if err := unstructured.SetNestedSlice(fleet.Object, []any{map[string]any{"name": "h800", "backend": map[string]any{"modelRouteRef": memberNS + "/qwen"}}}, "spec", "members"); err != nil {
		t.Fatal(err)
	}
	system := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Namespace", "metadata": map[string]any{"name": "kube-system", "uid": "target-uid"}}}
	route := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "routing.modelsphere.dev/v1alpha1", "kind": "ModelRoute", "metadata": map[string]any{"name": "qwen", "namespace": memberNS, "uid": "route-uid"}}}
	pod := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Pod", "metadata": map[string]any{"name": "qwen-pod", "namespace": memberNS, "labels": map[string]any{"app": "qwen-vllm"}}}}
	engine := shutdownSwissTestDeployment("qwen", map[string]any{"app": "qwen-vllm"}, 1)
	cart := shutdownSwissTestDeployment("qwen-cart", map[string]any{"app.kubernetes.io/instance": "qwen", "app.kubernetes.io/name": "cart"}, 2)
	for _, deploy := range []*unstructured.Unstructured{engine, cart} {
		deploy.SetNamespace(memberNS)
		deploy.SetAnnotations(map[string]string{"meta.helm.sh/release-name": "qwen", "meta.helm.sh/release-namespace": memberNS})
	}
	_ = unstructured.SetNestedSlice(cart.Object, []any{map[string]any{"name": "hagate", "args": []any{"--lease", "qwen-cart-ha"}}}, "spec", "template", "spec", "containers")
	objects := []runtime.Object{fleet, system, route, pod, engine, cart}
	if memberNS == fleet.GetName() {
		ns := nsTestObject("Namespace", memberNS)
		ns.SetUID("uid-member-namespace")
		ns.SetResourceVersion("1")
		ns.SetLabels(map[string]string{managedByLabel: namespaceManager})
		ns.SetAnnotations(map[string]string{namespaceClaimAnnotation: "claim"})
		creation.ManagedNamespaceUID, creation.NamespaceClaim = string(ns.GetUID()), "claim"
		objects = append(objects, ns)
	}
	data, err := json.Marshal(creation)
	if err != nil {
		t.Fatal(err)
	}
	fleet.SetAnnotations(map[string]string{fleetCreationAnnotation: string(data)})
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		cluster.ModelFleetsGVR: "ModelFleetList", fleetShutdownConfigMaps: "ConfigMapList", shutdownDeploymentsGVR: "DeploymentList", shutdownPodsGVR: "PodList",
		fleetCartLeasesGVR: "LeaseList",
	}, objects...)
	dyn.PrependReactor("create", "configmaps", func(action k8stesting.Action) (bool, runtime.Object, error) {
		obj := action.(k8stesting.CreateAction).GetObject().(*unstructured.Unstructured)
		obj.SetUID("record-uid")
		obj.SetResourceVersion("1")
		return false, nil, nil
	})
	f := &deletionFixture{
		dyn:        dyn,
		typed:      k8sfake.NewSimpleClientset(),
		namespace:  memberNS,
		exists:     true,
		revision:   1,
		backend:    "helm",
		uid:        "helm-release-uid",
		helmStatus: "deployed",
		manifestSummary: map[string]any{
			"complete":      true,
			"includesHooks": true,
			"kinds":         []string{"ConfigMap", "Deployment", "ModelRoute", "Service"},
		},
	}
	f.typed.Discovery().(*fake.FakeDiscovery).Resources = []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "pods", Namespaced: true, Verbs: metav1.Verbs{"list"}}}},
		{GroupVersion: "coordination.k8s.io/v1", APIResources: []metav1.APIResource{{Name: "leases", Namespaced: true, Verbs: metav1.Verbs{"list"}}}},
	}
	releasePath := "/api/releases/" + memberNS + "/qwen"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer server-delete-key" || r.Header.Get("Cookie") != "" {
			t.Error("invalid Swiss identity")
		}
		write := func(v any) { _ = json.NewEncoder(w).Encode(v) }
		switch r.URL.Path {
		case "/api/cluster":
			write(map[string]any{"clusterUID": "target-uid", "allowDeploy": true})
		case releasePath + "/status":
			if !f.exists {
				body := map[string]any{"release": "qwen", "namespace": memberNS}
				if !f.omitExists {
					body["exists"] = false
				}
				write(body)
				return
			}
			phase, rev, model := "applied", f.revision, "qwen3-8b"
			if f.uninstalling {
				phase, rev, model = "uninstalling", 0, ""
			}
			body := map[string]any{"exists": f.exists, "uid": f.uid, "release": "qwen", "namespace": memberNS, "revision": rev, "backend": f.backend, "model": model, "helmStatus": f.helmStatus}
			if !f.omitPlanStatus {
				body["planStatus"] = map[string]any{"phase": phase}
			}
			write(body)
		case releasePath + "/plan":
			plan := shutdownWorkerTestPlan(false)
			plan["release"].(map[string]any)["namespace"] = memberNS
			write(plan)
		case releasePath + "/objects":
			objs := []map[string]any{{
				"ref":  map[string]any{"apiVersion": "routing.modelsphere.dev/v1alpha1", "kind": "ModelRoute", "name": "qwen", "namespace": memberNS},
				"live": map[string]any{"spec": map[string]any{"nginx": map[string]any{}}},
			}}
			objs = append(objs, f.extraObjects...)
			body := map[string]any{"objects": objs}
			if !f.omitManifestSummary && f.manifestSummary != nil {
				body["manifestSummary"] = f.manifestSummary
			}
			write(body)
		case releasePath:
			if r.Method != http.MethodDelete {
				t.Errorf("unexpected method %s", r.Method)
			}
			record, err := f.s.fleetShutdown.get(t.Context(), "default", "uid-qwen-dual")
			if err != nil || record.Operation.MemberStates[0].DeleteRequestedAt.IsZero() {
				t.Error("uninstall attempt was not persisted")
			}
			obj, _ := f.s.kube.GetModelFleet(t.Context(), fleetTestNamespace, "qwen-dual")
			if obj == nil || !confirmShutdownGateway(&fleetShutdownOperation{}, obj) {
				t.Error("uninstall before gateway withdrawal")
			}
			f.deletes++
			if f.fail {
				http.Error(w, "temporary uninstall failure", 500)
				return
			}
			f.exists = f.backend == "llmsvc"
			f.uninstalling = f.exists
			_ = dyn.Resource(shutdownModelRoutesGVR).Namespace(memberNS).Delete(t.Context(), "qwen", metav1.DeleteOptions{})
			_ = dyn.Resource(shutdownDeploymentsGVR).Namespace(memberNS).Delete(t.Context(), "qwen", metav1.DeleteOptions{})
			_ = dyn.Resource(shutdownDeploymentsGVR).Namespace(memberNS).Delete(t.Context(), "qwen-cart", metav1.DeleteOptions{})
			write(map[string]any{"output": "uninstalled", "planError": ""})
		default:
			t.Errorf("unexpected Swiss path %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(upstream.Close)
	s := newTestServer(&config.Config{InferenceFleets: &config.InferenceFleets{Namespace: fleetTestNamespace, SwissBackend: "swiss"}, Backends: []config.Backend{{Name: "swiss", Prefix: "/api/deploy", URL: upstream.URL + "/api", APIKeyEnv: "FLEET_DELETE_TEST_KEY"}}})
	s.kube = cluster.NewKubeFrom(dyn).WithTyped(f.typed)
	s.fleetShutdown = newFleetShutdownStore(s.kube, "console-test", "console")
	s.fleetDeletionEnabled = true
	f.s, f.handler = s, s.Handler()
	f.token = "admin"
	return f
}

func (f *deletionFixture) record(t *testing.T) *fleetShutdownRecord {
	t.Helper()
	record, err := f.s.fleetShutdown.get(t.Context(), "default", "uid-qwen-dual")
	if err != nil {
		t.Fatal(err)
	}
	return record
}
func (f *deletionFixture) step(t *testing.T, phase string) {
	t.Helper()
	f.s.advanceFleetDeletion(t.Context(), f.record(t))
	if op := f.record(t).Operation; op.Phase != phase {
		t.Fatalf("phase %s, want %s: %s", op.Phase, phase, op.Message)
	}
}
func (f *deletionFixture) submit(t *testing.T) {
	t.Helper()
	resp := do(f.handler, "DELETE", fleetDeletionPath, f.token, fleetDeletionBody)
	if resp.Code != 202 {
		t.Fatalf("submit: %d %s", resp.Code, resp.Body.String())
	}
}
func (f *deletionFixture) withdraw(t *testing.T) {
	t.Helper()
	f.step(t, shutdownWithdrawing)
	f.step(t, shutdownWithdrawing)
	f.step(t, shutdownWithdrawing)
	obj, err := f.s.kube.GetModelFleet(t.Context(), fleetTestNamespace, "qwen-dual")
	if err != nil {
		t.Fatal(err)
	}
	if !fleetMembersDisabled(obj) {
		t.Fatal("members were not disabled")
	}
	_ = unstructured.SetNestedField(obj.Object, int64(1), "status", "observedGeneration")
	_ = unstructured.SetNestedSlice(obj.Object, []any{map[string]any{"type": "GatewaySynced", "status": "True", "reason": "AllMembersDisabled", "observedGeneration": int64(1)}}, "status", "conditions")
	if _, err = f.dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Update(t.Context(), obj, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	f.step(t, deletionDraining)
	f.step(t, deletionDraining)
	if f.deletes != 0 {
		t.Fatal("uninstalled during grace period")
	}
	record := f.record(t)
	op := record.Operation
	op.DeleteAfter = time.Now().Add(-time.Second)
	if _, err = f.s.fleetShutdown.update(t.Context(), record, op); err != nil {
		t.Fatal(err)
	}
	f.step(t, deletionUninstalling)
}

func TestFleetDeletionResumesAndWaitsForResources(t *testing.T) {
	f := newDeletionFixture(t)
	f.submit(t)
	original := f.record(t).Operation.ID
	f.submit(t)
	if f.record(t).Operation.ID != original {
		t.Fatal("duplicate operation")
	}
	f.withdraw(t)
	f.fail = true
	f.step(t, shutdownBlocked)
	if f.deletes != 1 {
		t.Fatal("missing uninstall")
	}
	// A restarted Console reads the same persistent progress.
	f.s.fleetShutdown = newFleetShutdownStore(f.s.kube, "console-test", "console")
	for _, action := range []string{"shutdown", "startup", "withdraw"} {
		resp := do(f.handler, "PATCH", strings.TrimSuffix(fleetDeletionPath, "deletion")+action, f.token, fleetWithdrawBody)
		if resp.Code != 409 {
			t.Fatalf("%s was not excluded: %d %s", action, resp.Code, resp.Body.String())
		}
	}
	f.fail = false
	f.submit(t)
	f.step(t, deletionUninstalling)
	if f.deletes != 2 {
		t.Fatal("did not retry failed uninstall")
	}
	f.step(t, deletionUninstalling)
	if _, err := f.s.kube.GetModelFleet(t.Context(), fleetTestNamespace, "qwen-dual"); err != nil {
		t.Fatal("Fleet removed while Pod remains")
	}
	_ = f.dyn.Resource(shutdownPodsGVR).Namespace("models").Delete(t.Context(), "qwen-pod", metav1.DeleteOptions{})
	f.step(t, deletionFleet)
	f.step(t, shutdownCompleted)
	if f.deletes != 2 {
		t.Fatal("repeated a completed uninstall")
	}
	resp := do(f.handler, "GET", fleetDeletionPath+"?uid=uid-qwen-dual", f.token, "")
	var completed fleetShutdownView
	if err := json.Unmarshal(resp.Body.Bytes(), &completed); err != nil {
		t.Fatal(err)
	}
	if resp.Code != 200 || completed.Phase != shutdownCompleted {
		t.Fatalf("lost completion: %d %s", resp.Code, resp.Body.String())
	}
	if _, err := f.s.kube.GetModelFleet(t.Context(), fleetTestNamespace, "qwen-dual"); !apierrors.IsNotFound(err) {
		t.Fatal("Fleet still exists")
	}
}

func TestFleetDeletionRetriesConsoleGrantCleanupBeforeRemovingAnything(t *testing.T) {
	f := newDeletionFixture(t)
	token := strings.Repeat("cleanup-test-", 4)
	t.Setenv("FLEET_CONSOLE_CLEANUP_TEST", token)
	requests := make(chan map[string]string, 3)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		route := "/oapis/router.modelsphere.dev/v1alpha1/sites/pilot/namespaces/llm-route/fleets/qwen-dual/access/close"
		if r.Method != "POST" || r.URL.Path != route || r.Header.Get("Authorization") != "Bearer "+token ||
			r.Header.Get("Cookie") != "" || r.Header.Get("X-Remote-User") != "" {
			t.Error("cleanup did not use the scoped Console request")
		}
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		requests <- body
		if len(requests) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	access := &config.ConsoleAccess{Site: "pilot", URL: server.URL, TokenEnv: "FLEET_CONSOLE_CLEANUP_TEST"}
	f.s.cfg.InferenceFleets.ConsoleAccess = access
	f.submit(t)
	id := f.record(t).Operation.ID
	f.step(t, deletionAccess)
	f.step(t, shutdownBlocked)
	obj, err := f.s.kube.GetModelFleet(t.Context(), fleetTestNamespace, "qwen-dual")
	if err != nil || fleetMembersDisabled(obj) || f.deletes != 0 {
		t.Fatalf("cleanup failure changed the Fleet or members: %v", err)
	}
	f.s.fleetShutdown = newFleetShutdownStore(f.s.kube, "console-test", "console")
	f.s.cfg.InferenceFleets.ConsoleAccess = nil
	f.submit(t)
	f.step(t, shutdownBlocked)
	if f.record(t).Operation.AccessSite != "pilot" {
		t.Fatal("restart lost the requirement to clean Console grants")
	}
	f.s.cfg.InferenceFleets.ConsoleAccess = access
	f.submit(t)
	f.step(t, shutdownWithdrawing)
	if f.record(t).Operation.AccessCleanedAt.IsZero() || len(requests) != 2 {
		t.Fatal("retry did not persist Console cleanup")
	}
	for i := 0; i < 2; i++ {
		body := <-requests
		if body["deleteTaskID"] != id || body["fleetUID"] != "uid-qwen-dual" || body["clusterUID"] != "target-uid" {
			t.Fatalf("cleanup identity changed across attempts: %v", body)
		}
	}
	f.withdraw(t)
	f.step(t, deletionUninstalling)
	_ = f.dyn.Resource(shutdownPodsGVR).Namespace("models").Delete(t.Context(), "qwen-pod", metav1.DeleteOptions{})
	f.step(t, deletionFleet)
	f.step(t, shutdownCompleted)
	if len(requests) != 0 {
		t.Fatal("deletion repeated acknowledged cleanup")
	}
}

func TestFleetDeletionCleansUpOnlyTheRecordedCARTLease(t *testing.T) {
	for _, scenario := range []string{"removed", "replacement", "unrelated", "foreign-holder"} {
		t.Run(scenario, func(t *testing.T) {
			const namespace = "qwen-dual"
			f := newDeletionFixtureInNamespace(t, namespace)
			leases := f.dyn.Resource(fleetCartLeasesGVR).Namespace(namespace)
			lease := nsTestObject("Lease", "qwen-cart-ha")
			lease.SetAPIVersion("coordination.k8s.io/v1")
			lease.SetNamespace(namespace)
			lease.SetUID("cart-lease")
			lease.SetResourceVersion("10")
			lease.Object["spec"] = map[string]any{"holderIdentity": "qwen-cart-replicaset-pod"}
			if _, err := leases.Create(t.Context(), lease, metav1.CreateOptions{}); err != nil {
				t.Fatal(err)
			}
			f.submit(t)
			f.withdraw(t)
			f.step(t, deletionUninstalling)
			if state := f.record(t).Operation.MemberStates[0]; state.CartLease != (fleetCartLease{Name: "qwen-cart-ha", UID: "cart-lease"}) || state.DeleteRequestedAt.IsZero() {
				t.Fatalf("Lease identity was not persisted before uninstall: %+v", state)
			}
			f.step(t, deletionUninstalling)
			if _, err := leases.Get(t.Context(), lease.GetName(), metav1.GetOptions{}); err != nil {
				t.Fatalf("Lease removed before member Pods disappeared: %v", err)
			}
			if err := f.dyn.Resource(shutdownPodsGVR).Namespace(namespace).Delete(t.Context(), "qwen-pod", metav1.DeleteOptions{}); err != nil {
				t.Fatal(err)
			}
			lease.SetResourceVersion("11") // hagate can update the same object during shutdown.
			switch scenario {
			case "replacement":
				lease.SetUID("replacement-lease")
			case "foreign-holder":
				lease.Object["spec"] = map[string]any{"holderIdentity": "unrelated-pod"}
			case "unrelated":
				other := lease.DeepCopy()
				other.SetName("other-cart-ha")
				other.SetUID("unrelated-lease")
				if _, err := leases.Create(t.Context(), other, metav1.CreateOptions{}); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := leases.Update(t.Context(), lease, metav1.UpdateOptions{}); err != nil {
				t.Fatal(err)
			}
			f.step(t, deletionNamespace)
			f.s.fleetShutdown = newFleetShutdownStore(f.s.kube, "console-test", "console")
			if scenario == "removed" || scenario == "unrelated" {
				f.step(t, deletionNamespace)
				if _, err := leases.Get(t.Context(), lease.GetName(), metav1.GetOptions{}); !apierrors.IsNotFound(err) {
					t.Fatalf("recorded Lease still exists: %v", err)
				}
				for _, action := range f.dyn.Actions() {
					if action.Matches("delete", "leases") {
						p := action.(k8stesting.DeleteAction).GetDeleteOptions().Preconditions
						if p == nil || p.UID == nil || *p.UID != "cart-lease" || p.ResourceVersion == nil || *p.ResourceVersion != "11" {
							t.Fatalf("Lease delete did not use the captured UID and latest resourceVersion: %+v", p)
						}
					}
				}
			} else if other, err := leases.Get(t.Context(), lease.GetName(), metav1.GetOptions{}); err != nil || other.GetUID() != lease.GetUID() {
				t.Fatalf("replacement or foreign Lease changed: %v, %v", other, err)
			}
			if scenario == "removed" {
				f.step(t, deletionNamespace)
			}
			f.step(t, deletionFleet)
			f.step(t, shutdownCompleted)
			// Retained namespaces with released ownership need member grants before reuse.
			f.typed.PrependReactor("create", "selfsubjectaccessreviews", func(k8stesting.Action) (bool, runtime.Object, error) {
				return true, &authv1.SelfSubjectAccessReview{Status: authv1.SubjectAccessReviewStatus{Allowed: false}}, nil
			})
			response := do(f.handler, "POST", "/api/inference-fleets/validate-name", f.token, `{"name":"qwen-dual"}`)
			if scenario != "removed" {
				fleetTestError(t, response, http.StatusConflict, "NamespaceUnmanaged")
				return
			}
			if response.Code != http.StatusOK {
				t.Fatalf("same-name validation returned %d, want 200: %s", response.Code, response.Body)
			}
			var check struct {
				Mode            string `json:"mode"`
				NamespaceExists bool   `json:"namespaceExists"`
			}
			if err := json.Unmarshal(response.Body.Bytes(), &check); err != nil || check.Mode != "create" || check.NamespaceExists != (scenario != "removed") {
				t.Fatalf("same-name validation = %+v, %v", check, err)
			}
			if scenario == "removed" {
				f.dyn.PrependReactor("create", "namespaces", func(action k8stesting.Action) (bool, runtime.Object, error) {
					obj := action.(k8stesting.CreateAction).GetObject().(*unstructured.Unstructured)
					obj.SetUID("uid-recreated-namespace")
					return false, nil, nil
				})
				ns, _, err := prepareFleetNamespace(t.Context(), f.s.kube, namespace, "next-creation", nil, false, "")
				if err != nil || ns.ManagedNamespaceUID != "uid-recreated-namespace" {
					t.Fatalf("could not allocate a new same-name Namespace: %+v, %v", ns, err)
				}
			}
		})
	}
}

func TestFleetDeletionPreflightAndIdentity(t *testing.T) {
	for _, kind := range []string{"storage", "shared", "revision"} {
		t.Run(kind, func(t *testing.T) {
			f := newDeletionFixture(t)
			f.submit(t)
			switch kind {
			case "storage":
				f.extraObjects = []map[string]any{{"ref": map[string]any{"apiVersion": "v1", "kind": "PersistentVolumeClaim", "name": "qwen-data", "namespace": "models"}}}
			case "shared":
				other := fleetTestObject("other")
				_ = unstructured.SetNestedSlice(other.Object, []any{map[string]any{"name": "shared", "backend": map[string]any{"modelRouteRef": "models/qwen"}}}, "spec", "members")
				if _, err := f.dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), other, metav1.CreateOptions{}); err != nil {
					t.Fatal(err)
				}
			case "revision":
				f.withdraw(t)
				f.revision++
			}
			f.step(t, shutdownBlocked)
			want := map[string]string{"storage": "PersistentVolumeClaim", "shared": "also references", "revision": "revision changed"}[kind]
			if !strings.Contains(f.record(t).Operation.Message, want) {
				t.Fatalf("unexpected block reason: %s", f.record(t).Operation.Message)
			}
			if f.deletes != 0 {
				t.Fatal("uninstalled despite preflight failure")
			}
		})
	}
}

func TestFleetDeletionDuringStartup(t *testing.T) {
	for _, phase := range []string{startupPending, startupRestoring, startupPublishing, startupBlocked, startupCompleted, "unknown"} {
		t.Run(phase, func(t *testing.T) {
			f := newDeletionFixture(t)
			obj, err := f.s.kube.GetModelFleet(t.Context(), fleetTestNamespace, "qwen-dual")
			if err != nil {
				t.Fatal(err)
			}
			op, err := newFleetShutdownOperation("default", "target-uid", "operator", obj, time.Now().UTC())
			if err != nil {
				t.Fatal(err)
			}
			op.Phase = shutdownCompleted
			op.Startup = &fleetStartupOperation{fleetStartupView: fleetStartupView{
				ID: "startup", FleetUID: op.FleetUID, Phase: phase, GatewayPublished: true,
			}}
			if _, err := f.s.fleetShutdown.create(t.Context(), op.TargetID, op.FleetUID, op); err != nil {
				t.Fatal(err)
			}

			if phase != startupBlocked && phase != startupCompleted {
				resp := do(f.handler, "DELETE", fleetDeletionPath, f.token, fleetDeletionBody)
				if resp.Code != http.StatusConflict || !strings.Contains(resp.Body.String(), "FleetPowerOperationInProgress") {
					t.Fatalf("delete: %d %s", resp.Code, resp.Body.String())
				}
				if saved := f.record(t).Operation; saved.Deleting || saved.Startup == nil || saved.Startup.Phase != phase {
					t.Fatal("deletion replaced an active startup")
				}
				return
			}

			f.submit(t)
			if saved := f.record(t).Operation; !saved.Deleting || saved.Startup != nil || saved.Phase != shutdownPending || saved.ID == op.ID {
				t.Fatal("expected a fresh deletion operation")
			}
			f.withdraw(t)
		})
	}
}

func TestFleetDeletionRequiresConfirmationAndEnabledOperations(t *testing.T) {
	f := newDeletionFixture(t)
	resp := do(f.handler, "DELETE", fleetDeletionPath, f.token, strings.ReplaceAll(fleetDeletionBody, `"confirmName":"qwen-dual"`, `"confirmName":"wrong"`))
	if resp.Code != 400 {
		t.Fatalf("confirmation: %d", resp.Code)
	}
	f.s.fleetDeletionEnabled = false
	if resp := do(f.handler, "DELETE", fleetDeletionPath, f.token, fleetDeletionBody); resp.Code != 503 {
		t.Fatalf("disabled deletion: %d", resp.Code)
	}
	if f.deletes != 0 {
		t.Fatal("disabled deletion uninstalled a release")
	}
}

func TestFleetDeletionUsesObjectPreconditionsAndKeepsNewFleetSeparate(t *testing.T) {
	f := newDeletionFixture(t)
	f.submit(t)
	f.withdraw(t)
	f.step(t, deletionUninstalling)
	_ = f.dyn.Resource(shutdownPodsGVR).Namespace("models").Delete(t.Context(), "qwen-pod", metav1.DeleteOptions{})
	f.step(t, deletionFleet)
	found := false
	for _, action := range f.dyn.Actions() {
		if action.GetVerb() == "delete" && action.GetResource() == cluster.ModelFleetsGVR {
			options := action.(k8stesting.DeleteAction).GetDeleteOptions()
			if options.Preconditions == nil || options.Preconditions.UID == nil || string(*options.Preconditions.UID) != "uid-qwen-dual" || options.Preconditions.ResourceVersion == nil || *options.Preconditions.ResourceVersion != "1" {
				t.Fatalf("missing object identity guard: %+v", options)
			}
			found = true
		}
	}
	if !found {
		t.Fatal("Fleet was not deleted")
	}
	f.step(t, shutdownCompleted)
	replacement := fleetTestObject("qwen-dual")
	replacement.SetUID("new-fleet-uid")
	if _, err := f.dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), replacement, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	resp := do(f.handler, "GET", fleetDeletionPath+"?uid=new-fleet-uid", f.token, "")
	if resp.Code != 404 {
		t.Fatalf("old progress attached to replacement: %d %s", resp.Code, resp.Body.String())
	}
	resp = do(f.handler, "GET", strings.Replace(fleetDeletionPath, "qwen-dual", "another-fleet", 1)+"?uid=uid-qwen-dual", f.token, "")
	if resp.Code != 404 {
		t.Fatalf("progress escaped Fleet name: %d %s", resp.Code, resp.Body.String())
	}
	resp = do(f.handler, "GET", fleetDeletionPath+"?uid=uid-qwen-dual", f.token, "")
	if resp.Code != 200 {
		t.Fatal("old UID completion lost")
	}
}

func TestFleetDeletionResumesAfterNamespaceCleanup(t *testing.T) {
	f := newDeletionFixture(t)
	f.submit(t)
	f.withdraw(t)
	record := f.record(t)
	op := record.Operation.copy()
	// The member namespace is already gone when a restarted worker submits the Fleet DELETE.
	op.Phase = deletionFleet
	op.NamespaceCleanupResult = "Namespace qwen-dual removed"
	if _, err := f.s.fleetShutdown.update(t.Context(), record, op); err != nil {
		t.Fatal(err)
	}
	f.step(t, deletionFleet)
	f.step(t, shutdownCompleted)
	if final := f.record(t).Operation; f.deletes != 0 || !strings.Contains(final.Message, op.NamespaceCleanupResult) {
		t.Fatalf("unexpected recovery: uninstalls=%d, message=%q", f.deletes, final.Message)
	}
}

func TestFleetDeletionLLMServiceWaitsForVerifiedFinalizer(t *testing.T) {
	for _, result := range []string{"complete", "replaced"} {
		t.Run(result, func(t *testing.T) {
			f := newDeletionFixture(t)
			f.backend, f.uid = "llmsvc", "operator-object"
			f.submit(t)
			f.withdraw(t)
			f.step(t, deletionUninstalling) // Swiss accepted the asynchronous delete.
			f.step(t, deletionUninstalling) // The operator has already removed the Helm revision.
			if result == "replaced" {
				f.uid = "replacement"
				f.step(t, shutdownBlocked)
				if !strings.Contains(f.record(t).Operation.Message, "identity") {
					t.Fatal("foreign LLMService was accepted")
				}
			} else {
				f.exists = false
				f.step(t, deletionUninstalling) // live Pod still present
				if err := f.dyn.Resource(shutdownPodsGVR).Namespace("models").Delete(t.Context(), "qwen-pod", metav1.DeleteOptions{}); err != nil {
					t.Fatal(err)
				}
				f.step(t, deletionFleet)
				f.step(t, shutdownCompleted)
			}
			if f.deletes != 1 {
				t.Fatalf("Swiss DELETE called %d times", f.deletes)
			}
		})
	}
}

func TestFleetDeletionNeverReadsKubernetesSecrets(t *testing.T) {
	f := newDeletionFixture(t)
	f.typed.PrependReactor("*", "secrets", func(action k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(corev1.Resource("secrets"), "", errors.New("fleetd must not access secrets"))
	})
	f.submit(t)
	f.withdraw(t)
	f.step(t, deletionUninstalling)
	_ = f.dyn.Resource(shutdownPodsGVR).Namespace("models").Delete(t.Context(), "qwen-pod", metav1.DeleteOptions{})
	f.step(t, deletionFleet)
	f.step(t, shutdownCompleted)
	if f.deletes != 1 {
		t.Fatalf("Swiss DELETE called %d times, want 1", f.deletes)
	}
	for _, action := range f.typed.Actions() {
		if action.GetResource().Resource == "secrets" {
			t.Fatalf("fleetd accessed Kubernetes secrets during deletion: %v", action)
		}
	}
}

func TestFleetDeletionObjectErrorBlocksBeforeWithdrawal(t *testing.T) {
	f := newDeletionFixture(t)
	f.extraObjects = []map[string]any{{"ref": map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "name": "qwen"}, "error": "forbidden"}}
	f.submit(t)
	f.step(t, shutdownBlocked)
	obj, err := f.s.kube.GetModelFleet(t.Context(), fleetTestNamespace, "qwen-dual")
	msg := f.record(t).Operation.Message
	if err != nil || fleetMembersDisabled(obj) || f.deletes != 0 || !strings.Contains(msg, "could not verify all member release objects") {
		t.Fatalf("unexpected preflight result: %s (error %v)", msg, err)
	}
}

func TestFleetDeletionRequiresManifestSummaryWithHooks(t *testing.T) {
	for _, tc := range []struct {
		name      string
		mutate    func(*deletionFixture)
		wantError string
	}{
		{
			name:      "missing summary fails closed",
			mutate:    func(f *deletionFixture) { f.omitManifestSummary = true },
			wantError: "manifest and hook summary",
		},
		{
			name:      "incomplete summary fails closed",
			mutate:    func(f *deletionFixture) { f.manifestSummary["complete"] = false },
			wantError: "manifest and hook summary",
		},
		{
			name:      "hooks omitted fails closed",
			mutate:    func(f *deletionFixture) { f.manifestSummary["includesHooks"] = false },
			wantError: "manifest and hook summary",
		},
		{
			name:      "summary error fails closed",
			mutate:    func(f *deletionFixture) { f.manifestSummary["error"] = "failed to decode hook manifest" },
			wantError: "manifests and hooks",
		},
		{
			name:      "empty kinds fails closed",
			mutate:    func(f *deletionFixture) { f.manifestSummary["kinds"] = []string{} },
			wantError: "manifests and hooks",
		},
		{
			name:      "blank kind fails closed",
			mutate:    func(f *deletionFixture) { f.manifestSummary["kinds"] = []string{"ConfigMap", " "} },
			wantError: "manifests and hooks",
		},
		{
			name:      "unexpanded List fails closed",
			mutate:    func(f *deletionFixture) { f.manifestSummary["kinds"] = []string{"ConfigMap", "List"} },
			wantError: "unexpanded List",
		},
		{
			name:      "hook pvc absent from objects blocks deletion",
			mutate:    func(f *deletionFixture) { f.manifestSummary["kinds"] = []string{"ConfigMap", "PersistentVolumeClaim"} },
			wantError: "PersistentVolumeClaim",
		},
		{
			name: "typed pvc list in summary blocks deletion",
			mutate: func(f *deletionFixture) {
				f.manifestSummary["kinds"] = []string{"ConfigMap", "PersistentVolumeClaimList"}
			},
			wantError: "PersistentVolumeClaim",
		},
		{
			name:      "typed pv list in summary blocks deletion",
			mutate:    func(f *deletionFixture) { f.manifestSummary["kinds"] = []string{"PersistentVolumeList"} },
			wantError: "PersistentVolume",
		},
		{
			name:      "typed namespace list in summary blocks deletion",
			mutate:    func(f *deletionFixture) { f.manifestSummary["kinds"] = []string{"NamespaceList"} },
			wantError: "Namespace",
		},
		{
			name:      "hook namespace absent from objects blocks deletion",
			mutate:    func(f *deletionFixture) { f.manifestSummary["kinds"] = []string{"Namespace"} },
			wantError: "Namespace",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newDeletionFixture(t)
			tc.mutate(f)
			f.submit(t)
			f.step(t, shutdownBlocked)
			obj, err := f.s.kube.GetModelFleet(t.Context(), fleetTestNamespace, "qwen-dual")
			msg := f.record(t).Operation.Message
			if err != nil || fleetMembersDisabled(obj) || f.deletes != 0 || !strings.Contains(msg, tc.wantError) {
				t.Fatalf("unexpected preflight result: %s (error %v)", msg, err)
			}
		})
	}
}

func TestFleetDeletionRejectsMissingOrReplacedReleaseUID(t *testing.T) {
	t.Run("missing helm uid blocks before withdrawal", func(t *testing.T) {
		f := newDeletionFixture(t)
		f.uid = ""
		f.submit(t)
		f.step(t, shutdownBlocked)
		obj, err := f.s.kube.GetModelFleet(t.Context(), fleetTestNamespace, "qwen-dual")
		msg := f.record(t).Operation.Message
		if err != nil || fleetMembersDisabled(obj) || f.deletes != 0 || !strings.Contains(msg, "release identity") {
			t.Fatalf("unexpected preflight result: %s (error %v)", msg, err)
		}
	})

	t.Run("replaced helm release at same revision blocks before uninstall", func(t *testing.T) {
		f := newDeletionFixture(t)
		f.submit(t)
		f.withdraw(t)
		f.uid = "helm-release-uid-replacement"
		f.step(t, shutdownBlocked)
		if f.deletes != 0 || !strings.Contains(f.record(t).Operation.Message, "identity") {
			t.Fatalf("accepted replaced Helm release at same revision: %s", f.record(t).Operation.Message)
		}
	})

	t.Run("resumed record without releaseUID blocks before uninstall", func(t *testing.T) {
		f := newDeletionFixture(t)
		f.submit(t)
		f.withdraw(t)
		record := f.record(t)
		op := record.Operation.copy()
		op.MemberStates[0].ReleaseUID = ""
		if _, err := f.s.fleetShutdown.update(t.Context(), record, op); err != nil {
			t.Fatal(err)
		}
		f.step(t, shutdownBlocked)
		if f.deletes != 0 || !strings.Contains(f.record(t).Operation.Message, "identity") {
			t.Fatalf("accepted resumed record with empty ReleaseUID: %s", f.record(t).Operation.Message)
		}
	})
}

func TestFleetDeletionEnforcesIdleHelmStatusAllowlist(t *testing.T) {
	for _, tc := range []struct {
		name           string
		helmStatus     string
		omitPlanStatus bool
	}{
		{name: "uninstalling with applied planStatus", helmStatus: "uninstalling"},
		{name: "uninstalling with omitted planStatus", helmStatus: "uninstalling", omitPlanStatus: true},
		{name: "superseded", helmStatus: "superseded"},
		{name: "uninstalled", helmStatus: "uninstalled"},
		{name: "empty", helmStatus: ""},
	} {
		t.Run("preflight "+tc.name, func(t *testing.T) {
			f := newDeletionFixture(t)
			f.helmStatus = tc.helmStatus
			f.omitPlanStatus = tc.omitPlanStatus
			f.submit(t)
			f.step(t, shutdownBlocked)
			obj, err := f.s.kube.GetModelFleet(t.Context(), fleetTestNamespace, "qwen-dual")
			if err != nil || fleetMembersDisabled(obj) || f.deletes != 0 {
				t.Fatalf("accepted non-idle Helm status %q during preflight: %s (err %v)", tc.helmStatus, f.record(t).Operation.Message, err)
			}
		})
	}

	for _, status := range []string{"uninstalling", "superseded", ""} {
		t.Run("before uninstall "+status, func(t *testing.T) {
			f := newDeletionFixture(t)
			f.submit(t)
			f.withdraw(t)
			f.helmStatus = status
			f.step(t, shutdownBlocked)
			if f.deletes != 0 {
				t.Fatalf("uninstalled after Helm status became %q", status)
			}
		})
	}

	t.Run("failed helm status remains eligible", func(t *testing.T) {
		f := newDeletionFixture(t)
		f.helmStatus = "failed"
		f.submit(t)
		f.withdraw(t)
		f.step(t, deletionUninstalling)
		if f.deletes != 1 {
			t.Fatalf("Swiss DELETE called %d times for failed Helm release, want 1", f.deletes)
		}
	})
}

func TestFleetDeletionRechecksInstalledObjectsBeforeUninstall(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*deletionFixture)
	}{
		{
			name: "pvc in objects",
			mutate: func(f *deletionFixture) {
				f.extraObjects = []map[string]any{{"ref": map[string]any{"apiVersion": "v1", "kind": "PersistentVolumeClaim", "name": "qwen-data", "namespace": "models"}}}
			},
		},
		{
			name: "pvc hook in manifest summary",
			mutate: func(f *deletionFixture) {
				f.manifestSummary["kinds"] = []string{"ConfigMap", "PersistentVolumeClaim"}
			},
		},
		{
			name: "typed pv list in manifest summary",
			mutate: func(f *deletionFixture) {
				f.manifestSummary["kinds"] = []string{"ConfigMap", "PersistentVolumeList"}
			},
		},
		{
			name: "typed pvc list in objects",
			mutate: func(f *deletionFixture) {
				f.extraObjects = []map[string]any{{"ref": map[string]any{"apiVersion": "v1", "kind": "PersistentVolumeClaimList", "name": "qwen-data", "namespace": "models"}}}
			},
		},
		{
			name: "manifest summary unavailable before uninstall",
			mutate: func(f *deletionFixture) {
				f.omitManifestSummary = true
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newDeletionFixture(t)
			f.submit(t)
			f.withdraw(t)
			tc.mutate(f)
			f.step(t, shutdownBlocked)
			if f.deletes != 0 {
				t.Fatal("uninstalled after the preflight became unsafe")
			}
		})
	}
}

func (f *deletionFixture) removeRelease(t *testing.T) {
	t.Helper()
	f.exists = false
	if err := f.dyn.Resource(shutdownModelRoutesGVR).Namespace(f.namespace).Delete(t.Context(), "qwen", metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"qwen", "qwen-cart"} {
		if err := f.dyn.Resource(shutdownDeploymentsGVR).Namespace(f.namespace).Delete(t.Context(), name, metav1.DeleteOptions{}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestFleetDeletionMissingRelease(t *testing.T) {
	for _, when := range []string{"before submission", "after withdrawal"} {
		t.Run(when, func(t *testing.T) {
			f := newDeletionFixtureInNamespace(t, "qwen-dual")
			if when == "before submission" {
				f.removeRelease(t)
				f.submit(t)
				// Retry an operation that blocked in preparation on the previous version.
				record := f.record(t)
				f.s.blockFleetShutdown(t.Context(), record, record.Operation, errors.New("Swiss release identity or ownership no longer matches the Fleet member"))
				f.submit(t)
				f.withdraw(t)
			} else {
				f.submit(t)
				f.withdraw(t)
				f.removeRelease(t)
			}
			f.step(t, deletionUninstalling)
			op := f.record(t).Operation
			if op.Members[0].Phase != shutdownVerifying || op.MemberStates[0].MissingSince.IsZero() || !op.MemberStates[0].DeleteRequestedAt.IsZero() {
				t.Fatalf("expected independent resource verification: %+v", op)
			}
			if err := f.dyn.Resource(shutdownPodsGVR).Namespace(f.namespace).Delete(t.Context(), "qwen-pod", metav1.DeleteOptions{}); err != nil {
				t.Fatal(err)
			}
			f.step(t, deletionNamespace)
			f.step(t, deletionNamespace)
			f.step(t, deletionFleet)
			f.step(t, shutdownCompleted)
			if f.deletes != 0 {
				t.Fatal("sent DELETE for an absent release")
			}
			if _, err := f.dyn.Resource(fleetNamespacesGVR).Get(t.Context(), f.namespace, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
				t.Fatalf("namespace still present: %v", err)
			}
		})
	}
}

func TestFleetDeletionMissingReleaseOwnership(t *testing.T) {
	for _, kind := range []string{"unmanaged", "uid", "claim", "manager", "replacement", "route", "record", "incomplete status"} {
		t.Run(kind, func(t *testing.T) {
			ns := "qwen-dual"
			if kind == "unmanaged" {
				ns = "models"
			}
			f := newDeletionFixtureInNamespace(t, ns)
			if kind == "route" {
				f.exists = false
			} else {
				f.removeRelease(t)
			}
			f.submit(t)
			if kind == "incomplete status" {
				f.omitExists = true
			} else if kind != "unmanaged" && kind != "record" {
				f.withdraw(t)
			}
			switch kind {
			case "uid", "claim", "manager":
				namespaces := f.dyn.Resource(fleetNamespacesGVR)
				obj, err := namespaces.Get(t.Context(), ns, metav1.GetOptions{})
				if err != nil {
					t.Fatal(err)
				}
				switch kind {
				case "uid":
					obj.SetUID("recreated")
				case "claim":
					obj.SetAnnotations(nil)
				case "manager":
					obj.SetLabels(nil)
				}
				if _, err = namespaces.Update(t.Context(), obj, metav1.UpdateOptions{}); err != nil {
					t.Fatal(err)
				}
			case "replacement":
				f.exists = true
			case "record":
				record := f.record(t)
				op := record.Operation
				op.Members[0].Name = "other"
				if _, err := f.s.fleetShutdown.update(t.Context(), record, op); err != nil {
					t.Fatal(err)
				}
			}
			f.step(t, shutdownBlocked)
			if f.deletes != 0 {
				t.Fatal("uninstalled without verified identity")
			}
		})
	}
}
