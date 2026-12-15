package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/memberaccess"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/discovery"
)

type fleetCreationCleanupRequest struct {
	Name        string             `json:"name"`
	OperationID string             `json:"operationId"`
	Members     []fleetMemberInput `json:"members,omitempty"`
}

type fleetCreationCleanupMember struct {
	Name      string `json:"name"`
	Namespace string `json:"namespace"`
	Release   string `json:"release"`
	Status    string `json:"status"`
	Error     string `json:"error,omitempty"`
}

type fleetCreationCleanupResult struct {
	Namespace       string                       `json:"namespace"`
	NamespaceStatus string                       `json:"namespaceStatus"`
	Message         string                       `json:"message"`
	Members         []fleetCreationCleanupMember `json:"members"`
}

func (s *Server) handleCleanupFailedCreation(w http.ResponseWriter, r *http.Request) {
	scope, kube, ok := s.requestFleetScope(w, r)
	if !ok {
		return
	}
	var input fleetCreationCleanupRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF ||
		!validFleetServiceName(input.Name) || protectedFleetNamespace(scope, input.Name) ||
		strings.TrimSpace(input.OperationID) == "" || len(input.OperationID) > 128 || len(input.Members) > 32 {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "a valid service namespace and creation operation ID are required"))
		return
	}
	for _, member := range input.Members {
		if member.Namespace != input.Name ||
			len(validation.IsDNS1123Subdomain(member.Release)) != 0 ||
			strings.TrimSpace(member.Name) == "" || len(member.Name) > 63 {
			writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "all cleanup members must belong to the service namespace"))
			return
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Minute)
	defer cancel()

	// Do not touch resources if the ModelFleet was already published; use the normal Fleet deletion flow.
	fleets, err := kube.ListModelFleets(ctx, scope.config.Namespace)
	if err != nil {
		writeFleetError(w, fleetClusterError(err))
		return
	}
	for _, fleet := range fleets {
		if fleet.GetName() == input.Name {
			writeFleetError(w, fleetFailure(http.StatusConflict, "FleetAlreadyExists", "inference fleet already exists; delete it from the fleet list"))
			return
		}
	}

	nsClient := kube.Dynamic().Resource(fleetNamespacesGVR)
	ns, err := nsClient.Get(ctx, input.Name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, fleetCreationCleanupResult{
			Namespace:       input.Name,
			NamespaceStatus: "not-found",
			Message:         "Service namespace does not exist",
			Members:         []fleetCreationCleanupMember{},
		})
		return
	}
	if err != nil {
		writeFleetError(w, fleetNamespaceAPIError(err))
		return
	}

	actor := identityFrom(ctx).Name
	claim := fleetNamespaceClaim(scope, actor, input.Name, input.OperationID)
	if ns.GetLabels()[managedByLabel] != namespaceManager ||
		ns.GetAnnotations()[namespaceClaimAnnotation] != claim ||
		ns.GetUID() == "" {
		writeFleetError(w, fleetFailure(http.StatusConflict, "NamespaceConflict", "service namespace is not owned by this creation operation"))
		return
	}
	if access := scope.config.MemberAccess; access != nil && access.Automatic &&
		ns.GetAnnotations()[memberaccess.OwnerAnnotation] != access.Owner() {
		writeFleetError(w, fleetFailure(http.StatusConflict, "NamespaceConflict", "service namespace belongs to a different plugin installation"))
		return
	}
	if ns.GetDeletionTimestamp() != nil {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, fleetCreationCleanupResult{
			Namespace:       input.Name,
			NamespaceStatus: "terminating",
			Message:         "Service namespace is already terminating",
			Members:         []fleetCreationCleanupMember{},
		})
		return
	}

	memberResults := make([]fleetCreationCleanupMember, 0, len(input.Members))
	blocked := false
	if len(input.Members) > 0 {
		client, err := s.newFleetSwissClient(ctx, r, &scope.config)
		if err != nil {
			writeFleetError(w, err)
			return
		}
		if _, err := client.verifiedCluster(ctx, kube, swissClusterMetadata); err != nil {
			writeFleetError(w, err)
			return
		}
		seenReleases := map[string]struct{}{}
		for _, member := range input.Members {
			if _, dup := seenReleases[member.Release]; dup {
				continue
			}
			seenReleases[member.Release] = struct{}{}
			res := fleetCreationCleanupMember{
				Name:      member.Name,
				Namespace: member.Namespace,
				Release:   member.Release,
			}
			releasePath := "releases/" + url.PathEscape(member.Namespace) + "/" + url.PathEscape(member.Release)
			var status fleetSwissStatus
			if err := client.get(ctx, releasePath+"/status", &status); err != nil {
				res.Status, res.Error = "error", err.Error()
				blocked = true
				memberResults = append(memberResults, res)
				continue
			}
			if !status.Exists && status.PlanStatus == nil {
				res.Status = "absent"
				memberResults = append(memberResults, res)
				continue
			}
			if err := verifyCreationMemberOwnership(ctx, client, member, input.OperationID, &status); err != nil {
				res.Status, res.Error = "error", err.Error()
				blocked = true
				memberResults = append(memberResults, res)
				continue
			}
			if err := client.deleteRelease(ctx, releasePath); err != nil {
				res.Status, res.Error = "error", err.Error()
				blocked = true
				memberResults = append(memberResults, res)
				continue
			}
			res.Status = "uninstalled"
			memberResults = append(memberResults, res)
		}
	}

	if blocked {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, fleetCreationCleanupResult{
			Namespace:       input.Name,
			NamespaceStatus: "blocked",
			Message:         "Some member inference services could not be uninstalled; namespace was kept",
			Members:         memberResults,
		})
		return
	}

	// Re-fetch namespace to confirm UID/claim and check emptiness before deleting.
	nsStatus, nsMessage, err := reclaimFailedCreationNamespace(ctx, kube, scope, ns, claim)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, fleetCreationCleanupResult{
		Namespace:       input.Name,
		NamespaceStatus: nsStatus,
		Message:         nsMessage,
		Members:         memberResults,
	})
}

func verifyCreationMemberOwnership(ctx context.Context, client *fleetSwissClient, member fleetMemberInput, operationID string, status *fleetSwissStatus) error {
	if status.External || status.EditedInPlace {
		return fmt.Errorf("release %s/%s was externally modified and does not belong to this creation operation", member.Namespace, member.Release)
	}
	expectedNote := "inference-fleets:" + operationID + ":" + member.Name
	if status.PlanStatus != nil && strings.TrimSpace(status.PlanStatus.Note) != "" {
		if status.PlanStatus.Note == expectedNote {
			return nil
		}
		if status.PlanStatus.Action != "autoscale" {
			return fmt.Errorf("release %s/%s belongs to a different operation and was retained", member.Namespace, member.Release)
		}
	}

	var audit struct {
		HasStore bool `json:"hasStore"`
		Runs     []struct {
			Namespace string `json:"namespace"`
			Release   string `json:"release"`
			Action    string `json:"action"`
			Revision  int    `json:"revision"`
			Note      string `json:"note"`
		} `json:"runs"`
	}
	runsPath := "runs?namespace=" + url.QueryEscape(member.Namespace) + "&release=" + url.QueryEscape(member.Release)
	if err := client.get(ctx, runsPath, &audit); err != nil || !audit.HasStore {
		return fmt.Errorf("release %s/%s ownership could not be verified for this creation operation", member.Namespace, member.Release)
	}
	matchedOwn := false
	for _, run := range audit.Runs {
		if run.Namespace != member.Namespace || run.Release != member.Release {
			continue
		}
		if run.Action == "autoscale" {
			continue
		}
		if run.Note == expectedNote {
			matchedOwn = true
			continue
		}
		// Any non-autoscale run for this release from another operation means ownership was replaced/repurposed.
		return fmt.Errorf("release %s/%s was modified by another operation and was retained", member.Namespace, member.Release)
	}
	if !matchedOwn {
		return fmt.Errorf("release %s/%s ownership could not be verified for this creation operation", member.Namespace, member.Release)
	}
	return nil
}

func reclaimFailedCreationNamespace(ctx context.Context, kube *cluster.Kube, scope fleetScope, initial *unstructured.Unstructured, claim string) (string, string, error) {
	name := initial.GetName()
	if scope.config.MemberAccess != nil && scope.config.MemberAccess.Automatic && len(scope.config.MemberAccess.NamespaceVerbs) == 0 {
		return "retained", "Namespace " + name + " retained: automatic namespace cleanup is disabled", nil
	}
	nsClient := kube.Dynamic().Resource(fleetNamespacesGVR)

	var groups []*metav1.APIResourceList
	var remaining string
	if kube.Typed() == nil {
		remaining = "could not verify emptiness: Kubernetes discovery client unavailable"
	} else {
		var err error
		groups, err = discovery.ServerPreferredNamespacedResourcesWithContext(ctx, kube.Typed().Discovery())
		if err != nil {
			remaining = "could not verify emptiness: " + err.Error()
		}
	}

	// Give uninstalled workloads a brief window to finish deleting before deciding whether to retain.
	if remaining == "" {
		for attempt := range 4 {
			var err error
			remaining, err = remainingNamespaceResource(ctx, kube.Dynamic(), groups, name, scope.config.Namespace, scope.config.MemberAccess, initial.GetUID())
			if err != nil {
				remaining = "could not verify emptiness: " + err.Error()
				break
			}
			if remaining == "" {
				break
			}
			if attempt < 3 {
				select {
				case <-ctx.Done():
					return "blocked", "Cleanup timed out while waiting for member resources to terminate", nil
				case <-time.After(2 * time.Second):
				}
			}
		}
	}

	fresh, err := nsClient.Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return "removed", "Namespace " + name + " removed", nil
	}
	if err != nil {
		return "", "", fleetNamespaceAPIError(err)
	}
	if fresh.GetUID() != initial.GetUID() || fresh.GetLabels()[managedByLabel] != namespaceManager ||
		fresh.GetAnnotations()[namespaceClaimAnnotation] != claim {
		return "", "", fleetFailure(http.StatusConflict, "NamespaceConflict", "service namespace ownership changed during cleanup")
	}
	if fresh.GetDeletionTimestamp() != nil {
		return "terminating", "Namespace " + name + " is terminating", nil
	}

	if remaining != "" {
		patch := []map[string]string{
			{"op": "test", "path": "/metadata/uid", "value": string(fresh.GetUID())},
			{"op": "test", "path": "/metadata/resourceVersion", "value": fresh.GetResourceVersion()},
			{"op": "test", "path": "/metadata/annotations/console.modelsphere.dev~1fleet-namespace-claim", "value": claim},
			{"op": "test", "path": "/metadata/labels/app.kubernetes.io~1managed-by", "value": namespaceManager},
			{"op": "remove", "path": "/metadata/annotations/console.modelsphere.dev~1fleet-namespace-claim"},
			{"op": "remove", "path": "/metadata/labels/app.kubernetes.io~1managed-by"},
		}
		data, err := json.Marshal(patch)
		if err != nil {
			return "", "", fleetFailure(http.StatusInternalServerError, "InternalError", "could not encode namespace release patch")
		}
		_, err = nsClient.Patch(ctx, name, types.JSONPatchType, data, metav1.PatchOptions{FieldManager: namespaceManager})
		if apierrors.IsNotFound(err) {
			return "removed", "Namespace " + name + " removed", nil
		}
		if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
			return "retained", "Namespace " + name + " retained (" + remaining + "); namespace ownership release is not authorized", nil
		}
		if err != nil {
			return "blocked", "Namespace " + name + " retained (" + remaining + "); failed to release ownership: " + err.Error(), nil
		}
		return "retained", "Namespace " + name + " retained (" + remaining + " remains); ownership released", nil
	}

	uid, rv := fresh.GetUID(), fresh.GetResourceVersion()
	err = nsClient.Delete(ctx, name, metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: &uid, ResourceVersion: &rv}})
	if apierrors.IsNotFound(err) {
		return "removed", "Namespace " + name + " removed", nil
	}
	if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
		return "retained", "Namespace " + name + " retained: namespace deletion is not authorized", nil
	}
	if err != nil {
		return "", "", fleetNamespaceAPIError(err)
	}
	return "terminating", fmt.Sprintf("Namespace %s deletion requested", name), nil
}
