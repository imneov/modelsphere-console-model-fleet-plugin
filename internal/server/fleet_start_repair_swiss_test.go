package server

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
)

func TestFleetRestoreUsesEffectiveHistoricalHelmReplicas(t *testing.T) {
	for _, scenario := range []struct {
		name, archive, history, nextChart, wantAction string
		wantComposes                                  int32
	}{
		{"unchanged archive", "1", "1", "vllm", "rollback", 0},
		{"correct stale archive", "0", "1", "vllm", "apply", 1},
		{"reject changed chart", "0", "1", "sglang", "", 1},
		{"reject zero historical count on enabled member", "0", "0", "vllm", "", 0},
		{"reject malformed historical count", "0", "-1", "vllm", "", 0},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			t.Setenv("FLEET_REPAIR_FIXTURE_KEY", "fixture")
			member := fleetMemberInput{Namespace: "models", Release: "example"}
			plan := func(hash string, count json.Number, chart string) map[string]any {
				form := gpuAffinity(gpuTerm(gpuExpression("In", "H100")))
				form["replicaCount"] = count
				form["engineSetting"] = "kept"
				return map[string]any{
					"hash":    hash,
					"release": map[string]any{"namespace": "models", "name": "example"},
					"source":  map[string]any{"model": "test", "version": "1", "variant": "base"},
					"chart":   map[string]any{"name": chart, "version": "1"},
					"layers": map[string]any{"form": form,
						"edit": map[string]any{"replicaCount": count, "editSetting": "kept"}},
				}
			}
			var composed atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.Method + " " + r.URL.Path {
				case "GET /api/cluster":
					json.NewEncoder(w).Encode(map[string]any{"allowDeploy": true})
				case "GET /api/releases/models/example/revisions/3/plan":
					json.NewEncoder(w).Encode(plan("back", json.Number(scenario.archive), "vllm"))
				case "GET /api/releases/models/example/revisions/3/values":
					json.NewEncoder(w).Encode(map[string]any{"namespace": "models", "release": "example", "revision": 3,
						"all": "replicaCount: " + scenario.history + "\n", "supplied": "replicaCount: 0\n"})
				case "POST /api/plans":
					composed.Add(1)
					var body struct {
						Overrides    map[string]any
						EditsYAML    string
						Version      string
						ChartVersion string
						FromRelease  string
						Namespace    string
					}
					if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
						t.Error(err)
					}
					var edit map[string]any
					if err := json.Unmarshal([]byte(body.EditsYAML), &edit); err != nil {
						t.Error(err)
					}
					if body.Overrides["replicaCount"] != float64(1) || body.Overrides["engineSetting"] != "kept" ||
						edit["replicaCount"] != float64(1) || edit["editSetting"] != "kept" {
						t.Errorf("did not preserve form/edit overrides %v %v", body.Overrides, edit)
					}
					if body.Version != "1" || body.ChartVersion != "1" || body.FromRelease != member.Release || body.Namespace != member.Namespace {
						t.Errorf("did not pin the original deployment: %+v", body)
					}
					mergeFleetValueMap(body.Overrides, gpuAffinity(gpuTerm(gpuExpression("In", "H100", "H800"))))
					next := plan("corrected", "1", scenario.nextChart)
					next["layers"] = map[string]any{"form": body.Overrides, "edit": edit}
					json.NewEncoder(w).Encode(next)
				default:
					t.Errorf("unexpected Swiss mutation %s %s", r.Method, r.URL.Path)
					http.NotFound(w, r)
				}
			}))
			defer upstream.Close()
			server := New(&config.Config{Backends: []config.Backend{{Name: "swiss", URL: upstream.URL + "/api", APIKeyEnv: "FLEET_REPAIR_FIXTURE_KEY"}}}, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
			client, err := server.newFleetShutdownSwiss(t.Context(), "swiss", cluster.NewKubeFrom(shutdownSwissTestKube()))
			if err != nil {
				t.Fatal(err)
			}
			target, err := client.prepareRestore(t.Context(), member, &fleetShutdownMemberState{Backend: "helm", StartRevision: 3, StartPlan: "back"}, true)
			if got := composed.Load(); got != scenario.wantComposes {
				t.Fatalf("unexpected number of composes %d", got)
			}
			if scenario.wantAction == "" {
				if err == nil {
					t.Fatalf("expected rejection; got %+v", target)
				}
				return
			}
			if err != nil || target.Action != scenario.wantAction || target.EngineReplicas != 1 {
				t.Fatalf("target = %+v; error = %v", target, err)
			}
		})
	}
}
