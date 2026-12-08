package server

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"

	"github.com/modelsphere/console-inference-fleets/internal/config"
)

type seenRequest struct {
	method, path string
	header       http.Header
}

func newTestServer(cfg *config.Config) *Server {
	cfg.TrustConsoleProxy = true
	return New(cfg, nil, slog.Default())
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
