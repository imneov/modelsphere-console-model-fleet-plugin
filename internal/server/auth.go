package server

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"sync"
	"time"

	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

type identity struct {
	Name   string
	Groups []string
	roles  func() ([]rbacv1.PolicyRule, error)
}

type identityKey struct{}

func withIdentity(ctx context.Context, id *identity) context.Context {
	return context.WithValue(ctx, identityKey{}, id)
}

func identityFrom(ctx context.Context) *identity {
	id, _ := ctx.Value(identityKey{}).(*identity)
	return id
}

type accessReview struct {
	Verb, Resource, Name string
}

const (
	iamGroup           = "iam.theriseunion.io"
	platformScopeLabel = iamGroup + "/scope"
	platformValueLabel = iamGroup + "/scope-value"
	platformSelector   = platformScopeLabel + "=platform," + platformValueLabel + "=global"
)

var (
	iamRoles        = schema.GroupVersionResource{Group: iamGroup, Version: "v1alpha1", Resource: "iamroles"}
	iamRoleBindings = schema.GroupVersionResource{Group: iamGroup, Version: "v1alpha1", Resource: "iamrolebindings"}
)

func (s *Server) platformRules(ctx context.Context, id *identity) ([]rbacv1.PolicyRule, error) {
	if s.kube == nil || s.kube.Dynamic() == nil {
		return nil, errors.New("Fleet IAM requires a Kubernetes connection")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	client := s.kube.Dynamic()
	bindings, err := client.Resource(iamRoleBindings).List(ctx, metav1.ListOptions{LabelSelector: platformSelector})
	if err != nil {
		return nil, err
	}
	var rules []rbacv1.PolicyRule
	seen := make(map[string]bool)
	for _, item := range bindings.Items {
		if !isPlatformIAM(item.GetLabels()) {
			continue
		}
		var binding struct {
			Spec struct {
				Subjects []rbacv1.Subject `json:"subjects"`
				RoleRef  rbacv1.RoleRef   `json:"roleRef"`
			} `json:"spec"`
		}
		if err := runtime.DefaultUnstructuredConverter.FromUnstructured(item.Object, &binding); err != nil {
			return nil, err
		}
		name := binding.Spec.RoleRef.Name
		if name == "" || seen[name] || !slices.ContainsFunc(binding.Spec.Subjects, id.matches) {
			continue
		}
		seen[name] = true
		roleObject, err := client.Resource(iamRoles).Get(ctx, name, metav1.GetOptions{})
		if apierrors.IsNotFound(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if !isPlatformIAM(roleObject.GetLabels()) {
			continue
		}
		var role struct {
			Spec struct {
				Rules []rbacv1.PolicyRule `json:"rules"`
			} `json:"spec"`
		}
		if err := runtime.DefaultUnstructuredConverter.FromUnstructured(roleObject.Object, &role); err != nil {
			return nil, err
		}
		rules = append(rules, role.Spec.Rules...)
	}
	return rules, nil
}

func isPlatformIAM(labels map[string]string) bool {
	return labels[platformScopeLabel] == "platform" && labels[platformValueLabel] == "global"
}

func (id *identity) matches(subject rbacv1.Subject) bool {
	return (subject.Kind == rbacv1.UserKind && subject.Name == id.Name) ||
		(subject.Kind == rbacv1.GroupKind && slices.Contains(id.Groups, subject.Name))
}

func platformAccess(r *http.Request, verb, resource, name string) (bool, error) {
	id := identityFrom(r.Context())
	if slices.Contains(id.Groups, "system:masters") {
		return true, nil
	}
	rules, err := id.roles()
	if err != nil {
		return false, err
	}
	allows := func(values []string, value string) bool {
		return slices.Contains(values, value) || slices.Contains(values, "*")
	}
	return slices.ContainsFunc(rules, func(rule rbacv1.PolicyRule) bool {
		return allows(rule.Verbs, verb) && allows(rule.APIGroups, iamGroup) &&
			allows(rule.Resources, resource) &&
			(len(rule.ResourceNames) == 0 || name != "" && slices.Contains(rule.ResourceNames, name))
	}), nil
}

func (s *Server) proxyIdentity(r *http.Request, name string) *identity {
	id := &identity{Name: name, Groups: r.Header.Values("X-Remote-Group")}
	id.roles = sync.OnceValues(func() ([]rbacv1.PolicyRule, error) {
		return s.platformRules(r.Context(), id)
	})
	return id
}

func (s *Server) authorize(w http.ResponseWriter, r *http.Request, verb, resource, name string) bool {
	ok, err := s.checkAccess(r, verb, resource, name)
	if err != nil {
		s.log.Warn("read Fleet IAM policy", "error", err)
		writeAccessError(w, err)
		return false
	}
	if !ok {
		writeFleetError(w, fleetFailure(http.StatusForbidden, "Forbidden", "forbidden"))
	}
	return ok
}

func writeAccessError(w http.ResponseWriter, err error) {
	if failure, ok := err.(*fleetError); ok {
		writeFleetError(w, failure)
		return
	}
	writeFleetError(w, fleetFailure(http.StatusBadGateway, "AuthorizationUnavailable", "Fleet IAM policy is unavailable"))
}
