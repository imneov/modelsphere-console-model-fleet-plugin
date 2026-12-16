package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
)

type fleetShutdownSwiss struct {
	target     *backendTarget
	client     *http.Client
	kube       *cluster.Kube
	clusterUID string
}

type fleetShutdownWorkload struct {
	Deployment  string `json:"deployment,omitempty"`
	Desired     *int   `json:"desired,omitempty"`
	Pods        *int   `json:"pods,omitempty"`
	Terminating *int   `json:"terminating,omitempty"`
	Message     string `json:"message,omitempty"`
	deployment  *unstructured.Unstructured
}

type fleetShutdownPlan struct {
	fleetSwissPlan
	Source                map[string]any    `json:"source"`
	Chart                 map[string]any    `json:"chart"`
	AdditionalAnnotations map[string]string `json:"additionalAnnotations"`
}

type fleetShutdownPlanStatus struct {
	Phase  string `json:"phase"`
	Action string `json:"action"`
	Note   string `json:"note"`
}

type fleetShutdownStatus struct {
	fleetSwissStatus
	PlanStatus *fleetShutdownPlanStatus `json:"planStatus"`
	Total      *int                     `json:"total"`
	CartPods   *int                     `json:"cartPods"`
	Warning    string                   `json:"warning"`
}

func (s fleetShutdownStatus) phase() string {
	if s.PlanStatus != nil {
		return s.PlanStatus.Phase
	}
	return ""
}

func (s fleetShutdownStatus) pending() bool {
	return s.phase() == "applying" || strings.HasPrefix(s.HelmStatus, "pending")
}

func (s fleetShutdownStatus) failed() bool {
	return s.phase() == "failed" || s.HelmStatus == "failed"
}

func (s fleetShutdownStatus) applied() bool {
	if s.Backend == "llmsvc" {
		return s.phase() == "applied"
	}
	return s.Backend == "helm" && s.HelmStatus == "deployed" && (s.phase() == "" || s.phase() == "applied")
}

type fleetSwissManifestSummary struct {
	Complete      bool     `json:"complete"`
	IncludesHooks bool     `json:"includesHooks"`
	Kinds         []string `json:"kinds,omitempty"`
	Error         string   `json:"error,omitempty"`
}

type fleetShutdownObservation struct {
	Status          fleetShutdownStatus
	Plan            fleetShutdownPlan
	RouteUID        string
	RouteReady      bool
	Objects         []fleetSwissObject
	ManifestSummary *fleetSwissManifestSummary
	Engine          fleetShutdownWorkload
	Cart            fleetShutdownWorkload
}

type fleetShutdownDiff struct {
	PlanHash string `json:"planHash"`
	Exists   bool   `json:"exists"`
	Changed  bool   `json:"changed"`
	Revision int    `json:"revision"`
}

var (
	shutdownDeploymentsGVR = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	shutdownPodsGVR        = schema.GroupVersionResource{Version: "v1", Resource: "pods"}
	shutdownModelRoutesGVR = schema.GroupVersionResource{Group: "routing.modelsphere.dev", Version: "v1alpha1", Resource: "modelroutes"}
)

func (s *Server) newFleetShutdownSwiss(ctx context.Context, backend string, kube *cluster.Kube) (*fleetShutdownSwiss, error) {
	swiss, configured := s.fleetSwissBackend(backend)
	if !configured {
		return nil, fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "shutdown needs a configured Swiss URL backend")
	}
	target, err := swissTarget(swiss)
	if err != nil {
		return nil, fleetFailure(http.StatusBadGateway, "UpstreamError", "could not resolve the Swiss backend")
	}
	if target.key == "" {
		return nil, fleetFailure(http.StatusServiceUnavailable, "FleetUnavailable", "shutdown needs a Swiss backend service credential")
	}
	client := &fleetShutdownSwiss{
		target: target,
		kube:   kube,
		client: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
	}
	var info struct {
		ClusterUID  string `json:"clusterUID"`
		AllowDeploy bool   `json:"allowDeploy"`
	}
	if err := client.call(ctx, "cluster", nil, nil, &info, 15*time.Second); err != nil {
		return nil, fleetFailure(http.StatusServiceUnavailable, "FleetClusterUnverified", "could not verify the Swiss cluster: "+err.Error())
	}
	probe, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	uid, err := kube.ClusterUID(probe)
	if err != nil || uid == "" {
		return nil, fleetFailure(http.StatusServiceUnavailable, "FleetClusterUnverified", "shutdown could not verify the target cluster UID")
	}
	if info.ClusterUID != "" && uid != info.ClusterUID {
		return nil, fleetFailure(http.StatusConflict, "FleetClusterMismatch", "Swiss and the Fleet Kubernetes connection reach different clusters")
	}
	if !info.AllowDeploy {
		return nil, fleetFailure(http.StatusForbidden, "DeploymentDisabled", "Swiss deployment is disabled for this site")
	}
	client.clusterUID = uid
	return client, nil
}

func (c *fleetShutdownSwiss) call(ctx context.Context, path string, query url.Values, body any, result any, timeout time.Duration) error {
	method := http.MethodGet
	if body != nil {
		method = http.MethodPost
	}
	return c.callMethod(ctx, method, path, query, body, result, timeout)
}

func (c *fleetShutdownSwiss) callMethod(ctx context.Context, method, path string, query url.Values, body any, result any, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	endpoint := c.target.url.JoinPath(path)
	endpoint.RawQuery = query.Encode()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("encode Swiss %s request: %w", path, err)
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint.String(), reader)
	if err != nil {
		return fmt.Errorf("build Swiss %s request: %w", path, err)
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set(c.target.header, c.target.key)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return fmt.Errorf("request to Swiss %s failed: %w", path, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("Swiss %s returned HTTP %d", path, resp.StatusCode)
	}
	decoder := json.NewDecoder(io.LimitReader(resp.Body, 8<<20))
	decoder.UseNumber()
	if err := decoder.Decode(result); err != nil {
		return fmt.Errorf("decode Swiss %s response: %w", path, err)
	}
	if err := decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		return fmt.Errorf("Swiss %s returned invalid JSON", path)
	}
	return nil
}

func fleetReleasePath(member fleetMemberInput) string {
	return "releases/" + url.PathEscape(member.Namespace) + "/" + url.PathEscape(member.Release)
}

func (c *fleetShutdownSwiss) memberStatus(ctx context.Context, member fleetMemberInput) (fleetShutdownStatus, error) {
	var response struct {
		fleetShutdownStatus
		Exists *bool `json:"exists"`
	}
	if err := c.call(ctx, fleetReleasePath(member)+"/status", url.Values{"includeCart": {"true"}}, nil, &response, 20*time.Second); err != nil {
		return fleetShutdownStatus{}, err
	}
	status := response.fleetShutdownStatus
	if response.Exists == nil || status.Release != member.Release || status.Namespace != member.Namespace {
		return fleetShutdownStatus{}, errors.New("Swiss returned incomplete or mismatched member status")
	}
	status.Exists = *response.Exists
	return status, nil
}

func (c *fleetShutdownSwiss) observe(ctx context.Context, member fleetMemberInput, expectedRoute, modelName string) (*fleetShutdownObservation, error) {
	status, err := c.memberStatus(ctx, member)
	if err != nil {
		return nil, err
	}
	return c.observeRelease(ctx, member, expectedRoute, modelName, status)
}

func (c *fleetShutdownSwiss) observeRelease(ctx context.Context, member fleetMemberInput, expectedRoute, modelName string, status fleetShutdownStatus) (*fleetShutdownObservation, error) {
	path := fleetReleasePath(member)
	observation := &fleetShutdownObservation{Status: status}
	plan := &observation.Plan
	if !status.Exists || status.Revision <= 0 || status.External || status.EditedInPlace ||
		status.Model != modelName ||
		status.Backend != "helm" && status.Backend != "llmsvc" {
		return nil, errors.New("Swiss release identity or ownership no longer matches the Fleet member")
	}
	if err := c.call(ctx, path+"/plan", nil, nil, plan, 20*time.Second); err != nil {
		return nil, err
	}
	if plan.Release.Name != member.Release || plan.Release.Namespace != member.Namespace || plan.Hash == "" {
		return nil, errors.New("Swiss plan does not identify the Fleet member release")
	}
	values := mergeFleetValues(plan.Layers)
	chart, _ := plan.Chart["name"].(string)
	if (chart != "sglang" && chart != "vllm") || fleetValue(values, "pd", "enabled") == true || fleetValue(values, "lws", "enabled") == true {
		return nil, errors.New("Fleet shutdown supports single-node SGLang and vLLM member deployments")
	}
	read, cancel := context.WithTimeout(ctx, 20*time.Second)
	selector := labels.Set{"app": member.Release + "-" + chart}
	observation.Engine = c.workload(read, member, selector, true, status.podCount(false))
	cartName, _ := fleetValue(values, "cart", "nameOverride").(string)
	if cartName == "" {
		cartName = "cart"
	}
	cartName = strings.TrimSuffix(cartName[:min(len(cartName), 63)], "-")
	cartSelector := labels.Set{"app.kubernetes.io/instance": member.Release, "app.kubernetes.io/name": cartName}
	observation.Cart = c.workload(read, member, cartSelector, fleetValue(values, "cart", "enabled") == true, status.podCount(true))
	cancel()
	var objects struct {
		Objects         []fleetSwissObject         `json:"objects"`
		ManifestSummary *fleetSwissManifestSummary `json:"manifestSummary"`
	}
	if err := c.call(ctx, path+"/objects", nil, nil, &objects, 20*time.Second); err != nil {
		return observation, err
	}
	observation.Objects = objects.Objects
	observation.ManifestSummary = objects.ManifestSummary
	route, err := resolveFleetRoute(objects.Objects, status.Route)
	if err != nil {
		return observation, err
	}
	if route.Ref.Namespace+"/"+route.Ref.Name != expectedRoute {
		return observation, errors.New("Swiss ModelRoute no longer matches the Fleet member")
	}
	read, cancel = context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	u, err := c.kube.Dynamic().Resource(shutdownModelRoutesGVR).Namespace(route.Ref.Namespace).Get(read, route.Ref.Name, metav1.GetOptions{})
	if err != nil {
		return observation, fmt.Errorf("verify live ModelRoute identity: %w", err)
	}
	if u.GetUID() == "" || u.GetDeletionTimestamp() != nil {
		return observation, errors.New("member ModelRoute identity is unavailable")
	}
	observation.RouteUID = string(u.GetUID())
	ready, _, _ := unstructured.NestedBool(u.Object, "status", "ready")
	backends, _, _ := unstructured.NestedInt64(u.Object, "status", "backends")
	observation.RouteReady = ready && backends > 0
	return observation, nil
}

func (s fleetShutdownStatus) podCount(cart bool) *int {
	if s.Warning != "" {
		return nil
	}
	count := s.Total
	if cart {
		count = s.CartPods
	}
	if count == nil || *count < 0 {
		return nil
	}
	return count
}

func (c *fleetShutdownSwiss) workload(ctx context.Context, member fleetMemberInput, selector labels.Set, required bool, swissCount *int) fleetShutdownWorkload {
	var result fleetShutdownWorkload
	for key, value := range selector {
		if len(validation.IsQualifiedName(key)) != 0 || value == "" || len(validation.IsValidLabelValue(value)) != 0 {
			result.Message = "invalid workload selector"
			return result
		}
	}
	options := metav1.ListOptions{LabelSelector: labels.SelectorFromSet(selector).String()}
	deployments := c.kube.Dynamic().Resource(shutdownDeploymentsGVR).Namespace(member.Namespace)
	list, err := deployments.List(ctx, options)
	switch {
	case err != nil:
		result.Message = "could not read the desired Deployment replica count"
	case len(list.Items) > 1:
		result.Message = "multiple Deployments use the same member workload selector"
	case len(list.Items) == 0:
		if required {
			result.Message = "member Deployment was not found"
		}
	default:
		deployment := &list.Items[0]
		annotations := deployment.GetAnnotations()
		switch {
		case annotations["meta.helm.sh/release-name"] != member.Release || annotations["meta.helm.sh/release-namespace"] != member.Namespace:
			result.Message = "Deployment ownership could not be verified"
		case deployment.GetDeletionTimestamp() != nil:
			result.Deployment = deployment.GetName()
			result.Message = "member Deployment is being deleted"
		default:
			result.Deployment = deployment.GetName()
			result.deployment = deployment
			replicas, found, readErr := unstructured.NestedInt64(deployment.Object, "spec", "replicas")
			if readErr == nil && found && replicas >= 0 && replicas <= 2147483647 {
				desired := int(replicas)
				result.Desired = &desired
			} else {
				result.Message = "Deployment does not report a valid desired replica count"
			}
		}
	}
	pods, podErr := c.kube.Dynamic().Resource(shutdownPodsGVR).Namespace(member.Namespace).List(ctx, options)
	if podErr == nil {
		count := len(pods.Items)
		terminating := 0
		for i := range pods.Items {
			if pods.Items[i].GetDeletionTimestamp() != nil {
				terminating++
			}
		}
		result.Pods = &count
		result.Terminating = &terminating
	} else if swissCount != nil {
		result.Pods = swissCount
	} else {
		if result.Message != "" {
			result.Message += ". "
		}
		result.Message += "could not verify the actual Pod count"
	}
	if err == nil && len(list.Items) == 0 && !required && result.Pods != nil {
		desired := 0
		result.Desired = &desired
	}
	return result
}

func (p fleetShutdownPlan) stopped() bool {
	values := mergeFleetValues(p.Layers)
	return fleetValue(values, "replicaCount") == json.Number("0") && fleetValue(values, "scaler", "enabled") == false &&
		fleetValue(values, "sloRequirement", "enabled") == false &&
		(fleetValue(values, "cart", "enabled") == false || fleetValue(values, "cart", "replicas") == json.Number("0"))
}

func (c *fleetShutdownSwiss) composeStop(ctx context.Context, member fleetMemberInput, current *fleetShutdownObservation) (string, error) {
	plan := current.Plan
	values := mergeFleetValues(plan.Layers)
	cart := fleetValue(values, "cart", "enabled") != false
	body := map[string]any{
		"fromRelease": member.Release,
		"namespace":   member.Namespace,
		"overrides":   shutdownValues(plan.Layers["form"], cart),
	}
	if version, _ := plan.Source["version"].(string); version != "" {
		body["version"] = version
	}
	if version, _ := plan.Chart["version"].(string); version != "" {
		body["chartVersion"] = version
	}
	if resource, _ := fleetValue(values, "model", "gpuResource").(string); resource != "" {
		body["gpuResource"] = resource
	}
	if current.Status.Backend == "llmsvc" {
		body["reuseSource"] = true
	}
	edit := shutdownValues(plan.Layers["edit"], cart)
	hasEdit := plan.Layers["edit"] != nil
	if current.Status.Backend == "helm" && preserveFleetNodeSelectorTerms(edit, values) {
		hasEdit = true
	}
	if hasEdit {
		data, err := json.Marshal(edit)
		if err != nil {
			return "", err
		}
		body["editsYAML"] = string(data)
	}
	var next fleetShutdownPlan
	if err := c.call(ctx, "plans", nil, body, &next, 35*time.Second); err != nil {
		return "", err
	}
	nextSource, oldSource := maps.Clone(next.Source), maps.Clone(plan.Source)
	delete(nextSource, "ref")
	delete(oldSource, "ref")
	if next.Hash == "" || next.Release != plan.Release ||
		!reflect.DeepEqual(nextSource, oldSource) || !reflect.DeepEqual(next.Chart, plan.Chart) ||
		!maps.Equal(next.AdditionalAnnotations, plan.AdditionalAnnotations) ||
		!reflect.DeepEqual(mergeFleetValues(next.Layers), shutdownValues(values, cart)) {
		return "", errors.New("Swiss shutdown plan changes settings outside the requested replica, scaler and SLO changes")
	}
	return next.Hash, nil
}

func preserveFleetNodeSelectorTerms(edits, applied map[string]any) bool {
	terms, ok := fleetValue(applied, "affinity", "nodeAffinity", "requiredDuringSchedulingIgnoredDuringExecution", "nodeSelectorTerms").([]any)
	if !ok {
		return false
	}
	// Swiss may rewrite the form terms from the catalog; edits merge after them.
	mergeFleetValueMap(edits, map[string]any{"affinity": map[string]any{
		"nodeAffinity": map[string]any{
			"requiredDuringSchedulingIgnoredDuringExecution": map[string]any{"nodeSelectorTerms": terms},
		},
	}})
	return true
}

func shutdownValues(input map[string]any, cart bool) map[string]any {
	zero := json.Number("0")
	out := make(map[string]any)
	mergeFleetValueMap(out, input)
	overrides := map[string]any{
		"replicaCount":   zero,
		"scaler":         map[string]any{"enabled": false},
		"sloRequirement": map[string]any{"enabled": false},
	}
	if cart {
		overrides["cart"] = map[string]any{"replicas": zero}
	}
	mergeFleetValueMap(out, overrides)
	return out
}

func (c *fleetShutdownSwiss) diff(ctx context.Context, hash string) (fleetShutdownDiff, error) {
	var result fleetShutdownDiff
	err := c.call(ctx, "diff", nil, map[string]string{"planHash": hash}, &result, 5*time.Minute+5*time.Second)
	if err == nil && (result.PlanHash != hash || !result.Exists || result.Revision <= 0) {
		err = errors.New("Swiss Diff did not confirm the current member deployment")
	}
	return result, err
}

func (c *fleetShutdownSwiss) apply(ctx context.Context, planHash, backend, note string, revision int) error {
	if planHash == "" || revision <= 0 || note == "" {
		return errors.New("Swiss Apply needs a shutdown plan, operation note and expected revision")
	}
	body := map[string]any{"planHash": planHash, "applyWith": backend, "note": note, "expectRevision": revision}
	var result struct {
		PlanHash string `json:"planHash"`
		Status   string `json:"status"`
	}
	if err := c.call(ctx, "apply", nil, body, &result, 15*time.Minute+5*time.Second); err != nil {
		return err
	}
	if result.PlanHash != planHash || result.Status != "applied" && result.Status != "applying" && result.Status != "pending" {
		return errors.New("Swiss did not acknowledge the member shutdown plan")
	}
	return nil
}

func (c *fleetShutdownSwiss) completedApply(ctx context.Context, member fleetMemberInput, note, planHash string, revision int) (bool, error) {
	var result struct {
		Runs []struct {
			Action   string `json:"action"`
			PlanHash string `json:"planHash"`
			Revision int    `json:"revision"`
			Note     string `json:"note"`
			Error    string `json:"error"`
		} `json:"runs"`
	}
	query := url.Values{"namespace": {member.Namespace}, "release": {member.Release}, "action": {"apply"}}
	if err := c.call(ctx, "runs", query, nil, &result, 20*time.Second); err != nil {
		return false, err
	}
	for _, run := range result.Runs {
		if run.Note == note && run.PlanHash == planHash && run.Revision == revision && run.Action == "apply" && run.Error == "" {
			return true, nil
		}
	}
	return false, nil
}
