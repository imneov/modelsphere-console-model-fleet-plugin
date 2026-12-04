package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/util/validation"
)

// Leave room for the -NN suffix within Helm's 53-character release limit.
const fleetServiceNameRule = "service name must start with a lowercase letter, contain only lowercase letters, digits or hyphens, end with a letter or digit, and be at most 50 characters"

func validFleetServiceName(name string) bool {
	return len(name) > 0 && len(name) <= 50 && name[0] >= 'a' && name[0] <= 'z' && len(validation.IsDNS1123Label(name)) == 0
}

// Check availability without reserving or creating any resources during preview.
// Preparation and publication repeat conflict checks to handle concurrent requests.
func (s *Server) handleValidateFleetName(w http.ResponseWriter, r *http.Request) {
	if !s.authorize(w, r, "create", "modelfleets", "") {
		return
	}
	scope, kube, ok := s.requestFleetScope(w, r)
	if !ok {
		return
	}
	var input struct {
		Name string `json:"name"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF || !validFleetServiceName(input.Name) || protectedFleetNamespace(scope, input.Name) {
		writeFleetError(w, fleetFailure(http.StatusBadRequest, "InvalidRequest", fleetServiceNameRule+"; reserved names cannot be used"))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	fleets, err := kube.ListModelFleets(ctx, scope.config.Namespace)
	if err != nil {
		writeFleetError(w, fleetClusterError(err))
		return
	}
	for _, fleet := range fleets {
		model, _, _ := unstructured.NestedString(fleet.Object, "spec", "modelName")
		if fleet.GetName() == input.Name || model == input.Name {
			writeFleetError(w, fleetFailure(http.StatusConflict, "FleetAlreadyExists", "service name is already used by an inference fleet"))
			return
		}
	}
	_, err = kube.Dynamic().Resource(fleetNamespacesGVR).Get(ctx, input.Name, metav1.GetOptions{})
	if err == nil {
		writeFleetError(w, fleetFailure(http.StatusConflict, "NamespaceConflict", "service namespace already exists"))
		return
	}
	if !apierrors.IsNotFound(err) {
		writeFleetError(w, fleetNamespaceAPIError(err))
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"name": input.Name})
}
