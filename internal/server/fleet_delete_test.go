package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/storage/driver"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

const fleetDeletionPath = "/api/inference-fleets/llm-route/qwen-dual/deletion"
const fleetDeletionBody = `{"uid":"uid-qwen-dual","generation":1,"confirmName":"qwen-dual"}`

type deletionFixture struct {
	s            *Server
	dyn          *dynamicfake.FakeDynamicClient
	handler      *fleetTestHandler
	token        string
	deletes      int
	fail         bool
	exists       bool
	revision     int
	typed        *k8sfake.Clientset
	backend      string
	uid          string
	uninstalling bool
}

func newDeletionFixture(t *testing.T) *deletionFixture {
	t.Helper()
	t.Setenv("POD_NAMESPACE", "console-system")
	t.Setenv("FLEET_DELETE_TEST_KEY", "server-delete-key")
	fleet := fleetTestObject("qwen-dual")
	fleet.SetResourceVersion("1")
	fleet.SetAnnotations(map[string]string{fleetCreationAnnotation: `{"request":{"name":"qwen-dual","modelName":"qwen3-8b","members":[{"name":"h800","namespace":"models","release":"qwen"}]}}`})
	if err := unstructured.SetNestedSlice(fleet.Object, []any{map[string]any{"name": "h800", "backend": map[string]any{"modelRouteRef": "models/qwen"}}}, "spec", "members"); err != nil {
		t.Fatal(err)
	}
	system := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Namespace", "metadata": map[string]any{"name": "kube-system", "uid": "target-uid"}}}
	route := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "routing.modelsphere.dev/v1alpha1", "kind": "ModelRoute", "metadata": map[string]any{"name": "qwen", "namespace": "models", "uid": "route-uid"}}}
	pod := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Pod", "metadata": map[string]any{"name": "qwen-pod", "namespace": "models", "labels": map[string]any{"app": "qwen-vllm"}}}}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		cluster.ModelFleetsGVR: "ModelFleetList", fleetShutdownConfigMaps: "ConfigMapList", shutdownDeploymentsGVR: "DeploymentList", shutdownPodsGVR: "PodList",
	}, fleet, system, route, pod, shutdownSwissTestDeployment("qwen", map[string]any{"app": "qwen-vllm"}, 1), shutdownSwissTestDeployment("qwen-cart", map[string]any{"app.kubernetes.io/instance": "qwen", "app.kubernetes.io/name": "cart"}, 2))
	dyn.PrependReactor("create", "configmaps", func(action k8stesting.Action) (bool, runtime.Object, error) {
		obj := action.(k8stesting.CreateAction).GetObject().(*unstructured.Unstructured)
		obj.SetUID("record-uid")
		obj.SetResourceVersion("1")
		return false, nil, nil
	})
	f := &deletionFixture{dyn: dyn, typed: k8sfake.NewSimpleClientset(), exists: true, revision: 1, backend: "helm"}
	f.storeRelease(t, "ConfigMap")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer server-delete-key" || r.Header.Get("Cookie") != "" {
			t.Error("invalid Swiss identity")
		}
		write := func(v any) { _ = json.NewEncoder(w).Encode(v) }
		switch r.URL.Path {
		case "/api/cluster":
			write(map[string]any{"clusterUID": "target-uid", "allowDeploy": true})
		case "/api/releases/models/qwen/status":
			phase, rev, model := "applied", f.revision, "qwen3-8b"
			if f.uninstalling {
				phase, rev, model = "uninstalling", 0, ""
			}
			write(map[string]any{"exists": f.exists, "uid": f.uid, "release": "qwen", "namespace": "models", "revision": rev, "backend": f.backend, "model": model, "helmStatus": "deployed", "planStatus": map[string]any{"phase": phase}})
		case "/api/releases/models/qwen/plan":
			write(shutdownWorkerTestPlan(false))
		case "/api/releases/models/qwen/objects":
			fmt.Fprint(w, `{"objects":[{"ref":{"apiVersion":"routing.modelsphere.dev/v1alpha1","kind":"ModelRoute","name":"qwen","namespace":"models"},"live":{"spec":{"nginx":{}}}}]}`)
		case "/api/releases/models/qwen":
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
			_ = dyn.Resource(shutdownModelRoutesGVR).Namespace("models").Delete(t.Context(), "qwen", metav1.DeleteOptions{})
			_ = dyn.Resource(shutdownDeploymentsGVR).Namespace("models").Delete(t.Context(), "qwen", metav1.DeleteOptions{})
			_ = dyn.Resource(shutdownDeploymentsGVR).Namespace("models").Delete(t.Context(), "qwen-cart", metav1.DeleteOptions{})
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
	f.s, f.handler = s, testHandler(s)
	f.token = "admin"
	return f
}

const deletionReleaseSecret = "sh.helm.release.v1.qwen.v1"

func (f *deletionFixture) storeRelease(t *testing.T, kind string) {
	t.Helper()
	secrets := f.typed.CoreV1().Secrets("models")
	storage := driver.NewSecrets(secrets)
	r := &release.Release{
		Name: "qwen", Namespace: "models", Version: 1, Info: &release.Info{Status: release.StatusDeployed},
		Manifest: "apiVersion: v1\nkind: " + kind + "\nmetadata:\n  name: qwen",
	}
	err := storage.Create(deletionReleaseSecret, r)
	if errors.Is(err, driver.ErrReleaseExists) {
		err = storage.Update(deletionReleaseSecret, r)
	}
	if err != nil {
		t.Fatal(err)
	}
	secret, err := secrets.Get(t.Context(), deletionReleaseSecret, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	secret.UID = "helm-uid"
	if _, err := secrets.Update(t.Context(), secret, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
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

func TestFleetDeletionPreflightAndIdentity(t *testing.T) {
	for _, kind := range []string{"storage", "shared", "revision"} {
		t.Run(kind, func(t *testing.T) {
			f := newDeletionFixture(t)
			f.submit(t)
			switch kind {
			case "storage":
				f.storeRelease(t, "PersistentVolumeClaim")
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

func TestFleetDeletionRequiresConfirmationAndPermission(t *testing.T) {
	f := newDeletionFixture(t)
	resp := do(f.handler, "DELETE", fleetDeletionPath, f.token, strings.ReplaceAll(fleetDeletionBody, `"confirmName":"qwen-dual"`, `"confirmName":"wrong"`))
	if resp.Code != 400 {
		t.Fatalf("confirmation: %d", resp.Code)
	}
	grantFleetVerbs(t, f.handler, "get", "update")
	for _, verb := range []string{"get", "create", "delete"} {
		grantBackend(t, f.handler, "bob", verb)
	}
	bob := "bob"
	if resp := do(f.handler, "DELETE", fleetDeletionPath, bob, fleetDeletionBody); resp.Code != 403 {
		t.Fatalf("missing deletion permission: %d %s", resp.Code, resp.Body.String())
	}
	f.s.fleetDeletionEnabled = false
	if resp := do(f.handler, "DELETE", fleetDeletionPath, f.token, fleetDeletionBody); resp.Code != 503 {
		t.Fatalf("disabled deletion: %d", resp.Code)
	}
	if f.deletes != 0 {
		t.Fatal("unauthorized uninstall")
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

func TestFleetDeletionUnreadableReleaseBlocksBeforeWithdrawal(t *testing.T) {
	for _, failure := range []string{"Forbidden", "NotFound", "invalid Helm release encoding"} {
		t.Run(failure, func(t *testing.T) {
			f := newDeletionFixture(t)
			secrets := f.typed.CoreV1().Secrets("models")
			switch failure {
			case "NotFound":
				if err := secrets.Delete(t.Context(), deletionReleaseSecret, metav1.DeleteOptions{}); err != nil {
					t.Fatal(err)
				}
			case "Forbidden":
				f.typed.PrependReactor("get", "secrets", func(action k8stesting.Action) (bool, runtime.Object, error) {
					return true, nil, apierrors.NewForbidden(corev1.Resource("secrets"), deletionReleaseSecret, errors.New("denied"))
				})
			default:
				secret, err := secrets.Get(t.Context(), deletionReleaseSecret, metav1.GetOptions{})
				if err != nil {
					t.Fatal(err)
				}
				secret.Data["release"] = []byte("private-value!!")
				if _, err := secrets.Update(t.Context(), secret, metav1.UpdateOptions{}); err != nil {
					t.Fatal(err)
				}
			}
			f.submit(t)
			f.step(t, shutdownBlocked)
			obj, err := f.s.kube.GetModelFleet(t.Context(), fleetTestNamespace, "qwen-dual")
			msg := f.record(t).Operation.Message
			if err != nil || fleetMembersDisabled(obj) || f.deletes != 0 || !strings.Contains(msg, failure) || strings.Contains(msg, "private-value") {
				t.Fatalf("unexpected preflight result: %s (error %v)", msg, err)
			}
		})
	}
}

func TestFleetDeletionRejectsReplacedHelmSecret(t *testing.T) {
	f := newDeletionFixture(t)
	f.submit(t)
	f.withdraw(t)
	secrets := f.typed.CoreV1().Secrets("models")
	secret, err := secrets.Get(t.Context(), deletionReleaseSecret, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	secret.UID = "replacement"
	if _, err := secrets.Update(t.Context(), secret, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	f.step(t, shutdownBlocked)
	if f.deletes != 0 || !strings.Contains(f.record(t).Operation.Message, "Secret was replaced") {
		t.Fatal("accepted another Helm installation with the same name and revision")
	}
}

func TestFleetDeletionResumesOlderRecordWithoutHelmSecretUID(t *testing.T) {
	f := newDeletionFixture(t)
	f.submit(t)
	f.withdraw(t)
	record := f.record(t)
	op := record.Operation.copy()
	op.MemberStates[0].HelmSecretUID = ""
	if _, err := f.s.fleetShutdown.update(t.Context(), record, op); err != nil {
		t.Fatal(err)
	}
	f.step(t, deletionUninstalling)
	if f.deletes != 1 || f.record(t).Operation.MemberStates[0].HelmSecretUID != "helm-uid" {
		t.Fatal("older operation did not verify the release Secret before uninstall")
	}
}

func TestFleetDeletionRechecksInstalledManifestsBeforeUninstall(t *testing.T) {
	f := newDeletionFixture(t)
	f.submit(t)
	f.withdraw(t)
	f.storeRelease(t, "PersistentVolumeClaim")
	f.step(t, shutdownBlocked)
	if f.deletes != 0 {
		t.Fatal("uninstalled after the preflight became unsafe")
	}
}
