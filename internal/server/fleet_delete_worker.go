package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

func (s *Server) advanceFleetDeletion(ctx context.Context, record *fleetShutdownRecord) {
	op := record.Operation.copy()
	fail := func(err error) { s.blockFleetShutdown(ctx, record, op, err) }
	scope, err := s.fleetScope(op.TargetID)
	if err != nil {
		fail(err)
		return
	}
	if scope.config.Namespace != op.Namespace {
		fail(errors.New("Fleet target namespace changed"))
		return
	}
	kube, err := s.fleetKube(scope)
	if err != nil {
		fail(err)
		return
	}
	client, err := s.newFleetShutdownSwiss(ctx, scope.config.SwissBackend, kube)
	if err != nil {
		fail(err)
		return
	}
	if client.clusterUID != op.ClusterUID {
		fail(errors.New("Fleet target cluster changed"))
		return
	}
	if access := s.consoleAccess(op.TargetID); access != nil {
		if op.AccessSite != "" && op.AccessSite != access.Site {
			fail(errors.New("Console Fleet authorization target changed"))
			return
		}
		op.AccessSite = access.Site
	}
	if op.Phase == deletionFleet {
		obj, err := kube.GetModelFleet(ctx, op.Namespace, op.FleetName)
		if apierrors.IsNotFound(err) {
			op.Phase, op.Message, op.CompletedAt = shutdownCompleted, "Fleet and member deployments deleted", time.Now().UTC()
			if op.NamespaceCleanupResult != "" {
				op.Message += ". " + op.NamespaceCleanupResult
			}
			s.saveFleetShutdown(ctx, record, op)
			return
		}
		if err != nil {
			fail(err)
			return
		}
		if string(obj.GetUID()) != op.FleetUID {
			fail(errors.New("Fleet was replaced during deletion"))
			return
		}
		if obj.GetDeletionTimestamp() != nil {
			if time.Since(op.DeleteAfter) > 20*time.Minute {
				fail(errors.New("Fleet finalizer has not completed; inspect autoconfig and continue deletion"))
			}
			return
		}
		// The worker may have stopped after persisting this phase and before submitting Delete.
		if err := checkShutdownRouteSharing(ctx, kube, op); err != nil {
			fail(err)
			return
		}
		if shutdownSpecHash(obj) != op.SpecHash || !op.acceptsGeneration(obj) || !confirmShutdownGateway(&op, obj) {
			fail(fleetShutdownChanged())
			return
		}
		if requireGrantCleanup(&op, deletionFleet) {
			s.saveFleetShutdown(ctx, record, op)
			return
		}
		if err := kube.DeleteModelFleet(ctx, obj); err != nil && !apierrors.IsNotFound(err) {
			fail(err)
		}
		return
	}
	obj, err := currentShutdownFleet(ctx, kube, op)
	if err != nil {
		fail(err)
		return
	}
	if err := checkShutdownRouteSharing(ctx, kube, op); err != nil {
		fail(err)
		return
	}
	switch op.Phase {
	case shutdownPending:
		for i := range op.Members {
			if err := prepareFleetDeletionMember(ctx, client, obj, &op, i); err != nil {
				op.Members[i].Phase, op.Members[i].Error = shutdownBlocked, err.Error()
				fail(err)
				return
			}
		}
		op.Prepared, op.Phase, op.Message = true, shutdownWithdrawing, "Withdrawing the Fleet gateway"
		requireGrantCleanup(&op, shutdownWithdrawing)
	case deletionAccess:
		if op.AccessNextPhase != shutdownWithdrawing && op.AccessNextPhase != deletionFleet {
			fail(errors.New("invalid phase after Console API key binding cleanup"))
			return
		}
		if err := s.clearConsoleFleetGrants(ctx, op); err != nil {
			fail(err)
			return
		}
		op.AccessCleanedAt = time.Now().UTC()
		op.Phase, op.AccessNextPhase = op.AccessNextPhase, ""
		op.Message = "Withdrawing the Fleet gateway"
		if op.Phase == deletionFleet {
			op.Message, op.DeleteAfter = "Waiting for Fleet gateway cleanup", time.Now().UTC()
		}
	case shutdownWithdrawing:
		if err := s.withdrawForShutdown(ctx, kube, obj, &op); err != nil {
			fail(err)
			return
		}
		if op.Phase == shutdownScaling {
			op.Phase, op.Message, op.DeleteAfter = deletionDraining, "Gateway configuration withdrawn; waiting for the deletion grace period", time.Now().UTC().Add(fleetDeletionGrace)
		}
	case deletionDraining:
		if !confirmShutdownGateway(&op, obj) {
			fail(errors.New("gateway withdrawal is no longer confirmed"))
			return
		}
		if time.Now().Before(op.DeleteAfter) {
			return
		}
		op.Phase, op.Message = deletionUninstalling, "Uninstalling member deployments"
	case deletionUninstalling:
		if !confirmShutdownGateway(&op, obj) {
			fail(errors.New("gateway withdrawal is no longer confirmed"))
			return
		}
		for i := range op.Members {
			done, err := s.deleteFleetMember(ctx, record, client, kube, obj, &op, i)
			if err != nil {
				op.Members[i].Phase, op.Members[i].Error = shutdownBlocked, err.Error()
				fail(err)
				return
			}
			if !done {
				return
			}
		}
		if creation := fleetCreationRecord(obj); creation != nil && creation.ManagedNamespaceUID != "" {
			op.NamespaceCleanupStarted = time.Now().UTC()
			op.Phase, op.Message = deletionNamespace, "Checking the service namespace after uninstall"
			break
		}
		fallthrough
	case deletionNamespace:
		if err := checkShutdownRouteSharing(ctx, kube, op); err != nil {
			fail(err)
			return
		}
		current, err := currentShutdownFleet(ctx, kube, op)
		if err != nil {
			fail(err)
			return
		}
		if op.Phase == deletionNamespace {
			if !confirmShutdownGateway(&op, current) {
				fail(errors.New("gateway withdrawal changed before namespace cleanup"))
				return
			}
			check, cancel := context.WithTimeout(ctx, 2*time.Minute)
			done, message, err := cleanupFleetNamespace(check, kube, scope, current, op)
			cancel()
			if err != nil {
				fail(err)
				return
			}
			if !done {
				if time.Since(op.NamespaceCleanupStarted) > 15*time.Minute {
					fail(fmt.Errorf("namespace cleanup has not finished: %s", message))
				} else if message != op.Message {
					op.Message = message
					s.saveFleetShutdown(ctx, record, op)
				}
				return
			}
			op.NamespaceCleanupResult = message
		}
		if requireGrantCleanup(&op, deletionFleet) {
			s.saveFleetShutdown(ctx, record, op)
			return
		}
		op.Phase, op.Message, op.DeleteAfter = deletionFleet, "Waiting for Fleet gateway cleanup", time.Now().UTC()
		saved := s.saveFleetShutdown(ctx, record, op)
		if saved == nil {
			return
		}
		if err := kube.DeleteModelFleet(ctx, current); err != nil && !apierrors.IsNotFound(err) {
			s.blockFleetShutdown(ctx, saved, op, err)
		}
		return
	default:
		fail(errors.New("invalid Fleet deletion phase"))
		return
	}
	s.saveFleetShutdown(ctx, record, op)
}

// An out-of-band uninstall has no Fleet DELETE receipt. Recheck ownership
// on each pass, and never uninstall a replacement that appears in this slot.
func verifyMissingMember(ctx context.Context, kube *cluster.Kube, fleet *unstructured.Unstructured, member fleetMemberInput, state *fleetShutdownMemberState, status fleetShutdownStatus) error {
	record := fleetCreationRecord(fleet)
	if record == nil || record.ManagedNamespaceUID == "" || record.NamespaceClaim == "" ||
		member.Namespace != fleet.GetName() || !slices.Contains(record.Request.Members, member) ||
		status.External || status.EditedInPlace || status.pending() || status.Warning != "" {
		return errors.New("cannot verify missing release against the Fleet creation record and Swiss status")
	}
	ns, err := kube.Dynamic().Resource(fleetNamespacesGVR).Get(ctx, member.Namespace, metav1.GetOptions{})
	if err != nil {
		return fmt.Errorf("verify missing member namespace: %w", err)
	}
	if string(ns.GetUID()) != record.ManagedNamespaceUID || ns.GetLabels()[managedByLabel] != namespaceManager ||
		ns.GetAnnotations()[namespaceClaimAnnotation] != record.NamespaceClaim {
		return errors.New("missing member namespace identity or ownership changed")
	}
	if state.MissingSince.IsZero() {
		state.MissingSince = time.Now().UTC()
	}
	if len(state.DeleteSelectors) == 0 {
		// No Plan remains to tell us the engine or CART name override.
		state.DeleteSelectors = []string{"app=" + member.Release + "-vllm", "app=" + member.Release + "-sglang", "app.kubernetes.io/instance=" + member.Release}
	}
	return nil
}

func (s fleetShutdownStatus) deletionIdleHelmStatus() bool {
	return s.HelmStatus == "deployed" || s.HelmStatus == "failed"
}

func prepareFleetDeletionMember(ctx context.Context, c *fleetShutdownSwiss, fleet *unstructured.Unstructured, op *fleetShutdownOperation, i int) error {
	member, state := &op.Members[i], &op.MemberStates[i]
	status, err := c.memberStatus(ctx, member.fleetMemberInput)
	if err != nil {
		return err
	}
	if !status.Exists {
		return verifyMissingMember(ctx, c.kube, fleet, member.fleetMemberInput, state, status)
	}
	if !state.MissingSince.IsZero() {
		return errors.New("member release reappeared during deletion")
	}
	observation, err := c.observeRelease(ctx, member.fleetMemberInput, state.Route, op.Model, status)
	if err != nil {
		return err
	}
	if status.pending() || status.phase() == "uninstalling" || !status.deletionIdleHelmStatus() || strings.TrimSpace(status.UID) == "" || (status.Backend == "llmsvc" && !status.applied()) {
		return errors.New("deletion requires an idle, managed SGLang or vLLM member with a verified release identity")
	}
	if observation.Engine.Message != "" || observation.Cart.Message != "" {
		return errors.New("member workloads could not be verified")
	}
	if err := checkFleetDeletionObjects(observation); err != nil {
		return err
	}
	state.ReleaseUID, state.RouteUID, state.Backend = status.UID, observation.RouteUID, status.Backend
	state.StartRevision, state.StartPlan = status.Revision, observation.Plan.Hash
	chart, _ := observation.Plan.Chart["name"].(string)
	state.DeleteSelectors = []string{"app=" + member.Release + "-" + chart}
	cartName, _ := fleetValue(mergeFleetValues(observation.Plan.Layers), "cart", "nameOverride").(string)
	if cartName == "" {
		cartName = "cart"
	}
	cartName = strings.TrimSuffix(cartName[:min(len(cartName), 63)], "-")
	state.DeleteSelectors = append(state.DeleteSelectors, "app.kubernetes.io/instance="+member.Release+",app.kubernetes.io/name="+cartName)
	return nil
}

func checkFleetDeletionObjects(observation *fleetShutdownObservation) error {
	for _, object := range observation.Objects {
		if object.Error != "" {
			return errors.New("could not verify all member release objects")
		}
		if err := rejectProtectedDeletionKind(object.Ref.Kind); err != nil {
			return err
		}
	}
	summary := observation.ManifestSummary
	if summary == nil || !summary.Complete || !summary.IncludesHooks {
		return errors.New("Swiss did not return a complete installed manifest and hook summary; cannot verify storage safety before deletion")
	}
	if summary.Error != "" || len(summary.Kinds) == 0 {
		return errors.New("could not verify all member release manifests and hooks")
	}
	for _, rawKind := range summary.Kinds {
		if err := rejectProtectedDeletionKind(rawKind); err != nil {
			return err
		}
	}
	return nil
}

func rejectProtectedDeletionKind(rawKind string) error {
	kind := strings.TrimSpace(rawKind)
	if kind == "" {
		return errors.New("could not verify all member release manifests and hooks")
	}
	itemKind := strings.TrimSuffix(kind, "List")
	switch itemKind {
	case "PersistentVolume", "PersistentVolumeClaim", "Namespace":
		return fmt.Errorf("member release manages %s; automatic deletion would risk stored data or shared resources", itemKind)
	case "":
		return errors.New("member release contains an unexpanded List resource; cannot verify storage safety before deletion")
	default:
		return nil
	}
}

func (s *Server) deleteFleetMember(ctx context.Context, record *fleetShutdownRecord, c *fleetShutdownSwiss, kube *cluster.Kube, fleet *unstructured.Unstructured, op *fleetShutdownOperation, i int) (bool, error) {
	member, state := &op.Members[i], &op.MemberStates[i]
	path := fleetReleasePath(member.fleetMemberInput)
	status, err := c.memberStatus(ctx, member.fleetMemberInput)
	if err != nil {
		return false, err
	}
	if !status.Exists {
		since := state.DeleteRequestedAt
		if since.IsZero() {
			if err := verifyMissingMember(ctx, kube, fleet, member.fleetMemberInput, state, status); err != nil {
				return false, err
			}
			since = state.MissingSince
		}
		gone, err := fleetDeletionResourcesGone(ctx, kube, *state, member.Namespace)
		if err != nil {
			return false, err
		}
		if !gone {
			if time.Since(since) > 15*time.Minute {
				return false, errors.New("member resources remain after uninstall; inspect them and continue deletion")
			}
			member.Phase = shutdownVerifying
			s.saveFleetShutdown(ctx, record, *op)
			return false, nil
		}
		member.Phase, member.Error = shutdownStopped, ""
		return true, nil
	}
	if !state.MissingSince.IsZero() || strings.TrimSpace(state.ReleaseUID) == "" || strings.TrimSpace(status.UID) == "" || status.UID != state.ReleaseUID || status.Backend != state.Backend || status.External || status.EditedInPlace {
		return false, errors.New("member release identity or revision changed since deletion was checked")
	}
	if status.phase() == "uninstalling" || status.HelmStatus == "uninstalling" {
		if state.DeleteRequestedAt.IsZero() {
			return false, errors.New("member uninstall was started outside this deletion")
		}
		if time.Since(state.DeleteRequestedAt) > 15*time.Minute {
			return false, errors.New("member uninstall has not finished; inspect Swiss and continue deletion")
		}
		return false, nil
	}
	if status.Model != op.Model || status.Revision != state.StartRevision {
		return false, errors.New("member release identity or revision changed since deletion was checked")
	}
	if !state.DeleteRequestedAt.IsZero() && !state.Retry {
		if time.Since(state.DeleteRequestedAt) > time.Minute {
			return false, errors.New("uninstall result is unknown; inspect member state and continue deletion")
		}
		return false, nil
	}
	if status.pending() || !status.deletionIdleHelmStatus() {
		return false, errors.New("member has an unfinished deployment operation")
	}
	observation, err := c.observe(ctx, member.fleetMemberInput, state.Route, op.Model)
	if err != nil {
		return false, err
	}
	if observation.Status.Backend != state.Backend || observation.Status.pending() || observation.Status.phase() == "uninstalling" ||
		!observation.Status.deletionIdleHelmStatus() ||
		(observation.Status.Backend == "llmsvc" && !observation.Status.applied()) {
		return false, errors.New("member deployment changed or is no longer idle before uninstall")
	}
	if observation.Plan.Hash != state.StartPlan || observation.RouteUID != state.RouteUID || observation.Status.Revision != state.StartRevision || strings.TrimSpace(observation.Status.UID) == "" || observation.Status.UID != state.ReleaseUID {
		return false, errors.New("member Plan, route or release changed before uninstall")
	}
	current, err := currentShutdownFleet(ctx, kube, *op)
	if err != nil {
		return false, err
	}
	if !confirmShutdownGateway(op, current) {
		return false, errors.New("gateway withdrawal changed before uninstall")
	}
	if err := checkShutdownRouteSharing(ctx, kube, *op); err != nil {
		return false, err
	}
	if err := checkFleetDeletionObjects(observation); err != nil {
		return false, err
	}
	if creation := fleetCreationRecord(current); state.DeleteRequestedAt.IsZero() && creation != nil && creation.ManagedNamespaceUID != "" && member.Namespace == current.GetName() {
		lease, err := captureFleetCartLease(ctx, kube, observation.Cart.deployment)
		if err != nil {
			return false, err
		}
		state.CartLease = lease
	}
	state.DeleteRequestedAt, state.Retry = time.Now().UTC(), false
	member.Phase = deletionUninstalling
	saved := s.saveFleetShutdown(ctx, record, *op)
	if saved == nil {
		return false, nil
	}
	var result struct {
		PlanError string `json:"planError"`
	}
	err = c.callMethod(ctx, http.MethodDelete, path, nil, nil, &result, 16*time.Minute)
	if err == nil && result.PlanError != "" {
		err = errors.New(result.PlanError)
	}
	if err != nil {
		member.Phase, member.Error = shutdownBlocked, err.Error()
		s.blockFleetShutdown(ctx, saved, *op, err)
	}
	return false, nil
}

func fleetDeletionResourcesGone(ctx context.Context, kube *cluster.Kube, state fleetShutdownMemberState, namespace string) (bool, error) {
	ns, name, err := fleetReference(state.Route, namespace)
	if err != nil {
		return false, err
	}
	route, err := kube.Dynamic().Resource(shutdownModelRoutesGVR).Namespace(ns).Get(ctx, name, metav1.GetOptions{})
	if err == nil {
		if string(route.GetUID()) != state.RouteUID {
			return false, errors.New("member ModelRoute was replaced during deletion")
		}
		return false, nil
	}
	if !apierrors.IsNotFound(err) {
		return false, err
	}
	if len(state.DeleteSelectors) == 0 {
		return false, errors.New("missing member resource selectors")
	}
	for _, selector := range state.DeleteSelectors {
		for _, resource := range []schema.GroupVersionResource{shutdownDeploymentsGVR, shutdownPodsGVR} {
			list, err := kube.Dynamic().Resource(resource).Namespace(namespace).List(ctx, metav1.ListOptions{LabelSelector: selector})
			if err != nil {
				return false, err
			}
			if len(list.Items) != 0 {
				return false, nil
			}
		}
	}
	return true, nil
}
