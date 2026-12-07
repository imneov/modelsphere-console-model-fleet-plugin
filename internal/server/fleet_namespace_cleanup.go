package server

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"strings"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
)

func cleanupFleetNamespace(ctx context.Context, kube *cluster.Kube, scope fleetScope, fleet *unstructured.Unstructured, op fleetShutdownOperation) (done bool, message string, err error) {
	record := fleetCreationRecord(fleet)
	if record == nil || record.ManagedNamespaceUID == "" {
		return true, "", nil
	}
	name := fleet.GetName()
	retryCleanup := scope.config.MemberAccess != nil && scope.config.MemberAccess.ListAllNamespaceResources
	retain := func(reason string) (bool, string, error) {
		return true, "Namespace " + name + " retained: " + reason, nil
	}
	if record.NamespaceClaim == "" || fleet.GetNamespace() != scope.config.Namespace || protectedFleetNamespace(scope, name) {
		return retain("ownership could not be verified")
	}
	for _, member := range record.Request.Members {
		if member.Namespace != name {
			return retain("member namespace differs from the service name")
		}
	}
	client := kube.Dynamic().Resource(fleetNamespacesGVR)
	ns, err := client.Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return true, "Namespace " + name + " removed", nil
	}
	if err != nil {
		if retryCleanup {
			return false, "Could not verify namespace identity: " + err.Error(), nil
		}
		return retain("could not verify namespace identity: " + err.Error())
	}
	if string(ns.GetUID()) != record.ManagedNamespaceUID || ns.GetLabels()[managedByLabel] != namespaceManager ||
		ns.GetAnnotations()[namespaceClaimAnnotation] != record.NamespaceClaim || ns.GetResourceVersion() == "" {
		return retain("namespace identity or ownership changed")
	}
	// The Fleet CR still occupies this name until the worker completes cleanup.
	release := func(reason string) (bool, string, error) {
		patch := []map[string]string{
			{"op": "test", "path": "/metadata/uid", "value": string(ns.GetUID())},
			{"op": "test", "path": "/metadata/resourceVersion", "value": ns.GetResourceVersion()},
			{"op": "test", "path": "/metadata/annotations/console.modelsphere.dev~1fleet-namespace-claim", "value": record.NamespaceClaim},
			{"op": "test", "path": "/metadata/labels/app.kubernetes.io~1managed-by", "value": namespaceManager},
			{"op": "remove", "path": "/metadata/annotations/console.modelsphere.dev~1fleet-namespace-claim"},
			{"op": "remove", "path": "/metadata/labels/app.kubernetes.io~1managed-by"},
		}
		data, err := json.Marshal(patch)
		if err != nil {
			return false, "", err
		}
		_, err = client.Patch(ctx, name, types.JSONPatchType, data, metav1.PatchOptions{FieldManager: namespaceManager})
		if apierrors.IsNotFound(err) {
			return true, "Namespace " + name + " removed", nil
		}
		if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
			return retain(reason + "; administrator must remove the " + namespaceClaimAnnotation + " annotation and " + managedByLabel + " label to release ownership")
		}
		if err != nil {
			return false, "", fmt.Errorf("release retained namespace %s: %w", name, err)
		}
		return retain(reason + "; ownership released; namespace name remains occupied")
	}
	waitOrRelease := func(reason string) (bool, string, error) {
		if retryCleanup {
			return false, reason, nil
		}
		return release(reason)
	}
	waiting := "Waiting for namespace " + name + " to finish terminating"
	if ns.GetDeletionTimestamp() != nil {
		return false, waiting, nil
	}
	for i, state := range op.MemberStates {
		if state.CartLease.UID == "" || state.CartLease.Name == "" || op.Members[i].Namespace != name || op.Members[i].Phase != shutdownStopped {
			continue
		}
		pending, err := cleanupFleetCartLease(ctx, kube, name, state)
		if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
			return waitOrRelease("CART Lease cleanup is not authorized")
		}
		if err != nil {
			return false, "", err
		}
		if pending {
			return false, "Waiting for CART Lease " + state.CartLease.Name + " to be removed", nil
		}
	}
	if kube.Typed() == nil {
		return waitOrRelease("API discovery unavailable")
	}
	groups, err := discovery.ServerPreferredNamespacedResourcesWithContext(ctx, kube.Typed().Discovery())
	if err != nil {
		return waitOrRelease("API discovery incomplete: " + err.Error())
	}
	remaining, err := remainingNamespaceResource(ctx, kube.Dynamic(), groups, name, fleet.GetNamespace(), scope.config.MemberAccess, ns.GetUID())
	if err != nil {
		return waitOrRelease("could not verify emptiness: " + err.Error())
	}
	if remaining != "" {
		return release(remaining + " remains")
	}
	uid, rv := ns.GetUID(), ns.GetResourceVersion()
	err = client.Delete(ctx, name, metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: &uid, ResourceVersion: &rv}})
	if apierrors.IsNotFound(err) {
		return true, "Namespace " + name + " removed", nil
	}
	if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
		return waitOrRelease("namespace deletion is not authorized")
	}
	if err != nil {
		return false, "", fmt.Errorf("delete service namespace %s: %w", name, err)
	}
	return false, waiting, nil
}

func remainingNamespaceResource(ctx context.Context, dyn dynamic.Interface, groups []*metav1.APIResourceList, name, fleetNamespace string, access *config.MemberAccess, namespaceUID types.UID) (string, error) {
	checkedCorePods := false
	for _, group := range groups {
		if group == nil {
			return "", fmt.Errorf("empty API discovery group")
		}
		gv, err := schema.ParseGroupVersion(group.GroupVersion)
		if err != nil || gv.Version == "" {
			return "", fmt.Errorf("invalid discovered API version %q", group.GroupVersion)
		}
		for _, resource := range group.APIResources {
			if !resource.Namespaced || strings.Contains(resource.Name, "/") {
				continue
			}
			gvr := gv.WithResource(resource.Name)
			if gvr.Resource == "events" && (gvr.Group == "" || gvr.Group == "events.k8s.io") {
				continue
			}
			if !slices.Contains(resource.Verbs, "list") {
				// Kubernetes' create-only bindings and authorization reviews are virtual.
				if (gv.Group == "" && resource.Name == "bindings") || (gv.Group == "authorization.k8s.io" && resource.Name == "localsubjectaccessreviews") {
					continue
				}
				return "", fmt.Errorf("%s cannot be listed", gvr.GroupResource())
			}
			client := dyn.Resource(gvr).Namespace(name)
			options := metav1.ListOptions{Limit: 2}
			for {
				list, err := client.List(ctx, options)
				if err != nil {
					return "", fmt.Errorf("list %s: %w", gvr.GroupResource(), err)
				}
				for i := range list.Items {
					obj := &list.Items[i]
					if memberNamespaceRBAC(gvr, obj, access, namespaceUID) {
						continue
					}
					if systemNamespaceDefault(gvr, obj) {
						if gvr.Resource != "configmaps" {
							continue
						}
						match, err := sameRootCertificate(ctx, dyn.Resource(gvr).Namespace(fleetNamespace), obj)
						if err != nil {
							return "", err
						}
						if match {
							continue
						}
					}
					return gvr.GroupResource().String() + "/" + obj.GetName(), nil
				}
				options.Continue = list.GetContinue()
				if options.Continue == "" {
					break
				}
			}
			if gvr == shutdownPodsGVR {
				checkedCorePods = true
			}
		}
	}
	if !checkedCorePods {
		return "", fmt.Errorf("core/v1 pods absent from API discovery")
	}
	return "", nil
}

func memberNamespaceRBAC(gvr schema.GroupVersionResource, obj *unstructured.Unstructured, access *config.MemberAccess, namespaceUID types.UID) bool {
	if access == nil || access.Name == "" || access.ServiceAccount == "" || access.ServiceAccountNamespace == "" ||
		gvr.Group != "rbac.authorization.k8s.io" || obj.GetName() != access.Name ||
		len(obj.GetFinalizers()) != 0 {
		return false
	}
	automatic := access.Automatic && gvr.Resource == "rolebindings" && access.ClusterRole != "" && namespaceUID != "" && reflect.DeepEqual(obj.GetOwnerReferences(), []metav1.OwnerReference{{APIVersion: "v1", Kind: "Namespace", Name: obj.GetNamespace(), UID: namespaceUID}})
	if len(obj.GetOwnerReferences()) != 0 && !automatic {
		return false
	}
	switch gvr.Resource {
	case "roles":
		if len(access.Rules) == 0 {
			return false
		}
		rules, _, err := unstructured.NestedSlice(obj.Object, "rules")
		data, encodeErr := json.Marshal(access.Rules)
		var expected []any
		if err != nil || encodeErr != nil || json.Unmarshal(data, &expected) != nil {
			return false
		}
		return reflect.DeepEqual(rules, expected)
	case "rolebindings":
		kind, name := "Role", access.Name
		if automatic {
			kind, name = "ClusterRole", access.ClusterRole
		}
		ref, _, err := unstructured.NestedMap(obj.Object, "roleRef")
		subjects, _, subjectsErr := unstructured.NestedSlice(obj.Object, "subjects")
		return err == nil && subjectsErr == nil && reflect.DeepEqual(ref, map[string]any{
			"apiGroup": "rbac.authorization.k8s.io", "kind": kind, "name": name,
		}) && reflect.DeepEqual(subjects, []any{map[string]any{
			"kind": "ServiceAccount", "name": access.ServiceAccount, "namespace": access.ServiceAccountNamespace,
		}})
	}
	return false
}

func systemNamespaceDefault(gvr schema.GroupVersionResource, obj *unstructured.Unstructured) bool {
	if gvr.Group != "" || len(obj.GetFinalizers()) != 0 || len(obj.GetOwnerReferences()) != 0 || len(obj.GetLabels()) != 0 {
		return false
	}
	switch gvr.Resource {
	case "serviceaccounts":
		if obj.GetName() != "default" || len(obj.GetAnnotations()) != 0 {
			return false
		}
		for _, key := range []string{"secrets", "imagePullSecrets"} {
			items, _, err := unstructured.NestedSlice(obj.Object, key)
			if err != nil || len(items) != 0 {
				return false
			}
		}
		_, custom := obj.Object["automountServiceAccountToken"]
		return !custom
	case "configmaps":
		if obj.GetName() != "kube-root-ca.crt" {
			return false
		}
		for key := range obj.GetAnnotations() {
			if key != "kubernetes.io/description" {
				return false
			}
		}
		data, _, err := unstructured.NestedStringMap(obj.Object, "data")
		if err != nil || len(data) != 1 || data["ca.crt"] == "" {
			return false
		}
		_, immutable := obj.Object["immutable"]
		_, binary := obj.Object["binaryData"]
		return !immutable && !binary
	}
	return false
}

func sameRootCertificate(ctx context.Context, source dynamic.ResourceInterface, cm *unstructured.Unstructured) (bool, error) {
	standard, err := source.Get(ctx, "kube-root-ca.crt", metav1.GetOptions{})
	if err != nil {
		return false, fmt.Errorf("read Fleet namespace root certificate: %w", err)
	}
	want, _, err := unstructured.NestedStringMap(standard.Object, "data")
	if err != nil {
		return false, err
	}
	got, _, err := unstructured.NestedStringMap(cm.Object, "data")
	return maps.Equal(got, want) && cm.GetAnnotations()["kubernetes.io/description"] == standard.GetAnnotations()["kubernetes.io/description"], err
}
