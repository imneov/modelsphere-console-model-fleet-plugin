package server

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/config"
)

func TestHandleRequestMetricsUnavailableWithoutPrometheus(t *testing.T) {
	srv := New(&config.Config{
		TrustConsoleProxy: true,
		InferenceFleets:   &config.InferenceFleets{Namespace: "llm-route"},
	}, nil, slog.Default())

	req := httptest.NewRequest(http.MethodGet, fleetOAPIPrefix+"/request-metrics", nil)
	req.Header.Set("X-Remote-User", "alice")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body.String())
	}
	var got requestMetricsResponse
	if err := json.NewDecoder(rec.Body).Decode(&got); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if got.Available || len(got.Buckets) != 0 {
		t.Fatalf("got %+v, want available=false and empty buckets", got)
	}
}

func TestHandleRequestMetricsQueriesPrometheusAndZeroFills(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Hour)
	hitHour := now.Add(-2 * time.Hour).Unix()

	prom := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/query_range" {
			http.NotFound(w, r)
			return
		}
		q := r.URL.Query().Get("query")
		val := "42.4"
		if strings.Contains(q, "openresty_rejected_total") {
			val = "3.0"
		} else if !strings.Contains(q, `label_replace({__name__=~"ai_backend_router_model_.*_result_served_requests_total"}, "metric_name", "$1", "__name__", "(.*)")[1h:1m]`) {
			t.Errorf("success query must preserve __name__ via label_replace before increase(), got %q", q)
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"status":"success","data":{"result":[{"metric":{},"values":[[%d,%q]]}]}}`, hitHour, val)
	}))
	defer prom.Close()

	srv := New(&config.Config{
		TrustConsoleProxy: true,
		InferenceFleets:   &config.InferenceFleets{Namespace: "llm-route"},
		Prometheus:        config.Prometheus{URL: prom.URL},
	}, nil, slog.Default())

	req := httptest.NewRequest(http.MethodGet, fleetOAPIPrefix+"/request-metrics", nil)
	req.Header.Set("X-Remote-User", "alice")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body.String())
	}
	var got requestMetricsResponse
	if err := json.NewDecoder(rec.Body).Decode(&got); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !got.Available {
		t.Fatalf("available = false, want true")
	}
	if len(got.Buckets) != requestMetricsHours {
		t.Fatalf("len(buckets) = %d, want %d", len(got.Buckets), requestMetricsHours)
	}
	if got.Totals == nil || got.Totals.Succeeded != 42 || got.Totals.Failed != 3 || got.Totals.Total != 45 {
		t.Fatalf("totals = %+v, want {Total:45 Succeeded:42 Failed:3}", got.Totals)
	}
}
