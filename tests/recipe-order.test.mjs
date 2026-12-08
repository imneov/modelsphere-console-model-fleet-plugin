import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith(".ts") && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context);
    return next(specifier, context);
  },
});

const { defaultAvailableRecipe, matchingRecipes, recipeCapacityError, recipeInfo, recipeLabel, sortedGpuGroups } = await import("../src/creation.ts");
const { createApi } = await import("../src/api.ts");
const { mockTransport, newMockState } = await import("../preview/data.ts");
const group = (product) => ({ id: product, product, vendor: "nvidia", resource: "nvidia.com/gpu", totalCards: 8, cardsByNode: [8] });
const recipe = (id, extra = {}) => ({ id, version: "1.0.0", vendor: "nvidia", gpuProducts: ["H800"], gpusPerNode: 1, nodes: 1, ...extra });
const pair = (id, uplift, version = "1.0.0") => ({ baseline: { id: "baseline", version: "1.0.0" }, optimized: { id, version }, uplift });
const model = {
  id: "models/test", name: "test", label: "Test", catalog: "models", tags: [], defaultVariant: "default",
  variants: [recipe("other"), recipe("slow"), recipe("baseline"), recipe("fast"), recipe("default"), recipe("unknown"), recipe("zero")],
  tuning: [pair("slow", -4), pair("fast", 42.55), pair("default", 10), pair("unknown", undefined), pair("zero", 0)],
};

test("wizard retains model descriptions, tags and optional Hugging Face sources", async () => {
  for (const source of [{ hf: "Qwen/Qwen3-8B" }, undefined, { hf: "" }]) {
    let state = newMockState([]);
    const transport = mockTransport(() => state, (next) => { state = next; });
    const api = createApi(async (path, init) => {
      const response = await transport(path, init);
      if (path === "/api/deploy/catalog?catalog=models") {
        const index = await response.json();
        index.models[0].source = source;
        index.models[0].description = "Model description";
        index.models[0].tags = ["chat", "tool-use", "moe"];
        return Response.json(index);
      }
      return response;
    });
    const [loaded] = await api.loadCatalog("models");
    assert.equal(loaded.description, "Model description");
    assert.deepEqual(loaded.tags, ["chat", "tool-use", "moe"]);
    assert.deepEqual(loaded.source, source?.hf ? source : undefined);
  }
});

test("recipes prefer the catalog default, then tuned uplift descending, baseline and other recipes", () => {
  assert.deepEqual(matchingRecipes(model, group("H800")).map(({ id }) => id), ["default", "fast", "zero", "slow", "unknown", "baseline", "other"]);
  assert.equal(model.variants[0].id, "other", "sorting must not mutate the catalog");
  assert.equal(recipeLabel(model, model.variants[4]), "default · 默认 · 调优 +10%");
  assert.equal(recipeLabel(model, model.variants[3]), "fast · 调优 +42.6%");
  assert.equal(recipeLabel(model, model.variants[6]), "zero · 调优 +0%");
  assert.equal(recipeLabel(model, model.variants[1]), "slow · 调优 -4%");
});

test("default selection skips full GPU groups and recipes that need more free cards", () => {
  const limited = { ...group("H800"), freeCards: 1, freeByNode: [1] };
  const full = { ...limited, id: "full", freeCards: 0, freeByNode: [0] };
  const scoped = { ...model, variants: [recipe("default", { gpusPerNode: 2 }), recipe("other")] };
  assert.equal(defaultAvailableRecipe(scoped, full), undefined);
  assert.equal(defaultAvailableRecipe(scoped, limited).id, "other");
  assert.equal(sortedGpuGroups(scoped, [full, limited])[0], limited);
  assert.equal(recipeCapacityError(scoped.variants[0], full), "需要 2 张 GPU，当前空闲 0 张。");
  assert.equal(recipeCapacityError(scoped.variants[0], limited), "需要 2 张 GPU，当前空闲 1 张。");
  assert.match(recipeCapacityError(scoped.variants[0], group("H800")), /空闲卡数未知/);
});

test("incompatible defaults fall back to the highest ranked compatible recipe; resources with recipes come first", () => {
  const scoped = { ...model, variants: model.variants.map((item) => item.id === "default" ? { ...item, gpuProducts: ["A100"] } : item) };
  assert.equal(matchingRecipes(scoped, group("H800"))[0].id, "fast");
  const inventory = [group("L40S"), group("H800"), group("A100"), group("H100")];
  assert.deepEqual(sortedGpuGroups(scoped, inventory).map(({ product }) => product), ["H800", "A100", "L40S", "H100"]);
  assert.equal(inventory[0].product, "L40S");
});

test("tuning percentages apply only to the measured recipe version and ignore dangling comparisons", () => {
  assert.equal(recipeInfo(model, recipe("fast", { version: "2.0.0" })).uplift, undefined);
  assert.equal(recipeLabel(model, recipe("fast", { version: "2.0.0" })), "fast · 调优");
  const dangling = { ...model, tuning: [{ ...pair("fast", 99), baseline: { id: "removed" } }] };
  assert.equal(recipeInfo(dangling, recipe("fast")).optimized, false);
  const legacy = recipe("optimized", { description: "-3.5% on the tuning benchmark" });
  assert.equal(recipeInfo({ ...model, tuning: undefined }, legacy).uplift, -3.5);
  const fallback = { ...model, defaultVariant: "removed", tuning: undefined };
  assert.equal(matchingRecipes(fallback, group("H800"))[0].id, "other");
});

test("wizard loading retains catalog default and tuning metadata for the actual recipe choices", async () => {
  const state = newMockState([]);
  const transport = mockTransport(() => state);
  const api = createApi(async (path, init) => {
    const response = await transport(path, init);
    if (new URL(path, "http://localhost").pathname === "/api/deploy/catalog") {
      const index = await response.json();
      index.models[0].defaultVariant = "vllm-tp1-a100";
      index.models[0].tuning = [{ baseline: { id: "sglang-tp2-h800", version: "1.2.0" }, optimized: { id: "vllm-tp1-a100", version: "1.1.0" }, uplift: 33 }];
      return Response.json(index);
    }
    return response;
  });
  const [loaded] = await api.loadCatalog("models");
  assert.equal(loaded.defaultVariant, "vllm-tp1-a100");
  assert.equal(recipeLabel(loaded, matchingRecipes(loaded, group("A100"))[0]), "vllm-tp1-a100 · 默认 · 调优 +33%");
});
