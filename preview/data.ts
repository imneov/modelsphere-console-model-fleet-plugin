import {
  createApi, planValues, type ApplyWith, type Fleet, type FleetCreateRequest, type FleetTarget, type FleetDeletionOperation, type ReleaseReference,
  type SwissObject, type SwissPlan, type SwissPlanRequest, type SwissReleaseStatus, type SwissRun, type SwissUpgradeRequest, type Transport,
} from "../src/api";
import { parse as parseYAML } from "yaml";
import { createConsoleModelAccess } from "../src/modelAccess";

const gateway = "https://inference.example.com";
export const fleetNamespace = "llm-route";
const previewParameters = typeof window === "undefined" ? undefined : new URLSearchParams(window.location.search);
const empty = previewParameters?.get("empty") === "1";
const manyGpus = previewParameters?.get("many-gpus") === "1";
const storageKey = `modelsphere.inference-fleets.preview.data.v2${empty ? ".empty" : ""}`;
const fixtureTime = "2026-11-26T00:00:00Z";

function metadata(name: string, generation = 1, creationTimestamp = fixtureTime): Fleet["metadata"] {
  return { name, namespace: fleetNamespace, generation, creationTimestamp, uid: `demo-${name}` };
}

function conditionsReady(generation = 1) {
  return ["GatewaySynced", "PolicyApplied", "Ready"].map((type) => ({
    type, status: "True" as const, observedGeneration: generation,
  }));
}

const h800 = { name: "h800", hardware: { vendor: "nvidia", model: "H800", replicas: 1 }, backend: { modelRouteRef: "qwen-trial-route" } };
const a100 = { name: "a100", hardware: { vendor: "nvidia", model: "A100" }, backend: { modelRouteRef: "models/a100-route" } };

const presets: Fleet[] = [
  {
    metadata: metadata("qwen-trial"),
    spec: { modelName: "qwen3-8b", members: [h800] },
    status: {
      endpoint: `${gateway}/v1`,
      observedGeneration: 1,
      totalCapacity: { readyReplicas: 1, maxConcurrency: 50 },
      conditions: conditionsReady(),
      members: [{ name: "h800", phase: "Ready", readyReplicas: 1, maxConcurrency: 50, effectiveWeight: 100, path: "/qwen-trial", tier: 0 }],
    },
  },
  {
    metadata: metadata("fleet-pending"),
    spec: { members: [a100] },
  },
  {
    metadata: metadata("fleet-updating", 2),
    spec: {
      modelName: "glm-5.3",
      members: [a100, { ...h800, disabled: true, backend: { modelRouteRef: "models/h800-route" } }],
    },
    status: {
      observedGeneration: 1,
      conditions: conditionsReady(),
      totalCapacity: { readyReplicas: 0, maxConcurrency: 0 },
      members: [{ name: "h800", phase: "Disabled", effectiveWeight: 0 }, { name: "a100", phase: "NotFound", readyReplicas: 0 }],
    },
  },
  {
    metadata: metadata("fleet-sync-failed", 2),
    spec: { modelName: "deepseek-v4-flash", members: [a100] },
    status: {
      observedGeneration: 1,
      endpoint: `${gateway}/v1`,
      conditions: [...conditionsReady(), {
        type: "GatewaySynced", status: "False", observedGeneration: 2, reason: "GatewayUpdateFailed", message: "网关未接受最新配置。",
      }],
    },
  },
];

function recipe(id: string, version: string, engine: string, product: string, gpus: number, model: string) {
  return {
    id, version, engine, servedName: model,
    chart: { name: engine.toLowerCase(), version: engine === "SGLang" ? "0.9.37" : "0.9.8" },
    requires: { vendor: "nvidia", gpuProduct: [product], gpus, nodes: 1 },
  };
}

const models = [
  {
    name: "qwen3-8b", displayName: "Qwen3-8B", description: "支持推理和工具调用的通用模型", tags: ["推理", "工具调用"],
    source: { hf: "Qwen/Qwen3-8B" },
    variants: [recipe("sglang-tp2-h800", "1.2.0", "SGLang", "H800", 2, "qwen3-8b"), recipe("vllm-tp1-a100", "1.1.0", "vLLM", "A100", 1, "qwen3-8b")],
  },
  {
    name: "deepseek-v4-flash", displayName: "DeepSeek-V4-Flash", description: "面向推理和长上下文任务的模型", tags: ["推理", "长上下文"],
    variants: [recipe("sglang-tp8-h800", "1.0.0", "SGLang", "H800", 8, "deepseek-v4-flash")],
  },
  {
    name: "glm-5.3", displayName: "GLM-5.3", description: "面向编程和工具调用的通用模型", tags: ["编程", "工具调用"],
    variants: [recipe("sglang-tp8-h800", "1.0.0", "SGLang", "H800", 8, "glm-5.3")],
  },
];

const secondModels = models.slice(0, 2).map((model) => ({
  ...model,
  variants: model.name === "qwen3-8b"
    ? [recipe("sglang-tp2-h100", "1.2.0", "SGLang", "H100", 2, model.name), recipe("vllm-tp1-l40s", "1.1.0", "vLLM", "L40S", 1, model.name)]
    : [recipe("sglang-tp8-h100", "1.0.0", "SGLang", "H100", 8, model.name)],
}));

interface MockSite {
  name: string;
  weightRoot: string;
  models: typeof models;
  nodes: { GPUProduct: string; gpusFree?: number }[];
}

const firstSite: MockSite = {
  name: "cpu-16", weightRoot: "/models", models,
  nodes: [
    ...Array.from({ length: 4 }, () => ({ GPUProduct: "H800", gpusFree: 6 })),
    ...Array.from({ length: 2 }, () => ({ GPUProduct: "A100", gpusFree: 4 })),
    { GPUProduct: "L40S" },
  ],
};

if (manyGpus) {
  const extraProducts = ["H100", "H200", "B200", "A800", "A30", "A10", "L40", "L20", "RTX-4090", "RTX-6000-Ada"];
  firstSite.nodes.push(...extraProducts.map((GPUProduct) => ({ GPUProduct, gpusFree: 8 })));
  models[0].variants.push(...extraProducts.slice(0, 4).map((product) =>
    recipe(`sglang-tp2-${product.toLowerCase()}`, "1.0.0", "SGLang", product, 2, models[0].name)));
}

export const secondSite: MockSite = {
  name: "gpu-west", weightRoot: "/data/west/weights", models: secondModels,
  nodes: [
    ...Array.from({ length: 2 }, () => ({ GPUProduct: "H100", gpusFree: 8 })),
    { GPUProduct: "L40S", gpusFree: 4 },
  ],
};

interface MockRelease {
  plan: SwissPlan;
  status: SwissReleaseStatus;
  objects: SwissObject[];
  history: Record<number, SwissPlan>;
}

const trialReference = { namespace: "models", release: "qwen3-8b-h800" };
const trialVariant = models[0].variants[0];
const trialPlan: SwissPlan = {
  apiVersion: "plan.swiss/v1", hash: "preview-qwen-trial",
  release: { name: trialReference.release, namespace: trialReference.namespace },
  source: { catalogName: "models", model: models[0].name, variant: trialVariant.id, version: trialVariant.version, schema: "v2" },
  chart: trialVariant.chart, engine: trialVariant.engine, profile: firstSite.name,
};
const trialRelease: MockRelease = {
  plan: trialPlan, history: { 2: trialPlan },
  status: { ...trialReference, exists: true, revision: 2, backend: "helm", helmStatus: "deployed", model: models[0].name, route: "/qwen-trial", ready: 1, total: 1 },
  objects: [{
    ref: { namespace: fleetNamespace, name: h800.backend.modelRouteRef, apiVersion: "routing.modelsphere.dev/v1alpha1", kind: "ModelRoute" },
    live: { spec: { nginx: { route: "/qwen-trial", outputConfigMap: "llm-route/openresty" } } },
  }],
};

export interface MockState {
  fleets: Fleet[];
  plans: Record<string, SwissPlan>;
  releases: Record<string, MockRelease>;
  runs: SwissRun[];
  pending: Record<string, number>;
  hasStore: boolean;
  configRevision: number;
  deletions?: Record<string, FleetDeletionOperation>;
  namespaces?: Record<string, { operationId?: string; uid: string }>;
}

export function newMockState(fleets: Fleet[] = presets): MockState {
  const state = { fleets: structuredClone(fleets), plans: {}, releases: {}, runs: [], pending: {}, hasStore: true, configRevision: 1 };
  if (previewParameters?.get("managed") === "1") {
    const fleet = state.fleets.find((item) => item.metadata.name === "qwen-trial");
    if (fleet) fleet.creation = { request: { name: "qwen-trial", modelName: "qwen3-8b", members: [{ name: "h800", ...trialReference }] } };
  }
  return seedTrialRelease(state);
}

const json = (body: unknown, status = 200, headers?: HeadersInit) => Response.json(body, { status, headers });
const error = (status: number, text: string, code?: string, member?: string) => json({ error: text, code, member }, status);
const keyOf = ({ namespace, release }: ReleaseReference) => `${namespace}/${release}`;

function seedTrialRelease(state: MockState) {
  if (state.fleets.some(({ metadata }) => metadata.uid === "demo-qwen-trial")) {
    state.releases[keyOf(trialReference)] ??= structuredClone(trialRelease);
  }
  return state;
}

function advanceShutdown(state: MockState, fleet: Fleet) {
  const operation = fleet.shutdown;
  if (!operation || operation.phase === "blocked" || operation.phase === "completed") return false;
  operation.updatedAt = new Date().toISOString();
  if (operation.phase === "pending") {
    operation.phase = "withdrawing";
  } else if (operation.phase === "withdrawing") {
    if (fleet.spec.members.some(({ disabled }) => !disabled)) fleet.metadata.generation++;
    const observedGeneration = fleet.metadata.generation;
    for (const member of fleet.spec.members) member.disabled = true;
    delete state.pending[fleet.metadata.name];
    fleet.status = {
      observedGeneration,
      conditions: [{ type: "GatewaySynced", status: "True", reason: "AllMembersDisabled", observedGeneration }],
      totalCapacity: { readyReplicas: 0, maxConcurrency: 0 },
      members: fleet.spec.members.map(({ name }) => ({ name, phase: "Disabled" })),
    };
    operation.gateway.state = "withdrawn";
    operation.phase = "scaling";
    for (const member of operation.members) member.phase = "scaling";
  } else if (operation.phase === "scaling") {
    let blocked = false;
    for (const member of operation.members) {
      const release = state.releases[keyOf(member)];
      if (!release) {
        member.phase = "blocked";
        member.error = "无法读取成员部署。";
        blocked = true;
        continue;
      }
      release.status.total = 0;
      release.status.ready = 0;
      member.phase = "verifying";
      member.engine = { deployment: member.release, desired: 0, pods: 0 };
      member.cart = { deployment: `${member.release}-cart`, desired: 0, pods: 0 };
    }
    operation.phase = blocked ? "blocked" : "verifying";
  } else {
    operation.phase = "completed";
    operation.completedAt = operation.updatedAt;
    for (const member of operation.members) member.phase = "stopped";
  }
  return true;
}

const fleetPath = "/api/inference-fleets";
const fleetOAPIPrefix = "/oapis/inference-fleets.modelsphere.dev/v1alpha1";
const legacyDiscoveryPath = `${fleetPath}/targets`;
const discoveryPath = `${fleetOAPIPrefix}/fleet-targets`;
const fleetResources = ["model-fleets", "modelfleets"];

function mockPathParts(path: string) {
  const parts = path.split("/").slice(1).map(decodeURIComponent);
  if (!path.startsWith(`${fleetOAPIPrefix}/`)) return parts;
  const [, , , resource, namespace, namespaceResource, name, ...subresources] = parts;
  const fleet = ["api", "inference-fleets"];
  if (parts.length === 4) {
    switch (resource) {
      case "model-fleets":
      case "modelfleets": return fleet;
      case "model-fleet-name-checks":
      case "modelfleetnamechecks": return [...fleet, "validate-name"];
      case "model-fleet-namespace-preparations":
      case "modelfleet-namespace-preparations":
      case "modelfleetnamespacepreparations": return [...fleet, "prepare-namespace"];
    }
  }
  if (resource === "namespaces" && namespace && fleetResources.includes(namespaceResource) && name) {
    return [...fleet, namespace, name, ...subresources];
  }
  return parts;
}

export function mockTransport(
  read: () => MockState, save: (state: MockState) => void,
  options: { readOnly?: boolean; delay?: number; sessionExpired?: boolean; swissDenied?: boolean; swissReadOnly?: boolean; site?: MockSite } = {},
): Transport {
  const site = options.site ?? firstSite;
  const models = site.models;
  return async (path, init) => {
    if (options.delay) await new Promise<void>((resolve) => setTimeout(resolve, options.delay));
    init?.signal?.throwIfAborted();
    const state = read();
    const url = new URL(path, "http://localhost");
    const parts = mockPathParts(url.pathname);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const method = init?.method ?? "GET";
    if (parts[0] === "api" && options.sessionExpired) return error(401, "Login required");

    if (parts[0] === "api" && parts[1] === "inference-fleets") {
      const collection = parts.length === 2 || (parts.length === 3 && parts[2] === "");
      if (parts.length === 3 && ["validate-name", "prepare-namespace"].includes(parts[2]) && method === "POST") {
        if (options.readOnly) return error(403, "没有创建成员部署的权限", "Forbidden");
        if (!/^[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(body.name) || body.name.length > 50
          || ["default", "llm-route", fleetNamespace].includes(body.name) || body.name.startsWith("kube-")) return error(400, "服务名称不合法或为保留名称", "InvalidRequest");
        const appendBlocked = (target?: Fleet) => {
          if (!target) return undefined;
          if (target.deletion) return error(409, "模型服务正在删除", "FleetDeleting");
          if (target.startup && target.startup.phase !== "completed") return error(409, "模型服务正在开机", "FleetStartupInProgress");
          if (target.shutdown && target.startup?.phase !== "completed") {
            return target.shutdown.phase === "completed"
              ? error(409, "模型服务已关闭", "FleetStopped")
              : error(409, "模型服务正在关机", "FleetShuttingDown");
          }
          if (target.spec.members.length > 0 && target.spec.members.every(({ disabled }) => disabled)) {
            return error(409, "模型服务已关闭", "FleetStopped");
          }
          return undefined;
        };
        const fleet = state.fleets.find((fleet) => fleet.metadata.name === body.name);
        if (parts[2] === "validate-name") {
          const blocked = appendBlocked(fleet);
          if (blocked) return blocked;
          if (fleet) {
            if (fleet.spec.members.length >= 32) return error(409, "成员数量已达上限", "FleetMemberLimitReached");
            const memberNames = fleet.spec.members.map(({ name }) => name);
            const releaseNames = fleet.creation?.request.members.map(({ release }) => release) ?? [];
            const indices = [...memberNames.map((name) => /^member-(\d+)$/.exec(name)?.[1]),
              ...releaseNames.map((name) => name.startsWith(`${body.name}-`) ? name.slice(body.name.length + 1) : undefined)]
              .filter((value): value is string => value !== undefined && /^\d+$/.test(value)).map(Number);
            return json({ name: body.name, mode: "append", namespaceExists: true, nextMemberIndex: Math.max(0, ...indices) + 1,
              existingFleet: { name: fleet.metadata.name, namespace: fleet.metadata.namespace, uid: fleet.metadata.uid,
                modelName: fleet.spec.modelName ?? fleet.creation?.request.modelName ?? fleet.metadata.name,
                memberCount: memberNames.length, memberNames, releaseNames } });
          }
          if (state.fleets.some((item) => item.spec.modelName === body.name)) return error(409, "服务名称已存在", "FleetAlreadyExists");
          const namespace = state.namespaces?.[body.name];
          if (namespace?.operationId) return error(409, "同名命名空间属于另一个创建操作", "NamespaceConflict");
          return json({ name: body.name, mode: "create", namespaceExists: namespace !== undefined, nextMemberIndex: 1 });
        }
        if (body.appendToFleet === true) {
          if (!fleet) return error(409, "模型服务已变化", "FleetChanged");
          const blocked = appendBlocked(fleet);
          if (blocked) return blocked;
          return json({ namespace: body.name, reused: true });
        }
        if (fleet?.deletion) return error(409, "模型服务正在删除", "FleetDeleting");
        if (fleet) return error(409, "服务名称已存在", "FleetAlreadyExists");
      }
      if (parts.length === 3 && parts[2] === "prepare-namespace" && method === "POST") {
        if (options.readOnly) return error(403, "没有创建成员部署的权限", "Forbidden");
        state.namespaces ??= {};
        const ns = state.namespaces[body.name] ??= { operationId: body.operationId, uid: crypto.randomUUID() };
        if (!ns.operationId) return json({ namespace: body.name, reused: true });
        if (ns.operationId !== body.operationId) return error(409, "成员命名空间属于另一个创建操作", "NamespaceConflict");
        save(state);
        return json({ namespace: body.name, ...(ns.operationId && { managedNamespaceUID: ns.uid }) });
      }
      if (collection && method === "GET") {
        for (const fleet of state.fleets) {
          if (advanceShutdown(state, fleet)) save(state);
          const readyAt = state.pending[fleet.metadata.name];
          if (readyAt === undefined || Date.now() < readyAt) continue;
          fleet.status = {
            endpoint: `${gateway}/v1`, observedGeneration: fleet.metadata.generation, conditions: conditionsReady(fleet.metadata.generation),
            totalCapacity: {
              readyReplicas: fleet.spec.members.reduce((sum, member) => sum + (member.hardware.replicas ?? 1), 0),
              maxConcurrency: fleet.spec.members.length * 50,
            },
            members: fleet.spec.members.map((member) => ({
              name: member.name, phase: "Ready", readyReplicas: member.hardware.replicas ?? 1,
              effectiveWeight: 100, maxConcurrency: 50,
            })),
          };
          delete state.pending[fleet.metadata.name];
          save(state);
        }
        return json({ namespace: fleetNamespace, items: state.fleets });
      }
      if (parts.length === 4 && method === "GET") {
        const fleet = state.fleets.find(({ metadata }) => parts[2] === metadata.namespace && parts[3] === metadata.name);
        return fleet ? json(fleet) : error(404, "Fleet 不存在", "FleetNotFound");
      }
      if (parts.length === 5 && parts[4] === "deletion" && (method === "GET" || method === "DELETE")) {
        const fleet = state.fleets.find(({ metadata }) => parts[2] === metadata.namespace && parts[3] === metadata.name);
        state.deletions ??= {};
        if (method === "GET") {
          const operation = state.deletions[url.searchParams.get("uid") ?? ""];
          if (!operation) return error(404, "删除记录不存在", "FleetDeletionNotFound");
          if (fleet && fleet.metadata.uid === operation.fleetUID && operation.phase !== "completed" && operation.phase !== "blocked") {
            const phases: FleetDeletionOperation["phase"][] = ["pending", "withdrawing", "draining", "uninstalling"];
            if (fleet.creation?.managedNamespaceUID) phases.push("cleaning-namespace");
            phases.push("deleting-fleet", "completed");
            operation.phase = phases[phases.indexOf(operation.phase) + 1] ?? "completed";
            operation.updatedAt = new Date().toISOString();
            fleet.deletion = operation;
            if (!["pending", "withdrawing"].includes(operation.phase)) operation.gateway.state = "withdrawn";
            if (operation.phase === "uninstalling") operation.members.forEach((member) => { member.phase = "uninstalling"; });
            if (operation.phase === "cleaning-namespace" || operation.phase === "deleting-fleet") {
              operation.members.forEach((member) => { member.phase = "stopped"; delete state.releases[keyOf(member)]; });
            }
            if (operation.phase === "deleting-fleet" && fleet.creation?.managedNamespaceUID) {
              const name = fleet.metadata.name;
              const ns = state.namespaces?.[name];
              if (state.namespaces && ns && ns.uid === fleet.creation.managedNamespaceUID && ns.operationId === fleet.creation.operationId &&
                !Object.values(state.releases).some(({ status }) => status.namespace === name)) {
                delete state.namespaces[name];
                operation.message = `已回收成员命名空间 ${name}。`;
              } else operation.message = `成员命名空间 ${name} 已保留。`;
            }
            if (operation.phase === "completed") {
              operation.completedAt = operation.updatedAt;
              state.fleets = state.fleets.filter((item) => item.metadata.uid !== operation.fleetUID);
            }
            save(state);
          }
          return json(operation);
        }
        if (options.readOnly) return error(403, "没有删除权限", "Forbidden");
        if (!fleet) return error(404, "服务不存在", "FleetNotFound");
        if (!fleet.creation) return error(409, "无法确认成员归属", "FleetNotManaged");
        if (body.uid !== fleet.metadata.uid || body.generation !== fleet.metadata.generation || body.confirmName !== fleet.metadata.name) return error(409, "服务或确认名称不匹配", "FleetStateConflict");
        const previous = state.deletions[fleet.metadata.uid];
        if (previous) return json(previous, 202);
        fleet.deletion = {
          id: `${fleet.metadata.uid}-deletion`, fleetUID: fleet.metadata.uid, phase: "pending", updatedAt: new Date().toISOString(), gateway: { state: "pending" },
          members: fleet.creation.request.members.map((member) => ({ ...member, phase: "pending" })),
        };
        state.deletions[fleet.metadata.uid] = fleet.deletion;
        save(state);
        return json(fleet.deletion, 202);
      }
      if (parts.length === 5 && parts[4] === "shutdown" && (method === "GET" || method === "PATCH")) {
        const fleet = state.fleets.find(({ metadata }) => parts[2] === metadata.namespace && parts[3] === metadata.name);
        if (!fleet) return error(404, "Fleet 不存在", "FleetNotFound");
        if (method === "GET") {
          if (advanceShutdown(state, fleet)) save(state);
          return fleet.shutdown ? json(fleet.shutdown) : error(404, "关机记录不存在", "ShutdownNotFound");
        }
        if (options.readOnly) return error(403, "没有关机权限", "Forbidden");
        if (!fleet.creation) return error(409, "Fleet 缺少成员部署记录", "FleetNotManaged");
        if (body.uid !== fleet.metadata.uid || body.generation !== fleet.metadata.generation) return error(409, "Fleet 已变更", "FleetStateConflict");
        const previous = fleet.shutdown;
        if (previous?.phase === "blocked") {
          previous.phase = "pending";
          previous.updatedAt = new Date().toISOString();
          delete previous.message;
          save(state);
          return json(previous, 202);
        }
        if (previous) return json(previous);
        fleet.shutdown = {
          id: `${fleet.metadata.uid}-shutdown`, fleetUID: fleet.metadata.uid, phase: "pending",
          updatedAt: new Date().toISOString(), gateway: { state: "pending" },
          members: fleet.creation.request.members.map((member) => ({ ...member, phase: "pending" })),
        };
        save(state);
        return json(fleet.shutdown, 202);
      }
      const appendMembers = parts.length === 5 && parts[4] === "members" && method === "POST";
      if ((collection && method === "POST") || appendMembers) {
        if (options.readOnly) return error(403, "没有创建 Fleet 的权限", "Forbidden");
        const request = body as FleetCreateRequest & { expectedUid?: string };
        const existing = appendMembers ? state.fleets.find((fleet) => fleet.metadata.namespace === parts[2] && fleet.metadata.name === parts[3]) : undefined;
        if (appendMembers) {
          if (!existing) return error(404, "模型服务不存在", "FleetNotFound");
          if (request.expectedUid && existing.metadata.uid !== request.expectedUid) return error(409, "模型服务已变化", "FleetChanged");
          if (existing.deletion) return error(409, "模型服务正在删除", "FleetDeleting");
          if (existing.startup && existing.startup.phase !== "completed") return error(409, "模型服务正在开机", "FleetStartupInProgress");
          if (existing.shutdown && existing.startup?.phase !== "completed") {
            return existing.shutdown.phase === "completed"
              ? error(409, "模型服务已关闭", "FleetStopped")
              : error(409, "模型服务正在关机", "FleetShuttingDown");
          }
          if (existing.spec.members.length > 0 && existing.spec.members.every(({ disabled }) => disabled)) {
            return error(409, "模型服务已关闭", "FleetStopped");
          }
          if (existing.spec.modelName !== request.modelName) return error(409, "模型服务已变化", "FleetChanged");
          if (!request.operationId) return error(400, "缺少操作标识", "InvalidRequest");
          const recorded = existing.creation?.appends?.find(({ operationId }) => operationId === request.operationId);
          if (recorded) return JSON.stringify(recorded.members) === JSON.stringify(request.members)
            ? json(existing) : error(409, "添加操作记录不一致", "OperationConflict");
          if (existing.spec.members.length + request.members.length > 32) return error(409, "成员数量已达上限", "FleetMemberLimitReached");
          if (request.members.some((member) => existing.spec.members.some(({ name }) => name === member.name)
              || existing.creation?.request.members.some(({ namespace, release }) => namespace === member.namespace && release === member.release))) {
            return error(409, "成员已存在", "MemberAlreadyExists");
          }
        } else {
          if (state.fleets.some((fleet) => fleet.metadata.name === request.name)) return error(409, "同名 Fleet 已存在", "FleetAlreadyExists");
          if (state.fleets.some((fleet) => fleet.spec.modelName === request.modelName)) return error(409, "模型名已被其他 Fleet 使用", "ModelNameConflict");
        }
        const members: Fleet["spec"]["members"] = [];
        for (const member of request.members) {
          const release = state.releases[keyOf(member)];
          if (!release || release.status.helmStatus !== "deployed") return error(409, "成员尚未安装", "MemberNotReady", member.name);
          if (release.status.model !== request.modelName) return error(422, "成员模型名不匹配", "ModelNameMismatch", member.name);
          const route = release.objects.find((object) => object.ref.kind === "ModelRoute" && object.live);
          if (!route) return error(409, "ModelRoute 尚未生成", "MemberRoutePending", member.name);
          const values = planValues(release.plan);
          const model = values.model as { gpuProduct: string };
          members.push({
            name: member.name,
            hardware: { vendor: "nvidia", model: model.gpuProduct, ...(typeof values.replicaCount === "number" && { replicas: values.replicaCount }) },
            backend: { modelRouteRef: route.ref.namespace === fleetNamespace ? route.ref.name : `${route.ref.namespace}/${route.ref.name}` },
          });
        }
        if (existing) {
          existing.spec.members.push(...members);
          existing.metadata.generation++;
          existing.creation ??= { request: { name: existing.metadata.name, modelName: request.modelName, members: [] } };
          existing.creation.request.members.push(...request.members);
          (existing.creation.appends ??= []).push({ operationId: request.operationId!, members: structuredClone(request.members) });
          state.pending[existing.metadata.name] = Date.now() + 1800;
          save(state);
          return json(existing);
        }
        const { operationId, managedNamespaceUID, ...original } = request;
        const fleet: Fleet = {
          metadata: metadata(request.name, 1, new Date().toISOString()),
          spec: { modelName: request.modelName, members }, creation: { operationId, managedNamespaceUID, request: original },
        };
        state.fleets.unshift(fleet);
        state.pending[request.name] = Date.now() + 1800;
        save(state);
        const fleetResource = url.pathname.slice(fleetOAPIPrefix.length + 1);
        const location = url.pathname.startsWith(`${fleetOAPIPrefix}/`) && fleetResources.includes(fleetResource)
          ? `${fleetOAPIPrefix}/namespaces/${fleetNamespace}/${fleetResource}/${request.name}`
          : `${fleetPath}/${fleetNamespace}/${request.name}`;
        return json(fleet, 201, { Location: location });
      }
    }

    if (parts[0] !== "api" || parts[1] !== "deploy") return error(404, "路径不存在");
    if (options.swissDenied || (options.swissReadOnly && method === "POST")) return error(403, "没有 Swiss backend 权限");
    switch (parts[2]) {
      case "cluster":
        return json({ name: site.name, namespace: "models", allowDeploy: true, catalogs: [{ name: "models" }] });
      case "profile":
        return json({ profile: { name: site.name, namespace: "models", route: { gateway }, nodes: { gpus: [{ vendor: "nvidia", resource: "nvidia.com/gpu" }] } } });
      case "nodes":
        return json({
          cluster: site.name,
          nodes: site.nodes.map((node) => ({ ...node, GPUResource: "nvidia.com/gpu", GPUs: 8, Ready: true, Schedulable: true })),
        });
      case "deployments": {
        const page = Number(url.searchParams.get("page")) || 1;
        const perPage = Number(url.searchParams.get("perPage")) || 25;
        const releases = Object.values(state.releases);
        const deployments = releases.slice((page - 1) * perPage, page * perPage).map(({ status, plan }) => ({
          release: status.release, namespace: status.namespace, model: status.model, route: status.route,
          revision: status.revision, status: status.helmStatus, backend: status.backend,
          chart: `${plan.chart.name}-${plan.chart.version}`, variant: plan.source.variant, version: plan.source.version,
        }));
        return json({ cluster: site.name, catalogRef: "preview", deployments, page, perPage, summary: { total: releases.length, catalogBehind: 0 } });
      }
      case "catalog": {
        if (!parts[3]) return json({ name: "models", ref: "preview", schema: "v2", models });
        const model = models.find(({ name }) => name === parts[3]);
        const variant = model?.variants.find(({ id }) => id === url.searchParams.get("variant"));
        if (!model || !variant) return error(404, "配方不存在");
        const historical = variant.version.replace(/\.\d+$/, ".0") === variant.version
          ? variant.version.replace(/\.\d+$/, ".1")
          : variant.version.replace(/\.\d+$/, ".0");
        const history = [variant.version, historical];
        if (parts[4] === "history") {
          return json({ ref: "preview", schema: "v2", model: model.name, variant: variant.id,
            revisions: history.map((version) => ({ version, digest: `preview-${variant.id}-${version}`, current: version === variant.version })) });
        }
        const version = url.searchParams.get("version") ?? variant.version;
        if (!history.includes(version)) return error(404, "配方版本不存在");
        return json({ model, schema: "v2", variant: { ...variant, version }, localPath: `${site.weightRoot}/${model.name}` });
      }
      case "plans": {
        if (!state.hasStore) return error(503, "Swiss 计划库暂不可用");
        const request = body as SwissPlanRequest | SwissUpgradeRequest;
        if ("fromRelease" in request) {
          const release = state.releases[keyOf({ namespace: request.namespace, release: request.fromRelease })];
          if (!release) return error(404, "没有现有部署计划");
          const hash = `preview-upgrade-${release.plan.hash}-${JSON.stringify(request)}`;
          const plan: SwissPlan = {
            ...release.plan,
            hash,
            layers: {
              ...release.plan.layers,
              form: request.overrides,
              ...(request.editsYAML && { edit: parseYAML(request.editsYAML) }),
            },
          };
          state.plans[hash] = plan;
          save(state);
          return json(plan);
        }
        const variant = models.find(({ name }) => name === request.model)?.variants.find(({ id }) => id === request.variant);
        if (!variant) return error(400, "配方不存在");
        const version = request.version || variant.version;
        const hash = `preview-${[request.namespace, request.release, variant.id, version, state.configRevision,
          JSON.stringify([request.overrides, request.gpuProducts, request.localPath, request.editsYAML])].join("-")}`;
        const plan: SwissPlan = {
          apiVersion: "plan.swiss/v1", hash, release: { name: request.release, namespace: request.namespace },
          source: { catalogName: "models", model: request.model, variant: variant.id, version, schema: "v2", digest: `preview-${variant.id}-${version}` },
          chart: { ...variant.chart, version: request.chartVersion ?? variant.chart.version },
          engine: variant.engine, profile: site.name,
          layers: {
            catalog: { model: { name: variant.servedName } },
            site: { schedulingProfile: state.configRevision },
            derived: { model: { gpuProduct: request.gpuProducts[0], localPath: request.localPath || `${site.weightRoot}/${request.model}` } },
            form: request.overrides,
            ...(request.editsYAML && { edit: parseYAML(request.editsYAML) }),
          },
        };
        state.plans[hash] = plan;
        save(state);
        return json(plan);
      }
      case "diff": {
        const plan = state.plans[body.planHash];
        if (!plan) return error(400, "部署计划不存在");
        const release = state.releases[keyOf({ namespace: plan.release.namespace, release: plan.release.name })];
        return json({
          planHash: plan.hash, changed: true, revision: release?.status.revision ?? 0, exists: Boolean(release?.status.revision),
          output: `+ release: ${plan.release.name}\n+ namespace: ${plan.release.namespace}\n+ configRevision: ${plan.layers?.site.schedulingProfile}\n+ values: ${JSON.stringify(planValues(plan))}`,
        });
      }
      case "install":
      case "apply": {
        if (!state.hasStore) return error(503, "Swiss 计划库暂不可用");
        const plan = state.plans[body.planHash];
        if (!plan) return error(404, "部署计划不存在");
        const ref = { namespace: plan.release.namespace, release: plan.release.name };
        const key = keyOf(ref);
        const previous = state.releases[key];
        const action = parts[2];
        if (action === "install" ? Boolean(previous?.status.revision) : !previous || previous.status.revision !== body.expectRevision) {
          return error(409, "release 已存在或 revision 已变化");
        }
        const note = body.note as string;
        const backend = body.applyWith as ApplyWith;
        const revision = (previous?.status.revision ?? 0) + 1;
        const values = planValues(plan);
        const modelName = (values.model as { name: string }).name;
        const route = `${ref.release}-route`;
        const total = typeof values.replicaCount === "number" ? values.replicaCount : 1;
        const timestamp = new Date().toISOString();
        state.releases[key] = {
          plan, history: { ...previous?.history, [revision]: plan },
          status: { ...ref, exists: true, revision, backend, helmStatus: "deployed", model: modelName, route,
            ready: total, total,
            planStatus: { phase: "applied", action, note, revision } },
          objects: [{ ref: { namespace: ref.namespace, name: route, apiVersion: "routing.modelsphere.dev/v1alpha1", kind: "ModelRoute" },
            live: { spec: { nginx: { route, outputConfigMap: "llm-route/openresty" } } } }],
        };
        state.runs.unshift({ ...ref, id: state.runs.length + 1, action, planHash: plan.hash, note, changed: true, revision, startedAt: timestamp, endedAt: timestamp });
        save(state);
        return json({ planHash: plan.hash, release: ref.release, revision, output: "ok", status: "applied" });
      }
      case "releases": {
        const ref = { namespace: parts[3], release: parts[4] };
        const found = state.releases[keyOf(ref)];
        switch (parts[5]) {
          case "status": {
            const status = found?.status ?? { ...ref, exists: false, revision: 0 };
            if (url.searchParams.get("includeCart") !== "true") return json(status);
            const cart = found ? planValues(found.plan).cart as { enabled?: boolean; replicas?: number } | undefined : undefined;
            return json({ ...status, cartPods: found && cart?.enabled !== false ? cart?.replicas ?? 2 : 0 });
          }
          case "plan": return found ? json(found.plan) : error(404, "没有当前计划");
          case "objects": return json({ objects: found?.objects ?? [] });
          case "revisions": {
            if (parts[6]) {
              const plan = found?.history[Number(parts[6])];
              return plan ? json(plan) : error(404, "没有历史计划");
            }
            return json({ ...ref, revisions: Object.keys(found?.history ?? {}).map((revision) => ({ revision: Number(revision) })) });
          }
        }
        break;
      }
      case "runs":
        return json({ hasStore: state.hasStore, runs: state.hasStore ? state.runs.filter((run) =>
          run.namespace === url.searchParams.get("namespace") && run.release === url.searchParams.get("release")) : [] });
    }
    return error(404, "路径不存在");
  };
}

function mockFleetTarget({ id, label, canDeploy, canShutdown, consoleAccessSite }: Omit<FleetTarget, "swissPrefix">): FleetTarget {
  return { id, label, canDeploy, canShutdown, canDelete: canDeploy, consoleAccessSite, swissPrefix: `${legacyDiscoveryPath}/${id}/deploy` };
}

export function mockTargetsTransport(
  targets: (Omit<FleetTarget, "swissPrefix"> & { transport: Transport })[],
  defaultTarget: string,
  sessionExpired = false,
): Transport {
  const items = targets.map(mockFleetTarget);
  const byId = new Map(targets.map((target) => [target.id, target.transport]));
  return (path, init) => {
    const url = new URL(path, "http://localhost");
    if (sessionExpired) return Promise.resolve(error(401, "Login required"));
    if ([discoveryPath, `${fleetOAPIPrefix}/fleettargets`, legacyDiscoveryPath].includes(url.pathname)) {
      return Promise.resolve(json({ defaultTarget, items }));
    }
    if (url.pathname.startsWith("/api/deploy/")) return byId.get(defaultTarget)!(path, init);
    const selectedSwiss = items.find(({ swissPrefix }) => url.pathname.startsWith(`${swissPrefix}/`));
    if (selectedSwiss) return byId.get(selectedSwiss.id)!(`/api/deploy${url.pathname.slice(selectedSwiss.swissPrefix.length)}${url.search}`, init);
    if (url.pathname === fleetPath || url.pathname.startsWith(`${fleetPath}/`) || url.pathname.startsWith(`${fleetOAPIPrefix}/`)) {
      const transport = byId.get(url.searchParams.get("target") ?? defaultTarget);
      return transport ? transport(url.pathname, init) : Promise.resolve(error(404, "目标集群不存在", "TargetNotFound"));
    }
    return Promise.resolve(error(404, "路径不存在"));
  };
}

const readOnly = previewParameters?.get("readonly") === "1";
const swissDenied = previewParameters?.get("swissDenied") === "1";
export const demoCanCreate = !readOnly;

function demoTransport(key: string, site: MockSite, seed?: Fleet[]) {
  return mockTransport(() => {
    const stored = localStorage.getItem(key);
    return stored ? seedTrialRelease(JSON.parse(stored) as MockState) : newMockState(empty ? [] : seed);
  }, (state) => localStorage.setItem(key, JSON.stringify(state)), { site, delay: 170, readOnly, swissDenied });
}

const invocation = previewParameters?.get("invocation");
const invocationEnabled = ["default", "none", "retry"].some((scenario) => scenario === invocation);
const invocationSite = "preview";
const demoClusters = [
  { id: "cpu-16", label: "cpu-16", canDeploy: true, canShutdown: true,
    consoleAccessSite: invocationEnabled ? invocationSite : undefined,
    transport: demoTransport(storageKey, firstSite) },
  { id: "gpu-west", label: "gpu-west", canDeploy: true, canShutdown: true,
    transport: demoTransport(`${storageKey}.gpu-west`, secondSite, []) },
];
export const demoTargets = demoClusters.map(mockFleetTarget);
const demoTransportForTarget = mockTargetsTransport(demoClusters, "cpu-16", previewParameters?.get("auth") === "session");
export const demoApi = createApi(demoTransportForTarget);

let invocationRequests = 0;
const invocationApi = createConsoleModelAccess(async (path, init) => {
  const url = new URL(path, "http://localhost");
  if (url.pathname !== "/oapis/router.modelsphere.dev/v1alpha1/me/model-access" || init?.method !== "GET" ||
    url.searchParams.get("site") !== invocationSite) return error(404, "调用站点不存在");
  if (invocation === "retry" && invocationRequests++ === 0) return error(503, "调用信息暂不可用。");
  const fleetUID = url.searchParams.get("fleetUID");
  const fleet = presets.find(({ metadata }) => metadata.uid === fleetUID);
  if (!fleet) return error(404, "模型池不存在");
  return json({
    defaultName: fleet.spec.modelName || fleet.metadata.name,
    keys: invocation === "none" ? [] : [{ id: "preview-key", name: "演示 Key", masked: "ms_demo***" }],
    baseURL: "https://console.example.com/v1",
    apiKeysPath: "/router/api-keys",
  });
});
export const demoInvocationHost = invocationEnabled ? { api: invocationApi, account: "preview-user" } : undefined;
