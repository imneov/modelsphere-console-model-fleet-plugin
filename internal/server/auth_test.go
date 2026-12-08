package server

import (
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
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

func TestFleetCreationUsesTrustedProxyAndPlatformIAM(t *testing.T) {
	role := iamTestObject("IAMRole", "builder", "platform", "global", map[string]any{
		"rules": []any{
			map[string]any{"apiGroups": []any{iamGroup}, "resources": []any{"modelfleets"}, "verbs": []any{"create"}},
			map[string]any{"apiGroups": []any{iamGroup}, "resources": []any{"modelfleets"}, "resourceNames": []any{"qwen-dual"}, "verbs": []any{"get", "list"}},
			map[string]any{"apiGroups": []any{iamGroup}, "resources": []any{"backends"}, "resourceNames": []any{"swiss"}, "verbs": []any{"get"}},
		},
	})
	binding := func(name, scope, scopeValue, subjectKind, subjectName string) *unstructured.Unstructured {
		return iamTestObject("IAMRoleBinding", name, scope, scopeValue, map[string]any{
			"subjects": []any{map[string]any{"kind": subjectKind, "name": subjectName}},
			"roleRef":  map[string]any{"kind": "IAMRole", "name": "builder"},
		})
	}
	other := fleetTestObject("other")
	if err := unstructured.SetNestedField(other.Object, "other-model", "spec", "modelName"); err != nil {
		t.Fatal(err)
	}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		cluster.ModelFleetsGVR: "ModelFleetList", iamRoleBindings: "IAMRoleBindingList", iamRoles: "IAMRoleList",
	}, role, other,
		binding("builder-group", "platform", "global", "Group", "fleet-builders"),
		binding("namespace-admin", "namespace", fleetTestNamespace, "User", "namespace-admin"))
	swiss := fleetSwissFixture(t, nil)
	cfg := &config.Config{
		TrustConsoleProxy: true,
		InferenceFleets: &config.InferenceFleets{
			Namespace: fleetTestNamespace, SwissBackend: "swiss",
			Gateway: config.FleetGateway{Namespace: "higress-system", AuthConsumers: []string{"ops"}, UpstreamAuthSecretRef: "llm-route/keys:keys"},
		},
		Backends: []config.Backend{{Name: "swiss", Prefix: "/api/deploy", URL: swiss.URL + "/api"}},
	}
	s := New(cfg, cluster.NewKubeFrom(dyn), slog.Default())
	h := s.Handler()
	for _, test := range []struct {
		user, group string
		want        int
	}{
		{"", "fleet-builders", http.StatusUnauthorized},
		{"namespace-admin", "", http.StatusForbidden},
		{"builder", "", http.StatusForbidden},
		{"constructor", "fleet-builders", http.StatusCreated},
	} {
		request := httptest.NewRequest(http.MethodPost, "/api/inference-fleets/", strings.NewReader(fleetTestRequest()))
		request.Header.Set("X-Remote-User", test.user)
		request.Header.Set("X-Remote-Group", test.group)
		response := httptest.NewRecorder()
		h.ServeHTTP(response, request)
		if response.Code != test.want {
			t.Fatalf("user %q: status %d, want %d: %s", test.user, response.Code, test.want, response.Body)
		}
	}
	fleet, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), "qwen-dual", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if got := fleet.GetAnnotations()[fleetCreatorAnnotation]; got != "constructor" {
		t.Fatalf("created-by = %q, want constructor", got)
	}
	for _, test := range []struct {
		path string
		want int
	}{
		{"/api/inference-fleets/llm-route/qwen-dual", http.StatusOK},
		{"/api/inference-fleets/llm-route/other", http.StatusForbidden},
		{"/api/inference-fleets", http.StatusForbidden},
		{"/api/inference-fleets/", http.StatusForbidden},
	} {
		request := httptest.NewRequest(http.MethodGet, test.path, nil)
		request.Header.Set("X-Remote-User", "constructor")
		request.Header.Set("X-Remote-Group", "fleet-builders")
		response := httptest.NewRecorder()
		h.ServeHTTP(response, request)
		if response.Code != test.want {
			t.Fatalf("GET %s: status %d, want %d: %s", test.path, response.Code, test.want, response.Body)
		}
	}
	for _, path := range []string{"shutdown", "startup", "withdraw", "deletion"} {
		response := do(h, http.MethodPost, "/api/inference-fleets/llm-route/qwen-dual/"+path, "builder", "{}")
		if response.Code != http.StatusMethodNotAllowed {
			t.Fatalf("legacy POST %s returned %d, want 405", path, response.Code)
		}
	}
	dyn.PrependReactor("list", "iamrolebindings", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("IAM unavailable")
	})
	fleetTestError(t, do(h, http.MethodGet, "/api/inference-fleets/", "constructor", ""), http.StatusBadGateway, "AuthorizationUnavailable")
}

func TestFleetRejectsIdentityHeadersUnlessProxyTrustIsEnabled(t *testing.T) {
	for _, trusted := range []bool{false, true} {
		s := New(&config.Config{TrustConsoleProxy: trusted}, nil, slog.Default())
		request := httptest.NewRequest(http.MethodGet, "/api/inference-fleets/", nil)
		request.Header.Add("X-Remote-User", "alice")
		if trusted {
			request.Header.Add("X-Remote-User", "bob")
		}
		request.Header.Set("X-Remote-Group", "system:masters")
		response := httptest.NewRecorder()
		s.Handler().ServeHTTP(response, request)
		fleetTestError(t, response, http.StatusUnauthorized, "Unauthenticated")
	}
}

func iamTestObject(kind, name, scope, scopeValue string, spec map[string]any) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": iamGroup + "/v1alpha1",
		"kind":       kind,
		"metadata": map[string]any{
			"name": name, "labels": map[string]any{platformScopeLabel: scope, platformValueLabel: scopeValue},
		},
		"spec": spec,
	}}
}
