import type {
  InferenceMemberConfigEditorProps,
  InferenceMemberGpuGroup,
} from "../memberConfigTypes";
import type {
  GPUSpec,
  ModelVariant,
  Plan,
  PlanRequest,
  Variant,
} from "@swiss/lib/api";
import type { Form } from "@swiss/components/DeploySettings";
import { getValuePath } from "./inference-wizard-lib";
import { mergeValues, parseValues, valuesYaml } from "./override-yaml";
import { planValues } from "./recovery";
import { PRODUCT_KEY } from "@swiss/lib/affinity";
import { canonicalizeProducts } from "@swiss/lib/pdRoles";
import { VENDOR_RESOURCES, vendorResources } from "@swiss/lib/gpu";

export type MemberConfigBinding = Pick<
  InferenceMemberConfigEditorProps,
  "release" | "namespace" | "serviceModelName" | "gpuGroup" | "routeOverrides"
>;

export function memberRecipeMatches(
  variant: ModelVariant,
  group: InferenceMemberGpuGroup,
): boolean {
  return (
    (variant.requires.vendor || "nvidia").toLowerCase() ===
      group.vendor.toLowerCase() &&
    (!variant.requires.gpuProduct?.length ||
      variant.requires.gpuProduct.includes(group.product)) &&
    Object.values(group.cardsByNode).filter(
      (cards) => cards >= variant.requires.gpus,
    ).length >= (variant.requires.nodes || 1)
  );
}

export function memberLockedValues(
  binding: MemberConfigBinding,
): Record<string, unknown> {
  return mergeValues(binding.routeOverrides ?? {}, {
    serviceId: binding.release,
    model: { name: binding.serviceModelName },
    modelRoute: { enabled: true },
  });
}

export function memberLockedRequest(
  request: PlanRequest,
  binding: MemberConfigBinding,
  variant: Variant,
  gpuSpecs?: GPUSpec[],
): PlanRequest {
  const edits = parseValues(request.editsYAML || "");
  const overrides = mergeValues(
    request.overrides ?? {},
    parseValues(request.overridesYAML || ""),
  );
  const resource =
    request.gpuResource ||
    memberResources(gpuSpecs, variant.requires.vendor)[0];
  if (!memberRecipeMatches(variant, binding.gpuGroup))
    throw new Error("所选配方与 GPU 组不匹配。");
  if (
    request.gpuResource &&
    !memberResources(gpuSpecs, variant.requires.vendor).includes(
      request.gpuResource,
    )
  )
    throw new Error("GPU 资源必须属于所选 GPU 组的厂商。");
  const locked = mergeValues(
    mergeValues(memberLockedValues(binding), memberTopologyValues(variant)),
    { model: { gpuResource: resource } },
  );
  const reject = (
    expected: Record<string, unknown>,
    actual: Record<string, unknown>,
    prefix = "",
  ) => {
    for (const [key, value] of Object.entries(expected)) {
      if (!Object.hasOwn(actual, key)) continue;
      const path = prefix ? `${prefix}.${key}` : key;
      const supplied = actual[key];
      if (
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        supplied &&
        typeof supplied === "object" &&
        !Array.isArray(supplied)
      ) {
        reject(
          value as Record<string, unknown>,
          supplied as Record<string, unknown>,
          path,
        );
      } else if (JSON.stringify(value) !== JSON.stringify(supplied))
        throw new Error(`${path} 由 Fleet 管理，不能修改。`);
    }
  };
  for (const layer of [overrides, edits]) {
    reject(locked, layer);
    for (const key of [
      "namespace",
      "release",
      "fullnameOverride",
      "nameOverride",
      "gpuProducts",
      "gpuResource",
    ])
      if (Object.hasOwn(layer, key))
        throw new Error(`${key} 由 Fleet 管理，不能修改。`);
    validateMemberGpuValues(layer, binding, gpuSpecs);
  }
  constrainMemberAffinity(overrides, binding, gpuSpecs);
  const finalEdits = mergeValues(edits, locked);
  constrainMemberAffinity(finalEdits, binding, gpuSpecs);
  memberCardCounts(
    mergeValues(mergeValues(variant.values ?? {}, overrides), finalEdits),
    variant,
    binding.gpuGroup,
  );
  return {
    ...request,
    fromRelease: undefined,
    reuseSource: undefined,
    release: binding.release,
    namespace: binding.namespace,
    serviceId: binding.release,
    variant: variant.id,
    gpuProducts: [binding.gpuGroup.product],
    forceGpuProducts: false,
    gpuResource: resource,
    overrides: mergeValues(overrides, locked),
    overridesYAML: undefined,
    editsYAML: valuesYaml(finalEdits),
  };
}

function memberResources(
  gpuSpecs: GPUSpec[] | undefined,
  vendor = "nvidia",
): string[] {
  const configured = vendorResources(gpuSpecs ?? [], vendor);
  return configured.length
    ? configured
    : [VENDOR_RESOURCES[vendor]].filter(Boolean);
}

export function memberTopologyValues(
  variant: Variant,
): Record<string, unknown> {
  const values = variant.values ?? {};
  const pd = getValuePath(values, "pd.enabled") === true;
  const locked: Record<string, unknown> = {
    model: {
      gpus: getValuePath(values, "model.gpus") ?? variant.requires.gpus,
    },
    pd: pd
      ? {
          enabled: true,
          colocate: getValuePath(values, "pd.colocate") ?? false,
          ...Object.fromEntries(
            ["prefill", "decode"].map((role) => [
              role,
              {
                gpus:
                  getValuePath(values, `pd.${role}.gpus`) ??
                  getValuePath(values, "model.gpus") ??
                  variant.requires.gpus,
                replicas: getValuePath(values, `pd.${role}.replicas`) ?? 1,
                size: getValuePath(values, `pd.${role}.size`) ?? 1,
              },
            ]),
          ),
        }
      : { enabled: false },
    lws: { enabled: getValuePath(values, "lws.enabled") === true },
  };
  for (const path of [
    "model.size",
    "lws.size",
    ...(pd
      ? [
          "pd.colocate",
          ...["prefill", "decode"].flatMap((role) =>
            ["gpus", "replicas", "size"].map((key) => `pd.${role}.${key}`),
          ),
        ]
      : []),
  ]) {
    const value = getValuePath(values, path);
    if (value === undefined) continue;
    const parts = path.split(".");
    let target = locked;
    for (const part of parts.slice(0, -1))
      target = (target[part] ??= {}) as Record<string, unknown>;
    target[parts.at(-1)!] = value;
  }
  return locked;
}

const DEFAULT_VENDOR_LABEL_KEYS: Record<string, string> = {
  nvidia: "nvidia.com/gpu.product",
  amd: "amd.com/gpu.device-id",
  ascend: "accelerator/huawei-ascend910",
  cambricon: "cambricon.com/mlu.product",
  hygon: "hygon.com/dcu.product",
};

function constrainMemberAffinity(
  values: Record<string, unknown>,
  binding: MemberConfigBinding,
  gpuSpecs?: GPUSpec[],
  validateOnly = false,
): void {
  const configuredSpec = gpuSpecs?.find(
    (item) => item.vendor === binding.gpuGroup.vendor && item.labelKey,
  );
  const fallbackLabelKey =
    DEFAULT_VENDOR_LABEL_KEYS[binding.gpuGroup.vendor.toLowerCase()];
  const spec: GPUSpec | undefined =
    configuredSpec ??
    (fallbackLabelKey
      ? { vendor: binding.gpuGroup.vendor, resource: binding.gpuGroup.resource ?? "", labelKey: fallbackLabelKey }
      : undefined);
  const productKeys = new Set([
    ...(gpuSpecs?.map((item) => item.labelKey) ?? []),
    ...(fallbackLabelKey ? [fallbackLabelKey] : []),
  ]);
  for (const path of [
    "affinity",
    "pd.prefill.affinityReplace",
    "pd.decode.affinityReplace",
  ]) {
    const affinity = getValuePath(values, path) as
      Record<string, unknown> | undefined;
    if (!affinity) continue;
    const terms = getValuePath(
      affinity,
      "nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms",
    ) as
      | {
          matchExpressions?: {
            key: string;
            operator: string;
            values?: string[];
          }[];
        }[]
      | undefined;
    if (!terms?.length) {
      if (path !== "affinity" && !validateOnly && spec) {
        affinity.nodeAffinity = mergeValues(
          (affinity.nodeAffinity as Record<string, unknown>) ?? {},
          {
            requiredDuringSchedulingIgnoredDuringExecution: {
              nodeSelectorTerms: [
                {
                  matchExpressions: [
                    {
                      key: spec.labelKey,
                      operator: "In",
                      values: [
                        binding.gpuGroup.product,
                        ...(spec.products?.find(
                          (item) => item.product === binding.gpuGroup.product,
                        )?.values ?? []),
                      ],
                    },
                  ],
                },
              ],
            },
          },
        );
      }
      continue;
    }
    for (const term of terms) {
      const constrained = term.matchExpressions?.some(
        (expr) =>
          (PRODUCT_KEY.test(expr.key) || productKeys.has(expr.key)) &&
          expr.operator === "In" &&
          !!expr.values?.length &&
          canonicalizeProducts(expr.values, gpuSpecs).every(
            (product) => product === binding.gpuGroup.product,
          ),
      );
      if (constrained) continue;
      if (validateOnly || !spec)
        throw new Error(
          "节点亲和性的每个可选条件都必须保留所选 GPU 产品约束。",
        );
      (term.matchExpressions ??= []).push({
        key: spec.labelKey,
        operator: "In",
        values: [
          binding.gpuGroup.product,
          ...(spec.products?.find(
            (item) => item.product === binding.gpuGroup.product,
          )?.values ?? []),
        ],
      });
    }
  }
}

function validateMemberGpuValues(
  values: Record<string, unknown>,
  binding: MemberConfigBinding,
  gpuSpecs?: GPUSpec[],
): void {
  const productKeys = new Set(gpuSpecs?.map((spec) => spec.labelKey));
  const walk = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!value || typeof value !== "object") return;
    const map = value as Record<string, unknown>;
    if (
      typeof map.key === "string" &&
      (PRODUCT_KEY.test(map.key) || productKeys.has(map.key))
    ) {
      if (
        map.operator !== "In" ||
        !Array.isArray(map.values) ||
        canonicalizeProducts(map.values as string[], gpuSpecs).some(
          (product) => product !== binding.gpuGroup.product,
        )
      )
        throw new Error("GPU 亲和性必须保持在所选 GPU 产品内。");
    }
    for (const [key, child] of Object.entries(map)) {
      if (
        (PRODUCT_KEY.test(key) || productKeys.has(key)) &&
        typeof child === "string" &&
        canonicalizeProducts([child], gpuSpecs)[0] !== binding.gpuGroup.product
      )
        throw new Error("节点选择器不能切换 GPU 产品。");
      walk(child);
    }
  };
  walk(values);
}

export interface MemberReplicaBudget {
  cardsPerReplica: number;
  pods: { cards: number; count: number; nodesPerGroup?: number }[];
  lws?: boolean;
}

export function memberReplicaBudget(
  values: Record<string, unknown>,
  variant: Variant,
): MemberReplicaBudget {
  const positive = (value: unknown, fallback: number) => {
    const number = Number(value ?? fallback);
    if (!Number.isInteger(number) || number < 1)
      throw new Error("GPU 卡数、节点数与角色副本数必须是正整数。");
    return number;
  };
  const cards = positive(
    getValuePath(values, "model.gpus"),
    variant.requires.gpus,
  );
  const lws = getValuePath(values, "lws.enabled") === true;
  const nodes = positive(
    lws ? getValuePath(values, "lws.size") : getValuePath(values, "model.size"),
    variant.requires.nodes || 1,
  );
  if (getValuePath(values, "pd.enabled") !== true)
    return {
      cardsPerReplica: cards * nodes,
      pods: [{ cards, count: nodes, nodesPerGroup: nodes }],
      lws,
    };
  const roles = ["prefill", "decode"].map((role) => ({
    cards: positive(getValuePath(values, `pd.${role}.gpus`), cards),
    count:
      positive(getValuePath(values, `pd.${role}.replicas`), 1) *
      positive(getValuePath(values, `pd.${role}.size`), 1),
    nodesPerGroup: positive(getValuePath(values, `pd.${role}.size`), 1),
  }));
  const colocate = getValuePath(values, "pd.colocate") === true;
  const pods = colocate
    ? [
        {
          cards: roles.reduce((sum, role) => sum + role.cards * role.count, 0),
          count: 1,
        },
      ]
    : roles;
  return {
    cardsPerReplica: pods.reduce((sum, pod) => sum + pod.cards * pod.count, 0),
    pods,
  };
}

export function memberCardCounts(
  values: Record<string, unknown>,
  variant: Variant,
  group: InferenceMemberGpuGroup,
) {
  const budget = memberReplicaBudget(values, variant);
  const scaling = getValuePath(values, "scaler.enabled") === true;
  if (scaling && getValuePath(values, "pd.enabled") === true)
    throw new Error("PD 配方使用固定拓扑，不能启用自动扩缩容。");
  if (scaling && budget.lws)
    throw new Error("多节点配方使用固定拓扑，不能启用自动扩缩容。");
  const minReplicas = Number(
    getValuePath(
      values,
      scaling
        ? "scaler.minReplicas"
        : budget.lws
          ? "lws.replicas"
          : "replicaCount",
    ) ?? 1,
  );
  const maxReplicas = Number(
    getValuePath(
      values,
      scaling
        ? "scaler.maxReplicas"
        : budget.lws
          ? "lws.replicas"
          : "replicaCount",
    ) ?? minReplicas,
  );
  if (
    !Number.isInteger(minReplicas) ||
    !Number.isInteger(maxReplicas) ||
    minReplicas < 1 ||
    maxReplicas < minReplicas
  )
    throw new Error("副本数必须是正整数，且最小值不能大于最大值。");
  const nodeCards = Object.values(group.cardsByNode).sort((a, b) => b - a);
  if (
    maxReplicas * budget.cardsPerReplica >
    nodeCards.reduce((sum, cards) => sum + cards, 0)
  )
    throw new Error("最大卡数超过所选 GPU 组容量。");
  for (const pod of [...budget.pods].sort((a, b) => b.cards - a.cards)) {
    const nodesPerGroup = pod.nodesPerGroup ?? 1;
    for (
      let instance = 0;
      instance < (pod.count * maxReplicas) / nodesPerGroup;
      instance++
    ) {
      const candidates = nodeCards
        .map((available, index) => ({ available, index }))
        .filter((node) => node.available >= pod.cards)
        .sort((a, b) => a.available - b.available)
        .slice(0, nodesPerGroup);
      if (candidates.length !== nodesPerGroup)
        throw new Error("最大副本拓扑无法放入所选 GPU 组的不同节点。");
      for (const node of candidates) nodeCards[node.index] -= pod.cards;
    }
  }
  const minCards = minReplicas * budget.cardsPerReplica;
  const maxCards = maxReplicas * budget.cardsPerReplica;
  const warnings: string[] = [];
  const free =
    group.freeCards ??
    (group.freeByNode
      ? Object.values(group.freeByNode).reduce((sum, cards) => sum + cards, 0)
      : undefined);
  if (free !== undefined && minCards > free)
    warnings.push(`最小分配需要 ${minCards} 张卡，当前有 ${free} 张空闲卡。`);
  return { minCards, maxCards, minReplicas, maxReplicas, warnings };
}

export function memberFormForCards(
  form: Form,
  minCards: number,
  maxCards: number,
  budget: MemberReplicaBudget,
): Form {
  if (
    !Number.isInteger(minCards) ||
    !Number.isInteger(maxCards) ||
    minCards < 1 ||
    maxCards < minCards ||
    minCards % budget.cardsPerReplica ||
    maxCards % budget.cardsPerReplica
  )
    throw new Error(
      `卡数必须是 ${budget.cardsPerReplica} 的正整数倍，且最小值不能大于最大值。`,
    );
  if (budget.lws && minCards !== maxCards)
    throw new Error("多节点配方使用固定拓扑，最小卡数与最大卡数必须相同。");
  const edits = parseValues(form.edits || "");
  const replicas = minCards / budget.cardsPerReplica;
  const scaler = edits.scaler as Record<string, unknown> | undefined;
  if (scaler) {
    delete scaler.enabled;
    delete scaler.minReplicas;
    delete scaler.maxReplicas;
  }
  delete edits.replicaCount;
  if (budget.lws)
    edits.lws = {
      ...(edits.lws as Record<string, unknown> | undefined),
      replicas,
    };
  return {
    ...form,
    edits: valuesYaml(edits),
    scaler: minCards !== maxCards,
    scalerMin: String(replicas),
    scalerMax: String(maxCards / budget.cardsPerReplica),
    replicaCount: String(replicas),
  };
}

export function validateMemberPlan(
  plan: Plan,
  request: PlanRequest,
  binding: MemberConfigBinding,
  variant: Variant,
  gpuSpecs?: GPUSpec[],
): void {
  if (
    !plan.hash ||
    !plan.layers ||
    plan.release?.name !== binding.release ||
    plan.release?.namespace !== binding.namespace ||
    plan.source?.model !== request.model ||
    plan.source?.variant !== variant.id ||
    (request.version && plan.source.version !== request.version)
  )
    throw new Error("生成的计划属于其他成员、模型或配方。");
  const values = planValues(plan);
  const check = (expected: Record<string, unknown>, prefix = "") => {
    for (const [key, value] of Object.entries(expected)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === "object" && !Array.isArray(value))
        check(value as Record<string, unknown>, path);
      else if (
        JSON.stringify(getValuePath(values, path)) !== JSON.stringify(value)
      )
        throw new Error(`生成的计划改变了由 Fleet 管理的 ${path}。`);
    }
  };
  check(
    mergeValues(memberLockedValues(binding), memberTopologyValues(variant)),
  );
  if (!memberRecipeMatches(variant, binding.gpuGroup))
    throw new Error("计划配方与所选 GPU 组不匹配。");
  const resource = getValuePath(values, "model.gpuResource");
  if (
    resource !== undefined &&
    (!memberResources(gpuSpecs, variant.requires.vendor).includes(
      String(resource),
    ) ||
      (request.gpuResource && resource !== request.gpuResource))
  )
    throw new Error("计划切换了所选 GPU 组的资源类型。");
  validateMemberGpuValues(values, binding, gpuSpecs);
  constrainMemberAffinity(values, binding, gpuSpecs, true);
  memberCardCounts(values, variant, binding.gpuGroup);
}
