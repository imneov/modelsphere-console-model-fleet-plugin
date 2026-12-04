package cluster

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/storage"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

const maxHelmReleaseBytes = 32 << 20

// CheckFleetHelmRelease reads only the revision identified by Swiss. The UID
// identifies a replacement even when Helm reuses a release name and revision.
func (k *Kube) CheckFleetHelmRelease(ctx context.Context, namespace, name string, revision int) (string, error) {
	if k.typed == nil || namespace == "" || name == "" || revision < 1 {
		return "", errors.New("cannot verify Helm release without a Kubernetes client and an exact revision")
	}
	key := fmt.Sprintf("%s.%s.v%d", storage.HelmStorageType, name, revision)
	secret, err := k.typed.CoreV1().Secrets(namespace).Get(ctx, key, metav1.GetOptions{})
	if err != nil {
		return "", fmt.Errorf("could not read Helm release Secret %s/%s (%s)", namespace, key, apierrors.ReasonForError(err))
	}
	if secret.Name != key || secret.Namespace != namespace || secret.UID == "" || secret.DeletionTimestamp != nil ||
		secret.Type != "helm.sh/release.v1" || secret.Labels["owner"] != "helm" || secret.Labels["name"] != name ||
		secret.Labels["version"] != strconv.Itoa(revision) {
		return "", errors.New("Helm release Secret identity does not match the member revision")
	}

	var installed struct {
		Name      string
		Namespace string
		Version   int
		Info      struct{ Status release.Status }
		Manifest  string
		Hooks     []*release.Hook
	}
	data, err := decodeHelmRelease(secret.Data["release"], maxHelmReleaseBytes)
	if err != nil {
		return "", err
	}
	if json.Unmarshal(data, &installed) != nil {
		return "", errors.New("invalid Helm release data")
	}
	if installed.Name != name || installed.Namespace != namespace || installed.Version != revision ||
		installed.Info.Status.String() != secret.Labels["status"] ||
		(installed.Info.Status != release.StatusDeployed && installed.Info.Status != release.StatusFailed) {
		return "", errors.New("stored Helm release identity, revision or status does not match an idle member")
	}
	if err := checkFleetManifest(installed.Manifest); err != nil {
		return "", err
	}
	for _, hook := range installed.Hooks {
		if hook == nil {
			return "", errors.New("invalid Helm release hook")
		}
		if err := checkFleetManifest(hook.Manifest); err != nil {
			return "", err
		}
	}
	return string(secret.UID), nil
}

// Helm's Secret driver accepts both gzip and legacy uncompressed JSON. Bound
// decompression before parsing and keep chart values out of diagnostic errors.
func decodeHelmRelease(encoded []byte, limit int64) ([]byte, error) {
	if len(encoded) == 0 || len(encoded) > corev1.MaxSecretSize {
		return nil, errors.New("missing or oversized Helm release data")
	}
	data, err := base64.StdEncoding.AppendDecode(nil, encoded)
	if err != nil {
		return nil, errors.New("invalid Helm release encoding")
	}
	if bytes.HasPrefix(data, []byte{0x1f, 0x8b, 0x08}) {
		r, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return nil, errors.New("invalid compressed Helm release")
		}
		defer r.Close()
		data, err = io.ReadAll(io.LimitReader(r, limit+1))
		if err != nil {
			return nil, errors.New("invalid compressed Helm release")
		}
	}
	if int64(len(data)) > limit {
		return nil, errors.New("Helm release exceeds the inspection size limit")
	}
	return data, nil
}

type fleetManifestObject struct {
	APIVersion string `yaml:"apiVersion"`
	Kind       string `yaml:"kind"`
	Metadata   struct {
		Name         string `yaml:"name"`
		GenerateName string `yaml:"generateName"`
	} `yaml:"metadata"`
	Items []*fleetManifestObject `yaml:"items"`
}

func checkFleetManifest(manifest string) error {
	docs := yaml.NewDecoder(strings.NewReader(manifest))
	found := false
	for {
		var obj *fleetManifestObject
		err := docs.Decode(&obj)
		if err == io.EOF {
			break
		}
		if err != nil {
			return errors.New("invalid installed Helm manifest")
		}
		if obj != nil {
			found = true
			if err := obj.check(); err != nil {
				return err
			}
		}
	}
	if !found {
		return errors.New("empty installed Helm manifest")
	}
	return nil
}

func (obj *fleetManifestObject) check() error {
	if obj.APIVersion == "" || obj.Kind == "" {
		return errors.New("installed Helm manifest has an unidentified resource")
	}
	itemKind := strings.TrimSuffix(obj.Kind, "List")
	switch itemKind {
	case "PersistentVolume", "PersistentVolumeClaim", "Namespace":
		return fmt.Errorf("installed Helm release manages %s; automatic deletion would risk stored data or shared resources", itemKind)
	}
	if itemKind != obj.Kind || obj.Items != nil {
		if obj.Items == nil {
			return errors.New("installed Helm manifest has an invalid resource list")
		}
		for _, item := range obj.Items {
			if item == nil {
				return errors.New("installed Helm manifest has an unidentified list item")
			}
			if itemKind != "" && itemKind != obj.Kind {
				if item.Kind == "" {
					item.Kind = itemKind
				}
				if item.APIVersion == "" {
					item.APIVersion = obj.APIVersion
				}
			}
			if err := item.check(); err != nil {
				return err
			}
		}
		return nil
	}
	if obj.Metadata.Name == "" && obj.Metadata.GenerateName == "" {
		return errors.New("installed Helm manifest has an unnamed resource")
	}
	return nil
}
