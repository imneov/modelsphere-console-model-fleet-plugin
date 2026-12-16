import type { InferenceMemberConfigContext, InferenceModelResponse } from "./memberConfigTypes";
import { isPdRecipe, recipeInfo, recipeUnitCards, recipeUnitNodes, resourceRange } from "./creation";
import { withModelLabelNodeAffinity } from "./modelStore";
import type { CreateInput, GpuGroup, GroupSelection, MemberPreview, PdSpec, Recipe, WizardData, WizardModel, WizardSiteData } from "./creation";

export interface FleetMemberInput {
  name: string;
  namespace: string;
  release: string;
}

export interface FleetCreateRequest {
  name: string;
  modelName: string;
  operationId?: string;
  managedNamespaceUID?: string;
  members: FleetMemberInput[];
}

export interface NameCheckResult {
  name: string;
  mode: "create" | "append";
  namespaceExists: boolean;
  nextMemberIndex: number;
  existingFleet?: {
    name: string;
    namespace: string;
    uid: string;
    modelName: string;
    memberCount: number;
    memberNames: string[];
    releaseNames: string[];
  };
}

export interface FleetCondition {
  type: string;
  status: "True" | "False" | "Unknown";
  observedGeneration?: number;
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
}

export interface FleetShutdownWorkload {
  deployment?: string;
  desired?: number;
  pods?: number;
  terminating?: number;
  message?: string;
}

export interface FleetShutdownMember extends FleetMemberInput {
  phase: "pending" | "scaling" | "verifying" | "stopped" | "blocked";
  error?: string;
  engine?: FleetShutdownWorkload;
  cart?: FleetShutdownWorkload;
}

export interface FleetShutdownOperation {
  id: string;
  fleetUID: string;
  phase: "pending" | "withdrawing" | "scaling" | "verifying" | "completed" | "blocked";
  message?: string;
  updatedAt: string;
  completedAt?: string;
  gateway: { state: "pending" | "withdrawn" | "unknown"; message?: string };
  members: FleetShutdownMember[];
}

export interface FleetDeletionOperation extends Omit<FleetShutdownOperation, "phase" | "members"> {
  phase: "pending" | "cleaning-access" | "withdrawing" | "draining" | "uninstalling" | "deleting-fleet" | "cleaning-namespace" | "completed" | "blocked";
  members: (Omit<FleetShutdownMember, "phase"> & { phase: "pending" | "uninstalling" | "verifying" | "stopped" | "blocked" })[];
}

export interface FleetStartupMember extends FleetMemberInput {
  phase: "pending" | "restoring" | "ready" | "blocked";
  error?: string;
}

export interface FleetStartupOperation {
  id: string;
  fleetUID: string;
  phase: "pending" | "restoring" | "publishing" | "completed" | "blocked";
  message?: string;
  updatedAt: string;
  completedAt?: string;
  gatewayPublished?: boolean;
  members: FleetStartupMember[];
}

export interface Fleet {
  metadata: { name: string; namespace: string; uid: string; generation: number; creationTimestamp: string };
  spec: {
    modelName?: string;
    members: {
      name: string;
      hardware: { vendor: string; model: string; replicas?: number };
      disabled?: boolean;
      backend: { modelRouteRef: string };
    }[];
  };
  status?: {
    endpoint?: string;
    observedGeneration?: number;
    conditions?: FleetCondition[];
    totalCapacity?: { readyReplicas?: number; maxConcurrency?: number };
    members?: { name: string; phase?: string; readyReplicas?: number; effectiveWeight?: number; maxConcurrency?: number; path?: string; tier?: number }[];
  };
  creation?: { operationId?: string; managedNamespaceUID?: string; request: Omit<FleetCreateRequest, "operationId" | "managedNamespaceUID">; appends?: { operationId: string; members: FleetMemberInput[] }[] };
  shutdown?: FleetShutdownOperation;
  deletion?: FleetDeletionOperation;
  startupAvailable?: boolean;
  startup?: FleetStartupOperation;
}

export type FleetView = Fleet;

export interface FleetListResponse {
  namespace: string;
  items: Fleet[];
}

export interface FleetTarget {
  readonly id: string;
  readonly label: string;
  readonly swissPrefix: string;
  readonly canDeploy: boolean;
  readonly canShutdown: boolean;
  readonly canDelete?: boolean;
  readonly shutdownAvailable?: boolean;
  readonly consoleAccessSite?: string;
}

export interface FleetTargets {
  defaultTarget: string;
  items: FleetTarget[];
}

export type Transport = (path: string, init?: RequestInit) => Promise<Response>;
export type ApplyWith = "helm" | "llmsvc";
export type ReleaseReference = Pick<FleetMemberInput, "namespace" | "release">;
type MemberWrite = ReleaseReference & Pick<MemberPreview, "planHash" | "planRequest">;
type Values = Record<string, unknown>;
type CatalogSchema = "v1" | "v2";

export interface SwissPlanRequest {
  catalog?: string;
  model: string;
  version?: string;
  variant: string;
  release: string;
  namespace: string;
  serviceId: string;
  localPath?: string;
  gpuProducts: string[];
  gpuResource?: string;
  chartVersion?: string;
  overrides: Values;
  editsYAML?: string;
}

export interface SwissUpgradeRequest {
  fromRelease: string;
  namespace: string;
  version?: string;
  chartVersion: string;
  gpuResource?: string;
  overrides: Values;
  editsYAML?: string;
  reuseSource?: boolean;
}

export interface SwissPlan {
  apiVersion: string;
  hash: string;
  release: { name: string; namespace: string };
  source: {
    catalog?: string;
    catalogName?: string;
    ref?: string;
    hf?: string;
    model: string;
    variant: string;
    version?: string;
    digest?: string;
    schema?: CatalogSchema;
  };
  chart: { name: string; version: string; repo?: string; path?: string };
  engine: string;
  profile: string;
  layers?: Record<string, Values>;
  createNamespace?: boolean;
  helmfile?: string;
  warnings?: string[];
  additionalAnnotations?: Record<string, string>;
}

export interface SwissDiff {
  planHash: string;
  changed: boolean;
  output: string;
  revision: number;
  exists: boolean;
}

export type MemberRecipe = SwissPlan["source"] & {
  modelLabel?: string;
  gpusPerNode?: number;
  nodes?: number;
  totalGpus?: number;
  totalNodes?: number;
  topology?: string;
  pd?: PdSpec;
  optimized?: boolean;
  uplift?: number;
};

export interface SwissApplyResult {
  planHash: string;
  release: string;
  revision: number;
  output: string;
  status: string;
  statusError?: string;
}

export interface SwissPlanStatus {
  phase: string;
  action?: string;
  revision?: number;
  startedAt?: string;
  updatedAt?: string;
  error?: string;
  note?: string;
}

export interface SwissPod {
  name: string;
  phase?: string;
  ready?: boolean;
  restarts?: number;
  node?: string;
  ageSeconds?: number;
  message?: string;
}

export interface SwissReleaseStatus extends ReleaseReference {
  exists: boolean;
  revision: number;
  uid?: string;
  backend?: ApplyWith;
  helmStatus?: string;
  model?: string;
  route?: string;
  url?: string;
  ready?: number;
  total?: number;
  cartPods?: number;
  pods?: SwissPod[];
  warning?: string;
  external?: boolean;
  editedInPlace?: boolean;
  planStatus?: SwissPlanStatus;
  llmservice?: {
    phase?: string;
    operatorPhase?: string;
    message?: string;
    revision?: number;
    conditions?: { type: string; status?: string; reason?: string; message?: string }[];
    deletion?: { stage?: string; outcome?: string; message?: string };
  };
}

export interface SwissDeployment extends ReleaseReference {
  model?: string;
  route?: string;
  chart?: string;
  variant?: string;
  version?: string;
  revision?: number;
  status?: string;
  phase?: string;
  backend?: ApplyWith;
}

interface SwissDeployments {
  deployments: SwissDeployment[];
  page: number;
  perPage: number;
  summary: { total: number };
}

export interface SwissObject {
  ref: { kind: string; apiVersion: string; namespace: string; name: string };
  live?: {
    uid?: string;
    metadata?: { uid?: string };
    generation?: number;
    created?: string;
    spec?: { nginx?: { route?: string; outputConfigMap?: string; service?: string } };
    status?: Values;
  };
  missing?: boolean;
  error?: string;
}

export interface SwissRun extends ReleaseReference {
  id: number;
  action: string;
  planHash: string;
  actor?: string;
  changed: boolean;
  error?: string;
  output?: string;
  note?: string;
  revision?: number;
  startedAt: string;
  endedAt: string;
}

export interface SwissRuns {
  hasStore: boolean;
  runs: SwissRun[];
}

export interface SwissRevision {
  revision: number;
  model?: string;
  variant?: string;
  version?: string;
  chart?: string;
  planHash?: string;
  current?: boolean;
}

export interface SwissRevisions extends ReleaseReference {
  revisions: SwissRevision[];
}

export interface SwissRecipeHistory {
  ref: string;
  schema: CatalogSchema;
  model: string;
  variant: string;
  revisions: { version: string; digest: string; releaseDate?: string; commit?: string; subject?: string; current?: boolean }[];
}

export interface DownloadedModelFile {
  key: string;
  name: string;
  source: string;
  node: string;
  state: string;
  fullPath: string;
  sizeBytes?: number;
  eligible?: boolean;
  labelPrefix?: string;
  matchedRecipe?: { catalog?: string; model?: string };
}

export interface FailedCreationCleanupResult {
  namespace: string;
  namespaceStatus: "removed" | "terminating" | "not-found" | "retained" | "blocked";
  message: string;
  members: { name: string; namespace: string; release: string; status: string; error?: string }[];
}

export interface FleetApi {
  readonly targetId?: string;
  loadTargets(signal?: AbortSignal): Promise<FleetTargets>;
  forTarget(target: FleetTarget): FleetApi;
  listFleets(signal?: AbortSignal): Promise<FleetListResponse>;
  getFleet(namespace: string, name: string): Promise<Fleet | null>;
  validateName(name: string, signal?: AbortSignal): Promise<NameCheckResult>;
  prepareNamespace(name: string, operationId: string, signal?: AbortSignal, options?: { appendToFleet?: boolean }): Promise<string | undefined>;
  cleanupFailedCreation?(name: string, operationId: string, members: FleetMemberInput[], signal?: AbortSignal): Promise<FailedCreationCleanupResult>;
  loadRecoveryContext(signal?: AbortSignal): Promise<Pick<WizardData, "targetId" | "clusterName" | "fleetNamespace" | "allowDeploy">>;
  loadWizard(signal?: AbortSignal): Promise<WizardSiteData>;
  loadCatalog(catalog: string, signal?: AbortSignal): Promise<WizardModel[]>;
  loadGpuGroups(clusterName: string, signal?: AbortSignal): Promise<GpuGroup[]>;
  defaultWeightPath(catalog: string, model: string, variant: string, version?: string, signal?: AbortSignal): Promise<string | undefined>;
  recipeHistory(catalog: string, model: string, variant: string, signal?: AbortSignal): Promise<SwissRecipeHistory>;
  recipeVersion(catalog: string, model: string, variant: string, version?: string, signal?: AbortSignal): Promise<Recipe>;
  loadDraftConfigContext?(catalog: string, model: string, recipeId: string, version?: string, signal?: AbortSignal): Promise<InferenceMemberConfigContext>;
  memberConfigContext?(member: MemberPreview, signal?: AbortSignal): Promise<InferenceMemberConfigContext>;
  rawRecipeVersion?(catalog: string, model: string, variant: string, version?: string, signal?: AbortSignal): Promise<InferenceModelResponse>;
  memberRecipe(source: SwissPlan["source"], signal?: AbortSignal): Promise<MemberRecipe>;
  previewMember(input: CreateInput, selection: GroupSelection, group: GpuGroup, recipe: Recipe, memberId: string, release: string, routeOverrides?: WizardData["routeOverrides"]): Promise<MemberPreview>;
  compose(request: SwissPlanRequest | SwissUpgradeRequest, signal?: AbortSignal): Promise<SwissPlan>;
  diff(planHash: string, signal?: AbortSignal): Promise<SwissDiff>;
  install(member: MemberWrite & { applyWith: ApplyWith }, note: string): Promise<SwissApplyResult>;
  apply(member: MemberWrite, note: string, expectRevision: number, applyWith: ApplyWith): Promise<SwissApplyResult>;
  listDeployments(page: number, signal?: AbortSignal): Promise<SwissDeployments>;
  releaseStatus(member: ReleaseReference, options?: { includeCart?: boolean; signal?: AbortSignal }): Promise<SwissReleaseStatus>;
  releasePlan(member: ReleaseReference, signal?: AbortSignal): Promise<SwissPlan | null>;
  releaseObjects(member: ReleaseReference, signal?: AbortSignal): Promise<SwissObject[]>;
  listNodes?(signal?: AbortSignal): Promise<SwissNode[]>;
  listDownloadedModels?(signal?: AbortSignal): Promise<DownloadedModelFile[]>;
  releaseRuns(member: ReleaseReference): Promise<SwissRuns>;
  releaseRevisions(member: ReleaseReference): Promise<SwissRevisions>;
  revisionPlan(member: ReleaseReference, revision: number): Promise<SwissPlan | null>;
  createFleet(request: FleetCreateRequest): Promise<Fleet>;
  appendFleetMembers(namespace: string, name: string, request: { modelName: string; operationId: string; expectedUid?: string; members: FleetMemberInput[] }): Promise<Fleet>;
  getFleetShutdown(fleet: Pick<Fleet["metadata"], "name" | "namespace" | "uid">, signal?: AbortSignal): Promise<FleetShutdownOperation | null>;
  startFleetShutdown(fleet: Fleet["metadata"]): Promise<FleetShutdownOperation>;
  getFleetStartup(fleet: Pick<Fleet["metadata"], "name" | "namespace" | "uid">, signal?: AbortSignal): Promise<FleetStartupOperation | null>;
  startFleetStartup(fleet: Fleet["metadata"]): Promise<FleetStartupOperation>;
  getFleetDeletion(fleet: Pick<Fleet["metadata"], "name" | "namespace" | "uid">, signal?: AbortSignal): Promise<FleetDeletionOperation | null>;
  startFleetDeletion(fleet: Fleet["metadata"], confirmName: string): Promise<FleetDeletionOperation>;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly member?: string,
    readonly structured = false,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function formatApiError(error: unknown, fallback: string): string {
  let message = error instanceof Error && error.message.trim() ? error.message : fallback;
  if (message.includes("service namespace already exists")) {
    message = "该名称的命名空间已被其他创建操作占用，请更换名称。";
  }
  if (error instanceof ApiError) {
    const translations: Record<string, string> = {
      FleetDeleting: "该模型服务正在删除，暂不能添加资源。",
      FleetShuttingDown: "该模型服务正在关机，暂不能添加资源。",
      FleetStartupInProgress: "该模型服务正在开机，请等待开机完成后再添加资源。",
      FleetStopped: "该模型服务已关闭，请先开机恢复后再添加资源。",
      FleetMemberLimitReached: "该模型服务成员已达上限（32 个），无法继续添加。",
      MemberAlreadyExists: "成员已存在于该模型服务中，请刷新后重试。",
      FleetChanged: "模型服务在添加期间发生变化，请重试。",
      OperationConflict: "本次添加操作记录与现有记录不一致，请重新开始。",
      NamespaceTerminating: "同名命名空间正在删除，请稍后重试或更换名称。",
      NamespaceUnmanaged: "同名命名空间已存在，但不受模型服务插件管理（可能是之前删除后保留的），请更换名称或联系管理员清理。",
      NamespaceConflict: "该名称的命名空间已被其他创建操作占用，请更换名称。",
    };
    if (error.code && translations[error.code]) message = translations[error.code];
    if (error.status === 401) message = "Console 登录会话已过期。请重新登录后继续。";
    if (error.member && !message.includes(error.member)) message = `成员 ${error.member} · ${message}`;
  }
  return message;
}

interface SwissCluster {
  name: string;
  namespace?: string;
  allowDeploy: boolean;
  catalogs?: WizardSiteData["catalogs"];
  llmservice?: { served?: boolean; available?: boolean; newInstalls?: ApplyWith };
}

interface SwissProfile {
  profile?: {
    name?: string;
    namespace?: string;
    route?: { gateway?: string; nginxConfigMap?: string; nginxService?: string; monitorConfigMap?: string };
    nodes?: { gpus?: { vendor: string; resource: string; labelKey?: string; products?: { product: string; values?: string[] }[] }[] };
  };
  error?: string;
}

function fleetRouteOverrides(profile: NonNullable<SwissProfile["profile"]>): WizardData["routeOverrides"] {
  const qualify = (ref?: string) => ref && !ref.includes("/") ? `${profile.namespace || "default"}/${ref}` : undefined;
  const service = qualify(profile.route?.nginxService);
  const outputConfigMap = qualify(profile.route?.nginxConfigMap);
  const monitor = qualify(profile.route?.monitorConfigMap);
  return {
    ...(service || outputConfigMap ? { nginx: { ...(service && { service }), ...(outputConfigMap && { outputConfigMap }) } } : {}),
    ...(monitor && { monitor: { outputConfigMap: monitor } }),
  };
}

export interface SwissNodeGpuPod {
  namespace: string;
  name: string;
  gpus: number;
  node?: string;
}

export interface SwissNode {
  Name?: string;
  GPUProduct: string;
  GPUResource?: string;
  GPUs: number;
  Ready: boolean;
  Schedulable: boolean;
  InternalIP?: string;
  gpusUsed?: number;
  gpusFree?: number;
  gpuPods?: SwissNodeGpuPod[];
}

interface SwissRecipe {
  id: string;
  version?: string;
  engine?: string;
  servedName?: string;
  description?: string;
  default?: boolean;
  chart: { name: string; version: string };
  requires: { vendor?: string; gpuProduct?: string[]; gpus: number; nodes?: number; topology?: string };
  values?: Values;
}

interface SwissModel {
  name: string;
  displayName?: string;
  description?: string;
  tags?: string[];
  source?: { hf?: string };
  variants?: SwissRecipe[] | null;
  defaultVariant?: string;
  tuning?: WizardModel["tuning"];
}

interface SwissCatalog {
  name: string;
  models: SwissModel[];
}

interface SwissModelDetail {
  schema: CatalogSchema;
  model: SwissModel;
  variant: SwissRecipe & { inputs?: { key: string; title?: string; type?: string }[] };
  localPath?: string;
}

const fleetOAPIPrefix = "/oapis/inference-fleets.modelsphere.dev/v1alpha1";
const fleetCollection = `${fleetOAPIPrefix}/model-fleets`;
const fleetTargets = `${fleetOAPIPrefix}/fleet-targets`;
const legacyFleetPrefix = "/api/inference-fleets";
const legacySwissPrefix = "/api/deploy";
const consoleSwissPrefix = "/oapis/swiss.modelsphere.dev/v1alpha1";
const legacyTarget: FleetTarget = { id: "", label: "当前集群", swissPrefix: legacySwissPrefix, canDeploy: true, canShutdown: true };
const fleetPath = (ns: string, name: string) =>
  `${fleetOAPIPrefix}/namespaces/${encodeURIComponent(ns)}/model-fleets/${encodeURIComponent(name)}`;
const targetIdPattern = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const targetDeployPrefix = (id: string) => `${legacyFleetPrefix}/targets/${encodeURIComponent(id)}/deploy`;

function isSingleSwissPrefix(prefix: string) {
  if (prefix === consoleSwissPrefix) return true;
  return /^\/api(?:\/[A-Za-z0-9_.~-]+)+$/.test(prefix)
    && !prefix.split("/").some((segment) => segment === "." || segment === "..")
    && prefix !== legacyFleetPrefix && !prefix.startsWith(`${legacyFleetPrefix}/`);
}

function query(params: Record<string, string | undefined>) {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") search.set(name, value);
  }
  return search.size ? `?${search}` : "";
}

const isRecord = (value: unknown): value is Values => value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isText = (value: unknown): value is string => isString(value) && value.trim() !== "";
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isTimestamp = (value: unknown) => isString(value)
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  && Number.isFinite(Date.parse(value));

function optionalFields(value: Values, fields: string[], check: (field: unknown) => boolean) {
  return fields.every((field) => value[field] === undefined || check(value[field]));
}

function isFleetMemberInput(value: unknown) {
  return isRecord(value) && isText(value.name) && isText(value.namespace) && isText(value.release);
}

function isFleetMember(value: unknown) {
  return isRecord(value) && isText(value.name)
    && isRecord(value.hardware) && isText(value.hardware.vendor) && isText(value.hardware.model)
    && optionalFields(value.hardware, ["replicas"], isCount)
    && optionalFields(value, ["disabled"], isBoolean)
    && isRecord(value.backend) && isText(value.backend.modelRouteRef);
}

function isFleetCondition(value: unknown) {
  return isRecord(value) && isText(value.type)
    && (value.status === "True" || value.status === "False" || value.status === "Unknown")
    && optionalFields(value, ["observedGeneration"], isCount)
    && optionalFields(value, ["reason", "message"], isString)
    && optionalFields(value, ["lastTransitionTime"], isTimestamp);
}

function isMemberStatus(value: unknown) {
  return isRecord(value) && isText(value.name)
    && optionalFields(value, ["phase", "path"], isString)
    && optionalFields(value, ["readyReplicas", "effectiveWeight", "maxConcurrency", "tier"], isCount);
}

function isFleetStatus(value: unknown) {
  return isRecord(value)
    && optionalFields(value, ["endpoint"], isString)
    && optionalFields(value, ["observedGeneration"], isCount)
    && optionalFields(value, ["conditions"], (items) => Array.isArray(items) && items.every(isFleetCondition))
    && optionalFields(value, ["members"], (items) => Array.isArray(items) && items.every(isMemberStatus))
    && optionalFields(value, ["totalCapacity"], (capacity) => isRecord(capacity)
      && optionalFields(capacity, ["readyReplicas", "maxConcurrency"], isCount));
}

function isFleetCreation(value: unknown) {
  return isRecord(value) && optionalFields(value, ["operationId", "managedNamespaceUID"], isText)
    && isRecord(value.request) && isText(value.request.name) && isText(value.request.modelName)
    && Array.isArray(value.request.members) && value.request.members.every(isFleetMemberInput)
    && optionalFields(value, ["appends"], (appends) => Array.isArray(appends) && appends.every((append) =>
      isRecord(append) && isText(append.operationId) && Array.isArray(append.members) && append.members.every(isFleetMemberInput)));
}

function isShutdownWorkload(value: unknown) {
  return isRecord(value) && optionalFields(value, ["desired", "pods", "terminating"], isCount)
    && optionalFields(value, ["deployment", "message"], isString);
}

function isShutdownMember(value: unknown) {
  return isRecord(value) && isFleetMemberInput(value)
    && ["pending", "scaling", "verifying", "stopped", "blocked"].some((phase) => phase === value.phase)
    && optionalFields(value, ["error"], isString) && optionalFields(value, ["engine", "cart"], isShutdownWorkload);
}

function isShutdownOperation(value: unknown, fleetUID: string) {
  return isRecord(value) && isText(value.id) && value.fleetUID === fleetUID
    && ["pending", "withdrawing", "scaling", "verifying", "completed", "blocked"].some((phase) => phase === value.phase)
    && isTimestamp(value.updatedAt) && optionalFields(value, ["completedAt"], isTimestamp)
    && optionalFields(value, ["message"], isString)
    && isRecord(value.gateway) && (value.gateway.state === "pending" || value.gateway.state === "withdrawn" || value.gateway.state === "unknown")
    && optionalFields(value.gateway, ["message"], isString)
    && Array.isArray(value.members) && value.members.every(isShutdownMember);
}

function shutdownObject(value: unknown, fleetUID: string): FleetShutdownOperation {
  if (!isShutdownOperation(value, fleetUID)) throw new Error("Console 返回的关机进度与当前模型服务不匹配或格式无效。");
  return value as FleetShutdownOperation;
}

function deletionObject(value: unknown, uid: string): FleetDeletionOperation {
  if (!isRecord(value) || !isText(value.id) || value.fleetUID !== uid
    || !["pending", "cleaning-access", "withdrawing", "draining", "uninstalling", "deleting-fleet", "cleaning-namespace", "completed", "blocked"].includes(String(value.phase))
    || !isTimestamp(value.updatedAt) || !optionalFields(value, ["completedAt"], isTimestamp)
    || !optionalFields(value, ["message"], isString)
    || !isRecord(value.gateway) || !["pending", "withdrawn", "unknown"].includes(String(value.gateway.state))
    || !optionalFields(value.gateway, ["message"], isString)
    || !Array.isArray(value.members) || !value.members.every((member) => isRecord(member) && isFleetMemberInput(member)
      && ["pending", "uninstalling", "verifying", "stopped", "blocked"].includes(String(member.phase))
      && optionalFields(member, ["error"], isString))) {
    throw new Error("Console 返回的删除进度与当前服务不匹配或格式无效。");
  }
  return value as unknown as FleetDeletionOperation;
}

function isStartupMember(value: unknown) {
  return isRecord(value) && isFleetMemberInput(value)
    && ["pending", "restoring", "ready", "blocked"].some((phase) => phase === value.phase)
    && optionalFields(value, ["error"], isString);
}

function startupObject(value: unknown, fleetUID: string): FleetStartupOperation {
  if (!isRecord(value) || !isText(value.id) || value.fleetUID !== fleetUID
      || !["pending", "restoring", "publishing", "completed", "blocked"].some((phase) => phase === value.phase)
      || !isTimestamp(value.updatedAt) || !optionalFields(value, ["completedAt"], isTimestamp)
      || !optionalFields(value, ["message"], isString)
      || !optionalFields(value, ["gatewayPublished"], isBoolean)
      || !Array.isArray(value.members) || !value.members.every(isStartupMember)) {
    throw new Error("Console 返回的开机进度与当前模型服务不匹配或格式无效。");
  }
  return value as unknown as FleetStartupOperation;
}

function fleetObject(value: unknown, status: number): Fleet {
  if (!isRecord(value) || !isRecord(value.metadata) || !isRecord(value.spec)
      || !isText(value.metadata.name) || !isText(value.metadata.namespace) || !isText(value.metadata.uid)
      || !isCount(value.metadata.generation) || !isTimestamp(value.metadata.creationTimestamp)
      || !optionalFields(value.spec, ["modelName"], isString)
      || !Array.isArray(value.spec.members) || !value.spec.members.every(isFleetMember)
      || !optionalFields(value, ["status"], isFleetStatus) || !optionalFields(value, ["creation"], isFleetCreation)
      || !optionalFields(value, ["startupAvailable"], isBoolean)) {
    throw new ApiError("Console 返回的 Fleet 数据格式无效。", status);
  }
  const fleet = value as unknown as Fleet;
  if (fleet.deletion !== undefined) deletionObject(fleet.deletion, fleet.metadata.uid);
  if (fleet.shutdown !== undefined) shutdownObject(fleet.shutdown, fleet.metadata.uid);
  if (fleet.startup !== undefined) startupObject(fleet.startup, fleet.metadata.uid);
  return fleet;
}

function swissObject<T>(value: unknown, what: string, check: (data: Values) => boolean): T {
  if (!isRecord(value) || !check(value)) throw new Error(`Swiss 返回的${what}数据格式无效。`);
  return value as T;
}

function planObject(value: unknown): SwissPlan {
  return swissObject(value, "部署计划", (plan) =>
    isText(plan.apiVersion) && isText(plan.hash) && isString(plan.engine) && isString(plan.profile)
    && isRecord(plan.release) && isText(plan.release.name) && isText(plan.release.namespace)
    && isRecord(plan.source) && isText(plan.source.model) && isText(plan.source.variant)
    && optionalFields(plan.source, ["catalogName", "version"], isString)
    && isRecord(plan.chart) && isText(plan.chart.name) && isText(plan.chart.version)
    && optionalFields(plan.chart, ["repo", "path"], isString)
    && optionalFields(plan, ["layers"], (layers) => isRecord(layers) && Object.values(layers).every(isRecord))
    && optionalFields(plan, ["warnings"], (warnings) => Array.isArray(warnings) && warnings.every(isString)));
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function parsePdSpec(values?: Values): PdSpec | undefined {
  if (!isRecord(values) || !isRecord(values.pd) || values.pd.enabled !== true) return undefined;
  const pd = values.pd;
  const prefill = isRecord(pd.prefill) ? pd.prefill : undefined;
  const decode = isRecord(pd.decode) ? pd.decode : undefined;
  const prefillGpus = positiveInt(prefill?.gpus);
  const decodeGpus = positiveInt(decode?.gpus);
  if (!prefillGpus || !decodeGpus) return undefined;
  const prefillReplicas = positiveInt(prefill?.replicas) ?? 1;
  const decodeReplicas = positiveInt(decode?.replicas) ?? 1;
  const prefillSize = positiveInt(prefill?.size) ?? 1;
  const decodeSize = positiveInt(decode?.size) ?? 1;
  const colocate = pd.colocate === true;
  if (colocate) {
    const totalGpus = prefillGpus * prefillReplicas + decodeGpus * decodeReplicas;
    return { colocate: true, prefillGpus, prefillReplicas, prefillSize: 1, decodeGpus, decodeReplicas, decodeSize: 1, totalGpus, totalNodes: 1 };
  }
  const prefillNodes = prefillReplicas * prefillSize;
  const decodeNodes = decodeReplicas * decodeSize;
  return {
    colocate: false,
    prefillGpus,
    prefillReplicas,
    prefillSize,
    decodeGpus,
    decodeReplicas,
    decodeSize,
    totalGpus: prefillNodes * prefillGpus + decodeNodes * decodeGpus,
    totalNodes: prefillNodes + decodeNodes,
  };
}

function recipeRow(recipe: SwissRecipe): Recipe {
  const pd = parsePdSpec(recipe.values);
  return {
    id: recipe.id,
    version: recipe.version,
    chartVersion: recipe.chart.version,
    vendor: recipe.requires.vendor || "nvidia",
    gpuProducts: recipe.requires.gpuProduct ?? [],
    gpusPerNode: recipe.requires.gpus,
    nodes: recipe.requires.nodes || 1,
    topology: recipe.requires.topology,
    ...(pd && { pd }),
    engine: recipe.engine,
    servedName: recipe.servedName,
    description: recipe.description,
    default: recipe.default,
  };
}

function modelRow(model: SwissModel, catalog: string): WizardModel {
  return {
    id: `${catalog}/${model.name}`,
    catalog,
    name: model.name,
    label: model.displayName || model.name,
    description: model.description,
    tags: model.tags ?? [],
    source: model.source?.hf ? { hf: model.source.hf } : undefined,
    variants: (model.variants ?? []).map(recipeRow),
    defaultVariant: model.defaultVariant,
    tuning: model.tuning,
  };
}

function gpuGroups(nodes: SwissNode[], specs: NonNullable<SwissProfile["profile"]>["nodes"]): GpuGroup[] {
  const vendors = new Map((specs?.gpus ?? []).map(({ vendor, resource }) => [resource, vendor]));
  const groups = new Map<string, GpuGroup>();
  for (const node of nodes) {
    const resource = node.GPUResource ?? "";
    const vendor = vendors.get(resource);
    if (!vendor || !node.Ready || !node.Schedulable || !node.GPUProduct || node.GPUs < 1) continue;
    const id = `${vendor}:${resource}:${node.GPUProduct}`;
    let group = groups.get(id);
    if (!group) {
      const spec = specs?.gpus?.find((item) => item.resource === resource);
      const aliases = spec?.products?.find((item) => item.product === node.GPUProduct)?.values;
      group = { id, vendor, resource, product: node.GPUProduct, ...(spec?.labelKey && { labelKey: spec.labelKey }), ...(aliases?.length && { productValues: aliases }), totalCards: 0, freeCards: 0, cardsByNode: [], freeByNode: [] };
      groups.set(id, group);
    }
    group.totalCards += node.GPUs;
    group.cardsByNode.push(node.GPUs);
    if (group.freeCards === undefined || node.gpusFree === undefined) {
      group.freeCards = undefined;
      group.freeByNode = undefined;
    } else {
      group.freeCards += node.gpusFree;
      group.freeByNode?.push(node.gpusFree);
    }
  }
  return Array.from(groups.values()).sort((left, right) => left.product.localeCompare(right.product) || left.id.localeCompare(right.id));
}

function mergeValues(target: Values, source: Values): void {
  for (const [key, value] of Object.entries(source)) {
    if (isRecord(value)) {
      const existing = target[key];
      const nested = isRecord(existing) ? existing : Object.create(null) as Values;
      mergeValues(nested, value);
      target[key] = nested;
    } else {
      target[key] = value;
    }
  }
}

export function planValues(plan: SwissPlan): Values {
  const values = Object.create(null) as Values;
  // Swiss replaces scalars and lists and recursively merges maps in this order.
  for (const layer of ["defaults", "catalog", "site", "derived", "form", "edit", "autoscale", "canary-system"]) {
    const source = plan.layers?.[layer];
    if (source) mergeValues(values, source);
  }
  return values;
}

export function planWeightPath(plan: SwissPlan): string | undefined {
  const model = planValues(plan).model;
  return isRecord(model) && isString(model.localPath) ? model.localPath : undefined;
}

function inputsPresent(detail: SwissModelDetail, values: Values) {
  return (detail.variant.inputs ?? []).filter(({ key, type }) => {
    const actual = key.split(".").reduce<unknown>((map, segment) => isRecord(map) ? map[segment] : undefined, values);
    switch (type) {
      case "integer": return !Number.isInteger(actual);
      case "boolean": return typeof actual !== "boolean";
      default: return !isText(actual);
    }
  });
}

export function validateMemberPlan(
  plan: SwissPlan,
  member: Pick<MemberPreview, "planRequest" | "minReplicas" | "maxReplicas">,
  modelName: string,
): void {
  const request = member.planRequest;
  if (plan.release.name !== request.release || plan.release.namespace !== request.namespace
      || plan.source.model !== request.model || plan.source.variant !== request.variant
      || (request.catalog && plan.source.catalogName !== request.catalog)
      || (request.version && plan.source.version !== request.version)
      || (request.chartVersion && plan.chart.version !== request.chartVersion)) {
    throw new Error(`Swiss 返回的部署计划与所选 release 或配方不一致（${request.namespace}/${request.release}）。`);
  }
  const values = planValues(plan);
  const model = isRecord(values.model) ? values.model.name : undefined;
  // Swiss status.model uses the catalog identity for missing, empty or non-string model.name.
  const servedName = isString(model) && model !== "" ? model : plan.source.model;
  if (servedName !== modelName) {
    throw new Error(`成员 ${request.release} 的部署计划使用了模型名 ${JSON.stringify(servedName)}，预期为 ${JSON.stringify(modelName)}。`);
  }
  if (request.localPath && (!isRecord(values.model) || values.model.localPath !== request.localPath)) {
    throw new Error(`成员 ${request.release} 的部署计划未采用填写的模型权重目录。`);
  }
  if (!isRecord(values.modelRoute) || values.modelRoute.enabled !== true) {
    throw new Error(`${request.release} 的部署计划未启用 ModelRoute。`);
  }
  const scaler = isRecord(values.scaler) ? values.scaler : undefined;
  const isPdPlan = isRecord(values.pd) && values.pd.enabled === true;
  const fixed = member.minReplicas === member.maxReplicas;
  const matches = isPdPlan
    ? fixed && scaler?.enabled === false
    : fixed
      ? scaler?.enabled === false && (isRecord(values.lws) && values.lws.enabled === true ? values.lws.replicas : values.replicaCount) === member.minReplicas
      : scaler?.enabled === true && scaler.minReplicas === member.minReplicas && scaler.maxReplicas === member.maxReplicas;
  if (!matches) throw new Error(`${request.release} 的部署计划与所选推理实例数范围不一致。`);
}

export function normalizedRoute(route: string) {
  return route.replace(/^\/+|\/+$/g, "");
}

function isReleaseObject(item: unknown) {
  if (!isRecord(item) || !isRecord(item.ref)) return false;
  const { apiVersion, kind, namespace, name } = item.ref;
  return [apiVersion, kind, namespace, name].every(isText)
    && optionalFields(item, ["live"], (live) => isRecord(live) && optionalFields(live, ["spec"], (spec) =>
      isRecord(spec) && optionalFields(spec, ["nginx"], (nginx) => isRecord(nginx) && optionalFields(nginx, ["route"], isString))))
    && optionalFields(item, ["missing"], isBoolean) && optionalFields(item, ["error"], isText);
}

export function selectModelRoute(objects: SwissObject[], route?: string): SwissObject | undefined {
  const candidates = objects.filter(({ ref }) => ref.kind === "ModelRoute" && ref.apiVersion === "routing.modelsphere.dev/v1alpha1");
  const error = candidates.find((candidate) => candidate.error)?.error;
  if (error) throw new ApiError(error, 502, "UpstreamError");
  let visible = candidates.filter(({ live }) => live !== undefined);
  if (visible.length > 1 && route) {
    const expected = normalizedRoute(route);
    const matching = visible.filter(({ live, ref }) => normalizedRoute(live?.spec?.nginx?.route || ref.name) === expected);
    if (matching.length === 1) visible = matching;
  }
  if (visible.length > 1) throw new ApiError("此 release 生成了多条 ModelRoute，无法确定成员路由。", 422, "AmbiguousModelRoute");
  return visible[0];
}

async function consoleRouteMissing(response: Response) {
  if (response.status !== 404) return false;
  const body = (await response.clone().text()).trim();
  if (body === "404 page not found") return true;
  try {
    const data: unknown = JSON.parse(body);
    return isRecord(data) && data.error === "not found" && data.code === undefined;
  } catch {
    return false;
  }
}

export function createConsoleApi(transport: Transport): FleetApi {
  let useLegacySwiss = false;
  return createApi(async (path, init) => {
    const fromLegacy = path.startsWith(`${legacySwissPrefix}/`);
    const fromConsole = path.startsWith(`${consoleSwissPrefix}/`);
    if (!fromLegacy && !fromConsole) return transport(path, init);
    const suffix = fromLegacy ? path.slice(legacySwissPrefix.length) : path.slice(consoleSwissPrefix.length);
    const consolePath = `${consoleSwissPrefix}${suffix}`;
    const legacyPath = `${legacySwissPrefix}${suffix}`;
    if (useLegacySwiss) return transport(legacyPath, init);
    const response = await transport(consolePath, init);
    if (init?.method !== "GET" || !await consoleRouteMissing(response)) return response;
    init.signal?.throwIfAborted();
    const fallback = await transport(legacyPath, init);
    if (fallback.ok) useLegacySwiss = true;
    return fallback;
  });
}

export function createApi(transport: Transport, target: FleetTarget = legacyTarget): FleetApi {
  const { id, swissPrefix: deployPrefix, canDeploy } = target;
  const targetId = id || undefined;
  const scopedFleetPath = (path: string) => `${path}${query({ target: targetId })}`;
  const releasePath = ({ namespace, release }: ReleaseReference) => `${deployPrefix}/releases/${encodeURIComponent(namespace)}/${encodeURIComponent(release)}`;
  const modelPath = (model: string) => `${deployPrefix}/catalog/${encodeURIComponent(model)}`;

  async function request<T = unknown>(path: string, options: { method?: "PATCH" | "DELETE"; body?: object; signal?: AbortSignal; expected?: number | readonly number[] } = {}): Promise<T> {
    if (!deployPrefix && !path.startsWith(`${fleetOAPIPrefix}/`)) {
      throw new ApiError("当前集群没有配置 Swiss 部署服务。", 403, "DeploymentDisabled");
    }
    const { body, signal, expected, method } = options;
    const response = await transport(path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { Accept: "application/json", ...(body !== undefined && { "Content-Type": "application/json" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      ...(signal && { signal }),
    });
    const payload: unknown = await response.json().catch((error: unknown) => {
      signal?.throwIfAborted();
      if (!(error instanceof SyntaxError)) throw error;
      return undefined;
    });
    if (!response.ok) {
      const error = isRecord(payload) ? payload : {};
      throw new ApiError(
        isText(error.error) ? error.error : `请求失败（HTTP ${response.status}）。`,
        response.status,
        isText(error.error) && isText(error.code) ? error.code : undefined,
        isText(error.error) && isText(error.member) ? error.member : undefined,
        isText(error.error),
      );
    }
    if (expected !== undefined && !(typeof expected === "number" ? [expected] : expected).includes(response.status)) {
      throw new ApiError(`服务器返回了非预期的 HTTP 状态 ${response.status}。`, response.status);
    }
    if (payload === undefined) throw new ApiError("服务器返回了无法识别的数据。", response.status);
    return payload as T;
  }

  async function listFleets(signal?: AbortSignal) {
    const data = await request(scopedFleetPath(fleetCollection), { signal, expected: 200 });
    if (!isRecord(data) || !isText(data.namespace) || !Array.isArray(data.items)) {
      throw new ApiError("Console 返回的 Fleet 列表格式无效。", 200);
    }
    const namespace = data.namespace;
    const items = data.items.map((item) => fleetObject(item, 200));
    if (items.some((item) => item.metadata.namespace !== namespace)) {
      throw new ApiError("Console 返回了站点命名空间之外的 Fleet。", 200);
    }
    return { namespace, items };
  }

  async function cluster(signal?: AbortSignal) {
    return swissObject<SwissCluster>(await request(`${deployPrefix}/cluster?catalogRefs=false`, { signal }), "站点", (data) =>
      isString(data.name) && isBoolean(data.allowDeploy) && optionalFields(data, ["namespace"], isString)
      && optionalFields(data, ["catalogs"], (items) => Array.isArray(items) && items.every((item: unknown) =>
        isRecord(item) && isText(item.name) && optionalFields(item, ["default"], isBoolean)))
      && optionalFields(data, ["llmservice"], isRecord));
  }

  async function siteProfile(signal?: AbortSignal) {
    const result = await request<SwissProfile>(`${deployPrefix}/profile`, { signal });
    if (!result.profile) throw new Error(result.error || "当前站点还没有可用的 Swiss 站点配置。");
    return result.profile;
  }

  async function recipeDetail(catalog: string, model: string, variant: string, version?: string, signal?: AbortSignal) {
    const detail = await request<SwissModelDetail>(`${modelPath(model)}${query({ catalog, variant, version })}`, { signal });
    if (detail?.model?.name !== model || detail?.variant?.id !== variant || (version && detail.variant.version !== version)) {
      throw new Error("Swiss 返回的模型或配方版本与选择不一致。");
    }
    return detail;
  }

  async function compose(planRequest: SwissPlanRequest | SwissUpgradeRequest, signal?: AbortSignal) {
    return planObject(await request(`${deployPrefix}/plans`, { body: planRequest, signal }));
  }

  async function diff(planHash: string, signal?: AbortSignal) {
    const result = await request(`${deployPrefix}/diff`, { body: { planHash }, signal });
    return swissObject<SwissDiff>(result, "Diff", (data) => data.planHash === planHash
      && isBoolean(data.changed) && isString(data.output) && isCount(data.revision) && isBoolean(data.exists));
  }

  async function writeMember(
    action: "install" | "apply", member: MemberWrite,
    body: { note: string; applyWith: ApplyWith; expectRevision?: number },
  ) {
    const requireFreeGPUProduct = member.planRequest.gpuProducts?.[0];
    if (!requireFreeGPUProduct) throw new Error("部署计划缺少 GPU 型号，无法校验空闲卡数。");
    const result = await request(`${deployPrefix}/${action}`, {
      body: { planHash: member.planHash, ...body, applyFlags: { requireFreeGPUProduct } },
    });
    return swissObject<SwissApplyResult>(result, "部署操作结果", (data) => data.planHash === member.planHash
      && data.release === member.release && isCount(data.revision) && isString(data.output) && isString(data.status));
  }

  async function getPlan(member: ReleaseReference, path: string, signal?: AbortSignal) {
    try {
      const plan = planObject(await request(path, { signal }));
      if (plan.release.name !== member.release || plan.release.namespace !== member.namespace) {
        throw new Error("Swiss 返回了其他 release 的部署计划。");
      }
      return plan;
    } catch (error) {
      // The Swiss Plan handlers return JSON 404 when no plan can be read.
      // This provides no evidence that the release itself is absent.
      if (error instanceof ApiError && error.status === 404 && error.structured) return null;
      throw error;
    }
  }

  return {
    targetId,
    async loadTargets(signal) {
      let data: unknown;
      try {
        data = await request(fleetTargets, { signal, expected: 200 });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404 && !error.structured) {
          return { defaultTarget: legacyTarget.id, items: [legacyTarget] };
        }
        throw error;
      }
      if (!isRecord(data) || !isString(data.defaultTarget) || !Array.isArray(data.items)
        || (data.items.length > 0 && !targetIdPattern.test(data.defaultTarget))) {
        throw new Error("Console 返回的目标集群清单格式无效。");
      }
      const { defaultTarget, items: rawItems } = data;
      const items = rawItems.map((item: unknown): FleetTarget => {
        if (!isRecord(item) || !isString(item.id) || !targetIdPattern.test(item.id) || !isText(item.label) ||
            !isString(item.swissPrefix) || !isBoolean(item.canDeploy) || !isBoolean(item.canShutdown) ||
            (item.shutdownAvailable !== undefined && !isBoolean(item.shutdownAvailable)) || (item.canDelete !== undefined && !isBoolean(item.canDelete)) ||
            (item.consoleAccessSite !== undefined && (!isString(item.consoleAccessSite) || !targetIdPattern.test(item.consoleAccessSite)))) {
          throw new Error("Console 返回的目标集群信息无效。");
        }
        const singleDefault = rawItems.length === 1 && item.id === defaultTarget;
        if (item.swissPrefix !== targetDeployPrefix(item.id) && (!singleDefault
          || !(isSingleSwissPrefix(item.swissPrefix) || (item.swissPrefix === "" && !item.canDeploy && !item.canShutdown)))) {
          throw new Error("Console 返回的目标集群部署地址无效。");
        }
        return {
          id: item.id, label: item.label, swissPrefix: item.swissPrefix,
          canDelete: item.canDelete === true, canDeploy: item.canDeploy, canShutdown: item.canShutdown && item.shutdownAvailable !== false,
          ...(item.shutdownAvailable === undefined ? {} : { shutdownAvailable: item.shutdownAvailable }),
          ...(item.consoleAccessSite === undefined ? {} : { consoleAccessSite: item.consoleAccessSite as string }),
        };
      });
      if (new Set(items.map(({ id }) => id)).size !== items.length) throw new Error("Console 返回了重复的目标集群标识。");
      return { defaultTarget, items };
    },
    forTarget(target) {
      return createApi(transport, target);
    },
    listFleets,
    async getFleet(namespace, name) {
      try {
        const fleet = fleetObject(await request(scopedFleetPath(fleetPath(namespace, name)), { expected: 200 }), 200);
        if (fleet.metadata.namespace !== namespace || fleet.metadata.name !== name) {
          throw new ApiError("Console 返回的 Fleet 与查询对象不一致。", 200);
        }
        return fleet;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404 && error.code === "FleetNotFound") return null;
        throw error;
      }
    },
    async loadRecoveryContext(signal) {
      const { namespace: fleetNamespace } = await listFleets(signal);
      const site = await cluster(signal);
      if (!isText(site.name)) throw new Error("当前 Swiss 站点尚未配置名称，无法验证创建记录归属。");
      return { targetId, clusterName: site.name, fleetNamespace, allowDeploy: canDeploy && site.allowDeploy };
    },
    async loadWizard(signal) {
      const fleets = await listFleets(signal);
      const [site, profile] = await Promise.all([
        cluster(signal),
        siteProfile(signal),
      ]);
      if (!isText(site.name)) throw new Error("当前 Swiss 站点尚未配置名称。");
      if (profile.name !== undefined && profile.name !== site.name) throw new Error("Swiss 站点配置与当前目标集群不一致，请重新加载。");
      return {
        targetId,
        clusterName: site.name,
        namespace: profile.namespace || site.namespace || "default",
        gateway: profile.route?.gateway,
        fleetNamespace: fleets.namespace,
        routeOverrides: fleetRouteOverrides(profile),
        allowDeploy: canDeploy && site.allowDeploy,
        catalogs: site.catalogs?.length ? site.catalogs : [{ name: "" }],
      };
    },
    async loadCatalog(catalog, signal) {
      const index = swissObject<SwissCatalog>(await request(`${deployPrefix}/catalog${query({ catalog })}`, { signal }), "模型目录", (data) =>
        isString(data.name) && (!catalog || data.name === catalog) && Array.isArray(data.models));
      return index.models.map((model) => modelRow(model, index.name));
    },
    async loadGpuGroups(clusterName, signal) {
      const site = await cluster(signal);
      if (!isText(clusterName) || site.name !== clusterName) {
        throw new Error("当前 Swiss 站点与所选目标集群不一致，请重新加载创建页面。");
      }
      if (!canDeploy || !site.allowDeploy) throw new ApiError("当前站点未开放推理部署。", 403, "DeploymentDisabled");
      const [profile, inventory] = await Promise.all([
        siteProfile(signal),
        request<{ cluster?: string; nodes: SwissNode[] }>(`${deployPrefix}/nodes`, { signal }),
      ]);
      signal?.throwIfAborted();
      if ((profile.name !== undefined && profile.name !== clusterName) ||
          (inventory.cluster !== undefined && inventory.cluster !== clusterName)) {
        throw new Error("Swiss 返回的 GPU 库存或站点配置与所选目标集群不一致，请重新加载创建页面。");
      }
      return gpuGroups(inventory.nodes, profile.nodes);
    },
    async defaultWeightPath(catalog, model, variant, version, signal) {
      const path = (await recipeDetail(catalog, model, variant, version, signal)).localPath;
      if (path !== undefined && !isString(path)) throw new Error("Swiss 返回的模型权重目录格式无效。");
      return path;
    },
    async recipeHistory(catalog, model, variant, signal) {
      const result = await request(`${modelPath(model)}/history${query({ catalog, variant })}`, { signal });
      return swissObject<SwissRecipeHistory>(result, "配方版本", (data) => data.model === model && data.variant === variant
        && Array.isArray(data.revisions) && data.revisions.every((item: unknown) => isRecord(item) && isText(item.version)));
    },
    async recipeVersion(catalog, model, variant, version, signal) {
      return recipeRow((await recipeDetail(catalog, model, variant, version, signal)).variant);
    },
    async loadDraftConfigContext(catalog, modelName, recipeId, version, signal) {
      const [site, profile, inventory, model, routeOptions] = await Promise.all([
        cluster(signal), siteProfile(signal),
        request<{ nodes: InferenceMemberConfigContext["nodes"] }>(`${deployPrefix}/nodes`, { signal }),
        recipeDetail(catalog, modelName, recipeId, version, signal),
        request<InferenceMemberConfigContext["routeOptions"]>(`${deployPrefix}/route-options`, { signal }).catch((error: unknown) => { signal?.throwIfAborted(); return null; }),
      ]);
      return {
        cluster: site as InferenceMemberConfigContext["cluster"],
        profile: profile as InferenceMemberConfigContext["profile"], nodes: inventory.nodes,
        model: model as InferenceModelResponse, routeOptions,
        defaultLocalPath: model.localPath,
        siteInputs: (profile as InferenceMemberConfigContext["profile"])?.inputs,
      };
    },
    async memberConfigContext(member, signal) {
      return this.loadDraftConfigContext!(member.planRequest.catalog || "", member.planRequest.model, member.variant, member.version, signal);
    },
    async rawRecipeVersion(catalog, model, variant, version, signal) {
      return await recipeDetail(catalog, model, variant, version, signal) as InferenceModelResponse;
    },
    async memberRecipe(source, signal) {
      const catalog = source.catalogName || source.catalog || "";
      const detail = await recipeDetail(catalog, source.model, source.variant, source.version, signal);
      const recipe = recipeRow(detail.variant);
      if (!Number.isInteger(recipe.gpusPerNode) || recipe.gpusPerNode <= 0 || !Number.isInteger(recipe.nodes) || recipe.nodes <= 0) {
        throw new Error("配方硬件数量无效。");
      }
      const { optimized, uplift } = recipeInfo(modelRow(detail.model, catalog), recipe);
      return {
        ...source,
        modelLabel: detail.model.displayName || source.model,
        gpusPerNode: recipe.gpusPerNode,
        nodes: recipe.nodes,
        totalGpus: recipeUnitCards(recipe),
        totalNodes: recipeUnitNodes(recipe),
        topology: recipe.topology,
        pd: recipe.pd,
        optimized,
        uplift: source.version ? uplift : undefined,
      };
    },
    async previewMember(input, selection, group, recipe, memberId, release, routeOverrides) {
      const version = selection.recipeVersion || recipe.version;
      const [detail, site] = await Promise.all([
        recipeDetail(input.catalog, input.model, recipe.id, version),
        cluster(),
      ]);
      if (!canDeploy || !site.allowDeploy) throw new ApiError("当前站点未开放推理部署。", 403, "DeploymentDisabled");
      const resolved = recipeRow(detail.variant);
      if (resolved.vendor !== group.vendor || (resolved.gpuProducts.length > 0 && !resolved.gpuProducts.includes(group.product))) {
        throw new Error(`${group.product} 的所选配方版本与当前库存不匹配。`);
      }
      const range = resourceRange(selection, resolved, group);
      if (range.error) throw new Error(`${group.product}：${range.error}`);

      const pdRecipe = isPdRecipe(resolved);
      const fixed = pdRecipe || range.minReplicas === range.maxReplicas;
      let overrides: Record<string, unknown> = {
        model: { name: input.modelName },
        modelRoute: { enabled: true, ...routeOverrides },
        scaler: fixed ? { enabled: false } : { enabled: true, minReplicas: range.minReplicas, maxReplicas: range.maxReplicas },
        ...(fixed && !pdRecipe && { replicaCount: range.minReplicas }),
        ...(input.nodeSelector && Object.keys(input.nodeSelector).length > 0 && { nodeSelector: input.nodeSelector }),
      };
      if (input.modelLabelKey) {
        overrides = withModelLabelNodeAffinity(overrides, input.modelLabelKey, "ready", {
          baseValues: detail.variant.values as Record<string, unknown> | undefined,
        });
      }
      const planRequest: SwissPlanRequest = {
        catalog: input.catalog || undefined,
        model: input.model,
        variant: resolved.id,
        version: resolved.version,
        release,
        namespace: input.namespace,
        serviceId: release,
        ...(input.localPath && { localPath: input.localPath }),
        gpuProducts: [group.product],
        gpuResource: group.resource || undefined,
        overrides,
      };
      const plan = await compose(planRequest);
      validateMemberPlan(plan, { planRequest, ...range }, input.modelName);
      const missing = inputsPresent(detail, planValues(plan));
      if (missing.length) {
        throw new Error(`${group.product} 的配方还需提供 ${missing.map((field) => field.title || field.key).join("、")}，请切换配方或使用原推理实例的部署表单。`);
      }
      const dryRun = await diff(plan.hash);
      if (dryRun.exists) throw new Error(`部署 ${input.namespace}/${release} 已存在。`);
      if (!dryRun.changed) throw new Error(`部署计划 ${input.namespace}/${release} 未生成可安装的资源。`);
      const { llmservice } = site;
      const applyWith = plan.source.schema === "v2" && !plan.chart.path && !!plan.chart.repo
        && llmservice?.served && llmservice.available && llmservice.newInstalls === "llmsvc" ? "llmsvc" : "helm";
      return {
        id: memberId,
        groupId: group.id,
        selection: { ...selection },
        release: plan.release.name,
        namespace: plan.release.namespace,
        planRequest,
        plan,
        planHash: plan.hash,
        chart: `${plan.chart.name} ${plan.chart.version}`,
        variant: plan.source.variant,
        version: plan.source.version,
        device: group.product,
        minReplicas: range.minReplicas,
        maxReplicas: range.maxReplicas,
        warnings: plan.warnings ?? [],
        diff: dryRun,
        applyWith,
      };
    },
    compose,
    diff,
    install(member, note) {
      return writeMember("install", member, { note, applyWith: member.applyWith });
    },
    apply(member, note, expectRevision, applyWith) {
      if (!isCount(expectRevision)) throw new Error("缺少有效的 Swiss Diff revision，无法恢复部署。");
      return writeMember("apply", member, { note, expectRevision, applyWith });
    },
    async listDeployments(page, signal) {
      const payload = await request(`${deployPrefix}/deployments?page=${page}&perPage=25&catalogRefs=false`, { signal });
      return swissObject<SwissDeployments>(payload, "推理实例列表", (data) => data.page === page
        && isCount(data.perPage) && data.perPage > 0 && isRecord(data.summary) && isCount(data.summary.total)
        && Array.isArray(data.deployments) && data.deployments.every((deployment: unknown) => isRecord(deployment)
          && isText(deployment.namespace) && isText(deployment.release)
          && optionalFields(deployment, ["model", "route", "chart", "variant", "version", "status", "phase"], isString)
          && optionalFields(deployment, ["revision"], isCount)
          && optionalFields(deployment, ["backend"], (backend) => backend === "helm" || backend === "llmsvc")));
    },
    async releaseStatus(member, options) {
      const search = query({ includeCart: options?.includeCart ? "true" : undefined });
      const payload = await request(`${releasePath(member)}/status${search}`, { signal: options?.signal });
      return swissObject<SwissReleaseStatus>(payload, "release 状态", (data) => data.namespace === member.namespace && data.release === member.release
        && isBoolean(data.exists) && isCount(data.revision)
        && optionalFields(data, ["uid", "helmStatus", "model", "route", "url", "warning"], isString)
        && optionalFields(data, ["ready", "total", "cartPods"], isCount)
        && optionalFields(data, ["pods"], (pods) => Array.isArray(pods) && pods.every((pod) => isRecord(pod) && isText(pod.name)))
        && optionalFields(data, ["external", "editedInPlace"], isBoolean)
        && optionalFields(data, ["backend"], (backend) => backend === "helm" || backend === "llmsvc")
        && optionalFields(data, ["planStatus"], (status) => isRecord(status) && isText(status.phase)
          && optionalFields(status, ["action", "note", "error"], isString) && optionalFields(status, ["revision"], isCount))
        && optionalFields(data, ["llmservice"], (service) => isRecord(service)
          && optionalFields(service, ["phase", "operatorPhase", "message"], isString)
          && optionalFields(service, ["revision"], isCount)));
    },
    releasePlan(member, signal) {
      return getPlan(member, `${releasePath(member)}/plan`, signal);
    },
    async releaseObjects(member, signal) {
      const payload = await request(`${releasePath(member)}/objects`, { signal });
      const data = swissObject<{ objects: SwissObject[] }>(payload, "release 对象", (result) => Array.isArray(result.objects)
        && result.objects.every(isReleaseObject));
      return data.objects;
    },
    async listNodes(signal) {
      const payload = await request<{ nodes?: SwissNode[] }>(`${deployPrefix}/nodes`, { signal });
      return Array.isArray(payload?.nodes) ? payload.nodes : [];
    },
    async releaseRuns(member) {
      const payload = await request(`${deployPrefix}/runs${query({ namespace: member.namespace, release: member.release })}`);
      return swissObject<SwissRuns>(payload, "操作记录", (data) => isBoolean(data.hasStore) && Array.isArray(data.runs)
        && data.runs.every((run: unknown) => isRecord(run) && run.namespace === member.namespace && run.release === member.release
          && isCount(run.id) && isText(run.action) && isString(run.planHash) && isBoolean(run.changed)
          && isText(run.startedAt) && isText(run.endedAt) && optionalFields(run, ["revision"], isCount)
          && optionalFields(run, ["error", "note"], isString)));
    },
    async releaseRevisions(member) {
      const payload = await request(`${releasePath(member)}/revisions`);
      // Swiss serializes the nil revision slice as JSON null for an empty history.
      const data = swissObject<Omit<SwissRevisions, "revisions"> & { revisions: SwissRevision[] | null }>(
        payload, "release 版本", (result) => result.release === member.release && result.namespace === member.namespace
          && (result.revisions === null || (Array.isArray(result.revisions)
            && result.revisions.every((item: unknown) => isRecord(item) && isCount(item.revision)))),
      );
      return { ...data, revisions: data.revisions ?? [] };
    },
    revisionPlan(member, revision) {
      return getPlan(member, `${releasePath(member)}/revisions/${encodeURIComponent(revision)}/plan`);
    },
    async validateName(name, signal) {
      const result = await request(scopedFleetPath(`${fleetOAPIPrefix}/model-fleet-name-checks`), { body: { name }, signal, expected: 200 });
      if (!isRecord(result) || result.name !== name) throw new ApiError("Console 返回的服务名称与校验请求不一致。", 200);
      const { mode = "create", namespaceExists = false, nextMemberIndex = 1, existingFleet } = result;
      if ((mode !== "create" && mode !== "append") || !isBoolean(namespaceExists) || !isCount(nextMemberIndex) || nextMemberIndex < 1
          || (existingFleet !== undefined && (!isRecord(existingFleet)
            || !["name", "namespace", "uid", "modelName"].every((field) => isText(existingFleet[field]))
            || !isCount(existingFleet.memberCount)
            || !Array.isArray(existingFleet.memberNames) || !existingFleet.memberNames.every(isText)
            || !Array.isArray(existingFleet.releaseNames) || !existingFleet.releaseNames.every(isText)))
          || (mode === "append" && existingFleet === undefined)) {
        throw new ApiError("Console 返回的服务名称校验结果格式无效。", 200);
      }
      return { name, mode, namespaceExists, nextMemberIndex, ...(existingFleet !== undefined && { existingFleet }) } as NameCheckResult;
    },
    async prepareNamespace(name, operationId, signal, options) {
      const result = await request(scopedFleetPath(`${fleetOAPIPrefix}/model-fleet-namespace-preparations`), { body: { name, operationId, ...(options?.appendToFleet === true && { appendToFleet: true }) }, signal, expected: 200 });
      if (!isRecord(result) || result.namespace !== name || !optionalFields(result, ["managedNamespaceUID"], isText) || !optionalFields(result, ["reused"], isBoolean)) {
        throw new ApiError("Console 返回的成员命名空间与创建请求不一致。", 200);
      }
      return result.managedNamespaceUID as string | undefined;
    },
    async cleanupFailedCreation(name, operationId, members, signal) {
      const result = await request(scopedFleetPath(`${fleetOAPIPrefix}/model-fleet-namespace-cleanups`), {
        body: {
          name,
          operationId,
          members: members.map(({ name: memberName, namespace, release }) => ({ name: memberName, namespace, release })),
        },
        signal,
        expected: 200,
      });
      if (!isRecord(result) || result.namespace !== name || !isText(result.namespaceStatus) || !isString(result.message)) {
        throw new ApiError("Console 返回的清理结果格式无效。", 200);
      }
      return result as unknown as FailedCreationCleanupResult;
    },
    async createFleet({ name, modelName, operationId, managedNamespaceUID, members }) {
      const body: FleetCreateRequest = {
        name,
        modelName,
        operationId,
        managedNamespaceUID,
        members: members.map(({ name, namespace, release }) => ({ name, namespace, release })),
      };
      const result = fleetObject(await request(scopedFleetPath(fleetCollection), { body, expected: 201 }), 201);
      if (result.metadata.name !== body.name) throw new ApiError("Console 返回的 Fleet 与创建请求不一致。", 201);
      return result;
    },
    async appendFleetMembers(namespace, name, { modelName, operationId, expectedUid, members }) {
      const result = fleetObject(await request(scopedFleetPath(`${fleetPath(namespace, name)}/members`), {
        body: {
          modelName,
          operationId,
          ...(expectedUid ? { expectedUid } : {}),
          members: members.map(({ name, namespace, release }) => ({ name, namespace, release })),
        },
        expected: 200,
      }), 200);
      if (result.metadata.name !== name || result.metadata.namespace !== namespace) throw new ApiError("Console 返回的 Fleet 与添加请求不一致。", 200);
      return result;
    },
    async listDownloadedModels(signal) {
      try {
        const [filesResponse, configResponse] = await Promise.all([
          transport("/oapis/model-store.modelsphere.dev/v1alpha1/api/v1/model-files?state=ready", { signal }),
          transport("/oapis/model-store.modelsphere.dev/v1alpha1/api/v1/config", { signal }).catch(() => null),
        ]);
        if (!filesResponse.ok) return [];
        let labelPrefix = "model.modelsphere.dev";
        if (configResponse?.ok) {
          try {
            const cfg = await configResponse.json() as { labelPrefix?: unknown };
            if (typeof cfg?.labelPrefix === "string" && cfg.labelPrefix.trim()) {
              labelPrefix = cfg.labelPrefix.trim().replace(/\/+$/, "");
            }
          } catch {
            // keep default labelPrefix
          }
        }
        const payload = await filesResponse.json() as { items?: unknown[] };
        if (!Array.isArray(payload?.items)) return [];
        return payload.items.flatMap((entry): DownloadedModelFile[] => {
          if (!entry || typeof entry !== "object") return [];
          const item = entry as Record<string, unknown>;
          const fullPath = typeof item.fullPath === "string" ? item.fullPath.trim() : "";
          const state = typeof item.state === "string" ? item.state : "";
          if (!fullPath || (state && state !== "ready")) return [];
          const matched = item.matchedRecipe && typeof item.matchedRecipe === "object"
            ? item.matchedRecipe as { catalog?: string; model?: string }
            : undefined;
          const key = typeof item.key === "string" ? item.key.trim() : "";
          return [{
            key: key || fullPath,
            name: typeof item.name === "string" ? item.name : "",
            source: typeof item.source === "string" ? item.source : "",
            node: typeof item.node === "string" ? item.node : "",
            state: state || "ready",
            fullPath,
            sizeBytes: typeof item.sizeBytes === "number" ? item.sizeBytes : undefined,
            eligible: typeof item.eligible === "boolean" ? item.eligible : true,
            labelPrefix,
            matchedRecipe: matched,
          }];
        });
      } catch {
        return [];
      }
    },
    async getFleetDeletion({ name, namespace, uid }, signal) {
      try {
        return deletionObject(await request(`${scopedFleetPath(`${fleetPath(namespace, name)}/deletion`)}${targetId ? "&" : "?"}uid=${encodeURIComponent(uid)}`, { signal, expected: 200 }), uid);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404 && error.code === "FleetDeletionNotFound") return null;
        throw error;
      }
    },
    async startFleetDeletion({ name, namespace, uid, generation }, confirmName) {
      return deletionObject(await request(scopedFleetPath(`${fleetPath(namespace, name)}/deletion`), {
        method: "DELETE", body: { uid, generation, confirmName }, expected: [200, 202],
      }), uid);
    },
    async getFleetShutdown({ name, namespace, uid }, signal) {
      const path = scopedFleetPath(`${fleetPath(namespace, name)}/shutdown`);
      try {
        return shutdownObject(await request(path, { signal, expected: 200 }), uid);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    async startFleetShutdown({ name, namespace, uid, generation }) {
      const path = scopedFleetPath(`${fleetPath(namespace, name)}/shutdown`);
      try {
        return shutdownObject(await request(path, { method: "PATCH", body: { uid, generation }, expected: [200, 202] }), uid);
      } catch (error) {
        if (error instanceof ApiError && [404, 405].includes(error.status) && !error.structured) {
          throw new Error("当前 Console 版本未提供服务端关机接口。");
        }
        throw error;
      }
    },
    async getFleetStartup({ name, namespace, uid }, signal) {
      const path = scopedFleetPath(`${fleetPath(namespace, name)}/startup`);
      try {
        return startupObject(await request(path, { signal, expected: 200 }), uid);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404 && error.code === "FleetStartupNotFound") return null;
        throw error;
      }
    },
    async startFleetStartup({ name, namespace, uid, generation }) {
      const path = scopedFleetPath(`${fleetPath(namespace, name)}/startup`);
      try {
        return startupObject(await request(path, { method: "PATCH", body: { uid, generation }, expected: [200, 202] }), uid);
      } catch (error) {
        if (error instanceof ApiError && [404, 405].includes(error.status) && !error.structured) {
          throw new Error("当前 Console 版本未提供服务端开机接口。");
        }
        throw error;
      }
    },
  };
}
