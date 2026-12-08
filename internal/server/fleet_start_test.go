package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
)

func TestFleetStartupRecoversRollbackAndWaitsForReadiness(t *testing.T) {
	testFleetStartupRecovery(t, false)
}

func TestFleetStartupCorrectsLegacyRollbackOnlyAfterConfirmation(t *testing.T) {
	testFleetStartupRecovery(t, true)
}

func TestFleetStartupPublishesReadyMembersInBatches(t *testing.T) {
	t.Setenv("POD_NAMESPACE", "console-system")
	t.Setenv("FLEET_TEST_STARTUP_KEY", "startup-credential")
	ctx := t.Context()
	fleet := fleetTestObject("qwen-dual")
	fleet.SetResourceVersion("42")
	fleet.SetAnnotations(map[string]string{
		fleetCreationAnnotation: `{"request":{"name":"qwen-dual","modelName":"qwen3-8b","members":[{"name":"slow","namespace":"models","release":"slow"},{"name":"fast","namespace":"models","release":"fast"}]}}`,
	})
	fleet.Object["spec"].(map[string]any)["defaultMember"] = "slow"
	members := []any{
		map[string]any{"name": "slow", "backend": map[string]any{"modelRouteRef": "models/slow"}},
		map[string]any{"name": "fast", "backend": map[string]any{"modelRouteRef": "models/fast"}},
	}
	fleet.Object["spec"].(map[string]any)["members"] = members
	op, err := newFleetShutdownOperation("default", "target-uid", "admin", fleet, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	fleet.SetGeneration(2)
	op.Prepared, op.Phase, op.WithdrawGeneration = true, shutdownCompleted, 2
	op.Gateway.State = "withdrawn"
	now := time.Now().UTC()
	op.Startup = &fleetStartupOperation{
		fleetStartupView: fleetStartupView{ID: "startup-id", FleetUID: op.FleetUID, Phase: startupRestoring},
	}
	system := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Namespace"}}
	system.SetName("kube-system")
	system.SetUID("target-uid")
	fleetStatus := func(obj *unstructured.Unstructured, reason, ready string) {
		obj.Object["status"] = map[string]any{
			"endpoint": "https://gateway.example/v1", "observedGeneration": obj.GetGeneration(),
			"conditions": []any{
				map[string]any{"type": "GatewaySynced", "status": "True", "reason": reason},
				map[string]any{"type": "Ready", "status": ready},
			},
		}
	}
	fleetStatus(fleet, "AllMembersDisabled", "False")
	objects := []runtime.Object{fleet, system}
	for i, name := range []string{"slow", "fast"} {
		members[i].(map[string]any)["disabled"] = true
		op.MemberStates[i] = fleetShutdownMemberState{
			Route: "models/" + name, RouteUID: name + "-route", Backend: "helm",
			StartRevision: 3, StartPlan: "start", StopPlan: "stop",
		}
		op.Startup.Members = append(op.Startup.Members, fleetStartupMember{fleetMemberInput: op.Members[i].fleetMemberInput, Phase: startupRestoring})
		op.Startup.MemberStates = append(op.Startup.MemberStates, fleetStartupMemberState{
			StoppedRevision: 4, Attempt: fleetShutdownAttempt{Note: name, Revision: 4, StartedAt: now},
		})
		route := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "routing.modelsphere.dev/v1alpha1", "kind": "ModelRoute"}}
		route.SetName(name)
		route.SetNamespace("models")
		route.SetUID(types.UID(name + "-route"))
		if name == "fast" {
			route.Object["status"] = map[string]any{"ready": true, "backends": int64(1)}
		}
		labels := map[string]any{"app": name + "-vllm"}
		engine := shutdownSwissTestDeployment(name, labels, 1)
		engine.SetAnnotations(map[string]string{"meta.helm.sh/release-name": name, "meta.helm.sh/release-namespace": "models"})
		engine.Object["status"] = map[string]any{"availableReplicas": int64(1)}
		pod := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "v1", "kind": "Pod",
			"metadata": map[string]any{"name": name + "-pod", "namespace": "models", "labels": labels},
		}}
		objects = append(objects, route, engine, pod)
	}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		cluster.ModelFleetsGVR: "ModelFleetList", fleetShutdownConfigMaps: "ConfigMapList",
		shutdownDeploymentsGVR: "DeploymentList", shutdownPodsGVR: "PodList",
	}, objects...)
	kube := cluster.NewKubeFrom(dyn)
	store := newFleetShutdownStore(kube, "console-test", "console")
	if _, err := store.create(ctx, "default", op.FleetUID, op); err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		write := func(v any) { _ = json.NewEncoder(w).Encode(v) }
		if r.URL.Path == "/api/cluster" {
			write(map[string]any{"allowDeploy": true})
			return
		}
		parts := strings.Split(r.URL.Path, "/")
		if r.Method != http.MethodGet || len(parts) != 6 {
			t.Errorf("unexpected Swiss request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
			return
		}
		name := parts[4]
		switch parts[5] {
		case "status":
			write(map[string]any{
				"exists": true, "release": name, "namespace": "models", "revision": 5, "backend": "helm", "helmStatus": "deployed",
				"model": "qwen3-8b", "planStatus": map[string]any{"phase": "applied", "action": "rollback", "note": name},
			})
		case "plan":
			plan := shutdownWorkerTestPlan(false)
			plan["release"].(map[string]any)["name"] = name
			plan["layers"].(map[string]any)["form"].(map[string]any)["cart"] = map[string]any{"enabled": false}
			write(plan)
		case "objects":
			_, _ = fmt.Fprintf(w, `{"objects":[{"ref":{"apiVersion":"routing.modelsphere.dev/v1alpha1","kind":"ModelRoute","namespace":"models","name":%q},"live":{"spec":{"nginx":{}}}}]}`, name)
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()
	server := newTestServer(&config.Config{
		InferenceFleets: &config.InferenceFleets{Namespace: fleetTestNamespace, SwissBackend: "swiss"},
		Backends:        []config.Backend{{Name: "swiss", Prefix: "/api/deploy", URL: upstream.URL + "/api", APIKeyEnv: "FLEET_TEST_STARTUP_KEY"}},
	})
	server.kube, server.fleetShutdown = kube, store
	readRecord := func() *fleetShutdownRecord {
		t.Helper()
		record, err := store.get(ctx, "default", op.FleetUID)
		if err != nil {
			t.Fatal(err)
		}
		return record
	}
	step := func(want string) *fleetStartupOperation {
		t.Helper()
		server.advanceFleetStartup(ctx, readRecord())
		progress := readRecord().Operation.Startup
		if progress.Phase != want {
			t.Fatalf("phase = %q, want %q: %s (%+v)", progress.Phase, want, progress.Message, progress.Members)
		}
		return progress
	}
	fleets := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace)
	observePatch := func(want []int, generation int64, fallback string) *unstructured.Unstructured {
		t.Helper()
		obj, err := fleets.Get(ctx, fleet.GetName(), metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		indexes, err := fleetWithdrawalMembers(obj)
		gotDefault, _, _ := unstructured.NestedString(obj.Object, "spec", "defaultMember")
		if err != nil || !slices.Equal(indexes, want) || gotDefault != fallback {
			t.Fatalf("published %v with default %q, want %v with default %q: %v", indexes, gotDefault, want, fallback, err)
		}
		obj.SetGeneration(generation)
		return obj
	}
	update := func(obj *unstructured.Unstructured) {
		t.Helper()
		if _, err := fleets.Update(ctx, obj, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
	}

	step(startupPublishing)
	observePatch(nil, 2, "slow")
	step(startupPublishing)
	first := observePatch([]int{1}, 3, "fast")
	update(first)
	if step(startupPublishing).GatewayPublished {
		t.Fatal("gateway was reported available before acknowledging the new generation")
	}
	fleetStatus(first, "Synced", "True")
	update(first)
	if partial := step(startupRestoring); !partial.GatewayPublished || partial.Members[0].Phase != startupRestoring {
		t.Fatalf("first member did not go live while the second was restoring: %+v", partial)
	}
	record := readRecord()
	changed := first.DeepCopy()
	changed.SetGeneration(4)
	if _, err := startupFleetGatewayState(changed, record.Operation, record.Operation.EnabledMembers); err == nil {
		t.Fatal("startup accepted an unrelated Fleet generation during partial publication")
	}
	record.Operation.Startup.ReadinessFrom = now.Add(-2 * fleetStartupReadinessWait)
	if _, err := store.update(ctx, record, record.Operation); err != nil {
		t.Fatal(err)
	}
	step(startupRestoring)
	observePatch([]int{1}, 3, "fast")

	routes := dyn.Resource(shutdownModelRoutesGVR).Namespace("models")
	slow, err := routes.Get(ctx, "slow", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	slow.Object["status"] = map[string]any{"ready": true, "backends": int64(1)}
	if _, err := routes.Update(ctx, slow, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	step(startupPublishing)
	step(startupPublishing)
	full := observePatch([]int{0, 1}, 4, "slow")
	update(full)
	step(startupPublishing)
	fleetStatus(full, "Synced", "True")
	update(full)
	step(startupCompleted)
	response := do(server.Handler(), "GET", fleetOAPIPrefix+"/namespaces/llm-route/model-fleets/qwen-dual/startup", "admin", "")
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"phase": "completed"`) {
		t.Fatalf("completed startup is missing after the second generation: %d %s", response.Code, response.Body)
	}
}

func testFleetStartupRecovery(t *testing.T, repairLegacy bool) {
	t.Helper()
	t.Setenv("POD_NAMESPACE", "console-system")
	t.Setenv("FLEET_TEST_STARTUP_KEY", "startup-credential")
	ctx := t.Context()
	fleet := fleetTestObject("qwen-dual")
	fleet.SetResourceVersion("42")
	fleet.SetAnnotations(map[string]string{
		fleetCreationAnnotation: `{"request":{"name":"qwen-dual","modelName":"qwen3-8b","members":[{"name":"h800","namespace":"models","release":"qwen"}]}}`,
	})
	if err := unstructured.SetNestedSlice(fleet.Object, []any{map[string]any{
		"name": "h800", "backend": map[string]any{"modelRouteRef": "models/qwen"},
	}}, "spec", "members"); err != nil {
		t.Fatal(err)
	}
	op, err := newFleetShutdownOperation("default", "target-uid", "admin", fleet, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	op.Prepared, op.Phase, op.WithdrawGeneration = true, shutdownCompleted, 2
	op.Gateway.State = "withdrawn"
	op.Members[0].Phase = shutdownStopped
	op.EnabledMembers = nil
	op.MemberStates[0] = fleetShutdownMemberState{
		Route: "models/qwen", RouteUID: "route-uid", Backend: "helm",
		StartRevision: 3, StartPlan: "start", StopPlan: "stop",
		Attempt: fleetShutdownAttempt{Note: "original-shutdown", Revision: 3},
	}
	const legacyNote = "legacy-rollback"
	if repairLegacy {
		now := time.Now().UTC()
		op.Startup = &fleetStartupOperation{
			fleetStartupView: fleetStartupView{
				ID: "legacy-startup", FleetUID: op.FleetUID, Phase: startupRestoring, UpdatedAt: now,
				Members: []fleetStartupMember{{fleetMemberInput: op.Members[0].fleetMemberInput, Phase: startupRestoring}},
			},
			MemberStates: []fleetStartupMemberState{{
				StoppedRevision: 4,
				Attempt:         fleetShutdownAttempt{Note: legacyNote, Revision: 4, StartedAt: now, Acknowledged: true},
			}},
		}
	}
	fleet.SetGeneration(2)
	if err := unstructured.SetNestedSlice(fleet.Object, []any{map[string]any{
		"name": "h800", "backend": map[string]any{"modelRouteRef": "models/qwen"}, "disabled": true,
	}}, "spec", "members"); err != nil {
		t.Fatal(err)
	}
	if err := unstructured.SetNestedSlice(fleet.Object, []any{map[string]any{
		"type": "GatewaySynced", "status": "True", "reason": "AllMembersDisabled", "observedGeneration": int64(2),
	}}, "status", "conditions"); err != nil {
		t.Fatal(err)
	}
	system := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Namespace"}}
	system.SetName("kube-system")
	system.SetUID("target-uid")
	route := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "routing.modelsphere.dev/v1alpha1", "kind": "ModelRoute"}}
	route.SetNamespace("models")
	route.SetName("qwen")
	route.SetUID("route-uid")
	route.Object["status"] = map[string]any{"ready": true, "backends": int64(1)}
	engineLabels := map[string]any{"app": "qwen-vllm"}
	cartLabels := map[string]any{"app.kubernetes.io/instance": "qwen", "app.kubernetes.io/name": "cart"}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		cluster.ModelFleetsGVR: "ModelFleetList", fleetShutdownConfigMaps: "ConfigMapList",
		shutdownDeploymentsGVR: "DeploymentList", shutdownPodsGVR: "PodList",
	}, fleet, system, route, shutdownSwissTestDeployment("qwen", engineLabels, 0), shutdownSwissTestDeployment("qwen-cart", cartLabels, 0))
	kube := cluster.NewKubeFrom(dyn)
	store := newFleetShutdownStore(kube, "console-test", "console")
	if _, err := store.create(ctx, "default", op.FleetUID, op); err != nil {
		t.Fatal(err)
	}
	var lock sync.Mutex
	rollbacks, corrections, writes := 0, 0, 0
	revision, restoreNote, restoreAction := 4, "", ""
	diffRevision := 5
	if repairLegacy {
		revision, restoreNote, restoreAction = 5, legacyNote, "rollback"
	}
	archive := func() map[string]any {
		plan := shutdownWorkerTestPlan(false)
		if repairLegacy {
			form := plan["layers"].(map[string]any)["form"].(map[string]any)
			form["replicaCount"] = 0
			form["scaler"] = map[string]any{"enabled": false}
		}
		return plan
	}
	corrected := func() map[string]any {
		plan := archive()
		plan["hash"] = "corrected"
		plan["layers"].(map[string]any)["form"].(map[string]any)["replicaCount"] = 1
		return plan
	}
	const releases = "/api/releases/models/qwen"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lock.Lock()
		defer lock.Unlock()
		if r.Header.Get("Authorization") != "Bearer startup-credential" {
			t.Error("Swiss did not receive the configured credential")
		}
		if r.Method != http.MethodGet {
			writes++
		}
		write := func(v any) { _ = json.NewEncoder(w).Encode(v) }
		switch r.Method + " " + r.URL.Path {
		case "GET /api/cluster":
			write(map[string]any{"allowDeploy": true})
		case "GET " + releases + "/status":
			action, phase, note := "apply", "applied", "original-shutdown"
			if restoreNote != "" {
				action, phase, note = restoreAction, "applying", restoreNote
				if restoreNote == legacyNote {
					phase = "applied"
				}
			}
			write(map[string]any{
				"exists": true, "release": "qwen", "namespace": "models", "revision": revision, "backend": "helm",
				"helmStatus": "deployed", "model": "qwen3-8b", "planStatus": map[string]any{"phase": phase, "action": action, "note": note},
			})
		case "GET " + releases + "/plan":
			switch restoreAction {
			case "rollback":
				write(archive())
			case "apply":
				write(corrected())
			default:
				write(shutdownWorkerTestPlan(true))
			}
		case "GET " + releases + "/objects":
			_, _ = fmt.Fprint(w, `{"objects":[{"ref":{"apiVersion":"routing.modelsphere.dev/v1alpha1","kind":"ModelRoute","namespace":"models","name":"qwen"},"live":{"spec":{"nginx":{}}}}]}`)
		case "GET " + releases + "/revisions/3/plan":
			write(archive())
		case "GET " + releases + "/revisions/3/values":
			write(map[string]any{"namespace": "models", "release": "qwen", "revision": 3, "all": "replicaCount: 1\n"})
		case "POST " + releases + "/revisions/3/diff":
			write(map[string]any{"toRevision": 3, "planHash": "start", "exists": true, "changed": true, "revision": diffRevision})
		case "POST " + releases + "/rollback":
			if repairLegacy {
				t.Error("a legacy startup must not submit another rollback")
			}
			var body struct {
				ToRevision     int    `json:"toRevision"`
				ExpectRevision int    `json:"expectRevision"`
				Note           string `json:"note"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.ToRevision != 3 || body.ExpectRevision != 4 || !strings.HasPrefix(body.Note, "inference-fleets:startup:") {
				t.Errorf("unexpected rollback request %+v: %v", body, err)
				http.Error(w, "invalid request", http.StatusBadRequest)
				return
			}
			checkpoint, err := store.get(ctx, "default", op.FleetUID)
			if err != nil || checkpoint.Operation.Startup.MemberStates[0].Attempt.Note != body.Note {
				t.Errorf("rollback attempt was not persisted: %v", err)
			}
			before, err := kube.GetModelFleet(ctx, fleetTestNamespace, fleet.GetName())
			if err != nil || !confirmShutdownGateway(&fleetShutdownOperation{}, before) {
				t.Errorf("rollback was submitted without a withdrawn gateway: %v", err)
			}
			rollbacks++
			revision, restoreNote, restoreAction = 5, body.Note, "rollback"
			panic(http.ErrAbortHandler)
		case "POST /api/plans":
			if !repairLegacy {
				t.Error("a consistent archived Plan must not be recomposed")
			}
			var body struct {
				Overrides map[string]any
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Overrides["replicaCount"] != float64(1) {
				t.Errorf("corrected Plan request %+v: %v", body, err)
			}
			write(corrected())
		case "POST /api/diff":
			write(map[string]any{"planHash": "corrected", "exists": true, "changed": true, "revision": revision})
		case "POST /api/apply":
			var body struct {
				PlanHash       string
				ExpectRevision int
				Note           string
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.PlanHash != "corrected" || body.ExpectRevision != 5 ||
				!strings.HasPrefix(body.Note, "inference-fleets:startup:legacy-startup:") {
				t.Errorf("unexpected correction request %+v: %v", body, err)
			}
			checkpoint, err := store.get(ctx, "default", op.FleetUID)
			if err != nil {
				t.Errorf("read persisted correction attempt: %v", err)
			} else {
				saved := checkpoint.Operation.Startup.MemberStates[0]
				if saved.Restore.PlanHash != "corrected" || saved.BeforeHash != "start" || saved.Attempt.Note != body.Note || saved.RepairApproved {
					t.Errorf("incorrect persisted correction attempt: %+v", saved)
				}
			}
			corrections++
			revision, restoreNote, restoreAction = 6, body.Note, "apply"
			write(map[string]any{"planHash": "corrected", "status": "applied"})
		case "GET /api/runs":
			if r.URL.Query().Get("action") != restoreAction {
				t.Errorf("unexpected audit query: %s", r.URL.RawQuery)
			}
			planHash := "start"
			if restoreAction == "apply" {
				planHash = "corrected"
			}
			write(map[string]any{"runs": []map[string]any{{"action": restoreAction, "planHash": planHash, "revision": revision, "note": restoreNote}}})
		default:
			t.Errorf("unexpected Swiss request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()
	server := newTestServer(&config.Config{
		InferenceFleets: &config.InferenceFleets{Namespace: fleetTestNamespace, SwissBackend: "swiss"},
		Backends:        []config.Backend{{Name: "swiss", Prefix: "/api/deploy", URL: upstream.URL + "/api", APIKeyEnv: "FLEET_TEST_STARTUP_KEY"}},
	})
	server.kube, server.fleetShutdown = kube, store
	handler := server.Handler()
	admin := "admin"
	const fleetPath = fleetOAPIPrefix + "/namespaces/llm-route/model-fleets/qwen-dual"
	const path = fleetPath + "/startup"
	detail := do(handler, "GET", fleetPath, admin, "")
	if detail.Code != http.StatusOK || !strings.Contains(detail.Body.String(), `"startupAvailable": true`) {
		t.Fatalf("legacy completed shutdown offers no startup: %s", detail.Body.String())
	}
	request := func(method, body string, status int) fleetStartupView {
		t.Helper()
		response := do(handler, method, path, admin, body)
		if response.Code != status {
			t.Fatalf("%s %s: %d %s, want %d", method, path, response.Code, response.Body.String(), status)
		}
		var view fleetStartupView
		if err := json.Unmarshal(response.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		return view
	}
	workers := make(chan struct{}, 1)
	var active sync.Map
	var done sync.WaitGroup
	step := func(want string) fleetStartupView {
		t.Helper()
		server.scanFleetShutdowns(ctx, workers, &active, &done, 0, false)
		done.Wait()
		view := request("GET", "", http.StatusOK)
		if view.Phase != want {
			t.Fatalf("startup phase %q, want %q: %+v", view.Phase, want, view)
		}
		return view
	}
	readFleet := func() *unstructured.Unstructured {
		t.Helper()
		obj, err := kube.GetModelFleet(ctx, fleetTestNamespace, fleet.GetName())
		if err != nil {
			t.Fatal(err)
		}
		return obj
	}
	assertWithdrawn := func() {
		t.Helper()
		if !fleetMembersDisabled(readFleet()) {
			t.Fatal("gateway was enabled before workloads were ready")
		}
	}
	const startRequest = `{"uid":"uid-qwen-dual","generation":2}`
	var startupID string
	if repairLegacy {
		startupID = op.Startup.ID
		blocked := step(startupBlocked)
		assertWithdrawn()
		lock.Lock()
		beforeConfirmation := writes
		lock.Unlock()
		if beforeConfirmation != 0 || !strings.Contains(blocked.Message, "继续开机") {
			t.Fatalf("startup did not wait for a confirmed correction: %+v, write requests %d", blocked, beforeConfirmation)
		}
		if request("PATCH", startRequest, http.StatusAccepted).ID != startupID {
			t.Fatal("startup did not preserve the operation when resuming")
		}
		checkpoint, err := store.get(ctx, "default", op.FleetUID)
		if err != nil {
			t.Fatal(err)
		}
		state := checkpoint.Operation.Startup.MemberStates[0]
		if !state.RepairApproved || state.Attempt.Note != legacyNote {
			t.Fatalf("confirmation did not preserve the previous attempt: %+v", state)
		}
	} else {
		queued := request("PATCH", startRequest, http.StatusAccepted)
		startupID = queued.ID
		if queued.Phase != startupPending || startupID == "" || request("PATCH", startRequest, http.StatusAccepted).ID != startupID {
			t.Fatalf("startup did not queue idempotently: %+v", queued)
		}
		step(startupRestoring)
		blocked := step(startupBlocked)
		if !strings.Contains(blocked.Message, "verified member revision") {
			t.Fatalf("startup did not block a stale revision: %+v", blocked)
		}
		assertWithdrawn()
		lock.Lock()
		beforeRetry := rollbacks
		diffRevision = revision
		lock.Unlock()
		if beforeRetry != 0 || request("PATCH", startRequest, http.StatusAccepted).ID != startupID {
			t.Fatalf("startup did not preserve the operation after rejecting a stale revision, rollbacks = %d", beforeRetry)
		}
	}
	step(startupRestoring)
	assertWithdrawn()

	setWorkload := func(name string, labels map[string]any, replicas, available int64) {
		t.Helper()
		deployment := shutdownSwissTestDeployment(name, labels, replicas)
		deployment.SetGeneration(2)
		if err := unstructured.SetNestedMap(deployment.Object, map[string]any{"observedGeneration": int64(2), "availableReplicas": available}, "status"); err != nil {
			t.Fatal(err)
		}
		if _, err := dyn.Resource(shutdownDeploymentsGVR).Namespace("models").Update(ctx, deployment, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	setWorkload("qwen", engineLabels, 1, 0)
	step(startupRestoring)
	assertWithdrawn()
	for _, item := range []struct {
		name     string
		labels   map[string]any
		replicas int64
	}{{"qwen", engineLabels, 1}, {"qwen-cart", cartLabels, 2}} {
		for i := range item.replicas {
			pod := &unstructured.Unstructured{Object: map[string]any{
				"apiVersion": "v1", "kind": "Pod",
				"metadata": map[string]any{"name": fmt.Sprintf("%s-pod-%d", item.name, i), "namespace": "models", "labels": item.labels},
			}}
			if _, err := dyn.Resource(shutdownPodsGVR).Namespace("models").Create(ctx, pod, metav1.CreateOptions{}); err != nil {
				t.Fatal(err)
			}
		}
	}
	setWorkload("qwen", engineLabels, 1, 1)
	setWorkload("qwen-cart", cartLabels, 2, 1)
	step(startupRestoring)
	assertWithdrawn()
	setWorkload("qwen-cart", cartLabels, 2, 2)
	step(startupPublishing)
	assertWithdrawn()
	step(startupPublishing)
	live := readFleet()
	if fleetMembersDisabled(live) || live.GetAnnotations()[fleetStartupGatewayAnnotation] != startupID {
		t.Fatalf("gateway patch did not enable the original member: %+v", live.Object)
	}
	for _, action := range dyn.Actions() {
		if patch, ok := action.(k8stesting.PatchAction); ok && patch.GetResource() == cluster.ModelFleetsGVR {
			request := string(patch.GetPatch())
			if patch.GetPatchType() != types.JSONPatchType || !strings.Contains(request, `"op":"test","path":"/metadata/resourceVersion","value":"42"`) ||
				!strings.Contains(request, `"op":"test","path":"/metadata/uid","value":"uid-qwen-dual"`) {
				t.Fatalf("gateway patch lacks Fleet concurrency checks: %s", request)
			}
		}
	}
	updateFleet := func(obj *unstructured.Unstructured) {
		t.Helper()
		if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Update(ctx, obj, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	live.SetGeneration(3)
	updateFleet(live)
	step(startupPublishing)
	if err := unstructured.SetNestedMap(live.Object, map[string]any{
		"endpoint": "https://gateway.example/v1", "observedGeneration": int64(3),
		"conditions": []any{map[string]any{"type": "GatewaySynced", "status": "True"}, map[string]any{"type": "Ready", "status": "True"}},
	}, "status"); err != nil {
		t.Fatal(err)
	}
	updateFleet(live)
	complete := step(startupCompleted)
	lock.Lock()
	defer lock.Unlock()
	if complete.ID != startupID || complete.CompletedAt.IsZero() ||
		repairLegacy && (rollbacks != 0 || corrections != 1) || !repairLegacy && (rollbacks != 1 || corrections != 0) {
		t.Fatalf("startup did not reconcile its restore: rollback count = %d, correction count = %d, status = %+v", rollbacks, corrections, complete)
	}
}
