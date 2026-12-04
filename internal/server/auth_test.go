package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
)

func TestFleetCreationUsesConsoleSessionAndPersistsCreator(t *testing.T) {
	console := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/iam/self-access-review" || r.Header.Get("Authorization") != "Bearer builder-session" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var review accessReview
		if err := json.NewDecoder(r.Body).Decode(&review); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		allowed := review == (accessReview{Verb: "create", Resource: "modelfleets"}) ||
			review == (accessReview{Verb: "get", Resource: "backends", Name: "swiss"})
		writeJSON(w, http.StatusOK, map[string]any{"username": "builder", "allowed": allowed})
	}))
	defer console.Close()
	s, dyn := fleetCreateTestServer(t, nil)
	s.checkAccess = consoleAccessReviewer(console.URL)
	h := s.Handler()
	for _, test := range []struct {
		user, token string
		want        int
	}{
		{"", "builder-session", http.StatusUnauthorized},
		{"admin", "builder-session", http.StatusUnauthorized},
		{"builder", "bad-session", http.StatusUnauthorized},
		{"builder", "builder-session", http.StatusCreated},
	} {
		request := httptest.NewRequest(http.MethodPost, "/api/inference-fleets/", strings.NewReader(fleetTestRequest()))
		request.Header.Set("X-Remote-User", test.user)
		request.Header.Set("Authorization", "Bearer "+test.token)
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
	if got := fleet.GetAnnotations()[fleetCreatorAnnotation]; got != "builder" {
		t.Fatalf("created-by = %q, want builder", got)
	}
	for _, path := range []string{"shutdown", "startup", "withdraw", "deletion"} {
		response := do(h, http.MethodPost, "/api/inference-fleets/llm-route/qwen-dual/"+path, "builder", "{}")
		if response.Code != http.StatusMethodNotAllowed {
			t.Fatalf("legacy POST %s returned %d, want 405", path, response.Code)
		}
	}
}
