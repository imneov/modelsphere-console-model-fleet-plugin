package server

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/modelsphere/console-inference-fleets/internal/config"
)

type seenRequest struct {
	method, path string
	header       http.Header
}

type testAccessKey struct{}

type fleetTestHandler struct {
	http.Handler
	roles map[string]map[accessReview]bool
}

func newTestServer(cfg *config.Config) *Server {
	cfg.TrustConsoleProxy = true
	s := New(cfg, nil, slog.Default())
	s.checkAccess = func(r *http.Request, verb, resource, name string) (bool, error) {
		user := identityFrom(r.Context()).Name
		if user == "admin" {
			return true, nil
		}
		roles, _ := r.Context().Value(testAccessKey{}).(map[string]map[accessReview]bool)
		return roles[user][accessReview{Verb: verb, Resource: resource, Name: name}] ||
			roles[user][accessReview{Verb: verb, Resource: resource}], nil
	}
	return s
}

func testHandler(s *Server) *fleetTestHandler {
	return &fleetTestHandler{Handler: s.Handler(), roles: make(map[string]map[accessReview]bool)}
}

func (h *fleetTestHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.Handler.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), testAccessKey{}, h.roles)))
}

func (h *fleetTestHandler) grant(user, resource, name string, verbs ...string) {
	if h.roles[user] == nil {
		h.roles[user] = make(map[accessReview]bool)
	}
	for _, verb := range verbs {
		h.roles[user][accessReview{Verb: verb, Resource: resource, Name: name}] = true
	}
}

func grantFleetVerbs(t *testing.T, h *fleetTestHandler, verbs ...string) {
	t.Helper()
	h.grant("bob", "modelfleets", "", verbs...)
}

func grantBackend(t *testing.T, h *fleetTestHandler, user, verb string) {
	t.Helper()
	h.grant(user, backendResource, "swiss", verb)
}

func grantBackendFor(h *fleetTestHandler, user, name string, verbs ...string) {
	h.grant(user, backendResource, name, verbs...)
}

func do(h http.Handler, method, path, user, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if user != "" {
		r.Header.Set("X-Remote-User", user)
		r.Header.Set("Authorization", "Bearer "+user)
	}
	response := httptest.NewRecorder()
	h.ServeHTTP(response, r)
	return response
}
