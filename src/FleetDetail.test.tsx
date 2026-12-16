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
  expect(container.textContent).toContain(fleet.status!.endpoint);
  expect(container.textContent).toContain("API 密钥将以明文传输");
  expect(container.textContent).not.toContain(`${window.location.origin}/v1`);

  // Switch to Resources tab and verify Pending pod shows 0/2 unscheduled GPU and 未启动 instead of fake runtime.
  const resourcesTab = [...container.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.includes("资源状态")) as HTMLElement;
  await act(() => resourcesTab.click());
  expect(container.textContent).toContain("0 / 2 卡（未调度）");
  expect(container.textContent).toContain("未启动");
  expect(container.textContent).not.toContain("1 小时 52 分");
});

it("counts node-bound Pending pods as scheduled, preserves unknown PD GPU telemetry, and filters unrelated shared-namespace PodGroup events", async () => {
  const fleet: Fleet = {
    metadata: { name: "qwen-pd", namespace: "llm-route", uid: "uid-pd", generation: 1, creationTimestamp: "2026-12-14T12:00:00Z" },
    spec: {
      modelName: "qwen-pd",
      members: [
        {
          name: "m-pending-bound",
          hardware: { vendor: "nvidia", model: "NVIDIA-H800", replicas: 1 },
          backend: { modelRouteRef: "shared-ns/qwen-pd-01" },
        },
        {
          name: "m-pd-no-telemetry",
          hardware: { vendor: "nvidia", model: "NVIDIA-A100", replicas: 1 },
          backend: { modelRouteRef: "shared-ns/qwen-pd-02" },
        },
      ],
    },
    creation: {
      operationId: "op-pd",
      request: {
        name: "qwen-pd",
        modelName: "qwen-pd",
        members: [
          { name: "m-pending-bound", namespace: "shared-ns", release: "qwen-pd-01" },
          { name: "m-pd-no-telemetry", namespace: "shared-ns", release: "qwen-pd-02" },
        ],
      },
    },
    status: {
      endpoint: "http://172.28.44.16:32446/v1",
      observedGeneration: 1,
      totalCapacity: { readyReplicas: 1, maxConcurrency: 32 },
      conditions: [
        { type: "GatewaySynced", status: "True", observedGeneration: 1 },
        { type: "Ready", status: "False", observedGeneration: 1, reason: "NoReadyBackend" },
      ],
    },
  };

  vi.spyOn(workloadApi, "events").mockResolvedValue({
    items: [
      {
        type: "Warning",
        kind: "PodGroup",
        name: "podgroup-unrelated-other-workload",
        reason: "Unschedulable",
        message: "unrelated job failure must not leak into this fleet",
        count: 9,
        lastTimestamp: "2026-12-15T02:00:00Z",
      },
      {
        type: "Warning",
        kind: "PodGroup",
        name: "qwen-pd-01-pg",
        reason: "Unschedulable",
        message: "owned podgroup scheduling warning",
        count: 2,
        lastTimestamp: "2026-12-15T01:55:00Z",
      },
    ],
  });

  const memberApi = {
    listDeployments: vi.fn().mockResolvedValue({ deployments: [], page: 1, perPage: 25, summary: { total: 0 } }),
    releaseStatus: vi.fn().mockImplementation((ref: { namespace: string; release: string }) =>
      ref.release === "qwen-pd-01"
        ? Promise.resolve({
            release: "qwen-pd-01",
            namespace: "shared-ns",
            exists: true,
            helmStatus: "deployed",
            ready: 0,
            total: 1,
            pods: [{ name: "qwen-pd-01-worker-0", phase: "Pending", ready: false, restarts: 0, ageSeconds: 120, node: "h800-36" }],
          })
        : Promise.resolve({
            release: "qwen-pd-02",
            namespace: "shared-ns",
            exists: true,
            helmStatus: "deployed",
            ready: 2,
            total: 2,
            pods: [
              { name: "qwen-pd-02-prefill-0", phase: "Running", ready: true, restarts: 0, ageSeconds: 300, node: "a100-1" },
              { name: "qwen-pd-02-decode-0", phase: "Running", ready: true, restarts: 0, ageSeconds: 300, node: "a100-1" },
            ],
          }),
    ),
    releasePlan: vi.fn().mockImplementation((ref: { namespace: string; release: string }) => Promise.resolve({
      hash: "h1",
      source: { catalogName: "models", model: "qwen", variant: ref.release === "qwen-pd-01" ? "v-single" : "v-pd", version: "1.0.0" },
      chart: { name: "sglang", version: "0.9.37" },
      engine: "SGLang",
    })),
    memberRecipe: vi.fn().mockImplementation((source: { variant: string }) =>
      source.variant === "v-single"
        ? Promise.resolve({ catalog: "models", model: "qwen", variant: "v-single", gpusPerNode: 2, nodes: 1, totalGpus: 2 })
        : Promise.resolve({
            catalog: "models",
            model: "qwen",
            variant: "v-pd",
            gpusPerNode: 2,
            nodes: 1,
            totalGpus: 4,
            pd: { prefillGpus: 2, decodeGpus: 2 },
          }),
    ),
    releaseObjects: vi.fn().mockImplementation((ref: { namespace: string; release: string }) =>
      Promise.resolve([
        {
          ref: { apiVersion: "routing.modelsphere.dev/v1alpha1", kind: "ModelRoute", namespace: ref.namespace, name: ref.release },
          live: { status: { ready: ref.release === "qwen-pd-02" } },
        },
        {
          ref: { apiVersion: "scheduling.volcano.sh/v1beta1", kind: "PodGroup", namespace: ref.namespace, name: `${ref.release}-pg` },
          live: { metadata: { name: `${ref.release}-pg` } },
        },
      ]),
    ),
    listNodes: vi.fn().mockResolvedValue([
      {
        Name: "h800-36",
        Ready: true,
        GPUs: 8,
        gpusUsed: 2,
        GPUProduct: "NVIDIA-H800",
        gpuPods: [{ namespace: "shared-ns", name: "qwen-pd-01-worker-0", gpus: 2, node: "h800-36" }],
      },
      // a100-1 intentionally omits gpuPods to simulate unavailable PD telemetry
      { Name: "a100-1", Ready: true, GPUs: 8, GPUProduct: "NVIDIA-A100" },
    ]),
  } as unknown as FleetApi;

  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/inference-fleets/deployments/qwen-pd/details?namespace=llm-route"]}>
        <Routes>
          <Route path="*" element={<FleetDetail fleet={fleet} memberApi={memberApi} onBack={() => {}} onRefresh={() => {}} />} />
        </Routes>
      </MemoryRouter>,
    );
  });

  await vi.waitFor(() => {
    expect(container.textContent).toContain("owned podgroup scheduling warning");
  });

  // Unrelated shared-namespace PodGroup warning must NOT leak into this fleet
  expect(container.textContent).not.toContain("unrelated job failure must not leak");
  // Missing PD telemetry preserves unknown allocation rather than reporting 0 allocated GPUs
  expect(container.textContent).toContain("申请 6 卡（已分配未知）");

  // Node-bound Pending pod must be counted as scheduled (2 卡), not 0/未调度
  const resourcesTab = [...container.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.includes("资源状态")) as HTMLElement;
  await act(() => resourcesTab.click());
  expect(container.textContent).toContain("2 卡");
  expect(container.textContent).not.toContain("未调度");
});
