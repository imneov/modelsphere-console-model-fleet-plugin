import type { ReactNode } from "react";


export const INFERENCE_MEMBER_CONFIG_EDITOR_VERSION = 1 as const;

export type InferenceApplyWith = "helm" | "llmsvc";
export type InferenceCatalogSchema = "v1" | "v2";

export interface InferenceChart {
  name: string;
  version: string;
}

export interface InferenceClusterInfo {
  name: string;
  profile: string;
  profileName?: string;
  priorityClassName?: string;
  schedulerName?: string;
  namespace?: string;
  chartRepo?: string;
  catalog: string;
  catalogFrom?: string;
  catalogRef?: string;
  catalogs?: InferenceCatalogInfo[];
  version: string;
  allowDeploy: boolean;
  sites?: InferenceSite[];
  warnings?: string[];
  llmservice?: InferenceLLMServiceInfo;
}

export interface InferenceLLMServiceInfo {
  served: boolean;
  available?: boolean;
  applyWith: InferenceApplyWith;
  newInstalls: InferenceApplyWith;
}

export interface InferenceCatalogInfo {
  name: string;
  url: string;
  source: string;
  ref?: string;
  default?: boolean;
  schema?: InferenceCatalogSchema;
}

export interface InferenceSite {
  name: string;
  url: string;
}

export interface InferenceRequires {
  gpus: number;
  vendor?: "nvidia" | "ascend" | "cambricon" | "hygon" | "amd";
  nodes?: number;
  topology?: string;
  gpuProduct?: string[];
  rdma?: boolean;
}

export interface InferenceInput {
  key: string;
  title: string;
  description?: string;
  type?: "string" | "integer" | "boolean";
  pattern?: string;
  example: string | number | boolean;
  default?: string | number | boolean;
  patcher?: string;
}

export interface InferenceModelVariant {
  id: string;
  version: string;
  digest: string;
  engine: string;
  default?: boolean;
  description?: string;
  link?: string;
  chart: InferenceChart;
  requires: InferenceRequires;
  servedName?: string;
  deprecated?: boolean | string;
  replaces?: string;
}

export interface InferenceVariantRef {
  id: string;
  version?: string;
}

export interface InferenceTuning {
  baseline: InferenceVariantRef;
  optimized: InferenceVariantRef;
  uplift?: number;
  workloads?: { name: string; uplift: number }[];
  report?: string;
}

export interface InferenceCatalogModel {
  name: string;
  displayName?: string;
  description?: string;
  family?: string;
  tags?: string[];
  deprecated?: boolean | string;
  source: { hf: string; revision?: string; sizeGiB?: number };
  defaultVariant: string;
  variants: (InferenceModelVariant & Partial<Pick<InferenceVariant, "servedName" | "image" | "inputs" | "values">>)[];
  tuning?: InferenceTuning[];
}

export interface InferenceVariant extends Omit<InferenceModelVariant, "servedName" | "deprecated" | "replaces"> {
  servedName: string;
  image?: { repository: string; tag: string; digest?: string };
  inputs?: InferenceInput[];
  values?: Record<string, unknown>;
}

export interface InferenceModelResponse {
  ref: string;
  schema: InferenceCatalogSchema;
  model: InferenceCatalogModel;
  variant: InferenceVariant;
  localPath?: string;
  pathTemplate?: string;
  imageRepository?: Record<string, string>;
}

export interface InferenceGPUSpec {
  vendor: string;
  resource: string;
  labelKey: string;
  products?: { product: string; values?: string[] }[];
}

export interface InferencePreset {
  description?: string;
  values?: Record<string, unknown>;
}

export interface InferenceSiteInput {
  key: string;
  value: string | number | boolean;
}

export interface InferenceSiteProfile {
  name: string;
  namespace?: string;
  catalogs?: { name: string; url: string; schemaVersion?: InferenceCatalogSchema; default?: boolean }[];
  catalog?: string;
  chartRepo?: string;
  chartPath?: string;
  registry?: { mirror?: string };
  model: { pathTemplate: string; overrides?: Record<string, string> };
  cache?: { enabled?: boolean; hostPath?: string };
  scaler?: {
    serverAddress?: string;
    sloAddress?: string;
    sloTokenSecret?: string;
    sloTokenKey?: string;
    serverHeaders?: Record<string, string>;
  };
  pdScale?: { syncPeriodSeconds?: number; deferTimeoutSeconds?: number };
  route?: {
    enabled?: boolean;
    gateway?: string;
    nginxConfigMap?: string;
    nginxService?: string;
    nginxSelector?: string;
    monitorConfigMap?: string;
    nginxPort?: number;
    auth?: InferenceRouteAuth;
  };
  schedule?: { priorityClassName?: string; schedulerName?: string };
  defaults?: { features?: { cart?: boolean; serviceMonitor?: boolean; sloRequirement?: boolean; scaler?: boolean } };
  inputs?: InferenceSiteInput[];
  presets?: Record<string, InferencePreset>;
  nodes?: {
    gpusPerNode?: number;
    gpus?: InferenceGPUSpec[];
    gpuProductAliases?: Record<string, string[]>;
  };
  sites?: InferenceSite[];
  extra?: Record<string, unknown>;
}

export interface InferenceNode {
  Name: string;
  GPUProduct: string;
  GPUResource?: string;
  GPUs: number;
  Schedulable: boolean;
  Ready: boolean;
  Kubelet?: string;
  InternalIP?: string;
  ExternalIP?: string;
  Taints?: string[];
  Conditions?: InferenceNodeCondition[];
  gpusUsed?: number;
  gpusFree?: number;
  gpuPods?: InferenceGPUPod[];
}

export interface InferenceNodeCondition {
  Type: string;
  Status: string;
  Reason?: string;
  Message?: string;
}

export interface InferenceGPUPod {
  namespace: string;
  name: string;
  gpus: number;
}

export interface InferenceRouteAuth {
  header?: string;
  prefix?: string;
  secretRef?: string;
  secretKey?: string;
  headers?: Record<string, string>;
}

export interface InferenceCatalogRevision {
  version: string;
  digest: string;
  releaseDate?: string;
  commit?: string;
  subject?: string;
  current?: boolean;
}

export interface InferenceRouteDirective {
  key: string;
  label: string;
  group: string;
  kind: "number" | "boolean" | "text";
  fallback: string;
  detail: string;
  needsAdaptive?: boolean;
  value?: string | number | boolean | null;
  set?: boolean;
}

export interface InferenceRouteOptions {
  route: string;
  directives: InferenceRouteDirective[];
  advanced: InferenceRouteDirective[];
  peers?: { count: number };
  adaptive_cc_derived?: Record<string, { static_max: number; min: number; init: number }>;
}

export interface InferenceMemberConfigContext {
  cluster: InferenceClusterInfo;
  profile?: InferenceSiteProfile;
  nodes: InferenceNode[];
  /** Full response for the selected recipe, including values, inputs and model tuning. */
  model: InferenceModelResponse;
  routeOptions?: InferenceRouteOptions | null;
  defaultLocalPath?: string;
  siteInputs?: InferenceSiteInput[];
}

export interface InferenceMemberConfigAdapter {
  loadContext(signal?: AbortSignal): Promise<InferenceMemberConfigContext>;
  /** Resolve a complete variant or model response, including values and inputs, before composing another recipe or version. */
  loadRecipeVersion?(catalog: string, model: string, variantId: string, version: string, signal?: AbortSignal): Promise<unknown>;
  listRecipeVersions?(catalog: string, model: string, variantId: string, signal?: AbortSignal): Promise<string[]>;
  /** Returns the complete plan, including hash, source, chart and layers. */
  compose(request: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  /** Returns planHash, changed, output, exists and revision for this plan hash. */
  diff(hash: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
}

export interface InferenceMemberConfigSelection {
  recipeId: string;
  recipeVersion?: string;
  minCards: number;
  maxCards: number;
}

export interface InferenceMemberGpuGroup {
  id: string;
  resource?: string;
  vendor: string;
  product: string;
  cardsByNode: number[];
  freeByNode?: number[];
  freeCards?: number;
}

export interface InferenceMemberConfigSaveResult {
  selection: InferenceMemberConfigSelection;
  planRequest: Record<string, unknown>;
  plan: Record<string, unknown>;
  diff: Record<string, unknown>;
  applyWith: InferenceApplyWith;
  device: string;
  minReplicas: number;
  maxReplicas: number;
  warnings: string[];
}

export interface InferenceMemberConfigEditorProps {
  workspaceHeader?: ReactNode;
  toolbarActions?: ReactNode;
  localPathHelper?: (currentPath: string, onSelectPath: (path: string) => void) => ReactNode;
  resolveModelLabel?: (localPath: string) => string | undefined;
  inline?: boolean;
  draft?: MemberConfigDraft;
  onDraftChange?(draft: MemberConfigDraft): void;
  onValidityChange?(valid: boolean): void;
  onSelectionChange?(selection: InferenceMemberConfigSelection): void;
  memberId: string;
  release: string;
  namespace: string;
  serviceModelName: string;
  gpuGroup: InferenceMemberGpuGroup;
  initialSelection: InferenceMemberConfigSelection;
  initialPlanRequest: Record<string, unknown>;
  initialPlan: Record<string, unknown>;
  initialDiff: Record<string, unknown>;
  routeOverrides?: Record<string, unknown>;
  /** All transport is scoped by this adapter; no global API or autocomplete fallback is used. */
  adapter: InferenceMemberConfigAdapter;
  onSave(result: InferenceMemberConfigSaveResult): void | Promise<void>;
  onCancel(): void;
  onDirtyChange?(dirty: boolean): void;
}

export type InferenceMemberConfigResult = InferenceMemberConfigSaveResult;

/** A member's editable state is owned by its GPU group, before a release exists. */
export interface MemberConfigDraft {
  groupId: string;
  selection: InferenceMemberConfigSelection;
  planRequest?: Record<string, unknown>;
  editorState?: { form: Record<string, unknown>; recovery: Record<string, unknown>; cardDraft?: { min: string; max: string } };
  applyWith?: InferenceApplyWith;
  error?: string;
  changedCount: number;
  hasCommonChanges?: boolean;
  initialLocalPath?: string;
  autoModelLabelKey?: string;
  engine?: string;
  capabilities?: {
    chart: InferenceChart;
    engine: string;
    sharedKvBackends: string[];
    baseValues: Record<string, unknown>;
    pinnedNode?: { name: string; cards: number; freeCards?: number };
  };
}

export interface DraftMemberConfigEditorProps {
  workspaceHeader?: ReactNode;
  toolbarActions?: ReactNode;
  localPathHelper?: (currentPath: string, onSelectPath: (path: string) => void) => ReactNode;
  resolveModelLabel?: (localPath: string) => string | undefined;
  groupId: string;
  catalog: string;
  model: string;
  serviceModelName: string;
  gpuGroup: InferenceMemberGpuGroup;
  initialSelection: InferenceMemberConfigSelection;
  adapter: InferenceMemberConfigAdapter;
  draft?: MemberConfigDraft;
  prefill?: { node?: string; modelKey?: string; labelPrefix?: string; localPath?: string };
  onDraftChange(draft: MemberConfigDraft): void;
  onValidityChange?(valid: boolean): void;
  onSelectionChange?(selection: InferenceMemberConfigSelection): void;
}
