package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
)

func TestFleetShutdownSwissClusterIdentity(t *testing.T) {
	t.Setenv("FLEET_TEST_SHUTDOWN_KEY", "shutdown-service-key")
	for _, tc := range []struct {
		name, swissUID, kubeUID, wantCode string
	}{
		{name: "legacy Swiss", kubeUID: "target-uid"},
		{name: "matching UID", swissUID: "target-uid", kubeUID: "target-uid"},
		{name: "mismatched UID", swissUID: "other-uid", kubeUID: "target-uid", wantCode: "FleetClusterMismatch"},
		{name: "missing Kubernetes identity", wantCode: "FleetClusterUnverified"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/api/cluster" {
					t.Errorf("unexpected Swiss request %s %s", r.Method, r.URL.Path)
					http.NotFound(w, r)
					return
				}
				body := map[string]any{"allowDeploy": true}
				if tc.swissUID != "" {
					body["clusterUID"] = tc.swissUID
				}
				_ = json.NewEncoder(w).Encode(body)
			}))
			t.Cleanup(upstream.Close)
			s := New(&config.Config{Backends: []config.Backend{{Name: "swiss", URL: upstream.URL + "/api", APIKeyEnv: "FLEET_TEST_SHUTDOWN_KEY"}}}, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
			kube := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), testFleetClusterNamespace(tc.kubeUID))
			client, err := s.newFleetShutdownSwiss(t.Context(), "swiss", cluster.NewKubeFrom(kube))
			if tc.wantCode != "" {
				var failure *fleetError
				if client != nil || !errors.As(err, &failure) || failure.Code != tc.wantCode {
					t.Fatalf("shutdown client = %v, error = %v, want %s", client, err, tc.wantCode)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if client.clusterUID != tc.kubeUID {
				t.Fatalf("shutdown client UID = %q, want %q", client.clusterUID, tc.kubeUID)
			}
		})
	}
}

func TestFleetShutdownSwissObservesFailedApplyWorkloads(t *testing.T) {
	kube := shutdownSwissTestKube(
		shutdownSwissTestDeployment("qwen", map[string]any{"app": "qwen-vllm"}, 0),
		shutdownSwissTestDeployment("qwen-cart", map[string]any{"app.kubernetes.io/instance": "qwen", "app.kubernetes.io/name": "cart"}, 2),
		&unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "v1", "kind": "Pod",
			"metadata": map[string]any{
				"name": "qwen-cart-terminating", "namespace": "models", "deletionTimestamp": "2026-11-27T00:00:00Z",
				"labels": map[string]any{"app.kubernetes.io/instance": "qwen", "app.kubernetes.io/name": "cart"},
			},
		}},
		&unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "v1", "kind": "Pod",
			"metadata": map[string]any{
				"name": "different-cart", "namespace": "models",
				"labels": map[string]any{"app.kubernetes.io/instance": "different", "app.kubernetes.io/name": "cart"},
			},
		}},
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer shutdown-service-key" || r.Header.Get("Cookie") != "" {
			t.Error("Swiss request did not use only the configured service credential")
		}
		switch r.URL.Path {
		case "/api/cluster":
			fmt.Fprint(w, `{"clusterUID":"target-uid","allowDeploy":true}`)
		case "/api/releases/models/qwen/status":
			if r.URL.Query().Get("includeCart") != "true" {
				t.Error("Swiss status did not request CART count")
			}
			fmt.Fprint(w, `{"exists":true,"release":"qwen","namespace":"models","revision":3,"backend":"helm","helmStatus":"failed","model":"Qwen","planStatus":{"phase":"failed","action":"apply","note":"shutdown-1"}}`)
		case "/api/releases/models/qwen/plan":
			fmt.Fprint(w, `{"release":{"name":"qwen","namespace":"models"},"chart":{"name":"vllm","version":"0.9.8"},"source":{"model":"qwen","version":"1.0.0"},"hash":"plan-hash","layers":{"form":{"replicaCount":0,"scaler":{"enabled":false},"sloRequirement":{"enabled":false},"cart":{"enabled":true,"replicas":0}}}}`)
		case "/api/releases/models/qwen/objects":
			fmt.Fprint(w, `{"objects":[{"ref":{"apiVersion":"routing.modelsphere.dev/v1alpha1","kind":"ModelRoute","namespace":"models","name":"qwen"},"live":{"spec":{"nginx":{}}}}]}`)
		default:
			t.Errorf("unexpected Swiss call %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()
	t.Setenv("FLEET_TEST_SHUTDOWN_KEY", "shutdown-service-key")
	s := New(&config.Config{Backends: []config.Backend{{Name: "swiss", URL: upstream.URL + "/api", APIKeyEnv: "FLEET_TEST_SHUTDOWN_KEY"}}}, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	client, err := s.newFleetShutdownSwiss(t.Context(), "swiss", cluster.NewKubeFrom(kube))
	if err != nil {
		t.Fatal(err)
	}
	observed, err := client.observe(t.Context(), fleetMemberInput{Namespace: "models", Release: "qwen"}, "models/qwen", "Qwen")
	if err != nil {
		t.Fatal(err)
	}
	if observed.Status.PlanStatus == nil || observed.Status.PlanStatus.Note != "shutdown-1" || !observed.Status.failed() || !observed.Plan.stopped() {
		t.Fatalf("unexpected failed stop observation: %+v", observed)
	}
	if client.clusterUID != "target-uid" || observed.RouteUID != "route-uid" {
		t.Fatalf("unexpected cluster/route identity: %q, %q", client.clusterUID, observed.RouteUID)
	}
	assertShutdownSwissCount(t, observed.Engine.Desired, 0)
	assertShutdownSwissCount(t, observed.Engine.Pods, 0)
	assertShutdownSwissCount(t, observed.Cart.Desired, 2)
	assertShutdownSwissCount(t, observed.Cart.Pods, 1)
	assertShutdownSwissCount(t, observed.Cart.Terminating, 1)
}

func TestFleetShutdownWorkloadMarksUnverifiedPodCount(t *testing.T) {
	kube := shutdownSwissTestKube(shutdownSwissTestDeployment("qwen", map[string]any{"app": "qwen-vllm"}, 0))
	kube.PrependReactor("list", "pods", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "", fmt.Errorf("denied"))
	})
	client := fleetShutdownSwiss{kube: cluster.NewKubeFrom(kube)}
	member := fleetMemberInput{Namespace: "models", Release: "qwen"}
	got := client.workload(t.Context(), member, map[string]string{"app": "qwen-vllm"}, true, nil)
	assertShutdownSwissCount(t, got.Desired, 0)
	if got.Pods != nil || got.Message == "" {
		t.Fatalf("unverified Pods looked empty: %+v", got)
	}
	swiss := 2
	got = client.workload(t.Context(), member, map[string]string{"app": "qwen-vllm"}, true, &swiss)
	assertShutdownSwissCount(t, got.Pods, 2)
}

func TestFleetShutdownComposePreservesUnrelatedPlanValues(t *testing.T) {
	t.Setenv("FLEET_TEST_SHUTDOWN_KEY", "shutdown-service-key")
	baseLayers := map[string]any{
		"form": map[string]any{
			"replicaCount": 2, "extraArgs": []any{"--model-name", "qwen"}, "model": map[string]any{"gpuResource": "nvidia.com/gpu"},
			"cart": map[string]any{"replicas": 2, "enabled": true}, "scaler": map[string]any{"enabled": true, "minReplicas": 1},
		},
		"edit": map[string]any{"replicaCount": 3, "cart": map[string]any{"replicas": 3, "extraArgs": []any{"--port", 8071}}},
	}
	base := map[string]any{
		"release": map[string]any{"namespace": "models", "name": "qwen"},
		"chart":   map[string]any{"name": "vllm", "version": "0.9.8"},
		"source":  map[string]any{"model": "qwen", "version": "1.0.0", "ref": "commit-a"},
		"hash":    "running-plan",
		"layers":  baseLayers,
	}
	var original fleetShutdownPlan
	raw, err := json.Marshal(base)
	if err != nil {
		t.Fatal(err)
	}
	decode := json.NewDecoder(bytes.NewReader(raw))
	decode.UseNumber()
	if err := decode.Decode(&original); err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/cluster":
			fmt.Fprint(w, `{"clusterUID":"target-uid","allowDeploy":true}`)
		case "/api/plans":
			var body struct {
				FromRelease, Namespace, GPUResource, EditsYAML string
				Overrides                                      map[string]any
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if body.FromRelease != "qwen" || body.Namespace != "models" || body.GPUResource != "nvidia.com/gpu" {
				t.Errorf("wrong compose input: %+v", body)
			}
			var edit map[string]any
			if err := json.Unmarshal([]byte(body.EditsYAML), &edit); err != nil {
				t.Error(err)
			}
			base["hash"] = "stop-plan"
			base["source"].(map[string]any)["ref"] = "commit-b"
			base["layers"] = map[string]any{"form": body.Overrides, "edit": edit}
			if err := json.NewEncoder(w).Encode(base); err != nil {
				t.Error(err)
			}
		default:
			t.Errorf("unexpected Swiss call %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()
	s := New(&config.Config{Backends: []config.Backend{{Name: "swiss", URL: upstream.URL + "/api", APIKeyEnv: "FLEET_TEST_SHUTDOWN_KEY"}}}, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	client, err := s.newFleetShutdownSwiss(t.Context(), "swiss", cluster.NewKubeFrom(shutdownSwissTestKube()))
	if err != nil {
		t.Fatal(err)
	}
	hash, err := client.composeStop(t.Context(), fleetMemberInput{Namespace: "models", Release: "qwen"}, &fleetShutdownObservation{Plan: original})
	if err != nil || hash != "stop-plan" {
		t.Fatalf("compose stop = %q, %v", hash, err)
	}
}

func TestFleetShutdownKeepsDeployedHelmNodeSelectorTerms(t *testing.T) {
	const h100 = "NVIDIA-H100-80GB-HBM3"
	for _, otherChange := range []bool{false, true} {
		t.Run(fmt.Sprintf("unrelated change=%t", otherChange), func(t *testing.T) {
			member := fleetMemberInput{Namespace: "models", Release: "qwen"}
			form := gpuAffinity(gpuTerm(gpuExpression("In", h100), map[string]any{
				"key": "topology.kubernetes.io/zone", "operator": "In", "values": []any{"west"},
			}))
			form["replicaCount"] = 1
			form["image"] = "running-image"
			payload, err := json.Marshal(map[string]any{
				"hash":    "running-plan",
				"release": map[string]any{"name": member.Release, "namespace": member.Namespace},
				"chart":   map[string]any{"name": "sglang", "version": "1.0.0"},
				"source":  map[string]any{"model": "qwen", "version": "1.0.0"},
				"layers":  map[string]any{"form": form},
			})
			if err != nil {
				t.Fatal(err)
			}
			var original fleetShutdownPlan
			decoder := json.NewDecoder(bytes.NewReader(payload))
			decoder.UseNumber()
			if err := decoder.Decode(&original); err != nil {
				t.Fatal(err)
			}
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.URL.Path != "/api/plans" {
					t.Errorf("unexpected Swiss call %s %s", r.Method, r.URL.Path)
					http.NotFound(w, r)
					return
				}
				var body struct {
					Overrides map[string]any
					EditsYAML string
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				var edits map[string]any
				if body.EditsYAML != "" {
					if err := json.Unmarshal([]byte(body.EditsYAML), &edits); err != nil {
						t.Error(err)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
				}
				mergeFleetValueMap(body.Overrides, gpuAffinity(gpuTerm(gpuExpression("In", h100, "NVIDIA-H800"))))
				if otherChange {
					body.Overrides["image"] = "other-image"
				}
				next := original
				next.Hash = "shutdown-plan"
				next.Layers = map[string]map[string]any{"form": body.Overrides, "edit": edits}
				if err := json.NewEncoder(w).Encode(next); err != nil {
					t.Error(err)
				}
			}))
			defer upstream.Close()
			target, err := swissTarget(config.Backend{URL: upstream.URL + "/api"})
			if err != nil {
				t.Fatal(err)
			}
			client := fleetShutdownSwiss{target: target, client: upstream.Client()}
			hash, err := client.composeStop(t.Context(), member, &fleetShutdownObservation{
				Plan: original, Status: fleetShutdownStatus{fleetSwissStatus: fleetSwissStatus{Backend: "helm"}},
			})
			if otherChange {
				if err == nil || hash != "" {
					t.Fatalf("unrelated image change accepted: %q, %v", hash, err)
				}
			} else if err != nil || hash != "shutdown-plan" {
				t.Fatalf("selector preservation failed: %q, %v", hash, err)
			}
		})
	}
}

func shutdownSwissTestKube(workloads ...runtime.Object) *dynamicfake.FakeDynamicClient {
	system := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Namespace", "metadata": map[string]any{"name": "kube-system"}}}
	system.SetUID(types.UID("target-uid"))
	route := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "routing.modelsphere.dev/v1alpha1", "kind": "ModelRoute",
		"metadata": map[string]any{"name": "qwen", "namespace": "models"},
	}}
	route.SetUID(types.UID("route-uid"))
	return dynamicfake.NewSimpleDynamicClientWithCustomListKinds(
		runtime.NewScheme(),
		map[schema.GroupVersionResource]string{shutdownDeploymentsGVR: "DeploymentList", shutdownPodsGVR: "PodList"},
		append([]runtime.Object{system, route}, workloads...)...,
	)
}

func shutdownSwissTestDeployment(name string, labels map[string]any, replicas int64) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "apps/v1", "kind": "Deployment",
		"metadata": map[string]any{
			"name": name, "namespace": "models", "labels": labels,
			"annotations": map[string]any{"meta.helm.sh/release-name": "qwen", "meta.helm.sh/release-namespace": "models"},
		},
		"spec": map[string]any{"replicas": replicas},
	}}
}

func assertShutdownSwissCount(t *testing.T, got *int, want int) {
	t.Helper()
	if got == nil {
		t.Fatalf("missing count, want %d", want)
	}
	if *got != want {
		t.Fatalf("count = %d, want %d", *got, want)
	}
}
