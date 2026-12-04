package server

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
)

func TestInferenceFleetSwissClientUsesBackendIdentity(t *testing.T) {
	for _, tc := range []struct {
		name, backendKey, authorization, wantAuthorization string
	}{
		{"backend credential", "swiss-key", "Bearer caller-header", "Bearer swiss-key"},
		{"caller bearer is not forwarded", "", "Bearer caller-header", ""},
		{"caller cookie is not forwarded", "", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("CONSOLE_FLEET_TEST_SWISS_KEY", tc.backendKey)
			seen := make(chan seenRequest, 1)
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				seen <- seenRequest{method: r.Method, path: r.URL.Path, header: r.Header.Clone()}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"allowDeploy":true}`))
			}))
			t.Cleanup(upstream.Close)
			backend := config.Backend{Name: "swiss", Prefix: "/api/deploy", URL: upstream.URL + "/swiss/api"}
			if tc.backendKey != "" {
				backend.APIKeyEnv = "CONSOLE_FLEET_TEST_SWISS_KEY"
			}
			cfg := &config.Config{
				InferenceFleets: &config.InferenceFleets{Namespace: fleetTestNamespace, SwissBackend: "swiss"},
				Backends:        []config.Backend{backend},
			}
			srv, _ := fleetTestServer(t, cfg)
			caller := httptest.NewRequest(http.MethodPost, "/api/inference-fleets", nil)
			caller.Header.Set("Authorization", tc.authorization)
			caller.Header.Set("X-Remote-User", "admin")
			caller.Header.Set("X-Remote-Group", "system:masters")
			caller.Header.Set("X-Remote-Extra-Scope", "all")
			caller.AddCookie(&http.Cookie{Name: "token", Value: "caller-cookie"})
			caller.AddCookie(&http.Cookie{Name: "private", Value: "browser-only"})
			caller = caller.WithContext(withIdentity(caller.Context(), &identity{Name: "bob", Groups: []string{"system:authenticated", "fleet-builders"}}))
			client, err := srv.newFleetSwissClient(t.Context(), caller, cfg.InferenceFleets)
			if err != nil {
				t.Fatal(err)
			}
			var result struct {
				AllowDeploy bool `json:"allowDeploy"`
			}
			if err := client.get(t.Context(), "cluster", &result); err != nil {
				t.Fatal(err)
			}
			if !result.AllowDeploy {
				t.Fatal("Swiss response was not decoded")
			}
			got := <-seen
			if got.method != http.MethodGet || got.path != "/swiss/api/cluster" {
				t.Fatalf("Swiss request did not use the configured backend: %+v", got)
			}
			if got.header.Get("Authorization") != tc.wantAuthorization {
				t.Fatalf("Authorization = %q, want %q", got.header.Get("Authorization"), tc.wantAuthorization)
			}
			if got.header.Get("X-Remote-User") != "bob" || !slices.Equal(got.header.Values("X-Remote-Group"), []string{"system:authenticated", "fleet-builders"}) || got.header.Get("X-Remote-Extra-Scope") != "" {
				t.Fatalf("Swiss received an untrusted identity: %v", got.header)
			}
			if got.header.Get("Cookie") != "" {
				t.Fatalf("Swiss received browser cookies: %q", got.header.Get("Cookie"))
			}
		})
	}
}

func TestInferenceFleetSwissClientRejectsRedirects(t *testing.T) {
	for _, status := range []int{http.StatusFound, http.StatusTemporaryRedirect} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			t.Setenv("CONSOLE_FLEET_TEST_SWISS_KEY", "swiss-key")
			var redirected atomic.Int32
			destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				redirected.Add(1)
				_, _ = w.Write([]byte(`{}`))
			}))
			t.Cleanup(destination.Close)
			seen := make(chan http.Header, 1)
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				seen <- r.Header.Clone()
				http.Redirect(w, r, destination.URL+"/stolen", status)
			}))
			t.Cleanup(upstream.Close)
			cfg := &config.Config{
				InferenceFleets: &config.InferenceFleets{Namespace: fleetTestNamespace, SwissBackend: "swiss"},
				Backends:        []config.Backend{{Name: "swiss", Prefix: "/api/deploy", URL: upstream.URL + "/api", APIKeyEnv: "CONSOLE_FLEET_TEST_SWISS_KEY"}},
			}
			srv, _ := fleetTestServer(t, cfg)
			caller := httptest.NewRequest(http.MethodPost, "/api/inference-fleets", nil)
			client, err := srv.newFleetSwissClient(t.Context(), caller, cfg.InferenceFleets)
			if err != nil {
				t.Fatal(err)
			}
			err = client.get(t.Context(), "cluster", new(any))
			var failure *fleetError
			if !errors.As(err, &failure) || failure.Status != http.StatusBadGateway || failure.Code != "UpstreamError" {
				t.Fatalf("redirect error = %v, want 502 UpstreamError", err)
			}
			if got := (<-seen).Get("Authorization"); got != "Bearer swiss-key" {
				t.Fatalf("original backend Authorization = %q", got)
			}
			if got := redirected.Load(); got != 0 {
				t.Fatalf("redirect destination received %d requests", got)
			}
		})
	}
}

func TestInferenceFleetSwissGatewayDistinguishesEmptyConsumers(t *testing.T) {
	for _, tc := range []struct {
		name      string
		consumers []string
	}{
		{name: "not configured"},
		{name: "explicit deny all", consumers: []string{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var swissCalls atomic.Int32
			srv, dyn := fleetCreateTestServer(t, func(string, map[string]any) { swissCalls.Add(1) })
			srv.cfg.InferenceFleets.Gateway.AuthConsumers = tc.consumers
			h := testHandler(srv)
			token := "admin"
			response := do(h, http.MethodPost, "/api/inference-fleets", token, fleetTestRequest())
			if tc.consumers == nil {
				fleetTestError(t, response, http.StatusServiceUnavailable, "FleetUnavailable")
				if swissCalls.Load() != 0 {
					t.Fatal("incomplete gateway configuration queried Swiss")
				}
				for _, action := range dyn.Actions() {
					if action.GetVerb() == "create" {
						t.Fatal("incomplete gateway configuration created a Fleet")
					}
				}
				return
			}
			if response.Code != http.StatusCreated {
				t.Fatalf("explicit empty consumers: %d %s", response.Code, response.Body.String())
			}
			stored, err := dyn.Resource(cluster.ModelFleetsGVR).Namespace(fleetTestNamespace).Get(t.Context(), "qwen-dual", metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			consumers, found, err := unstructured.NestedSlice(stored.Object, "spec", "gateway", "authConsumers")
			if err != nil || !found || consumers == nil || len(consumers) != 0 {
				t.Fatalf("stored authConsumers = %#v, found %v, err %v", consumers, found, err)
			}
			if strings.Contains(response.Body.String(), "authConsumers") {
				t.Fatal("Fleet view exposed gateway authorization configuration")
			}
		})
	}
}
