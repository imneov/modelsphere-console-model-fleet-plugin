package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
	"github.com/modelsphere/console-inference-fleets/internal/memberaccess"
	authv1 "k8s.io/api/authorization/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

const namespaceClaimAnnotation = "console.modelsphere.dev/fleet-namespace-claim"
const namespaceManager = "console-inference-fleets"
const managedByLabel = "app.kubernetes.io/managed-by"

var fleetNamespacesGVR = schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}

type fleetNamespacePreparation struct {
	Name        string `json:"name"`
	OperationID string `json:"operationId"`
}

type fleetNamespaceResult struct {
	Namespace           string `json:"namespace"`
	ManagedNamespaceUID string `json:"managedNamespaceUID,omitempty"`
}

func protectedFleetNamespace(scope fleetScope, name string) bool {
	return name == "default" || name == "llm-route" || strings.HasPrefix(name, "kube-") ||
		name == scope.config.Namespace || name == scope.config.Gateway.Namespace || name == os.Getenv("POD_NAMESPACE") || slices.Contains(scope.protected, name)
}

func fleetNamespaceClaim(scope fleetScope, actor, name, operation string) string {
	b, _ := json.Marshal([]string{scope.id, scope.config.Namespace, actor, name, operation})
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func (s *Server) handlePrepareFleetNamespace(w http.ResponseWriter, r *http.Request) {
	if !s.authorize(w, r, "create", "modelfleets", "") {
		return
	}
	scope, kube, ok := s.requestFleetScope(w, r)
	if !ok {
		return
	}
	backend := scope.config.SwissBackend
	if !s.authorize(w, r, "get", backendResource, backend) || !s.authorize(w, r, "create", backendResource, backend) {
		return
	}
	var input fleetNamespacePreparation
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF || !validFleetServiceName(input.Name) ||
		protectedFleetNamespace(scope, input.Name) || strings.TrimSpace(input.OperationID) == "" || len(input.OperationID) > 128 {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", "a valid service namespace and creation operation ID are required"))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	client, err := s.newFleetSwissClient(ctx, r, &scope.config)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	status, err := client.verifiedCluster(ctx, kube, swissClusterMetadata)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	var info struct {
		AllowDeploy bool `json:"allowDeploy"`
	}
	if json.Unmarshal(status, &info) != nil || !info.AllowDeploy {
		writeFleetError(w, fleetFailure(http.StatusForbidden, "DeploymentDisabled", "Swiss deployment is disabled for this site"))
		return
	}
	// Listing also distinguishes an unavailable Fleet API from an absent object.
	fleets, err := kube.ListModelFleets(ctx, scope.config.Namespace)
	if err != nil {
		writeFleetError(w, fleetClusterError(err))
		return
	}
	for _, fleet := range fleets {
		model, _, _ := unstructured.NestedString(fleet.Object, "spec", "modelName")
		if fleet.GetName() == input.Name || model == input.Name {
			writeFleetError(w, fleetFailure(http.StatusConflict, "FleetAlreadyExists", "inference fleet already exists"))
			return
		}
	}
	result, err := prepareFleetNamespace(ctx, kube, input.Name, fleetNamespaceClaim(scope, identityFrom(ctx).Name, input.Name, input.OperationID), scope.config.MemberAccess)
	if err != nil {
		writeFleetError(w, err)
		return
	}
	if err := waitFleetMemberAccess(ctx, kube, input.Name, scope.config.MemberAccess); err != nil {
		writeFleetError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, result)
}

func prepareFleetNamespace(ctx context.Context, kube *cluster.Kube, name, claim string, access *config.MemberAccess) (fleetNamespaceResult, error) {
	result := fleetNamespaceResult{Namespace: name}
	nsClient := kube.Dynamic().Resource(fleetNamespacesGVR)
	obj, err := nsClient.Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		annotations := map[string]any{namespaceClaimAnnotation: claim}
		if access != nil && access.Automatic {
			annotations[memberaccess.OwnerAnnotation] = access.Owner()
		}
		obj, err = nsClient.Create(ctx, &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "v1", "kind": "Namespace", "metadata": map[string]any{
				"name": name, "labels": map[string]any{managedByLabel: namespaceManager}, "annotations": annotations,
			},
		}}, metav1.CreateOptions{FieldManager: namespaceManager})
		if apierrors.IsAlreadyExists(err) {
			obj, err = nsClient.Get(ctx, name, metav1.GetOptions{})
		}
	}
	if err != nil {
		return result, fleetNamespaceAPIError(err)
	}
	if obj.GetDeletionTimestamp() != nil {
		return result, fleetFailure(http.StatusConflict, "NamespaceTerminating", "service namespace is terminating")
	}
	marked, hasClaim := obj.GetAnnotations()[namespaceClaimAnnotation]
	if !hasClaim && obj.GetLabels()[managedByLabel] != namespaceManager {
		return result, fleetFailure(http.StatusConflict, "NamespaceConflict", "service namespace already exists")
	}
	if marked != claim || obj.GetLabels()[managedByLabel] != namespaceManager || obj.GetUID() == "" {
		return result, fleetFailure(http.StatusConflict, "NamespaceConflict", "service namespace is reserved by another creation operation")
	}
	if access != nil && access.Automatic && obj.GetAnnotations()[memberaccess.OwnerAnnotation] != access.Owner() {
		return result, fleetFailure(http.StatusConflict, "NamespaceConflict", "service namespace belongs to a different plugin installation")
	}
	result.ManagedNamespaceUID = string(obj.GetUID())
	return result, nil
}

func waitFleetMemberAccess(ctx context.Context, kube *cluster.Kube, namespace string, access *config.MemberAccess) error {
	if kube.Typed() == nil {
		return fleetFailure(http.StatusBadGateway, "NamespaceAuthorizationPending", "member namespace authorization is unavailable")
	}
	checks := []authv1.ResourceAttributes{{Namespace: namespace, Group: "routing.modelsphere.dev", Resource: "modelroutes", Verb: "get"}, {Namespace: namespace, Group: "apps", Resource: "deployments", Verb: "list"}, {Namespace: namespace, Group: "", Resource: "pods", Verb: "list"}}
	if access != nil {
		if access.ListAllNamespaceResources {
			checks = append(checks, authv1.ResourceAttributes{Namespace: namespace, Group: "*", Resource: "*", Verb: "list"})
		}
		for _, rule := range access.Rules {
			for _, group := range rule.APIGroups {
				for _, resource := range rule.Resources {
					for _, verb := range rule.Verbs {
						if access.ListAllNamespaceResources && verb == "list" {
							continue
						}
						checks = append(checks, authv1.ResourceAttributes{Namespace: namespace, Group: group, Resource: resource, Verb: verb})
					}
				}
			}
		}
		for _, verb := range access.NamespaceVerbs {
			checks = append(checks, authv1.ResourceAttributes{Resource: "namespaces", Name: namespace, Verb: verb})
		}
	}
	// Check independent permissions concurrently so large CRD catalogs do not
	// consume the request deadline one network round trip at a time.
	for {
		pending := checks
		rules, err := kube.Typed().AuthorizationV1().SelfSubjectRulesReviews().Create(ctx, &authv1.SelfSubjectRulesReview{Spec: authv1.SelfSubjectRulesReviewSpec{Namespace: namespace}}, metav1.CreateOptions{})
		if err == nil && !rules.Status.Incomplete && len(rules.Status.ResourceRules) != 0 {
			pending = nil
			complete := true
			for _, attributes := range checks {
				if attributes.Namespace == "" {
					// Cluster-scoped namespace operations still require an exact review.
					pending = append(pending, attributes)
				} else if !memberRuleAllows(rules.Status.ResourceRules, attributes) {
					complete = false
				}
			}
			if !complete {
				select {
				case <-ctx.Done():
					return fleetFailure(http.StatusBadGateway, "NamespaceAuthorizationPending", "member namespace authorization is pending; retry preparation")
				case <-time.After(time.Second):
					continue
				}
			}
		}
		type reviewResult struct {
			allowed bool
			err     error
		}
		results := make([]reviewResult, len(pending))
		jobs := make(chan int, len(pending))
		for i := range pending {
			jobs <- i
		}
		close(jobs)
		var workers sync.WaitGroup
		for range min(8, len(pending)) {
			workers.Go(func() {
				for i := range jobs {
					review, err := kube.Typed().AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authv1.SelfSubjectAccessReview{Spec: authv1.SelfSubjectAccessReviewSpec{ResourceAttributes: &pending[i]}}, metav1.CreateOptions{})
					results[i].err = err
					results[i].allowed = err == nil && review.Status.Allowed
				}
			})
		}
		workers.Wait()
		ready := true
		for _, result := range results {
			if result.err != nil {
				return fleetFailure(http.StatusBadGateway, "NamespaceAuthorizationPending", "could not verify member namespace authorization; retry preparation")
			}
			ready = ready && result.allowed
		}

		if ready {
			return nil
		}
		select {
		case <-ctx.Done():
			return fleetFailure(http.StatusBadGateway, "NamespaceAuthorizationPending", "member namespace authorization is pending; retry preparation")
		case <-time.After(time.Second):
		}
	}
}

// A wildcard request requires a matching wildcard rule. An unnamed request
// must be covered by a rule without resourceNames.
func memberRuleAllows(rules []authv1.ResourceRule, attributes authv1.ResourceAttributes) bool {
	contains := func(values []string, value string) bool {
		return slices.Contains(values, "*") || slices.Contains(values, value)
	}
	for _, rule := range rules {
		if contains(rule.APIGroups, attributes.Group) && contains(rule.Resources, attributes.Resource) && contains(rule.Verbs, attributes.Verb) &&
			(len(rule.ResourceNames) == 0 || attributes.Name != "" && slices.Contains(rule.ResourceNames, attributes.Name)) {
			return true
		}
	}
	return false
}

func captureFleetNamespace(ctx context.Context, kube *cluster.Kube, scope fleetScope, actor, uid string, record *fleetCreation) error {
	name := record.Request.Name
	if record.OperationID == "" || protectedFleetNamespace(scope, name) {
		return fleetFailure(http.StatusBadRequest, "InvalidRequest", "invalid managed namespace")
	}
	for _, member := range record.Request.Members {
		if member.Namespace != name {
			return fleetFailure(http.StatusBadRequest, "InvalidRequest", "all managed member namespaces must equal the fleet name")
		}
	}
	ns, err := kube.Dynamic().Resource(fleetNamespacesGVR).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return fleetNamespaceAPIError(err)
	}
	claim := fleetNamespaceClaim(scope, actor, name, record.OperationID)
	if string(ns.GetUID()) != uid || ns.GetLabels()[managedByLabel] != namespaceManager || ns.GetAnnotations()[namespaceClaimAnnotation] != claim || ns.GetDeletionTimestamp() != nil {
		return fleetFailure(http.StatusConflict, "NamespaceConflict", "service namespace identity or ownership has changed")
	}
	if access := scope.config.MemberAccess; access != nil && access.Automatic && ns.GetAnnotations()[memberaccess.OwnerAnnotation] != access.Owner() {
		return fleetFailure(http.StatusConflict, "NamespaceConflict", "service namespace belongs to a different plugin installation")
	}
	record.ManagedNamespaceUID, record.NamespaceClaim = uid, claim
	return nil
}

func fleetNamespaceAPIError(err error) error {
	switch {
	case apierrors.IsForbidden(err):
		return fleetFailure(http.StatusBadGateway, "ClusterAccessDenied", "Console lacks the required namespace permissions on the target cluster")
	case apierrors.IsNotFound(err):
		return fleetFailure(http.StatusConflict, "NamespaceConflict", "service namespace no longer exists")
	default:
		return fleetFailure(http.StatusBadGateway, "UpstreamError", "could not prepare the service namespace")
	}
}
