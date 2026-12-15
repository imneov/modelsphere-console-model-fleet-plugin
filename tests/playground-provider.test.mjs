import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Supply only the host transport boundary; discovery and joining run unchanged.
const sdk = `data:text/javascript,${encodeURIComponent(`
export const apiFetch = (...args) => globalThis.playgroundTestFetch(...args);
export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}`)}`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@modelsphere/plugin-sdk") return { url: sdk, shortCircuit: true };
    if (context.parentURL?.endsWith(".ts") && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context);
    return next(specifier, context);
  },
});
const { playgroundProvider } = await import("../src/playgroundProvider.ts");
const { joinTargets } = await import("../src/playgroundTargets.ts");
const deployment = (release, route = release) => ({ release, namespace: "team", route, model: "catalog-model", version: "2", variant: "gpu" });
const fleet = (name, members = [{ name: "worker", backend: { modelRouteRef: "team/member-route" } }]) => ({ metadata: { name, namespace: "team space" }, spec: { modelName: "served-model", members } });

function transport({ deployments = [], routes = [], fleets = [], failures = {}, models = [] } = {}) {
  const calls = [];
  globalThis.playgroundTestFetch = async (path, init) => {
    calls.push({ path, init });
    const key = path.startsWith("/v1") ? "models" : path.includes("/deployments?") ? "deployments" : path.endsWith("/routes") ? "routes" : "fleets";
    if (failures[key] instanceof Error) throw failures[key];
    if (failures[key]) return new Response(`${key} failure`, { status: failures[key] });
    return Response.json({ deployments: { deployments }, routes: { routes }, fleets: { items: fleets }, models: { data: models } }[key]);
  };
  return calls;
}

test("provider publishes catalog and management paths and propagates cancellation", async () => {
  const calls = transport();
  const signal = new AbortController().signal;
  assert.equal(playgroundProvider.catalogPath, "/inferences/catalog");
  assert.equal(playgroundProvider.managePath, "/inference-fleets/deployments?tab=instances");
  assert.equal(playgroundProvider.permission, "swiss.view");
  assert.deepEqual(await playgroundProvider.load({ signal }), []);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(({ init }) => init.signal === signal));
  assert.equal(calls[0].path, "/oapis/swiss.modelsphere.dev/v1alpha1/deployments?page=1&perPage=100");
});

test("ready fleets map served models, catalog metadata and encoded fleet detail links", async () => {
  transport({ deployments: [deployment("member", "member-route")], fleets: [fleet("fleet / one")], routes: [{ route: "member-route", models: ["served-model"] }] });
  const [target] = await playgroundProvider.load({});
  assert.equal(target.id, "member-route");
  assert.equal(target.label, "served-model");
  assert.equal(target.modelName, "served-model");
  assert.equal(target.status, "ready");
  assert.equal(target.route, "member-route");
  assert.equal(target.detailPath, "/inference-fleets/fleet%20%2F%20one/details?namespace=team+space");
  assert.equal(target.meta.catalogModel, "catalog-model");
  assert.equal(target.meta.version, "2");
});

test("fleet discovery suppresses standalone deployments even for an empty fleet list", async () => {
  transport({ deployments: [deployment("standalone")], routes: [{ route: "standalone", models: ["engine"] }] });
  assert.deepEqual(await playgroundProvider.load({}), []);
});

test("absent fleet backend falls back to standalone deployments and their detail links", async () => {
  for (const status of [404, 503]) {
    transport({ deployments: [deployment("a / b", "ready"), deployment("unready", "missing")], routes: [{ route: "ready", models: ["engine"] }], failures: { fleets: status } });
    const [ready, unready] = await playgroundProvider.load({});
    assert.equal(ready.label, "a / b");
    assert.equal(ready.modelName, "engine");
    assert.equal(ready.detailPath, "/inferences/a%20%2F%20b/details?namespace=team");
    assert.equal(unready.status, "unavailable");
    assert.deepEqual(unready.meta.reason, { kind: "notPublished", route: "missing" });
  }
});

test("missing Swiss backend still discovers fleets", async () => {
  transport({ fleets: [fleet("service")], routes: [{ route: "member-route", models: ["served-model"] }], failures: { deployments: 503 } });
  assert.equal((await playgroundProvider.load({}))[0].status, "ready");
});

test("only unavailable discovery backends fall back to router models", async () => {
  for (const routeStatus of [undefined, 404, 503]) {
    const calls = transport({ failures: { deployments: 404, fleets: 503, routes: routeStatus }, models: [{ id: "engine" }] });
    assert.deepEqual(await playgroundProvider.load({}), [{ id: "router:engine", modelName: "engine", label: "engine", status: "ready" }]);
    assert.equal(calls.at(-1).path, "/v1/models");
  }
});

test("forbidden fleet backend preserves valid Swiss targets for swiss.view callers", async () => {
  transport({
    deployments: [deployment("qwen", "qwen-route")],
    routes: [{ route: "qwen-route", models: ["Qwen3"] }],
    failures: { fleets: 403 },
  });
  const [target] = await playgroundProvider.load({});
  assert.equal(target.label, "qwen");
  assert.equal(target.modelName, "Qwen3");
  assert.equal(target.status, "ready");
});

test("authentication, server and transport failures remain errors with no router fallback", async () => {
  for (const [source, statuses] of [["deployments", [401, 403, 500]], ["routes", [401, 403, 500]], ["fleets", [401, 500]]]) {
    for (const status of statuses) {
      const calls = transport({ failures: { [source]: status } });
      await assert.rejects(playgroundProvider.load({}), (error) => error.status === status);
      assert.ok(calls.every(({ path }) => path !== "/v1/models"));
    }
  }
  const error = new TypeError("network unavailable");
  transport({ failures: { deployments: error } });
  await assert.rejects(playgroundProvider.load({}), (reason) => reason === error);
});

test("route failures are required when any discovery backend is present", async () => {
  transport({ failures: { routes: 503 } });
  await assert.rejects(playgroundProvider.load({}), (error) => error.status === 503);
});

test("both unavailable discovery backends do not hide route or router auth errors", async () => {
  transport({ failures: { deployments: 404, fleets: 503, routes: 403 } });
  await assert.rejects(playgroundProvider.load({}), (error) => error.status === 403);
  transport({ failures: { deployments: 404, fleets: 503, models: 401 } });
  await assert.rejects(playgroundProvider.load({}), (error) => error.status === 401);
});

test("join preserves all deployment unready reasons and sorts ready targets first", () => {
  const targets = joinTargets([deployment("no-route", ""), deployment("missing"), deployment("failed"), deployment("empty"), deployment("ready")], [
    { route: "failed", error: "engine unavailable", models: ["engine"] },
    { route: "empty", models: [] }, { route: "ready", models: ["engine"] },
  ]);
  assert.equal(targets[0].ready, true);
  assert.deepEqual(targets.slice(1).map((target) => target.reason.kind), ["noRoute", "notPublished", "notServing", "notServing"]);
});

test("fleet selection prefers active model matches then aggregate/by-model routes", () => {
  const f = fleet("aggregate", [
    { name: "disabled", disabled: true, backend: { modelRouteRef: "old" } },
    { name: "first", backend: { modelRouteRef: "first" } },
    { name: "second", backend: { modelRouteRef: "/team/second/" } },
  ]);
  const routes = [ { route: "old", models: ["served-model"] }, { route: "first", models: ["other"] }, { route: "second", models: ["served-model"] } ];
  assert.equal(joinTargets([], routes, [f])[0].route, "second");
  assert.equal(joinTargets([], [{ route: "aggregate", models: ["engine"] }], [f])[0].route, "aggregate");
  assert.equal(joinTargets([], [{ route: "unrelated", models: ["served-model"] }], [f])[0].route, "unrelated");
});

test("fleet readiness preserves stopped, no-route, unpublished and not-serving states", () => {
  const disabled = fleet("stopped", [{ name: "off", disabled: true, backend: { modelRouteRef: "old" } }]);
  const stopped = { ...fleet("condition", []), status: { conditions: [{ type: "GatewaySynced", status: "True", reason: "AllMembersDisabled" }] } };
  const targets = joinTargets([], [], [disabled, stopped, fleet("none", []), fleet("missing")]);
  assert.deepEqual(targets.map((target) => target.reason.kind), ["stopped", "stopped", "noRoute", "notPublished"]);
  assert.equal(joinTargets([], [{ route: "member-route", error: "not ready" }], [fleet("not-serving")])[0].reason.kind, "notServing");
  assert.equal(joinTargets([], [{ route: "foreign", models: ["served-model"] }], [disabled])[0].ready, false);
});

test("fleets sharing a route keep distinct target IDs", () => {
  const targets = joinTargets([], [{ route: "member-route", models: ["served-model"] }], [fleet("one"), fleet("two")]);
  assert.equal(new Set(targets.map((target) => target.id)).size, 2);
  assert.equal(targets[1].id, "fleet:team space/two");
});
