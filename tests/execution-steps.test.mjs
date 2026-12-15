import assert from "node:assert/strict";
import test from "node:test";
import { buildExecutionSteps } from "../src/executionSteps.ts";

function makeExecution(overrides = {}) {
  return {
    id: "op-1",
    mode: "create",
    actor: { origin: "https://console.example", username: "admin" },
    namespacePreparation: "pending",
    phase: "installing",
    preview: {
      mode: "create",
      fleetNamespace: "llm-route",
      clusterName: "cpu16",
      input: {
        fleetName: "qwen3-8b",
        modelName: "qwen3-8b",
        namespace: "qwen3-8b",
        localPath: "/models",
        catalog: "models",
        model: "qwen3-8b",
        members: [],
      },
      members: [
        {
          id: "m1",
          release: "qwen3-8b-01",
          namespace: "qwen3-8b",
          device: "A100",
          variant: "vllm-tp1-a100",
          version: "1.0.0",
        },
        {
          id: "m2",
          release: "qwen3-8b-02",
          namespace: "qwen3-8b",
          device: "H800",
          variant: "sglang-tp2-h800",
          version: "1.0.0",
        },
      ],
    },
    request: {
      operationId: "op-1",
      name: "qwen3-8b",
      modelName: "qwen3-8b",
      members: [],
    },
    members: [
      { id: "m1", phase: "pending" },
      { id: "m2", phase: "pending" },
    ],
    ...overrides,
  };
}

test("lists all creation steps top-to-bottom and marks completed steps done until final completion", () => {
  // 1. Preparing namespace
  const step1 = buildExecutionSteps(makeExecution({ namespacePreparation: "preparing" }), true);
  assert.deepEqual(
    step1.map((s) => [s.id, s.state]),
    [
      ["namespace-prepare", "active"],
      ["member-install:m1", "pending"],
      ["member-route:m1", "pending"],
      ["member-install:m2", "pending"],
      ["member-route:m2", "pending"],
      ["fleet-publish", "pending"],
      ["complete", "pending"],
    ],
  );

  // 2. First member ready, second member waiting for route
  const step2 = buildExecutionSteps(
    makeExecution({
      namespacePreparation: "ready",
      members: [
        { id: "m1", phase: "ready", modelRouteRef: "qwen3-8b/route-1" },
        { id: "m2", phase: "waiting-route", revision: 1 },
      ],
    }),
    true,
  );
  assert.deepEqual(
    step2.map((s) => [s.id, s.state]),
    [
      ["namespace-prepare", "done"],
      ["member-install:m1", "done"],
      ["member-route:m1", "done"],
      ["member-install:m2", "done"],
      ["member-route:m2", "active"],
      ["fleet-publish", "pending"],
      ["complete", "pending"],
    ],
  );
  assert.equal(step2[2].description, "ModelRoute: qwen3-8b/route-1");

  // 3. Publishing ModelFleet
  const step3 = buildExecutionSteps(
    makeExecution({
      namespacePreparation: "ready",
      phase: "publishing",
      members: [
        { id: "m1", phase: "ready", modelRouteRef: "qwen3-8b/route-1" },
        { id: "m2", phase: "ready", modelRouteRef: "qwen3-8b/route-2" },
      ],
    }),
    true,
  );
  assert.deepEqual(
    step3.map((s) => [s.id, s.state]),
    [
      ["namespace-prepare", "done"],
      ["member-install:m1", "done"],
      ["member-route:m1", "done"],
      ["member-install:m2", "done"],
      ["member-route:m2", "done"],
      ["fleet-publish", "active"],
      ["complete", "pending"],
    ],
  );

  // 4. Complete — every single step including final completion is done (green)
  const step4 = buildExecutionSteps(
    makeExecution({
      namespacePreparation: "ready",
      phase: "complete",
      members: [
        { id: "m1", phase: "ready", modelRouteRef: "qwen3-8b/route-1" },
        { id: "m2", phase: "ready", modelRouteRef: "qwen3-8b/route-2" },
      ],
    }),
    false,
  );
  assert.equal(step4.every((s) => s.state === "done"), true);
});

test("marks exact failing step and supports append mode wording", () => {
  const failedAtRoute = buildExecutionSteps(
    makeExecution({
      mode: "append",
      namespacePreparation: "ready",
      phase: "failed",
      members: [
        { id: "m1", phase: "failed", revision: 1, error: "route missing" },
        { id: "m2", phase: "pending" },
      ],
    }),
    false,
  );
  assert.equal(failedAtRoute[0].title, "核验服务命名空间与访问权限");
  assert.equal(failedAtRoute[1].state, "done");
  assert.equal(failedAtRoute[2].state, "failed");
  assert.equal(failedAtRoute[2].error, "route missing");
  assert.match(failedAtRoute[5].title, /^合入模型服务 /);
  assert.equal(failedAtRoute[6].title, "资源配置已下发");
});
