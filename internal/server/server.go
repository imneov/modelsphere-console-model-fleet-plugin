package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
)

type Server struct {
	cfg                  *config.Config
	kube                 *cluster.Kube
	log                  *slog.Logger
	fleetKubes           map[string]func() (*cluster.Kube, error)
	fleetShutdown        *fleetShutdownStore
	fleetDeletionEnabled bool
	checkAccess          func(*http.Request, string, string, string) (bool, error)
}

func New(cfg *config.Config, kube *cluster.Kube, log *slog.Logger) *Server {
	s := &Server{cfg: cfg, kube: kube, log: log, fleetKubes: configuredFleetKubes(cfg)}
	s.checkAccess = consoleAccessReviewer(cfg.ConsoleURL)
	if cfg.Operations.Shutdown || cfg.Operations.Delete {
		s.fleetShutdown = newFleetShutdownStore(kube, cfg.Operations.Namespace, cfg.Operations.Owner)
		s.fleetDeletionEnabled = cfg.Operations.Delete
	}
	return s
}

func (s *Server) Handler() http.Handler {
	api := http.NewServeMux()
	s.mountInferenceFleets(api)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
		if s.kube == nil || (s.cfg.Operations.Shutdown || s.cfg.Operations.Delete) && s.fleetShutdown == nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	mux.Handle("/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		users := r.Header.Values("X-Remote-User")
		if len(users) != 1 || strings.TrimSpace(users[0]) == "" {
			writeFleetError(w, fleetFailure(http.StatusUnauthorized, "Unauthenticated", "Console user identity is required"))
			return
		}
		id := &identity{Name: strings.TrimSpace(users[0]), Groups: r.Header.Values("X-Remote-Group")}
		api.ServeHTTP(w, r.WithContext(withIdentity(r.Context(), id)))
	}))
	return mux
}

func (s *Server) RunWorker(ctx context.Context) {
	if s.fleetShutdown != nil {
		s.runFleetShutdowns(ctx)
	}
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	encoder := json.NewEncoder(w)
	encoder.SetIndent("", "  ")
	_ = encoder.Encode(value)
}
