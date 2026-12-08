package server

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/modelsphere/console-inference-fleets/internal/config"
)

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
