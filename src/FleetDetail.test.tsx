// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Fleet, FleetApi } from "./api";
import { FleetDetail } from "./FleetDetail";
import { workloadApi } from "@inferences/workload-api";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it("reports 0 allocated GPUs, unstarted age, localized status, and Volcano PodGroup warning events for unschedulable pods", async () => {
  const fleet: Fleet = {
    metadata: { name: "qwen3-6-35b-a3b", namespace: "llm-route", uid: "uid-qwen", generation: 1, creationTimestamp: "2026-12-14T12:00:00Z" },
    spec: {
      modelName: "qwen3-6-35b-a3b",
      members: [
        {
          name: "member-1",
          hardware: { vendor: "nvidia", model: "NVIDIA-H800", replicas: 1 },
          backend: { modelRouteRef: "qwen3-6-35b-a3b/qwen3-6-35b-a3b-01" },
        },
      ],
    },
    creation: {
      operationId: "op-1",
      request: {
        name: "qwen3-6-35b-a3b",
        modelName: "qwen3-6-35b-a3b",
        members: [{ name: "member-1", namespace: "qwen3-6-35b-a3b", release: "qwen3-6-35b-a3b-01" }],
      },
    },
    status: {
      endpoint: "http://172.28.44.16:32446/v1",
      observedGeneration: 1,
      totalCapacity: { readyReplicas: 0, maxConcurrency: 0 },
      conditions: [
        { type: "GatewaySynced", status: "True", observedGeneration: 1 },
        { type: "Ready", status: "False", observedGeneration: 1, reason: "NoReadyBackend", message: "no member has a ready backend" },
      ],
    },
  };

  vi.spyOn(workloadApi, "events").mockResolvedValue({
    items: [
      {
        type: "Warning",
        kind: "PodGroup",
        name: "podgroup-abc123",
        reason: "Unschedulable",
        message: "resource in cluster is overused: overused nvidia.com/gpu",
        count: 5,
        lastTimestamp: "2026-12-15T01:00:00Z",
      },
    ],
  });

  const memberApi = {
    listDeployments: vi.fn().mockResolvedValue({ deployments: [], page: 1, perPage: 25, summary: { total: 0 } }),
    releaseStatus: vi.fn().mockResolvedValue({
      release: "qwen3-6-35b-a3b-01",
      namespace: "qwen3-6-35b-a3b",
      helmStatus: "deployed",
      ready: 0,
      total: 1,
      pods: [
        {
          name: "qwen3-6-35b-a3b-01-worker-0",
          phase: "Pending",
          ready: false,
          restarts: 0,
          ageSeconds: 6720,
          node: "",
        },
      ],
    }),
    releasePlan: vi.fn().mockResolvedValue({
      hash: "h1",
      source: { catalogName: "models", model: "qwen3.6-35b-a3b", variant: "sglang-tp2-h800", version: "1.0.0" },
      chart: { name: "sglang", version: "0.9.37" },
      engine: "SGLang",
    }),
    memberRecipe: vi.fn().mockResolvedValue({
      catalog: "models",
      model: "qwen3.6-35b-a3b",
      variant: "sglang-tp2-h800",
      gpusPerNode: 2,
      nodes: 1,
      totalGpus: 2,
    }),
    releaseObjects: vi.fn().mockResolvedValue([
      {
        ref: {
          apiVersion: "routing.modelsphere.dev/v1alpha1",
          kind: "ModelRoute",
          namespace: "qwen3-6-35b-a3b",
          name: "qwen3-6-35b-a3b-01",
        },
        live: { status: { ready: false } },
      },
    ]),
    listNodes: vi.fn().mockResolvedValue([]),
  } as unknown as FleetApi;

  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/inference-fleets/deployments/qwen3-6-35b-a3b/details?namespace=llm-route"]}>
        <Routes>
          <Route
            path="*"
            element={
              <FleetDetail
                fleet={fleet}
                memberApi={memberApi}
                onBack={() => {}}
                onRefresh={() => {}}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );
  });

  await vi.waitFor(() => {
    expect(container.textContent).toContain("resource in cluster is overused: overused nvidia.com/gpu");
  });

  expect(container.textContent).toContain("暂无就绪的推理后端");
  expect(container.textContent).not.toContain("no member has a ready backend");
  expect(container.textContent).toContain("0 卡（申请 2 卡）");
  expect(container.textContent).toContain(`${window.location.origin}/v1`);

  // Switch to Resources tab and verify Pending pod shows 0/2 unscheduled GPU and 未启动 instead of fake runtime.
  const resourcesTab = [...container.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.includes("资源状态")) as HTMLElement;
  await act(() => resourcesTab.click());
  expect(container.textContent).toContain("0 / 2 卡（未调度）");
  expect(container.textContent).toContain("未启动");
  expect(container.textContent).not.toContain("1 小时 52 分");
});
