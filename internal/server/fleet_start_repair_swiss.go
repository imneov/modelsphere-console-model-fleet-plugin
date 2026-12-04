package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"reflect"
	"strconv"
	"time"

	"sigs.k8s.io/yaml"
)

type fleetStartupRestorePlan struct {
	PlanHash       string `json:"planHash"`
	EngineReplicas int    `json:"engineReplicas"`
	Action         string `json:"action"`
}

func (c *fleetShutdownSwiss) prepareRestore(ctx context.Context, member fleetMemberInput, state *fleetShutdownMemberState, enabled bool) (fleetStartupRestorePlan, error) {
	target := fleetStartupRestorePlan{}
	plan, err := c.restorePlan(ctx, member, state)
	if err != nil {
		return target, err
	}
	archived, ok := fleetRestoreReplicaCount(mergeFleetValues(plan.Layers))
	replicas := archived
	if state.Backend == "helm" {
		replicas, err = c.helmRestoreReplicaCount(ctx, member, state.StartRevision)
		if err != nil {
			return target, err
		}
	} else if !ok {
		return target, errors.New("the archived deployment has no verified engine replica count")
	}
	if enabled && replicas == 0 {
		return target, errors.New("the pre-shutdown deployment has zero engine replicas")
	}

	target = fleetStartupRestorePlan{PlanHash: plan.Hash, EngineReplicas: replicas, Action: "rollback"}
	if !ok || archived != replicas {
		target.PlanHash, err = c.composeCorrectedRestore(ctx, member, plan, replicas)
		if err != nil {
			return fleetStartupRestorePlan{}, err
		}
		target.Action = "apply"
	}
	return target, nil
}

func fleetRestoreReplicaCount(values map[string]any) (int, bool) {
	number, ok := values["replicaCount"].(json.Number)
	if !ok {
		return 0, false
	}
	replicas, err := strconv.ParseInt(string(number), 10, 32)
	return int(replicas), err == nil && replicas >= 0
}

func (c *fleetShutdownSwiss) helmRestoreReplicaCount(ctx context.Context, member fleetMemberInput, revision int) (int, error) {
	var result struct {
		Namespace string `json:"namespace"`
		Release   string `json:"release"`
		Revision  int    `json:"revision"`
		All       string `json:"all"`
	}
	path := fmt.Sprintf("%s/revisions/%d/values", fleetStartReleasePath(member), revision)
	if err := c.call(ctx, path, nil, nil, &result, 65*time.Second); err != nil {
		return 0, fmt.Errorf("read Helm values from before shutdown: %w", err)
	}
	if result.Namespace != member.Namespace || result.Release != member.Release || result.Revision != revision {
		return 0, errors.New("Helm values do not identify the recorded pre-shutdown revision")
	}
	var values struct {
		ReplicaCount *int32 `json:"replicaCount"`
	}
	if err := yaml.Unmarshal([]byte(result.All), &values); err != nil || values.ReplicaCount == nil || *values.ReplicaCount < 0 {
		return 0, errors.New("Helm did not return a valid engine replica count for the pre-shutdown revision")
	}
	return int(*values.ReplicaCount), nil
}

func (c *fleetShutdownSwiss) composeCorrectedRestore(ctx context.Context, member fleetMemberInput, archived fleetShutdownPlan, replicas int) (string, error) {
	form := make(map[string]any)
	mergeFleetValueMap(form, archived.Layers["form"])
	edits := make(map[string]any)
	mergeFleetValueMap(edits, archived.Layers["edit"])
	values := mergeFleetValues(archived.Layers)
	preserveFleetNodeSelectorTerms(edits, values)

	count := json.Number(strconv.Itoa(replicas))
	form["replicaCount"] = count
	if _, present := edits["replicaCount"]; present {
		edits["replicaCount"] = count
	}
	editJSON, err := json.Marshal(edits)
	if err != nil {
		return "", err
	}
	body := map[string]any{
		"fromRelease": member.Release,
		"namespace":   member.Namespace,
		"overrides":   form,
		"editsYAML":   string(editJSON),
	}
	if version, _ := archived.Source["version"].(string); version != "" {
		body["version"] = version
	}
	if version, _ := archived.Chart["version"].(string); version != "" {
		body["chartVersion"] = version
	}
	if resource, _ := fleetValue(values, "model", "gpuResource").(string); resource != "" {
		body["gpuResource"] = resource
	}
	if archived.AdditionalAnnotations != nil {
		body["additionalAnnotations"] = archived.AdditionalAnnotations
	}
	var next fleetShutdownPlan
	if err := c.call(ctx, "plans", nil, body, &next, 35*time.Second); err != nil {
		return "", fmt.Errorf("prepare the pre-shutdown engine replica count: %w", err)
	}
	nextSource, originalSource := maps.Clone(next.Source), maps.Clone(archived.Source)
	delete(nextSource, "ref")
	delete(originalSource, "ref")
	values["replicaCount"] = count
	if next.Hash == "" || next.Hash == archived.Hash || next.Release != archived.Release ||
		!reflect.DeepEqual(nextSource, originalSource) || !reflect.DeepEqual(next.Chart, archived.Chart) ||
		!maps.Equal(next.AdditionalAnnotations, archived.AdditionalAnnotations) ||
		!reflect.DeepEqual(mergeFleetValues(next.Layers), values) {
		return "", errors.New("the corrected Plan changes settings outside the pre-shutdown engine replica count")
	}
	return next.Hash, nil
}

func (c *fleetShutdownSwiss) diffRestore(ctx context.Context, member fleetMemberInput, state *fleetShutdownMemberState, target fleetStartupRestorePlan) (fleetShutdownDiff, error) {
	switch target.Action {
	case "rollback":
		return c.restoreDiff(ctx, member, state)
	case "apply":
		return c.diff(ctx, target.PlanHash)
	default:
		return fleetShutdownDiff{}, errors.New("the startup Plan has an invalid Swiss action")
	}
}

func (c *fleetShutdownSwiss) applyRestore(ctx context.Context, member fleetMemberInput, state *fleetShutdownMemberState, target fleetStartupRestorePlan, note string, revision int) error {
	switch target.Action {
	case "rollback":
		return c.restoreApply(ctx, member, state, note, revision)
	case "apply":
		return c.apply(ctx, target.PlanHash, state.Backend, note, revision)
	default:
		return errors.New("the startup Plan has an invalid Swiss action")
	}
}
