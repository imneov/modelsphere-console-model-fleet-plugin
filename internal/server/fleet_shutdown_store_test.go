package server

import (
	"testing"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
)

func TestFleetShutdownStoreRestoresScopedOperations(t *testing.T) {
	t.Setenv("POD_NAMESPACE", "console-system")
	ctx := t.Context()
	client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{fleetShutdownConfigMaps: "ConfigMapList"})
	client.PrependReactor("create", "configmaps", func(action k8stesting.Action) (bool, runtime.Object, error) {
		object := action.(k8stesting.CreateAction).GetObject().(*unstructured.Unstructured)
		object.SetUID(types.UID(object.GetName()))
		object.SetResourceVersion("123")
		return false, nil, nil
	})
	store := newFleetShutdownStore(cluster.NewKubeFrom(client), "", "console-test")
	if store == nil || store.namespace != "console-system" {
		t.Fatalf("unexpected operation store: %+v", store)
	}
	var local fleetShutdownOperation
	local.FleetUID, local.TargetID = "fleet-01", "local"
	local.Members = []fleetShutdownMemberView{{fleetMemberInput: fleetMemberInput{Name: "member-01", Namespace: "member-system", Release: "member-release"}}}
	local.MemberStates = []fleetShutdownMemberState{{Route: "member-system/member-route"}}
	other := local
	other.TargetID = "remote"
	first, err := store.create(ctx, local.TargetID, local.FleetUID, local)
	if err != nil {
		t.Fatal(err)
	}
	second, err := store.create(ctx, other.TargetID, other.FleetUID, other)
	if err != nil {
		t.Fatal(err)
	}
	if first.object.GetName() == second.object.GetName() {
		t.Fatal("same Fleet UID collided across targets")
	}
	if _, err := store.create(ctx, local.TargetID, local.FleetUID, local); !apierrors.IsAlreadyExists(err) {
		t.Fatalf("duplicate operation creation: %v", err)
	}

	t.Setenv("POD_NAMESPACE", "fleet-plugin-system")
	restarted := newFleetShutdownStore(cluster.NewKubeFrom(client), "console-system", "console-test")
	loaded, err := restarted.get(ctx, local.TargetID, local.FleetUID)
	if err != nil || loaded.Operation.TargetID != "local" || loaded.object.GetResourceVersion() != "123" {
		t.Fatalf("reloaded operation = %+v, error = %v", loaded, err)
	}
	if _, err := restarted.update(ctx, loaded, other); err == nil {
		t.Fatal("update accepted a different target")
	}
	if _, err := restarted.update(ctx, loaded, local); err != nil {
		t.Fatal(err)
	}
	update := client.Actions()[len(client.Actions())-1].(k8stesting.UpdateAction).GetObject().(*unstructured.Unstructured)
	if update.GetResourceVersion() != "123" {
		t.Fatalf("update lost its resource version: %q", update.GetResourceVersion())
	}

	corrupt := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "ConfigMap",
		"metadata": map[string]any{"name": "corrupt", "namespace": store.namespace, "labels": map[string]any{fleetShutdownStoreLabel: store.installation}},
		"data":     map[string]any{fleetShutdownStoreData: "{"},
	}}
	if _, err := store.objects.Create(ctx, corrupt, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	records, err := restarted.list(ctx)
	if err == nil || len(records) != 2 {
		t.Fatalf("corrupt operation must leave both valid records visible: %d, %v", len(records), err)
	}
	if err := restarted.delete(ctx, loaded); err != nil {
		t.Fatal(err)
	}
	del := client.Actions()[len(client.Actions())-1].(k8stesting.DeleteAction).GetDeleteOptions()
	if del.Preconditions == nil || del.Preconditions.UID == nil || *del.Preconditions.UID != loaded.object.GetUID() || del.Preconditions.ResourceVersion == nil || *del.Preconditions.ResourceVersion != "123" {
		t.Fatalf("cleanup is missing deletion preconditions: %+v", del.Preconditions)
	}
}
