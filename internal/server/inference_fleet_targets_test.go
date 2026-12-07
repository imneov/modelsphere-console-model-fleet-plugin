package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
)

const testRemoteTarget = "west"

func testFleetClusterNamespace(uid string) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Namespace", "metadata": map[string]any{"name": "kube-system", "uid": uid},
	}}
}

func newMultiFleetTestServer(t *testing.T, localURL, remoteURL string, localObj, remoteObj *unstructured.Unstructured) (*Server, *dynamicfake.FakeDynamicClient, *dynamicfake.FakeDynamicClient) {
	t.Helper()
	gateway := config.FleetGateway{Namespace: "higress-system", AuthConsumers: []string{"ops"}, UpstreamAuthSecretRef: "llm-route/keys:keys"}
	cfg := &config.Config{
		InferenceFleets: &config.InferenceFleets{
			DefaultTarget: "east", Namespace: fleetTestNamespace, SwissBackend: "swiss", Gateway: gateway,
			Targets: []config.FleetTarget{{ID: testRemoteTarget, Label: "West", Kubeconfig: "/ignored/config", Namespace: fleetTestNamespace, SwissBackend: "swiss-west", Gateway: gateway}},
		},
		Backends: []config.Backend{
			{Name: "swiss", Prefix: "/api/deploy", URL: localURL + "/api"},
			{Name: "swiss-west", Prefix: "/api/deploy-west", URL: remoteURL + "/api"},
		},
	}
	localObjects, remoteObjects := []runtime.Object{testFleetClusterNamespace("east-uid")}, []runtime.Object{testFleetClusterNamespace("west-uid")}
	if localObj != nil {
		localObjects = append(localObjects, localObj)
	}
	if remoteObj != nil {
		remoteObjects = append(remoteObjects, remoteObj)
	}
	srv, local := fleetTestServer(t, cfg, localObjects...)
	remote := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		cluster.ModelFleetsGVR: "ModelFleetList",
	}, remoteObjects...)
	srv.fleetKubes[testRemoteTarget] = func() (*cluster.Kube, error) { return cluster.NewKubeFrom(remote), nil }
	return srv, local, remote
}

func TestInferenceFleetTargetPublicationWithdrawalAndDiscoveryStayScoped(t *testing.T) {
	localSwiss := fleetSwissFixture(t, func(path string, body map[string]any) {
		if path == "/api/cluster" {
			body["clusterUID"] = "east-uid"
		}
	})
	remoteSwiss := fleetSwissFixture(t, func(path string, body map[string]any) {
		switch path {
		case "/api/cluster":
			body["clusterUID"] = "west-uid"
		case "/api/profile":
			body["profile"].(map[string]any)["route"].(map[string]any)["gateway"] = "https://west-gateway.example/"
		}
	})
	localFleet := fleetTestObject("qwen-dual")
	srv, local, remote := newMultiFleetTestServer(t, localSwiss.URL, remoteSwiss.URL, localFleet, nil)
	h := testHandler(srv)
	token := "admin"

	options := do(h, "GET", fleetTargetsPath, token, "")
	if options.Code != http.StatusOK || !strings.Contains(options.Body.String(), `"defaultTarget": "east"`) ||
		!strings.Contains(options.Body.String(), `"swissPrefix": "/api/inference-fleets/targets/east/deploy"`) ||
		!strings.Contains(options.Body.String(), `"swissPrefix": "/api/inference-fleets/targets/west/deploy"`) ||
		strings.Contains(options.Body.String(), "127.0.0.1") || strings.Contains(options.Body.String(), "/ignored/config") {
		t.Fatalf("target discovery: %d %s", options.Code, options.Body.String())
	}
	for _, path := range []string{"/api/inference-fleets", "/api/inference-fleets?target=east"} {
		response := do(h, "GET", path, token, "")
		if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"name": "qwen-dual"`) {
			t.Fatalf("primary list %s: %d %s", path, response.Code, response.Body.String())
		}
	}
	remoteList := do(h, "GET", "/api/inference-fleets?target=west", token, "")
	if remoteList.Code != http.StatusOK || !strings.Contains(remoteList.Body.String(), `"items": []`) {
		t.Fatalf("remote list: %d %s", remoteList.Code, remoteList.Body.String())
	}
	fleetTestError(t, do(h, "GET", "/api/inference-fleets?target=east&target=west", token, ""), http.StatusBadRequest, "InvalidRequest")
	fleetTestError(t, do(h, "GET", "/api/inference-fleets?target=misspelled", token, ""), http.StatusNotFound, "FleetTargetNotFound")

	created := do(h, "POST", "/api/inference-fleets?target=west", token, fleetTestRequest())
	location := created.Header().Get("Location")
	if created.Code != http.StatusCreated || location != "/api/inference-fleets/llm-route/qwen-dual?target=west" {
		t.Fatalf("remote create: %d %s, Location %q", created.Code, created.Body.String(), location)
	}
	remoteFleet, err := remote.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), "qwen-dual", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if value, _, _ := unstructured.NestedString(remoteFleet.Object, "spec", "gateway", "externalURL"); value != "https://west-gateway.example" {
		t.Fatalf("wrong gateway: %s", value)
	}
	remoteFleet.SetUID("remote-fleet-uid")
	remoteFleet.SetResourceVersion("1")
	remoteFleet.SetGeneration(1)
	if _, err := remote.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Update(t.Context(), remoteFleet, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	read := do(h, "GET", location, token, "")
	if read.Code != http.StatusOK || !strings.Contains(read.Body.String(), `"uid": "remote-fleet-uid"`) {
		t.Fatalf("remote detail: %d %s", read.Code, read.Body.String())
	}
	withdraw := do(h, "PATCH", "/api/inference-fleets/llm-route/qwen-dual/withdraw?target=west", token, `{"uid":"remote-fleet-uid","generation":1}`)
	if withdraw.Code != http.StatusOK || !strings.Contains(withdraw.Body.String(), `"disabled": true`) {
		t.Fatalf("remote withdraw: %d %s", withdraw.Code, withdraw.Body.String())
	}
	localStored, err := local.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), "qwen-dual", metav1.GetOptions{})
	if err != nil || localStored.GetUID() != localFleet.GetUID() {
		t.Fatalf("local Fleet replaced: %+v %v", localStored, err)
	}
	for _, action := range local.Actions() {
		if action.GetVerb() == "create" || action.GetVerb() == "patch" {
			t.Fatalf("remote write reached local cluster: %+v", action)
		}
	}
}

func TestInferenceFleetScopedSwissProxyChecksRealClusterBeforeForwarding(t *testing.T) {
	var plans, nodes atomic.Int32
	var resolvedCatalogRefs atomic.Int32
	var remoteUID atomic.Value
	remoteUID.Store("west-uid")
	hit := func(uid func() string, label string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("X-Remote-User") != "admin" {
				t.Errorf("missing caller identity on %s: %q", r.URL.Path, r.Header.Get("X-Remote-User"))
			}
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/api/cluster":
				body := map[string]string{"name": label, "catalogRefs": r.URL.Query().Get("catalogRefs")}
				if body["catalogRefs"] != "false" {
					resolvedCatalogRefs.Add(1)
				}
				if value := uid(); value != "" {
					body["clusterUID"] = value
				}
				_ = json.NewEncoder(w).Encode(body)
			case "/api/plans":
				plans.Add(1)
				fmt.Fprintf(w, `{"target":%q}`, label)
			case "/api/nodes":
				nodes.Add(1)
				fmt.Fprintf(w, `{"target":%q}`, label)
			default:
				http.NotFound(w, r)
			}
		}))
	}
	localSwiss := hit(func() string { return "wrong-east-uid" }, "east")
	remoteSwiss := hit(func() string { return remoteUID.Load().(string) }, "west")
	t.Cleanup(localSwiss.Close)
	t.Cleanup(remoteSwiss.Close)
	srv, _, remote := newMultiFleetTestServer(t, localSwiss.URL, remoteSwiss.URL, nil, nil)
	h := testHandler(srv)
	token := "admin"

	remotePrefix := fleetTargetSwissPrefix("west")
	for _, req := range []struct{ method, path, body string }{{"GET", "/nodes", ""}, {"POST", "/plans", `{}`}} {
		r := do(h, req.method, remotePrefix+req.path, token, req.body)
		if r.Code != http.StatusOK || !strings.Contains(r.Body.String(), `"target":"west"`) {
			t.Fatalf("remote Swiss %s %s: %d %s", req.method, req.path, r.Code, r.Body.String())
		}
	}
	fleetTestError(t, do(h, "POST", fleetTargetSwissPrefix("east")+"/plans", token, `{}`), http.StatusConflict, "FleetClusterMismatch")
	fleetTestError(t, do(h, "POST", "/api/inference-fleets", token, fleetTestRequest()), http.StatusConflict, "FleetClusterMismatch")
	remoteUID.Store("east-uid")
	fleetTestError(t, do(h, "GET", remotePrefix+"/nodes", token, ""), http.StatusConflict, "FleetClusterMismatch")
	fleetTestError(t, do(h, "POST", remotePrefix+"/plans", token, `{}`), http.StatusConflict, "FleetClusterMismatch")
	fleetTestError(t, do(h, "POST", "/api/inference-fleets?target=west", token, fleetTestRequest()), http.StatusConflict, "FleetClusterMismatch")
	if plans.Load() != 1 || nodes.Load() != 1 {
		t.Fatalf("mismatched requests were forwarded: plans=%d nodes=%d", plans.Load(), nodes.Load())
	}
	if _, err := remote.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), "qwen-dual", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("mismatched creation touched remote Kubernetes: %v", err)
	}

	remoteUID.Store("")
	metadata := do(h, "GET", remotePrefix+"/cluster?catalogRefs=false", token, "")
	var metadataInfo map[string]string
	if metadata.Code != http.StatusOK || json.Unmarshal(metadata.Body.Bytes(), &metadataInfo) != nil || metadataInfo["catalogRefs"] != "false" || resolvedCatalogRefs.Load() != 0 {
		t.Fatalf("scoped verification resolved catalog refs: %d %s (resolved %d)", metadata.Code, metadata.Body.String(), resolvedCatalogRefs.Load())
	}
	info := do(h, "GET", remotePrefix+"/cluster", token, "")
	var clusterInfo map[string]string
	if info.Code != http.StatusOK || json.Unmarshal(info.Body.Bytes(), &clusterInfo) != nil || clusterInfo["name"] != "west" {
		t.Fatalf("legacy Swiss cluster: %d %s", info.Code, info.Body.String())
	}
	if _, present := clusterInfo["clusterUID"]; present {
		t.Fatalf("proxy added a cluster UID to the legacy Swiss response: %s", info.Body.String())
	}
	if resolvedCatalogRefs.Load() != 1 {
		t.Fatalf("full cluster request resolved refs %d times, want 1", resolvedCatalogRefs.Load())
	}
	plan := do(h, "POST", remotePrefix+"/plans", token, `{}`)
	if plan.Code != http.StatusOK || !strings.Contains(plan.Body.String(), `"target":"west"`) || plans.Load() != 2 {
		t.Fatalf("legacy Swiss plan did not reach configured backend: %d %s", plan.Code, plan.Body.String())
	}
}

func TestInferenceFleetTargetsRespectBackendIAM(t *testing.T) {
	localSwiss := fleetSwissFixture(t, nil)
	remoteSwiss := fleetSwissFixture(t, nil)
	srv, _, remote := newMultiFleetTestServer(t, localSwiss.URL, remoteSwiss.URL, nil, nil)
	h := testHandler(srv)
	grantFleetVerbs(t, h, "list", "get", "update")
	bob := "bob"
	fleetTestError(t, do(h, "GET", "/api/inference-fleets", bob, ""), http.StatusForbidden, "")
	fleetTestError(t, do(h, "GET", "/api/inference-fleets?target=east", bob, ""), http.StatusForbidden, "")
	grantBackendFor(h, "bob", "swiss", "get")
	r := do(h, "GET", fleetTargetsPath, bob, "")
	var response struct {
		Items []struct {
			ID          string `json:"id"`
			CanDeploy   bool   `json:"canDeploy"`
			CanShutdown bool   `json:"canShutdown"`
		} `json:"items"`
	}
	if r.Code != http.StatusOK || json.Unmarshal(r.Body.Bytes(), &response) != nil || len(response.Items) != 1 || response.Items[0].ID != "east" || response.Items[0].CanDeploy || response.Items[0].CanShutdown {
		t.Fatalf("unexpected access catalog: %d %s", r.Code, r.Body.String())
	}
	fleetTestError(t, do(h, "GET", "/api/inference-fleets?target=west", bob, ""), http.StatusForbidden, "")
	fleetTestError(t, do(h, "GET", fleetTargetSwissPrefix("west")+"/nodes", bob, ""), http.StatusForbidden, "")
	fleetTestError(t, do(h, "POST", fleetTargetSwissPrefix("east")+"/plans", bob, `{}`), http.StatusForbidden, "")
	if len(remote.Actions()) != 0 {
		t.Fatalf("access denied requested remote Kubernetes: %+v", remote.Actions())
	}
	grantBackendFor(h, "bob", "swiss-west", "get", "create")
	r = do(h, "GET", fleetTargetsPath, bob, "")
	if r.Code != http.StatusOK || json.Unmarshal(r.Body.Bytes(), &response) != nil || len(response.Items) != 2 || response.Items[1].ID != "west" || response.Items[1].CanDeploy || !response.Items[1].CanShutdown {
		t.Fatalf("unexpected shutdown permissions: %d %s", r.Code, r.Body.String())
	}
}

func TestInferenceFleetTargetDiscoveryPreservesSingleClusterFleetReaders(t *testing.T) {
	for _, swissBackend := range []string{"", "swiss"} {
		t.Run("backend_"+swissBackend, func(t *testing.T) {
			cfg := &config.Config{
				InferenceFleets: &config.InferenceFleets{Namespace: fleetTestNamespace, SwissBackend: swissBackend},
				Backends:        []config.Backend{{Name: "swiss", Prefix: "/api/deploy", URL: "http://swiss.example/api"}},
			}
			srv, _ := fleetTestServer(t, cfg, fleetTestObject("qwen-dual"))
			h := testHandler(srv)
			grantFleetVerbs(t, h, "list", "get", "create")
			bob := "bob"
			r := do(h, "GET", fleetTargetsPath, bob, "")
			var manifest struct {
				DefaultTarget string `json:"defaultTarget"`
				Items         []struct {
					ID          string `json:"id"`
					SwissPrefix string `json:"swissPrefix"`
					CanDeploy   bool   `json:"canDeploy"`
				} `json:"items"`
			}
			if r.Code != http.StatusOK || json.Unmarshal(r.Body.Bytes(), &manifest) != nil || manifest.DefaultTarget != "default" || len(manifest.Items) != 1 || manifest.Items[0].ID != "default" || manifest.Items[0].SwissPrefix != "" || manifest.Items[0].CanDeploy {
				t.Fatalf("unexpected read-only target: %d %s", r.Code, r.Body.String())
			}
			for _, path := range []string{"/api/inference-fleets?target=default", "/api/inference-fleets/llm-route/qwen-dual?target=default"} {
				if r := do(h, "GET", path, bob, ""); r.Code != http.StatusOK {
					t.Fatalf("legacy read %s: %d %s", path, r.Code, r.Body.String())
				}
			}
			if swissBackend != "" {
				fleetTestError(t, do(h, "POST", "/api/inference-fleets?target=default", bob, fleetTestRequest()), http.StatusForbidden, "")
			}
		})
	}
}

func TestTargetMemberAccessIsNotInheritedFromDefault(t *testing.T) {
	local := &config.MemberAccess{Name: "local"}
	remote := &config.MemberAccess{Name: "remote"}
	s := &Server{cfg: &config.Config{InferenceFleets: &config.InferenceFleets{Namespace: "llm-route", MemberAccess: local, Targets: []config.FleetTarget{{ID: "west", Namespace: "llm-route", MemberAccess: remote}}}}}
	scopes := s.fleetScopes()
	if scopes[0].config.MemberAccess != local || scopes[1].config.MemberAccess != remote {
		t.Fatal("target authorization identity lost or inherited")
	}
}
