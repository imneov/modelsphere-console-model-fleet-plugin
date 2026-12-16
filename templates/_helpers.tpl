{{- define "fleetd.fullname" -}}
{{- printf "%s-fleetd" .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "fleetd.autoMemberAccess" -}}
{{- if and .Values.inferenceFleets.rbac.create .Values.inferenceFleets.rbac.autoAuthorizeMembers .Values.inferenceFleets.rbac.allowCreate (or .Values.inferenceFleets.rbac.allowShutdown .Values.inferenceFleets.rbac.allowDelete) -}}true{{- end -}}
{{- end -}}

{{- define "fleetd.accessController" -}}
{{- printf "%s-access" (include "fleetd.fullname" . | trunc 56 | trimSuffix "-") -}}
{{- end -}}

{{- define "fleetd.memberClusterRole" -}}
{{- printf "%s-%s-members" (include "fleetd.fullname" .) .Release.Namespace -}}
{{- end -}}

{{- define "fleetd.memberAccess" -}}
name: {{ printf "%s-fleet-members" (include "fleetd.fullname" .) | quote }}
serviceAccount: {{ include "fleetd.fullname" . | quote }}
serviceAccountNamespace: {{ .Release.Namespace | quote }}
{{- if eq (include "fleetd.autoMemberAccess" .) "true" }}
automatic: true
clusterRole: {{ include "fleetd.memberClusterRole" . | quote }}
{{- if and .Values.inferenceFleets.rbac.allowDelete .Values.inferenceFleets.rbac.allowNamespaceCleanup }}
namespaceVerbs: [patch, delete]
listAllNamespaceResources: true
{{- end }}
{{- end }}
rules:
  {{- include "fleetd.memberRules" . | nindent 2 }}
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
{{- include "fleetd.memberWorkloadRules" . }}
{{- if and .Values.inferenceFleets.rbac.allowDelete .Values.inferenceFleets.rbac.allowNamespaceCleanup }}
{{- if and .Values.inferenceFleets.rbac.create (ne (include "fleetd.autoMemberAccess" .) "true") (or (not .Values.inferenceFleets.rbac.autoAuthorizeMembers) (gt (len .Values.inferenceFleets.rbac.memberNamespaces) 0)) }}
  {{- fail "inferenceFleets.rbac.allowNamespaceCleanup=true requires automatic member authorization (autoAuthorizeMembers=true and allowCreate=true); manual memberNamespaces Roles omit core secrets list permissions required to verify namespace emptiness" }}
{{- end }}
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

{{- define "fleetd.memberWorkloadRules" -}}
- apiGroups: [routing.modelsphere.dev]
  resources: [modelroutes]
  verbs: [get]
- apiGroups: [apps]
  resources: [deployments]
  verbs: [list]
- apiGroups: [""]
  resources: [pods]
  verbs: [list]
{{- if and .Values.inferenceFleets.rbac.allowDelete .Values.inferenceFleets.rbac.allowNamespaceCleanup }}
- apiGroups: [coordination.k8s.io]
  resources: [leases]
  verbs: [get, delete]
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
  {{- $backends = prepend $backends (dict "name" $name "url" (printf "%s/api" (trimSuffix "/api" (trimSuffix "/" $swiss.endpoint))) "prefix" "/oapis/swiss.modelsphere.dev/v1alpha1" "apiKeyRef" $swiss.apiKeyRef "apiKeyKey" $swiss.apiKeyKey) -}}
{{- end -}}
{{- toYaml $backends -}}
{{- end -}}
