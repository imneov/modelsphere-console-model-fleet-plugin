import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { stringify as stringifyYAML } from "yaml";

// Production uses Vite/tsup resolution. Resolve the same extensionless imports in Node.
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith(".ts") && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

const { ApiError, createApi, createConsoleApi, formatApiError, planValues, planWeightPath } = await import("../src/api.ts");
const { defaultServiceName, validateServiceName, executeCreation, namespaceRestartWarning, previewCreation, resourceRange, startExecution } = await import("../src/creation.ts");
const { saveDeploymentYaml } = await import("../src/deploymentYaml.ts");
const { fleetNamespace, mockTargetsTransport, mockTransport, newMockState, secondSite } = await import("../preview/data.ts");

const fleetOAPIPrefix = "/oapis/inference-fleets.modelsphere.dev/v1alpha1";
const fleetPath = `${fleetOAPIPrefix}/model-fleets`;
const fleetDetail = (namespace, name) => `${fleetOAPIPrefix}/namespaces/${namespace}/model-fleets/${name}`;
const deployPath = "/api/deploy";
const clusterPath = "/cluster?catalogRefs=false";
const actor = { origin: "https://console.example.com", username: "test" };
const wait = globalThis.setTimeout;
const install = `${deployPath}/install`;
const apply = `${deployPath}/apply`;
const prepareNamespace = `${fleetOAPIPrefix}/model-fleet-namespace-preparations`;
const draft = {
  fleetName: "qwen-dual", modelName: "qwen3-8b",
  localPath: "/weights/qwen", catalog: "models", model: "qwen3-8b",
  members: [
    { groupId: "nvidia:nvidia.com/gpu:H800", recipeId: "sglang-tp2-h800", minCards: 2, maxCards: 4 },
    { groupId: "nvidia:nvidia.com/gpu:A100", recipeId: "vllm-tp1-a100", minCards: 1, maxCards: 1 },
  ],
};
const responseError = (status, error, code, member) => Response.json({ error, code, member }, { status });

function harness(t, options = {}) {
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => wait(callback, delay === 1_500 ? 0 : delay, ...args));
  let state = newMockState(options.seed ? undefined : []);
  let fault;
  const calls = [];
  const base = mockTransport(() => state, (next) => { state = next; }, options);
  const api = createApi((path, init) => {
    const call = { path, method: init.method, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    return fault ? fault(call, () => base(path, init)) : base(path, init);
  });
  const writes = (path) => calls.filter((call) => call.method === "POST" && call.path === path).map((call) => call.body);
  return { api, writes, calls, state: () => state, fault: (fn) => { fault = fn; } };
}

async function begin(api, input = draft) {
  const site = await api.loadWizard();
  const model = (await api.loadCatalog(input.catalog)).find(({ name }) => name === input.model);
  const data = { ...site, model, gpuGroups: await api.loadGpuGroups(site.clusterName) };
  return startExecution(await previewCreation(api, data, input), actor);
}

async function continueOperation(api, operation, approve = false) {
  let persisted;
  const next = await executeCreation(api, structuredClone(operation), (record) => {
    persisted = JSON.parse(JSON.stringify(record));
  }, undefined, approve);
  assert.deepEqual(JSON.parse(JSON.stringify(next)), persisted);
  return next;
}

test("Fleet list keeps authoritative namespace, manual objects, unknown fields and real zeros", async (t) => {
  const { api } = harness(t, { seed: true });
  const result = await api.listFleets();
  assert.equal(result.namespace, "llm-route");
  const trial = result.items.find((fleet) => fleet.metadata.name === "qwen-trial");
  assert.equal(trial.creation, undefined);
  assert.equal(trial.spec.members[0].hardware.model, "H800");
  assert.equal(trial.spec.members.length, 1);
  assert.equal(trial.spec.members[0].backend.modelRouteRef, "qwen-trial-route");
  assert.deepEqual(trial.status.totalCapacity, { readyReplicas: 1, maxConcurrency: 50 });
  assert.equal(result.items.find((fleet) => fleet.metadata.name === "fleet-pending").status, undefined);
  const updating = result.items.find((fleet) => fleet.metadata.name === "fleet-updating");
  assert.equal(updating.status.members[0].effectiveWeight, 0);
  assert.equal(updating.status.observedGeneration, 1);
  assert.equal(updating.metadata.generation, 2);
  assert.equal((await api.getFleet("llm-route", "fleet-sync-failed")).status.conditions.at(-1).status, "False");
});

test("empty, 403 and 404 responses have distinct meanings", async (t) => {
  const { api } = harness(t, { readOnly: true });
  assert.deepEqual(await api.listFleets(), { namespace: fleetNamespace, items: [] });
  assert.equal(await api.getFleet(fleetNamespace, "missing"), null);
  await assert.rejects(api.createFleet({ name: "fleet", modelName: "model", members: [] }), { status: 403, code: "Forbidden" });
  const html404 = createApi(async () => new Response("<h1>404</h1>", { status: 404 }));
  await assert.rejects(html404.getFleet("llm-route", "missing"), { status: 404, code: undefined });
  const missingListNamespace = createApi(async () => Response.json({ items: [] }));
  await assert.rejects(missingListNamespace.listFleets(), ApiError);
  const upstream = createApi(async () => responseError(422, "model mismatch", "ModelNameMismatch", "member-02"));
  await assert.rejects(upstream.createFleet({ name: "fleet", modelName: "model", members: [] }),
    { status: 422, code: "ModelNameMismatch", member: "member-02", message: "model mismatch" });
});

test("Fleet client uses OAPI paths and the preview still accepts legacy collection paths", async (t) => {
  const { api, calls, state } = harness(t, { readOnly: true });
  await api.listFleets();
  await api.getFleet("llm-route", "missing");
  await assert.rejects(api.createFleet({ name: "fleet", modelName: "model", members: [] }), { status: 403 });
  assert.deepEqual(calls.map(({ method, path }) => [method, path]), [
    ["GET", fleetPath], ["GET", fleetDetail("llm-route", "missing")], ["POST", fleetPath],
  ]);
  const transport = mockTransport(state, () => {}, { readOnly: true });
  for (const path of [fleetPath, `${fleetOAPIPrefix}/modelfleets`, "/api/inference-fleets", "/api/inference-fleets/"]) {
    const list = await transport(path, { method: "GET" });
    assert.equal(list.status, 200);
    assert.deepEqual(await list.json(), { namespace: fleetNamespace, items: [] });
    const post = await transport(path, { method: "POST" });
    assert.equal(post.status, 403);
    assert.equal(post.headers.get("Location"), null);
  }
});

test("an expired Console session requests reauthentication and preserves the API error", async (t) => {
  const { state } = harness(t);
  const api = createApi(mockTransport(state, () => {}, { sessionExpired: true }));
  await assert.rejects(api.listFleets(), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.code, undefined);
    assert.equal(error.message, "Login required");
    assert.match(formatApiError(error, "fallback"), /重新登录/);
    return true;
  });
});

test("Fleet creation loads GPU inventory after the target cluster is confirmed", async (t) => {
  const { api, calls } = harness(t);
  const site = await api.loadWizard();
  assert.equal(site.clusterName, "cpu-16");
  assert.equal(site.gpuGroups, undefined);
  assert.equal(calls.some(({ path }) => path === `${deployPath}/nodes`), false);

  const groups = await api.loadGpuGroups(site.clusterName);
  assert.deepEqual(groups.map(({ product, totalCards, freeCards }) => [product, totalCards, freeCards]), [
    ["A100", 16, 8], ["H800", 32, 24], ["L40S", 8, undefined],
  ]);
  assert.deepEqual(groups.map(({ freeByNode }) => freeByNode), [[4, 4], [6, 6, 6, 6], undefined]);
  assert.equal(calls.filter(({ path }) => path === `${deployPath}/nodes`).length, 1);
});

test("wizard boot reads catalog choices, then each requested index independently", async (t) => {
  const { api, calls, fault } = harness(t);
  const catalogPath = `${deployPath}/catalog`;
  const catalogs = [{ name: "public" }, { name: "models", default: true }, { name: "private" }, { name: "ops" }];
  fault((call, next) => {
    if (call.path === `${deployPath}${clusterPath}`) return Response.json({ name: "cpu-16", allowDeploy: true, catalogs });
    if (call.path === `${catalogPath}?catalog=private`) return responseError(502, "private index unavailable");
    if (call.path === `${catalogPath}?catalog=ops`) return Response.json({ name: "ops", models: [] });
    if (call.path === `${catalogPath}?catalog=public`) return Response.json({ name: "public", models: [{ name: draft.model, variants: null }] });
    return next();
  });

  assert.deepEqual((await api.loadWizard()).catalogs, catalogs);
  assert.deepEqual(calls.filter(({ path }) => path.startsWith(catalogPath)), []);
  const model = (await api.loadCatalog("models")).find(({ name }) => name === draft.model);
  assert.equal(model.id, `models/${draft.model}`);
  await assert.rejects(api.loadCatalog("private"), { status: 502 });
  assert.deepEqual(await api.loadCatalog("ops"), []);
  const [publicModel] = await api.loadCatalog("public");
  assert.equal(publicModel.id, `public/${draft.model}`);
  assert.deepEqual(publicModel.variants, []);
  assert.deepEqual(calls.filter(({ path }) => path.startsWith(catalogPath)).map(({ path }) => path),
    ["models", "private", "ops", "public"].map((catalog) => `${catalogPath}?catalog=${catalog}`));
});

test("wizard can load an unnamed catalog selector from legacy Swiss metadata", async (t) => {
  const { api, calls, fault } = harness(t);
  fault((call, next) => call.path === `${deployPath}${clusterPath}`
    ? Response.json({ name: "cpu-16", allowDeploy: true })
    : next());
  const site = await api.loadWizard();
  assert.deepEqual(site.catalogs, [{ name: "" }]);
  assert.equal((await api.loadCatalog(site.catalogs[0].name))[0].catalog, "models");
  assert.equal(calls.at(-1).path, `${deployPath}/catalog`);
});

test("Console Fleet uses the Swiss API group for station data and the selected index", async () => {
  const groupPrefix = "/oapis/swiss.modelsphere.dev/v1alpha1";
  const calls = [];
  const mock = mockTransport(() => newMockState([]));
  const api = createConsoleApi((path, init) => {
    calls.push(path);
    assert.ok(!path.startsWith(deployPath));
    return mock(path.replace(groupPrefix, deployPath), init);
  });
  assert.deepEqual((await api.loadWizard()).catalogs, [{ name: "models" }]);
  assert.ok((await api.loadCatalog("models")).length > 0);
  assert.deepEqual(calls, [fleetPath, `${groupPrefix}${clusterPath}`, `${groupPrefix}/profile`, `${groupPrefix}/catalog?catalog=models`]);
});

test("Console Fleet falls back for a missing Swiss proxy route and keeps later requests on the working route", async () => {
  const groupPrefix = "/oapis/swiss.modelsphere.dev/v1alpha1";
  const calls = [];
  const mock = mockTransport(() => newMockState([]));
  const api = createConsoleApi((path, init) => {
    calls.push(path);
    return path.startsWith(groupPrefix) ? responseError(404, "not found") : mock(path, init);
  });
  await api.loadWizard();
  const start = calls.length;
  assert.ok((await api.loadCatalog("models")).length > 0);
  assert.deepEqual(calls.slice(start), [`${deployPath}/catalog?catalog=models`]);
  assert.ok(calls.includes(`${groupPrefix}${clusterPath}`));
  assert.ok(calls.includes(`${deployPath}${clusterPath}`));
});

test("Console Fleet preserves upstream errors and never resends a write to another Swiss route", async () => {
  for (const [invoke, error] of [
    [(api) => api.loadCatalog("missing"), "unknown catalog"],
    [(api) => api.compose({}), "not found"],
  ]) {
    const calls = [];
    const api = createConsoleApi(async (path) => {
      calls.push(path);
      return responseError(404, error);
    });
    await assert.rejects(invoke(api), { status: 404, message: error });
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^\/oapis\/swiss\.modelsphere\.dev\/v1alpha1\//);
  }
});

test("Fleet creation rejects a different cluster or inventory before offering its hardware", async (t) => {
  const { api, calls, fault } = harness(t);
  await assert.rejects(api.loadGpuGroups("another-site"), /与所选目标集群不一致/);
  assert.equal(calls.some(({ path }) => path === `${deployPath}/nodes`), false);

  fault((call, next) => call.path === `${deployPath}/nodes`
    ? Response.json({ cluster: "another-site", nodes: [] })
    : next());
  await assert.rejects(api.loadGpuGroups("cpu-16"), /库存或站点配置与所选目标集群不一致/);
});

test("target discovery uses the selected endpoint and keeps old and read-only Console listings available", async () => {
  const targetsPath = `${fleetOAPIPrefix}/fleet-targets`;
  const target = { id: "default", label: "默认集群", swissPrefix: "/api/backends/swiss", canDeploy: true, canShutdown: true };
  const namespace = { namespace: fleetNamespace, items: [] };
  const calls = [];
  const backend = createApi(async (path) => {
    calls.push(path);
    if (path === targetsPath) return Response.json({ defaultTarget: target.id, items: [target] });
    if (path === `${fleetPath}?target=default`) return Response.json(namespace);
    if (path === `${target.swissPrefix}${clusterPath}`) return Response.json({ name: "internal-site", allowDeploy: true });
    throw new Error(`Unexpected request ${path}`);
  });
  const { items } = await backend.loadTargets();
  const scoped = backend.forTarget(items[0]);
  assert.deepEqual(await scoped.loadRecoveryContext(), {
    targetId: "default", clusterName: "internal-site", fleetNamespace, allowDeploy: true,
  });
  assert.deepEqual(calls, [targetsPath, `${fleetPath}?target=default`, `${target.swissPrefix}${clusterPath}`]);

  const legacy = createApi(async (path) => path === targetsPath ? new Response("404 page not found", { status: 404 }) : Response.json(namespace));
  const legacyTargets = await legacy.loadTargets();
  assert.equal(legacyTargets.defaultTarget, "");
  assert.equal(legacyTargets.items[0].canShutdown, true);
  assert.deepEqual(await legacy.forTarget(legacyTargets.items[0]).listFleets(), namespace);
  for (const status of [403, 404, 503]) {
    const server = createApi(async () => responseError(status, "discovery error", "DiscoveryError"));
    await assert.rejects(server.loadTargets(), { status, code: "DiscoveryError" });
  }

  const readOnly = createApi(async (path) => {
    if (path === targetsPath) return Response.json({ defaultTarget: target.id, items: [{ ...target, swissPrefix: "", canDeploy: false, canShutdown: false }] });
    if (path === `${fleetPath}?target=default`) return Response.json(namespace);
    throw new Error(`Unexpected request ${path}`);
  });
  const [readOnlyTarget] = (await readOnly.loadTargets()).items;
  const readOnlyScoped = readOnly.forTarget(readOnlyTarget);
  assert.equal(readOnlyTarget.canDeploy, false);
  assert.equal(readOnlyTarget.canShutdown, false);
  assert.deepEqual(await readOnlyScoped.listFleets(), namespace);
  await assert.rejects(readOnlyScoped.loadWizard(), { status: 403, code: "DeploymentDisabled" });

  const shutdownOnly = createApi(async () => Response.json({ defaultTarget: target.id, items: [{ ...target, canDeploy: false }] }));
  const [shutdownTarget] = (await shutdownOnly.loadTargets()).items;
  assert.equal(shutdownTarget.canDeploy, false);
  assert.equal(shutdownTarget.canShutdown, true);
  const inactiveShutdown = createApi(async () => Response.json({
    defaultTarget: target.id, items: [{ ...target, shutdownAvailable: false }],
  }));
  const [inactiveTarget] = (await inactiveShutdown.loadTargets()).items;
  assert.equal(inactiveTarget.canShutdown, false);
  assert.equal(inactiveTarget.shutdownAvailable, false);

  const unsafe = createApi(async () => Response.json({ defaultTarget: target.id, items: [{ ...target, swissPrefix: "/api/../login" }] }));
  await assert.rejects(unsafe.loadTargets(), /部署地址无效/);
});

test("same-named Fleets in two clusters keep catalog, GPU, paths, recovery, writes and shutdown scoped", async () => {
  const primary = newMockState([]);
  const secondary = newMockState([]);
  const base = mockTargetsTransport([
    { id: "primary", label: "Primary", canDeploy: true, canShutdown: true, transport: mockTransport(() => primary, () => {}) },
    { id: "secondary", label: "Secondary", canDeploy: true, canShutdown: true, transport: mockTransport(() => secondary, () => {}, { site: secondSite }) },
  ], "primary");
  const calls = [];
  const api = createApi((path, init) => {
    calls.push({ path, method: init.method, body: init.body && JSON.parse(init.body) });
    return base(path, init);
  });
  const { defaultTarget, items } = await api.loadTargets();
  assert.equal(defaultTarget, "primary");
  const [first, second] = items.map((item) => api.forTarget(item));
  const selectedSite = await second.loadWizard();
  const firstModel = (await first.loadCatalog(draft.catalog)).find(({ name }) => name === draft.model);
  const selectedModel = (await second.loadCatalog(draft.catalog)).find(({ name }) => name === draft.model);
  assert.equal(firstModel.id, selectedModel.id);
  assert.notDeepEqual(firstModel.variants, selectedModel.variants);
  assert.equal(calls.some(({ path }) => path.endsWith("/nodes")), false);
  assert.equal(await first.defaultWeightPath(draft.catalog, draft.model, "sglang-tp2-h800", "1.2.0"), "/models/qwen3-8b");
  assert.equal(await second.defaultWeightPath(draft.catalog, draft.model, "sglang-tp2-h100", "1.2.0"), "/data/west/weights/qwen3-8b");

  assert.equal((await continueOperation(first, await begin(first))).phase, "complete");
  const start = calls.length;
  const groups = await second.loadGpuGroups(selectedSite.clusterName);
  assert.deepEqual(groups.map(({ product }) => product), ["H100", "L40S"]);
  const selection = { ...draft, localPath: "", members: [
    { ...draft.members[0], groupId: groups[0].id, recipeId: "sglang-tp2-h100" },
    { ...draft.members[1], groupId: groups[1].id, recipeId: "vllm-tp1-l40s" },
  ] };
  const selectedData = { ...selectedSite, model: selectedModel, gpuGroups: groups };
  const reviewed = await previewCreation(second, selectedData, selection);
  const operation = JSON.parse(JSON.stringify(startExecution(reviewed, actor)));
  assert.equal(operation.preview.targetId, "secondary");
  assert.ok(reviewed.members.every(({ plan }) => planWeightPath(plan) === "/data/west/weights/qwen3-8b"));
  assert.ok(reviewed.members.every(({ planRequest }) => !("localPath" in planRequest)));
  const beforeWrongTarget = calls.length;
  await assert.rejects(previewCreation(first, selectedData, selection), /所选目标集群不一致/);
  assert.match((await continueOperation(first, operation)).error, /当前目标集群不一致/);
  assert.equal(calls.length, beforeWrongTarget);
  assert.equal((await second.loadRecoveryContext()).targetId, "secondary");
  const done = await continueOperation(second, operation);
  assert.equal(done.phase, "complete");
  assert.deepEqual((await second.listFleets()).items[0].spec.members.map(({ hardware }) => hardware.model), ["H100", "L40S"]);
  const shutdown = await second.startFleetShutdown(done.fleet.metadata);
  assert.equal(shutdown.phase, "pending");
  for (const phase of ["withdrawing", "scaling", "verifying", "completed"]) {
    const observed = await second.getFleetShutdown(done.fleet.metadata);
    assert.equal(observed.id, shutdown.id);
    assert.equal(observed.phase, phase);
  }

  const targetCalls = calls.slice(start);
  assert.ok(targetCalls.every(({ path }) => path.startsWith(`${items[1].swissPrefix}/`) || path.endsWith("?target=secondary")));
  const writes = targetCalls.filter(({ method }) => method === "POST");
  assert.equal(writes.filter(({ path }) => path.endsWith("/install")).length, 2);
  assert.equal(writes.filter(({ path }) => path.endsWith("/apply")).length, 0);
  assert.equal(writes.filter(({ path }) => path === `${fleetPath}?target=secondary`).length, 1);
  assert.equal(targetCalls.filter(({ path, method }) => method === "PATCH" && path.endsWith("/shutdown?target=secondary")).length, 1);
  assert.equal(primary.fleets[0].metadata.name, secondary.fleets[0].metadata.name);
  assert.ok(primary.fleets[0].spec.members.every(({ disabled }) => !disabled));
  assert.ok(secondary.fleets[0].spec.members.every(({ disabled }) => disabled));
  assert.ok(Object.values(primary.releases).every(({ status }) => status.total > 0));
  assert.ok(Object.values(secondary.releases).every(({ status }) => status.total === 0));
});

test("Fleet publication keeps installed members on a 403 and uses separate permissions from Swiss", async (t) => {
  const { api, fault, writes, state } = harness(t);
  const operation = await begin(api);
  fault((call, next) => call.path === fleetPath && call.method === "POST"
    ? responseError(403, "没有创建 Fleet 的权限", "Forbidden")
    : next());
  const failed = await continueOperation(api, operation);
  assert.match(failed.error, /没有创建 Fleet 的权限/);
  assert.ok(failed.members.every((member) => member.phase === "ready"));
  assert.equal(failed.request.operationId, operation.id);
  assert.equal(writes(install).length, 2);

  const fleetOnly = createApi(mockTransport(state, () => {}, { swissDenied: true }));
  assert.deepEqual(await fleetOnly.listFleets(), { namespace: fleetNamespace, items: [] });
  await assert.rejects(fleetOnly.loadWizard(), { status: 403 });

  const swissReader = createApi(mockTransport(state, () => {}, { swissReadOnly: true }));
  await assert.rejects(swissReader.compose(operation.preview.members[0].planRequest), { status: 403 });
  assert.equal((await fleetOnly.createFleet(failed.request)).creation.operationId, operation.id);
});

test("two GPU groups render versioned plans, install using confirmed hashes and publish cross-namespace members", async (t) => {
  const { api, state, writes } = harness(t);
  const operation = await begin(api);
  assert.equal(operation.preview.fleetNamespace, "llm-route");
  assert.equal(operation.preview.input.namespace, draft.fleetName);
  assert.ok(operation.request.members.every((member) => member.namespace === draft.fleetName));
  assert.deepEqual(writes(prepareNamespace), []);
  assert.deepEqual(operation.preview.members.map((member) => [member.device, member.version, member.minReplicas, member.maxReplicas]), [
    ["H800", "1.2.0", 1, 2], ["A100", "1.1.0", 1, 1],
  ]);
  assert.deepEqual(operation.preview.members[0].planRequest.overrides.scaler, { enabled: true, minReplicas: 1, maxReplicas: 2 });
  assert.equal(operation.preview.members[1].planRequest.overrides.replicaCount, 1);
  const done = await continueOperation(api, operation);
  assert.equal(done.phase, "complete");
  assert.equal(done.fleet.status, undefined);
  assert.equal(done.fleetUID, done.fleet.metadata.uid);
  assert.deepEqual(writes(install).map((write) => write.planHash), operation.preview.members.map((member) => member.planHash));
  assert.deepEqual(writes(install).map((write) => write.note), operation.members.map((member) => `inference-fleets:${operation.id}:${member.id}`));
  assert.deepEqual(writes(prepareNamespace), [{ name: draft.fleetName, operationId: operation.id }]);
  assert.deepEqual(writes(fleetPath), [{ ...operation.request, managedNamespaceUID: state().namespaces[draft.fleetName].uid }]);
  assert.deepEqual(done.fleet.spec.members.map((member) => member.backend.modelRouteRef), ["qwen-dual/qwen-dual-01-route", "qwen-dual/qwen-dual-02-route"]);
  assert.deepEqual(done.fleet.creation.request.members, operation.request.members);
  state().pending[draft.fleetName] = 0;
  assert.equal((await api.listFleets()).items[0].status.endpoint, "https://inference.example.com/v1");
  await assert.rejects(api.createFleet(operation.request), { status: 409, code: "FleetAlreadyExists" });
});

test("moving a member to its service namespace qualifies short site references and preserves explicit targets", async (t) => {
  const { api, fault } = harness(t);
  fault(async (call, next) => {
    const response = await next();
    if (call.path !== `${deployPath}/profile`) return response;
    const { profile } = await response.json();
    return Response.json({ profile: {
      ...profile, namespace: "llm-route",
      route: { ...profile.route, nginxService: "openresty", nginxConfigMap: "openresty-conf", monitorConfigMap: "observability/prometheus" },
    } });
  });
  const operation = await begin(api);
  for (const { planRequest } of operation.preview.members) {
    assert.equal(planRequest.namespace, draft.fleetName);
    assert.deepEqual(planRequest.overrides.modelRoute, {
      enabled: true, nginx: { service: "llm-route/openresty", outputConfigMap: "llm-route/openresty-conf" },
    });
  }
});

test("resumes preparation with the same ownership after a lost response; fails closed on a replaced namespace", async (t) => {
  const { api, state, fault, writes } = harness(t);
  const operation = await begin(api);
  fault(async (call, next) => {
    if (call.path === prepareNamespace) {
      await next();
      throw new TypeError("lost response");
    }
    return next();
  });
  assert.equal(namespaceRestartWarning(operation), undefined);
  const interrupted = await continueOperation(api, operation);
  assert.equal(interrupted.namespacePreparation, "preparing");
  assert.match(namespaceRestartWarning(interrupted), /qwen-dual.*结果尚未确认.*检查状态并继续/);
  const { uid } = state().namespaces[draft.fleetName];
  assert.equal(interrupted.phase, "failed");
  assert.equal(writes(install).length, 0);
  fault((call, next) => call.path === install ? responseError(403, "install forbidden") : next());
  const prepared = await continueOperation(api, interrupted);
  assert.equal(prepared.request.managedNamespaceUID, uid);
  assert.match(namespaceRestartWarning(prepared), /qwen-dual.*已为本次创建分配/);
  assert.deepEqual(writes(prepareNamespace)[0], writes(prepareNamespace)[1]);
  state().namespaces[draft.fleetName].uid = "new-namespace-uid";
  const replaced = await continueOperation(api, prepared);
  assert.equal(replaced.phase, "failed");
  assert.match(replaced.error, /归属已变化/);
  assert.equal(writes(install).length, 1);
  assert.equal(writes(fleetPath).length, 0);
});

test("an existing namespace blocks preview without installing or claiming resources", async (t) => {
  const { api, state, writes } = harness(t);
  state().namespaces = { [draft.fleetName]: { uid: "external-namespace" } };
  await assert.rejects(begin(api), { status: 409, code: "NamespaceConflict" });
  assert.deepEqual(writes(prepareNamespace), []);
  assert.deepEqual(writes(install), []);
  assert.deepEqual(state().namespaces[draft.fleetName], { uid: "external-namespace" });
});

test("a Chart rendering the actual ModelRoute into another namespace cannot publish a new Fleet", async (t) => {
  const { api, state, fault, writes } = harness(t);
  fault(async (call, next) => {
    const result = await next();
    if (call.path === install) Object.values(state().releases)[0].objects[0].ref.namespace = "unexpected";
    return result;
  });
  const result = await continueOperation(api, await begin(api));
  assert.equal(result.phase, "failed");
  assert.match(result.error, /未部署到服务命名空间/);
  assert.equal(writes(fleetPath).length, 0);
});

for (const hasOtherRelease of [false, true]) {
  test(`deletion uninstalls members and ${hasOtherRelease ? "preserves a namespace with an unrelated release" : "reclaims an empty managed namespace"}`, async (t) => {
    const { api, state } = harness(t);
    const done = await continueOperation(api, await begin(api));
    assert.equal(done.phase, "complete");
    const { metadata } = done.fleet;
    if (hasOtherRelease) {
      const external = structuredClone(Object.values(state().releases)[0]);
      external.status.release = "other-release";
      state().releases[`${metadata.name}/other-release`] = external;
    }
    assert.equal((await api.startFleetDeletion(metadata, metadata.name)).phase, "pending");
    for (const phase of ["withdrawing", "draining", "uninstalling", "cleaning-namespace", "deleting-fleet", "completed"]) {
      assert.equal((await api.getFleetDeletion(metadata)).phase, phase);
    }
    assert.equal(await api.getFleet(metadata.namespace, metadata.name), null);
    assert.equal(Object.hasOwn(state().namespaces, metadata.name), hasOtherRelease);
    assert.equal(Object.keys(state().releases).length, Number(hasOtherRelease));
  });
}

test("a saved legacy creation still installs to its original namespace without claiming it", async (t) => {
  const { api, writes } = harness(t);
  const site = await api.loadWizard();
  const groups = await api.loadGpuGroups(site.clusterName);
  const input = { ...draft, namespace: "models" };
  const model = (await api.loadCatalog(input.catalog)).find((candidate) => candidate.name === input.model);
  const members = [];
  for (const [i, selection] of input.members.entries()) {
    const recipe = model.variants.find((r) => r.id === selection.recipeId);
    members.push(await api.previewMember(input, selection, groups.find((g) => g.id === selection.groupId), recipe,
      `member-0${i+1}`, `${input.fleetName}-0${i+1}`));
  }
  const legacy = startExecution({ input, members, clusterName: site.clusterName, fleetNamespace: site.fleetNamespace }, actor);
  delete legacy.namespacePreparation;
  const done = await continueOperation(api, legacy);
  assert.equal(done.phase, "complete");
  assert.deepEqual(writes(prepareNamespace), []);
  assert.ok(writes(fleetPath)[0].members.every((member) => member.namespace === "models"));
});

test("two Fleets publish distinct model names from the same recipes", async (t) => {
  const { api, state, writes } = harness(t);
  const production = await begin(api);
  const trial = await begin(api, { ...draft, fleetName: "qwen-dual-test", modelName: "Qwen3-8B-test" });

  for (const operation of [production, trial]) {
    const { modelName } = operation.request;
    const done = await continueOperation(api, operation);
    assert.equal(done.phase, "complete");
    assert.equal(done.fleet.spec.modelName, modelName);
    for (const member of operation.preview.members) {
      assert.deepEqual({ ...planValues(member.plan).model }, { name: modelName, gpuProduct: member.device, localPath: draft.localPath });
      assert.equal(state().releases[`${member.namespace}/${member.release}`].status.model, modelName);
    }
  }

  assert.deepEqual(writes(`${deployPath}/plans`).map(({ model, variant, overrides }) => [model, variant, overrides.model.name]),
    [production, trial].flatMap(({ request }) => draft.members.map(({ recipeId }) => [draft.model, recipeId, request.modelName])));
});

test("an actual model name mismatch prevents Fleet publication", async (t) => {
  const { api, state, fault, writes } = harness(t);
  const operation = await begin(api);
  fault(async (call, next) => {
    const response = await next();
    if (call.path === install && call.body.note.endsWith(":member-02")) state().releases["qwen-dual/qwen-dual-02"].status.model = "Qwen3-8B";
    return response;
  });
  const failed = await continueOperation(api, operation);
  assert.equal(failed.phase, "failed");
  assert.match(failed.members[1].error, /Qwen3-8B/);
  assert.equal(writes(fleetPath).length, 0);
});

test("Fleet shutdown reads a durable blocked result and resumes it with the same operation ID", async (t) => {
  const { api, state, calls } = harness(t);
  const { fleet } = await continueOperation(api, await begin(api, { ...draft, members: [draft.members[0]] }));
  const path = `${fleetDetail(fleet.metadata.namespace, fleet.metadata.name)}/shutdown`;
  assert.equal(await api.getFleetShutdown(fleet.metadata), null);
  const started = await api.startFleetShutdown(fleet.metadata);
  assert.equal(started.phase, "pending");
  assert.equal((await api.startFleetShutdown(fleet.metadata)).id, started.id);

  await api.getFleetShutdown(fleet.metadata);
  await api.getFleetShutdown(fleet.metadata);
  const saved = state().fleets[0];
  saved.shutdown.phase = "blocked";
  saved.shutdown.message = "关机后仍有 CART Pod";
  saved.shutdown.members[0] = {
    ...saved.shutdown.members[0], phase: "blocked", error: "等待 CART Pod 退出超时",
    engine: { deployment: "qwen-dual-01", desired: 0, pods: 0 },
    cart: { deployment: "qwen-dual-01-cart", pods: 2 },
  };

  // A fresh API instance can read the same result without client-local progress.
  const reopened = createApi(mockTransport(state, () => {}));
  const listed = (await reopened.listFleets()).items[0];
  const blocked = await reopened.getFleetShutdown(listed.metadata);
  assert.deepEqual(blocked, listed.shutdown);
  assert.equal(blocked.gateway.state, "withdrawn");
  assert.equal(blocked.phase, "blocked");
  assert.deepEqual(blocked.members[0].engine, { deployment: "qwen-dual-01", desired: 0, pods: 0 });
  assert.deepEqual(blocked.members[0].cart, { deployment: "qwen-dual-01-cart", pods: 2 });
  assert.match(blocked.members[0].error, /超时/);

  await assert.rejects(api.startFleetShutdown(fleet.metadata), { status: 409, code: "FleetStateConflict" });
  const resumed = await api.startFleetShutdown(listed.metadata);
  assert.equal(resumed.id, started.id);
  assert.equal(resumed.phase, "pending");
  assert.ok(calls.filter(({ path, method }) => method === "PATCH" && /withdraw|shutdown/.test(path))
    .every(({ path: actual }) => actual === path));
});

test("Fleet shutdown rejects malformed or mismatched progress and never writes through an old Console route", async (t) => {
  const { api, fault, state, calls } = harness(t);
  const { fleet } = await continueOperation(api, await begin(api));
  const path = `${fleetDetail(fleet.metadata.namespace, fleet.metadata.name)}/shutdown`;
  const operation = await api.startFleetShutdown(fleet.metadata);
  fault(({ path: actual }, next) => actual === path ? Response.json({ ...operation, fleetUID: "different" }) : next());
  await assert.rejects(api.getFleetShutdown(fleet.metadata), /关机进度与当前模型服务不匹配/);
  state().fleets[0].shutdown = { ...operation, fleetUID: "different" };
  await assert.rejects(api.listFleets(), /关机进度与当前模型服务不匹配/);
  fault(({ path: actual, method }, next) => actual === path && method === "PATCH"
    ? new Response("404 page not found", { status: 404 }) : next());
  const before = calls.length;
  await assert.rejects(api.startFleetShutdown(fleet.metadata), /未提供服务端关机接口/);
  assert.deepEqual(calls.slice(before).map(({ path, method }) => [method, path]), [["PATCH", path]]);
});

test("Fleet startup scopes requests to the target and reads progress only for the current Fleet", async () => {
  const target = { id: "gpu-west", label: "West", swissPrefix: "/api/inference-fleets/targets/gpu-west/deploy", canDeploy: true, canShutdown: true };
  const fleet = { name: "qwen", namespace: "llm-route", uid: "west-fleet", generation: 2 };
  const path = `${fleetDetail(fleet.namespace, fleet.name)}/startup?target=${target.id}`;
  const calls = [];
  const operation = {
    id: "durable-startup", fleetUID: fleet.uid, phase: "pending", updatedAt: "2026-11-30T00:00:00Z",
    members: [{ name: "a100", namespace: "models", release: "qwen-west", phase: "pending" }],
  };
  let mode = "missing";
  const transport = async (actual, init) => {
    assert.equal(actual, path);
    calls.push({ method: init.method, body: init.body && JSON.parse(init.body) });
    if (init.method === "PATCH") {
      if (mode === "old") return new Response("404 page not found", { status: 404 });
      mode = "started";
      return Response.json(operation, { status: 202 });
    }
    if (mode === "missing") return responseError(404, "No startup operation", "FleetStartupNotFound");
    if (mode === "deleted") return responseError(404, "Fleet not found", "FleetNotFound");
    return Response.json({ ...operation, fleetUID: mode === "mismatched" ? "other-fleet" : fleet.uid });
  };
  const api = createApi(transport).forTarget(target);
  assert.equal(await api.getFleetStartup(fleet), null);
  assert.deepEqual(await api.startFleetStartup(fleet), operation);
  assert.deepEqual(calls[1], { method: "PATCH", body: { uid: fleet.uid, generation: fleet.generation } });
  assert.deepEqual(await createApi(transport).forTarget(target).getFleetStartup(fleet), operation);
  mode = "mismatched";
  await assert.rejects(api.getFleetStartup(fleet), /开机进度与当前模型服务不匹配/);
  mode = "deleted";
  await assert.rejects(api.getFleetStartup(fleet), { code: "FleetNotFound" });
  mode = "old";
  const before = calls.length;
  await assert.rejects(api.startFleetStartup(fleet), /未提供服务端开机接口/);
  assert.equal(calls.length, before + 1);
});

test("retries a second member that failed before any actual release, while retaining a scaled first member", async (t) => {
  const { api, state, fault, writes } = harness(t);
  const operation = await begin(api);
  const second = operation.preview.members[1];
  let failOnce = true;
  fault(async (call, next) => {
    if (call.path === install && call.body.planHash === second.planHash && failOnce) {
      failOnce = false;
      state().releases["qwen-dual/qwen-dual-02"] = {
        plan: second.plan, history: {}, objects: [],
        status: { release: second.release, namespace: second.namespace, exists: true, backend: "helm", revision: 0,
          planStatus: { phase: "failed", action: "install", note: call.body.note, error: "部署尚未写入" } },
      };
      return responseError(500, "第二项写入前失败");
    }
    return next();
  });
  const failed = await continueOperation(api, operation);
  assert.equal(failed.phase, "failed");
  assert.equal(failed.members[0].phase, "ready");
  const first = state().releases["qwen-dual/qwen-dual-01"];
  first.plan = { ...first.plan, hash: "scaled-plan", layers: { ...first.plan.layers, autoscale: { replicaCount: 2 } } };
  first.status.revision = 2;
  first.status.planStatus = { phase: "applied", action: "autoscale", note: "autoscale by decision-gen", revision: 2 };
  const done = await continueOperation(api, failed);
  assert.equal(done.phase, "complete");
  assert.deepEqual(writes(install).map((write) => write.planHash), [operation.preview.members[0].planHash, second.planHash, second.planHash]);
  assert.equal(first.plan.hash, "scaled-plan");
  assert.equal(first.status.revision, 2);
  assert.equal(writes(apply).length, 0);
});

test("a failed live release requires a new Diff, explicit confirmation, and the latest revision", async (t) => {
  const { api, state, fault, writes } = harness(t);
  const operation = await begin(api);
  let failOnce = true;
  fault(async (call, next) => {
    const response = await next();
    if (call.path === install && call.body.note.endsWith(":member-02") && failOnce) {
      failOnce = false;
      const release = state().releases["qwen-dual/qwen-dual-02"];
      release.status.helmStatus = "failed";
      release.status.planStatus.phase = "failed";
      release.objects = [];
      state().runs[0].error = "failed release";
      delete state().runs[0].revision;
      return responseError(500, "failed release");
    }
    return response;
  });
  const failed = await continueOperation(api, operation);
  const pending = await continueOperation(api, failed);
  assert.equal(pending.recovery.action, "apply");
  assert.equal(pending.recovery.member.diff.revision, 1);
  assert.equal(writes(apply).length, 0);
  state().releases["qwen-dual/qwen-dual-02"].status.revision = 2;
  const reconfirm = await continueOperation(api, pending, true);
  assert.equal(reconfirm.recovery.member.diff.revision, 2);
  assert.equal(writes(apply).length, 0);
  assert.equal((await continueOperation(api, reconfirm, true)).phase, "complete");
  assert.equal(writes(install).length, 2);
  assert.deepEqual(writes(apply).map(({ expectRevision, applyWith }) => [expectRevision, applyWith]), [[2, "helm"]]);
});

test("lost Install and Fleet responses are recovered by reading actual objects", async (t) => {
  const { api, fault, writes } = harness(t);
  const operation = await begin(api);
  fault(async (call, next) => {
    const response = await next();
    if (call.path === install && call.body.note.endsWith(":member-02") || call.path === fleetPath && call.method === "POST") {
      throw new TypeError("connection lost after write");
    }
    return response;
  });
  const done = await continueOperation(api, operation);
  assert.equal(done.phase, "complete");
  assert.equal(writes(install).length, 2);
  assert.equal(writes(fleetPath).length, 1);
  const resumed = await continueOperation(api, { ...done, phase: "publishing" });
  assert.equal(resumed.fleetUID, done.fleetUID);
  assert.equal(writes(fleetPath).length, 1);
});

test("an uncertain Install can retry after bounded checks and waits if the run store is absent", async (t) => {
  const { api, state, calls, fault, writes } = harness(t);
  const operation = await begin(api);
  let loseOnce = true;
  fault((call, next) => {
    if (call.path === install && call.body.note.endsWith(":member-02") && loseOnce) {
      loseOnce = false;
      throw new TypeError("connection lost before write");
    }
    return next();
  });
  const failed = await continueOperation(api, operation);
  assert.equal(failed.phase, "failed");
  assert.ok(calls.filter(({ path }) => path.endsWith("qwen-dual-02/objects")).length >= 5);
  state().hasStore = false;
  const unavailable = await continueOperation(api, failed);
  assert.match(unavailable.error, /操作记录暂不可用/);
  assert.equal(writes(install).length, 2);
  state().hasStore = true;
  assert.equal((await continueOperation(api, unavailable)).phase, "complete");
  assert.equal(writes(install).length, 3);
});

for (const changed of [false, true]) {
  test(`missing plan hash is rebuilt${changed ? " and requires a fresh confirmation when content changes" : " with the original confirmation when identical"}`, async (t) => {
    const { api, state, writes } = harness(t);
    const operation = await begin(api);
    delete state().plans[operation.preview.members[1].planHash];
    if (changed) state().configRevision = 2;
    let next = await continueOperation(api, operation);
    if (changed) {
      assert.equal(next.phase, "failed");
      assert.equal(next.recovery.action, "install");
      assert.notEqual(next.recovery.member.planHash, operation.preview.members[1].planHash);
      assert.equal(writes(install).length, 2);
      next = await continueOperation(api, next, true);
    }
    assert.equal(next.phase, "complete");
    assert.equal(writes(install).length, 3);
    assert.equal(writes(install)[2].planHash, next.members[1].confirmed.planHash);
  });
}

test("a stale applying marker is resolved from the verified completed Helm audit run", async (t) => {
  const { api, state, fault, writes } = harness(t);
  const operation = await begin(api);
  fault(async (call, next) => {
    const response = await next();
    if (call.path === install && call.body.note.endsWith(":member-02")) {
      const status = state().releases["qwen-dual/qwen-dual-02"].status;
      status.planStatus.phase = "applying";
      status.planStatus.startedAt = state().runs[0].startedAt;
      throw new TypeError("response lost before plan status update");
    }
    return response;
  });
  assert.equal((await continueOperation(api, operation)).phase, "complete");
  assert.equal(writes(install).length, 2);
});

test("an existing release with unreadable state is never treated as missing", async (t) => {
  const { api, fault, writes } = harness(t);
  const operation = await begin(api);
  fault((call, next) => call.path.endsWith("qwen-dual-01/status")
    ? Response.json({ namespace: "qwen-dual", release: "qwen-dual-01", exists: true, revision: 0 })
    : next());
  const failed = await continueOperation(api, operation);
  assert.match(failed.error, /无法确认实际 release 是否缺失/);
  assert.equal(writes(install).length, 0);
  assert.equal(writes(apply).length, 0);
});

test("Fleet retry never repeats member writes and rejects a replaced Fleet UID", async (t) => {
  const { api, state, fault, writes } = harness(t);
  const operation = await begin(api);
  let unavailable = true;
  fault((call, next) => {
    if (call.path === fleetPath && call.method === "POST" && unavailable) {
      unavailable = false;
      return responseError(503, "Fleet configuration is temporarily unavailable", "FleetUnavailable");
    }
    return next();
  });
  const failed = await continueOperation(api, operation);
  assert.equal(failed.phase, "failed");
  assert.equal(failed.fleetSubmitted, true);
  const done = await continueOperation(api, failed);
  assert.equal(done.phase, "complete");
  assert.equal(writes(install).length, 2);
  assert.equal(writes(apply).length, 0);
  assert.equal(writes(fleetPath).length, 2);
  state().fleets[0].metadata.uid = "replaced";
  const conflict = await continueOperation(api, { ...done, phase: "publishing" });
  assert.equal(conflict.phase, "failed");
  assert.match(conflict.error, /无法确认属于本次操作/);
  assert.equal(writes(fleetPath).length, 2);
});

test("a hand-created Fleet is not claimed even with matching member names and model", async (t) => {
  const { api, state, writes } = harness(t);
  const operation = await begin(api);
  const done = await continueOperation(api, operation);
  delete state().fleets[0].creation;
  const resumed = await continueOperation(api, { ...done, phase: "publishing" });
  assert.equal(resumed.phase, "failed");
  assert.match(resumed.error, /无法确认属于本次操作/);
  assert.equal(writes(install).length, 2);
  assert.equal(writes(fleetPath).length, 1);
});

test("deployment never mutates before a progress record can be persisted", async (t) => {
  const { api, writes } = harness(t);
  const operation = await begin(api);
  const result = await executeCreation(api, operation, (record) => {
    if (record.members[0].submitted) throw new Error("storage unavailable");
  });
  assert.equal(result.phase, "failed");
  assert.match(result.error, /storage unavailable/);
  assert.equal(writes(install).length, 0);
  assert.equal(writes(fleetPath).length, 0);
});

test("multi-node recipes require an instance's cards to fit actual node distribution", () => {
  const group = { id: "test", vendor: "nvidia", product: "H800", resource: "nvidia.com/gpu", totalCards: 12, cardsByNode: [8, 2, 2] };
  const recipe = { id: "dual", vendor: "nvidia", gpuProducts: ["H800"], gpusPerNode: 4, nodes: 2 };
  assert.match(resourceRange({ groupId: "test", recipeId: "dual", minCards: 8, maxCards: 8 }, recipe, group).error, /无法部署/);
  const fragmented = { ...group, totalCards: 16, cardsByNode: [8, 8], freeCards: 8, freeByNode: [6, 2] };
  const selection = { groupId: "test", recipeId: "dual", minCards: 8, maxCards: 16 };
  assert.match(resourceRange(selection, recipe, fragmented).error, /需要 8 张 GPU，当前空闲 8 张，空闲卡分布/);
  assert.deepEqual(resourceRange(selection, recipe, { ...fragmented, freeByNode: [4, 4] }), {
    minReplicas: 1, maxReplicas: 2, error: undefined,
  });
});

test("submission asks Swiss to check live GPU capacity and preserves its refusal", async (t) => {
  const { api, writes, fault } = harness(t);
  const operation = await begin(api);
  fault((call, next) => call.path === install
    ? responseError(409, "H800: requires 2 GPUs, currently free 0")
    : next());
  const blocked = await continueOperation(api, operation);
  assert.equal(blocked.phase, "failed");
  assert.match(blocked.members[0].error, /requires 2 GPUs, currently free 0/);
  assert.deepEqual(writes(install).map(({ applyFlags }) => applyFlags), [{ requireFreeGPUProduct: "H800" }]);
  assert.equal(writes(fleetPath).length, 0);
});

test("deletion is confirmed, scoped and remains queryable after the Fleet disappears", async () => {
  let state = newMockState([{
    metadata: { name: "delete-me", namespace: "llm-route", uid: "delete-uid", generation: 1, creationTimestamp: "2026-11-30T00:00:00Z" },
    spec: { modelName: "mock", members: [] },
    creation: { request: { name: "delete-me", modelName: "mock", members: [{ name: "h800", namespace: "models", release: "member" }] } },
  }]);
  const calls = [];
  const base = mockTransport(() => state, (next) => { state = next; });
  const api = createApi(async (path, init) => { calls.push([path, init]); return base(path, init); }, {
    id: "gpu-a", label: "GPU A", swissPrefix: "/api/inference-fleets/targets/gpu-a/deploy", canDeploy: true, canShutdown: true, canDelete: true,
  });
  const metadata = state.fleets[0].metadata;
  assert.equal(await api.getFleetDeletion(metadata), null);
  await assert.rejects(api.startFleetDeletion(metadata, "wrong"), { status: 409 });
  const queued = await api.startFleetDeletion(metadata, "delete-me");
  assert.equal(queued.phase, "pending");
  assert.deepEqual(JSON.parse(calls.at(-1)[1].body), { uid: "delete-uid", generation: 1, confirmName: "delete-me" });
  assert.equal(calls.at(-1)[0], `${fleetDetail("llm-route", "delete-me")}/deletion?target=gpu-a`);
  let operation;
  for (let i = 0; i < 5; i++) operation = await api.getFleetDeletion(metadata);
  assert.equal(operation.phase, "completed");
  assert.equal(state.fleets.length, 0);
  assert.equal((await api.getFleetDeletion(metadata)).phase, "completed");
  assert.equal(calls.at(-1)[0], `${fleetDetail("llm-route", "delete-me")}/deletion?target=gpu-a&uid=delete-uid`);
});

test("deletion never treats unrelated 404s or another Fleet's progress as absence", async () => {
  const metadata = { name: "delete-me", namespace: "llm-route", uid: "delete-uid" };
  const absent = createApi(async () => Response.json({ error: "unknown target", code: "FleetTargetNotFound" }, { status: 404 }));
  await assert.rejects(absent.getFleetDeletion(metadata), { code: "FleetTargetNotFound" });
  const wrong = createApi(async () => Response.json({ id: "op", fleetUID: "different", phase: "completed" }));
  await assert.rejects(wrong.getFleetDeletion(metadata), /不匹配或格式无效/);
});

test("saved deployment YAML refreshes the plan and Diff and survives creation's recompose", async (t) => {
  const { api, state, writes } = harness(t);
  const operation = await begin(api);
  const member = operation.preview.members[0];
  const values = planValues(member.plan);
  values.extraArgs = ["--tp-size=2", "--mem-fraction-static=0.9"];
  values.env = [{ name: "CUSTOM_ENV", value: "on" }];
  values.resources = { limits: { memory: "64Gi" } };
  const updated = await saveDeploymentYaml(api, member, stringifyYAML(values));
  assert.notEqual(updated.planHash, member.planHash);
  assert.equal(updated.diff.planHash, updated.planHash);
  assert.equal(updated.planRequest.version, member.plan.source.version);
  assert.equal(updated.planRequest.chartVersion, member.plan.chart.version);
  assert.match(updated.planRequest.editsYAML, /mem-fraction-static=0.9/);
  assert.match(updated.diff.output, /CUSTOM_ENV/);
  assert.equal(writes(install).length, 0, "saving a preview must not install a release");
  assert.equal(member.planRequest.editsYAML, undefined, "the original preview remains untouched");
  operation.preview.members[0] = updated;
  const completed = await continueOperation(api, operation);
  assert.equal(completed.phase, "complete");
  const installed = state().releases[`${member.namespace}/${member.release}`];
  assert.deepEqual(planValues(installed.plan).extraArgs, values.extraArgs);
  assert.deepEqual(planValues(installed.plan).env, values.env);
  assert.deepEqual(JSON.parse(JSON.stringify(planValues(installed.plan).resources)), values.resources);
  assert.equal(writes(install)[0].planHash, updated.planHash);
  assert.equal(planValues(state().releases["qwen-dual/qwen-dual-02"].plan).extraArgs, undefined);
});

test("successive YAML saves replace lists, retain earlier edits and clear removed inherited values", async (t) => {
  const { api } = harness(t);
  const member = (await begin(api)).preview.members[0];
  const values = planValues(member.plan);
  delete values.schedulingProfile;
  values.extraArgs = ["--tp-size=2", "--mem-fraction-static=0.85"];
  values.custom = { enabled: true };
  const first = await saveDeploymentYaml(api, member, stringifyYAML(values));
  assert.equal(first.plan.layers.edit.schedulingProfile, null);
  assert.equal(first.plan.layers.edit.model, undefined, "unchanged recipe settings must not be pinned into the edit layer");
  const next = planValues(first.plan);
  next.extraArgs = ["--tp-size=4"];
  const second = await saveDeploymentYaml(api, first, stringifyYAML(next));
  assert.deepEqual(planValues(second.plan).extraArgs, ["--tp-size=4"]);
  assert.equal(planValues(second.plan).custom.enabled, true);
  assert.equal(second.plan.layers.edit.schedulingProfile, null);
  assert.equal(member.plan.layers.edit, undefined);
});

test("an unchanged YAML save keeps the plan without issuing compose or Diff requests", async (t) => {
  const { api, calls } = harness(t);
  const member = (await begin(api)).preview.members[0];
  const before = calls.length;
  assert.equal(await saveDeploymentYaml(api, member, stringifyYAML(planValues(member.plan))), member);
  assert.equal(calls.length, before);
});

test("a failed YAML submission keeps the original preview and never installs", async (t) => {
  const { api, fault, writes } = harness(t);
  const member = (await begin(api)).preview.members[0];
  const original = structuredClone(member);
  fault((call, next) => call.path === `${deployPath}/diff` ? responseError(502, "Diff unavailable") : next());
  const values = { ...planValues(member.plan), extraArgs: ["--tp-size=2"] };
  await assert.rejects(saveDeploymentYaml(api, member, stringifyYAML(values)), /Diff unavailable/);
  assert.deepEqual(member, original);
  assert.equal(writes(install).length, 0);
});

test("service names remain unchanged and invalid or reserved names stop before requests", async (t) => {
  const { api, calls } = harness(t);
  const site = await api.loadWizard();
  const model = (await api.loadCatalog(draft.catalog)).find(({ name }) => name === draft.model);
  const data = { ...site, model, gpuGroups: await api.loadGpuGroups(site.clusterName) };
  for (const name of ["qwen-chat", "a", "a".repeat(50)]) {
    const preview = await previewCreation(api, data, { ...draft, fleetName: name, modelName: name });
    assert.equal(preview.input.fleetName, name);
    assert.equal(preview.input.namespace, name);
    assert.ok(preview.members.every((member) => member.namespace === name));
  }
  for (const name of ["", "Qwen", "模型", "qwen/chat", "qwen_chat", "qwen.chat", "1qwen", "-qwen", "qwen-", "a".repeat(51), "default", "llm-route", "kube-custom", data.fleetNamespace]) {
    const before = calls.length;
    await assert.rejects(previewCreation(api, data, { ...draft, fleetName: name, modelName: name }), { message: validateServiceName(name, data.fleetNamespace) });
    assert.equal(calls.length, before, name);
  }
});

test("duplicate Fleet names and legacy aliases block preview before plans", async (t) => {
  const { api, state, calls } = harness(t, { seed: true });
  const fleet = state().fleets[0];
  for (const name of [fleet.metadata.name, fleet.spec.modelName]) {
    const before = calls.length;
    await assert.rejects(begin(api, { ...draft, fleetName: name, modelName: name }), /已存在/);
    assert.equal(calls.slice(before).some((call) => call.path.endsWith("/plan")), false);
  }
});

test("a namespace occupied after preview blocks creation before install", async (t) => {
  const { api, state, writes } = harness(t);
  const operation = await begin(api);
  state().namespaces = { [draft.fleetName]: { uid: "another-namespace" } };
  const result = await continueOperation(api, operation);
  assert.notEqual(result.phase, "complete");
  assert.deepEqual(writes(install), []);
  assert.deepEqual(writes(fleetPath), []);
});

test("catalog model names generate valid service defaults", () => {
  const cases = [
    ["Qwen3.8-27B-FP8", "qwen3-8-27b-fp8"],
    ["org/DeepSeek_V3.1", "org-deepseek-v3-1"],
    ["360-zhinao", "m-360-zhinao"],
    ["A".repeat(60), "a".repeat(50)],
    ["a".repeat(49) + ".tail", "a".repeat(49)],
    ["default", "default-svc"],
    ["llm-route", "llm-route-svc"],
    ["kube-system", "m-kube-system-svc"],
    ["--Hello...__World!!", "hello-world"],
    ["模型!@", "model-service"],
    ["", "model-service"],
  ];
  for (const [raw, expected] of cases) {
    const name = defaultServiceName(raw);
    assert.equal(name, expected);
    assert.equal(validateServiceName(name), undefined);
  }
  const reservedNames = ["default-svc", "default-svc-2-svc"];
  const collisionName = defaultServiceName("default", reservedNames);
  assert.ok(!reservedNames.includes(collisionName));
  assert.equal(validateServiceName(collisionName), undefined);
  for (const reserved of ["fleet-system", "a".repeat(50), "kube-system"]) {
    const name = defaultServiceName(reserved, [reserved]);
    assert.ok(name.endsWith("-svc"));
    assert.equal(validateServiceName(name, reserved), undefined);
  }
});

test("service name validation shares preview trimming, format and namespace rules", () => {
  for (const name of ["a", "qwen3-8-27b-fp8", "a".repeat(50), "  qwen-chat  "]) {
    assert.equal(validateServiceName(name), undefined);
  }
  for (const name of ["", "  ", "Qwen", "qwen.chat", "a_b", "模型", "360-zhinao", "-a", "a-", "a".repeat(51)]) {
    assert.match(validateServiceName(name), /服务名称/);
  }
  for (const name of ["default", "llm-route", "kube-system", "kube-custom", "fleet-system"]) {
    assert.match(validateServiceName(name, "fleet-system"), /保留命名空间/);
  }
});
