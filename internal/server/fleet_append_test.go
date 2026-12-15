package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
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
	kfake "k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

const fleetAppendTestRequest = `{"modelName":"qwen3-8b","operationId":"append-1","members":[{"name":"member-02","namespace":"models","release":"qwen-02"}]}`

func TestAppendInferenceFleetMembersPreservesCreationAndRetries(t *testing.T) {
	for _, path := range []string{"/api/inference-fleets/llm-route/qwen-dual/members", fleetOAPIPrefix + "/namespaces/llm-route/model-fleets/qwen-dual/members", fleetOAPIPrefix + "/namespaces/llm-route/modelfleets/qwen-dual/members"} {
		t.Run(path, func(t *testing.T) {
			srv, dyn := fleetCreateTestServer(t, nil)
			allowAppendMemberOperations(srv)
			fleet := fleetTestObject("qwen-dual")
			fleet.SetResourceVersion("7")
			record := fleetCreation{ManagedNamespaceUID: "managed-ns", NamespaceClaim: "original-claim", OperationID: "create-1", Request: fleetRequest{Name: "qwen-dual", ModelName: "qwen3-8b", Members: []fleetMemberInput{{Name: "h800", Namespace: "models", Release: "qwen-h800"}}}}
			data, _ := json.Marshal(record)
			fleet.SetAnnotations(map[string]string{fleetCreationAnnotation: string(data), "keep": "value"})
			if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), fleet, metav1.CreateOptions{}); err != nil {
				t.Fatal(err)
			}
			dyn.ClearActions()
			h := srv.Handler()
			for range 2 {
				res := do(h, "POST", path, "admin", fleetAppendTestRequest)
				if res.Code != http.StatusOK || res.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("append: %d %s", res.Code, res.Body)
				}
			}
			stored, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), "qwen-dual", metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			members, _, _ := unstructured.NestedSlice(stored.Object, "spec", "members")
			got := fleetCreationRecord(stored)
			if len(members) != 2 || got == nil || got.ManagedNamespaceUID != record.ManagedNamespaceUID || got.NamespaceClaim != record.NamespaceClaim || got.OperationID != record.OperationID || len(got.Request.Members) != 2 || len(got.Appends) != 1 || got.Appends[0].OperationID != "append-1" || stored.GetAnnotations()["keep"] != "value" {
				t.Fatalf("append lost state: %+v %+v", members, got)
			}
			patches := 0
			for _, action := range dyn.Actions() {
				if action.GetVerb() == "patch" {
					patches++
				}
				if action.GetResource().Resource == "namespaces" {
					t.Fatal("append touched namespace")
				}
			}
			if patches != 1 {
				t.Fatalf("idempotent retry issued %d patches", patches)
			}
			fleetTestError(t, do(h, "POST", path, "admin", strings.Replace(fleetAppendTestRequest, "qwen-02", "qwen-other", 1)), 409, "OperationConflict")
		})
	}
}

func TestAppendInferenceFleetMemberConflictsAndValidation(t *testing.T) {
	for _, kind := range []string{"name", "release", "route", "short-route", "new-route", "model", "empty-model", "gateway", "deleting", "limit", "concurrent", "invalid-patch", "forbidden"} {
		t.Run(kind, func(t *testing.T) {
			edit := func(path string, body map[string]any) {
				if (kind == "route" || kind == "short-route" || kind == "new-route") && strings.HasSuffix(path, "/objects") {
					ref := body["objects"].([]any)[0].(map[string]any)["ref"].(map[string]any)
					if kind == "short-route" {
						ref["namespace"] = fleetTestNamespace
					}
					ref["name"] = "qwen-h800"
				}
			}
			srv, dyn := fleetCreateTestServer(t, edit)
			allowAppendMemberOperations(srv)
			fleet := fleetTestObject("qwen-dual")
			fleet.SetResourceVersion("7")
			record := fleetCreation{Request: fleetRequest{Name: "qwen-dual", ModelName: "qwen3-8b", Members: []fleetMemberInput{{Name: "h800", Namespace: "models", Release: "qwen-h800"}}}}
			if kind == "short-route" {
				_ = unstructured.SetNestedSlice(fleet.Object, []any{map[string]any{"name": "h800", "backend": map[string]any{"modelRouteRef": "qwen-h800"}}}, "spec", "members")
			}
			if kind == "gateway" {
				_ = unstructured.SetNestedField(fleet.Object, "other", "spec", "gateway", "namespace")
			}
			if kind == "deleting" {
				now := metav1.Now()
				fleet.SetDeletionTimestamp(&now)
			}
			if kind == "limit" {
				members := []any{}
				for i := range 32 {
					members = append(members, map[string]any{"name": fmt.Sprintf("member-%02d", i+1)})
				}
				_ = unstructured.SetNestedSlice(fleet.Object, members, "spec", "members")
			}
			data, _ := json.Marshal(record)
			fleet.SetAnnotations(map[string]string{fleetCreationAnnotation: string(data)})
			if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), fleet, metav1.CreateOptions{}); err != nil {
				t.Fatal(err)
			}
			if kind == "concurrent" || kind == "invalid-patch" || kind == "forbidden" {
				dyn.PrependReactor("patch", "modelfleets", func(ktesting.Action) (bool, runtime.Object, error) {
					switch kind {
					case "concurrent":
						return true, nil, apierrors.NewConflict(cluster.ModelFleetsGVR.GroupResource(), fleet.GetName(), errors.New("changed"))
					case "invalid-patch":
						return true, nil, apierrors.NewInvalid(schema.GroupKind{Group: cluster.ModelFleetsGVR.Group, Kind: "ModelFleet"}, fleet.GetName(), nil)
					default:
						return true, nil, apierrors.NewForbidden(cluster.ModelFleetsGVR.GroupResource(), fleet.GetName(), errors.New("denied"))
					}
				})
			}
			dyn.ClearActions()
			request := fleetAppendTestRequest
			code, status := "MemberAlreadyExists", 409
			switch kind {
			case "name":
				request = strings.Replace(request, "member-02", "h800", 1)
			case "release":
				request = strings.Replace(request, "qwen-02", "qwen-h800", 1)
			case "empty-model":
				request = strings.Replace(request, `"qwen3-8b"`, `""`, 1)
				code, status = "ModelNameMismatch", 422
			case "model":
				request = strings.Replace(request, "qwen3-8b", "another", 1)
				code, status = "ModelNameMismatch", 422
			case "gateway":
				code, status = "GatewayMismatch", 422
			case "deleting":
				code = "FleetDeleting"
			case "limit":
				code = "FleetMemberLimitReached"
			case "concurrent", "invalid-patch":
				code = "FleetChanged"
			case "forbidden":
				code, status = "ClusterAccessDenied", 502
			case "new-route":
				request = strings.Replace(request, `}]}`, `},{"name":"member-03","namespace":"models","release":"qwen-03"}]}`, 1)
				_ = unstructured.SetNestedSlice(fleet.Object, []any{}, "spec", "members")
				if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Update(t.Context(), fleet, metav1.UpdateOptions{}); err != nil {
					t.Fatal(err)
				}
			}
			res := do(srv.Handler(), "POST", "/api/inference-fleets/llm-route/qwen-dual/members", "admin", request)
			fleetTestError(t, res, status, code)
			if code == "MemberAlreadyExists" {
				var failure fleetError
				_ = json.Unmarshal(res.Body.Bytes(), &failure)
				if failure.Member == "" {
					t.Fatal("duplicate missing member identity")
				}
			}
			stored, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), fleet.GetName(), metav1.GetOptions{})
			if err != nil || !reflect.DeepEqual(stored.Object, fleet.Object) {
				t.Fatalf("failure mutated fleet: %v", err)
			}
		})
	}
}

func TestAppendInferenceFleetRequestBoundary(t *testing.T) {
	for _, body := range []string{`null`, `{}`, fleetAppendTestRequest + `{}`, strings.Replace(fleetAppendTestRequest, `"modelName":`, `"extra":true,"modelName":`, 1), strings.Replace(fleetAppendTestRequest, `"append-1"`, `""`, 1), strings.Replace(fleetAppendTestRequest, `"member-02"`, `"INVALID"`, 1), strings.Replace(fleetAppendTestRequest, `"qwen-02"`, `"`+strings.Repeat("a", 54)+`"`, 1), strings.Replace(fleetAppendTestRequest, `}]}`, `},{"name":"member-02","namespace":"other","release":"other"}]}`, 1), strings.Replace(fleetAppendTestRequest, `"append-1"`, `"`+strings.Repeat("a", 129)+`"`, 1), `{"members":[]}`} {
		srv, dyn := fleetTestServer(t, nil)
		fleetTestError(t, do(srv.Handler(), "POST", "/api/inference-fleets/llm-route/qwen-dual/members", "admin", body), 400, "InvalidRequest")
		if len(dyn.Actions()) != 0 {
			t.Fatal("invalid input reached API")
		}
	}
	srv, dyn := fleetTestServer(t, nil)
	fleetTestError(t, do(srv.Handler(), "POST", "/api/inference-fleets/other/qwen-dual/members", "admin", fleetAppendTestRequest), 404, "FleetNotFound")
	if len(dyn.Actions()) != 0 {
		t.Fatal("foreign namespace reached API")
	}
	fleetTestError(t, do(srv.Handler(), "POST", "/api/inference-fleets/llm-route/missing/members", "admin", fleetAppendTestRequest), 404, "FleetNotFound")
	dyn.PrependReactor("list", "modelfleets", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewNotFound(cluster.ModelFleetsGVR.GroupResource(), "")
	})
	fleetTestError(t, do(srv.Handler(), "POST", "/api/inference-fleets/llm-route/missing/members", "admin", fleetAppendTestRequest), 503, "FleetUnavailable")
}

func TestFleetAppendBlocksVisiblePersistedDeletionAtAllEntries(t *testing.T) {
	for _, entry := range []string{"validate-name", "prepare-namespace", "members"} {
		t.Run(entry, func(t *testing.T) {
			srv, dyn := fleetCreateTestServer(t, nil)
			allowAppendMemberOperations(srv)
			fleet := fleetTestObject("qwen-dual")
			fleet.SetResourceVersion("7")
			if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), fleet, metav1.CreateOptions{}); err != nil {
				t.Fatal(err)
			}
			srv.fleetShutdown = newFleetShutdownStore(srv.kube, "console-test", "console")
			op := fleetShutdownOperation{fleetShutdownView: fleetShutdownView{FleetUID: string(fleet.GetUID()), Phase: shutdownBlocked, Members: []fleetShutdownMemberView{{fleetMemberInput: fleetMemberInput{Name: "h800"}}}}, TargetID: "default", Namespace: fleetTestNamespace, FleetName: fleet.GetName(), Deleting: true, MemberStates: []fleetShutdownMemberState{{}}}
			if _, err := srv.fleetShutdown.create(t.Context(), "default", string(fleet.GetUID()), op); err != nil {
				t.Fatal(err)
			}
			path, body := "/api/inference-fleets/"+entry, `{"name":"qwen-dual"}`
			if entry == "prepare-namespace" {
				body = `{"name":"qwen-dual","operationId":"append-1","appendToFleet":true}`
			} else if entry == "members" {
				path = "/api/inference-fleets/llm-route/qwen-dual/members"
				body = fleetAppendTestRequest
			}
			fleetTestError(t, do(srv.Handler(), "POST", path, "admin", body), 409, "FleetDeleting")
		})
	}
}

func TestAppendInferenceFleetManualRecordAndOptionalFields(t *testing.T) {
	srv, dyn := fleetCreateTestServer(t, nil)
	allowAppendMemberOperations(srv)
	fleet := fleetTestObject("qwen-dual")
	fleet.SetResourceVersion("7")
	if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), fleet, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	request := `{"members":[{"name":"member-02","namespace":"models","release":"qwen-02"}]}`
	res := do(srv.Handler(), "POST", "/api/inference-fleets/llm-route/qwen-dual/members", "admin", request)
	if res.Code != 200 {
		t.Fatalf("manual append: %d %s", res.Code, res.Body)
	}
	stored, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), fleet.GetName(), metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	record := fleetCreationRecord(stored)
	members, _, _ := unstructured.NestedSlice(stored.Object, "spec", "members")
	if record == nil || record.Request.Name != fleet.GetName() || record.Request.ModelName != "qwen3-8b" || len(record.Request.Members) != 1 || len(record.Appends) != 0 || record.ManagedNamespaceUID != "" || record.NamespaceClaim != "" || len(members) != 2 {
		t.Fatalf("manual creation receipt: %+v", record)
	}
}

// Append fixtures deliberately deny cleanup grants.
func allowAppendMemberOperations(srv *Server) {
	srv.cfg.InferenceFleets.MemberAccess = &config.MemberAccess{ListAllNamespaceResources: true, NamespaceVerbs: []string{"patch", "delete"}}
	typed := kfake.NewClientset()
	typed.PrependReactor("create", "selfsubjectaccessreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
		attrs := a.(ktesting.CreateAction).GetObject().(*authv1.SelfSubjectAccessReview).Spec.ResourceAttributes
		return true, &authv1.SelfSubjectAccessReview{Status: authv1.SubjectAccessReviewStatus{Allowed: attrs.Namespace != "" && attrs.Resource != "*"}}, nil
	})
	srv.kube.WithTyped(typed)
}

func TestAppendRequiresOperationalAccessBeforeMutation(t *testing.T) {
	srv, dyn := fleetCreateTestServer(t, nil)
	allowAppendMemberOperations(srv)
	fleet := fleetTestObject("qwen-dual")
	if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), fleet, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	srv.kube.Typed().(*kfake.Clientset).PrependReactor("create", "selfsubjectaccessreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
		attrs := a.(ktesting.CreateAction).GetObject().(*authv1.SelfSubjectAccessReview).Spec.ResourceAttributes
		if attrs.Namespace != "models" {
			t.Errorf("wrong namespace: %s", attrs.Namespace)
		}
		return true, &authv1.SelfSubjectAccessReview{Status: authv1.SubjectAccessReviewStatus{Allowed: attrs.Resource != "pods"}}, nil
	})
	dyn.ClearActions()
	fleetTestError(t, do(srv.Handler(), "POST", "/api/inference-fleets/llm-route/qwen-dual/members", "admin", fleetAppendTestRequest), 409, "NamespaceUnmanaged")
	for _, a := range dyn.Actions() {
		if a.GetVerb() != "get" && a.GetVerb() != "list" {
			t.Fatalf("denied append mutated resources: %v", a)
		}
	}
}

func TestFleetAppendBlocksShutdownStartupAndStoppedAtAllEntries(t *testing.T) {
	cases := []struct {
		name     string
		wantCode string
		setup    func(t *testing.T, srv *Server, fleet *unstructured.Unstructured)
	}{
		{
			name:     "shutting-down",
			wantCode: "FleetShuttingDown",
			setup: func(t *testing.T, srv *Server, fleet *unstructured.Unstructured) {
				srv.fleetShutdown = newFleetShutdownStore(srv.kube, "console-test", "console")
				op := fleetShutdownOperation{
					fleetShutdownView: fleetShutdownView{FleetUID: string(fleet.GetUID()), Phase: shutdownScaling, Members: []fleetShutdownMemberView{{fleetMemberInput: fleetMemberInput{Name: "h800"}}}},
					TargetID:          "default", Namespace: fleetTestNamespace, FleetName: fleet.GetName(),
					MemberStates:      []fleetShutdownMemberState{{}},
				}
				if _, err := srv.fleetShutdown.create(t.Context(), "default", string(fleet.GetUID()), op); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name:     "stopped-snapshot",
			wantCode: "FleetStopped",
			setup: func(t *testing.T, srv *Server, fleet *unstructured.Unstructured) {
				fleet.SetGeneration(3)
				srv.fleetShutdown = newFleetShutdownStore(srv.kube, "console-test", "console")
				op := fleetShutdownOperation{
					fleetShutdownView:  fleetShutdownView{FleetUID: string(fleet.GetUID()), Phase: shutdownCompleted, Members: []fleetShutdownMemberView{{fleetMemberInput: fleetMemberInput{Name: "h800"}}}},
					TargetID:           "default", Namespace: fleetTestNamespace, FleetName: fleet.GetName(),
					WithdrawGeneration: 3,
					MemberStates:       []fleetShutdownMemberState{{}},
				}
				if _, err := srv.fleetShutdown.create(t.Context(), "default", string(fleet.GetUID()), op); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name:     "startup-in-progress",
			wantCode: "FleetStartupInProgress",
			setup: func(t *testing.T, srv *Server, fleet *unstructured.Unstructured) {
				fleet.SetGeneration(4)
				srv.fleetShutdown = newFleetShutdownStore(srv.kube, "console-test", "console")
				op := fleetShutdownOperation{
					fleetShutdownView:  fleetShutdownView{FleetUID: string(fleet.GetUID()), Phase: shutdownCompleted, Members: []fleetShutdownMemberView{{fleetMemberInput: fleetMemberInput{Name: "h800"}}}},
					TargetID:           "default", Namespace: fleetTestNamespace, FleetName: fleet.GetName(),
					WithdrawGeneration: 3,
					MemberStates:       []fleetShutdownMemberState{{}},
					Startup: &fleetStartupOperation{
						fleetStartupView: fleetStartupView{ID: "start-1", FleetUID: string(fleet.GetUID()), Phase: startupRestoring},
					},
				}
				if _, err := srv.fleetShutdown.create(t.Context(), "default", string(fleet.GetUID()), op); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name:     "all-members-disabled",
			wantCode: "FleetStopped",
			setup: func(t *testing.T, _ *Server, fleet *unstructured.Unstructured) {
				_ = unstructured.SetNestedSlice(fleet.Object, []any{map[string]any{"name": "h800", "disabled": true}}, "spec", "members")
			},
		},
		{
			name:     "shutdown-annotation-summary",
			wantCode: "FleetStopped",
			setup: func(t *testing.T, _ *Server, fleet *unstructured.Unstructured) {
				fleet.SetGeneration(2)
				_ = unstructured.SetNestedSlice(fleet.Object, []any{map[string]any{"name": "h800", "disabled": true}}, "spec", "members")
				record, _ := json.Marshal(fleetCreation{Request: fleetRequest{Name: fleet.GetName(), ModelName: "qwen3-8b", Members: []fleetMemberInput{{Name: "h800", Namespace: "models", Release: "qwen-h800"}}}})
				summary, _ := json.Marshal(fleetShutdownSummary{Generation: 2, Result: fleetShutdownView{FleetUID: string(fleet.GetUID()), Phase: shutdownCompleted}})
				fleet.SetAnnotations(map[string]string{fleetCreationAnnotation: string(record), fleetShutdownResultAnnotation: string(summary)})
			},
		},
	}

	for _, tc := range cases {
		for _, entry := range []string{"validate-name", "prepare-namespace", "members"} {
			t.Run(tc.name+"/"+entry, func(t *testing.T) {
				srv, dyn := fleetCreateTestServer(t, nil)
				allowAppendMemberOperations(srv)
				fleet := fleetTestObject("qwen-dual")
				fleet.SetResourceVersion("7")
				tc.setup(t, srv, fleet)
				if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), fleet, metav1.CreateOptions{}); err != nil {
					t.Fatal(err)
				}
				path, body := "/api/inference-fleets/"+entry, `{"name":"qwen-dual"}`
				if entry == "prepare-namespace" {
					body = `{"name":"qwen-dual","operationId":"append-1","appendToFleet":true}`
				} else if entry == "members" {
					path = "/api/inference-fleets/llm-route/qwen-dual/members"
					body = fleetAppendTestRequest
				}
				fleetTestError(t, do(srv.Handler(), "POST", path, "admin", body), 409, tc.wantCode)
			})
		}
	}

	t.Run("allows-append-after-startup-completed", func(t *testing.T) {
		srv, dyn := fleetCreateTestServer(t, nil)
		allowAppendMemberOperations(srv)
		fleet := fleetTestObject("qwen-dual")
		fleet.SetGeneration(4)
		fleet.SetResourceVersion("7")
		if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), fleet, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		srv.fleetShutdown = newFleetShutdownStore(srv.kube, "console-test", "console")
		op := fleetShutdownOperation{
			fleetShutdownView:  fleetShutdownView{FleetUID: string(fleet.GetUID()), Phase: shutdownCompleted, Members: []fleetShutdownMemberView{{fleetMemberInput: fleetMemberInput{Name: "h800"}}}},
			TargetID:           "default", Namespace: fleetTestNamespace, FleetName: fleet.GetName(),
			WithdrawGeneration: 3,
			MemberStates:       []fleetShutdownMemberState{{}},
			Startup: &fleetStartupOperation{
				fleetStartupView:    fleetStartupView{ID: "start-1", FleetUID: string(fleet.GetUID()), Phase: startupCompleted},
				CompletedGeneration: 4,
			},
		}
		if _, err := srv.fleetShutdown.create(t.Context(), "default", string(fleet.GetUID()), op); err != nil {
			t.Fatal(err)
		}
		res := do(srv.Handler(), "POST", "/api/inference-fleets/llm-route/qwen-dual/members", "admin", fleetAppendTestRequest)
		if res.Code != http.StatusOK {
			t.Fatalf("expected append after completed startup to succeed, got %d %s", res.Code, res.Body)
		}
	})
}

func TestAppendInferenceFleetExpectedUID(t *testing.T) {
	t.Run("rejects-replaced-fleet-without-mutation", func(t *testing.T) {
		srv, dyn := fleetCreateTestServer(t, nil)
		allowAppendMemberOperations(srv)
		fleet := fleetTestObject("qwen-dual")
		fleet.SetUID("replacement-uid")
		fleet.SetResourceVersion("7")
		if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), fleet, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		dyn.ClearActions()
		body := `{"modelName":"qwen3-8b","operationId":"append-1","expectedUid":"original-uid","members":[{"name":"member-02","namespace":"models","release":"qwen-02"}]}`
		fleetTestError(t, do(srv.Handler(), "POST", "/api/inference-fleets/llm-route/qwen-dual/members", "admin", body), 409, "FleetChanged")
		stored, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), fleet.GetName(), metav1.GetOptions{})
		if err != nil || !reflect.DeepEqual(stored.Object, fleet.Object) {
			t.Fatalf("expectedUid mismatch mutated replacement fleet: %v", err)
		}
	})

	t.Run("accepts-matching-uid", func(t *testing.T) {
		srv, dyn := fleetCreateTestServer(t, nil)
		allowAppendMemberOperations(srv)
		fleet := fleetTestObject("qwen-dual")
		fleet.SetUID("approved-uid")
		fleet.SetResourceVersion("7")
		if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), fleet, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		body := `{"modelName":"qwen3-8b","operationId":"append-1","expectedUid":"approved-uid","members":[{"name":"member-02","namespace":"models","release":"qwen-02"}]}`
		res := do(srv.Handler(), "POST", "/api/inference-fleets/llm-route/qwen-dual/members", "admin", body)
		if res.Code != http.StatusOK {
			t.Fatalf("matching expectedUid failed: %d %s", res.Code, res.Body)
		}
	})

	t.Run("rejects-empty-expectedUid", func(t *testing.T) {
		srv, dyn := fleetTestServer(t, nil)
		body := `{"modelName":"qwen3-8b","operationId":"append-1","expectedUid":"   ","members":[{"name":"member-02","namespace":"models","release":"qwen-02"}]}`
		fleetTestError(t, do(srv.Handler(), "POST", "/api/inference-fleets/llm-route/qwen-dual/members", "admin", body), 400, "InvalidRequest")
		if len(dyn.Actions()) != 0 {
			t.Fatal("invalid expectedUid reached API")
		}
	})
}

func TestAppendCreatedNamespaceSupportsRetryAndSubsequentNameChecks(t *testing.T) {
	srv, dyn := fleetCreateTestServer(t, func(path string, body map[string]any) {
		if strings.HasSuffix(path, "/objects") {
			ref := body["objects"].([]any)[0].(map[string]any)["ref"].(map[string]any)
			ref["namespace"] = "qwen-dual"
		}
	})
	srv.cfg.InferenceFleets.MemberAccess = &config.MemberAccess{Automatic: true, Name: "fleetd", ServiceAccount: "fleetd", ServiceAccountNamespace: "console", ListAllNamespaceResources: true, NamespaceVerbs: []string{"patch", "delete"}}
	typed := kfake.NewClientset()
	typed.PrependReactor("create", "selfsubjectaccessreviews", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, &authv1.SelfSubjectAccessReview{Status: authv1.SubjectAccessReviewStatus{Allowed: true}}, nil
	})
	srv.kube.WithTyped(typed)
	dyn.PrependReactor("create", "namespaces", func(a ktesting.Action) (bool, runtime.Object, error) {
		obj := a.(ktesting.CreateAction).GetObject().(*unstructured.Unstructured)
		if obj.GetUID() == "" {
			obj.SetUID("append-created-ns-uid")
		}
		return false, nil, nil
	})
	// Existing Fleet without a same-named namespace or namespaceClaim.
	fleet := fleetTestObject("qwen-dual")
	fleet.SetResourceVersion("7")
	if _, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Create(t.Context(), fleet, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	h := srv.Handler()

	// 1) Initial prepare creates namespace qwen-dual with append-1 claim.
	prep1 := do(h, "POST", "/api/inference-fleets/prepare-namespace", "admin", `{"name":"qwen-dual","operationId":"append-1","appendToFleet":true}`)
	if prep1.Code != http.StatusOK {
		t.Fatalf("first append prepare failed: %d %s", prep1.Code, prep1.Body)
	}
	// 2) Retrying the SAME append operation succeeds instead of NamespaceConflict.
	prepRetry := do(h, "POST", "/api/inference-fleets/prepare-namespace", "admin", `{"name":"qwen-dual","operationId":"append-1","appendToFleet":true}`)
	if prepRetry.Code != http.StatusOK {
		t.Fatalf("retry append prepare failed: %d %s", prepRetry.Code, prepRetry.Body)
	}
	// 3) Another append operation cannot steal the uncommitted namespace.
	fleetTestError(t, do(h, "POST", "/api/inference-fleets/prepare-namespace", "admin", `{"name":"qwen-dual","operationId":"append-other","appendToFleet":true}`), 409, "NamespaceConflict")

	// 4) Committing append-1 persists the append-created namespace claim on the Fleet.
	appendBody := `{"modelName":"qwen3-8b","operationId":"append-1","expectedUid":"` + string(fleet.GetUID()) + `","members":[{"name":"member-02","namespace":"qwen-dual","release":"qwen-dual-02"}]}`
	pub := do(h, "POST", "/api/inference-fleets/llm-route/qwen-dual/members", "admin", appendBody)
	if pub.Code != http.StatusOK {
		t.Fatalf("append publish failed: %d %s", pub.Code, pub.Body)
	}
	stored, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), "qwen-dual", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	gotRecord := fleetCreationRecord(stored)
	if gotRecord == nil || gotRecord.NamespaceClaim == "" {
		t.Fatalf("expected append-created namespaceClaim to be recorded on Fleet, got %+v", gotRecord)
	}

	// 5) Subsequent name checks and follow-up appends recognize the persisted claim.
	check := do(h, "POST", "/api/inference-fleets/validate-name", "admin", `{"name":"qwen-dual"}`)
	if check.Code != http.StatusOK {
		t.Fatalf("subsequent validate-name failed: %d %s", check.Code, check.Body)
	}
	prep2 := do(h, "POST", "/api/inference-fleets/prepare-namespace", "admin", `{"name":"qwen-dual","operationId":"append-2","appendToFleet":true}`)
	if prep2.Code != http.StatusOK {
		t.Fatalf("subsequent append prepare failed: %d %s", prep2.Code, prep2.Body)
	}
}
