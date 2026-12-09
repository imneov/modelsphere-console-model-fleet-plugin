package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/util/validation"

	"github.com/modelsphere/console-inference-fleets/internal/config"
)

type fleetSwissClient struct {
	target *backendTarget
	caller *http.Request
	client *http.Client
}

const swissClusterMetadata = "cluster?catalogRefs=false"

type fleetSwissProfile struct {
	Namespace string `json:"namespace"`
	Route     struct {
		Gateway        string `json:"gateway"`
		NginxService   string `json:"nginxService"`
		NginxConfigMap string `json:"nginxConfigMap"`
		NginxPort      int    `json:"nginxPort"`
	} `json:"route"`
	Nodes struct {
		GPUs []fleetGPU `json:"gpus"`
	} `json:"nodes"`
}

type fleetSwissPlan struct {
	Release struct {
		Name      string `json:"name"`
		Namespace string `json:"namespace"`
	} `json:"release"`
	Source struct {
		Model string `json:"model"`
	} `json:"source"`
	Hash   string                    `json:"hash"`
	Layers map[string]map[string]any `json:"layers"`
}

type fleetSwissStatus struct {
	Release       string `json:"release"`
	Namespace     string `json:"namespace"`
	UID           string `json:"uid"`
	Exists        bool   `json:"exists"`
	External      bool   `json:"external"`
	EditedInPlace bool   `json:"editedInPlace"`
	Backend       string `json:"backend"`
	Revision      int    `json:"revision"`
	HelmStatus    string `json:"helmStatus"`
	Model         string `json:"model"`
	Route         string `json:"route"`
	PlanStatus    *struct {
		Phase  string `json:"phase"`
		Action string `json:"action"`
		Note   string `json:"note"`
	} `json:"planStatus"`
}

type fleetSwissObject struct {
	Ref struct {
		APIVersion string `json:"apiVersion"`
		Kind       string `json:"kind"`
		Namespace  string `json:"namespace"`
		Name       string `json:"name"`
	} `json:"ref"`
	Missing bool   `json:"missing"`
	Error   string `json:"error"`
	Live    *struct {
		Spec struct {
			Nginx struct {
				Route           string `json:"route"`
				OutputConfigMap string `json:"outputConfigMap"`
				Service         string `json:"service"`
			} `json:"nginx"`
		} `json:"spec"`
	} `json:"live"`
}

func (s *Server) newFleetSwissClient(ctx context.Context, caller *http.Request, cfg *config.InferenceFleets) (*fleetSwissClient, error) {
	swiss, configured := s.fleetSwissBackend(cfg.SwissBackend)
	if !configured {
		return nil, fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "inferenceFleets.swissBackend must reference a configured Swiss URL backend")
	}
	target, err := swissTarget(swiss)
	if err != nil {
		return nil, fleetFailure(http.StatusBadGateway, "UpstreamError", "could not resolve the Swiss backend")
	}
	return &fleetSwissClient{target: target, caller: caller, client: &http.Client{
		Timeout: 15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}}, nil
}

func (c *fleetSwissClient) get(ctx context.Context, path string, result any) error {
	path, query, hasQuery := strings.Cut(path, "?")
	endpoint := c.target.url.JoinPath(path)
	if hasQuery {
		endpoint.RawQuery = query
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "invalid Swiss backend address")
	}
	request.Header.Set("Accept", "application/json")
	setBackendIdentity(request, c.caller, c.target)
	response, err := c.client.Do(request)
	if err != nil {
		return fleetFailure(http.StatusBadGateway, "UpstreamError", "Swiss request failed: "+path)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fleetFailure(http.StatusBadGateway, "UpstreamError", fmt.Sprintf("Swiss %s returned HTTP %d", path, response.StatusCode))
	}
	decoder := json.NewDecoder(io.LimitReader(response.Body, 8<<20))
	decoder.UseNumber()
	if err := decoder.Decode(result); err != nil {
		return fleetFailure(http.StatusBadGateway, "UpstreamError", "invalid JSON from Swiss: "+path)
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return fleetFailure(http.StatusBadGateway, "UpstreamError", "invalid JSON from Swiss: "+path)
	}
	return nil
}

func (c *fleetSwissClient) deleteRelease(ctx context.Context, path string) error {
	endpoint := c.target.url.JoinPath(path)
	request, err := http.NewRequestWithContext(ctx, http.MethodDelete, endpoint.String(), nil)
	if err != nil {
		return fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "invalid Swiss backend address")
	}
	request.Header.Set("Accept", "application/json")
	setBackendIdentity(request, c.caller, c.target)
	client := *c.client
	client.Timeout = 2 * time.Minute
	response, err := client.Do(request)
	if err != nil {
		return fleetFailure(http.StatusBadGateway, "UpstreamError", "Swiss delete failed: "+path)
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusNotFound || response.StatusCode == http.StatusNoContent {
		return nil
	}
	body, _ := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		var failure struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(body, &failure) == nil && strings.TrimSpace(failure.Error) != "" {
			return fleetFailure(http.StatusBadGateway, "UpstreamError", failure.Error)
		}
		return fleetFailure(http.StatusBadGateway, "UpstreamError", fmt.Sprintf("Swiss DELETE %s returned HTTP %d", path, response.StatusCode))
	}
	var payload struct {
		PlanError string `json:"planError"`
	}
	if len(body) > 0 && json.Unmarshal(body, &payload) == nil && strings.TrimSpace(payload.PlanError) != "" {
		return fleetFailure(http.StatusBadGateway, "UpstreamError", payload.PlanError)
	}
	return nil
}

func (c *fleetSwissClient) gateway(ctx context.Context, cfg *config.InferenceFleets) (map[string]any, *fleetSwissProfile, error) {
	unavailable := func(message string) (map[string]any, *fleetSwissProfile, error) {
		return nil, nil, fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", message)
	}
	if len(validation.IsDNS1123Label(cfg.Gateway.Namespace)) != 0 || cfg.Gateway.AuthConsumers == nil || cfg.Gateway.UpstreamAuthSecretRef == "" {
		return unavailable("inferenceFleets.gateway requires namespace, explicit authConsumers and upstreamAuthSecretRef")
	}
	if len(cfg.Gateway.AuthConsumers) > 64 {
		return unavailable("inferenceFleets.gateway.authConsumers exceeds 64 entries")
	}
	consumers := make([]any, len(cfg.Gateway.AuthConsumers))
	for i, consumer := range cfg.Gateway.AuthConsumers {
		if strings.TrimSpace(consumer) == "" || (consumer == "*" && len(consumers) != 1) {
			return unavailable("invalid gateway authConsumers")
		}
		consumers[i] = consumer
	}
	secretRef := cfg.Gateway.UpstreamAuthSecretRef
	if secretRef != "none" {
		ref, key, found := strings.Cut(secretRef, ":")
		if !found || len(validation.IsConfigMapKey(key)) != 0 {
			return unavailable("upstreamAuthSecretRef must be namespace/name:key")
		}
		ns, name, err := fleetReference(ref, cfg.Namespace)
		if err != nil || ns != cfg.Namespace {
			return unavailable("upstream auth Secret must be in the Fleet namespace")
		}
		secretRef = ns + "/" + name + ":" + key
	}
	var cluster struct {
		AllowDeploy bool `json:"allowDeploy"`
	}
	if err := c.get(ctx, swissClusterMetadata, &cluster); err != nil {
		return nil, nil, err
	}
	if !cluster.AllowDeploy {
		return nil, nil, fleetFailure(http.StatusForbidden, "DeploymentDisabled", "Swiss deployment is disabled for this site")
	}
	var result struct {
		Profile *fleetSwissProfile `json:"profile"`
		Error   string             `json:"error"`
	}
	if err := c.get(ctx, "profile", &result); err != nil {
		return nil, nil, err
	}
	if result.Profile == nil || result.Error != "" {
		return unavailable("Swiss site profile is unavailable or invalid")
	}
	profile := result.Profile
	base := strings.TrimRight(profile.Route.Gateway, "/")
	address, err := url.Parse(base)
	if err != nil || (address.Scheme != "http" && address.Scheme != "https") || address.Hostname() == "" || address.User != nil || address.Path != "" || address.RawQuery != "" || address.ForceQuery || address.Fragment != "" {
		return unavailable("Swiss route.gateway must be an HTTP(S) origin without path, credentials, query or fragment")
	}
	defaultNS := profile.Namespace
	if defaultNS == "" {
		defaultNS = "default"
	}
	serviceNS, service, err := fleetReference(profile.Route.NginxService, defaultNS)
	if err != nil || serviceNS != cfg.Namespace {
		return unavailable("Swiss route.nginxService must reference a Service in the Fleet namespace")
	}
	cmNS, cm, err := fleetReference(profile.Route.NginxConfigMap, defaultNS)
	if err != nil || cmNS != cfg.Namespace {
		return unavailable("Swiss route.nginxConfigMap must reference a ConfigMap in the Fleet namespace")
	}
	port := profile.Route.NginxPort
	if port == 0 {
		port = 8080
	}
	if port < 1 || port > 65535 {
		return unavailable("Swiss route.nginxPort is invalid")
	}
	profile.Route.NginxConfigMap = cmNS + "/" + cm
	profile.Route.NginxService = serviceNS + "/" + service
	profile.Route.NginxPort = port
	return map[string]any{
		"class": "higress", "namespace": cfg.Gateway.Namespace, "externalURL": base,
		"service":       profile.Route.NginxService + ":" + strconv.Itoa(port),
		"authConsumers": consumers, "upstreamAuthSecretRef": secretRef,
	}, profile, nil
}

func (c *fleetSwissClient) member(ctx context.Context, fleetNS, modelName string, member fleetMemberInput, profile *fleetSwissProfile) (map[string]any, string, error) {
	path := "releases/" + url.PathEscape(member.Namespace) + "/" + url.PathEscape(member.Release)
	var status fleetSwissStatus
	if err := c.get(ctx, path+"/status", &status); err != nil {
		return nil, "", err
	}
	if err := status.installed(member); err != nil {
		return nil, "", err
	}
	if status.Model == "" || status.Model != modelName {
		return nil, "", fleetFailure(http.StatusUnprocessableEntity, "ModelNameMismatch", fmt.Sprintf("member %s serves %q, expected %q", member.Name, status.Model, modelName))
	}
	var plan fleetSwissPlan
	if err := c.get(ctx, path+"/plan", &plan); err != nil {
		return nil, "", err
	}
	if plan.Release.Name != member.Release || plan.Release.Namespace != member.Namespace || plan.Hash == "" {
		return nil, "", fleetFailure(http.StatusConflict, "MemberStateConflict", "Swiss plan does not identify the requested release")
	}
	values := mergeFleetValues(plan.Layers)
	serviceID := plan.Release.Name
	if value := values["serviceId"]; value != nil && value != "" {
		id, ok := value.(string)
		if !ok || len(validation.IsDNS1123Subdomain(id)) != 0 {
			return nil, "", fleetFailure(http.StatusConflict, "MemberStateConflict", "member plan has an invalid serviceId")
		}
		serviceID = id
	}
	actualModel, _ := fleetValue(values, "model", "name").(string)
	if actualModel == "" {
		actualModel = plan.Source.Model
	}
	if actualModel != status.Model {
		return nil, "", fleetFailure(http.StatusConflict, "MemberStateConflict", "member plan changed while validating its model name")
	}
	var objects struct {
		Objects []fleetSwissObject `json:"objects"`
	}
	if err := c.get(ctx, path+"/objects", &objects); err != nil {
		return nil, "", err
	}
	route, err := resolveFleetRoute(objects.Objects, status.Route)
	if err != nil {
		return nil, "", err
	}
	nginx := route.Live.Spec.Nginx
	cmNS, cm, err := fleetReference(nginx.OutputConfigMap, route.Ref.Namespace)
	if err != nil || cmNS+"/"+cm != profile.Route.NginxConfigMap {
		return nil, "", fleetFailure(http.StatusUnprocessableEntity, "GatewayMismatch", "member ModelRoute uses a different openresty ConfigMap")
	}
	if nginx.Service != "" {
		serviceRef, portString, withPort := strings.Cut(nginx.Service, ":")
		ns, name, err := fleetReference(serviceRef, route.Ref.Namespace)
		if err != nil || ns+"/"+name != profile.Route.NginxService || (withPort && portString != strconv.Itoa(profile.Route.NginxPort)) {
			return nil, "", fleetFailure(http.StatusUnprocessableEntity, "GatewayMismatch", "member ModelRoute uses a different openresty Service")
		}
	}
	hardware, err := fleetHardware(plan, profile)
	if err != nil {
		return nil, "", err
	}
	var latest fleetSwissStatus
	if err := c.get(ctx, path+"/status", &latest); err != nil {
		return nil, "", err
	}
	if err := latest.installed(member); err != nil {
		return nil, "", err
	}
	if latest.Revision != status.Revision || latest.UID != status.UID || latest.Model != status.Model || latest.Route != status.Route || latest.Backend != status.Backend {
		return nil, "", fleetFailure(http.StatusConflict, "MemberStateConflict", "member changed during Fleet validation; query it again")
	}
	ref := route.Ref.Namespace + "/" + route.Ref.Name
	savedRef := ref
	if route.Ref.Namespace == fleetNS {
		savedRef = route.Ref.Name
	}
	return map[string]any{"name": member.Name, "hardware": hardware, "backend": map[string]any{
		"modelRouteRef": savedRef,
		"serviceRef":    plan.Release.Namespace + "/" + serviceID,
	}}, ref, nil
}

func (status fleetSwissStatus) installed(member fleetMemberInput) error {
	if status.Release != member.Release || status.Namespace != member.Namespace || status.External || status.EditedInPlace {
		return fleetFailure(http.StatusConflict, "MemberStateConflict", "member identity or ownership does not match a Swiss deployment")
	}
	if !status.Exists || status.Revision <= 0 {
		return fleetFailure(http.StatusConflict, "MemberNotReady", "member release has not completed installation")
	}
	if status.PlanStatus != nil && status.PlanStatus.Phase != "applied" {
		return fleetFailure(http.StatusConflict, "MemberNotReady", "member plan is "+status.PlanStatus.Phase)
	}
	switch status.Backend {
	case "helm":
		if status.HelmStatus != "deployed" {
			return fleetFailure(http.StatusConflict, "MemberNotReady", "member Helm release is not deployed")
		}
	case "llmsvc":
		if status.PlanStatus == nil {
			return fleetFailure(http.StatusConflict, "MemberNotReady", "member operator has not confirmed the deployment")
		}
	default:
		return fleetFailure(http.StatusConflict, "MemberStateConflict", "member is not managed by a supported Swiss deployment backend")
	}
	return nil
}

func resolveFleetRoute(objects []fleetSwissObject, routeName string) (*fleetSwissObject, error) {
	candidates := []fleetSwissObject{}
	for _, obj := range objects {
		if obj.Ref.Kind != "ModelRoute" || obj.Ref.APIVersion != "routing.modelsphere.dev/v1alpha1" {
			continue
		}
		if obj.Error != "" {
			return nil, fleetFailure(http.StatusBadGateway, "UpstreamError", "Swiss could not read a member ModelRoute")
		}
		if obj.Live != nil && !obj.Missing {
			if _, _, err := fleetReference(obj.Ref.Namespace+"/"+obj.Ref.Name, ""); err != nil {
				return nil, fleetFailure(http.StatusBadGateway, "UpstreamError", "Swiss returned an invalid ModelRoute identity")
			}
			candidates = append(candidates, obj)
		}
	}
	if len(candidates) > 1 && routeName != "" {
		candidates = slices.DeleteFunc(candidates, func(obj fleetSwissObject) bool {
			name := obj.Live.Spec.Nginx.Route
			if name == "" {
				name = obj.Ref.Name
			}
			return strings.TrimPrefix(name, "/") != strings.TrimPrefix(routeName, "/")
		})
		if len(candidates) == 0 {
			return nil, fleetFailure(http.StatusUnprocessableEntity, "AmbiguousModelRoute", "no member ModelRoute matches Swiss status.route")
		}
	}
	if len(candidates) == 0 {
		return nil, fleetFailure(http.StatusConflict, "MemberRoutePending", "member ModelRoute has not appeared yet")
	}
	if len(candidates) != 1 {
		return nil, fleetFailure(http.StatusUnprocessableEntity, "AmbiguousModelRoute", "member has multiple ModelRoutes")
	}
	return &candidates[0], nil
}

func fleetReference(raw, defaultNamespace string) (string, string, error) {
	namespace, name, found := strings.Cut(raw, "/")
	if !found {
		namespace, name = defaultNamespace, raw
	}
	if len(validation.IsDNS1123Label(namespace)) != 0 || len(validation.IsDNS1123Subdomain(name)) != 0 {
		return "", "", fmt.Errorf("invalid namespaced reference")
	}
	return namespace, name, nil
}

func fleetValue(values map[string]any, path ...string) any {
	var value any = values
	for _, part := range path {
		object, ok := value.(map[string]any)
		if !ok {
			return nil
		}
		value = object[part]
	}
	return value
}
