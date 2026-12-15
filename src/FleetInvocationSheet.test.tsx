// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Fleet } from "./api";
import { FleetInvocationSheet } from "./FleetInvocationSheet";

let root: Root;
let container: HTMLDivElement;
let lastLocation = "";

function LocationTracker() {
  const loc = useLocation();
  lastLocation = `${loc.pathname}${loc.search}`;
  return null;
}

const baseFleet: Fleet = {
  metadata: { name: "qwen3-8b", namespace: "llm-route", uid: "uid-1", generation: 1, creationTimestamp: "2026-12-14T12:00:00Z" },
  spec: {
    modelName: "qwen3-8b",
    members: [{ name: "member-1", hardware: { vendor: "nvidia", model: "H800", replicas: 1 }, backend: { modelRouteRef: "qwen3-8b/r1" } }],
  },
  status: {
    endpoint: "http://172.28.44.16:32446/v1",
    observedGeneration: 1,
    conditions: [{ type: "Ready", status: "True", observedGeneration: 1 }],
  },
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  lastLocation = "";
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it("defaults to Console /v1 proxy endpoint, supports cURL/Python/Node.js tabs, and hides internal gateway under advanced details", async () => {
  const onClose = vi.fn();
  await act(() =>
    root.render(
      <MemoryRouter initialEntries={["/inference-fleets/models"]}>
        <LocationTracker />
        <Routes>
          <Route
            path="*"
            element={
              <FleetInvocationSheet
                fleet={baseFleet}
                withdrawn={false}
                ready
                playgroundUrl="/playground?model=qwen3-8b"
                detailPath="/inference-fleets/deployments/qwen3-8b/details?namespace=llm-route"
                onClose={onClose}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    ),
  );

  const expectedOrigin = `${window.location.origin}/v1`;
  expect(document.body.textContent).toContain(expectedOrigin);
  expect(document.body.textContent).toContain("ms_...");
  expect(document.body.textContent).toContain("获取 / 管理 API 密钥");
  expect(document.body.textContent).toContain("去 Playground 试跑");
  expect(document.body.textContent).toContain("高级：集群内推理网关直连地址");
  expect(document.body.textContent).toContain(`${expectedOrigin}/chat/completions`);

  const pythonTab = [...document.body.querySelectorAll('button[role="tab"]')].find((b) => b.textContent === "Python") as HTMLButtonElement;
  await act(() => pythonTab.click());
  expect(document.body.textContent).toContain("from openai import OpenAI");
  expect(document.body.textContent).toContain(expectedOrigin);

  const nodeTab = [...document.body.querySelectorAll('button[role="tab"]')].find((b) => b.textContent === "Node.js") as HTMLButtonElement;
  await act(() => nodeTab.click());
  expect(document.body.textContent).toContain('import OpenAI from "openai"');

  const apiKeyBtn = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes("获取 / 管理 API 密钥")) as HTMLButtonElement;
  await act(() => apiKeyBtn.click());
  expect(onClose).toHaveBeenCalledOnce();
  expect(lastLocation).toBe("/api-keys");
});

it("warns when a fleet is not ready and provides a direct troubleshoot link without playground CTA", async () => {
  const onClose = vi.fn();
  await act(() =>
    root.render(
      <MemoryRouter initialEntries={["/inference-fleets/models"]}>
        <LocationTracker />
        <FleetInvocationSheet
          fleet={baseFleet}
          withdrawn={false}
          ready={false}
          playgroundUrl="/playground?model=qwen3-8b"
          detailPath="/inference-fleets/deployments/qwen3-8b/details?namespace=llm-route"
          onClose={onClose}
        />
      </MemoryRouter>,
    ),
  );

  expect(document.body.textContent).toContain("尚未就绪");
  expect(document.body.textContent).not.toContain("去 Playground 试跑");
  const detailBtn = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes("查看部署与排障")) as HTMLButtonElement;
  await act(() => detailBtn.click());
  expect(lastLocation).toBe("/inference-fleets/deployments/qwen3-8b/details?namespace=llm-route");
});

it("uses managed Console Model Access scope when provided and supports cURL/Python/Node.js snippets", async () => {
  const getInvocation = vi.fn().mockResolvedValue({
    defaultName: "qwen3-chat",
    baseURL: "https://console.example/v1",
    managementPath: "/router/api-keys",
    keys: [{ id: "k1", name: "team-key", masked: "ms_1234***" }],
  });

  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/inference-fleets/deployments"]}>
        <FleetInvocationSheet
          fleet={baseFleet}
          scope={{ api: { getInvocation }, account: "uid-user", site: "pilot" }}
          ready
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
  });

  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("team-key");
  });
  expect(getInvocation).toHaveBeenCalledWith(
    { site: "pilot", namespace: "llm-route", name: "qwen3-8b", uid: "uid-1" },
    expect.any(AbortSignal),
  );
  expect(document.body.textContent).toContain("https://console.example/v1");
  expect(document.body.textContent).toContain("qwen3-chat");
  expect(document.body.textContent).toContain("MODELSPHERE_API_KEY");

  const pythonTab = [...document.body.querySelectorAll('button[role="tab"]')].find((b) => b.textContent === "Python") as HTMLButtonElement;
  await act(() => pythonTab.click());
  expect(document.body.textContent).toContain('os.environ["MODELSPHERE_API_KEY"]');
});
