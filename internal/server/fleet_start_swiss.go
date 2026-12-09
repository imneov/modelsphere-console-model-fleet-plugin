package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/fields"
)

func fleetStartReleasePath(member fleetMemberInput) string {
	return "releases/" + url.PathEscape(member.Namespace) + "/" + url.PathEscape(member.Release)
}

func (c *fleetShutdownSwiss) restorePlan(ctx context.Context, member fleetMemberInput, state *fleetShutdownMemberState) (fleetShutdownPlan, error) {
	var plan fleetShutdownPlan
	if state.StartRevision <= 0 || state.StartPlan == "" {
		return plan, errors.New("the member has no recorded pre-shutdown Plan")
	}
	path := fmt.Sprintf("%s/revisions/%d/plan", fleetStartReleasePath(member), state.StartRevision)
	if err := c.call(ctx, path, nil, nil, &plan, 35*time.Second); err != nil {
		return plan, fmt.Errorf("read the pre-shutdown Plan: %w", err)
	}
	if plan.Hash != state.StartPlan || plan.Release.Namespace != member.Namespace || plan.Release.Name != member.Release {
		return plan, errors.New("the archived Plan does not match the recorded pre-shutdown deployment")
	}
	return plan, nil
}

func (c *fleetShutdownSwiss) restoreDiff(ctx context.Context, member fleetMemberInput, state *fleetShutdownMemberState) (fleetShutdownDiff, error) {
	var result struct {
		fleetShutdownDiff
		ToRevision int `json:"toRevision"`
	}
	path := fmt.Sprintf("%s/revisions/%d/diff", fleetStartReleasePath(member), state.StartRevision)
	if err := c.call(ctx, path, nil, struct{}{}, &result, 5*time.Minute+5*time.Second); err != nil {
		return result.fleetShutdownDiff, err
	}
	if result.ToRevision != state.StartRevision || result.PlanHash != state.StartPlan || !result.Exists || result.Revision <= state.StartRevision {
		return result.fleetShutdownDiff, errors.New("Swiss Diff did not confirm the original Plan and the current member revision")
	}
	return result.fleetShutdownDiff, nil
}

func (c *fleetShutdownSwiss) restoreApply(ctx context.Context, member fleetMemberInput, state *fleetShutdownMemberState, note string, revision int) error {
	if state.StartPlan == "" || state.StartRevision <= 0 || revision <= state.StartRevision || note == "" {
		return errors.New("Swiss restore needs the original Plan, operation note and expected revision")
	}
	body := struct {
		ToRevision     int    `json:"toRevision"`
		ExpectRevision int    `json:"expectRevision"`
		Note           string `json:"note"`
	}{state.StartRevision, revision, note}
	var result struct {
		PlanHash string `json:"planHash"`
		Release  string `json:"release"`
		Status   string `json:"status"`
	}
	if err := c.call(ctx, fleetStartReleasePath(member)+"/rollback", nil, body, &result, 15*time.Minute+5*time.Second); err != nil {
		return err
	}
	if result.PlanHash != state.StartPlan || result.Release != member.Release || result.Status != "applied" && result.Status != "applying" && result.Status != "pending" {
		return errors.New("Swiss did not acknowledge the original member Plan")
	}
	return nil
}

func (c *fleetShutdownSwiss) completedRestore(ctx context.Context, member fleetMemberInput, note, planHash string, revision int) (bool, error) {
	var result struct {
		Runs []struct {
			Action   string `json:"action"`
			PlanHash string `json:"planHash"`
			Revision int    `json:"revision"`
			Note     string `json:"note"`
			Error    string `json:"error"`
		} `json:"runs"`
	}
	query := url.Values{"namespace": {member.Namespace}, "release": {member.Release}, "action": {"rollback"}}
	if err := c.call(ctx, "runs", query, nil, &result, 20*time.Second); err != nil {
		return false, err
	}
	for _, run := range result.Runs {
		if run.Note == note && run.PlanHash == planHash && run.Revision == revision && run.Action == "rollback" && run.Error == "" {
			return true, nil
		}
	}
	return false, nil
}

func (c *fleetShutdownSwiss) startMemberReady(ctx context.Context, member fleetMemberInput, obs *fleetShutdownObservation) (bool, error) {
	if !obs.RouteReady || !workloadsKnown(obs) || *obs.Engine.Desired <= 0 {
		return false, nil
	}
	values := mergeFleetValues(obs.Plan.Layers)
	if *obs.Cart.Desired == 0 && fleetValue(values, "cart", "enabled") != false {
		if replicas, ok := fleetValue(values, "cart", "replicas").(json.Number); ok {
			if planned, err := replicas.Int64(); err == nil && planned > 0 {
				return false, nil
			}
		}
	}
	read, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	deployments := c.kube.Dynamic().Resource(shutdownDeploymentsGVR).Namespace(member.Namespace)
	for _, workload := range []fleetShutdownWorkload{obs.Engine, obs.Cart} {
		if *workload.Pods < *workload.Desired || *workload.Desired == 0 && *workload.Pods != 0 {
			return false, nil
		}
		if workload.Deployment == "" {
			if *workload.Desired != 0 {
				return false, nil
			}
			continue
		}
		list, err := deployments.List(read, metav1.ListOptions{FieldSelector: fields.OneTermEqualSelector("metadata.name", workload.Deployment).String()})
		if err != nil {
			return false, fmt.Errorf("read member Deployment readiness: %w", err)
		}
		index := slices.IndexFunc(list.Items, func(deployment unstructured.Unstructured) bool {
			return deployment.GetName() == workload.Deployment
		})
		if index == -1 {
			return false, nil
		}
		deployment := &list.Items[index]
		annotations := deployment.GetAnnotations()
		if annotations["meta.helm.sh/release-name"] != member.Release || annotations["meta.helm.sh/release-namespace"] != member.Namespace || deployment.GetDeletionTimestamp() != nil {
			return false, errors.New("member Deployment ownership changed while waiting for readiness")
		}
		desired, _, desiredErr := unstructured.NestedInt64(deployment.Object, "spec", "replicas")
		observed, _, observedErr := unstructured.NestedInt64(deployment.Object, "status", "observedGeneration")
		available, _, availableErr := unstructured.NestedInt64(deployment.Object, "status", "availableReplicas")
		if desiredErr != nil || observedErr != nil || availableErr != nil {
			return false, errors.New("member Deployment reports invalid readiness")
		}
		if desired != int64(*workload.Desired) || observed < deployment.GetGeneration() || available < desired {
			return false, nil
		}
	}
	return true, nil
}
