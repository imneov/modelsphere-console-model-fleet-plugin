package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/uuid"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/tools/leaderelection"
	"k8s.io/client-go/tools/leaderelection/resourcelock"
)

const (
	fleetShutdownRetention  = 7 * 24 * time.Hour
	fleetShutdownStoreLabel = "console.modelsphere.dev/fleet-shutdown"
	fleetShutdownStoreData  = "operation.json"
)

var fleetShutdownConfigMaps = schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}

type fleetShutdownStore struct {
	kube         *cluster.Kube
	objects      dynamic.ResourceInterface
	namespace    string
	installation string
}

type fleetShutdownRecord struct {
	Operation fleetShutdownOperation
	object    *unstructured.Unstructured
}

func newFleetShutdownStore(kube *cluster.Kube, namespace, installation string) *fleetShutdownStore {
	if kube == nil || kube.Dynamic() == nil {
		return nil
	}
	if namespace == "" {
		namespace = strings.TrimSpace(os.Getenv("POD_NAMESPACE"))
	}
	if namespace == "" {
		mounted, _ := os.ReadFile("/var/run/secrets/kubernetes.io/serviceaccount/namespace")
		namespace = strings.TrimSpace(string(mounted))
	}
	if len(validation.IsDNS1123Label(namespace)) != 0 {
		return nil
	}
	if installation == "" {
		installation = "console"
	}
	return &fleetShutdownStore{
		kube:         kube,
		objects:      kube.Dynamic().Resource(fleetShutdownConfigMaps).Namespace(namespace),
		namespace:    namespace,
		installation: fleetShutdownDigest(installation),
	}
}

func fleetShutdownDigest(value string) string {
	digest := sha256.Sum256([]byte(value))
	return fmt.Sprintf("%x", digest[:16])
}

func (s *fleetShutdownStore) name(targetID, fleetUID string) string {
	return "console-fleet-shutdown-" + fleetShutdownDigest(s.installation+"\x00"+targetID+"\x00"+fleetUID)
}

func (s *fleetShutdownStore) decode(object *unstructured.Unstructured) (*fleetShutdownRecord, error) {
	if object.GetLabels()[fleetShutdownStoreLabel] != s.installation {
		return nil, fmt.Errorf("unexpected owner for shutdown record %s/%s", s.namespace, object.GetName())
	}
	raw, _, err := unstructured.NestedString(object.Object, "data", fleetShutdownStoreData)
	if err != nil {
		return nil, fmt.Errorf("read shutdown record %s/%s: %w", s.namespace, object.GetName(), err)
	}
	var op fleetShutdownOperation
	if err := json.Unmarshal([]byte(raw), &op); err != nil {
		return nil, fmt.Errorf("decode shutdown record %s/%s: %w", s.namespace, object.GetName(), err)
	}
	if op.TargetID == "" || op.FleetUID == "" || s.name(op.TargetID, op.FleetUID) != object.GetName() {
		return nil, fmt.Errorf("invalid target identity for shutdown record %s/%s", s.namespace, object.GetName())
	}
	if len(op.Members) == 0 || len(op.Members) != len(op.MemberStates) {
		return nil, fmt.Errorf("invalid member state for shutdown record %s/%s", s.namespace, object.GetName())
	}
	return &fleetShutdownRecord{Operation: op, object: object}, nil
}

func (s *fleetShutdownStore) get(ctx context.Context, targetID, fleetUID string) (*fleetShutdownRecord, error) {
	object, err := s.objects.Get(ctx, s.name(targetID, fleetUID), metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	return s.decode(object)
}

func (s *fleetShutdownStore) create(ctx context.Context, targetID, fleetUID string, op fleetShutdownOperation) (*fleetShutdownRecord, error) {
	if targetID == "" || fleetUID == "" || op.TargetID != targetID || op.FleetUID != fleetUID {
		return nil, errors.New("shutdown record target identity does not match its key")
	}
	raw, err := json.Marshal(op)
	if err != nil {
		return nil, err
	}
	object := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "ConfigMap",
		"metadata": map[string]any{"name": s.name(targetID, fleetUID), "namespace": s.namespace, "labels": map[string]any{fleetShutdownStoreLabel: s.installation}},
		"data":     map[string]any{fleetShutdownStoreData: string(raw)},
	}}
	created, err := s.objects.Create(ctx, object, metav1.CreateOptions{})
	if err != nil {
		return nil, err
	}
	return s.decode(created)
}

func (s *fleetShutdownStore) update(ctx context.Context, previous *fleetShutdownRecord, op fleetShutdownOperation) (*fleetShutdownRecord, error) {
	if s.name(op.TargetID, op.FleetUID) != previous.object.GetName() {
		return nil, errors.New("shutdown record target identity cannot change")
	}
	raw, err := json.Marshal(op)
	if err != nil {
		return nil, err
	}
	object := previous.object.DeepCopy()
	if err := unstructured.SetNestedField(object.Object, string(raw), "data", fleetShutdownStoreData); err != nil {
		return nil, err
	}
	updated, err := s.objects.Update(ctx, object, metav1.UpdateOptions{})
	if err != nil {
		return nil, err
	}
	return s.decode(updated)
}

func (s *fleetShutdownStore) list(ctx context.Context) ([]*fleetShutdownRecord, error) {
	selector := labels.Set{fleetShutdownStoreLabel: s.installation}.AsSelector().String()
	objects, err := s.objects.List(ctx, metav1.ListOptions{LabelSelector: selector})
	if err != nil {
		return nil, err
	}
	records := make([]*fleetShutdownRecord, 0, len(objects.Items))
	var decodeErrors []error
	for _, object := range objects.Items {
		record, err := s.decode(&object)
		if err != nil {
			decodeErrors = append(decodeErrors, err)
			continue
		}
		records = append(records, record)
	}
	return records, errors.Join(decodeErrors...)
}

func (s *fleetShutdownStore) delete(ctx context.Context, previous *fleetShutdownRecord) error {
	uid, revision := previous.object.GetUID(), previous.object.GetResourceVersion()
	if uid == "" || revision == "" {
		return errors.New("shutdown record deletion requires UID and resource version")
	}
	return s.objects.Delete(ctx, previous.object.GetName(), metav1.DeleteOptions{
		Preconditions: &metav1.Preconditions{UID: &uid, ResourceVersion: &revision},
	})
}

func (s *fleetShutdownStore) runLeader(ctx context.Context, run func(context.Context)) error {
	if s.kube.Typed() == nil {
		return errors.New("Kubernetes Lease client is unavailable")
	}
	lock := &resourcelock.LeaseLock{
		LeaseMeta: metav1.ObjectMeta{Namespace: s.namespace, Name: "console-fleet-shutdown-" + s.installation},
		Client:    s.kube.Typed().CoordinationV1(),
		LockConfig: resourcelock.ResourceLockConfig{
			Identity: string(uuid.NewUUID()),
		},
	}
	for ctx.Err() == nil {
		var worker sync.Mutex
		workerCtx, stopWorker := context.WithCancel(ctx)
		elector, err := leaderelection.NewLeaderElector(leaderelection.LeaderElectionConfig{
			Lock: lock, LeaseDuration: 30 * time.Second, RenewDeadline: 20 * time.Second, RetryPeriod: 5 * time.Second,
			Callbacks: leaderelection.LeaderCallbacks{
				OnStartedLeading: func(leaderCtx context.Context) {
					worker.Lock()
					defer worker.Unlock()
					if workerCtx.Err() == nil && leaderCtx.Err() == nil {
						run(leaderCtx)
					}
				},
				OnStoppedLeading: stopWorker,
			},
		})
		if err != nil {
			stopWorker()
			return err
		}
		elector.Run(workerCtx)
		stopWorker()
		worker.Lock()
		worker.Unlock()
	}
	return nil
}
