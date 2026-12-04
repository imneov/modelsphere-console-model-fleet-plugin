package server

import (
	"encoding/json"
	"net/http"
	"reflect"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	k8stesting "k8s.io/client-go/testing"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
)

const fleetWithdrawPath = "/api/inference-fleets/llm-route/qwen-dual/withdraw"
const fleetWithdrawBody = `{"uid":"uid-qwen-dual","generation":1}`

func fleetWithdrawalFixture(t *testing.T) *unstructured.Unstructured {
	t.Helper()
	obj := fleetTestObject("qwen-dual")
	obj.SetResourceVersion("41")
	obj.SetAnnotations(map[string]string{
		fleetCreationAnnotation: `{"operationId":"operation-1","request":{"name":"qwen-dual","modelName":"qwen3-8b","members":[{"name":"h800","namespace":"models","release":"qwen-h800"},{"name":"h100","namespace":"models","release":"qwen-h100"}]}}`,
	})
	members, _, err := unstructured.NestedSlice(obj.Object, "spec", "members")
	if err != nil {
		t.Fatal(err)
	}
	members = append(members, map[string]any{
		"name": "h100", "disabled": true,
		"backend": map[string]any{"modelRouteRef": "models/qwen-h100"},
	})
	if err := unstructured.SetNestedSlice(obj.Object, members, "spec", "members"); err != nil {
		t.Fatal(err)
	}
	if err := unstructured.SetNestedField(obj.Object, int64(49), "spec", "trafficPolicy", "revision"); err != nil {
		t.Fatal(err)
	}
	return obj
}

func TestInferenceFleetWithdrawUpdatesOnlyEnabledMembers(t *testing.T) {
	obj := fleetWithdrawalFixture(t)
	srv, dyn := fleetTestServer(t, nil, obj)
	h := testHandler(srv)
	token := "admin"
	response := do(h, "PATCH", fleetWithdrawPath, token, fleetWithdrawBody)
	if response.Code != http.StatusOK || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("withdraw: %d %s", response.Code, response.Body.String())
	}
	var view map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	members, _, _ := unstructured.NestedSlice(view, "spec", "members")
	want, _, _ := unstructured.NestedSlice(obj.Object, "spec", "members")
	want[0].(map[string]any)["disabled"] = true
	// JSON decoding the projected view uses floats for numbers.
	want[0].(map[string]any)["hardware"].(map[string]any)["replicas"] = float64(1)
	if !reflect.DeepEqual(members, want) {
		t.Fatalf("members = %+v, want %+v", members, want)
	}
	actions := dyn.Actions()
	if len(actions) != 2 {
		t.Fatalf("Kubernetes actions: %+v", actions)
	}
	patch, ok := actions[1].(k8stesting.PatchAction)
	if !ok || patch.GetPatchType() != types.JSONPatchType || patch.GetNamespace() != fleetTestNamespace {
		t.Fatalf("unexpected Fleet patch: %+v", actions[1])
	}
	const wantPatch = `[{"op":"test","path":"/metadata/uid","value":"uid-qwen-dual"},{"op":"test","path":"/metadata/resourceVersion","value":"41"},{"op":"add","path":"/spec/members/0/disabled","value":true}]`
	if string(patch.GetPatch()) != wantPatch {
		t.Fatalf("patch = %s, want %s", patch.GetPatch(), wantPatch)
	}
	stored, err := srv.kube.GetModelFleet(t.Context(), fleetTestNamespace, "qwen-dual")
	if err != nil {
		t.Fatal(err)
	}
	if policyRevision, _, _ := unstructured.NestedInt64(stored.Object, "spec", "trafficPolicy", "revision"); policyRevision != 49 || !reflect.DeepEqual(stored.GetAnnotations(), obj.GetAnnotations()) {
		t.Fatalf("shutdown changed traffic policy or creation metadata: %+v", stored.Object)
	}
	dyn.ClearActions()
	if response := do(h, "PATCH", fleetWithdrawPath, token, fleetWithdrawBody); response.Code != http.StatusOK {
		t.Fatalf("repeat withdrawal: %d %s", response.Code, response.Body.String())
	}
	if actions := dyn.Actions(); len(actions) != 1 || actions[0].GetVerb() != "get" {
		t.Fatalf("repeat wrote disabled members again: %+v", actions)
	}
}

func TestInferenceFleetWithdrawRejectsUntrustedOrChangedFleet(t *testing.T) {
	for _, tc := range []struct {
		name, path, body string
		managed          bool
		status           int
		code             string
		wantClusterReads int
	}{
		{"invalid body", fleetWithdrawPath, `{"uid":"uid-qwen-dual","generation":0}`, true, http.StatusBadRequest, "InvalidRequest", 0},
		{"wrong namespace", "/api/inference-fleets/elsewhere/qwen-dual/withdraw", fleetWithdrawBody, true, http.StatusNotFound, "FleetNotFound", 0},
		{"different UID", fleetWithdrawPath, `{"uid":"replacement","generation":1}`, true, http.StatusConflict, "FleetStateConflict", 1},
		{"different generation", fleetWithdrawPath, `{"uid":"uid-qwen-dual","generation":2}`, true, http.StatusConflict, "FleetStateConflict", 1},
		{"manual Fleet", fleetWithdrawPath, fleetWithdrawBody, false, http.StatusConflict, "FleetNotManaged", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			obj := fleetWithdrawalFixture(t)
			if !tc.managed {
				obj.SetAnnotations(nil)
			}
			srv, dyn := fleetTestServer(t, nil, obj)
			h := testHandler(srv)
			token := "admin"
			fleetTestError(t, do(h, "PATCH", tc.path, token, tc.body), tc.status, tc.code)
			if actions := dyn.Actions(); len(actions) != tc.wantClusterReads || (len(actions) > 0 && actions[0].GetVerb() != "get") {
				t.Fatalf("unexpected Kubernetes actions: %+v", actions)
			}
		})
	}
}

func TestInferenceFleetWithdrawNeedsFleetUpdateAndSwissWrite(t *testing.T) {
	srv, dyn := fleetTestServer(t, nil, fleetWithdrawalFixture(t))
	h := testHandler(srv)
	grantFleetVerbs(t, h, "get")
	grantBackend(t, h, "bob", "get")
	token := "bob"
	fleetTestError(t, do(h, "PATCH", fleetWithdrawPath, token, fleetWithdrawBody), http.StatusForbidden, "")
	grantFleetVerbs(t, h, "update")
	fleetTestError(t, do(h, "PATCH", fleetWithdrawPath, token, fleetWithdrawBody), http.StatusForbidden, "")
	if len(dyn.Actions()) != 0 {
		t.Fatalf("permission denial reached Kubernetes: %+v", dyn.Actions())
	}
	grantBackend(t, h, "bob", "create")
	dyn.PrependReactor("patch", "modelfleets", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewConflict(cluster.ModelFleetsGVR.GroupResource(), "qwen-dual", nil)
	})
	fleetTestError(t, do(h, "PATCH", fleetWithdrawPath, token, fleetWithdrawBody), http.StatusConflict, "FleetStateConflict")
}
