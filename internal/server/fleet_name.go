package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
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

	var matched *unstructured.Unstructured
	for i := range fleets {
		fleet := &fleets[i]
		model, _, _ := unstructured.NestedString(fleet.Object, "spec", "modelName")
		if fleet.GetName() == input.Name {
			matched = fleet
		} else if model == input.Name {
			writeFleetError(w, fleetFailure(http.StatusConflict, "FleetAlreadyExists", "service name is already used by an inference fleet"))
			return
		}
	}
	ns, err := kube.Dynamic().Resource(fleetNamespacesGVR).Get(ctx, input.Name, metav1.GetOptions{})
	namespaceExists := err == nil
	if err != nil && !apierrors.IsNotFound(err) {
		writeFleetError(w, fleetNamespaceAPIError(err))
		return
	}
	record := (*fleetCreation)(nil)
	if matched != nil {
		record = fleetCreationRecord(matched)
	}
	if namespaceExists {
		if ns.GetDeletionTimestamp() != nil {
			writeFleetError(w, fleetFailure(http.StatusConflict, "NamespaceTerminating", "service namespace is terminating"))
			return
		}
		claim := ns.GetAnnotations()[namespaceClaimAnnotation]
		if claim != "" && (record == nil || claim != record.NamespaceClaim) {
			writeFleetError(w, fleetFailure(http.StatusConflict, "NamespaceConflict", "service namespace is reserved by another creation operation"))
			return
		}

	}
	result := map[string]any{"name": input.Name, "mode": "create", "namespaceExists": namespaceExists, "nextMemberIndex": 1}
	if matched != nil {
		if err := s.fleetAppendAvailable(ctx, scope, matched); err != nil {
			writeFleetError(w, err)
			return
		}
		members, _, _ := unstructured.NestedSlice(matched.Object, "spec", "members")
		if len(members) >= 32 {
			writeFleetError(w, fleetFailure(http.StatusConflict, "FleetMemberLimitReached", "inference fleet cannot contain more than 32 members"))
			return
		}
		highest := len(members)
		memberNames, releaseNames := []string{}, []string{}
		for _, raw := range members {
			member, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			name, _, _ := unstructured.NestedString(member, "name")
			memberNames = append(memberNames, name)
			if strings.HasPrefix(name, "member-") {
				if n, err := strconv.Atoi(strings.TrimPrefix(name, "member-")); err == nil && n > highest {
					highest = n
				}
			}
		}
		if record != nil {
			for _, member := range record.Request.Members {
				releaseNames = append(releaseNames, member.Release)
				if strings.HasPrefix(member.Release, input.Name+"-") {
					if n, err := strconv.Atoi(strings.TrimPrefix(member.Release, input.Name+"-")); err == nil && n > highest {
						highest = n
					}
				}
			}
		}
		model, _, _ := unstructured.NestedString(matched.Object, "spec", "modelName")
		if model == "" {
			model = matched.GetName()
		}
		result["mode"], result["nextMemberIndex"] = "append", highest+1
		result["existingFleet"] = map[string]any{"name": matched.GetName(), "namespace": matched.GetNamespace(), "uid": matched.GetUID(), "modelName": model, "memberCount": len(members), "memberNames": memberNames, "releaseNames": releaseNames}
	}
	if namespaceExists {
		ready, err := fleetMemberAccessReady(ctx, kube, input.Name, scope.config.MemberAccess, memberAccessOperate)
		if err != nil {
			writeFleetError(w, err)
			return
		}
		if !ready {
			writeFleetError(w, fleetFailure(http.StatusConflict, "NamespaceUnmanaged", "service namespace exists but is not managed by the inference fleet plugin"))
			return
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, result)
}
