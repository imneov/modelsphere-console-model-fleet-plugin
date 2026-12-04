package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/uuid"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
)

const (
	fleetShutdownPoll        = 2 * time.Second
	fleetShutdownGatewayWait = 2 * time.Minute
	fleetShutdownApplyWait   = 16 * time.Minute
	fleetShutdownUncertain   = 30 * time.Second
	fleetShutdownPodWait     = 5 * time.Minute
	fleetShutdownConcurrency = 4
)

func (s *Server) runFleetShutdowns(ctx context.Context) {
	err := s.fleetShutdown.runLeader(ctx, s.reconcileFleetShutdowns)
	if err != nil {
		s.log.Error("fleet shutdown worker stopped", "error", err)
	}
}

func (s *Server) reconcileFleetShutdowns(ctx context.Context) {
	poll := time.NewTicker(fleetShutdownPoll)
	defer poll.Stop()
	workers := make(chan struct{}, fleetShutdownConcurrency)
	var active sync.Map
	var done sync.WaitGroup
	offset := 0
	var nextRetentionCheck time.Time
	defer done.Wait()
	for ctx.Err() == nil {
		now := time.Now()
		checkRetention := !now.Before(nextRetentionCheck)
		if checkRetention {
			nextRetentionCheck = now.Add(time.Hour)
		}
		offset = s.scanFleetShutdowns(ctx, workers, &active, &done, offset, checkRetention)
		select {
		case <-ctx.Done():
			return
		case <-poll.C:
		}
	}
}

func (s *Server) scanFleetShutdowns(ctx context.Context, workers chan struct{}, active *sync.Map, done *sync.WaitGroup, offset int, checkRetention bool) int {
	read, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	records, err := s.fleetShutdown.list(read)
	if err != nil && ctx.Err() == nil {
		s.log.Warn("list fleet shutdown operations", "error", err)
	}
	if len(records) == 0 {
		return 0
	}
	for i := range records {
		index := (i + offset) % len(records)
		record := records[index]
		op := record.Operation
		starting := op.Startup != nil && op.Startup.Phase != startupCompleted
		if op.Phase == shutdownCompleted && !starting {
			if checkRetention && !op.CompletedAt.IsZero() && time.Since(op.CompletedAt) >= fleetShutdownRetention {
				if err := s.retireFleetShutdown(read, record); err != nil && !apierrors.IsNotFound(err) && !apierrors.IsConflict(err) {
					s.log.Warn("delete completed fleet shutdown", "operation", op.ID, "error", err)
				}
			}
			continue
		}
		if op.Phase == shutdownBlocked || starting && op.Startup.Phase == startupBlocked || ctx.Err() != nil {
			continue
		}
		select {
		case workers <- struct{}{}:
		default:
			return index
		}
		if _, running := active.LoadOrStore(op.ID, true); running {
			<-workers
			continue
		}
		done.Add(1)
		go func() {
			defer done.Done()
			defer func() {
				active.Delete(op.ID)
				<-workers
			}()
			if op.Deleting {
				s.advanceFleetDeletion(ctx, record)
			} else if starting {
				s.advanceFleetStartup(ctx, record)
			} else {
				s.advanceFleetShutdown(ctx, record)
			}
		}()
	}
	return (offset + 1) % len(records)
}

func (s *Server) retireFleetShutdown(ctx context.Context, record *fleetShutdownRecord) error {
	op := record.Operation
	scope, err := s.fleetScope(op.TargetID)
	if err != nil {
		return err
	}
	kube, err := s.fleetKube(scope)
	if err != nil {
		return err
	}
	clusterUID, err := kube.ClusterUID(ctx)
	if err != nil {
		return err
	}
	if clusterUID != op.ClusterUID || scope.config.Namespace != op.Namespace {
		return errors.New("cannot retire shutdown progress against a different target")
	}
	obj, err := kube.GetModelFleet(ctx, op.Namespace, op.FleetName)
	if err != nil && !apierrors.IsNotFound(err) {
		return err
	}
	if !op.Deleting && err == nil && op.visibleFor(obj) && fleetMembersDisabled(obj) {
		saved := readFleetShutdownSummary(obj)
		if saved == nil || saved.ID != op.ID {
			summary, err := json.Marshal(fleetShutdownSummary{Generation: obj.GetGeneration(), Result: op.fleetShutdownView})
			if err != nil {
				return err
			}
			patch, err := json.Marshal(map[string]any{"metadata": map[string]any{
				"resourceVersion": obj.GetResourceVersion(),
				"annotations":     map[string]string{fleetShutdownResultAnnotation: string(summary)},
			}})
			if err != nil {
				return err
			}
			fleets := kube.Dynamic().Resource(cluster.ModelFleetsGVR).Namespace(op.Namespace)
			if _, err := fleets.Patch(ctx, op.FleetName, types.MergePatchType, patch, metav1.PatchOptions{}); err != nil {
				return err
			}
		}
		if op.Startup == nil {
			if _, err := op.startupSnapshot(obj); err == nil {
				return nil
			}
		}
	}
	return s.fleetShutdown.delete(ctx, record)
}

func (s *Server) advanceFleetShutdown(ctx context.Context, record *fleetShutdownRecord) {
	op := record.Operation.copy()
	if len(op.Members) == 0 || len(op.Members) != len(op.MemberStates) {
		s.blockFleetShutdown(ctx, record, op, errors.New("stored member progress is invalid"))
		return
	}
	scope, err := s.fleetScope(op.TargetID)
	if err == nil && scope.config.Namespace != op.Namespace {
		err = errors.New("Fleet target namespace changed")
	}
	if err != nil {
		forgetShutdownObservations(&op)
		s.blockFleetShutdown(ctx, record, op, err)
		return
	}
	kube, err := s.fleetKube(scope)
	if err != nil {
		forgetShutdownObservations(&op)
		s.blockFleetShutdown(ctx, record, op, err)
		return
	}
	client, err := s.newFleetShutdownSwiss(ctx, scope.config.SwissBackend, kube)
	if err == nil && client.clusterUID != op.ClusterUID {
		err = errors.New("the configured target now points to a different cluster")
	}
	if err != nil {
		forgetShutdownObservations(&op)
		s.blockFleetShutdown(ctx, record, op, err)
		return
	}
	obj, err := currentShutdownFleet(ctx, kube, op)
	if err != nil {
		forgetShutdownObservations(&op)
		s.blockFleetShutdown(ctx, record, op, err)
		return
	}
	switch op.Phase {
	case shutdownPending:
		if err := checkShutdownRouteSharing(ctx, kube, op); err != nil {
			s.blockFleetShutdown(ctx, record, op, err)
			return
		}
		preflightFleetShutdown(ctx, client, &op)
	case shutdownWithdrawing:
		if err := s.withdrawForShutdown(ctx, kube, obj, &op); err != nil {
			s.blockFleetShutdown(ctx, record, op, err)
			return
		}
	case shutdownScaling, shutdownVerifying:
		if !confirmShutdownGateway(&op, obj) {
			if op.Gateway.State == "pending" {
				op.Phase, op.Message = shutdownWithdrawing, "Waiting for the gateway to confirm withdrawal again"
				op.WithdrawalStarted = time.Now().UTC()
				s.saveFleetShutdown(ctx, record, op)
			} else {
				s.blockFleetShutdown(ctx, record, op, errors.New("the gateway no longer confirms withdrawal"))
			}
			return
		}
		s.reconcileShutdownMembers(ctx, record, client, &op)
		return
	default:
		s.blockFleetShutdown(ctx, record, op, errors.New("invalid shutdown phase"))
		return
	}
	s.saveFleetShutdown(ctx, record, op)
}

func forgetShutdownObservations(op *fleetShutdownOperation) {
	op.Gateway = fleetShutdownGateway{State: "unknown"}
	for i := range op.Members {
		op.Members[i].Engine, op.Members[i].Cart = nil, nil
	}
}

func currentShutdownFleet(ctx context.Context, kube *cluster.Kube, op fleetShutdownOperation) (*unstructured.Unstructured, error) {
	read, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	obj, err := kube.GetModelFleet(read, op.Namespace, op.FleetName)
	if err != nil {
		return nil, fmt.Errorf("read Fleet before continuing shutdown: %w", err)
	}
	if obj.GetDeletionTimestamp() != nil || string(obj.GetUID()) != op.FleetUID ||
		shutdownSpecHash(obj) != op.SpecHash || !op.acceptsGeneration(obj) {
		return nil, fleetShutdownChanged()
	}
	return obj, nil
}

func checkShutdownRouteSharing(ctx context.Context, kube *cluster.Kube, op fleetShutdownOperation) error {
	read, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	fleets, err := kube.ListModelFleets(read, op.Namespace)
	if err != nil {
		return fmt.Errorf("verify that member routes are exclusive to this Fleet: %w", err)
	}
	routes := make(map[string]bool, len(op.MemberStates))
	for _, member := range op.MemberStates {
		routes[member.Route] = true
	}
	for _, fleet := range fleets {
		if string(fleet.GetUID()) == op.FleetUID {
			continue
		}
		members, _, _ := unstructured.NestedSlice(fleet.Object, "spec", "members")
		for _, item := range members {
			member, ok := item.(map[string]any)
			if !ok {
				continue
			}
			ref, _, _ := unstructured.NestedString(member, "backend", "modelRouteRef")
			ns, name, err := fleetReference(ref, fleet.GetNamespace())
			if err == nil && routes[ns+"/"+name] {
				return fmt.Errorf("Fleet %s also references member ModelRoute %s/%s", fleet.GetName(), ns, name)
			}
		}
	}
	return nil
}

func preflightFleetShutdown(ctx context.Context, client *fleetShutdownSwiss, op *fleetShutdownOperation) {
	op.Message = "Checking member deployments and shutdown plans"
	blocked := false
	for i := range op.Members {
		member, state := &op.Members[i], &op.MemberStates[i]
		obs, err := observeShutdownMember(ctx, client, op.Model, member, state.Route)
		switch {
		case err != nil:
		case !obs.Status.applied():
			err = errors.New("member release is not currently applied")
		case !workloadsKnown(obs):
			err = errors.New("vLLM or SGLang and CART workload counts could not be verified")
		default:
			err = prepareShutdownMember(ctx, client, member.fleetMemberInput, state, obs)
		}
		if err != nil {
			blocked = true
			member.Phase, member.Error = shutdownBlocked, err.Error()
		}
	}
	if blocked {
		op.Phase, op.Message = shutdownBlocked, "Member preflight failed"
		return
	}
	op.Prepared = true
	op.Phase, op.Message = shutdownWithdrawing, "Checking and withdrawing the Fleet gateway"
}

func prepareShutdownMember(ctx context.Context, client *fleetShutdownSwiss, member fleetMemberInput, state *fleetShutdownMemberState, obs *fleetShutdownObservation) error {
	state.RouteUID, state.ReleaseUID, state.Backend = obs.RouteUID, obs.Status.UID, obs.Status.Backend
	state.StartRevision, state.StartPlan = obs.Status.Revision, obs.Plan.Hash
	if obs.Plan.stopped() && workloadsDesiredZero(obs) {
		state.StopPlan = obs.Plan.Hash
		return nil
	}
	hash, err := client.composeStop(ctx, member, obs)
	if err != nil {
		return err
	}
	diff, err := client.diff(ctx, hash)
	if err != nil {
		return err
	}
	if diff.Revision != obs.Status.Revision || !diff.Changed {
		return errors.New("Swiss Diff does not confirm shutdown for the current member revision")
	}
	state.StopPlan = hash
	return nil
}

func (s *Server) withdrawForShutdown(ctx context.Context, kube *cluster.Kube, obj *unstructured.Unstructured, op *fleetShutdownOperation) error {
	indexes, err := fleetWithdrawalMembers(obj)
	if err != nil {
		return err
	}
	if op.WithdrawalStarted.IsZero() {
		op.WithdrawalStarted = time.Now().UTC()
		return nil
	}
	if len(indexes) != 0 {
		if time.Since(op.WithdrawalStarted) >= fleetShutdownGatewayWait {
			return errors.New("timed out while withdrawing the Fleet gateway")
		}
		if err := checkShutdownRouteSharing(ctx, kube, *op); err != nil {
			return err
		}
		write, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		if _, err := kube.DisableModelFleetMembers(write, obj, indexes); err != nil && !apierrors.IsConflict(err) && !apierrors.IsInvalid(err) {
			return fmt.Errorf("withdraw the Fleet gateway: %w", err)
		}
		return nil
	}
	op.WithdrawGeneration = obj.GetGeneration()
	if confirmShutdownGateway(op, obj) {
		op.Phase, op.Message = shutdownScaling, "Scaling member deployments"
		return nil
	}
	if op.Gateway.State == "unknown" {
		return errors.New("the gateway reported that withdrawal failed")
	}
	if time.Since(op.WithdrawalStarted) >= fleetShutdownGatewayWait {
		op.Gateway.State = "unknown"
		return errors.New("timed out waiting for gateway withdrawal")
	}
	return nil
}

func confirmShutdownGateway(op *fleetShutdownOperation, obj *unstructured.Unstructured) bool {
	op.Gateway = fleetShutdownGateway{State: "pending"}
	if !fleetMembersDisabled(obj) {
		return false
	}
	observed, _, _ := unstructured.NestedInt64(obj.Object, "status", "observedGeneration")
	conditions, _, _ := unstructured.NestedSlice(obj.Object, "status", "conditions")
	for _, item := range conditions {
		condition, ok := item.(map[string]any)
		if !ok || condition["type"] != "GatewaySynced" {
			continue
		}
		generation, found, _ := unstructured.NestedInt64(condition, "observedGeneration")
		if !found {
			generation = observed
		}
		if generation != obj.GetGeneration() {
			continue
		}
		op.Gateway.Message, _ = condition["message"].(string)
		if condition["status"] == "True" && condition["reason"] == "AllMembersDisabled" {
			op.Gateway.State = "withdrawn"
			return true
		}
		if condition["status"] == "False" {
			op.Gateway.State = "unknown"
		}
		return false
	}
	return false
}

func (s *Server) reconcileShutdownMembers(ctx context.Context, record *fleetShutdownRecord, client *fleetShutdownSwiss, op *fleetShutdownOperation) {
	next := -1
	var nextObservation *fleetShutdownObservation
	for i := range op.Members {
		member, state := &op.Members[i], &op.MemberStates[i]
		if member.Phase == shutdownBlocked {
			continue
		}
		obs, err := observeShutdownMember(ctx, client, op.Model, member, state.Route)
		if err == nil && (obs.RouteUID != state.RouteUID || obs.Status.UID != state.ReleaseUID || obs.Status.Backend != state.Backend) {
			err = errors.New("member release or ModelRoute was replaced during shutdown")
		}
		if err == nil {
			var apply bool
			apply, err = reconcileShutdownMember(ctx, client, member, state, obs)
			if apply && next < 0 {
				next, nextObservation = i, obs
			}
		}
		if err != nil {
			member.Phase, member.Error = shutdownBlocked, err.Error()
		}
	}
	if next >= 0 {
		op.Phase, op.Message = shutdownScaling, "Scaling member deployments"
		s.applyFleetShutdownMember(ctx, record, op, next, client, nextObservation)
		return
	}
	allStopped, inProgress := true, false
	for _, member := range op.Members {
		allStopped = allStopped && member.Phase == shutdownStopped
		inProgress = inProgress || (member.Phase != shutdownStopped && member.Phase != shutdownBlocked)
	}
	switch {
	case allStopped:
		obj, err := currentShutdownFleet(ctx, client.kube, *op)
		if err != nil || !confirmShutdownGateway(op, obj) {
			s.blockFleetShutdown(ctx, record, *op, errors.New("gateway withdrawal could not be verified at completion"))
			return
		}
		op.Phase, op.Message = shutdownCompleted, "Gateway withdrawn and member Pods stopped"
		op.CompletedAt = time.Now().UTC()
	case inProgress:
		op.Phase, op.Message = shutdownVerifying, "Checking member deployment and Pod counts"
	default:
		op.Phase, op.Message = shutdownBlocked, "Shutdown is incomplete"
	}
	s.saveFleetShutdown(ctx, record, *op)
}

func observeShutdownMember(ctx context.Context, client *fleetShutdownSwiss, model string, member *fleetShutdownMemberView, route string) (*fleetShutdownObservation, error) {
	obs, err := client.observe(ctx, member.fleetMemberInput, route, model)
	if obs != nil {
		member.Engine, member.Cart = &obs.Engine, &obs.Cart
	} else {
		member.Engine, member.Cart = nil, nil
	}
	return obs, err
}

func reconcileShutdownMember(ctx context.Context, client *fleetShutdownSwiss, member *fleetShutdownMemberView, state *fleetShutdownMemberState, obs *fleetShutdownObservation) (bool, error) {
	status, attempt := obs.Status, state.Attempt
	matchingAttempt := attempt.Note != "" && status.PlanStatus != nil && status.PlanStatus.Action == "apply" && status.PlanStatus.Note == attempt.Note
	targetPlan := obs.Plan.Hash == state.StopPlan && obs.Plan.stopped()
	startPlan := obs.Plan.Hash == state.StartPlan && status.Revision == state.StartRevision
	if attempt.Note == "" {
		if !status.applied() || !startPlan {
			return false, errors.New("member release revision or Plan changed after preflight")
		}
		if targetPlan && workloadsDesiredZero(obs) {
			return false, verifyShutdownMember(member, state, obs)
		}
		return true, nil
	}
	if matchingAttempt && targetPlan {
		if status.applied() || state.VerifiedRevision == status.Revision && !status.pending() {
			return false, verifyShutdownMember(member, state, obs)
		}
		if status.failed() && !status.pending() {
			if state.Retry {
				return true, nil
			}
			message := "Swiss Apply failed for this shutdown"
			if attempt.Error != "" {
				message += ": " + attempt.Error
			}
			return false, errors.New(message)
		}
		if status.pending() {
			if status.HelmStatus == "deployed" && status.Revision > attempt.Revision {
				if completed, _ := client.completedApply(ctx, member.fleetMemberInput, attempt.Note, state.StopPlan, status.Revision); completed {
					return false, verifyShutdownMember(member, state, obs)
				}
			}
			member.Phase = shutdownVerifying
			if time.Since(attempt.StartedAt) < fleetShutdownApplyWait {
				return false, nil
			}
			return false, errors.New("Swiss still reports an unfinished Apply for this shutdown")
		}
	}
	if startPlan && status.applied() {
		member.Phase = shutdownVerifying
		if attempt.Acknowledged {
			if time.Since(attempt.StartedAt) < fleetShutdownApplyWait {
				return false, nil
			}
			return false, errors.New("Swiss acknowledged Apply but the member did not report the shutdown Plan")
		}
		if time.Since(attempt.StartedAt) < fleetShutdownUncertain {
			return false, nil
		}
		if state.Retry || attempt.Error == "" {
			return true, nil
		}
		return false, fmt.Errorf("Swiss did not confirm Apply: %s", attempt.Error)
	}
	return false, errors.New("Swiss release changed outside the confirmed shutdown attempt")
}

func verifyShutdownMember(member *fleetShutdownMemberView, state *fleetShutdownMemberState, obs *fleetShutdownObservation) error {
	if workloadsStopped(obs) {
		member.Phase, member.Error = shutdownStopped, ""
		return nil
	}
	if state.VerifiedFrom.IsZero() {
		state.VerifiedFrom = time.Now().UTC()
	}
	member.Phase = shutdownVerifying
	if time.Since(state.VerifiedFrom) >= fleetShutdownPodWait {
		return errors.New("engine or CART workload was not verified stopped before the timeout")
	}
	return nil
}

func workloadsKnown(obs *fleetShutdownObservation) bool {
	return obs.Engine.Desired != nil && obs.Engine.Pods != nil && obs.Cart.Desired != nil && obs.Cart.Pods != nil
}

func workloadsDesiredZero(obs *fleetShutdownObservation) bool {
	return obs.Engine.Desired != nil && *obs.Engine.Desired == 0 && obs.Cart.Desired != nil && *obs.Cart.Desired == 0
}

func workloadsStopped(obs *fleetShutdownObservation) bool {
	return workloadsKnown(obs) && workloadsDesiredZero(obs) && *obs.Engine.Pods == 0 && *obs.Cart.Pods == 0
}

func (s *Server) applyFleetShutdownMember(ctx context.Context, record *fleetShutdownRecord, op *fleetShutdownOperation, index int, client *fleetShutdownSwiss, obs *fleetShutdownObservation) {
	member, state := &op.Members[index], &op.MemberStates[index]
	diff, err := client.diff(ctx, state.StopPlan)
	if err != nil {
		hash, rebuildErr := client.composeStop(ctx, member.fleetMemberInput, obs)
		if rebuildErr == nil && hash == state.StopPlan {
			diff, err = client.diff(ctx, hash)
		}
	}
	switch {
	case err != nil:
	case diff.Revision != obs.Status.Revision:
		err = errors.New("member release revision changed during shutdown Diff")
	case !diff.Changed:
		if obs.Plan.Hash == state.StopPlan && obs.Plan.stopped() && workloadsDesiredZero(obs) {
			state.VerifiedRevision = diff.Revision
			err = verifyShutdownMember(member, state, obs)
			break
		}
		err = errors.New("Swiss Diff did not confirm the remaining shutdown changes")
	case state.Backend == "helm" && state.Attempt.Note != "" && diff.Revision == state.Attempt.Revision && obs.Plan.Hash == state.StopPlan:
		err = errors.New("repeating Helm Apply at the same revision could overwrite the previous Plan archive")
	default:
		err = s.submitShutdownApply(ctx, record, op, index, client, diff)
		if err == nil {
			return
		}
	}
	if err != nil {
		member.Phase, member.Error = shutdownBlocked, err.Error()
	}
	s.saveFleetShutdown(ctx, record, *op)
}

func (s *Server) submitShutdownApply(ctx context.Context, record *fleetShutdownRecord, op *fleetShutdownOperation, index int, client *fleetShutdownSwiss, diff fleetShutdownDiff) error {
	if err := checkShutdownRouteSharing(ctx, client.kube, *op); err != nil {
		return err
	}
	obj, err := currentShutdownFleet(ctx, client.kube, *op)
	if err != nil {
		return err
	}
	if !confirmShutdownGateway(op, obj) {
		return errors.New("gateway withdrawal changed before member Apply")
	}
	member, state := &op.Members[index], &op.MemberStates[index]
	member.Phase, member.Error = shutdownScaling, ""
	state.Retry, state.VerifiedFrom = false, time.Time{}
	state.VerifiedRevision = 0
	state.Attempt = fleetShutdownAttempt{
		Note:     "inference-fleets:shutdown:" + op.ID + ":" + string(uuid.NewUUID()),
		Revision: diff.Revision, StartedAt: time.Now().UTC(),
	}
	saved := s.saveFleetShutdown(ctx, record, *op)
	if saved == nil || ctx.Err() != nil {
		return nil
	}
	if err := client.apply(ctx, state.StopPlan, state.Backend, state.Attempt.Note, diff.Revision); err != nil {
		state.Attempt.Error = err.Error()
	} else {
		state.Attempt.Acknowledged = true
	}
	member.Phase = shutdownVerifying
	s.saveFleetShutdown(ctx, saved, *op)
	return nil
}

func (s *Server) blockFleetShutdown(ctx context.Context, record *fleetShutdownRecord, op fleetShutdownOperation, err error) {
	op.Phase, op.Message = shutdownBlocked, err.Error()
	s.saveFleetShutdown(ctx, record, op)
}

func (s *Server) saveFleetShutdown(ctx context.Context, record *fleetShutdownRecord, op fleetShutdownOperation) *fleetShutdownRecord {
	if reflect.DeepEqual(record.Operation, op) {
		return record
	}
	if ctx.Err() != nil {
		return nil
	}
	op.UpdatedAt = time.Now().UTC()
	save, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	saved, err := s.fleetShutdown.update(save, record, op)
	if err != nil {
		if !apierrors.IsConflict(err) {
			s.log.Warn("save fleet shutdown progress", "operation", op.ID, "error", err)
		}
		return nil
	}
	if record.Operation.Phase != op.Phase && (op.Phase == shutdownCompleted || op.Phase == shutdownBlocked) {
		event := "fleet shutdown outcome"
		if op.Deleting {
			event = "fleet deletion outcome"
		}
		s.log.Info(event, "operation", op.ID, "target", op.TargetID, "fleet", op.Namespace+"/"+op.FleetName,
			"actor", op.Actor, "phase", op.Phase, "message", op.Message)
	}
	return saved
}
