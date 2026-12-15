package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"k8s.io/apimachinery/pkg/util/validation"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
)

const fleetTargetsPath = "/api/inference-fleets/targets"

type fleetScope struct {
	id, label  string
	config     config.InferenceFleets
	additional bool
	explicit   bool
	protected  []string
}

func configuredFleetKubes(cfg *config.Config) map[string]func() (*cluster.Kube, error) {
	clients := make(map[string]func() (*cluster.Kube, error))
	if cfg.InferenceFleets != nil {
		for _, target := range cfg.InferenceFleets.Targets {
			clients[target.ID] = sync.OnceValues(func() (*cluster.Kube, error) {
				return cluster.NewKube(target.Kubeconfig, target.Context)
			})
		}
	}
	return clients
}

func (s *Server) fleetScopes() []fleetScope {
	cfg := s.cfg.InferenceFleets
	if cfg == nil || len(validation.IsDNS1123Label(cfg.Namespace)) != 0 {
		return nil
	}
	defaultID := cfg.DefaultTargetID()
	protected := []string{s.cfg.ConsoleNamespace, s.cfg.Operations.Namespace}
	scopes := []fleetScope{{id: defaultID, label: defaultID, config: *cfg, protected: protected}}
	for _, target := range cfg.Targets {
		label := target.Label
		if label == "" {
			label = target.ID
		}
		scopes = append(scopes, fleetScope{
			id: target.ID, label: label, additional: true, protected: protected,
			config: config.InferenceFleets{Namespace: target.Namespace, SwissBackend: target.SwissBackend, Gateway: target.Gateway, MemberAccess: target.MemberAccess},
		})
	}
	return scopes
}

func (s *Server) fleetScope(id string) (fleetScope, error) {
	scopes := s.fleetScopes()
	if len(scopes) == 0 {
		return fleetScope{}, fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "inference fleets need a configured namespace and Kubernetes connection")
	}
	if id == "" {
		return scopes[0], nil
	}
	for _, scope := range scopes {
		if scope.id == id {
			scope.explicit = true
			return scope, nil
		}
	}
	return fleetScope{}, fleetFailure(http.StatusNotFound, "FleetTargetNotFound", "inference fleet target not found")
}

func (s *Server) fleetKube(scope fleetScope) (*cluster.Kube, error) {
	kube := s.kube
	if scope.additional {
		load := s.fleetKubes[scope.id]
		if load == nil {
			return nil, fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "target Kubernetes connection is not configured")
		}
		var err error
		kube, err = load()
		if err != nil {
			s.log.Error("load Fleet target Kubernetes client", "target", scope.id, "error", err)
			return nil, fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "could not configure the target Kubernetes connection")
		}
	}
	if kube == nil || kube.Dynamic() == nil {
		return nil, fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "inference fleets need a configured namespace and Kubernetes connection")
	}
	return kube, nil
}

func (s *Server) requestFleetScope(w http.ResponseWriter, r *http.Request) (fleetScope, *cluster.Kube, bool) {
	query, err := url.ParseQuery(r.URL.RawQuery)
	target, present := query["target"]
	if err != nil || present && (len(target) != 1 || len(validation.IsDNS1123Label(target[0])) != 0) {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "target must be a single fleet target ID"))
		return fleetScope{}, nil, false
	}
	scope, err := s.fleetScope(query.Get("target"))
	if err != nil {
		writeFleetError(w, err)
		return fleetScope{}, nil, false
	}
	kube, err := s.fleetKube(scope)
	if err != nil {
		writeFleetError(w, err)
		return fleetScope{}, nil, false
	}
	return scope, kube, true
}

func (s *Server) fleetSwissBackend(name string) (config.Backend, bool) {
	for _, backend := range s.cfg.Backends {
		if backend.Name == name && backend.URL != "" {
			return backend, true
		}
	}
	return config.Backend{}, false
}

func (s *Server) multiFleetTargets() bool {
	return s.cfg.InferenceFleets != nil && len(s.cfg.InferenceFleets.Targets) != 0
}

func fleetTargetSwissPrefix(id string) string { return fleetTargetsPath + "/" + id + "/deploy" }

func (s *Server) handleFleetTargets(w http.ResponseWriter, r *http.Request) {
	scopes := s.fleetScopes()
	if len(scopes) == 0 {
		writeFleetError(w, fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "inference fleets need a configured namespace and Kubernetes connection"))
		return
	}
	type option struct {
		ID                string `json:"id"`
		Label             string `json:"label"`
		SwissPrefix       string `json:"swissPrefix"`
		CanDeploy         bool   `json:"canDeploy"`
		CanDelete         bool   `json:"canDelete"`
		CanShutdown       bool   `json:"canShutdown"`
		ShutdownAvailable bool   `json:"shutdownAvailable"`
		ConsoleAccessSite string `json:"consoleAccessSite,omitempty"`
	}
	items := make([]option, 0, len(scopes))
	for _, scope := range scopes {
		item := option{ID: scope.id, Label: scope.label}
		if access := s.consoleAccess(scope.id); access != nil {
			item.ConsoleAccessSite = access.Site
		}
		if backend, ok := s.fleetSwissBackend(scope.config.SwissBackend); ok {
			item.SwissPrefix = strings.TrimSuffix(backend.Prefix, "/")
			if s.multiFleetTargets() {
				item.SwissPrefix = fleetTargetSwissPrefix(scope.id)
			}
			item.CanDeploy = true
			item.ShutdownAvailable = s.fleetShutdown != nil && backend.APIKey() != ""
			item.CanShutdown = item.ShutdownAvailable
			item.CanDelete = item.ShutdownAvailable && s.fleetDeletionEnabled
		}
		items = append(items, item)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"defaultTarget": scopes[0].id, "items": items})
}

// Console authorizes the HTTP verb on the Fleet backend. Expose only the
// Swiss endpoints used by Fleet clients under that grant.
func (s *Server) mountFleetSwissProxy(mux *http.ServeMux) {
	const prefix = fleetTargetsPath + "/{target}/deploy"
	for _, path := range []string{
		"/cluster", "/profile", "/nodes", "/catalog", "/catalog/{model}", "/catalog/{model}/history",
		"/deployments", "/runs", "/releases/{namespace}/{release}/status",
		"/releases/{namespace}/{release}/plan", "/releases/{namespace}/{release}/objects",
		"/releases/{namespace}/{release}/revisions", "/releases/{namespace}/{release}/revisions/{revision}/plan",
	} {
		mux.HandleFunc("GET "+prefix+path, s.handleFleetSwissProxy)
	}
	for _, path := range []string{"/plans", "/diff", "/install", "/apply"} {
		mux.HandleFunc("POST "+prefix+path, s.handleFleetSwissProxy)
	}
}

func (s *Server) handleFleetSwissProxy(w http.ResponseWriter, r *http.Request) {
	if !s.multiFleetTargets() {
		http.NotFound(w, r)
		return
	}
	scope, err := s.fleetScope(r.PathValue("target"))
	if err != nil {
		writeFleetError(w, err)
		return
	}
	if _, ok := s.fleetSwissBackend(scope.config.SwissBackend); !ok {
		writeFleetError(w, fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "target Swiss backend is not configured"))
		return
	}
	prefix := fleetTargetSwissPrefix(scope.id)
	if !strings.HasPrefix(r.URL.Path, prefix+"/") {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "invalid target Swiss path"))
		return
	}
	for _, name := range []string{"model", "namespace", "release", "revision"} {
		if strings.Contains(r.PathValue(name), "/") {
			writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "invalid target Swiss path"))
			return
		}
	}
	for _, segment := range strings.Split(r.URL.Path, "/") {
		if segment == "." || segment == ".." || strings.Contains(segment, `\`) {
			writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "invalid target Swiss path"))
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	client, err := s.newFleetSwissClient(ctx, r, &scope.config)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	kube, err := s.fleetKube(scope)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	clusterRequest := r.Method == http.MethodGet && r.URL.Path == prefix+"/cluster"
	clusterPath := swissClusterMetadata
	if clusterRequest && r.URL.Query().Get("catalogRefs") != "false" {
		clusterPath = "cluster"
	}
	identity, err := client.verifiedCluster(ctx, kube, clusterPath)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	if clusterRequest {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, identity)
		return
	}
	s.proxySwiss(w, r, prefix, client.target)
}

func (c *fleetSwissClient) verifyCluster(ctx context.Context, kube *cluster.Kube) error {
	_, err := c.verifiedCluster(ctx, kube, swissClusterMetadata)
	return err
}

func (c *fleetSwissClient) verifiedCluster(ctx context.Context, kube *cluster.Kube, path string) (json.RawMessage, error) {
	unverified := fleetFailure(http.StatusServiceUnavailable, "FleetClusterUnverified", "unable to verify that Swiss and the Fleet Kubernetes connection reach the same cluster")
	var raw json.RawMessage
	var identity *struct {
		ClusterUID string `json:"clusterUID"`
	}
	if err := c.get(ctx, path, &raw); err != nil || json.Unmarshal(raw, &identity) != nil || identity == nil {
		return nil, unverified
	}
	if identity.ClusterUID == "" {
		return raw, nil
	}
	uid, err := kube.ClusterUID(ctx)
	if err != nil {
		return nil, unverified
	}
	if uid != identity.ClusterUID {
		return nil, fleetFailure(http.StatusConflict, "FleetClusterMismatch", "Swiss and the Fleet Kubernetes connection reach different clusters")
	}
	return raw, nil
}
