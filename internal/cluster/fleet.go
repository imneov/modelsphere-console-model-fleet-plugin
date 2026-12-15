package cluster

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
)

var ModelFleetsGVR = schema.GroupVersionResource{Group: "routing.modelsphere.dev", Version: "v1alpha1", Resource: "modelfleets"}

func (k *Kube) ClusterUID(ctx context.Context) (string, error) {
	namespaces := schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}
	obj, err := k.dyn.Resource(namespaces).Get(ctx, "kube-system", metav1.GetOptions{})
	if err != nil {
		return "", err
	}
	if obj.GetUID() == "" {
		return "", fmt.Errorf("kube-system namespace has no UID")
	}
	return string(obj.GetUID()), nil
}

func (k *Kube) ListModelFleets(ctx context.Context, namespace string) ([]unstructured.Unstructured, error) {
	if namespace == "" {
		return nil, fmt.Errorf("model fleet namespace is required")
	}
	list, err := k.dyn.Resource(ModelFleetsGVR).Namespace(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	if list.Items == nil {
		return []unstructured.Unstructured{}, nil
	}
	return list.Items, nil
}

func (k *Kube) GetModelFleet(ctx context.Context, namespace, name string) (*unstructured.Unstructured, error) {
	if namespace == "" || name == "" {
		return nil, fmt.Errorf("model fleet namespace and name are required")
	}
	return k.dyn.Resource(ModelFleetsGVR).Namespace(namespace).Get(ctx, name, metav1.GetOptions{})
}

func (k *Kube) CreateModelFleet(ctx context.Context, namespace string, obj *unstructured.Unstructured) (*unstructured.Unstructured, error) {
	if namespace == "" {
		return nil, fmt.Errorf("model fleet namespace is required")
	}
	if obj == nil || obj.GetName() == "" {
		return nil, fmt.Errorf("model fleet name is required")
	}
	if ns := obj.GetNamespace(); ns != "" && ns != namespace {
		return nil, fmt.Errorf("model fleet namespace %q differs from target %q", ns, namespace)
	}
	copy := obj.DeepCopy()
	copy.SetNamespace(namespace)
	return k.dyn.Resource(ModelFleetsGVR).Namespace(namespace).Create(ctx, copy, metav1.CreateOptions{FieldManager: "console-inference-fleets"})
}

func (k *Kube) DisableModelFleetMembers(ctx context.Context, obj *unstructured.Unstructured, indexes []int) (*unstructured.Unstructured, error) {
	if obj == nil || obj.GetNamespace() == "" || obj.GetName() == "" || obj.GetUID() == "" || obj.GetResourceVersion() == "" {
		return nil, fmt.Errorf("model fleet namespace, name, UID and resource version are required")
	}
	type operation struct {
		Op    string `json:"op"`
		Path  string `json:"path"`
		Value any    `json:"value"`
	}
	patch := []operation{
		{Op: "test", Path: "/metadata/uid", Value: obj.GetUID()},
		{Op: "test", Path: "/metadata/resourceVersion", Value: obj.GetResourceVersion()},
	}
	for _, index := range indexes {
		patch = append(patch, operation{Op: "add", Path: fmt.Sprintf("/spec/members/%d/disabled", index), Value: true})
	}
	data, err := json.Marshal(patch)
	if err != nil {
		return nil, err
	}
	return k.dyn.Resource(ModelFleetsGVR).Namespace(obj.GetNamespace()).Patch(ctx, obj.GetName(), types.JSONPatchType, data, metav1.PatchOptions{
		FieldManager:    "console-inference-fleet-shutdown",
		FieldValidation: metav1.FieldValidationStrict,
	})
}

func (k *Kube) DeleteModelFleet(ctx context.Context, obj *unstructured.Unstructured) error {
	if obj == nil || obj.GetNamespace() == "" || obj.GetName() == "" || obj.GetUID() == "" || obj.GetResourceVersion() == "" {
		return fmt.Errorf("Fleet deletion requires namespace, name, UID and resource version")
	}
	uid, version := obj.GetUID(), obj.GetResourceVersion()
	return k.dyn.Resource(ModelFleetsGVR).Namespace(obj.GetNamespace()).Delete(ctx, obj.GetName(), metav1.DeleteOptions{
		Preconditions: &metav1.Preconditions{UID: &uid, ResourceVersion: &version},
	})
}

func (k *Kube) AppendModelFleetMembers(ctx context.Context, obj *unstructured.Unstructured, members []any, creationAnnotation string) (*unstructured.Unstructured, error) {
	if obj == nil || obj.GetNamespace() == "" || obj.GetName() == "" || obj.GetUID() == "" || obj.GetResourceVersion() == "" {
		return nil, fmt.Errorf("model fleet namespace, name, UID and resource version are required")
	}
	if len(members) == 0 {
		return nil, fmt.Errorf("model fleet members are required")
	}
	type operation struct {
		Op    string `json:"op"`
		Path  string `json:"path"`
		Value any    `json:"value"`
	}
	patch := []operation{{Op: "test", Path: "/metadata/uid", Value: obj.GetUID()}, {Op: "test", Path: "/metadata/resourceVersion", Value: obj.GetResourceVersion()}}
	if _, found, err := unstructured.NestedSlice(obj.Object, "spec", "members"); err != nil {
		return nil, err
	} else if !found {
		patch = append(patch, operation{Op: "add", Path: "/spec/members", Value: []any{}})
	}
	for _, member := range members {
		patch = append(patch, operation{Op: "add", Path: "/spec/members/-", Value: member})
	}
	if creationAnnotation != "" {
		const annotation = "console.modelsphere.dev/fleet-creation"
		if obj.GetAnnotations() == nil {
			patch = append(patch, operation{Op: "add", Path: "/metadata/annotations", Value: map[string]string{annotation: creationAnnotation}})
		} else {
			path := strings.NewReplacer("~", "~0", "/", "~1").Replace(annotation)
			patch = append(patch, operation{Op: "add", Path: "/metadata/annotations/" + path, Value: creationAnnotation})
		}
	}
	data, err := json.Marshal(patch)
	if err != nil {
		return nil, err
	}
	return k.dyn.Resource(ModelFleetsGVR).Namespace(obj.GetNamespace()).Patch(ctx, obj.GetName(), types.JSONPatchType, data, metav1.PatchOptions{FieldManager: "console-inference-fleets", FieldValidation: metav1.FieldValidationStrict})
}
