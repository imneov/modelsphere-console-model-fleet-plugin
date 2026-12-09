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

const { parsePdSpec, validateMemberPlan } = await import("../src/api.ts");
const {
  isPdRecipe,
  recipeCapacityError,
  recipeResourceLabel,
  recipeUnitCards,
  recipeUnitNodes,
  resourceRange,
} = await import("../src/creation.ts");

test("parsePdSpec computes total GPUs and nodes for distributed, multi-node, and colocated PD recipes", () => {
  const singleNodePerRole = parsePdSpec({
    pd: {
      enabled: true,
      colocate: false,
      prefill: { gpus: "8", replicas: 2 },
      decode: { gpus: "8", replicas: 1 },
    },
  });
  assert.deepEqual(singleNodePerRole, {
    colocate: false,
    prefillGpus: 8,
    prefillReplicas: 2,
    prefillSize: 1,
    decodeGpus: 8,
    decodeReplicas: 1,
    decodeSize: 1,
    totalGpus: 24,
    totalNodes: 3,
  });

  const multiNodePerRole = parsePdSpec({
    pd: {
      enabled: true,
      colocate: false,
      prefill: { gpus: "8", replicas: 2, size: 2 },
      decode: { gpus: "8", replicas: 1, size: 2 },
    },
  });
  assert.equal(multiNodePerRole?.totalNodes, 6);
  assert.equal(multiNodePerRole?.totalGpus, 48);

  const colocated = parsePdSpec({
    pd: {
      enabled: true,
      colocate: true,
      prefill: { gpus: 4, replicas: 1 },
      decode: { gpus: 4, replicas: 1 },
    },
  });
  assert.equal(colocated?.totalNodes, 1);
  assert.equal(colocated?.totalGpus, 8);

  assert.equal(parsePdSpec({ pd: { enabled: false, prefill: { gpus: 8 }, decode: { gpus: 8 } } }), undefined);
});

test("PD recipe capacity checks, resourceRange, and labels use real role GPU totals instead of placeholder gpus:1", () => {
  const pd = parsePdSpec({
    pd: {
      enabled: true,
      colocate: false,
      prefill: { gpus: "8", replicas: 2 },
      decode: { gpus: "8", replicas: 1 },
    },
  });
  const recipe = {
    id: "sglang-tp8-pd-6000d",
    version: "1.0.2",
    vendor: "nvidia",
    gpuProducts: ["NVIDIA-RTX-6000D"],
    gpusPerNode: 1,
    nodes: 1,
    topology: "pd",
    pd,
    engine: "sglang",
  };

  assert.equal(isPdRecipe(recipe), true);
  assert.equal(recipeUnitCards(recipe), 24);
  assert.equal(recipeUnitNodes(recipe), 3);
  assert.equal(recipeResourceLabel(recipe), "PD 分离 (2P+1D) · 3 节点 · 24 卡");

  const unresolved = { ...recipe, pd: undefined };
  assert.equal(recipeResourceLabel(unresolved), "PD 分离 · 按角色配置");
  assert.match(recipeCapacityError(unresolved, {
    id: "g1", vendor: "nvidia", product: "NVIDIA-RTX-6000D", resource: "nvidia.com/gpu",
    totalCards: 32, freeCards: 32, cardsByNode: [8, 8, 8, 8], freeByNode: [8, 8, 8, 8],
  }) ?? "", /PD 分离/);

  const tooSmall = {
    id: "g-small", vendor: "nvidia", product: "NVIDIA-RTX-6000D", resource: "nvidia.com/gpu",
    totalCards: 16, freeCards: 16, cardsByNode: [8, 8], freeByNode: [8, 8],
  };
  assert.match(recipeCapacityError(recipe, tooSmall) ?? "", /需要 24 张 GPU/);

  const fragmented = {
    id: "g-frag", vendor: "nvidia", product: "NVIDIA-RTX-6000D", resource: "nvidia.com/gpu",
    totalCards: 24, freeCards: 24, cardsByNode: [8, 8, 4, 4], freeByNode: [8, 8, 4, 4],
  };
  assert.match(recipeCapacityError(recipe, fragmented) ?? "", /节点要求/);

  const enough = {
    id: "g-ok", vendor: "nvidia", product: "NVIDIA-RTX-6000D", resource: "nvidia.com/gpu",
    totalCards: 32, freeCards: 24, cardsByNode: [8, 8, 8, 8], freeByNode: [8, 8, 8, 0],
  };
  assert.equal(recipeCapacityError(recipe, enough), undefined);
  assert.deepEqual(
    resourceRange({ groupId: enough.id, recipeId: recipe.id, minCards: 24, maxCards: 24 }, recipe, enough),
    { minReplicas: 1, maxReplicas: 1, error: undefined },
  );
  assert.match(
    resourceRange({ groupId: enough.id, recipeId: recipe.id, minCards: 8, maxCards: 8 }, recipe, enough).error ?? "",
    /固定为 24 卡/,
  );
});

test("validateMemberPlan accepts PD plans with pd.enabled and scaler disabled without replicaCount override", () => {
  const planRequest = {
    catalog: "upstreamv2",
    model: "deepseek-v4-flash-0731-nvfp4",
    variant: "sglang-tp8-pd-6000d",
    version: "1.0.2",
    release: "ds-pd-01",
    namespace: "ds-pd",
    serviceId: "ds-pd-01",
    gpuProducts: ["NVIDIA-RTX-6000D"],
    overrides: { model: { name: "ds-pd" }, modelRoute: { enabled: true }, scaler: { enabled: false } },
  };
  const plan = {
    apiVersion: "swiss/v1",
    hash: "sha256:pd",
    release: { name: "ds-pd-01", namespace: "ds-pd" },
    source: { catalogName: "upstreamv2", model: "deepseek-v4-flash-0731-nvfp4", variant: "sglang-tp8-pd-6000d", version: "1.0.2" },
    chart: { name: "sglang", version: "0.9.37" },
    engine: "sglang",
    profile: "testenv",
    layers: {
      catalog: {
        pd: { enabled: true, colocate: false, prefill: { gpus: "8", replicas: 2 }, decode: { gpus: "8", replicas: 1 } },
      },
      form: {
        model: { name: "ds-pd" },
        modelRoute: { enabled: true },
        scaler: { enabled: false },
      },
    },
  };
  assert.doesNotThrow(() => validateMemberPlan(plan, { planRequest, minReplicas: 1, maxReplicas: 1 }, "ds-pd"));
  assert.throws(
    () => validateMemberPlan(
      { ...plan, layers: { ...plan.layers, catalog: { pd: { enabled: false } } } },
      { planRequest, minReplicas: 1, maxReplicas: 1 },
      "ds-pd",
    ),
    /推理实例数范围不一致/,
  );
});
