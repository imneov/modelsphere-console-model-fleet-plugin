{{- define "fleetd.fullname" -}}
{{- printf "%s-fleetd" .Release.Name | trunc 63 | trimSuffix "-" -}}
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
