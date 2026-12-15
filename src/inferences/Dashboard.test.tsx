// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@inferences/test-support/i18n";
import { ModuleProvider } from "@inferences/test-support/module";
import { InferencesOverview } from "./Dashboard";

vi.mock("@modelsphere/plugin-sdk", async (original) => ({
  ...await original<typeof import("@modelsphere/plugin-sdk")>(),
  usePermissions: () => ({ loading: false, hasPermission: () => true }),
  PermissionGuard: ({ children }: { children: ReactNode }) => children,
  useShellLocale: () => ({ locale: "zh-CN", setLocale: () => {} }),
}));
vi.mock("./DeploymentTrend", () => ({ DeploymentTrend: () => <div data-testid="trend-card" /> }));

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("zh-CN");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });

  client.setQueryData(["cluster"], {
    name: "testenv",
    namespace: "swiss-deploy",
    version: "0.7.4",
    allowDeploy: true,
    catalogs: [{ name: "upstreamv2", source: "https://catalog.example", schema: "v2" }],
  });
  client.setQueryData(["catalog", "upstreamv2"], {
    schema: "v2",
    models: [{ name: "Qwen/Qwen3.6-35B-A3B", source: { hf: "Qwen/Qwen3.6-35B-A3B" }, variants: [{ id: "h800", version: "1.1.2", digest: "d1", engine: "sglang", chart: { name: "sglang", version: "1" }, requires: { gpus: 2 } }] }],
  });
  client.setQueryData(["nodes"], {
    nodes: [{ Name: "h800-36", Ready: true, Schedulable: true, GPUs: 8, gpusUsed: 4, GPUProduct: "NVIDIA-H800", Kubelet: "v1.36.3" }],
    summary: { nodes: 1, gpus: 8, gpusUsed: 4 },
  });
  client.setQueryData(["deployments", "dashboard", "all"], { deployments: [], summary: { total: 0 } });
  client.setQueryData(["fleets", "dashboard", "list"], {
    namespace: "llm-route",
    items: [
      {
        metadata: { name: "qwen3-6-35b-a3b", namespace: "llm-route", uid: "u1", generation: 1, creationTimestamp: "2026-12-14T10:00:00Z" },
        spec: {
          modelName: "qwen3-6-35b-a3b",
          members: [{ name: "m1", hardware: { vendor: "nvidia", model: "NVIDIA-H800" }, backend: { modelRouteRef: "r1" } }],
        },
        status: {
          observedGeneration: 1,
          conditions: [{ type: "GatewaySynced", status: "True" }, { type: "Ready", status: "True" }],
          totalCapacity: { readyReplicas: 1, maxConcurrency: 64 },
        },
      },
    ],
  });
  client.setQueryData(["model-files", "dashboard", "overview"], {
    config: { modelDirs: ["/mnt/disk0/models"], labelPrefix: "model.modelsphere.dev" },
    nodes: [
      { name: "h800-36", ready: true, gpuProduct: "NVIDIA-H800", gpuCount: "8", readyCount: 0 },
      { name: "wlcbhb-gpu-16", ready: true, readyCount: 1, disks: [{ path: "/mnt/disk0/models", totalBytes: 4 * 1024 ** 4, availableBytes: 3 * 1024 ** 4 }] },
    ],
    items: [
      {
        id: "wlcbhb-gpu-16/qwen36",
        key: "qwen36",
        name: "Qwen/Qwen3.6-35B-A3B",
        node: "wlcbhb-gpu-16",
        state: "ready",
        relPath: "Qwen/Qwen3.6-35B-A3B",
        fullPath: "/mnt/disk0/models/Qwen/Qwen3.6-35B-A3B",
        sizeBytes: 67 * 1024 ** 3,
        matchedRecipe: { catalog: "upstreamv2", model: "qwen3.6-35b-a3b", variantCount: 3 },
      },
    ],
  });
  client.setQueryData(["router", "dashboard", "access"], { callableModels: 2, activeKeys: 3, totalKeys: 4, gatewayHealthy: true });
  client.setQueryData(["runs", "dashboard"], {
    hasStore: true,
    runs: [
      { id: 1, release: "ce2e-82639c9f-a", namespace: "canary", action: "install", planHash: "h", changed: true, startedAt: "2026-12-14T18:00:00Z", endedAt: "2026-12-14T18:00:01Z" },
      { id: 2, release: "qwen3-6-35b-a3b-01", namespace: "qwen3-6-35b-a3b", action: "install", planHash: "h", changed: true, startedAt: "2026-12-14T16:40:00Z", endedAt: "2026-12-14T16:40:01Z" },
    ],
  });
});

afterEach(async () => {
  await act(() => root.unmount());
  client.clear();
  container.remove();
});

async function renderDashboard() {
  await act(() => root.render(
    <QueryClientProvider client={client}>
      <ModuleProvider module={{ id: "inferences", title: "模型服务", basePath: "/inferences", pages: [] }}>
        <MemoryRouter initialEntries={["/"]}>
          <InferencesOverview session={null} />
        </MemoryRouter>
      </ModuleProvider>
    </QueryClientProvider>,
  ));
}

describe("upgraded Dashboard overview blocks", () => {
  it("prioritizes Model Services, surfaces Model Files & offline download agents, and filters ephemeral canary noise", async () => {
    await renderDashboard();
    const text = container.textContent ?? "";

    // Primary Model Services KPI & Hero Table
    expect(text).toContain("模型服务");
    expect(text).toContain("1 / 1");
    expect(text).toContain("qwen3-6-35b-a3b");
    expect(container.querySelector('a[href="/playground?model=qwen3-6-35b-a3b"]')).not.toBeNull();
    expect(container.querySelector('a[href="/inference-fleets/deployments/qwen3-6-35b-a3b/details?namespace=llm-route"]')).not.toBeNull();

    // Model Files card + offline agent warning
    expect(text).toContain("模型文件");
    expect(text).toContain("Qwen/Qwen3.6-35B-A3B");
    expect(text).toContain("节点 h800-36 下载代理未就绪");
    expect(text).toContain("代理离线");

    // API Access KPI & Right Aside (Cluster Info + Compute Resources)
    expect(text).toContain("API 接入");
    expect(text).toContain("活跃密钥 3 个");
    expect(text).toContain("Console /v1 正常");
    const aside = container.querySelector("aside");
    expect(aside?.textContent ?? "").toContain("集群信息");
    expect(aside?.textContent ?? "").toContain("算力资源");
    expect(aside?.textContent ?? "").toContain("代理离线");
    expect(aside?.textContent ?? "").not.toContain("最近操作");

    // Model Instances sits beside Model Files, and Recent Activity renders standalone directly under Model Services
    expect(text).toContain("模型实例");
    expect(text).toContain("最近操作");
    expect(text).toContain("qwen3-6-35b-a3b-01");
    expect(text).not.toContain("ce2e-82639c9f-a");
    const sections = Array.from(container.querySelectorAll("section[aria-label]")).map((el) => el.getAttribute("aria-label"));
    expect(sections.indexOf("最近操作")).toBeGreaterThan(sections.indexOf("模型服务"));
    expect(sections.indexOf("模型文件")).toBeGreaterThan(sections.indexOf("最近操作"));
    expect(sections.indexOf("模型实例")).toBeGreaterThan(sections.indexOf("最近操作"));
  });

  it("degrades cleanly when optional model-files and fleet backends are unavailable", async () => {
    client.setQueryData(["fleets", "dashboard", "list"], null);
    client.setQueryData(["model-files", "dashboard", "overview"], null);
    client.setQueryData(["router", "dashboard", "access"], null);
    await renderDashboard();

    const text = container.textContent ?? "";
    expect(text).toContain("推理实例");
    expect(text).toContain("配方总数");
    expect(text).not.toContain("下载代理未就绪");
  });
});
