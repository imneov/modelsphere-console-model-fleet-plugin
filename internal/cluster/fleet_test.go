package cluster

import (
	"errors"
	"reflect"
	"sort"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic/fake"
	ktesting "k8s.io/client-go/testing"
)

func modelFleetFixture(namespace, name string) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "routing.modelsphere.dev/v1alpha1",
		"kind":       "ModelFleet",
		"metadata":   map[string]any{"namespace": namespace, "name": name},
		"spec":       map[string]any{"modelName": "qwen3-8b"},
	}}
}

func fleetClient(objs ...runtime.Object) *fake.FakeDynamicClient {
	return fake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{ModelFleetsGVR: "ModelFleetList"}, objs...)
}

func TestListModelFleetsIncludesManualObjectsWithinNamespace(t *testing.T) {
	manual := modelFleetFixture("llm-route", "qwen-trial")
	manual.Object["status"] = map[string]any{"totalCapacity": map[string]any{"readyReplicas": int64(1), "maxConcurrency": int64(50)}}
	managed := modelFleetFixture("llm-route", "qwen-dual")
	managed.SetLabels(map[string]string{"app.kubernetes.io/managed-by": "console"})
	client := fleetClient(manual, managed, modelFleetFixture("another-site", "hidden"))
	k := NewKubeFrom(client)
	items, err := k.ListModelFleets(t.Context(), "llm-route")
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, item := range items {
		names = append(names, item.GetName())
		if item.GetNamespace() != "llm-route" {
			t.Fatalf("cross-namespace object: %s/%s", item.GetNamespace(), item.GetName())
		}
	}
	sort.Strings(names)
	if !reflect.DeepEqual(names, []string{"qwen-dual", "qwen-trial"}) {
		t.Fatalf("names = %v", names)
	}
	action := client.Actions()[0].(ktesting.ListAction)
	if !action.GetListRestrictions().Labels.Empty() || !action.GetListRestrictions().Fields.Empty() {
		t.Fatalf("unexpected filtering: %+v", action.GetListRestrictions())
	}
	got, err := k.GetModelFleet(t.Context(), "llm-route", "qwen-trial")
	if err != nil || !reflect.DeepEqual(got.Object, manual.Object) {
		t.Fatalf("manual object changed: %v, err %v", got, err)
	}
	if _, err := k.GetModelFleet(t.Context(), "llm-route", "hidden"); !apierrors.IsNotFound(err) {
		t.Fatalf("cross-namespace get: %v", err)
	}
}

func TestListModelFleetsEmpty(t *testing.T) {
	items, err := NewKubeFrom(fleetClient()).ListModelFleets(t.Context(), "llm-route")
	if err != nil || items == nil || len(items) != 0 {
		t.Fatalf("empty list = %v, err %v", items, err)
	}
}

func TestCreateModelFleetScopedAndAtomic(t *testing.T) {
	client := fleetClient()
	k := NewKubeFrom(client)
	input := modelFleetFixture("", "qwen-dual")
	before := input.DeepCopy()
	created, err := k.CreateModelFleet(t.Context(), "llm-route", input)
	if err != nil {
		t.Fatal(err)
	}
	if created.GetNamespace() != "llm-route" || !reflect.DeepEqual(input, before) {
		t.Fatalf("created namespace %q; caller mutated = %v", created.GetNamespace(), !reflect.DeepEqual(input, before))
	}
	action := client.Actions()[0]
	options := action.(interface{ GetCreateOptions() metav1.CreateOptions }).GetCreateOptions()
	if action.GetVerb() != "create" || action.GetNamespace() != "llm-route" || action.GetSubresource() != "" || options.FieldManager != "console-inference-fleets" {
		t.Fatalf("unexpected create action: %+v", action)
	}
	if _, err := k.CreateModelFleet(t.Context(), "llm-route", input); !apierrors.IsAlreadyExists(err) {
		t.Fatalf("second create = %v", err)
	}
	got, err := k.GetModelFleet(t.Context(), "llm-route", "qwen-dual")
	if err != nil || !reflect.DeepEqual(got.Object, created.Object) {
		t.Fatalf("conflict changed object: %v, err %v", got, err)
	}
}

func TestModelFleetsRefuseUnscopedRequests(t *testing.T) {
	client := fleetClient()
	k := NewKubeFrom(client)
	if _, err := k.ListModelFleets(t.Context(), ""); err == nil {
		t.Fatal("unscoped list allowed")
	}
	for _, identity := range [][2]string{{"", "qwen"}, {"llm-route", ""}} {
		if _, err := k.GetModelFleet(t.Context(), identity[0], identity[1]); err == nil {
			t.Fatal("incomplete get allowed")
		}
	}
	for _, tc := range []struct {
		namespace string
		obj       *unstructured.Unstructured
	}{
		{"", modelFleetFixture("llm-route", "qwen")},
		{"llm-route", modelFleetFixture("another-site", "qwen")},
		{"llm-route", modelFleetFixture("llm-route", "")},
		{"llm-route", nil},
	} {
		if _, err := k.CreateModelFleet(t.Context(), tc.namespace, tc.obj); err == nil {
			t.Fatalf("invalid create allowed: %+v", tc)
		}
	}
	if len(client.Actions()) != 0 {
		t.Fatalf("invalid requests reached Kubernetes: %+v", client.Actions())
	}
}

func TestModelFleetsPreserveKubernetesErrors(t *testing.T) {
	for _, verb := range []string{"get", "list", "create"} {
		for label, want := range map[string]error{
			"forbidden": apierrors.NewForbidden(ModelFleetsGVR.GroupResource(), "qwen", errors.New("denied")),
			"missing":   apierrors.NewNotFound(ModelFleetsGVR.GroupResource(), "qwen"),
			"transport": errors.New("connection refused"),
		} {
			t.Run(verb+"/"+label, func(t *testing.T) {
				client := fleetClient()
				client.PrependReactor(verb, ModelFleetsGVR.Resource, func(ktesting.Action) (bool, runtime.Object, error) {
					return true, nil, want
				})
				k := NewKubeFrom(client)
				var err error
				switch verb {
				case "get":
					_, err = k.GetModelFleet(t.Context(), "llm-route", "qwen")
				case "list":
					_, err = k.ListModelFleets(t.Context(), "llm-route")
				case "create":
					_, err = k.CreateModelFleet(t.Context(), "llm-route", modelFleetFixture("llm-route", "qwen"))
				}
				if !errors.Is(err, want) {
					t.Fatalf("err = %v, want %v", err, want)
				}
			})
		}
	}
}
