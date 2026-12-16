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

const { createApi, createConsoleApi } = await import("../src/api.ts");
const { loadSingleBackend, bindSingleBackend, resolveTargetApi } = await import("../src/singleBackend.ts");
const { mockTargetsTransport, mockTransport, newMockState, secondSite } = await import("../preview/data.ts");

const target = (id, overrides = {}) => ({
  id, label: id, swissPrefix: `/api/inference-fleets/targets/${id}/deploy`,
  canDeploy: true, canShutdown: true, canDelete: true, ...overrides,
});

test("single backend uses the default Fleet scope and console Swiss prefix even with additional targets", async () => {
  const calls = [];
  const state = newMockState([]);
  const transport = mockTargetsTransport([
    { ...target("default"), transport: mockTransport(() => state) },
    { ...target("other"), transport: mockTransport(() => newMockState([]), undefined, { site: secondSite }) },
  ], "default");
  const api = createApi((path, init) => { calls.push(path); return transport(path, init); });
  const backend = await loadSingleBackend(api);
  assert.equal(backend.id, "");
  assert.equal(backend.swissPrefix, "/oapis/swiss.modelsphere.dev/v1alpha1");
  await api.listFleets();
  const site = await api.loadWizard();
  await api.loadGpuGroups(site.clusterName);
  assert.equal(site.targetId, undefined);
  assert.ok(calls.includes("/api/deploy/cluster?catalogRefs=false"));
  assert.ok(calls.includes("/api/deploy/nodes"));
  assert.ok(calls.includes("/oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleets"));
  assert.ok(calls.every((path) => !path.includes("?target=") && !path.includes("/targets/default/") && !path.includes("/targets/other/")));
});

test("createConsoleApi supports targets already using /oapis/swiss.modelsphere.dev/v1alpha1 and falls back on 0.2.x", async () => {
  const calls = [];
  const state = newMockState([]);
  const mock = mockTransport(() => state);
  const api = createConsoleApi((path, init) => {
    calls.push(path);
    if (path.startsWith("/oapis/swiss.modelsphere.dev/v1alpha1/")) {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    return mock(path, init);
  }).forTarget({
    id: "", label: "当前集群", swissPrefix: "/oapis/swiss.modelsphere.dev/v1alpha1",
    canDeploy: true, canShutdown: true, canDelete: true,
  });
  await api.loadWizard();
  assert.ok(calls.includes("/oapis/swiss.modelsphere.dev/v1alpha1/cluster?catalogRefs=false"));
  assert.ok(calls.includes("/api/deploy/cluster?catalogRefs=false"));
});

test("remote defaultTarget scopes wizard and fleet requests via forTarget", async () => {
  const calls = [];
  const state = newMockState([]);
  const transport = mockTargetsTransport([
    { ...target("gpu-west"), transport: mockTransport(() => state, undefined, { site: secondSite }) },
  ], "gpu-west");
  const api = createApi((path, init) => { calls.push(path); return transport(path, init); });
  const backend = await loadSingleBackend(api);
  assert.equal(backend.id, "gpu-west");
  assert.equal(backend.swissPrefix, "/api/inference-fleets/targets/gpu-west/deploy");
  const resolved = await resolveTargetApi(api);
  const site = await resolved.api.loadWizard();
  assert.equal(site.targetId, "gpu-west");
  assert.ok(calls.some((path) => path.startsWith("/api/inference-fleets/targets/gpu-west/deploy/")));
});

test("default backend permissions never fall back to another accessible target", async () => {
  const load = (items) => loadSingleBackend(createApi(async () => Response.json({ defaultTarget: "default", items })));
  const hidden = await load([target("other")]);
  assert.equal(hidden.canDeploy, false);
  assert.equal(hidden.canShutdown, false);
  assert.equal(hidden.canDelete, false);
  assert.equal(hidden.swissPrefix, "");
  const readOnly = await load([target("default", { swissPrefix: "", canDeploy: false, canShutdown: false, canDelete: false })]);
  assert.equal(readOnly.canDeploy, false);
  assert.equal(readOnly.swissPrefix, "");
  const unavailable = await load([target("default", { shutdownAvailable: false })]);
  assert.equal(unavailable.canShutdown, false);
  assert.equal(unavailable.shutdownAvailable, false);
});

test("saved creation can move to the single backend only after account, site and namespace match", () => {
  const actor = { origin: "http://localhost", username: "ops" };
  const context = { clusterName: "east", fleetNamespace: "routing", allowDeploy: true };
  const execution = { actor, preview: { targetId: "east-id", clusterName: "east", fleetNamespace: "routing" } };
  assert.equal(bindSingleBackend(execution, actor, context, "east-id").preview.targetId, undefined);
  assert.equal(execution.preview.targetId, "east-id");
  assert.throws(() => bindSingleBackend(execution, actor, context, "another-target"), /不一致/);
  assert.throws(() => bindSingleBackend(execution, actor, context), /不一致/);
  for (const [field, value] of [["clusterName", "west"], ["fleetNamespace", "other"]]) {
    assert.throws(() => bindSingleBackend(execution, actor, { ...context, [field]: value }, "east-id"), /不一致/);
  }
  for (const [field, value] of [["origin", "http://other"], ["username", "other"]]) {
    assert.throws(() => bindSingleBackend(execution, { ...actor, [field]: value }, context, "east-id"), /不一致/);
  }
});
