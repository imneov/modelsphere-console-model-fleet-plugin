import { rebindMemberConfigDraft } from "./memberConfig";
import type { MemberConfigDraft } from "./memberConfigTypes";
import {
  ApiError,
  formatApiError,
  selectModelRoute,
  validateMemberPlan,
  type Fleet,
  type FleetApi,
  type FleetCreateRequest,
  type NameCheckResult,
  type SwissDiff,
  type SwissPlan,
  type SwissPlanRequest,
  type SwissReleaseStatus,
} from "./api";

export interface PdSpec {
  colocate: boolean;
  prefillGpus: number;
  prefillReplicas: number;
  prefillSize: number;
  decodeGpus: number;
  decodeReplicas: number;
  decodeSize: number;
  totalGpus: number;
  totalNodes: number;
}

export interface Recipe {
  id: string;
  version?: string;
  chartVersion?: string;
  vendor: string;
  gpuProducts: string[];
  gpusPerNode: number;
  nodes: number;
  topology?: string;
  pd?: PdSpec;
  engine?: string;
  requiresInputs?: boolean;
  servedName?: string;
  description?: string;
  default?: boolean;
}

export interface RecipeTuning {
  baseline: { id: string; version?: string };
  optimized: { id: string; version?: string };
  uplift?: number;
}

export interface WizardModel {
  id: string;
  catalog: string;
  name: string;
  label: string;
  description?: string;
  tags: string[];
  source?: { hf: string };
  variants: Recipe[];
  defaultVariant?: string;
  tuning?: RecipeTuning[];
}

export interface GpuGroup {
  id: string;
  vendor: string;
  product: string;
  resource: string;
  labelKey?: string;
  productValues?: string[];
  totalCards: number;
  freeCards?: number;
  cardsByNode: number[];
  freeByNode?: number[];
}

export interface WizardSiteData {
  targetId?: string;
  clusterName: string;
  namespace: string;
  gateway?: string;
  routeOverrides?: {
    nginx?: { service?: string; outputConfigMap?: string };
    monitor?: { outputConfigMap: string };
  };
  fleetNamespace: string;
  allowDeploy: boolean;
  catalogs: { name: string; default?: boolean }[];
}

export interface WizardData extends WizardSiteData {
  model: WizardModel;
  gpuGroups: GpuGroup[];
}

export interface GroupSelection {
  groupId: string;
  recipeId: string;
  recipeVersion?: string;
  minCards: number;
  maxCards: number;
}

export interface CreateInput {
  fleetName: string;
  modelName: string;
  namespace: string;
  localPath: string;
  nodeSelector?: Record<string, string>;
  modelLabelKey?: string;
  memberModelLabels?: Record<string, string>;
  catalog: string;
  model: string;
  members: GroupSelection[];
}

export interface MemberPreview {
  id: string;
  groupId?: string;
  selection?: GroupSelection;
  customized?: boolean;
  release: string;
  namespace: string;
  planHash: string;
  planRequest: SwissPlanRequest;
  plan: SwissPlan;
  chart?: string;
  variant: string;
  version?: string;
  device: string;
  minReplicas: number;
  maxReplicas: number;
  warnings: string[];
  diff: SwissDiff;
  applyWith: "helm" | "llmsvc";
}

export interface Preview {
  mode: "create" | "append";
  appendTarget?: NameCheckResult["existingFleet"];
  targetId?: string;
  input: CreateInput;
  members: MemberPreview[];
  fleetNamespace: string;
  clusterName: string;
}

export interface OperationActor {
  origin: string;
  username: string;
}

type MemberState = {
  id: string;
  phase: "pending" | "installing" | "waiting-route" | "ready" | "failed";
  error?: string;
  submitted?: boolean;
  acknowledgedRevision?: number;
  revision?: number;
  uid?: string;
  modelRouteRef?: string;
  routeUID?: string;
  confirmed?: MemberPreview;
};

interface Recovery {
  member: MemberPreview;
  action: "install" | "apply";
  reason: string;
  releaseUID?: string;
}

export interface Execution {
  id: string;
  mode: "create" | "append";
  actor: OperationActor;
  preview: Preview;
  request: FleetCreateRequest & { operationId: string };
  namespacePreparation?: "pending" | "preparing" | "ready";
  phase: "installing" | "publishing" | "failed" | "complete";
  members: MemberState[];
  error?: string;
  recovery?: Recovery;
  fleetSubmitted?: boolean;
  fleetUID?: string;
  fleet?: Fleet;
}

export function isPdRecipe(recipe: Pick<Recipe, "topology" | "pd">): boolean {
  const topology = recipe.topology?.toLowerCase() ?? "";
  return Boolean(recipe.pd) || topology === "pd" || topology.includes("disagg") || topology.includes("colocat");
}

export function recipeUnitCards(recipe: Pick<Recipe, "gpusPerNode" | "nodes" | "pd">): number {
  if (recipe.pd && recipe.pd.totalGpus > 0) return recipe.pd.totalGpus;
  return recipe.gpusPerNode * recipe.nodes;
}

export function recipeUnitNodes(recipe: Pick<Recipe, "nodes" | "pd">): number {
  if (recipe.pd && recipe.pd.totalNodes > 0) return recipe.pd.totalNodes;
  return recipe.nodes;
}

export function recipeResourceLabel(recipe: Pick<Recipe, "gpusPerNode" | "nodes" | "topology" | "pd">): string {
  if (recipe.pd) {
    const ratio = `${recipe.pd.prefillReplicas}P+${recipe.pd.decodeReplicas}D`;
    const kind = recipe.pd.colocate ? "同机 PD" : "PD 分离";
    return `${kind} (${ratio}) · ${recipe.pd.totalNodes} 节点 · ${recipe.pd.totalGpus} 卡`;
  }
  if (isPdRecipe(recipe)) return "PD 分离 · 按角色配置";
  return `${recipe.nodes} 节点 · ${recipe.nodes * recipe.gpusPerNode} 卡`;
}

function canPackRequirements(cardsByNode: number[], requirements: number[]): boolean {
  const remaining = [...cardsByNode];
  const sorted = [...requirements].sort((a, b) => b - a);
  for (const needed of sorted) {
    let bestIndex = -1;
    let bestLeftover = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      if (remaining[i] >= needed && remaining[i] - needed < bestLeftover) {
        bestLeftover = remaining[i] - needed;
        bestIndex = i;
      }
    }
    if (bestIndex === -1) return false;
    remaining[bestIndex] -= needed;
  }
  return true;
}

function maximumReplicas(recipe: Recipe, cardsByNode: number[]) {
  if (recipe.pd) {
    const pd = recipe.pd;
    if (pd.totalGpus < 1 || pd.totalNodes < 1) return 0;
    if (pd.colocate) {
      return cardsByNode.reduce((total, cards) => total + Math.floor(cards / pd.totalGpus), 0);
    }
    const perReplica: number[] = [];
    for (let i = 0; i < pd.prefillReplicas * pd.prefillSize; i++) perReplica.push(pd.prefillGpus);
    for (let i = 0; i < pd.decodeReplicas * pd.decodeSize; i++) perReplica.push(pd.decodeGpus);
    if (!perReplica.length) return 0;
    const totalCards = cardsByNode.reduce((sum, cards) => sum + cards, 0);
    let low = 0;
    let high = Math.floor(totalCards / pd.totalGpus);
    while (low < high) {
      const target = Math.ceil((low + high) / 2);
      const needed: number[] = [];
      for (let i = 0; i < target; i++) needed.push(...perReplica);
      if (canPackRequirements(cardsByNode, needed)) low = target;
      else high = target - 1;
    }
    return low;
  }
  if (recipe.gpusPerNode < 1 || recipe.nodes < 1) return 0;
  const slots = cardsByNode.map((cards) => Math.floor(cards / recipe.gpusPerNode));
  let low = 0;
  let high = Math.floor(slots.reduce((total, count) => total + count, 0) / recipe.nodes);
  while (low < high) {
    const target = Math.ceil((low + high) / 2);
    const available = slots.reduce((total, count) => total + Math.min(count, target), 0);
    if (available >= target * recipe.nodes) low = target;
    else high = target - 1;
  }
  return low;
}

export function recipeInfo(model: WizardModel, recipe: Recipe) {
  const defaultId = model.variants.some(({ id }) => id === model.defaultVariant) ? model.defaultVariant
    : model.variants.find((item) => item.default)?.id ?? model.variants[0]?.id;
  const pairs = (model.tuning ?? []).filter((pair) => model.variants.some(({ id }) => id === pair.baseline.id)
    && model.variants.some(({ id }) => id === pair.optimized.id));
  const optimized = model.tuning?.length ? pairs.some((pair) => pair.optimized.id === recipe.id)
    : /optimi[sz]ed/i.test(recipe.id) || /\b(optimi[sz]ed|tuned by)\b/i.test(recipe.description ?? "");
  const baseline = !optimized && (model.tuning?.length ? pairs.some((pair) => pair.baseline.id === recipe.id)
    : /baseline/i.test(recipe.id) || /^\s*baseline\b/i.test(recipe.description ?? ""));
  const measured = pairs.find((pair) => pair.optimized.id === recipe.id
    && pair.optimized.version === recipe.version && Number.isFinite(pair.uplift));
  const legacyUplift = !model.tuning?.length && optimized ? recipe.description?.match(/([+-]\d+(?:\.\d+)?)\s*%/)?.[1] : undefined;
  const uplift = measured?.uplift ?? (legacyUplift === undefined ? undefined : Number(legacyUplift));
  return { isDefault: recipe.id === defaultId, optimized, baseline, uplift };
}

export function recipeLabel(model: WizardModel, recipe: Recipe) {
  const { isDefault, optimized, baseline, uplift } = recipeInfo(model, recipe);
  const tuning = optimized ? uplift === undefined ? "调优" : `调优 ${uplift < 0 ? "" : "+"}${Math.round(uplift * 10) / 10}%` : baseline ? "基线" : "";
  return [recipe.id, isDefault ? "默认" : "", tuning].filter(Boolean).join(" · ");
}

export function matchingRecipes(model: WizardModel, group: GpuGroup): Recipe[] {
  return model.variants.filter((recipe) => (
    recipe.vendor === group.vendor && (!recipe.gpuProducts.length || recipe.gpuProducts.includes(group.product))
    && recipe.gpusPerNode > 0 && recipe.nodes > 0
  )).sort((a, b) => {
    const left = recipeInfo(model, a);
    const right = recipeInfo(model, b);
    const category = (info: ReturnType<typeof recipeInfo>) => info.isDefault ? 0 : info.optimized ? 1 : info.baseline ? 2 : 3;
    return category(left) - category(right) || (left.optimized && right.optimized
      ? (right.uplift ?? -Infinity) - (left.uplift ?? -Infinity) : 0) || 0;
  });
}

export function recipeCapacityError(recipe: Recipe, group: GpuGroup, replicas = 1): string | undefined {
  if (isPdRecipe(recipe) && !recipe.pd) {
    return "正在读取 PD 分离配方的角色卡数配置。";
  }
  const needed = recipeUnitCards(recipe) * replicas;
  if (group.freeCards === undefined) return `需要 ${needed} 张 GPU，当前空闲卡数未知。`;
  const counts = `需要 ${needed} 张 GPU，当前空闲 ${group.freeCards} 张`;
  if (group.freeCards < needed) return `${counts}。`;
  if (maximumReplicas(recipe, group.freeByNode ?? group.cardsByNode) < replicas) {
    return `${counts}，空闲卡分布无法满足配方的节点要求。`;
  }
}

export function defaultAvailableRecipe(model: WizardModel, group: GpuGroup) {
  return matchingRecipes(model, group).find((recipe) => !recipeCapacityError(recipe, group));
}

export function sortedGpuGroups(model: WizardModel, groups: GpuGroup[]): GpuGroup[] {
  const rank = (group: GpuGroup) => defaultAvailableRecipe(model, group) ? 2 : matchingRecipes(model, group).length ? 1 : 0;
  return [...groups].sort((a, b) => rank(b) - rank(a));
}

export function resourceRange(selection: GroupSelection, recipe: Recipe, group: GpuGroup) {
  if (isPdRecipe(recipe) && !recipe.pd) {
    return { minReplicas: 0, maxReplicas: 0, error: "正在读取 PD 分离配方的角色卡数配置，请稍候。" };
  }
  const unit = recipeUnitCards(recipe);
  const limit = maximumReplicas(recipe, group.cardsByNode) * unit;
  const { minCards, maxCards } = selection;
  const invalid = (error: string) => ({ minReplicas: 0, maxReplicas: 0, error });
  if (!unit || !limit) return invalid("当前硬件无法部署该配方。");
  if (isPdRecipe(recipe) && (minCards !== unit || maxCards !== unit)) {
    return invalid(`PD 分离配方按配方内角色拓扑固定为 ${unit} 卡，如需调整 xPyD 副本请编辑部署 YAML。`);
  }
  if (!Number.isSafeInteger(minCards) || !Number.isSafeInteger(maxCards) || minCards < unit || maxCards < minCards) {
    return invalid(`最少卡数需从 ${unit} 卡起，最多卡数需大于或等于最少卡数。`);
  }
  if (minCards % unit !== 0 || maxCards % unit !== 0) return invalid(`卡数需为 ${unit} 的整数倍。`);
  const capacityError = recipeCapacityError(recipe, group, minCards / unit);
  if (capacityError) return invalid(capacityError);
  if (maxCards > limit) return invalid(`按此配方当前硬件最多可容纳 ${limit} 卡。`);
  return { minReplicas: minCards / unit, maxReplicas: maxCards / unit, error: undefined };
}

const serviceLabel = /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/;

export function defaultServiceName(modelName: string, reservedNamespaces: string[] = []): string {
  let name = modelName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "model-service";
  if (!/^[a-z]/.test(name)) name = `m-${name}`;
  name = name.slice(0, 50).replace(/-+$/g, "");
  if (validateServiceName(name) || reservedNamespaces.includes(name)) {
    // A suffix alone cannot escape the reserved kube-* prefix.
    if (name.startsWith("kube-")) name = `m-${name}`;
    name = `${name.slice(0, 46).replace(/-+$/g, "")}-svc`;
    const base = name;
    for (let serial = 2; reservedNamespaces.includes(name); serial++) {
      const suffix = `-${serial}-svc`;
      name = `${base.slice(0, 50 - suffix.length).replace(/-+$/g, "")}${suffix}`;
    }
  }
  return name;
}

export function candidateServiceNames(primary: string, fallbackModel?: string, reservedNamespaces: string[] = [], limit = 8): string[] {
  if (!Number.isFinite(limit) || limit < 1) return [];
  const count = Math.floor(limit);
  const base = defaultServiceName(primary, reservedNamespaces);
  const candidates = new Set([base]);
  if (fallbackModel && candidates.size < count) candidates.add(defaultServiceName(fallbackModel, reservedNamespaces));
  for (let serial = 2; candidates.size < count; serial++) {
    const suffix = `-${serial}`;
    const name = `${base.slice(0, 50 - suffix.length).replace(/-+$/g, "")}${suffix}`;
    if (!validateServiceName(name) && !reservedNamespaces.includes(name)) candidates.add(name);
  }
  return [...candidates];
}

export function isServiceNameConflictError(error: unknown): boolean {
  return error instanceof ApiError && [
    "NamespaceConflict",
    "NamespaceTerminating",
    "NamespaceUnmanaged",
    "FleetAlreadyExists",
    "FleetDeleting",
    "FleetShuttingDown",
    "FleetStartupInProgress",
    "FleetStopped",
  ].includes(error.code ?? "");
}

export function validateServiceName(raw: string, fleetNamespace?: string): string | undefined {
  const name = raw.trim();
  if (!serviceLabel.test(name) || name.length > 50) {
    return "服务名称须以小写字母开头，使用小写字母、数字或连字符，以字母或数字结尾，最多 50 个字符。";
  }
  if (["default", "llm-route", fleetNamespace].includes(name) || name.startsWith("kube-")) {
    return "该服务名称为保留命名空间，请使用其他名称。";
  }
}

export async function previewCreation(api: FleetApi, data: WizardData, draft: Omit<CreateInput, "namespace">, configDrafts: Record<string, MemberConfigDraft> = {}): Promise<Preview> {
  const fleetName = draft.fleetName.trim();
  const input = { ...draft, members: draft.members.map((selection) => configDrafts[selection.groupId] ? { ...configDrafts[selection.groupId].selection, groupId: selection.groupId } : selection), fleetName, namespace: fleetName, localPath: draft.localPath.trim() };
  if (api.targetId !== data.targetId) throw new Error("部署预览与所选目标集群不一致。");
  if (!data.allowDeploy) throw new Error("当前站点未开放推理部署。");
  if (!data.gateway) throw new Error("站点配置缺少对外网关地址，请先设置路由的网关地址。");
  const serviceNameError = validateServiceName(input.fleetName, data.fleetNamespace);
  if (serviceNameError) throw new Error(serviceNameError);
  if (!input.modelName.trim() || Array.from(input.modelName).length > 200) throw new Error("请输入不超过 200 个字符的名称。");
  if (input.localPath && !input.localPath.startsWith("/")) throw new Error("权重目录必须填写绝对路径。");
  if (!input.members.length || input.members.length > 32) throw new Error("请选择 1 至 32 个 GPU 资源组。");
  const { model } = data;
  if (model?.name !== input.model || model.catalog !== input.catalog) throw new Error("所选模型不在当前目录中。");

  const selected = new Set<string>();
  const fleets = await api.listFleets();
  if (fleets.namespace !== data.fleetNamespace) throw new Error("Fleet 站点命名空间已变更，请重新加载创建页面。");
  const aliasConflict = fleets.items.find((fleet) => fleet.metadata.name !== input.fleetName && fleet.spec.modelName === input.modelName);
  if (aliasConflict) {
    throw new Error(`名称 ${input.modelName} 已被模型服务 ${aliasConflict.metadata.name} 使用。`);
  }

  const checked = await api.validateName(input.fleetName);
  const mode = checked.mode;
  const appendTarget = checked.existingFleet;
  if (mode === "append" && !appendTarget) throw new Error("目标模型服务不存在，请重新检查。");
  if (mode === "append" && appendTarget!.modelName !== input.modelName) {
    throw new Error("目标模型服务的模型名称不一致，请重新检查。");
  }
  if ((mode === "append" ? appendTarget!.memberCount : 0) + input.members.length > 32) {
    throw new Error("模型服务最多可包含 32 个成员。");
  }
  const memberNames = new Set(appendTarget?.memberNames ?? []);
  const releaseNames = new Set(appendTarget?.releaseNames ?? []);
  let nextMemberIndex = checked.nextMemberIndex;

  const members = [];
  for (const selection of input.members) {
    if (selected.has(selection.groupId)) throw new Error("同一个 GPU 资源组只能添加一次。");
    selected.add(selection.groupId);
    const group = data.gpuGroups.find((candidate) => candidate.id === selection.groupId);
    if (!group) throw new Error("所选 GPU 资源组已失效，请刷新库存。");
    const listed = model.variants.find((candidate) => candidate.id === selection.recipeId);
    const recipe = listed && selection.recipeVersion && selection.recipeVersion !== listed.version
      ? await api.recipeVersion(model.catalog, model.name, listed.id, selection.recipeVersion)
      : listed;
    if (!recipe || !matchingRecipes({ ...model, variants: [recipe] }, group).length) {
      throw new Error(`${group.product} 的配方与当前库存不匹配。`);
    }
    const range = resourceRange(selection, recipe, group);
    if (range.error) throw new Error(`${group.product}：${range.error}`);
    let serial: string;
    do {
      serial = String(nextMemberIndex++).padStart(2, "0");
    } while (memberNames.has(`member-${serial}`) || releaseNames.has(`${input.fleetName}-${serial}`));
    members.push({ selection, group, recipe, id: `member-${serial}`, release: `${input.fleetName}-${serial}` });
  }
  const previews: MemberPreview[] = [];
  for (const member of members) {
    const config = configDrafts[member.group.id];
    const memberLabelKey = input.memberModelLabels?.[member.group.id] ?? input.modelLabelKey;
    if (config) {
      const base = { id: member.id, release: member.release, namespace: input.namespace, planRequest: { catalog: input.catalog, model: input.model, variant: member.recipe.id, version: member.recipe.version, namespace: input.namespace, release: member.release, serviceId: member.release, localPath: input.localPath || undefined, gpuProducts: [member.group.product], gpuResource: member.group.resource }, applyWith: config.applyWith || "helm", warnings: [], groupId: member.group.id, selection: { ...member.selection } } as unknown as MemberPreview;
      previews.push(await rebindMemberConfigDraft(api, base, config, member.group, member.recipe, input.modelName, data.routeOverrides, memberLabelKey));
    } else {
      const memberInput = memberLabelKey ? { ...input, modelLabelKey: memberLabelKey } : input;
      previews.push({ ...await api.previewMember(memberInput, member.selection, member.group, member.recipe, member.id, member.release, data.routeOverrides), groupId: member.group.id, selection: { ...member.selection } });
    }
  }
  return { mode, appendTarget: mode === "append" ? appendTarget : undefined, targetId: data.targetId, input, members: previews, fleetNamespace: fleets.namespace, clusterName: data.clusterName };
}

export function startExecution(preview: Preview, actor: OperationActor): Execution {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) => value.toString(16).padStart(2, "0")).join("");
  return {
    id,
    mode: preview.mode ?? "create",
    actor,
    preview,
    namespacePreparation: "pending",
    request: {
      name: preview.input.fleetName,
      modelName: preview.input.modelName,
      operationId: id,
      members: preview.members.map(({ id: name, namespace, release }) => ({ name, namespace, release })),
    },
    phase: "installing",
    members: preview.members.map(({ id }) => ({ id, phase: "pending" })),
  };
}

export function namespaceRestartWarning(execution: Execution): string | undefined {
  const { name, managedNamespaceUID } = execution.request;
  if (execution.namespacePreparation === "ready" && !managedNamespaceUID) return undefined;
  if (!managedNamespaceUID && execution.namespacePreparation !== "preparing") return undefined;
  const status = managedNamespaceUID ? `成员命名空间 ${name} 已为本次创建分配。` : `成员命名空间 ${name} 的准备请求已发出，结果尚未确认。`;
  return status + "建议选择“检查状态并继续”后重试。重新开始会丢弃恢复记录，未发布的成员和命名空间可能需要手动清理。确定放弃本次创建？";
}

export function stableJSON(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, (item as Record<string, unknown>)[key]]))
      : item,
  );
}

function sameLivePlan(left: SwissPlan, right: SwissPlan, allowAutoscale = false): boolean {
  // Swiss reconstructs LLMService plans from live spec and drops display-only warnings and empty layers.
  const deployment = ({ hash, helmfile, warnings, layers = {}, ...plan }: SwissPlan) => ({
    ...plan,
    hash: allowAutoscale ? undefined : hash,
    layers: Object.fromEntries(Object.entries(layers).filter(([name, values]) =>
      Object.keys(values).length > 0 && (!allowAutoscale || name !== "autoscale"),
    )),
  });
  return stableJSON(deployment(left)) === stableJSON(deployment(right));
}

function canonicalRef(value: string, namespace: string) {
  return value.includes("/") ? value : `${namespace}/${value}`;
}

function assertFleetOwner(fleet: Fleet, execution: Execution) {
  const { operationId, ...request } = execution.request;
  const records = fleet.creation?.request;
  if (
    fleet.metadata.namespace !== execution.preview.fleetNamespace ||
    fleet.metadata.name !== request.name ||
    fleet.spec.modelName !== request.modelName ||
    fleet.creation?.operationId !== operationId ||
    (request.managedNamespaceUID && fleet.creation?.managedNamespaceUID !== request.managedNamespaceUID) ||
    !records || records.name !== request.name || records.modelName !== request.modelName ||
    records.members.length !== request.members.length ||
    records.members.some((member, index) => {
      const expected = request.members[index];
      return member.name !== expected.name || member.namespace !== expected.namespace || member.release !== expected.release;
    }) ||
    (execution.fleetUID && execution.fleetUID !== fleet.metadata.uid)
  ) {
    throw new Error(`模型服务 ${request.name} 已存在，无法确认属于本次操作。`);
  }
}

function assertFleetRoutes(fleet: Fleet, execution: Execution) {
  if ((execution.mode !== "append" && fleet.spec.members.length !== execution.members.length) || execution.members.some((expected, index) => {
    const member = execution.mode === "append" ? fleet.spec.members.find(({ name }) => name === expected.id) : fleet.spec.members[index];
    return !member || member.name !== expected.id || !expected.modelRouteRef ||
      canonicalRef(member.backend.modelRouteRef, fleet.metadata.namespace) !== expected.modelRouteRef;
  })) {
    throw new Error(`模型服务 ${fleet.metadata.name} 的成员路由与本次操作不一致。`);
  }
}

type ReleasePhase = "missing" | "installing" | "installed" | "failed" | "conflict";

function releasePhase(status: SwissReleaseStatus): ReleasePhase {
  const phase = status.planStatus?.phase.toLowerCase();
  const helm = status.helmStatus?.toLowerCase();
  const operator = status.llmservice?.phase?.toLowerCase();
  const conditions = status.llmservice?.conditions;
  if (status.external || status.editedInPlace || conditions?.some(({ reason }) => reason === "PendingRelease") ||
      [phase, operator, helm].some((value) => value === "uninstalling" || value === "deleting" || value === "uninstalled")) {
    return "conflict";
  }
  const llmservice = Boolean(status.llmservice || status.uid || (status.backend === "llmsvc" && status.exists));
  const retrying = (phase !== "applied" && operator !== "applied") && conditions?.some(({ reason }) =>
    reason === "ApplyFailed" || reason === "OperationInProgress",
  );
  if (phase === "applying" || helm?.startsWith("pending-") || retrying || (llmservice && !phase && !["applied", "failed"].includes(operator ?? ""))) {
    return "installing";
  }
  if (!llmservice && !(status.revision > 0 && helm)) return "missing";
  if (phase === "failed" || operator === "failed" || helm === "failed") return "failed";
  if (phase === "applied" || operator === "applied" || helm === "deployed") return "installed";
  return "conflict";
}

const operationNote = (execution: Execution, member: MemberPreview) => `inference-fleets:${execution.id}:${member.id}`;

async function reconcileHelmMarker(api: FleetApi, member: MemberPreview, status: SwissReleaseStatus, note: string) {
  const marker = status.planStatus;
  if (status.backend !== "helm" || marker?.phase !== "applying" || marker.note !== note ||
      !marker.startedAt || status.helmStatus?.startsWith("pending-")) return status;
  const started = Date.parse(marker.startedAt);
  const { runs } = await api.releaseRuns(member);
  // The audit log can finish even when Swiss cannot update its write-ahead marker.
  const completed = runs.find((run) => run.note === note && run.action === marker.action &&
    run.planHash === member.planHash && Date.parse(run.startedAt) >= started && Date.parse(run.endedAt) >= started);
  if (!completed) return status;
  if (completed.error && (!status.revision || status.helmStatus === "failed")) {
    return { ...status, planStatus: { ...marker, phase: "failed", error: completed.error } };
  }
  if (!completed.error && completed.revision === status.revision && status.helmStatus === "deployed") {
    return { ...status, planStatus: { ...marker, phase: "applied", revision: status.revision } };
  }
  return status;
}

async function ownedRelease(
  api: FleetApi, member: MemberPreview, progress: MemberState, status: SwissReleaseStatus, note: string, phase: ReleasePhase,
) {
  const currentPlan = await api.releasePlan(member);
  const autoscaling = phase === "installed" && member.minReplicas < member.maxReplicas &&
    status.planStatus?.action === "autoscale";
  if (!progress.submitted || !currentPlan || !sameLivePlan(currentPlan, member.plan, autoscaling)) {
    throw new Error(`${member.release} 的当前部署计划与本次确认不一致。`);
  }
  const knownRevision = progress.revision || progress.acknowledgedRevision;
  if (status.planStatus?.note === note && !autoscaling) {
    if (knownRevision && status.revision !== knownRevision) {
      throw new Error(`${member.release} 的部署版本已变更。`);
    }
    return;
  }
  if (phase !== "installed" || (status.planStatus?.note && !autoscaling)) {
    throw new Error(`${member.release} 的现有部署不属于本次操作。`);
  }

  const { runs } = await api.releaseRuns(member);
  const successful = runs.find((run) =>
    run.namespace === member.namespace && run.release === member.release &&
    ["install", "apply"].includes(run.action) && run.note === note && !run.error &&
    run.endedAt && run.planHash === member.planHash && run.revision && run.revision <= status.revision &&
    (!knownRevision || run.revision === knownRevision),
  );
  const revision = successful?.revision;
  if (!revision || (!autoscaling && revision !== status.revision)) {
    throw new Error(`缺少 ${member.release} 的本次安装记录，无法确认部署归属。`);
  }
  if (autoscaling && !knownRevision) {
    const historical = await api.revisionPlan(member, revision);
    if (historical && !sameLivePlan(historical, member.plan)) {
      throw new Error(`${member.release} 的安装历史与确认计划不一致。`);
    }
  }
  return revision;
}

type Observation = {
  phase: Exclude<ReleasePhase, "conflict">;
  status: SwissReleaseStatus;
  modelRouteRef?: string;
  routeUID?: string;
  successRevision?: number;
};

async function observe(
  api: FleetApi, member: MemberPreview, progress: MemberState, note: string, modelName: string,
  signal?: AbortSignal, afterWrite = false,
): Promise<Observation> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const rawStatus = await api.releaseStatus(member);
    const status = progress.submitted ? await reconcileHelmMarker(api, member, rawStatus, note) : rawStatus;
    const phase = releasePhase(status);
    if (phase === "conflict" || (progress.uid && status.uid !== progress.uid) ||
        (status.backend && status.backend !== member.applyWith)) {
      throw new Error(`${member.release} 的部署身份或状态已变化，请核对现有 release。`);
    }
    if (phase === "failed" || phase === "installed") {
      const installedRevision = await ownedRelease(api, member, progress, status, note, phase);
      if (phase === "failed") return { phase, status };
      if (status.model !== modelName) {
        throw new Error(`${member.release} 实际提供的模型名为 ${status.model || "未知"}，需要 ${modelName}。`);
      }
      const route = selectModelRoute(await api.releaseObjects(member), status.route);
      if (route) {
        const modelRouteRef = `${route.ref.namespace}/${route.ref.name}`;
        const routeUID = route.live?.uid ?? route.live?.metadata?.uid;
        if ((progress.modelRouteRef && progress.modelRouteRef !== modelRouteRef) ||
            (progress.routeUID && progress.routeUID !== routeUID)) {
          throw new Error(`${member.release} 的实际 ModelRoute 已变化。`);
        }
        return { phase, status, modelRouteRef, routeUID, successRevision: progress.revision || installedRevision || status.revision };
      }
      if (attempt === 4) return { phase, status, successRevision: progress.revision || installedRevision || status.revision };
    } else if (phase === "installing") {
      if (!progress.submitted || (status.planStatus?.note && status.planStatus.note !== note &&
          !(member.minReplicas < member.maxReplicas && status.planStatus.action === "autoscale"))) {
        throw new Error(`${member.release} 存在其他进行中的操作。`);
      }
      if (attempt === 4) return { phase, status };
    } else {
      if (progress.revision || progress.acknowledgedRevision || progress.modelRouteRef || progress.phase === "ready") {
        throw new Error(`${member.release} 先前已安装，目前无法找到实际部署。`);
      }
      if (!progress.submitted && !status.exists && !status.planStatus) return { phase, status };
      const [plan, objects, audit] = await Promise.all([api.releasePlan(member), api.releaseObjects(member), api.releaseRuns(member)]);
      if ((status.planStatus?.note && status.planStatus.note !== note) ||
          (plan && (!progress.submitted || !sameLivePlan(plan, member.plan))) ||
          selectModelRoute(objects, status.route)) {
        throw new Error(`${member.release} 存在其他部署记录或仍有有效 Route。`);
      }
      if (status.exists && !plan) throw new Error(`Swiss 检测到 ${member.release} 的记录，但无法确认实际 release 是否缺失。`);
      const writes = audit.runs.filter((run) =>
        run.namespace === member.namespace && run.release === member.release && ["install", "apply"].includes(run.action),
      );
      if ((!progress.submitted && writes.length) ||
          writes.some((run) => run.note === note && !run.error && (!run.endedAt || run.revision))) {
        throw new Error(`${member.release} 有现存安装记录，暂无法安全重试。`);
      }
      if (!progress.submitted || status.planStatus?.phase === "failed" ||
          (!afterWrite && writes.some((run) => run.note === note && run.planHash === member.planHash && run.endedAt && run.error))) {
        return { phase, status };
      }
      if (attempt === 4) {
        if (!audit.hasStore) throw new Error(`Swiss 操作记录暂不可用，无法核对 ${member.release} 的上次安装结果。`);
        return { phase, status };
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1500));
  }
}

function withPlan(member: MemberPreview, plan: SwissPlan, diff: SwissDiff, modelName: string): MemberPreview {
  validateMemberPlan(plan, member, modelName);
  if (diff.planHash !== plan.hash) throw new Error(`${member.release} 的 Diff 与计划不匹配。`);
  return {
    ...member, plan, diff, planHash: plan.hash, variant: plan.source.variant,
    version: plan.source.version, chart: `${plan.chart.name} ${plan.chart.version}`, warnings: plan.warnings ?? [],
  };
}

async function rebuild(api: FleetApi, member: MemberPreview, modelName: string) {
  const plan = await api.compose(member.planRequest);
  return withPlan(member, plan, await api.diff(plan.hash), modelName);
}

function samePreview(left: MemberPreview, right: MemberPreview) {
  return stableJSON(left.plan) === stableJSON(right.plan) && stableJSON(left.diff) === stableJSON(right.diff) && left.applyWith === right.applyWith;
}

export async function executeCreation(
  api: FleetApi, execution: Execution, onProgress: (state: Execution) => void, signal?: AbortSignal, approveRecovery = false,
): Promise<Execution> {
  if (execution.phase === "complete" || signal?.aborted) return execution;
  const { preview, request } = execution;
  const approved = approveRecovery ? execution.recovery : undefined;
  let current: Execution = { ...execution, mode: execution.mode ?? preview.mode ?? "create" };
  const appending = current.mode === "append";
  const appendPublished = (fleet: Fleet) =>
    request.members.every(({ name }) => fleet.spec.members.some((member) => member.name === name)) &&
    Boolean(fleet.creation?.appends?.some(({ operationId }) => operationId === request.operationId));
  const assertAppendTarget = (fleet: Fleet | null) => {
    if (!fleet || !preview.appendTarget || fleet.metadata.uid !== preview.appendTarget.uid) {
      throw new Error("目标模型服务已被替换，请重新检查。");
    }
  };
  let active: string | undefined;
  const update = (patch: Partial<Execution>) => {
    signal?.throwIfAborted();
    const next = { ...current, ...patch };
    onProgress(next);
    current = next;
  };
  const mark = (id: string, patch: Partial<MemberState>) =>
    update({ members: current.members.map((member) => member.id === id ? { ...member, ...patch } : member) });
  const finish = (fleet: Fleet) => {
    if (appending) {
      assertAppendTarget(fleet);
      if (!appendPublished(fleet)) throw new Error("目标模型服务尚未确认本次追加成员，请检查状态并继续。");
    } else assertFleetOwner(fleet, current);
    assertFleetRoutes(fleet, current);
    update({ phase: "complete", fleet, fleetUID: fleet.metadata.uid, error: undefined });
  };
  const propose = (member: MemberPreview, action: Recovery["action"], reason: string, releaseUID?: string) => {
    if (action === "apply") mark(member.id, { phase: "failed", ...(releaseUID && { uid: releaseUID }) });
    update({ phase: "failed", recovery: { member, action, reason, releaseUID }, error: undefined });
  };

  try {
    if (api.targetId !== preview.targetId) throw new Error("创建操作与当前目标集群不一致。");
    update({ phase: "installing", error: undefined, recovery: undefined });
    const existingFleet = await api.getFleet(preview.fleetNamespace, request.name);
    if (appending) assertAppendTarget(existingFleet);
    else if (existingFleet) assertFleetOwner(existingFleet, current);
    else if (current.fleetUID) throw new Error(`先前创建的 Fleet ${request.name} 已不存在。`);
    const published = Boolean(existingFleet && (!appending || appendPublished(existingFleet)));
    if (appending && published && existingFleet) {
      finish(existingFleet);
      return current;
    }

    if (!published && current.namespacePreparation) {
      if (current.namespacePreparation === "pending") update({ namespacePreparation: "preparing" });
      const uid = await api.prepareNamespace(request.name, request.operationId, signal, { appendToFleet: appending });
      if (current.namespacePreparation === "ready" && current.request.managedNamespaceUID && uid !== current.request.managedNamespaceUID) {
        throw new Error(`成员命名空间 ${request.name} 的归属已变化，请核对部署后继续。`);
      }
      update({ namespacePreparation: "ready", request: { ...current.request, ...(uid && { managedNamespaceUID: uid }) } });
    }

    for (const original of preview.members) {
      active = original.id;
      const note = operationNote(current, original);
      const state = () => current.members.find(({ id }) => id === original.id)!;
      let member = state().confirmed ?? original;
      let observed = await observe(api, member, state(), note, request.modelName, signal);
      if (published && (observed.phase !== "installed" || !observed.modelRouteRef)) {
        throw new Error(`${member.release} 的实际成员路由尚无法确认，暂不认领已存在的 Fleet。`);
      }

      if (observed.phase === "missing" || observed.phase === "failed") {
        const action = observed.phase === "failed" ? "apply" : "install";
        const releaseUID = observed.status.uid;
        let proposed = member;
        if (action === "apply") {
          if (observed.status.backend !== member.applyWith) {
            throw new Error(`无法确认 ${member.release} 的安装后端。`);
          }
          try {
            proposed = withPlan(member, member.plan, await api.diff(member.planHash), request.modelName);
          } catch (error) {
            if (!(error instanceof ApiError) || ![400, 404, 503].includes(error.status)) throw error;
            proposed = await rebuild(api, member, request.modelName);
          }
          if (proposed.diff.revision !== observed.status.revision) {
            throw new Error(`${member.release} 的版本在检查期间发生变化，请重新检查。`);
          }
        } else if (approved?.member.id === member.id && approved.action === action) {
          proposed = await rebuild(api, member, request.modelName);
          if (proposed.diff.exists || !proposed.diff.changed) throw new Error(`${member.release} 当前无法重新安装，请检查最新 Diff。`);
        }

        if (action === "apply" || !samePreview(member, proposed)) {
          if (approved?.member.id !== member.id || approved.action !== action || approved.releaseUID !== releaseUID ||
              !samePreview(approved.member, proposed)) {
            propose(proposed, action, action === "apply" ? "成员留下了失败的 release。请检查恢复差异后继续。" : "Swiss 重新生成的计划与已确认内容不同。", releaseUID);
            return current;
          }
        }

        const recordSubmission = (candidate: MemberPreview) => {
          mark(candidate.id, { phase: "installing", submitted: true, confirmed: candidate, uid: releaseUID ?? state().uid, error: undefined });
          signal?.throwIfAborted();
        };
        const submit = async (candidate: MemberPreview) => {
          const result = action === "apply"
            ? await api.apply(candidate, note, candidate.diff.revision, candidate.applyWith)
            : await api.install(candidate, note);
          if (result.status === "applied" && result.revision > 0) mark(candidate.id, { acknowledgedRevision: result.revision });
        };

        member = proposed;
        let writeError: unknown;
        recordSubmission(member);
        try {
          await submit(member);
        } catch (error) {
          if (error instanceof ApiError && [400, 401, 403, 422].includes(error.status)) throw error;
          writeError = error;
          if (error instanceof ApiError && [404, 503].includes(error.status)) {
            const recheck = await observe(api, member, state(), note, request.modelName, signal);
            if (recheck.phase === observed.phase) {
              const rebuilt = await rebuild(api, member, request.modelName);
              if (!samePreview(member, rebuilt)) {
                propose(rebuilt, action, "Swiss 计划库恢复后生成的计划或差异发生变化，请再次确认。", releaseUID);
                return current;
              }
              recordSubmission(rebuilt);
              try {
                await submit(rebuilt);
                writeError = undefined;
              } catch (retryError) {
                if (retryError instanceof ApiError && [400, 401, 403, 422].includes(retryError.status)) throw retryError;
                writeError = retryError;
              }
            }
          }
        }
        observed = await observe(api, member, state(), note, request.modelName, signal, true);
        if (observed.phase === "missing" || observed.phase === "failed") {
          const problem = observed.status.planStatus?.error || observed.status.llmservice?.message;
          if (writeError) throw writeError;
          throw new Error(problem || `${member.release} 尚未完成安装，请继续查询。`);
        }
      }

      if (observed.phase === "installing" || !observed.modelRouteRef) {
        mark(member.id, {
          phase: observed.phase === "installing" ? "installing" : "waiting-route",
          revision: observed.successRevision ?? state().revision,
          uid: observed.status.uid ?? state().uid,
          error: observed.phase === "installing" ? "部署正在进行，请稍后继续查询。" : "安装已完成，等待实际 ModelRoute。",
        });
        update({ phase: "failed", error: `本次${appending ? "添加" : "创建"}已暂停，继续时会先核对实际部署状态。` });
        return current;
      }
      if (current.namespacePreparation && !observed.modelRouteRef.startsWith(`${member.namespace}/`)) {
        throw new Error(`成员路由 ${observed.modelRouteRef} 未部署到服务命名空间 ${member.namespace}。`);
      }
      mark(member.id, {
        phase: "ready", error: undefined, revision: observed.successRevision,
        uid: observed.status.uid ?? state().uid, modelRouteRef: observed.modelRouteRef, routeUID: observed.routeUID ?? state().routeUID,
      });
    }

    active = undefined;
    if (published && existingFleet) finish(existingFleet);
    else {
      update({ phase: "publishing", fleetSubmitted: true });
      signal?.throwIfAborted();
      let fleet: Fleet;
      try {
        fleet = appending
          ? await api.appendFleetMembers(preview.fleetNamespace, request.name, {
            modelName: request.modelName,
            operationId: request.operationId,
            expectedUid: preview.appendTarget?.uid,
            members: request.members,
          })
          : await api.createFleet(current.request);
      } catch (error) {
        if (error instanceof ApiError && error.code !== (appending ? "FleetChanged" : "FleetAlreadyExists") && error.status >= 400 && error.status < 500) throw error;
        const recovered = await api.getFleet(preview.fleetNamespace, request.name);
        if (!recovered) throw error;
        if (appending) {
          assertAppendTarget(recovered);
          if (!appendPublished(recovered)) throw error;
        }
        fleet = recovered;
      }
      finish(fleet);
    }
  } catch (error) {
    if (signal?.aborted) return current;
    const reason = formatApiError(error, `${appending ? "添加" : "创建"}未完成，请检查实际部署状态后继续。`);
    const failureMember = active ?? (error instanceof ApiError ? error.member : undefined);
    if (failureMember) mark(failureMember, { phase: "failed", error: reason });
    update({ phase: "failed", error: reason });
  }
  return current;
}
