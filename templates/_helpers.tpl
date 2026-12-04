{{- define "fleetd.fullname" -}}
{{- printf "%s-fleetd" .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "fleetd.memberNamespaces" -}}
{{- $names := list -}}
{{- range .Values.inferenceFleets.rbac.memberNamespaces -}}
  {{- if not (regexMatch "^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$" .) -}}
    {{- fail "inferenceFleets.rbac.memberNamespaces entries must be DNS labels" -}}
  {{- end -}}
  {{- $names = append $names . -}}
{{- end -}}
{{- toYaml (uniq $names) -}}
{{- end -}}

{{- define "fleetd.memberRules" -}}
- apiGroups: [routing.modelsphere.dev]
  resources: [modelroutes]
  verbs: [get]
- apiGroups: [apps]
  resources: [deployments]
  verbs: [list]
- apiGroups: [""]
  resources: [pods]
  verbs: [list]
{{- if .Values.inferenceFleets.rbac.allowDelete }}
- apiGroups: [""]
  resources: [secrets]
  verbs: [get]
{{- end }}
{{- if and .Values.inferenceFleets.rbac.allowDelete .Values.inferenceFleets.rbac.allowNamespaceCleanup }}
{{- range .Values.inferenceFleets.rbac.namespaceCleanupResources }}
{{- $group := .apiGroup | default "" }}
{{- if and $group (not (regexMatch "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$" $group)) }}
  {{- fail "namespaceCleanupResources.apiGroup must be an explicit API group without wildcards" }}
{{- end }}
{{- if not .resources }}
  {{- fail "namespaceCleanupResources.resources must not be empty" }}
{{- end }}
{{- range .resources }}
  {{- if not (regexMatch "^[a-z][a-z0-9.-]*$" .) }}
    {{- fail "namespaceCleanupResources.resources must contain explicit resource names without wildcards or subresources" }}
  {{- end }}
{{- end }}
- apiGroups: [{{ $group | quote }}]
  resources: {{ .resources | toJson }}
  verbs: [list]
{{- end }}
{{- end }}
{{- end -}}

{{- define "fleetd.selectorLabels" -}}
app.kubernetes.io/name: fleetd
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}

{{- define "fleetd.labels" -}}
{{ include "fleetd.selectorLabels" . }}
app.kubernetes.io/managed-by: {{ .Release.Service | quote }}
{{- end -}}

{{- define "fleetd.consoleNamespace" -}}
{{- .Values.console.namespace | default .Release.Namespace -}}
{{- end -}}

{{- define "fleetd.operationsNamespace" -}}
{{- .Values.operations.namespace | default .Release.Namespace -}}
{{- end -}}

{{- define "fleetd.swissBackends" -}}
{{- $backends := .Values.backends -}}
{{- $name := .Values.inferenceFleets.swissBackend -}}
{{- $swiss := mergeOverwrite (deepCopy .Values.swiss) (get .Values.consumed "modelsphere.dev/swiss" | default dict) -}}
{{- $explicit := false -}}
{{- range $backends -}}
  {{- if eq .name $name -}}{{- $explicit = true -}}{{- end -}}
{{- end -}}
{{- if and $name $swiss.endpoint (not $explicit) -}}
  {{- $backends = prepend $backends (dict "name" $name "url" (printf "%s/api" (trimSuffix "/api" (trimSuffix "/" $swiss.endpoint))) "prefix" "/api/deploy" "apiKeyRef" $swiss.apiKeyRef "apiKeyKey" $swiss.apiKeyKey) -}}
{{- end -}}
{{- toYaml $backends -}}
{{- end -}}
