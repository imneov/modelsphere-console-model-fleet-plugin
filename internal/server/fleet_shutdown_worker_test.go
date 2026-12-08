package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
)

func TestFleetShutdownResumesFailedApplyAndVerifiesRemainingPod(t *testing.T) {
	testFleetShutdownResumesFailedApply(t, true)
}

func TestFleetShutdownDoesNotRetryApplyOnUnchangedHelmRevision(t *testing.T) {
	testFleetShutdownResumesFailedApply(t, false)
}

func testFleetShutdownResumesFailedApply(t *testing.T, firstApplyAdvancesRevision bool) {
	t.Helper()
	t.Setenv("POD_NAMESPACE", "console-system")
	t.Setenv("FLEET_TEST_SHUTDOWN_KEY", "server-credential")
	ctx := t.Context()
	fleet := fleetTestObject("qwen-dual")
	fleet.SetResourceVersion("1")
	fleet.SetAnnotations(map[string]string{
		fleetCreationAnnotation: `{"request":{"name":"qwen-dual","modelName":"qwen3-8b","members":[{"name":"h800","namespace":"models","release":"qwen"}]}}`,
	})
	err := unstructured.SetNestedField(fleet.Object, []any{map[string]any{
		"name": "h800", "backend": map[string]any{"modelRouteRef": "models/qwen"},
	}}, "spec", "members")
	if err != nil {
		t.Fatal(err)
	}
	system := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Namespace"}}
	system.SetName("kube-system")
	system.SetUID("target-uid")
	route := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "routing.modelsphere.dev/v1alpha1", "kind": "ModelRoute"}}
	route.SetNamespace("models")
	route.SetName("qwen")
	route.SetUID("route-uid")
	cartLabels := map[string]any{"app.kubernetes.io/instance": "qwen", "app.kubernetes.io/name": "cart"}
	cartPod := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Pod"}}
	cartPod.SetNamespace("models")
	cartPod.SetName("qwen-cart-pod")
	if err := unstructured.SetNestedMap(cartPod.Object, cartLabels, "metadata", "labels"); err != nil {
		t.Fatal(err)
	}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		cluster.ModelFleetsGVR: "ModelFleetList", fleetShutdownConfigMaps: "ConfigMapList",
		shutdownDeploymentsGVR: "DeploymentList", shutdownPodsGVR: "PodList",
	}, fleet, system, route, cartPod,
		shutdownSwissTestDeployment("qwen", map[string]any{"app": "qwen-vllm"}, 1),
		shutdownSwissTestDeployment("qwen-cart", cartLabels, 2))
	dyn.PrependReactor("create", "configmaps", func(action k8stesting.Action) (bool, runtime.Object, error) {
		obj := action.(k8stesting.CreateAction).GetObject().(*unstructured.Unstructured)
		obj.SetResourceVersion("1")
		obj.SetUID("stored-operation")
		return false, nil, nil
	})
	kube := cluster.NewKubeFrom(dyn)
	store := newFleetShutdownStore(kube, "console-test", "console")
	const fleetUID = "uid-qwen-dual"
	shutdownPlan := shutdownWorkerTestPlan(true)
	plan, revision, phase, note := shutdownWorkerTestPlan(false), 1, "applied", ""
	var applies atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer server-credential" {
			t.Error("Swiss did not receive the service credential")
		}
		write := func(v any) { _ = json.NewEncoder(w).Encode(v) }
		switch r.URL.Path {
		case "/api/cluster":
			write(map[string]any{"clusterUID": "target-uid", "allowDeploy": true})
		case "/api/releases/models/qwen/status":
			helmStatus := "deployed"
			if phase == "failed" && firstApplyAdvancesRevision {
				helmStatus = "failed"
			}
			write(map[string]any{
				"exists": true, "release": "qwen", "namespace": "models", "revision": revision, "backend": "helm",
				"helmStatus": helmStatus, "model": "qwen3-8b", "planStatus": map[string]any{"phase": phase, "action": "apply", "note": note},
			})
		case "/api/releases/models/qwen/plan":
			write(plan)
		case "/api/releases/models/qwen/objects":
			_, _ = fmt.Fprint(w, `{"objects":[{"ref":{"apiVersion":"routing.modelsphere.dev/v1alpha1","kind":"ModelRoute","namespace":"models","name":"qwen"},"live":{"spec":{"nginx":{}}}}]}`)
		case "/api/plans":
			write(shutdownPlan)
		case "/api/diff":
			write(map[string]any{"planHash": "stop", "exists": true, "changed": true, "revision": revision})
		case "/api/apply":
			var body struct {
				Note, PlanHash string
				ExpectRevision int
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if body.ExpectRevision != revision || body.PlanHash != "stop" || body.Note == note || body.Note == "" {
				t.Errorf("unexpected Apply input: %+v, revision %d", body, revision)
			}
			checkpoint, err := store.get(ctx, "default", fleetUID)
			if err != nil || checkpoint.Operation.MemberStates[0].Attempt.Note != body.Note {
				t.Errorf("Apply attempt was not persisted: %+v, %v", checkpoint, err)
			}
			fleet, err := kube.GetModelFleet(ctx, fleetTestNamespace, "qwen-dual")
			if err != nil || !confirmShutdownGateway(&fleetShutdownOperation{}, fleet) {
				t.Errorf("Apply was submitted before gateway withdrawal: %v", err)
			}
			applyCount := applies.Add(1)
			note, plan = body.Note, shutdownPlan
			if applyCount != 1 || firstApplyAdvancesRevision {
				revision++
			}
			deployments := dyn.Resource(shutdownDeploymentsGVR).Namespace("models")
			name := "qwen"
			if applyCount == 2 {
				name = "qwen-cart"
			}
			deployment, err := deployments.Get(ctx, name, metav1.GetOptions{})
			if err == nil {
				err = unstructured.SetNestedField(deployment.Object, int64(0), "spec", "replicas")
			}
			if err == nil {
				_, err = deployments.Update(ctx, deployment, metav1.UpdateOptions{})
			}
			if err != nil {
				t.Error(err)
			}
			if applyCount == 1 {
				phase = "failed"
				http.Error(w, "failed after scaling the engine", http.StatusInternalServerError)
				return
			}
			phase = "applied"
			panic(http.ErrAbortHandler)
		default:
			t.Errorf("unexpected Swiss request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()
	cfg := &config.Config{
		InferenceFleets: &config.InferenceFleets{Namespace: fleetTestNamespace, SwissBackend: "swiss"},
		Backends:        []config.Backend{{Name: "swiss", Prefix: "/api/deploy", URL: upstream.URL + "/api", APIKeyEnv: "FLEET_TEST_SHUTDOWN_KEY"}},
	}
	s := newTestServer(cfg)
	s.kube, s.fleetShutdown = kube, store
	handler := s.Handler()
	admin := "admin"
	const path = fleetOAPIPrefix + "/namespaces/llm-route/model-fleets/qwen-dual/shutdown"
	request := func(method, path, body string, want int) fleetShutdownView {
		t.Helper()
		response := do(handler, method, path, admin, body)
		if response.Code != want {
			t.Fatalf("%s %s: %d %s, want %d", method, path, response.Code, response.Body.String(), want)
		}
		var view fleetShutdownView
		if err := json.Unmarshal(response.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		return view
	}
	step := func(want string) {
		t.Helper()
		record, err := s.fleetShutdown.get(ctx, "default", fleetUID)
		if err != nil {
			t.Fatal(err)
		}
		s.advanceFleetShutdown(ctx, record)
		if view := request("GET", path, "", http.StatusOK); view.Phase != want {
			t.Fatalf("phase = %q, want %q, view = %+v", view.Phase, want, view)
		}
	}
	original := request("PATCH", path, fleetWithdrawBody, http.StatusAccepted)
	if duplicate := request("PATCH", path, fleetWithdrawBody, http.StatusAccepted); original.ID == "" || original.ID != duplicate.ID {
		t.Fatalf("repeated requests returned different operations: %q and %q", original.ID, duplicate.ID)
	}
	step(shutdownWithdrawing)
	step(shutdownWithdrawing)
	step(shutdownWithdrawing)
	live, err := kube.GetModelFleet(ctx, fleetTestNamespace, "qwen-dual")
	if err != nil || !fleetMembersDisabled(live) {
		t.Fatalf("Fleet was not patched: %v", err)
	}
	live.SetGeneration(2)
	if err := unstructured.SetNestedSlice(live.Object, []any{map[string]any{
		"type": "GatewaySynced", "status": "True", "reason": "AllMembersDisabled", "observedGeneration": int64(2),
	}}, "status", "conditions"); err != nil {
		t.Fatal(err)
	}
	if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Update(ctx, live, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	step(shutdownScaling)
	step(shutdownScaling)
	step(shutdownBlocked)
	blocked := request("GET", path, "", http.StatusOK)
	assertShutdownSwissCount(t, blocked.Members[0].Engine.Desired, 0)
	assertShutdownSwissCount(t, blocked.Members[0].Cart.Desired, 2)
	assertShutdownSwissCount(t, blocked.Members[0].Cart.Pods, 1)
	s.fleetShutdown = newFleetShutdownStore(kube, "console-test", "console")
	resumed := request("PATCH", path, `{"uid":"uid-qwen-dual","generation":2}`, http.StatusAccepted)
	if resumed.ID != original.ID {
		t.Fatalf("resume replaced the operation: %+v", resumed)
	}
	step(shutdownScaling)
	if !firstApplyAdvancesRevision {
		step(shutdownBlocked)
		blocked := request("GET", path, "", http.StatusOK)
		if count := applies.Load(); count != 1 || !strings.Contains(blocked.Members[0].Error, "archive") {
			t.Fatalf("unsafe retry was not blocked: applies=%d, member=%+v", count, blocked.Members[0])
		}
		return
	}
	step(shutdownVerifying)
	waiting := request("GET", path, "", http.StatusOK)
	assertShutdownSwissCount(t, waiting.Members[0].Cart.Desired, 0)
	assertShutdownSwissCount(t, waiting.Members[0].Cart.Pods, 1)
	if err := dyn.Resource(shutdownPodsGVR).Namespace("models").Delete(ctx, "qwen-cart-pod", metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	step(shutdownCompleted)
	complete := request("GET", path, "", http.StatusOK)
	assertShutdownSwissCount(t, complete.Members[0].Cart.Pods, 0)
	if complete.Gateway.State != "withdrawn" || complete.CompletedAt.IsZero() {
		t.Fatalf("incomplete result: %+v", complete)
	}
	record, err := s.fleetShutdown.get(ctx, "default", fleetUID)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.retireFleetShutdown(ctx, record); err != nil {
		t.Fatal(err)
	}
	if got := request("GET", path, "", http.StatusOK); got.ID != original.ID || got.Phase != shutdownCompleted {
		t.Fatalf("completion disappeared after active record cleanup: %+v", got)
	}
	if duplicate := request("PATCH", path, `{"uid":"uid-qwen-dual","generation":2}`, http.StatusAccepted); duplicate.ID != original.ID {
		t.Fatalf("retired operation was recreated: %+v", duplicate)
	}
	s.fleetShutdown = nil
	if got := request("GET", path, "", http.StatusOK); got.ID != original.ID {
		t.Fatalf("read-only Console lost the completed result: %+v", got)
	}
}

func shutdownWorkerTestPlan(stopped bool) map[string]any {
	replicas, cartReplicas, hash := 1, 2, "start"
	if stopped {
		replicas, cartReplicas, hash = 0, 0, "stop"
	}
	return map[string]any{
		"release": map[string]any{"namespace": "models", "name": "qwen"},
		"chart":   map[string]any{"name": "vllm", "version": "0.9.8"},
		"source":  map[string]any{"model": "qwen", "version": "1.0.0"},
		"hash":    hash,
		"layers": map[string]any{"form": map[string]any{
			"replicaCount": replicas, "cart": map[string]any{"enabled": true, "replicas": cartReplicas},
			"scaler": map[string]any{"enabled": !stopped}, "sloRequirement": map[string]any{"enabled": !stopped},
		}},
	}
}

func TestFleetShutdownReverifiesNoChangeAfterFailedApply(t *testing.T) {
	zero := 0
	one := 1
	observation := &fleetShutdownObservation{
		Status: fleetShutdownStatus{
			fleetSwissStatus: fleetSwissStatus{Revision: 2, Backend: "helm", HelmStatus: "failed"},
			PlanStatus:       &fleetShutdownPlanStatus{Action: "apply", Phase: "failed", Note: "this-attempt"},
		},
		Plan: fleetShutdownPlan{fleetSwissPlan: fleetSwissPlan{
			Hash: "stop", Layers: map[string]map[string]any{"form": shutdownValues(nil, true)},
		}},
		Engine: fleetShutdownWorkload{Desired: &zero, Pods: &zero},
		Cart:   fleetShutdownWorkload{Desired: &zero, Pods: &one},
	}
	state := &fleetShutdownMemberState{
		StopPlan: "stop", VerifiedRevision: 2, Retry: true,
		Attempt: fleetShutdownAttempt{Note: "this-attempt", Revision: 1},
	}
	member := &fleetShutdownMemberView{}
	if apply, err := reconcileShutdownMember(t.Context(), nil, member, state, observation); apply || err != nil || member.Phase != shutdownVerifying {
		t.Fatalf("still one CART Pod: apply=%t, phase=%s, error=%v", apply, member.Phase, err)
	}
	observation.Cart.Pods = &zero
	if apply, err := reconcileShutdownMember(t.Context(), nil, member, state, observation); apply || err != nil || member.Phase != shutdownStopped {
		t.Fatalf("all Pods exited: apply=%t, phase=%s, error=%v", apply, member.Phase, err)
	}
}
