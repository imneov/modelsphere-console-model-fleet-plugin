package server

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/util/uuid"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
)

const fleetStartupReadinessWait = 25 * time.Minute

func (s *Server) advanceFleetStartup(ctx context.Context, record *fleetShutdownRecord) {
	op := record.Operation.copy()
	startup := op.Startup
	current := *record
	err := s.reconcileFleetStartup(ctx, &current, &op)
	if err != nil {
		startup.Phase, startup.Message = startupBlocked, err.Error()
	}
	s.saveFleetStartup(ctx, &current, op)
}

func (s *Server) reconcileFleetStartup(ctx context.Context, record *fleetShutdownRecord, op *fleetShutdownOperation) error {
	startup := op.Startup
	if len(startup.Members) != len(op.Members) || len(startup.MemberStates) != len(op.Members) || startup.FleetUID != op.FleetUID {
		return errors.New("stored startup member progress is invalid")
	}
	scope, err := s.fleetScope(op.TargetID)
	if err != nil {
		return err
	}
	if scope.config.Namespace != op.Namespace {
		return errors.New("Fleet target namespace changed")
	}
	kube, err := s.fleetKube(scope)
	if err != nil {
		return err
	}
	client, err := s.newFleetShutdownSwiss(ctx, scope.config.SwissBackend, kube)
	if err != nil {
		return err
	}
	if client.clusterUID != op.ClusterUID {
		return errors.New("the configured target now points to a different cluster")
	}
	obj, enabled, published, err := readFleetStartupTarget(ctx, kube, *op)
	if err != nil {
		return err
	}
	if published {
		return confirmPublishedFleetStartup(startup, obj)
	}
	if !confirmShutdownGateway(op, obj) {
		return errors.New("the Fleet gateway no longer confirms withdrawal")
	}
	if startup.Phase == startupPending {
		return prepareFleetStartup(ctx, client, op, enabled)
	}
	if startup.Phase != startupRestoring && startup.Phase != startupPublishing {
		return errors.New("invalid Fleet startup phase")
	}
	for i, member := range startup.Members {
		if member.fleetMemberInput != op.Members[i].fleetMemberInput {
			return errors.New("stored startup member no longer matches shutdown")
		}
	}
	allReady := true
	for i := range op.Members {
		memberEnabled := slices.Contains(enabled, op.Members[i].Name)
		ready, applyRevision, err := reconcileFleetStartupMember(ctx, client, op, i, memberEnabled)
		member := &startup.Members[i]
		if err != nil {
			member.Phase, member.Error = startupBlocked, err.Error()
			return fmt.Errorf("could not restore %s/%s: %w", member.Namespace, member.Release, err)
		}
		if applyRevision != 0 {
			if startup.Phase != startupRestoring {
				return errors.New("member restoration changed before gateway publication")
			}
			if err := s.submitFleetStartupRestore(ctx, record, op, i, client, applyRevision, memberEnabled); err != nil {
				member.Phase, member.Error = startupBlocked, err.Error()
				return fmt.Errorf("could not restore %s/%s: %w", member.Namespace, member.Release, err)
			}
			return nil
		}
		if ready {
			member.Phase, member.Error = "ready", ""
		} else {
			member.Phase, member.Error = startupRestoring, ""
			allReady = false
		}
	}
	if !allReady {
		startup.Message = "Waiting for member Deployments to become ready"
		if startup.ReadinessFrom.IsZero() {
			startup.ReadinessFrom = time.Now().UTC()
		}
		if time.Since(startup.ReadinessFrom) >= fleetStartupReadinessWait {
			return errors.New("member Deployments did not become ready before the timeout")
		}
		return nil
	}
	startup.Message = "Restoring the Fleet gateway"
	if startup.Phase == startupRestoring {
		startup.Phase, startup.PublishSince = startupPublishing, time.Now().UTC()
		return nil
	}
	if time.Since(startup.PublishSince) >= fleetShutdownGatewayWait {
		return errors.New("timed out while restoring the Fleet gateway")
	}
	if err := checkShutdownRouteSharing(ctx, kube, *op); err != nil {
		return err
	}
	if err := publishFleetStartupGateway(ctx, kube, obj, *op, enabled, startup.ID); err != nil && !apierrors.IsConflict(err) && !apierrors.IsInvalid(err) {
		return fmt.Errorf("restore the Fleet gateway: %w", err)
	}
	return nil
}

func readFleetStartupTarget(ctx context.Context, kube *cluster.Kube, op fleetShutdownOperation) (*unstructured.Unstructured, []string, bool, error) {
	read, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	obj, err := kube.GetModelFleet(read, op.Namespace, op.FleetName)
	if err != nil {
		return nil, nil, false, err
	}
	enabled, err := op.startupSnapshot(obj)
	if err != nil {
		return nil, nil, false, err
	}
	published, err := startupFleetGatewayState(obj, op, enabled, op.Startup.ID, !op.Startup.PublishSince.IsZero())
	return obj, enabled, published, err
}

func confirmPublishedFleetStartup(startup *fleetStartupOperation, obj *unstructured.Unstructured) error {
	ready, err := confirmFleetStartupGateway(obj)
	if err != nil {
		return err
	}
	if ready {
		startup.Phase, startup.Message, startup.CompletedAt = startupCompleted, "", time.Now().UTC()
	} else if time.Since(startup.PublishSince) >= fleetShutdownGatewayWait {
		return errors.New("the Fleet gateway did not confirm readiness before the timeout")
	}
	return nil
}

func observeFleetStartupMember(ctx context.Context, client *fleetShutdownSwiss, op *fleetShutdownOperation, index int) (*fleetShutdownObservation, error) {
	member, state := op.Members[index].fleetMemberInput, &op.MemberStates[index]
	obs, err := client.observe(ctx, member, state.Route, op.Model)
	if err == nil && (obs.RouteUID != state.RouteUID || obs.Status.UID != state.ReleaseUID || obs.Status.Backend != state.Backend) {
		err = errors.New("member release or ModelRoute was replaced after shutdown")
	}
	return obs, err
}

func verifyFleetStartupStopped(ctx context.Context, client *fleetShutdownSwiss, member fleetMemberInput, state *fleetShutdownMemberState, obs *fleetShutdownObservation) error {
	invalid := errors.New("the member no longer matches the verified shutdown deployment")
	if obs.Plan.Hash != state.StopPlan || !obs.Plan.stopped() || !workloadsStopped(obs) {
		return invalid
	}
	status := obs.Status
	if state.StartPlan == state.StopPlan && status.Revision == state.StartRevision && status.applied() {
		return nil
	}
	if state.VerifiedRevision == status.Revision && !status.pending() {
		return nil
	}
	attempt := state.Attempt
	if attempt.Note == "" || status.PlanStatus == nil || status.PlanStatus.Action != "apply" || status.PlanStatus.Note != attempt.Note ||
		status.Revision <= attempt.Revision {
		return invalid
	}
	if status.applied() {
		return nil
	}
	if status.pending() && status.HelmStatus == "deployed" {
		if done, _ := client.completedApply(ctx, member, attempt.Note, state.StopPlan, status.Revision); done {
			return nil
		}
	}
	return invalid
}

func prepareFleetStartup(ctx context.Context, client *fleetShutdownSwiss, op *fleetShutdownOperation, enabled []string) error {
	if err := checkShutdownRouteSharing(ctx, client.kube, *op); err != nil {
		return err
	}
	states := make([]fleetStartupMemberState, len(op.Members))
	for i := range op.Members {
		member, state := op.Members[i].fleetMemberInput, &op.MemberStates[i]
		obs, err := observeFleetStartupMember(ctx, client, op, i)
		if err == nil {
			err = verifyFleetStartupStopped(ctx, client, member, state, obs)
		}
		if err == nil && state.StartPlan != state.StopPlan {
			states[i].Restore, err = client.prepareRestore(ctx, member, state, slices.Contains(enabled, member.Name))
		}
		if err != nil {
			progress := &op.Startup.Members[i]
			progress.Phase, progress.Error = startupBlocked, err.Error()
			return fmt.Errorf("could not check %s/%s: %w", member.Namespace, member.Release, err)
		}
		states[i].StoppedRevision = obs.Status.Revision
	}
	op.Startup.MemberStates = states
	op.Startup.Phase, op.Startup.Message = startupRestoring, "Restoring member deployments"
	return nil
}

func reconcileFleetStartupMember(ctx context.Context, client *fleetShutdownSwiss, op *fleetShutdownOperation, index int, enabled bool) (ready bool, applyRevision int, err error) {
	member, shutdown := op.Members[index].fleetMemberInput, &op.MemberStates[index]
	state := &op.Startup.MemberStates[index]
	obs, err := observeFleetStartupMember(ctx, client, op, index)
	if err != nil {
		return false, 0, err
	}
	if state.Attempt.Note == "" {
		if obs.Status.Revision != state.StoppedRevision {
			return false, 0, errors.New("member revision changed after startup preflight")
		}
		if err := verifyFleetStartupStopped(ctx, client, member, shutdown, obs); err != nil {
			return false, 0, err
		}
		if shutdown.StartPlan == shutdown.StopPlan {
			return true, 0, nil
		}
		return false, obs.Status.Revision, nil
	}
	status, attempt := obs.Status, state.Attempt
	target := state.Restore
	legacy := target.PlanHash == ""
	if legacy {
		target = fleetStartupRestorePlan{PlanHash: shutdown.StartPlan, Action: "rollback"}
	}
	matching := obs.Plan.Hash == target.PlanHash && status.PlanStatus != nil &&
		status.PlanStatus.Action == target.Action && status.PlanStatus.Note == attempt.Note
	if matching && status.failed() {
		return false, 0, errors.New("Swiss could not restore the pre-shutdown deployment")
	}
	if matching && status.Revision > attempt.Revision {
		applied := status.applied()
		if !applied && status.pending() && status.HelmStatus == "deployed" {
			switch target.Action {
			case "rollback":
				applied, _ = client.completedRestore(ctx, member, attempt.Note, target.PlanHash, status.Revision)
			case "apply":
				applied, _ = client.completedApply(ctx, member, attempt.Note, target.PlanHash, status.Revision)
			}
		}
		if applied {
			if !enabled {
				return true, 0, nil
			}
			if obs.Engine.Desired != nil && *obs.Engine.Desired == 0 {
				archivedReplicas, known := fleetRestoreReplicaCount(mergeFleetValues(obs.Plan.Layers))
				if legacy && shutdown.Backend == "helm" && status.Revision == attempt.Revision+1 &&
					obs.Engine.Pods != nil && *obs.Engine.Pods == 0 && known && archivedReplicas == 0 {
					if state.RepairApproved {
						return false, status.Revision, nil
					}
					return false, 0, errors.New("回滚后的引擎仍为零副本，继续开机可按关机前生效的副本数恢复。")
				}
				if shutdown.Backend == "helm" {
					return false, 0, errors.New("部署完成后推理引擎的期望副本仍为零。")
				}
			}
			if !legacy && obs.Engine.Desired != nil && fleetValue(mergeFleetValues(obs.Plan.Layers), "scaler", "enabled") != true &&
				*obs.Engine.Desired != target.EngineReplicas {
				return false, 0, errors.New("推理引擎的期望副本数与已核验的恢复计划不一致。")
			}
			ready, err := client.startMemberReady(ctx, member, obs)
			return ready, 0, err
		}
	}
	beforeHash := state.BeforeHash
	if beforeHash == "" {
		beforeHash = shutdown.StopPlan
	}
	if !matching && (status.Revision != attempt.Revision || obs.Plan.Hash != beforeHash) {
		return false, 0, errors.New("member deployment changed outside this Fleet startup")
	}
	if time.Since(attempt.StartedAt) >= fleetShutdownApplyWait || attempt.Error != "" && !matching && time.Since(attempt.StartedAt) >= fleetShutdownUncertain {
		return false, 0, errors.New("Swiss did not confirm restoration of the pre-shutdown deployment")
	}
	return false, 0, nil
}

func (s *Server) submitFleetStartupRestore(ctx context.Context, record *fleetShutdownRecord, op *fleetShutdownOperation, index int, client *fleetShutdownSwiss, revision int, enabled bool) error {
	member, state := &op.Startup.Members[index], &op.Startup.MemberStates[index]
	shutdown := &op.MemberStates[index]
	target := state.Restore
	if target.PlanHash == "" {
		prepared, err := client.prepareRestore(ctx, member.fleetMemberInput, shutdown, enabled)
		if err != nil {
			return err
		}
		if state.Attempt.Note != "" && (!state.RepairApproved || prepared.Action != "apply") {
			return errors.New("未能核验需要修正的关机前副本配置。")
		}
		target = prepared
	}
	diff, err := client.diffRestore(ctx, member.fleetMemberInput, shutdown, target)
	if err != nil && target.Action == "apply" && state.Restore.PlanHash != "" {
		rebuilt, rebuildErr := client.prepareRestore(ctx, member.fleetMemberInput, shutdown, enabled)
		if rebuildErr == nil && rebuilt == target {
			diff, err = client.diffRestore(ctx, member.fleetMemberInput, shutdown, target)
		}
	}
	if err != nil {
		return err
	}
	if !diff.Changed || diff.Revision != revision {
		return errors.New("Swiss Diff did not confirm restoration against the verified member revision")
	}
	obj, _, published, err := readFleetStartupTarget(ctx, client.kube, *op)
	if err != nil {
		return err
	}
	if published || !confirmShutdownGateway(op, obj) {
		return errors.New("the Fleet gateway no longer confirms withdrawal")
	}
	if err := checkShutdownRouteSharing(ctx, client.kube, *op); err != nil {
		return err
	}
	member.Phase, member.Error = startupRestoring, ""
	op.Startup.Message = "Restoring member deployments"
	op.Startup.ReadinessFrom = time.Time{}
	state.Restore, state.RepairApproved = target, false
	state.BeforeHash = shutdown.StopPlan
	if state.Attempt.Note != "" {
		state.BeforeHash = shutdown.StartPlan
	}
	state.Attempt = fleetShutdownAttempt{
		Note:     "inference-fleets:startup:" + op.Startup.ID + ":" + string(uuid.NewUUID()),
		Revision: diff.Revision, StartedAt: time.Now().UTC(),
	}
	saved := s.saveFleetStartup(ctx, record, *op)
	if saved == nil {
		return nil
	}
	*record = *saved
	if ctx.Err() != nil {
		return nil
	}
	if err := client.applyRestore(ctx, member.fleetMemberInput, shutdown, target, state.Attempt.Note, diff.Revision); err != nil {
		state.Attempt.Error = err.Error()
	} else {
		state.Attempt.Acknowledged = true
	}
	return nil
}

func (s *Server) saveFleetStartup(ctx context.Context, record *fleetShutdownRecord, op fleetShutdownOperation) *fleetShutdownRecord {
	if !reflect.DeepEqual(record.Operation.Startup, op.Startup) {
		op.Startup.UpdatedAt = time.Now().UTC()
	}
	saved := s.saveFleetShutdown(ctx, record, op)
	if saved != nil && record.Operation.Startup.Phase != op.Startup.Phase && (op.Startup.Phase == startupCompleted || op.Startup.Phase == startupBlocked) {
		s.log.Info("fleet startup outcome", "operation", op.Startup.ID, "target", op.TargetID, "fleet", op.Namespace+"/"+op.FleetName,
			"actor", op.Startup.Actor, "phase", op.Startup.Phase, "message", op.Startup.Message)
	}
	return saved
}
