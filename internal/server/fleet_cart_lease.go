package server

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
)

var fleetCartLeasesGVR = schema.GroupVersionResource{Group: "coordination.k8s.io", Version: "v1", Resource: "leases"}

type fleetCartLease struct {
	Name string    `json:"name"`
	UID  types.UID `json:"uid"`
}

// The CART chart gives hagate a lock named after its Deployment. Confirm the
// running release declared that lock before recording the UID for later removal.
func captureFleetCartLease(ctx context.Context, kube *cluster.Kube, deployment *unstructured.Unstructured) (fleetCartLease, error) {
	if deployment == nil {
		return fleetCartLease{}, nil
	}
	name := deployment.GetName() + "-ha"
	containers, _, _ := unstructured.NestedSlice(deployment.Object, "spec", "template", "spec", "containers")
	for _, item := range containers {
		container, ok := item.(map[string]any)
		if !ok || container["name"] != "hagate" {
			continue
		}
		args, _, _ := unstructured.NestedStringSlice(container, "args")
		index := slices.Index(args, "--lease")
		if index < 0 || index+1 >= len(args) || args[index+1] != name {
			return fleetCartLease{}, nil
		}
		lease, err := kube.Dynamic().Resource(fleetCartLeasesGVR).Namespace(deployment.GetNamespace()).Get(ctx, name, metav1.GetOptions{})
		if apierrors.IsNotFound(err) || apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
			return fleetCartLease{}, nil
		}
		if err != nil {
			return fleetCartLease{}, fmt.Errorf("identify CART Lease %s before uninstall: %w", name, err)
		}
		if isFleetCartLock(lease, deployment.GetName()) {
			return fleetCartLease{Name: name, UID: lease.GetUID()}, nil
		}
	}
	return fleetCartLease{}, nil
}

func isFleetCartLock(lease *unstructured.Unstructured, deployment string) bool {
	// client-go creates the lock with only a name and namespace. Preserve any
	// object that shows signs of being managed by something else.
	holder, _, err := unstructured.NestedString(lease.Object, "spec", "holderIdentity")
	return err == nil && (holder == "" || strings.HasPrefix(holder, deployment+"-")) &&
		lease.GetUID() != "" && lease.GetResourceVersion() != "" && len(lease.GetOwnerReferences()) == 0 &&
		len(lease.GetFinalizers()) == 0 && len(lease.GetLabels()) == 0 && len(lease.GetAnnotations()) == 0
}

func cleanupFleetCartLease(ctx context.Context, kube *cluster.Kube, namespace string, member fleetShutdownMemberState) (pending bool, err error) {
	lock := member.CartLease
	client := kube.Dynamic().Resource(fleetCartLeasesGVR).Namespace(namespace)
	lease, err := client.Get(ctx, lock.Name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read CART Lease %s after uninstall: %w", lock.Name, err)
	}
	deployment, valid := strings.CutSuffix(lock.Name, "-ha")
	if !valid || lease.GetUID() != lock.UID || !isFleetCartLock(lease, deployment) {
		return false, nil
	}
	if lease.GetDeletionTimestamp() != nil {
		return true, nil
	}
	gone, err := fleetDeletionResourcesGone(ctx, kube, member, namespace)
	if err != nil || !gone {
		return !gone, err
	}
	rv := lease.GetResourceVersion()
	err = client.Delete(ctx, lock.Name, metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: &lock.UID, ResourceVersion: &rv}})
	if apierrors.IsNotFound(err) {
		return false, nil
	}
	if err == nil || apierrors.IsConflict(err) {
		return true, nil
	}
	return false, fmt.Errorf("delete CART Lease %s after uninstall: %w", lock.Name, err)
}
