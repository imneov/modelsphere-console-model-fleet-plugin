package memberaccess

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/config"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes"
)

const OwnerAnnotation = "console.modelsphere.dev/fleet-access-owner"
const ClaimAnnotation = "console.modelsphere.dev/fleet-namespace-claim"
const ManagedByLabel = "app.kubernetes.io/managed-by"
const Manager = "console-inference-fleets"

var claimPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

type Controller struct {
	Client    kubernetes.Interface
	Access    *config.MemberAccess
	Protected []string
	Log       *slog.Logger
}

func (c *Controller) Run(ctx context.Context) error {
	if c.Access == nil || !c.Access.Automatic || c.Access.ClusterRole == "" {
		return fmt.Errorf("automatic member access is not configured")
	}
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	for {
		read, cancel := context.WithTimeout(ctx, 30*time.Second)
		err := c.Reconcile(read)
		cancel()
		if err != nil && ctx.Err() == nil {
			c.Log.Error("reconcile member namespace authorization", "error", err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		}
	}
}

func (c *Controller) Reconcile(ctx context.Context) error {
	var failures error
	// Include namespaces with an existing grant even if their ownership markers
	// have been removed. Never leave a retained namespace authorized indefinitely.
	granted := map[string]bool{}
	bindings, err := c.Client.RbacV1().RoleBindings("").List(ctx, metav1.ListOptions{FieldSelector: fields.OneTermEqualSelector("metadata.name", c.Access.Name).String()})
	if err != nil {
		return err
	}
	for _, binding := range bindings.Items {
		if binding.Name == c.Access.Name && binding.RoleRef.Kind == "ClusterRole" && binding.RoleRef.Name == c.Access.ClusterRole &&
			reflect.DeepEqual(binding.Subjects, []rbacv1.Subject{{Kind: "ServiceAccount", Name: c.Access.ServiceAccount, Namespace: c.Access.ServiceAccountNamespace}}) {
			granted[binding.Namespace] = true
		}
	}
	options := metav1.ListOptions{Limit: 100}
	for {
		list, err := c.Client.CoreV1().Namespaces().List(ctx, options)
		if err != nil {
			return err
		}
		for i := range list.Items {
			ns := &list.Items[i]
			if (ns.Annotations[OwnerAnnotation] != c.Access.Owner() && !granted[ns.Name]) || ns.UID == "" ||
				len(validation.IsDNS1123Label(ns.Name)) != 0 || ns.Name == "default" || ns.Name == "llm-route" || strings.HasPrefix(ns.Name, "kube-") || slices.Contains(c.Protected, ns.Name) {
				continue
			}
			if err := c.reconcileNamespace(ctx, ns); err != nil {
				failures = errors.Join(failures, fmt.Errorf("namespace %s: %w", ns.Name, err))
			}
		}
		options.Continue = list.Continue
		if options.Continue == "" {
			return failures
		}
	}
}

func (c *Controller) reconcileNamespace(ctx context.Context, ns *corev1.Namespace) error {
	owner := []metav1.OwnerReference{{APIVersion: "v1", Kind: "Namespace", Name: ns.Name, UID: ns.UID}}
	meta := metav1.ObjectMeta{Name: c.Access.Name, Namespace: ns.Name, OwnerReferences: owner}
	binding := &rbacv1.RoleBinding{ObjectMeta: meta,
		RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: c.Access.ClusterRole},
		Subjects: []rbacv1.Subject{{Kind: "ServiceAccount", Name: c.Access.ServiceAccount, Namespace: c.Access.ServiceAccountNamespace}}}
	name := c.Access.ClusterRole + "-" + string(ns.UID)
	clusterMeta := metav1.ObjectMeta{Name: name, OwnerReferences: owner}
	role := &rbacv1.ClusterRole{ObjectMeta: clusterMeta, Rules: []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"namespaces"}, ResourceNames: []string{ns.Name}, Verbs: c.Access.NamespaceVerbs}}}
	clusterBinding := &rbacv1.ClusterRoleBinding{ObjectMeta: clusterMeta, RoleRef: rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: name}, Subjects: binding.Subjects}
	getRole := func() (runtime.Object, error) {
		return c.Client.RbacV1().ClusterRoles().Get(ctx, name, metav1.GetOptions{})
	}
	getClusterBinding := func() (runtime.Object, error) {
		return c.Client.RbacV1().ClusterRoleBindings().Get(ctx, name, metav1.GetOptions{})
	}
	active := ns.DeletionTimestamp == nil && ns.Annotations[OwnerAnnotation] == c.Access.Owner() && ns.Labels[ManagedByLabel] == Manager && claimPattern.MatchString(ns.Annotations[ClaimAnnotation])
	if len(c.Access.NamespaceVerbs) == 0 {
		if !active {
			if err := c.remove(ctx, "rolebindings", ns.Name, binding, func() (runtime.Object, error) {
				return c.Client.RbacV1().RoleBindings(ns.Name).Get(ctx, meta.Name, metav1.GetOptions{})
			}); err != nil {
				return err
			}
		} else if err := c.ensureBinding(ctx, binding); err != nil {
			return err
		}
		return c.revokeNamespaceIfPermitted(ctx, name, role, clusterBinding, getRole, getClusterBinding)
	}
	gotRole, err := c.Client.RbacV1().ClusterRoles().Get(ctx, name, metav1.GetOptions{})
	if err != nil && !apierrors.IsNotFound(err) {
		return err
	}
	var previousRole *rbacv1.ClusterRole
	if err == nil {
		previousRole = role.DeepCopy()
		if len(gotRole.Rules) != 1 || len(gotRole.Rules[0].Verbs) == 0 || slices.ContainsFunc(gotRole.Rules[0].Verbs, func(v string) bool { return v != "patch" && v != "delete" }) {
			return fmt.Errorf("namespace permission role has unexpected verbs")
		}
		previousRole.Rules[0].Verbs = gotRole.Rules[0].Verbs
		if !sameGrant(gotRole, previousRole) {
			return fmt.Errorf("namespace permission role conflicts with an existing object")
		}
	}
	revokeNamespace := func() error {
		if err := c.remove(ctx, "clusterrolebindings", "", clusterBinding, getClusterBinding); err != nil {
			return err
		}
		if previousRole != nil {
			return c.remove(ctx, "clusterroles", "", previousRole, getRole)
		}
		return nil
	}
	if !active {
		// Remove the binding before its role; a failed deletion must preserve the last verifiable grant.
		if err := c.remove(ctx, "rolebindings", ns.Name, binding, func() (runtime.Object, error) {
			return c.Client.RbacV1().RoleBindings(ns.Name).Get(ctx, meta.Name, metav1.GetOptions{})
		}); err != nil {
			return err
		}
		return revokeNamespace()
	}
	if err := c.ensureBinding(ctx, binding); err != nil {
		return err
	}
	if previousRole == nil {
		gotRole, err = c.Client.RbacV1().ClusterRoles().Create(ctx, role, metav1.CreateOptions{})
	} else if !reflect.DeepEqual(gotRole.Rules, role.Rules) {
		gotRole.Rules = role.Rules
		gotRole, err = c.Client.RbacV1().ClusterRoles().Update(ctx, gotRole, metav1.UpdateOptions{})
	}
	if err != nil {
		return err
	}
	if !sameGrant(gotRole, role) {
		return fmt.Errorf("namespace permission role conflicts with an existing object")
	}
	got, err := c.Client.RbacV1().ClusterRoleBindings().Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		got, err = c.Client.RbacV1().ClusterRoleBindings().Create(ctx, clusterBinding, metav1.CreateOptions{})
	}
	if err != nil {
		return err
	}
	if !sameGrant(got, clusterBinding) {
		return fmt.Errorf("namespace permission binding conflicts with an existing object")
	}
	return nil
}

func (c *Controller) revokeNamespaceIfPermitted(
	ctx context.Context,
	name string,
	role *rbacv1.ClusterRole,
	clusterBinding *rbacv1.ClusterRoleBinding,
	getRole, getClusterBinding func() (runtime.Object, error),
) error {
	gotRole, err := c.Client.RbacV1().ClusterRoles().Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsForbidden(err) {
		return nil
	}
	if err != nil && !apierrors.IsNotFound(err) {
		return err
	}
	var previousRole *rbacv1.ClusterRole
	if err == nil {
		previousRole = role.DeepCopy()
		if len(gotRole.Rules) != 1 || len(gotRole.Rules[0].Verbs) == 0 || slices.ContainsFunc(gotRole.Rules[0].Verbs, func(v string) bool { return v != "patch" && v != "delete" }) {
			return fmt.Errorf("namespace permission role has unexpected verbs")
		}
		previousRole.Rules[0].Verbs = gotRole.Rules[0].Verbs
		if !sameGrant(gotRole, previousRole) {
			return fmt.Errorf("namespace permission role conflicts with an existing object")
		}
	}
	if err := c.remove(ctx, "clusterrolebindings", "", clusterBinding, getClusterBinding); err != nil && !apierrors.IsForbidden(err) {
		return err
	}
	if previousRole != nil {
		if err := c.remove(ctx, "clusterroles", "", previousRole, getRole); err != nil && !apierrors.IsForbidden(err) {
			return err
		}
	}
	return nil
}

func (c *Controller) ensureBinding(ctx context.Context, desired *rbacv1.RoleBinding) error {
	client := c.Client.RbacV1().RoleBindings(desired.Namespace)
	got, err := client.Get(ctx, desired.Name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		got, err = client.Create(ctx, desired, metav1.CreateOptions{})
	}
	if err != nil {
		return err
	}
	if !sameGrant(got, desired) {
		return fmt.Errorf("member access binding conflicts with an existing object")
	}
	return nil
}

func sameGrant(got, want runtime.Object) bool {
	switch x := got.(type) {
	case *rbacv1.RoleBinding:
		y, ok := want.(*rbacv1.RoleBinding)
		return ok && reflect.DeepEqual(x.OwnerReferences, y.OwnerReferences) && len(x.Finalizers) == 0 && reflect.DeepEqual(x.RoleRef, y.RoleRef) && reflect.DeepEqual(x.Subjects, y.Subjects)
	case *rbacv1.ClusterRole:
		y, ok := want.(*rbacv1.ClusterRole)
		return ok && reflect.DeepEqual(x.OwnerReferences, y.OwnerReferences) && len(x.Finalizers) == 0 && x.AggregationRule == nil && reflect.DeepEqual(x.Rules, y.Rules)
	case *rbacv1.ClusterRoleBinding:
		y, ok := want.(*rbacv1.ClusterRoleBinding)
		return ok && reflect.DeepEqual(x.OwnerReferences, y.OwnerReferences) && len(x.Finalizers) == 0 && reflect.DeepEqual(x.RoleRef, y.RoleRef) && reflect.DeepEqual(x.Subjects, y.Subjects)
	}
	return false
}

func (c *Controller) remove(ctx context.Context, resource, namespace string, want runtime.Object, get func() (runtime.Object, error)) error {
	got, err := get()
	if apierrors.IsNotFound(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if !sameGrant(got, want) {
		return fmt.Errorf("refusing to remove modified %s", resource)
	}
	meta := got.(metav1.Object)
	options := metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: ptr(meta.GetUID()), ResourceVersion: ptr(meta.GetResourceVersion())}}
	switch resource {
	case "rolebindings":
		err = c.Client.RbacV1().RoleBindings(namespace).Delete(ctx, meta.GetName(), options)
	case "clusterroles":
		err = c.Client.RbacV1().ClusterRoles().Delete(ctx, meta.GetName(), options)
	case "clusterrolebindings":
		err = c.Client.RbacV1().ClusterRoleBindings().Delete(ctx, meta.GetName(), options)
	}
	if apierrors.IsNotFound(err) {
		return nil
	}
	return err
}

func ptr[T any](value T) *T { return &value }
