package server

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
	authv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// Opt-in: creates one empty namespace using the actual restricted fleetd identity.
// The target cluster must already run its separate member-access controller.
func TestLiveAutomaticMemberAuthorization(t *testing.T) {
	path := os.Getenv("FLEET_MEMBER_ACCESS_LIVE_CONFIG")
	if path == "" {
		t.Skip("set FLEET_MEMBER_ACCESS_LIVE_CONFIG for the opt-in cluster test")
	}
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	access := cfg.InferenceFleets.MemberAccess
	if access == nil || !access.Automatic {
		t.Fatal("automatic member access must be configured")
	}
	kube, err := cluster.NewKube(cfg.Cluster.Kubeconfig, cfg.Cluster.Context)
	if err != nil {
		t.Fatal(err)
	}
	name := fmt.Sprintf("fleet-authz-check-%d", time.Now().UnixNano())
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	defer cancel()
	scope := fleetScope{id: cfg.InferenceFleets.DefaultTargetID(), config: *cfg.InferenceFleets}
	claim := fleetNamespaceClaim(scope, "authorization-test", name, "live-test")
	receipt, _, err := prepareFleetNamespace(ctx, kube, name, claim, access, false, "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		ns, err := kube.Typed().CoreV1().Namespaces().Get(cleanup, name, metav1.GetOptions{})
		if apierrors.IsNotFound(err) {
			return
		}
		if err != nil {
			t.Error(err)
			return
		}
		if string(ns.UID) != receipt.ManagedNamespaceUID {
			t.Error("refusing to delete replacement namespace")
			return
		}
		uid := ns.UID
		if err := kube.Typed().CoreV1().Namespaces().Delete(cleanup, name, metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: &uid}}); err != nil {
			t.Error(err)
		}
	})
	started := time.Now()
	readyCtx, readyCancel := context.WithTimeout(ctx, 25*time.Second)
	err = waitFleetMemberAccess(readyCtx, kube, name, access)
	readyCancel()
	if err != nil {
		t.Fatalf("namespace %s authorization failed: %v", name, err)
	}
	t.Logf("authorization ready in %s", time.Since(started))
	// Same operation is retryable and retains the same namespace identity.
	again, _, err := prepareFleetNamespace(ctx, kube, name, claim, access, false, "")
	if err != nil || again != receipt {
		t.Fatalf("retry changed identity: %+v %v", again, err)
	}
	if _, err := kube.Typed().AppsV1().Deployments(name).List(ctx, metav1.ListOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := kube.Typed().CoreV1().Pods(name).List(ctx, metav1.ListOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := kube.Dynamic().Resource(shutdownModelRoutesGVR).Namespace(name).Get(ctx, "not-created", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("ModelRoute access not authorized: %v", err)
	}
	for _, attributes := range []authv1.ResourceAttributes{
		{Namespace: "default", Resource: "secrets", Verb: "get"},
		{Namespace: "default", Group: "*", Resource: "*", Verb: "list"},
		{Namespace: "kube-system", Resource: "secrets", Verb: "get"},
		{Namespace: name, Group: "rbac.authorization.k8s.io", Resource: "rolebindings", Verb: "create"},
		{Namespace: name, Group: "*", Resource: "*", Verb: "delete"},
		{Resource: "namespaces", Name: "default", Verb: "delete"},
	} {
		r, err := kube.Typed().AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authv1.SelfSubjectAccessReview{Spec: authv1.SelfSubjectAccessReviewSpec{ResourceAttributes: &attributes}}, metav1.CreateOptions{})
		if err != nil || r.Status.Allowed {
			t.Fatalf("unexpected access to %+v: %+v %v", attributes, r, err)
		}
	}
	t.Logf("namespace %s automatically authorized; retry and access boundaries verified", name)
	if !access.ListAllNamespaceResources {
		return
	}
	fleet := fleetTestObject(name)
	fleet.SetNamespace(scope.config.Namespace)
	record := fleetCreation{
		ManagedNamespaceUID: receipt.ManagedNamespaceUID,
		NamespaceClaim:      claim,
		Request:             fleetRequest{Name: name, Members: []fleetMemberInput{{Name: "member-01", Namespace: name, Release: name + "-01"}}},
	}
	data, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	fleet.SetAnnotations(map[string]string{fleetCreationAnnotation: string(data)})
	for {
		check, stop := context.WithTimeout(ctx, 2*time.Minute)
		done, message, err := cleanupFleetNamespace(check, kube, scope, fleet, fleetShutdownOperation{})
		stop()
		if err != nil {
			t.Fatal(err)
		}
		if done {
			if message != "Namespace "+name+" removed" {
				t.Fatal(message)
			}
			break
		}
		select {
		case <-ctx.Done():
			t.Fatalf("namespace cleanup timed out: %s", message)
		case <-time.After(time.Second):
		}
	}
	if _, err := kube.Typed().CoreV1().Namespaces().Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: name}}, metav1.CreateOptions{DryRun: []string{metav1.DryRunAll}}); err != nil {
		t.Fatalf("same-name namespace could not be recreated: %v", err)
	}
	t.Logf("namespace %s reclaimed by the deletion flow; same-name dry-run succeeded", name)
}
