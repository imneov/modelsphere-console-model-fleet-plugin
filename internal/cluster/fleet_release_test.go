package cluster

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/storage/driver"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

const testFleetManifest = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: member\n"

func TestCheckFleetHelmRelease(t *testing.T) {
	const key = "sh.helm.release.v1.member.v3"
	r := &release.Release{
		Name: "member", Namespace: "service", Version: 3,
		Info: &release.Info{Status: release.StatusDeployed}, Manifest: testFleetManifest,
		Hooks: []*release.Hook{{Manifest: "apiVersion: batch/v1\nkind: Job\nmetadata:\n  generateName: cleanup-\n"}},
	}
	secrets := k8sfake.NewSimpleClientset().CoreV1().Secrets("service")
	if err := driver.NewSecrets(secrets).Create(key, r); err != nil {
		t.Fatal(err)
	}
	example, err := secrets.Get(t.Context(), key, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	example.UID = "unique-helm-secret"
	for _, tc := range []struct {
		name         string
		changeSecret func(*corev1.Secret)
		changeStored func(*release.Release)
		want         string
	}{
		{name: "gzip Helm Secret"},
		{name: "uncompressed release", changeStored: func(r *release.Release) {}},
		{name: "wrong type", changeSecret: func(s *corev1.Secret) { s.Type = corev1.SecretTypeOpaque }, want: "identity"},
		{name: "wrong owner", changeSecret: func(s *corev1.Secret) { s.Labels["owner"] = "other" }, want: "identity"},
		{name: "wrong label name", changeSecret: func(s *corev1.Secret) { s.Labels["name"] = "other" }, want: "identity"},
		{name: "wrong label revision", changeSecret: func(s *corev1.Secret) { s.Labels["version"] = "4" }, want: "identity"},
		{name: "wrong label status", changeSecret: func(s *corev1.Secret) { s.Labels["status"] = "superseded" }, want: "status"},
		{name: "missing UID", changeSecret: func(s *corev1.Secret) { s.UID = "" }, want: "identity"},
		{name: "deleting Secret", changeSecret: func(s *corev1.Secret) { now := metav1.Now(); s.DeletionTimestamp = &now }, want: "identity"},
		{name: "wrong name", changeStored: func(r *release.Release) { r.Name = "other" }, want: "identity"},
		{name: "wrong namespace", changeStored: func(r *release.Release) { r.Namespace = "other" }, want: "identity"},
		{name: "wrong revision", changeStored: func(r *release.Release) { r.Version++ }, want: "identity"},
		{name: "retired revision", changeStored: func(r *release.Release) { r.Info = &release.Info{Status: release.StatusSuperseded} }, changeSecret: func(s *corev1.Secret) { s.Labels["status"] = "superseded" }, want: "status"},
		{name: "missing status", changeStored: func(r *release.Release) { r.Info = nil }, want: "status"},
		{name: "missing release", changeSecret: func(s *corev1.Secret) { s.Data = nil }, want: "missing"},
		{name: "invalid JSON", changeSecret: func(s *corev1.Secret) {
			s.Data["release"] = base64.StdEncoding.AppendEncode(nil, []byte("private-value"))
		}, want: "invalid Helm release data"},
		{name: "empty hook", changeStored: func(r *release.Release) { r.Hooks = []*release.Hook{{}} }, want: "empty"},
		{name: "null hook", changeStored: func(r *release.Release) { r.Hooks = []*release.Hook{nil} }, want: "invalid"},
		{name: "storage in hook", changeStored: func(r *release.Release) {
			r.Hooks = []*release.Hook{{Manifest: strings.Replace(testFleetManifest, "ConfigMap", "PersistentVolume", 1)}}
		}, want: "PersistentVolume"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			secret := example.DeepCopy()
			if tc.changeStored != nil {
				installed := *r
				tc.changeStored(&installed)
				data, err := json.Marshal(installed)
				if err != nil {
					t.Fatal(err)
				}
				secret.Data["release"] = base64.StdEncoding.AppendEncode(nil, data)
			}
			if tc.changeSecret != nil {
				tc.changeSecret(secret)
			}
			client := k8sfake.NewSimpleClientset(secret)
			uid, err := NewKubeFrom(nil).WithTyped(client).CheckFleetHelmRelease(t.Context(), "service", "member", 3)
			if tc.want == "" {
				if err != nil || uid != string(example.UID) {
					t.Fatalf("got UID %q, err %v", uid, err)
				}
			} else if uid != "" || err == nil || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error(), "private-value") {
				t.Fatalf("unexpected guard result: UID %q, err %v", uid, err)
			}
			actions := client.Actions()
			if len(actions) != 1 || !actions[0].Matches("get", "secrets") || actions[0].GetNamespace() != "service" || actions[0].(k8stesting.GetAction).GetName() != key {
				t.Fatalf("expected one GET of the exact revision, got %v", actions)
			}
		})
	}
}

func TestFleetHelmManifest(t *testing.T) {
	nested := `apiVersion: v1
kind: List
items:
- apiVersion: v1
  kind: List
  items:
  - apiVersion: v1
    kind: PersistentVolumeClaim
    metadata:
      name: data`
	for _, tc := range []struct{ name, manifest, want string }{
		{"multiple documents", "# chart\n---\n" + testFleetManifest + "---\n" + testFleetManifest, ""},
		{"dependency", testFleetManifest + "---\n" + strings.ReplaceAll(testFleetManifest, "ConfigMap", "Namespace"), "Namespace"},
		{"nested list", nested, "PersistentVolumeClaim"},
		{"typed list", "apiVersion: v1\nkind: PersistentVolumeList\nitems: []", "PersistentVolume"},
		{"non-storage list", strings.Replace(nested, "PersistentVolumeClaim", "ConfigMap", 1), ""},
		{"empty", "---\n# comment\n", "empty"},
		{"null list item", "apiVersion: v1\nkind: List\nitems: [null]", "unidentified"},
		{"list missing items", "apiVersion: v1\nkind: List", "invalid resource list"},
		{"incomplete list item", "apiVersion: v1\nkind: List\nitems:\n- metadata: {name: item}", "unidentified"},
		{"missing resource name", "apiVersion: v1\nkind: ConfigMap", "unnamed"},
		{"private data in malformed document", "apiVersion: v1\nkind: [private-value]", "invalid"},
		{"duplicate kind", testFleetManifest + "kind: Namespace\n", "invalid"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := checkFleetManifest(tc.manifest)
			if tc.want == "" && err != nil || tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error(), "private-value")) {
				t.Fatalf("unexpected result: %v", err)
			}
		})
	}
}

func TestDecodeFleetHelmReleaseBound(t *testing.T) {
	var compressed bytes.Buffer
	w := gzip.NewWriter(&compressed)
	_, _ = w.Write([]byte(strings.Repeat("x", 65)))
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		data []byte
	}{
		{"decoded size", compressed.Bytes()},
		{"truncated gzip", compressed.Bytes()[:compressed.Len()-1]},
	} {
		t.Run(tc.name, func(t *testing.T) {
			limit := int64(64)
			if tc.name == "truncated gzip" {
				limit = 128
			}
			if _, err := decodeHelmRelease(base64.StdEncoding.AppendEncode(nil, tc.data), limit); err == nil {
				t.Fatal("accepted invalid or oversized release data")
			}
		})
	}
}
