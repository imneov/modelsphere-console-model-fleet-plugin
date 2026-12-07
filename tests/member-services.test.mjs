import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith(".ts") && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

const { createApi } = await import("../src/api.ts");
const { loadMemberServices, memberHealth, loadFleetModels, fleetModelKey, fleetServiceName, memberRecipePath } = await import("../src/memberServices.ts");

const prefix = "/api/inference-fleets/targets/east/deploy";
const target = { id: "east", label: "East", swissPrefix: prefix, canDeploy: false, canShutdown: false };
const fleet = (members, creation) => ({
  metadata: { name: "fleet", namespace: "routing" },
  spec: { members: members.map(([name, modelRouteRef]) => ({ name, backend: { modelRouteRef } })) },
  status: { members: [{ name: "engine", path: "/public-route/" }] },
  creation: creation ? { request: { members: creation } } : undefined,
});
const modelRoute = (namespace, name) => ({ ref: { apiVersion: "routing.modelsphere.dev/v1alpha1", kind: "ModelRoute", namespace, name } });

test("recipe links preserve catalog and exact variant identity with encoded model names", () => {
  const path = memberRecipePath({ model: "Qwen/Qwen 3", catalogName: "internal models", variant: "tuned+a/8", version: "1.2.0" });
  const url = new URL(path, "http://localhost");
  assert.equal(url.pathname, "/inferences/catalog/Qwen%2FQwen%203");
  assert.equal(url.searchParams.get("catalog"), "internal models");
  assert.equal(url.searchParams.get("variant"), "tuned+a/8");
  assert.equal(memberRecipePath({ model: "qwen", variant: "baseline" }), "/inferences/catalog/qwen?variant=baseline");
});

test("service names are invocation aliases with the same legacy fallback used by calls", () => {
  assert.equal(fleetServiceName({ metadata: { name: "object-id" }, spec: { modelName: "  customer-chat  " } }), "customer-chat");
  assert.equal(fleetServiceName({ metadata: { name: "object-id" }, spec: { modelName: " " } }), "object-id");
});

test("list models use recipe identities, deduplicate members and share reads across services", async () => {
  const original = fleet([["a", "route"], ["b", "route"]], [
    { name: "a", namespace: "models", release: "engine" }, { name: "b", namespace: "models", release: "engine" },
  ]);
  const fleets = ["public-a", "public-b"].map((alias) => ({ ...original, metadata: { ...original.metadata, uid: alias }, spec: { ...original.spec, modelName: alias } }));
  const calls = { objects: 0, plans: 0, recipes: 0 };
  const signal = new AbortController().signal;
  const api = {
    releaseObjects: async (_ref, requestSignal) => { assert.equal(requestSignal, signal); calls.objects++; return [modelRoute("routing", "route")]; },
    releasePlan: async () => { calls.plans++; return { source: { model: "catalog-qwen", variant: "tuned", version: "1" } }; },
    memberRecipe: async (source) => { calls.recipes++; return { ...source, modelLabel: "Qwen 35B" }; },
    releaseStatus: () => assert.fail("model discovery must not fetch pod health"),
  };
  const results = new Map();
  await loadFleetModels(api, fleets, signal, (key, models) => results.set(key, models));
  for (const item of fleets) assert.deepEqual(results.get(fleetModelKey(item)), { names: ["Qwen 35B"], incomplete: false });
  assert.deepEqual(calls, { objects: 1, plans: 1, recipes: 1 });
});

test("different recipe models remain visible and an unreadable member is marked unknown", async () => {
  const item = fleet([["a", "a"], ["b", "b"], ["c", "c"]], ["a", "b", "c"].map((name) => ({ name, namespace: "models", release: name })));
  item.spec.modelName = "shared-alias";
  const api = {
    releaseObjects: async ({ release }) => [modelRoute("routing", release)],
    releasePlan: async ({ release }) => {
      if (release === "c") throw new Error("plan unavailable");
      return { source: { model: release === "a" ? "Qwen" : "GLM", variant: "base" } };
    },
    memberRecipe: async () => { throw new Error("catalog unavailable"); },
  };
  let result;
  await loadFleetModels(api, [item], new AbortController().signal, (_key, models) => { result = models; });
  assert.deepEqual(result, { names: ["GLM", "Qwen"], incomplete: true });
});

test("model discovery bounds total requests across fleets and cancels queued reads", async () => {
  const fleets = Array.from({ length: 10 }, (_, i) => fleet([[`m${i}`, `r${i}`]], [{ name: `m${i}`, namespace: "models", release: `r${i}` }]));
  let active = 0;
  let peak = 0;
  const step = async (value) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(setImmediate);
    active--;
    return value;
  };
  const api = {
    releaseObjects: ({ release }) => step([modelRoute("routing", release)]),
    releasePlan: () => step({ source: { model: "model", variant: "base" } }),
    memberRecipe: (source) => step(source),
  };
  await loadFleetModels(api, fleets, new AbortController().signal, () => {});
  assert.equal(peak, 4);
  const controller = new AbortController();
  let started = 0;
  await assert.rejects(loadFleetModels({ ...api, releaseObjects: async () => {
    started++;
    controller.abort();
    throw new Error("aborted");
  } }, fleets, controller.signal, () => assert.fail("published after cancellation")), { name: "AbortError" });
  assert.equal(started, 1);
});

test("manual Fleet resolves a paged deployment by its exact cross-namespace ModelRoute", async () => {
  const signal = new AbortController().signal;
  const calls = [];
  const wrong = { namespace: "models", release: "engine", route: "public-route", model: "wrong" };
  const right = { namespace: "serving", release: "engine-blue", route: "public-route", model: "catalog-model" };
  const relative = (path) => `${prefix}${path}`;
  const statuses = { namespace: right.namespace, release: right.release, model: "served-model", ready: 0, total: 2, exists: true, revision: 4 };
  const plan = {
    apiVersion: "plan.swiss/v1", hash: "deployed-plan", release: { namespace: right.namespace, name: right.release },
    source: { model: "catalog-model", variant: "sglang-tp2-h800", version: "1.2.0" },
    chart: { name: "sglang", version: "0.9.37" }, engine: "SGLang", profile: "east",
  };
  const api = createApi(async (path, init) => {
    assert.equal(init.signal, signal);
    calls.push(path);
    switch (path) {
      case relative("/deployments?page=1&perPage=25&catalogRefs=false"):
        return Response.json({ deployments: [wrong], page: 1, perPage: 1, summary: { total: 2 } });
      case relative("/deployments?page=2&perPage=25&catalogRefs=false"):
        return Response.json({ deployments: [right], page: 2, perPage: 1, summary: { total: 2 } });
      case relative("/releases/models/engine/objects"):
        return Response.json({ objects: [modelRoute("other", "route-resource")] });
      case relative("/releases/serving/engine-blue/objects"):
        return Response.json({ objects: [modelRoute("routing", "route-resource")] });
      case relative("/releases/serving/engine-blue/status"):
        return Response.json(statuses);
      case relative("/releases/serving/engine-blue/plan"):
        return Response.json(plan);
      default:
        return Response.json({ error: "unexpected request" }, { status: 404 });
    }
  }, target);

  const found = await loadMemberServices(api, fleet([["engine", "route-resource"]]), signal);
  assert.deepEqual([...found], [["engine", { namespace: right.namespace, release: right.release, deployment: right, status: statuses, recipe: plan.source }]]);
  assert.equal(calls.length, 7);
});

test("member recipe resolves historical hardware and only reports tuning for the deployed version", async () => {
  const signal = new AbortController().signal;
  const model = {
    name: "qwen", displayName: "Qwen 35B",
    variants: ["baseline", "optimized"].map((id) => ({ id, version: "1.2.0", chart: { name: "sglang", version: "0.9" }, requires: { gpus: 8, nodes: 2 } })),
    tuning: [{ baseline: { id: "baseline", version: "1.0.0" }, optimized: { id: "optimized", version: "1.2.0" }, uplift: 24.56 }],
  };
  const api = createApi(async (path, init) => {
    assert.equal(init.signal, signal);
    const url = new URL(path, "http://localhost");
    assert.equal(url.pathname, `${prefix}/catalog/qwen`);
    assert.equal(url.searchParams.get("catalog"), "private");
    assert.equal(url.searchParams.get("variant"), "optimized");
    const historical = url.searchParams.get("version") === "1.1.0";
    return Response.json({ model, schema: "v2", variant: {
      id: "optimized", version: url.searchParams.get("version") || "1.2.0", chart: { name: "sglang", version: "0.9" },
      requires: { vendor: "nvidia", gpuProduct: ["A100"], gpus: historical ? 4 : 8, nodes: historical ? 1 : 2 },
    } });
  }, target);
  const source = { catalogName: "private", model: "qwen", variant: "optimized", version: "1.2.0" };
  const current = await api.memberRecipe(source, signal);
  assert.equal(current.modelLabel, "Qwen 35B");
  assert.equal(current.gpusPerNode * current.nodes, 16);
  assert.equal(current.uplift, 24.56);
  assert.equal(current.optimized, true);
  const old = await api.memberRecipe({ ...source, version: "1.1.0" }, signal);
  assert.equal(old.gpusPerNode * old.nodes, 4);
  assert.equal(old.uplift, undefined);
  assert.equal(old.optimized, true);
  assert.equal((await api.memberRecipe({ ...source, version: undefined }, signal)).uplift, undefined);
});

test("invalid recipe card counts are not presented as a hardware specification", async () => {
  const api = createApi(async () => Response.json({ model: { name: "qwen", variants: [] }, variant: {
    id: "bad", version: "1", chart: { name: "sglang", version: "1" }, requires: { gpus: 0, nodes: 1 },
  } }), target);
  await assert.rejects(api.memberRecipe({ model: "qwen", variant: "bad", version: "1" }), /硬件数量无效/);
});

test("recipe lookup failures preserve instance health and duplicate releases share reads", async () => {
  const signal = new AbortController().signal;
  const status = { namespace: "models", release: "engine", exists: true, revision: 4, ready: 1, total: 1 };
  const calls = { status: 0, plan: 0 };
  const api = {
    releaseObjects: async () => [modelRoute("routing", "route")],
    releaseStatus: async (_ref, options) => {
      assert.equal(options.signal, signal);
      calls.status += 1;
      return status;
    },
    releasePlan: async (_ref, requestSignal) => {
      assert.equal(requestSignal, signal);
      calls.plan += 1;
      throw new Error("plan read forbidden");
    },
  };
  const members = ["a", "b"].map((name) => ({ name, namespace: "models", release: "engine" }));
  const found = await loadMemberServices(api, fleet([["a", "route"], ["b", "route"]], members), signal);
  for (const service of found.values()) {
    assert.equal(memberHealth(service.status).label, "健康");
    assert.equal(service.recipe, undefined);
  }
  assert.deepEqual(calls, { status: 1, plan: 1 });
});

test("verified creation records and manual matches survive unrelated lookup failures", async () => {
  const known = { name: "recorded", namespace: "models", release: "recorded-release" };
  const moved = { name: "moved", namespace: "models", release: "previous-release" };
  const current = { namespace: "models", release: "current-release", revision: 3 };
  const signals = new AbortController().signal;
  const api = {
    listDeployments: async () => ({ deployments: [current], page: 1, perPage: 25, summary: { total: 1 } }),
    releaseObjects: async ({ release }) => {
      if (release === known.release) return [modelRoute("routing", "existing")];
      if (release === moved.release) return [modelRoute("routing", "replaced")];
      if (release === current.release) return [modelRoute("other-routing", "actual")];
      throw new Error("release lookup failed");
    },
    releaseStatus: async ({ namespace, release }) => {
      if (release === current.release) throw new Error("status unavailable");
      return { namespace, release, exists: true, revision: 1 };
    },
  };
  const found = await loadMemberServices(api, fleet([
    ["recorded", "existing"], ["moved", "other-routing/actual"], ["missing", "missing"],
  ], [known, moved]), signals);
  assert.equal(found.get("recorded").status.revision, 1);
  assert.deepEqual(found.get("moved"), { namespace: current.namespace, release: current.release, deployment: current, status: undefined });
  assert.equal(found.has("missing"), false);
});

test("collapse aborts discovery and does not run a fallback", async () => {
  const controller = new AbortController();
  const api = {
    listDeployments: async (_page, signal) => {
      assert.equal(signal, controller.signal);
      controller.abort();
      throw new TypeError("fetch aborted");
    },
    releaseObjects: () => assert.fail("object lookup after abort"),
  };
  await assert.rejects(loadMemberServices(api, fleet([["engine", "route"]]), controller.signal), { name: "AbortError" });
});

test("instance health follows live instance readiness, not Fleet routing state", () => {
  const status = { namespace: "models", release: "engine", exists: true, revision: 1, helmStatus: "deployed" };
  assert.deepEqual(memberHealth({ ...status, ready: 2, total: 2 }), { label: "健康", variant: "success" });
  assert.deepEqual(memberHealth({ ...status, ready: 1, total: 2 }), { label: "部分就绪", variant: "warning" });
  assert.deepEqual(memberHealth({ ...status, ready: 0, total: 2 }), { label: "未就绪", variant: "warning" });
  assert.deepEqual(memberHealth({ ...status, ready: 0, total: 0 }), { label: "无运行实例", variant: "default" });
  assert.deepEqual(memberHealth({ ...status, ready: 0, total: 0, warning: "pod list failed" }), { label: "状态未知", variant: "default" });
  assert.deepEqual(memberHealth(status), { label: "状态未知", variant: "default" });
  assert.deepEqual(memberHealth(), { label: "状态未知", variant: "default" });
  assert.deepEqual(memberHealth(undefined, true), { label: "读取中", variant: "info", animated: true });
});

test("instance lifecycle and failed deployments take precedence over stale readiness", () => {
  const status = { namespace: "models", release: "engine", exists: true, revision: 1, ready: 1, total: 1 };
  assert.equal(memberHealth({ ...status, exists: false }).label, "实例不存在");
  assert.equal(memberHealth({ ...status, helmStatus: "failed" }).label, "部署异常");
  assert.equal(memberHealth({ ...status, llmservice: { operatorPhase: "Failed" } }).label, "部署异常");
  assert.equal(memberHealth({ ...status, helmStatus: "pending-upgrade" }).label, "部署中");
  assert.equal(memberHealth({ ...status, planStatus: { phase: "applying" } }).label, "部署中");
  assert.equal(memberHealth({ ...status, exists: false, planStatus: { phase: "uninstalling" } }).label, "删除中");
});

test("verified missing instances retain their status instead of becoming an unknown association", async () => {
  const ref = { name: "engine", namespace: "models", release: "engine-release" };
  const status = { ...ref, exists: false, revision: 0, ready: 0, total: 0 };
  const api = {
    releaseObjects: async () => [modelRoute("routing", "route")],
    releaseStatus: async () => status,
    listDeployments: () => assert.fail("unexpected fallback"),
  };
  const found = await loadMemberServices(api, fleet([["engine", "route"]], [ref]), new AbortController().signal);
  assert.equal(memberHealth(found.get("engine").status).label, "实例不存在");
});
