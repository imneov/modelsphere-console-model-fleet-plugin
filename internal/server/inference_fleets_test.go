package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
)

const fleetTestNamespace = "llm-route"

func fleetTestServer(t *testing.T, cfg *config.Config, objects ...runtime.Object) (*Server, *dynamicfake.FakeDynamicClient) {
	t.Helper()
	if cfg == nil {
		cfg = &config.Config{InferenceFleets: &config.InferenceFleets{Namespace: fleetTestNamespace, SwissBackend: "swiss"}}
	}
	srv := newTestServer(cfg)
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		cluster.ModelFleetsGVR: "ModelFleetList",
	}, objects...)
	srv.kube = cluster.NewKubeFrom(dyn)
	return srv, dyn
}

func fleetTestObject(name string) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "routing.modelsphere.dev/v1alpha1", "kind": "ModelFleet",
		"metadata": map[string]any{
			"name": name, "namespace": fleetTestNamespace, "uid": "uid-" + name,
			"generation": int64(1), "creationTimestamp": "2026-11-26T00:00:00Z",
		},
		"spec": map[string]any{
			"modelName": "qwen3-8b",
			"members": []any{map[string]any{
				"name": "h800", "hardware": map[string]any{"vendor": "nvidia", "model": "H800", "replicas": int64(1)},
				"backend": map[string]any{"modelRouteRef": "models/qwen-h800"},
			}},
		},
	}}
}

func fleetTestRequest() string {
	return `{"name":"qwen-dual","modelName":"qwen3-8b","operationId":"operation-1","members":[{"name":"h800","namespace":"models","release":"qwen-h800"}]}`
}

func fleetTestError(t *testing.T, response *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if response.Code != status {
		t.Fatalf("status %d, want %d: %s", response.Code, status, response.Body.String())
	}
	var body struct {
		Error string `json:"error"`
		Code  string `json:"code"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Error == "" || (code != "" && body.Code != code) {
		t.Fatalf("error response %+v, want nonempty error and code %q", body, code)
	}
}

func TestInferenceFleetListEmptyAndSlashAlias(t *testing.T) {
	srv, dyn := fleetTestServer(t, nil)
	h := srv.Handler()
	token := "admin"
	for _, path := range []string{fleetOAPICollection, legacyFleetOAPICollection, "/api/inference-fleets", "/api/inference-fleets/"} {
		response := do(h, "GET", path, token, "")
		if response.Code != http.StatusOK || response.Header().Get("Location") != "" {
			t.Fatalf("%s: %d %s", path, response.Code, response.Body.String())
		}
		var body struct {
			Namespace string            `json:"namespace"`
			Items     []json.RawMessage `json:"items"`
		}
		if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if body.Namespace != fleetTestNamespace || body.Items == nil || len(body.Items) != 0 {
			t.Fatalf("unexpected empty list: %s", response.Body.String())
		}
		if response.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("live status response must not be cached")
		}
	}
	for _, action := range dyn.Actions() {
		if action.GetNamespace() != fleetTestNamespace {
			t.Fatalf("cluster access escaped configured namespace: %+v", action)
		}
	}
}

func TestInferenceFleetManualObjectsAndZeroStatus(t *testing.T) {
	manual := fleetTestObject("manual")
	zero := fleetTestObject("zero")
	zero.Object["status"] = map[string]any{
		"totalCapacity": map[string]any{"readyReplicas": int64(0), "maxConcurrency": int64(0)},
		"members":       []any{map[string]any{"name": "h800", "readyReplicas": int64(0), "effectiveWeight": int64(0)}},
	}
	srv, _ := fleetTestServer(t, nil, manual, zero)
	h := srv.Handler()
	token := "admin"
	response := do(h, "GET", "/api/inference-fleets", token, "")
	if response.Code != http.StatusOK {
		t.Fatalf("list: %d %s", response.Code, response.Body.String())
	}
	var body struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Items) != 2 {
		t.Fatalf("manual objects omitted: %s", response.Body.String())
	}
	for _, item := range body.Items {
		metadata := item["metadata"].(map[string]any)
		if _, found := item["creation"]; found {
			t.Fatal("manual object acquired a synthetic creation record")
		}
		if metadata["name"] == "manual" {
			if _, found := item["status"]; found {
				t.Fatalf("missing status became a value: %+v", item)
			}
		} else {
			status := item["status"].(map[string]any)
			capacity := status["totalCapacity"].(map[string]any)
			if capacity["readyReplicas"] != float64(0) || capacity["maxConcurrency"] != float64(0) {
				t.Fatalf("zero status lost: %+v", status)
			}
		}
	}
	response = do(h, "GET", "/api/inference-fleets/llm-route/manual", token, "")
	var detail map[string]any
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &detail) != nil || detail["metadata"] == nil {
		t.Fatalf("detail is not a bare Fleet: %d %s", response.Code, response.Body.String())
	}
}

func TestInferenceFleetOAPIOperations(t *testing.T) {
	srv, dyn := fleetTestServer(t, nil, fleetTestObject("manual"))
	h := srv.Handler()
	const object = fleetOAPIPrefix + "/namespaces/llm-route/model-fleets/manual"
	for _, test := range []struct {
		path string
		code string
	}{
		{object + "/shutdown", "FleetShutdownNotFound"},
		{object + "/startup", "FleetStartupNotFound"},
		{object + "/deletion?uid=uid-manual", "FleetDeletionNotFound"},
		{fleetOAPIPrefix + "/namespaces/other/model-fleets/manual", "FleetNotFound"},
	} {
		fleetTestError(t, do(h, "GET", test.path, "admin", ""), http.StatusNotFound, test.code)
	}
	for _, path := range []string{fleetOAPIPrefix + "/fleet-targets", fleetOAPIPrefix + "/fleettargets"} {
		targets := do(h, "GET", path, "admin", "")
		if targets.Code != http.StatusOK {
			t.Fatalf("target discovery on %s: %d %s", path, targets.Code, targets.Body.String())
		}
	}
	for _, path := range []string{fleetOAPIPrefix + "/model-fleet-name-checks", fleetOAPIPrefix + "/modelfleetnamechecks"} {
		fleetTestError(t, do(h, "POST", path, "admin", `{"name":"INVALID"}`), http.StatusBadRequest, "InvalidRequest")
	}

	dyn.ClearActions()
	for _, test := range []struct{ method, path string }{
		{"POST", fleetOAPICollection},
		{"POST", fleetOAPIPrefix + "/model-fleet-name-checks"},
		{"POST", fleetOAPIPrefix + "/model-fleet-namespace-preparations"},
		{"PATCH", object + "/withdraw"},
		{"PATCH", object + "/shutdown"},
		{"PATCH", object + "/startup"},
		{"DELETE", object + "/deletion"},
	} {
		t.Run(test.method+" "+test.path, func(t *testing.T) {
			fleetTestError(t, do(h, test.method, test.path, "", "{}"), http.StatusUnauthorized, "Unauthenticated")
		})
	}
	if len(dyn.Actions()) != 0 {
		t.Fatal("unauthenticated requests reached Kubernetes through Fleet write endpoints")
	}
}

func TestInferenceFleetNamespaceBoundaryAndMissingObject(t *testing.T) {
	srv, dyn := fleetTestServer(t, nil)
	h := srv.Handler()
	token := "admin"
	fleetTestError(t, do(h, "GET", "/api/inference-fleets/other/missing", token, ""), http.StatusNotFound, "FleetNotFound")
	if len(dyn.Actions()) != 0 {
		t.Fatal("out-of-scope namespace reached Kubernetes")
	}
	fleetTestError(t, do(h, "GET", "/api/inference-fleets/llm-route/missing", token, ""), http.StatusNotFound, "FleetNotFound")
}

func TestInferenceFleetClusterErrors(t *testing.T) {
	for _, tc := range []struct {
		name   string
		err    error
		status int
		code   string
	}{
		{"missing CRD", apierrors.NewNotFound(cluster.ModelFleetsGVR.GroupResource(), ""), http.StatusServiceUnavailable, "FleetUnavailable"},
		{"service account denied", apierrors.NewForbidden(cluster.ModelFleetsGVR.GroupResource(), "", fmt.Errorf("denied")), http.StatusBadGateway, "ClusterAccessDenied"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, dyn := fleetTestServer(t, nil)
			dyn.PrependReactor("*", "modelfleets", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, tc.err })
			h := srv.Handler()
			token := "admin"
			for _, path := range []string{"/api/inference-fleets", "/api/inference-fleets/llm-route/anything"} {
				fleetTestError(t, do(h, "GET", path, token, ""), tc.status, tc.code)
			}
		})
	}
}

func TestInferenceFleetAbsentConfiguration(t *testing.T) {
	srv, dyn := fleetTestServer(t, &config.Config{})
	h := srv.Handler()
	token := "admin"
	fleetTestError(t, do(h, "GET", "/api/inference-fleets", token, ""), http.StatusServiceUnavailable, "FleetUnavailable")
	if len(dyn.Actions()) != 0 {
		t.Fatal("unconfigured API accessed Kubernetes")
	}
}

func TestInferenceFleetExistingNameConflictsBeforeSwiss(t *testing.T) {
	srv, dyn := fleetTestServer(t, nil, fleetTestObject("qwen-dual"))
	h := srv.Handler()
	token := "admin"
	fleetTestError(t, do(h, "POST", "/api/inference-fleets/", token, fleetTestRequest()), http.StatusConflict, "FleetAlreadyExists")
	for _, action := range dyn.Actions() {
		if action.GetVerb() == "create" {
			t.Fatal("name conflict attempted creation")
		}
	}
	stored, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), "qwen-dual", metav1.GetOptions{})
	if err != nil || stored.GetUID() != "uid-qwen-dual" {
		t.Fatalf("existing Fleet changed: %v %v", stored, err)
	}
}

func fleetSwissFixture(t *testing.T, edit func(string, map[string]any)) *httptest.Server {
	t.Helper()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Errorf("Fleet validation wrote to Swiss: %s %s", r.Method, r.URL.Path)
			http.Error(w, "GET required", http.StatusMethodNotAllowed)
			return
		}
		body := map[string]any{}
		switch r.URL.Path {
		case "/api/cluster":
			body["allowDeploy"] = true
		case "/api/profile":
			body["profile"] = map[string]any{
				"namespace": "models",
				"route":     map[string]any{"gateway": "https://gateway.example/", "nginxService": "llm-route/openresty", "nginxConfigMap": "llm-route/shared"},
				"nodes":     map[string]any{"gpus": []any{map[string]any{"vendor": "nvidia", "resource": "nvidia.com/gpu", "labelKey": "nvidia.com/gpu.product"}}},
			}
		default:
			parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
			if len(parts) != 5 || parts[0] != "api" || parts[1] != "releases" {
				http.NotFound(w, r)
				return
			}
			namespace, release, endpoint := parts[2], parts[3], parts[4]
			switch endpoint {
			case "status":
				body = map[string]any{
					"release": release, "namespace": namespace, "exists": true, "backend": "helm",
					"revision": 1, "helmStatus": "deployed", "model": "qwen3-8b", "route": release,
					"planStatus": map[string]any{"phase": "applied"},
				}
			case "plan":
				body = map[string]any{
					"hash": "plan-" + release, "release": map[string]any{"name": release, "namespace": namespace},
					"source": map[string]any{"model": "catalog-qwen"},
					"layers": map[string]any{"form": map[string]any{
						"model":        map[string]any{"name": "qwen3-8b"},
						"nodeSelector": map[string]any{"nvidia.com/gpu.product": "H800"}, "replicaCount": 1,
					}},
				}
			case "objects":
				body["objects"] = []any{map[string]any{
					"ref": map[string]any{"apiVersion": "routing.modelsphere.dev/v1alpha1", "kind": "ModelRoute", "namespace": namespace, "name": release + "-route"},
					"live": map[string]any{"spec": map[string]any{"nginx": map[string]any{
						"route": release, "outputConfigMap": "llm-route/shared", "service": "llm-route/openresty",
					}}},
				}}
			default:
				http.NotFound(w, r)
				return
			}
		}
		if edit != nil {
			edit(r.URL.Path, body)
		}
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(body); err != nil {
			t.Errorf("encode Swiss fixture: %v", err)
		}
	}))
	t.Cleanup(upstream.Close)
	return upstream
}

func fleetCreateTestServer(t *testing.T, edit func(string, map[string]any)) (*Server, *dynamicfake.FakeDynamicClient) {
	t.Helper()
	upstream := fleetSwissFixture(t, edit)
	return fleetTestServer(t, &config.Config{
		InferenceFleets: &config.InferenceFleets{
			Namespace: fleetTestNamespace, SwissBackend: "swiss",
			Gateway: config.FleetGateway{Namespace: "higress-system", AuthConsumers: []string{"ops"}, UpstreamAuthSecretRef: "llm-route/keys:keys"},
		},
		Backends: []config.Backend{{Name: "swiss", Prefix: "/api/deploy", URL: upstream.URL + "/api"}},
	})
}

func TestInferenceFleetCreatePublishesAndPersistsRecovery(t *testing.T) {
	for _, test := range []struct{ path, location string }{
		{"/api/inference-fleets", "/api/inference-fleets/llm-route/qwen-dual"},
		{"/api/inference-fleets/", "/api/inference-fleets/llm-route/qwen-dual"},
		{fleetOAPICollection, fleetOAPIPrefix + "/namespaces/llm-route/model-fleets/qwen-dual"},
		{legacyFleetOAPICollection, fleetOAPIPrefix + "/namespaces/llm-route/modelfleets/qwen-dual"},
	} {
		t.Run(test.path, func(t *testing.T) {
			srv, dyn := fleetCreateTestServer(t, nil)
			h := srv.Handler()
			token := "admin"
			response := do(h, "POST", test.path, token, fleetTestRequest())
			if response.Code != http.StatusCreated {
				t.Fatalf("create: %d %s", response.Code, response.Body.String())
			}
			if location := response.Header().Get("Location"); location != test.location {
				t.Fatalf("Location %q", location)
			}
			var body struct {
				Creation fleetCreation `json:"creation"`
				Status   *struct{}     `json:"status"`
			}
			if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if body.Status != nil || body.Creation.OperationID != "operation-1" || body.Creation.Request.Name != "qwen-dual" || len(body.Creation.Request.Members) != 1 || body.Creation.Request.Members[0].Release != "qwen-h800" {
				t.Fatalf("creation response: %s", response.Body.String())
			}
			stored, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), "qwen-dual", metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			if got := stored.GetAnnotations()[fleetCreatorAnnotation]; got != "admin" {
				t.Fatalf("creator = %q, want authenticated user admin", got)
			}
			if stored.GetAnnotations()[fleetCreationAnnotation] == "" {
				t.Fatal("recovery record was not persisted with the Fleet")
			}
			members, _, _ := unstructured.NestedSlice(stored.Object, "spec", "members")
			member := members[0].(map[string]any)
			if member["backend"].(map[string]any)["modelRouteRef"] != "models/qwen-h800-route" {
				t.Fatalf("cross-namespace Route was lost: %+v", member)
			}
			if member["backend"].(map[string]any)["serviceRef"] != "models/qwen-h800" {
				t.Fatalf("wrong service reference: %+v", member)
			}
			if member["hardware"].(map[string]any)["model"] != "H800" {
				t.Fatalf("wrong hardware: %+v", member)
			}
			gateway, _, _ := unstructured.NestedMap(stored.Object, "spec", "gateway")
			if gateway["externalURL"] != "https://gateway.example" || gateway["service"] != "llm-route/openresty:8080" || gateway["upstreamAuthSecretRef"] != "llm-route/keys:keys" {
				t.Fatalf("wrong site gateway: %+v", gateway)
			}
			if _, found, _ := unstructured.NestedFieldNoCopy(stored.Object, "spec", "trafficPolicy"); found {
				t.Fatal("creation took ownership of trafficPolicy")
			}
			response = do(h, "GET", response.Header().Get("Location"), token, "")
			if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &body) != nil || body.Creation.OperationID != "operation-1" {
				t.Fatalf("GET lost recovery record: %d %s", response.Code, response.Body.String())
			}
			fleetTestError(t, do(h, "POST", test.path, token, fleetTestRequest()), http.StatusConflict, "FleetAlreadyExists")
		})
	}
}

func TestInferenceFleetInvalidRequestsStopBeforeClusterAccess(t *testing.T) {
	for _, body := range []string{
		strings.Replace(fleetTestRequest(), `"operationId":`, `"createdBy":"admin","operationId":`, 1),
		strings.Replace(fleetTestRequest(), `"operationId":`, `"gateway":{"externalURL":"https://untrusted.example"},"operationId":`, 1),
		strings.Replace(fleetTestRequest(), `"modelName":"qwen3-8b"`, `"modelName":" "`, 1),
		strings.Replace(fleetTestRequest(), `"members":[{`, `"members":[{"modelRouteRef":"other/route",`, 1),
		strings.Replace(fleetTestRequest(), `"namespace":"models"`, `"namespace":"models.prod"`, 1),
		fleetTestRequest() + `{}`,
	} {
		srv, dyn := fleetTestServer(t, nil)
		h := srv.Handler()
		token := "admin"
		fleetTestError(t, do(h, "POST", "/api/inference-fleets", token, body), http.StatusBadRequest, "InvalidRequest")
		if len(dyn.Actions()) != 0 {
			t.Fatal("invalid request accessed Kubernetes")
		}
	}
}

func TestInferenceFleetCreateServiceRef(t *testing.T) {
	for _, tc := range []struct {
		name, namespace, backend, want string
		layers                         map[string]map[string]any
		invalid                        bool
	}{
		{name: "release fallback", namespace: "models", want: "models/qwen-h800"},
		{name: "empty serviceId fallback", namespace: "models", layers: map[string]map[string]any{"form": {"serviceId": ""}}, want: "models/qwen-h800"},
		{name: "catalog identity with dots", namespace: "models", layers: map[string]map[string]any{"catalog": {"serviceId": "qwen3.8b"}}, want: "models/qwen3.8b"},
		{name: "composed identity", namespace: "models", layers: map[string]map[string]any{"catalog": {"serviceId": "catalog-id"}, "form": {"serviceId": "deployed-id"}}, want: "models/deployed-id"},
		{name: "same namespace stays qualified", namespace: fleetTestNamespace, want: fleetTestNamespace + "/qwen-h800"},
		{name: "operator identity", namespace: "models", backend: "llmsvc", layers: map[string]map[string]any{"form": {"serviceId": "qwen3.8b"}}, want: "models/qwen3.8b"},
		{name: "non-string identity", namespace: "models", layers: map[string]map[string]any{"form": {"serviceId": 42}}, invalid: true},
		{name: "identity cannot contain slash", namespace: "models", layers: map[string]map[string]any{"form": {"serviceId": "other/service"}}, invalid: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, dyn := fleetCreateTestServer(t, func(path string, body map[string]any) {
				if strings.HasSuffix(path, "/plan") {
					layers := body["layers"].(map[string]any)
					for name, values := range tc.layers {
						layer, _ := layers[name].(map[string]any)
						if layer == nil {
							layer = map[string]any{}
							layers[name] = layer
						}
						for key, value := range values {
							layer[key] = value
						}
					}
				}
				if strings.HasSuffix(path, "/status") && tc.backend != "" {
					body["backend"] = tc.backend
				}
			})
			h := srv.Handler()
			token := "admin"
			request := strings.Replace(fleetTestRequest(), `"namespace":"models"`, `"namespace":"`+tc.namespace+`"`, 1)
			response := do(h, "POST", "/api/inference-fleets", token, request)
			if tc.invalid {
				fleetTestError(t, response, http.StatusConflict, "MemberStateConflict")
				for _, action := range dyn.Actions() {
					if action.GetVerb() == "create" {
						t.Fatal("invalid service identity created a Fleet")
					}
				}
				return
			}
			if response.Code != http.StatusCreated {
				t.Fatalf("create: %d %s", response.Code, response.Body.String())
			}
			stored, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), "qwen-dual", metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			members, _, _ := unstructured.NestedSlice(stored.Object, "spec", "members")
			backend := members[0].(map[string]any)["backend"].(map[string]any)
			if backend["serviceRef"] != tc.want {
				t.Fatalf("serviceRef = %v, want %s", backend["serviceRef"], tc.want)
			}
			wantRoute := "models/qwen-h800-route"
			if tc.namespace == fleetTestNamespace {
				wantRoute = "qwen-h800-route"
			}
			if backend["modelRouteRef"] != wantRoute {
				t.Fatalf("modelRouteRef = %v, want %s", backend["modelRouteRef"], wantRoute)
			}
		})
	}
}

func TestInferenceFleetInvalidSecondMemberDoesNotPublishPartialFleet(t *testing.T) {
	srv, dyn := fleetCreateTestServer(t, func(path string, body map[string]any) {
		if path == "/api/releases/models/qwen-a100/status" {
			body["helmStatus"] = "failed"
		}
	})
	h := srv.Handler()
	token := "admin"
	body := strings.Replace(fleetTestRequest(), `}]}`, `},{"name":"a100","namespace":"models","release":"qwen-a100"}]}`, 1)
	response := do(h, "POST", "/api/inference-fleets", token, body)
	fleetTestError(t, response, http.StatusConflict, "MemberNotReady")
	var failure struct {
		Member string `json:"member"`
	}
	if json.Unmarshal(response.Body.Bytes(), &failure) != nil || failure.Member != "a100" {
		t.Fatalf("second member failure lost attribution: %s", response.Body.String())
	}
	for _, action := range dyn.Actions() {
		if action.GetVerb() == "create" {
			t.Fatal("partial Fleet was submitted before all members validated")
		}
	}
}

func TestInferenceFleetMemberValidationDoesNotCreate(t *testing.T) {
	for _, tc := range []struct {
		name   string
		edit   func(string, map[string]any)
		status int
		code   string
	}{
		{"model mismatch", func(path string, body map[string]any) {
			if strings.HasSuffix(path, "/status") {
				body["model"] = "different-model"
			}
		}, http.StatusUnprocessableEntity, "ModelNameMismatch"},
		{"gateway mismatch", func(path string, body map[string]any) {
			if strings.HasSuffix(path, "/objects") {
				obj := body["objects"].([]any)[0].(map[string]any)
				obj["live"].(map[string]any)["spec"].(map[string]any)["nginx"].(map[string]any)["outputConfigMap"] = "llm-route/another-openresty"
			}
		}, http.StatusUnprocessableEntity, "GatewayMismatch"},
		{"Route pending", func(path string, body map[string]any) {
			if strings.HasSuffix(path, "/objects") {
				body["objects"] = []any{}
			}
		}, http.StatusConflict, "MemberRoutePending"},
		{"ambiguous Route", func(path string, body map[string]any) {
			if strings.HasSuffix(path, "/objects") {
				objects := body["objects"].([]any)
				body["objects"] = append(objects, objects[0])
			}
		}, http.StatusUnprocessableEntity, "AmbiguousModelRoute"},
		{"failed release", func(path string, body map[string]any) {
			if strings.HasSuffix(path, "/status") {
				body["helmStatus"] = "failed"
			}
		}, http.StatusConflict, "MemberNotReady"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, dyn := fleetCreateTestServer(t, tc.edit)
			h := srv.Handler()
			token := "admin"
			response := do(h, "POST", "/api/inference-fleets", token, fleetTestRequest())
			fleetTestError(t, response, tc.status, tc.code)
			var body struct {
				Member string `json:"member"`
			}
			if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil || body.Member != "h800" {
				t.Fatalf("member error is not attributed: %s", response.Body.String())
			}
			for _, action := range dyn.Actions() {
				if action.GetVerb() == "create" {
					t.Fatal("invalid member reached Kubernetes Create")
				}
			}
		})
	}
}

func TestInferenceFleetCreateServiceAccountDenied(t *testing.T) {
	srv, dyn := fleetCreateTestServer(t, nil)
	dyn.PrependReactor("create", "modelfleets", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(cluster.ModelFleetsGVR.GroupResource(), "qwen-dual", fmt.Errorf("read-only Role"))
	})
	h := srv.Handler()
	token := "admin"
	fleetTestError(t, do(h, "POST", "/api/inference-fleets", token, fleetTestRequest()), http.StatusBadGateway, "ClusterAccessDenied")
}

func TestInferenceFleetConcurrentCreateConflictsAtomically(t *testing.T) {
	var arrivals atomic.Int32
	passedRead := make(chan struct{})
	srv, dyn := fleetCreateTestServer(t, func(path string, _ map[string]any) {
		if path != "/api/profile" {
			return
		}
		if arrivals.Add(1) == 2 {
			close(passedRead)
		}
		select {
		case <-passedRead:
		case <-time.After(5 * time.Second):
			t.Error("concurrent requests did not both reach member validation")
		}
	})
	h := srv.Handler()
	token := "admin"
	responses := make([]*httptest.ResponseRecorder, 2)
	var pending sync.WaitGroup
	for i := range responses {
		pending.Add(1)
		go func() {
			defer pending.Done()
			responses[i] = do(h, "POST", "/api/inference-fleets", token, fleetTestRequest())
		}()
	}
	pending.Wait()
	successes, conflicts := 0, 0
	for _, response := range responses {
		switch response.Code {
		case http.StatusCreated:
			successes++
		case http.StatusConflict:
			fleetTestError(t, response, http.StatusConflict, "FleetAlreadyExists")
			conflicts++
		default:
			t.Fatalf("unexpected concurrent create: %d %s", response.Code, response.Body.String())
		}
	}
	objects, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).List(t.Context(), metav1.ListOptions{})
	if successes != 1 || conflicts != 1 || err != nil || len(objects.Items) != 1 {
		t.Fatalf("create race: successes=%d conflicts=%d objects=%v error=%v", successes, conflicts, objects, err)
	}
}

func TestInferenceFleetCreateReusedNamespaceDoesNotCaptureOwnership(t *testing.T) {
	srv, dyn := fleetCreateTestServer(t, nil)
	ns := nsTestObject("Namespace", "qwen-dual")
	ns.SetUID("external")
	ns.SetAnnotations(map[string]string{"keep": "value"})
	if _, err := dyn.Resource(fleetNamespacesGVR).Create(t.Context(), ns, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	dyn.ClearActions()
	request := strings.Replace(fleetTestRequest(), `"modelName":`, `"managedNamespaceUID":"","modelName":`, 1)
	res := do(srv.Handler(), "POST", "/api/inference-fleets", "admin", request)
	if res.Code != http.StatusCreated {
		t.Fatalf("reused namespace create: %d %s", res.Code, res.Body)
	}
	var result struct {
		Creation fleetCreation `json:"creation"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Creation.ManagedNamespaceUID != "" || result.Creation.NamespaceClaim != "" {
		t.Fatalf("reused namespace claimed: %+v", result.Creation)
	}
	for _, action := range dyn.Actions() {
		if action.GetResource().Resource == "namespaces" {
			t.Fatal("reused namespace was read or claimed by creation")
		}
	}
}
