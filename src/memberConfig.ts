import { recoveryError, recoveryInputError, recoverySettings } from "./inferences/recovery";
import { stringify as stringifyDraftYaml } from "yaml";
import { mergeValues, parseValues } from "./inferences/override-yaml";
import type { InferenceMemberConfigSaveResult } from "./memberConfigTypes";
import { parsePdSpec, planValues, validateMemberPlan, type SwissDiff, type SwissPlan, type SwissPlanRequest } from "./api";
import { withModelLabelNodeAffinity, withoutModelLabelNodeAffinity } from "./modelStore";
import { type GpuGroup, type MemberPreview, type Preview, type Recipe } from "./creation";

/** Validate engine capabilities against effective values, including hand-written YAML. */
export function validateMemberCapabilities(values: Record<string, unknown>, chart: { name: string; version: string }, engine = chart.name, sharedKvBackends?: string[]): void {
  const recovery = recoverySettings(values);
  const invalidRecovery = recoveryInputError(recovery) || recoveryError({ chart, layers: { form: values } } as unknown as Parameters<typeof recoveryError>[0]);
  if (invalidRecovery) throw new Error(`生成中断恢复配置无效（${invalidRecovery}），请检查引擎版本、CART、路由、模型和超时。`);
  const local = values.localKVOffload as { enabled?: boolean } | undefined;
  const shared = values.storageKVOffload as { enabled?: boolean; storage_backend?: string } | undefined;
  const pd = values.pd as { enabled?: boolean; colocate?: boolean } | undefined;
  if (shared?.enabled) {
    if (engine.toLowerCase() === "vllm" || (pd?.enabled && pd.colocate)) throw new Error("当前引擎或 PD 共置拓扑不支持共享 KV 缓存。");
    if (local?.enabled) throw new Error("本机内存与共享 KV 缓存不能同时启用。");
    if (!shared.storage_backend || (sharedKvBackends && !sharedKvBackends.includes(shared.storage_backend))) throw new Error("目标成员未配置所选共享 KV 缓存后端。");
  }
}

/** Project the final composed layers, so YAML and the native editor share one acceptance boundary. */
export function projectMemberConfig(member: MemberPreview, planRequest: SwissPlanRequest, plan: SwissPlan, diff: SwissDiff, modelName: string, group: GpuGroup, recipe: Recipe, applyWith = member.applyWith): MemberPreview {
  if (planRequest.namespace !== member.namespace || planRequest.release !== member.release || planRequest.model !== member.planRequest.model || planRequest.serviceId !== member.planRequest.serviceId) throw new Error("不能修改成员的命名空间、名称或模型。");
  if (!plan.hash || diff.planHash !== plan.hash) throw new Error("部署 Diff 与修改后的计划不匹配，请重新保存。");
  if (diff.exists) throw new Error(`部署 ${member.namespace}/${member.release} 已存在，请重新生成部署预览。`);
  if (!diff.changed) throw new Error("修改后的部署计划未生成可安装的资源。");
  if (recipe.vendor !== group.vendor || (recipe.gpuProducts.length && !recipe.gpuProducts.includes(group.product)) || planRequest.gpuProducts.length !== 1 || planRequest.gpuProducts[0] !== group.product || (planRequest.gpuResource && planRequest.gpuResource !== group.resource)) throw new Error("所选配方或计划与 GPU 资源组不兼容。");
  if (plan.source.variant !== recipe.id || (recipe.version && plan.source.version !== recipe.version)) throw new Error("部署计划与所选配方版本不一致。");
  const values = planValues(plan);
  validateMemberCapabilities(values, plan.chart);
  // YAML can edit scheduling directly; enforce the same product boundary as the form.
  const checkGpu = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(checkGpu); return; }
    if (!value || typeof value !== "object") return;
    const map = value as Record<string, unknown>;
    const productKey = (key: string) => key === group.labelKey || /^(?:nvidia\.com\/gpu\.product|amd\.com\/gpu\.product|(?:huawei\.com\/)?(?:Ascend910|device-id)|cambricon\.com\/.*product)$/i.test(key);
    const accepted = new Set([group.product, ...(group.productValues ?? [])]);
    if (typeof map.key === "string" && productKey(map.key) && (map.operator !== "In" || !Array.isArray(map.values) || !map.values.length || map.values.some((product) => !accepted.has(String(product))))) throw new Error("GPU 亲和性不能切换显卡型号。");
    for (const [key, child] of Object.entries(map)) {
      if (productKey(key) && typeof child === "string" && !accepted.has(child)) throw new Error("节点选择器不能切换显卡型号。");
      checkGpu(child);
    }
  };
  checkGpu(values);
  const model = values.model as Record<string, unknown> | undefined;
  if (model?.gpuResource !== undefined && model.gpuResource !== group.resource) throw new Error("计划改变了 GPU 资源类型。");
  const positive = (value: unknown, fallback: number) => {
    const number = Number(value ?? fallback);
    if (!Number.isSafeInteger(number) || number < 1) throw new Error("GPU 卡数、节点数和副本数必须是正整数。");
    return number;
  };
  const lws = values.lws as Record<string, unknown> | undefined;
  const pdValues = values.pd as Record<string, unknown> | undefined;
  const pd = parsePdSpec(values);
  if (pdValues?.enabled === true && !pd) throw new Error("PD 角色的 GPU 配置无效。");
  const gpus = positive(model?.gpus, recipe.gpusPerNode);
  const nodes = positive(lws?.enabled === true ? lws.size : model?.size, recipe.nodes);
  let pods = [{ cards: gpus, count: nodes, distinct: nodes }];
  if (pd) {
    const roles = ["prefill", "decode"].map((role) => {
      const settings = (pdValues![role] ?? {}) as Record<string, unknown>;
      const cards = positive(settings.gpus, gpus), size = positive(settings.size, 1), replicas = positive(settings.replicas, 1);
      return { cards, count: size * replicas, distinct: size };
    });
    pods = pd.colocate ? [{ cards: roles.reduce((total, role) => total + role.cards * role.count, 0), count: 1, distinct: 1 }] : roles;
  }
  const scaler = values.scaler as Record<string, unknown> | undefined;
  const scaling = scaler?.enabled === true;
  if (scaling && (pd || lws?.enabled === true)) throw new Error("PD 和多节点配方不能启用自动扩缩容。");
  const fixedReplicas = lws?.enabled === true ? lws.replicas : values.replicaCount;
  const minReplicas = positive(scaling ? scaler.minReplicas : fixedReplicas, 1);
  const maxReplicas = positive(scaling ? scaler.maxReplicas : fixedReplicas, minReplicas);
  if (maxReplicas < minReplicas) throw new Error("最小副本数不能大于最大副本数。");
  const available = [...group.cardsByNode];
  for (const pod of [...pods].sort((a, b) => b.cards - a.cards)) {
    for (let instance = 0; instance < pod.count * maxReplicas / pod.distinct; instance++) {
      const candidates = available.map((cards, index) => ({ cards, index })).filter(({ cards }) => cards >= pod.cards).sort((a, b) => pod.distinct > 1 ? b.cards - a.cards : a.cards - b.cards).slice(0, pod.distinct);
      if (candidates.length !== pod.distinct) throw new Error("最大副本拓扑超过所选 GPU 资源组容量。");
      for (const node of candidates) available[node.index] -= pod.cards;
    }
  }
  const cards = pods.reduce((total, pod) => total + pod.cards * pod.count, 0);
  const selection = { groupId: group.id, recipeId: plan.source.variant, recipeVersion: plan.source.version, minCards: cards * minReplicas, maxCards: cards * maxReplicas };
  validateMemberPlan(plan, { planRequest, minReplicas, maxReplicas }, modelName);
  const warnings = [...(plan.warnings ?? [])];
  if (group.freeCards !== undefined && selection.minCards > group.freeCards) warnings.push(`最小分配需要 ${selection.minCards} 张卡，当前有 ${group.freeCards} 张空闲卡。`);
  return { ...member, groupId: group.id, selection, customized: true, planRequest, plan, diff, planHash: plan.hash, chart: `${plan.chart.name} ${plan.chart.version}`, variant: plan.source.variant, version: plan.source.version, device: group.product, minReplicas, maxReplicas, applyWith, warnings };
}

export function applyMemberConfigSave(preview: Preview, memberId: string, result: InferenceMemberConfigSaveResult, group: GpuGroup, recipe: Recipe): Preview {
  const member = preview.members.find(({ id }) => id === memberId);
  if (!member || member.groupId !== group.id) throw new Error("成员或 GPU 资源组已失效。");
  const updated = projectMemberConfig(member, result.planRequest as unknown as SwissPlanRequest, result.plan as unknown as SwissPlan, result.diff as unknown as SwissDiff, preview.input.modelName, group, recipe, result.applyWith);
  if (result.selection.recipeId !== updated.variant || (result.selection.recipeVersion && result.selection.recipeVersion !== updated.version) || result.selection.minCards !== updated.selection!.minCards || result.selection.maxCards !== updated.selection!.maxCards || result.device !== updated.device || result.minReplicas !== updated.minReplicas || result.maxReplicas !== updated.maxReplicas) throw new Error("编辑器返回的资源摘要与部署计划不一致。");
  return { ...preview, input: { ...preview.input, members: preview.input.members.map((selection) => selection.groupId === group.id ? updated.selection! : selection) }, members: preview.members.map((item) => item.id === memberId ? updated : item) };
}

export const COMMON_MEMBER_FORM_FIELDS = ["cart", "slo", "serviceMonitor", "exposeRoutedPeer", "backendMaxConcurrency", "cartMaxLoad", "ttftLimitMs", "tpsLimitTps", "adaptiveCc", "adaptiveCcMinFrac", "nginxExtras", "monitor", "skipSchemaValidation", "localPath", "cache", "cacheHostPath", "cacheHostPathSuffix", "cacheHistoryLimit", "cacheMaxSlots"] as const;

/** Copy only portable controls. Identity, scheduling, GPU/PD and image settings stay local. */
export function syncCommonMemberConfig(source: import("./memberConfigTypes").MemberConfigDraft, target: import("./memberConfigTypes").MemberConfigDraft): import("./memberConfigTypes").MemberConfigDraft {
  if (source.error) throw new Error("请先修正来源成员配置再同步。");
  const next = structuredClone(target);
  const fields = COMMON_MEMBER_FORM_FIELDS;
  if (source.editorState && next.editorState) {
    for (const key of fields) if (Object.hasOwn(source.editorState.form, key)) next.editorState.form[key] = structuredClone(source.editorState.form[key]);
    next.editorState.recovery = structuredClone(source.editorState.recovery);
    const sourceYaml = parseValues(String(source.editorState.form.edits || ""));
    const targetYaml = parseValues(String(next.editorState.form.edits || ""));
    const portableKeys = ["sloRequirement", "cart", "serviceMonitor", "cache", "continuationGateway"];
    const sourceValues = mergeValues(source.capabilities?.baseValues || {}, sourceYaml);
    const sourceLocal = sourceValues.localKVOffload as { enabled?: boolean } | undefined;
    const sourceShared = sourceValues.storageKVOffload as { enabled?: boolean } | undefined;
    if (source.engine === target.engine) portableKeys.push("localKVOffload", "storageKVOffload");
    else {
      targetYaml.localKVOffload = mergeValues((targetYaml.localKVOffload as Record<string, unknown>) || {}, { enabled: sourceLocal?.enabled === true && !sourceShared?.enabled });
      targetYaml.storageKVOffload = mergeValues((targetYaml.storageKVOffload as Record<string, unknown>) || {}, { enabled: sourceShared?.enabled === true });
    }
    for (const key of portableKeys) {
      if (Object.hasOwn(sourceYaml, key)) targetYaml[key] = structuredClone(sourceYaml[key]);
      else delete targetYaml[key];
    }
    targetYaml.localKVOffload = mergeValues((targetYaml.localKVOffload as Record<string, unknown>) || {}, { enabled: sourceLocal?.enabled === true && !sourceShared?.enabled });
    targetYaml.storageKVOffload = mergeValues((targetYaml.storageKVOffload as Record<string, unknown>) || {}, { enabled: sourceShared?.enabled === true });
    if (target.capabilities) {
      let effective = mergeValues(target.capabilities.baseValues, { cart: { enabled: next.editorState.form.cart }, modelRoute: { enabled: true } });
      const recovery = next.editorState.recovery as unknown as ReturnType<typeof recoverySettings>;
      if (recovery.configured || recovery.enabled) effective = mergeValues(effective, { continuationGateway: { enabled: recovery.enabled, config: { continuationModel: recovery.model, stallIdleTimeoutSeconds: recovery.idleTimeout?.trim() ? Number(recovery.idleTimeout) : undefined, continuationEnabled: recovery.resumeEnabled, bufferToolCalls: recovery.bufferToolCalls } } });
      effective = mergeValues(effective, targetYaml);
      validateMemberCapabilities(effective, target.capabilities.chart, target.capabilities.engine, target.capabilities.sharedKvBackends);
    }
    next.editorState.form.edits = stringifyDraftYaml(targetYaml);
  }
  // A copied form must regenerate its request at the receiving member's boundary.
  next.planRequest = undefined;
  next.error = "正在校验同步配置…";
  next.changedCount += fields.filter((key) => JSON.stringify(source.editorState?.form[key]) !== JSON.stringify(target.editorState?.form[key])).length;
  return next;
}

/** Rebind user values to the freshly allocated execution identity and recompose. */
export async function rebindMemberConfigDraft(api: Pick<import("./api").FleetApi, "compose" | "diff">, member: MemberPreview, draft: import("./memberConfigTypes").MemberConfigDraft, group: GpuGroup, recipe: Recipe, modelName: string, routeOverrides?: Record<string, unknown>, modelLabelKey?: string): Promise<MemberPreview> {
  if (draft.groupId !== group.id || draft.error || !draft.planRequest) throw new Error(draft.error || "成员配置草稿尚未完成校验。");
  if (draft.selection.recipeId !== recipe.id || (draft.selection.recipeVersion && draft.selection.recipeVersion !== recipe.version)) throw new Error("配置草稿与所选配方版本不一致。");
  const request = structuredClone(draft.planRequest) as unknown as SwissPlanRequest;
  // Rewrite only managed identities, leaving all user configuration intact.
  const values = [request.overrides, parseValues(request.editsYAML || "")];
  for (const layer of values) {
    if (!layer) continue;
    layer.serviceId = member.release;
    if (routeOverrides) layer.modelRoute = mergeValues((layer.modelRoute as Record<string, unknown>) || {}, { ...routeOverrides, enabled: true });
    if (layer.model && typeof layer.model === "object") (layer.model as Record<string, unknown>).name = modelName;
  }
  const previousAutoLabel = draft.autoModelLabelKey?.trim();
  const nextAutoLabel = modelLabelKey?.trim();
  if (previousAutoLabel && previousAutoLabel !== nextAutoLabel) {
    request.overrides = withoutModelLabelNodeAffinity(
      request.overrides as Record<string, unknown> | undefined,
      previousAutoLabel,
      "ready",
    );
    values[0] = request.overrides;
    values[1] = withoutModelLabelNodeAffinity(values[1], previousAutoLabel, "ready");
  }
  if (nextAutoLabel) {
    request.overrides = withModelLabelNodeAffinity(
      request.overrides as Record<string, unknown> | undefined,
      nextAutoLabel,
      "ready",
      { baseValues: draft.capabilities?.baseValues },
    );
    values[0] = request.overrides;
    values[1] = withModelLabelNodeAffinity(values[1], nextAutoLabel, "ready", { existingOnly: true });
  }
  Object.assign(request, { release: member.release, namespace: member.namespace, serviceId: member.planRequest.serviceId, model: member.planRequest.model, catalog: member.planRequest.catalog, variant: recipe.id, version: member.planRequest.version, gpuProducts: member.planRequest.gpuProducts, gpuResource: member.planRequest.gpuResource, fromRelease: undefined, reuseSource: undefined, editsYAML: stringifyDraftYaml(values[1]), overridesYAML: undefined });
  // Final weight path comes from the review page, which is allowed to change after editing.
  if (member.planRequest.localPath !== undefined && member.planRequest.localPath !== draft.initialLocalPath) {
    request.localPath = member.planRequest.localPath;
    for (const layer of values) if (layer?.model && typeof layer.model === "object") (layer.model as Record<string, unknown>).localPath = member.planRequest.localPath;
    request.editsYAML = stringifyDraftYaml(values[1]);
  }
  const plan = await api.compose(request);
  const diff = await api.diff(plan.hash);
  validateMemberCapabilities(planValues(plan), plan.chart, draft.capabilities?.engine, draft.capabilities?.sharedKvBackends);
  const pinned = draft.capabilities?.pinnedNode;
  if (pinned && (planValues(plan).nodeSelector as Record<string, unknown> | undefined)?.["kubernetes.io/hostname"] !== pinned.name) throw new Error("最终计划改变了指定节点。 ");
  const capacityGroup = pinned ? { ...group, cardsByNode: [pinned.cards], freeByNode: pinned.freeCards === undefined ? undefined : [pinned.freeCards], totalCards: pinned.cards, freeCards: pinned.freeCards } : group;
  return projectMemberConfig(member, request, plan, diff, modelName, capacityGroup, recipe, draft.applyWith || member.applyWith);
}
