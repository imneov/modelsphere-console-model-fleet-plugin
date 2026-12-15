package memberaccess

import (
	"strings"
	"testing"

	"github.com/modelsphere/console-inference-fleets/internal/config"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func fixture(t *testing.T) (*Controller, *corev1.Namespace) {
	t.Helper()
	a := &config.MemberAccess{Automatic: true, Name: "fleet-members", ClusterRole: "fleet-members-role", ServiceAccount: "fleetd", ServiceAccountNamespace: "plugin", NamespaceVerbs: []string{"patch", "delete"}}
	ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "qwen", UID: types.UID("ns-uid"), Labels: map[string]string{ManagedByLabel: Manager}, Annotations: map[string]string{OwnerAnnotation: a.Owner(), ClaimAnnotation: strings.Repeat("a", 64)}}}
	return &Controller{Client: fake.NewClientset(ns), Access: a, Protected: []string{"plugin"}}, ns
}

func TestGrantRecoverRevoke(t *testing.T) {
	for _, remove := range []string{OwnerAnnotation, ClaimAnnotation, ManagedByLabel} {
		t.Run(remove, func(t *testing.T) {
			c, ns := fixture(t)
			ctx := t.Context()
			for range 2 {
				if err := c.Reconcile(ctx); err != nil {
					t.Fatal(err)
				}
			}
			b, err := c.Client.RbacV1().RoleBindings(ns.Name).Get(ctx, c.Access.Name, metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			if b.RoleRef.Name != c.Access.ClusterRole || b.Subjects[0].Namespace != "plugin" || b.OwnerReferences[0].UID != ns.UID {
				t.Fatalf("wrong grant: %+v", b)
			}
			roleName := c.Access.ClusterRole + "-" + string(ns.UID)
			role, err := c.Client.RbacV1().ClusterRoles().Get(ctx, roleName, metav1.GetOptions{})
			if err != nil || len(role.Rules) != 1 || role.Rules[0].ResourceNames[0] != ns.Name {
				t.Fatalf("unscoped role: %+v %v", role, err)
			}
			if err := c.Client.RbacV1().RoleBindings(ns.Name).Delete(ctx, b.Name, metav1.DeleteOptions{}); err != nil {
				t.Fatal(err)
			}
			if err := c.Reconcile(ctx); err != nil {
				t.Fatal(err)
			}
			if remove == ManagedByLabel {
				delete(ns.Labels, remove)
			} else {
				delete(ns.Annotations, remove)
			}
			if _, err := c.Client.CoreV1().Namespaces().Update(ctx, ns, metav1.UpdateOptions{}); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				if err := c.Reconcile(ctx); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := c.Client.RbacV1().RoleBindings(ns.Name).Get(ctx, b.Name, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
				t.Fatalf("grant retained: %v", err)
			}
			if _, err := c.Client.RbacV1().ClusterRoles().Get(ctx, roleName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
				t.Fatalf("namespace role retained: %v", err)
			}
		})
	}
}

func TestRejectUnownedProtectedAndConflictingBindings(t *testing.T) {
	for _, mode := range []string{"unowned", "protected", "invalid-claim", "conflict"} {
		t.Run(mode, func(t *testing.T) {
			c, ns := fixture(t)
			ctx := t.Context()
			switch mode {
			case "unowned":
				delete(ns.Annotations, OwnerAnnotation)
			case "protected":
				c.Protected = append(c.Protected, ns.Name)
			case "invalid-claim":
				ns.Annotations[ClaimAnnotation] = "invalid"
			case "conflict":
				_, err := c.Client.RbacV1().RoleBindings(ns.Name).Create(ctx, &rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Name: c.Access.Name}, RoleRef: rbacv1.RoleRef{Kind: "ClusterRole", Name: "other"}}, metav1.CreateOptions{})
				if err != nil {
					t.Fatal(err)
				}
			}
			if _, err := c.Client.CoreV1().Namespaces().Update(ctx, ns, metav1.UpdateOptions{}); err != nil {
				t.Fatal(err)
			}
			err := c.Reconcile(ctx)
			if mode == "conflict" {
				if err == nil {
					t.Fatal("overwrote conflicting binding")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err := c.Client.RbacV1().RoleBindings(ns.Name).Get(ctx, c.Access.Name, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
				t.Fatalf("unexpected authorization: %v", err)
			}
		})
	}
}

func TestNamespacePermissionDowngrade(t *testing.T) {
	c, ns := fixture(t)
	ctx := t.Context()
	if err := c.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	c.Access.NamespaceVerbs = []string{"patch"}
	if err := c.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	role, err := c.Client.RbacV1().ClusterRoles().Get(ctx, c.Access.ClusterRole+"-"+string(ns.UID), metav1.GetOptions{})
	if err != nil || len(role.Rules[0].Verbs) != 1 || role.Rules[0].Verbs[0] != "patch" {
		t.Fatalf("not downgraded: %+v %v", role, err)
	}
	c.Access.NamespaceVerbs = nil
	if err := c.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Client.RbacV1().RoleBindings(ns.Name).Get(ctx, c.Access.Name, metav1.GetOptions{}); err != nil {
		t.Fatal("member reads revoked", err)
	}
	if _, err := c.Client.RbacV1().ClusterRoles().Get(ctx, role.Name, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatal("namespace writes retained", err)
	}
}

func TestLeastPrivilegeWithoutNamespaceVerbsToleratesClusterRoleForbidden(t *testing.T) {
	c, ns := fixture(t)
	c.Access.NamespaceVerbs = nil
	fc := c.Client.(*fake.Clientset)
	for _, res := range []string{"clusterroles", "clusterrolebindings"} {
		resource := res
		fc.PrependReactor("*", resource, func(action k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "rbac.authorization.k8s.io", Resource: resource}, "", nil)
		})
	}
	ctx := t.Context()
	if err := c.Reconcile(ctx); err != nil {
		t.Fatalf("Reconcile() under least-privilege RBAC failed: %v", err)
	}
	if _, err := c.Client.RbacV1().RoleBindings(ns.Name).Get(ctx, c.Access.Name, metav1.GetOptions{}); err != nil {
		t.Fatalf("expected member RoleBinding to be created: %v", err)
	}
	// Revoking namespace ownership also succeeds without cluster-wide ClusterRole/ClusterRoleBinding access.
	delete(ns.Annotations, OwnerAnnotation)
	if _, err := c.Client.CoreV1().Namespaces().Update(ctx, ns, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := c.Reconcile(ctx); err != nil {
		t.Fatalf("Reconcile() revocation under least-privilege RBAC failed: %v", err)
	}
	if _, err := c.Client.RbacV1().RoleBindings(ns.Name).Get(ctx, c.Access.Name, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("expected member RoleBinding to be revoked, got err=%v", err)
	}
}
