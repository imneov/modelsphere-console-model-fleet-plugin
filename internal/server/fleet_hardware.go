package server

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"slices"

	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/selection"
)

type fleetGPUProduct struct {
	Product string   `json:"product"`
	Values  []string `json:"values"`
}

type fleetGPU struct {
	Vendor   string            `json:"vendor"`
	Resource string            `json:"resource"`
	LabelKey string            `json:"labelKey"`
	Products []fleetGPUProduct `json:"products"`
}

func mergeFleetValues(layers map[string]map[string]any) map[string]any {
	merged := map[string]any{}
	for _, layer := range []string{"defaults", "catalog", "site", "derived", "form", "edit", "autoscale", "canary-system"} {
		mergeFleetValueMap(merged, layers[layer])
	}
	return merged
}

func mergeFleetValueMap(dst, src map[string]any) {
	for key, value := range src {
		if object, ok := value.(map[string]any); ok {
			current, ok := dst[key].(map[string]any)
			if !ok {
				current = map[string]any{}
			}
			mergeFleetValueMap(current, object)
			dst[key] = current
			continue
		}
		dst[key] = cloneFleetValue(value)
	}
}

func cloneFleetValue(value any) any {
	switch value := value.(type) {
	case map[string]any:
		copy := map[string]any{}
		mergeFleetValueMap(copy, value)
		return copy
	case []any:
		copy := make([]any, len(value))
		for i, entry := range value {
			copy[i] = cloneFleetValue(entry)
		}
		return copy
	case []string:
		return slices.Clone(value)
	default:
		return value
	}
}

func fleetHardware(plan fleetSwissPlan, profile *fleetSwissProfile) (map[string]any, error) {
	fail := func(message string) (map[string]any, error) {
		return nil, fleetFailure(http.StatusUnprocessableEntity, "HardwareUnresolved", message)
	}
	values := mergeFleetValues(plan.Layers)
	resource := "nvidia.com/gpu"
	if value := fleetValue(values, "model", "gpuResource"); value != nil {
		text, ok := value.(string)
		if !ok {
			return fail("the member's model.gpuResource is not a string")
		}
		if text != "" {
			resource = text
		}
	}
	if profile == nil {
		return fail("the Swiss site profile is unavailable")
	}
	var gpu *fleetGPU
	for i := range profile.Nodes.GPUs {
		candidate := &profile.Nodes.GPUs[i]
		if candidate.Resource == resource {
			if gpu != nil {
				return fail("the GPU resource has multiple site definitions")
			}
			gpu = candidate
		}
	}
	if gpu == nil || gpu.Vendor == "" || gpu.LabelKey == "" {
		return fail(fmt.Sprintf("GPU resource %q has no complete site definition", resource))
	}
	aliases := map[string]string{}
	for _, product := range gpu.Products {
		if product.Product == "" {
			return fail("the site GPU product name is empty")
		}
		for _, value := range append([]string{product.Product}, product.Values...) {
			if previous, ok := aliases[value]; value == "" || ok && previous != product.Product {
				return fail("the site GPU product aliases are ambiguous")
			}
			aliases[value] = product.Product
		}
	}
	candidates, err := fleetGPUCandidates(values, gpu.LabelKey)
	if err != nil {
		return fail(err.Error())
	}
	products := map[string]bool{}
	for value := range candidates {
		product := aliases[value]
		if product == "" {
			product = value
		}
		products[product] = true
	}
	if len(products) != 1 {
		return fail("the member must constrain scheduling to exactly one GPU product")
	}
	hardware := map[string]any{"vendor": gpu.Vendor}
	for product := range products {
		hardware["model"] = product
	}
	if count := values["replicaCount"]; count != nil {
		replicas, ok := fleetReplicaCount(count)
		if !ok {
			return fail("the member's replicaCount must be a non-negative 32-bit integer")
		}
		hardware["replicas"] = replicas
	}
	return hardware, nil
}

func fleetGPUCandidates(values map[string]any, label string) (map[string]bool, error) {
	var selected map[string]bool
	if selector := values["nodeSelector"]; selector != nil {
		object, ok := selector.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("the member's nodeSelector is invalid")
		}
		if value, present := object[label]; present {
			text, ok := value.(string)
			if !ok || text == "" {
				return nil, fmt.Errorf("the GPU nodeSelector value is invalid")
			}
			if _, err := labels.NewRequirement(label, selection.In, []string{text}); err != nil {
				return nil, fmt.Errorf("the GPU nodeSelector is invalid: %w", err)
			}
			selected = map[string]bool{text: true}
		}
	}
	required := fleetValue(values, "affinity", "nodeAffinity", "requiredDuringSchedulingIgnoredDuringExecution")
	if required == nil {
		if selected == nil {
			return nil, fmt.Errorf("the member has no required GPU product constraint")
		}
		return selected, nil
	}
	object, ok := required.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("the member's required node affinity is invalid")
	}
	terms, ok := object["nodeSelectorTerms"].([]any)
	if !ok || len(terms) == 0 {
		return nil, fmt.Errorf("the member's required node affinity has no terms")
	}
	all := map[string]bool{}
	for _, raw := range terms {
		term, ok := raw.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("the member's node affinity term is invalid")
		}
		expressions, ok := term["matchExpressions"].([]any)
		if term["matchExpressions"] != nil && !ok {
			return nil, fmt.Errorf("the member's node affinity expressions are invalid")
		}
		candidates := cloneFleetCandidates(selected)
		var requirements []labels.Requirement
		for _, raw := range expressions {
			expression, ok := raw.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("the member's node affinity expression is invalid")
			}
			if expression["key"] != label {
				continue
			}
			operatorName, _ := expression["operator"].(string)
			operator, ok := map[string]selection.Operator{"In": selection.In, "NotIn": selection.NotIn, "Exists": selection.Exists, "DoesNotExist": selection.DoesNotExist, "Gt": selection.GreaterThan, "Lt": selection.LessThan}[operatorName]
			if !ok {
				return nil, fmt.Errorf("the GPU node affinity operator is invalid")
			}
			terms, err := fleetLabelValues(expression["values"])
			if err != nil {
				return nil, err
			}
			requirement, err := labels.NewRequirement(label, operator, terms)
			if err != nil {
				return nil, fmt.Errorf("the GPU node affinity is invalid: %w", err)
			}
			requirements = append(requirements, *requirement)
			if operator == selection.In {
				allowed := map[string]bool{}
				for _, value := range terms {
					if candidates == nil || candidates[value] {
						allowed[value] = true
					}
				}
				candidates = allowed
			}
		}
		if candidates == nil {
			return nil, fmt.Errorf("a required node affinity term does not constrain the GPU product")
		}
		for value := range candidates {
			matches := true
			for _, requirement := range requirements {
				matches = matches && requirement.Matches(labels.Set{label: value})
			}
			if matches {
				all[value] = true
			}
		}
	}
	return all, nil
}

func cloneFleetCandidates(in map[string]bool) map[string]bool {
	if in == nil {
		return nil
	}
	out := map[string]bool{}
	for value := range in {
		out[value] = true
	}
	return out
}

func fleetLabelValues(value any) ([]string, error) {
	if value == nil {
		return nil, nil
	}
	if strings, ok := value.([]string); ok {
		for _, value := range strings {
			if value == "" {
				return nil, fmt.Errorf("the GPU node affinity values must be non-empty strings")
			}
		}
		return strings, nil
	}
	list, ok := value.([]any)
	if !ok {
		return nil, fmt.Errorf("the GPU node affinity values are invalid")
	}
	out := make([]string, 0, len(list))
	for _, entry := range list {
		text, ok := entry.(string)
		if !ok || text == "" {
			return nil, fmt.Errorf("the GPU node affinity values must be non-empty strings")
		}
		out = append(out, text)
	}
	return out, nil
}

func fleetReplicaCount(value any) (int64, bool) {
	var number float64
	switch value := value.(type) {
	case json.Number:
		var err error
		number, err = value.Float64()
		if err != nil {
			return 0, false
		}
	case float64:
		number = value
	case int:
		number = float64(value)
	case int32:
		number = float64(value)
	case int64:
		number = float64(value)
	default:
		return 0, false
	}
	if math.IsNaN(number) || number < 0 || number > math.MaxInt32 || math.Trunc(number) != number {
		return 0, false
	}
	return int64(number), true
}
