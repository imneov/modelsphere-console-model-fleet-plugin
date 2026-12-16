import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
registerHooks({ resolve(specifier, context, next) { return next(context.parentURL?.endsWith(".ts") && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const { applyMemberConfigSave, projectMemberConfig, syncCommonMemberConfig, rebindMemberConfigDraft } = await import("../src/memberConfig.ts");
const { saveDeploymentYaml } = await import("../src/deploymentYaml.ts");
const { stringify } = await import("yaml");
const group = { id: "h800", vendor: "nvidia", product: "H800", resource: "nvidia.com/gpu", totalCards: 16, freeCards: 16, cardsByNode: [8, 8] };
const recipe = { id: "tp2", version: "1", vendor: "nvidia", gpuProducts: ["H800"], gpusPerNode: 2, nodes: 1 };
function fixture() {
  const selection = { groupId: group.id, recipeId: recipe.id, recipeVersion: recipe.version, minCards: 2, maxCards: 2 };
  const request = { model: "qwen", variant: recipe.id, version: "1", release: "demo-01", namespace: "demo", serviceId: "demo-01", gpuProducts: ["H800"], gpuResource: group.resource, overrides: {} };
  const plan = { apiVersion: "v1", hash: "hash", release: { name: request.release, namespace: request.namespace }, source: { model: "qwen", variant: recipe.id, version: "1" }, chart: { name: "vllm", version: "1" }, layers: { form: { model: { name: "served", gpus: 2, size: 1 }, modelRoute: { enabled: true }, replicaCount: 1, scaler: { enabled: false } } } };
  const diff = { planHash: plan.hash, exists: false, changed: true, revision: 0, output: "resources" };
  const member = { id: "member-01", groupId: group.id, selection, release: request.release, namespace: request.namespace, planRequest: request, plan, diff, planHash: plan.hash, device: "H800", minReplicas: 1, maxReplicas: 1, applyWith: "helm", warnings: [] };
  const other = { ...structuredClone(member), id: "member-02", groupId: "a100", release: "demo-02" };
  const preview = { input: { modelName: "served", members: [selection, { ...selection, groupId: "a100" }] }, members: [member, other] };
  const result = { selection: { ...selection }, planRequest: structuredClone(request), plan: structuredClone(plan), diff: structuredClone(diff), device: "H800", minReplicas: 1, maxReplicas: 1, applyWith: "helm", warnings: [] };
  return { member, preview, result };
}

test("a member commit is atomic and preserves the second member and selection by identity", () => {
  const { preview, result } = fixture();
  const before = structuredClone(preview);
  result.plan.layers.form.model.gpus = 4;
  result.plan.layers.form.replicaCount = 2;
  result.selection.minCards = result.selection.maxCards = 8;
  result.minReplicas = result.maxReplicas = 2;
  const next = applyMemberConfigSave(preview, "member-01", result, group, recipe);
  assert.equal(next.members[0].selection.minCards, 8);
  assert.equal(next.members[0].customized, true);
  assert.equal(next.members[1], preview.members[1]);
  assert.equal(next.input.members[1], preview.input.members[1]);
  assert.deepEqual(preview, before);
});

test("changing recipe and version commits the matching selection and final topology", () => {
  const { preview, result } = fixture();
  const changed = { ...recipe, id: "tp4", version: "2", gpusPerNode: 4 };
  Object.assign(result.planRequest, { variant: changed.id, version: changed.version });
  Object.assign(result.plan.source, { variant: changed.id, version: changed.version });
  Object.assign(result.selection, { recipeId: changed.id, recipeVersion: changed.version, minCards: 4, maxCards: 4 });
  result.plan.layers.form.model.gpus = 4;
  const next = applyMemberConfigSave(preview, "member-01", result, group, changed);
  assert.equal(next.members[0].variant, changed.id);
  assert.deepEqual(next.input.members[0], { ...result.selection, groupId: group.id });
});

test("TP/PP, LWS, scaling and PD counts come from final plan layers", () => {
  const { member, result } = fixture();
  const project = () => projectMemberConfig(member, result.planRequest, result.plan, result.diff, "served", group, recipe);
  result.plan.layers.form.model.size = 2;
  assert.equal(project().selection.maxCards, 4);
  result.plan.layers.edit = { lws: { enabled: true, size: 2, replicas: 2 } };
  assert.equal(project().selection.maxCards, 8);
  result.plan.layers.edit = { pd: { enabled: true, prefill: { gpus: 2, replicas: 1, size: 2 }, decode: { gpus: 2, replicas: 2, size: 1 } }, replicaCount: 2 };
  assert.equal(project().selection.maxCards, 16);
  result.plan.layers.edit.pd.colocate = true;
  assert.equal(project().selection.maxCards, 16);
  result.plan.layers.edit = { scaler: { enabled: true, minReplicas: 1, maxReplicas: 3 } };
  assert.equal(project().selection.minCards, 4);
  assert.equal(project().selection.maxCards, 12);
});

test("invalid identity, Diff, GPU, capacity and summary all reject without mutating the preview", () => {
  const cases = [
    (r) => { r.planRequest.namespace = "other"; },
    (r) => { r.plan.release.name = "other"; },
    (r) => { r.plan.layers.form.model.name = "other"; },
    (r) => { r.diff.planHash = "other"; },
    (r) => { r.diff.exists = true; },
    (r) => { r.diff.changed = false; },
    (r) => { r.planRequest.gpuProducts = ["A100"]; },
    (r) => { r.plan.layers.form.model.gpuResource = "amd.com/gpu"; },
    (r) => { r.plan.layers.form.nodeSelector = { "nvidia.com/gpu.product": "A100" }; },
    (r) => { r.plan.layers.form.replicaCount = 100; },
    (r) => { r.plan.layers.form.replicaCount = 0; },
    (r) => { r.selection.minCards = 3; },
    (r) => { r.minReplicas = 3; },
    (r) => { r.plan.source.variant = "unresolved"; },
  ];
  for (const change of cases) {
    const { preview, result } = fixture();
    const before = structuredClone(preview);
    change(result);
    assert.throws(() => applyMemberConfigSave(preview, "member-01", result, group, recipe));
    assert.deepEqual(preview, before);
  }
});

test("YAML saves use the same projection, update cards and reject invalid serving identity", async () => {
  const { member, result } = fixture();
  let composed;
  const api = { compose: async (request) => { composed = request; return result.plan; }, diff: async () => result.diff };
  result.plan.layers.form.replicaCount = 2;
  const updated = await saveDeploymentYaml(api, member, stringify(result.plan.layers.form), { group, recipe, modelName: "served" });
  assert.equal(updated.minReplicas, 2);
  assert.equal(updated.selection.minCards, 4);
  assert.ok(composed.editsYAML.includes("replicaCount: 2"));
  result.plan.layers.form.model.name = "other";
  await assert.rejects(saveDeploymentYaml(api, member, stringify(result.plan.layers.form), { group, recipe, modelName: "served" }), /模型名/);
  assert.equal(member.minReplicas, 1);
});

test("failed or cancelled edits leave the original member and all other members unchanged", async () => {
  const { member, preview, result } = fixture();
  const before = structuredClone(preview);
  const cancelledDraft = structuredClone(result);
  cancelledDraft.plan.layers.form.replicaCount = 2;
  assert.deepEqual(preview, before);
  const api = { compose: async () => { throw new Error("compose failed"); } };
  await assert.rejects(saveDeploymentYaml(api, member, stringify(cancelledDraft.plan.layers.form)), /compose failed/);
  assert.deepEqual(preview, before);
});

test("multi-node replicas use distinct nodes without stranding the largest node", () => {
  const { member, result } = fixture();
  result.plan.layers.form.model.size = 2;
  result.plan.layers.form.replicaCount = 4;
  const projected = projectMemberConfig(member, result.planRequest, result.plan, result.diff, "served", { ...group, cardsByNode: [8, 4, 4] }, recipe);
  assert.equal(projected.selection.maxCards, 16);
});

test("configured GPU product aliases remain valid while other product bindings are rejected", () => {
  const { member, result } = fixture();
  const aliases = { ...group, labelKey: "accelerator.example/type", productValues: ["module-8"] };
  result.plan.layers.form.affinity = { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: aliases.labelKey, operator: "In", values: [group.product, "module-8"] }] }] } } };
  assert.doesNotThrow(() => projectMemberConfig(member, result.planRequest, result.plan, result.diff, "served", aliases, recipe));
  result.plan.layers.form.nodeSelector = { [aliases.labelKey]: "A100" };
  assert.throws(() => projectMemberConfig(member, result.planRequest, result.plan, result.diff, "served", aliases, recipe), /显卡型号/);
});

test("common sync copies portable controls and cache but preserves member identity, topology, images and invalid YAML", () => {
  const target = { groupId: "a100", selection: { recipeId: "tp4", minCards: 4, maxCards: 4 }, engine: "vllm", changedCount: 0, editorState: { form: { edits: "model:\n  gpus: 4\n", cart: false, localPath: "/old", cache: false, images: { image: "local" }, replicaCount: "2", gpuProducts: ["A100"] }, recovery: { enabled: false } } };
  const source = { groupId: "h800", selection: { recipeId: "tp2", minCards: 2, maxCards: 2 }, engine: "vllm", changedCount: 3, editorState: { form: { edits: "localKVOffload:\n  enabled: true\nmodel:\n  gpus: 2\n", cart: true, localPath: "/new", cache: true, images: { image: "source" }, replicaCount: "9", gpuProducts: ["H800"] }, recovery: { enabled: true } } };
  const next = syncCommonMemberConfig(source, target);
  assert.equal(next.editorState.form.cart, true);
  assert.equal(next.editorState.form.localPath, "/new");
  assert.equal(next.editorState.form.cache, true);
  assert.equal(next.editorState.recovery.enabled, true);
  assert.match(next.editorState.form.edits, /enabled: true/);
  assert.match(next.editorState.form.edits, /gpus: 4/);
  assert.deepEqual(next.editorState.form.images, target.editorState.form.images);
  assert.equal(next.editorState.form.replicaCount, "2");
  assert.deepEqual(next.selection, target.selection);
  assert.equal(next.planRequest, undefined);
  assert.equal(target.editorState.form.cart, false);
  assert.throws(() => syncCommonMemberConfig({ ...source, error: "invalid YAML" }, target), /修正/);
  assert.throws(() => syncCommonMemberConfig({ ...source, editorState: { ...source.editorState, form: { edits: "broken: [" } } }, target));
});

test("final rebinding composes a fresh identity and Diff while preserving edits and explicit model path", async () => {
  const { member, result } = fixture();
  const draft = { groupId: group.id, selection: result.selection, changedCount: 2, initialLocalPath: "/default", planRequest: { ...result.planRequest, release: "draft-member", namespace: "draft", serviceId: "draft-member", localPath: "/custom", overrides: { serviceId: "draft-member", model: { name: "old-name" } }, editsYAML: "serviceId: draft-member\nmodel:\n  name: old-name\nreplicaCount: 2\n" } };
  const target = { ...member, release: "renamed-03", namespace: "renamed", planRequest: { ...member.planRequest, release: "renamed-03", namespace: "renamed", serviceId: "renamed-03", localPath: "/default" } };
  const requests = [];
  const api = { compose: async (request) => {
    requests.push(request);
    return { ...result.plan, hash: `fresh-${requests.length}`, release: { name: request.release, namespace: request.namespace }, layers: { form: { model: { name: "new-model", gpus: 2, size: 1, localPath: request.localPath }, serviceId: request.release, modelRoute: { enabled: true }, replicaCount: 2, scaler: { enabled: false } } } };
  }, diff: async (hash) => ({ ...result.diff, planHash: hash }) };
  const updated = await rebindMemberConfigDraft(api, target, draft, group, recipe, "new-model", { nginxService: "gateway" });
  assert.equal(requests[0].localPath, "/custom");
  assert.equal(requests[0].namespace, "renamed");
  assert.equal(requests[0].serviceId, "renamed-03");
  assert.equal(requests[0].overrides.model.name, "new-model");
  assert.equal(requests[0].overrides.modelRoute.nginxService, "gateway");
  assert.doesNotMatch(requests[0].editsYAML, /draft-member|old-name/);
  assert.equal(updated.selection.minCards, 4);
  assert.equal(updated.diff.planHash, updated.planHash);
  assert.equal(updated.planHash, "fresh-1");
  await rebindMemberConfigDraft(api, { ...target, planRequest: { ...target.planRequest, localPath: "/review" } }, draft, group, recipe, "new-model");
  assert.equal(requests[1].localPath, "/review");
  assert.equal(draft.planRequest.namespace, "draft");
  await assert.rejects(rebindMemberConfigDraft(api, target, { ...draft, error: "invalid YAML" }, group, recipe, "new-model"), /invalid YAML/);
});

test("common sync converts supported cross-engine host KV without copying engine-specific cache sizing", () => {
  const source = { groupId: "a", selection: {}, changedCount: 1, engine: "vllm", editorState: { form: { edits: "localKVOffload:\n  enabled: true\n  mooncakeStore:\n    globalSegmentSize: 64GB\n" }, recovery: {} } };
  const target = { groupId: "b", selection: {}, changedCount: 0, engine: "sglang", editorState: { form: { edits: "localKVOffload:\n  enabled: false\n  hicache:\n    size: 12\n" }, recovery: {} } };
  const next = syncCommonMemberConfig(source, target);
  assert.match(next.editorState.form.edits, /enabled: true/);
  assert.match(next.editorState.form.edits, /size: 12/);
  assert.doesNotMatch(next.editorState.form.edits, /globalSegmentSize/);
});

test("final member projection rejects invalid recovery and colocated PD shared KV", () => {
  for (const gateway of [
    { enabled: true, config: { continuationModel: "qwen", stallIdleTimeoutSeconds: "abc" } },
    { enabled: true, config: { continuationModel: "qwen", stallIdleTimeoutSeconds: 10 } },
  ]) {
    const { member, result } = fixture();
    result.plan.chart = { name: "vllm", version: "0.8.9" };
    result.plan.layers.form.continuationGateway = gateway;
    result.plan.layers.form.cart = { enabled: false };
    assert.throws(() => projectMemberConfig(member, result.planRequest, result.plan, result.diff, "served", group, recipe), /恢复/);
  }
  const { member, result } = fixture();
  result.plan.layers.edit = { pd: { enabled: true, colocate: true, prefill: { gpus: 2 }, decode: { gpus: 2 } }, storageKVOffload: { enabled: true, storage_backend: "mooncake" } };
  assert.throws(() => projectMemberConfig(member, result.planRequest, result.plan, result.diff, "served", group, recipe), /KV/);
});

test("sync preserves explicit YAML recovery intent and rejects incompatible recipient recovery or KV", () => {
  const source = { groupId: "a", selection: {}, changedCount: 1, engine: "vllm", editorState: { form: { cart: true, edits: "continuationGateway:\n  enabled: true\n  config:\n    continuationModel: qwen\n    stallIdleTimeoutSeconds: 10\n" }, recovery: { enabled: false, configured: false } } };
  const target = { groupId: "b", selection: {}, changedCount: 0, engine: "sglang", capabilities: { engine: "sglang", chart: { name: "sglang", version: "0.8.11" }, sharedKvBackends: [], baseValues: { cart: { enabled: true } } }, editorState: { form: { cart: true, edits: "" }, recovery: { enabled: false, configured: false } } };
  const next = syncCommonMemberConfig(source, target);
  assert.match(next.editorState.form.edits, /continuationGateway:/);
  assert.match(next.editorState.form.edits, /continuationModel: qwen/);
  assert.throws(() => syncCommonMemberConfig(source, { ...target, capabilities: { ...target.capabilities, chart: { name: "sglang", version: "0.8.1" } } }), /恢复/);
  assert.throws(() => syncCommonMemberConfig({ ...source, editorState: { ...source.editorState, form: { ...source.editorState.form, edits: source.editorState.form.edits + "cart:\n  enabled: false\n" } } }, target), /恢复/);
  const shared = { ...source, engine: "sglang", editorState: { form: { edits: "storageKVOffload:\n  enabled: true\n  storage_backend: mooncake\n" }, recovery: {} } };
  assert.throws(() => syncCommonMemberConfig(shared, { ...target, capabilities: { ...target.capabilities, baseValues: { pd: { enabled: true, colocate: true } }, sharedKvBackends: ["mooncake"] } }), /KV/);
  assert.throws(() => syncCommonMemberConfig(shared, target), /KV/);
});

test("a final draft pinned to one node cannot spend capacity from another node", async () => {
  const { member, result } = fixture();
  const draft = { groupId: group.id, selection: result.selection, changedCount: 1, planRequest: result.planRequest, capabilities: { engine: "vllm", chart: { name: "vllm", version: "1" }, sharedKvBackends: [], baseValues: {}, pinnedNode: { name: "gpu-one", cards: 8, freeCards: 8 } } };
  result.plan.layers.form.replicaCount = 8;
  result.plan.layers.form.nodeSelector = { "kubernetes.io/hostname": "gpu-one" };
  const api = { compose: async () => result.plan, diff: async () => result.diff };
  await assert.rejects(rebindMemberConfigDraft(api, member, draft, group, recipe, "served"), /容量/);
  result.plan.layers.form.replicaCount = 4;
  const next = await rebindMemberConfigDraft(api, member, draft, group, recipe, "served");
  assert.equal(next.selection.maxCards, 8);
  result.plan.layers.form.nodeSelector = { "kubernetes.io/hostname": "another-node" };
  await assert.rejects(rebindMemberConfigDraft(api, member, draft, group, recipe, "served"), /指定节点/);
});

test("rebindMemberConfigDraft clears stale autoModelLabelKey when path no longer resolves and updates PD affinityReplace", async () => {
  const { member, result } = fixture();
  const baseOverrides = {
    affinity: {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [
            {
              matchExpressions: [
                { key: "topology.kubernetes.io/zone", operator: "In", values: ["az-1"] },
                { key: "nvidia.com/gpu.product", operator: "In", values: ["H100"] },
                { key: "model.modelsphere.dev/Old-Model-11111111", operator: "In", values: ["ready"] },
              ],
            },
          ],
        },
      },
    },
    pd: {
      prefill: {
        affinityReplace: {
          nodeAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: {
              nodeSelectorTerms: [
                {
                  matchExpressions: [
                    { key: "nvidia.com/gpu.product", operator: "In", values: ["H100"] },
                    { key: "model.modelsphere.dev/Old-Model-11111111", operator: "In", values: ["ready"] },
                  ],
                },
              ],
            },
          },
        },
      },
      decode: {
        affinityReplace: {
          nodeAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: {
              nodeSelectorTerms: [
                {
                  matchExpressions: [
                    { key: "nvidia.com/gpu.product", operator: "In", values: ["H100"] },
                    { key: "model.modelsphere.dev/Old-Model-11111111", operator: "In", values: ["ready"] },
                  ],
                },
              ],
            },
          },
        },
      },
    },
  };
  const draft = {
    groupId: group.id,
    selection: result.selection,
    changedCount: 1,
    autoModelLabelKey: "model.modelsphere.dev/Old-Model-11111111",
    planRequest: { ...result.planRequest, overrides: baseOverrides },
    capabilities: { engine: "vllm", chart: { name: "vllm", version: "1" }, sharedKvBackends: [], baseValues: {} },
  };
  const composed = [];
  const api = {
    compose: async (req) => {
      composed.push(req);
      return result.plan;
    },
    diff: async () => result.diff,
  };

  // 1. No eligible label resolved -> stale auto label removed from affinity & PD affinityReplace while user/GPU affinity remains.
  await rebindMemberConfigDraft(api, member, draft, group, recipe, "served", undefined, undefined);
  const clearedOverrides = composed.at(-1).overrides;
  assert.deepEqual(
    clearedOverrides.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions,
    [
      { key: "topology.kubernetes.io/zone", operator: "In", values: ["az-1"] },
      { key: "nvidia.com/gpu.product", operator: "In", values: ["H100"] },
    ],
  );
  assert.deepEqual(
    clearedOverrides.pd.prefill.affinityReplace.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions,
    [{ key: "nvidia.com/gpu.product", operator: "In", values: ["H100"] }],
  );
  assert.deepEqual(
    clearedOverrides.pd.decode.affinityReplace.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions,
    [{ key: "nvidia.com/gpu.product", operator: "In", values: ["H100"] }],
  );

  // 2. Switching to a new label (even across prefixes) replaces the old label in top-level affinity and PD role replacements.
  await rebindMemberConfigDraft(api, member, draft, group, recipe, "served", undefined, "custom.dev/New-Model-22222222");
  const updatedOverrides = composed.at(-1).overrides;
  assert.deepEqual(
    updatedOverrides.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions,
    [
      { key: "topology.kubernetes.io/zone", operator: "In", values: ["az-1"] },
      { key: "nvidia.com/gpu.product", operator: "In", values: ["H100"] },
      { key: "custom.dev/New-Model-22222222", operator: "In", values: ["ready"] },
    ],
  );
  assert.deepEqual(
    updatedOverrides.pd.prefill.affinityReplace.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions,
    [
      { key: "nvidia.com/gpu.product", operator: "In", values: ["H100"] },
      { key: "custom.dev/New-Model-22222222", operator: "In", values: ["ready"] },
    ],
  );
  assert.deepEqual(
    updatedOverrides.pd.decode.affinityReplace.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions,
    [
      { key: "nvidia.com/gpu.product", operator: "In", values: ["H100"] },
      { key: "custom.dev/New-Model-22222222", operator: "In", values: ["ready"] },
    ],
  );

  // 3. Top-level required nodeAffinity in user editsYAML also receives (and clears) the model label without dropping user zone rules.
  const yamlDraft = {
    ...draft,
    planRequest: {
      ...draft.planRequest,
      editsYAML: [
        "affinity:",
        "  nodeAffinity:",
        "    requiredDuringSchedulingIgnoredDuringExecution:",
        "      nodeSelectorTerms:",
        "        - matchExpressions:",
        "            - key: topology.kubernetes.io/zone",
        "              operator: In",
        "              values: [az-2]",
        "            - key: nvidia.com/gpu.product",
        "              operator: In",
        "              values: [H100]",
      ].join("\n"),
    },
  };
  await rebindMemberConfigDraft(api, member, yamlDraft, group, recipe, "served", undefined, "model.modelsphere.dev/Yaml-Model-33333333");
  const yamlWithModel = composed.at(-1).editsYAML;
  assert.match(yamlWithModel, /topology\.kubernetes\.io\/zone/);
  assert.match(yamlWithModel, /model\.modelsphere\.dev\/Yaml-Model-33333333/);
});
