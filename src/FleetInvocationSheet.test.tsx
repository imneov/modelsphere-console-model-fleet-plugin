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

it("uses the published gateway in the base URL and all three client examples", async () => {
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

  const endpoint = baseFleet.status!.endpoint!;
  expect(document.body.textContent).not.toContain(`${window.location.origin}/v1`);
  expect(document.body.textContent).not.toContain("ms_...");
  expect(document.body.querySelector('[data-slot="sheet-footer"]')).toBeNull();
  const body = document.body.querySelector('[data-slot="sheet-body"]');
  expect([...body!.querySelectorAll("p")].slice(0, 2).map((label) => label.textContent)).toEqual(["网关 API 地址", "模型名称"]);
  expect(body?.lastElementChild?.previousElementSibling?.textContent).toContain("将 <API_KEY> 替换为在「获取 API 密钥」中创建的平台密钥。");
  const actions = [...body!.lastElementChild!.querySelectorAll("button")];
  expect(actions.map((button) => button.textContent?.trim())).toEqual(["获取 API 密钥", "去 Playground 试跑"]);
  expect(document.body.textContent).not.toContain("集群内推理网关直连地址");
  expect(body?.textContent).toContain("API 密钥将以明文传输");
  expect(body?.querySelector("code")?.textContent).toBe(endpoint);
  expect(document.body.textContent).toContain(`${endpoint}/chat/completions`);

  const pythonTab = [...document.body.querySelectorAll('button[role="tab"]')].find((b) => b.textContent === "Python") as HTMLButtonElement;
  await act(() => pythonTab.click());
  expect(document.body.textContent).toContain("from openai import OpenAI");
  expect(document.body.textContent).toContain(`base_url="${endpoint}"`);

  const nodeTab = [...document.body.querySelectorAll('button[role="tab"]')].find((b) => b.textContent === "Node.js") as HTMLButtonElement;
  await act(() => nodeTab.click());
  expect(document.body.textContent).toContain('import OpenAI from "openai"');
  expect(document.body.textContent).toContain(`baseURL: "${endpoint}"`);

  await act(() => actions[0].click());
  expect(onClose).toHaveBeenCalledOnce();
  expect(lastLocation).toBe("/router/api-keys");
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

it("uses Console for key scope and Playground navigation, and the Fleet gateway for managed snippets", async () => {
  const endpoint = "https://gateway.example/site/v1";
  const fleet = { ...baseFleet, status: { ...baseFleet.status, endpoint: endpoint + "/" } };
  const getInvocation = vi.fn().mockResolvedValue({
    defaultName: "qwen3-chat",
    baseURL: "https://console.example/v1",
    managementPath: "/router/api-keys",
    keys: [{ id: "k1", name: "team-key", masked: "ms_1234***" }],
  });

  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/inference-fleets/deployments"]}>
        <LocationTracker />
        <FleetInvocationSheet
          fleet={fleet}
          scope={{ api: { getInvocation }, account: "uid-user", site: "pilot" }}
          playgroundUrl="/playground?model=qwen3-chat"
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
  expect(document.body.textContent).not.toContain("https://console.example/v1");
  expect(document.body.textContent).toContain(`${endpoint}/chat/completions`);
  expect(document.body.querySelector('[data-slot="sheet-body"] code')?.textContent).toBe(endpoint);
  expect(document.body.textContent).toContain("客户端所在网络");
  expect(document.body.textContent).not.toContain("明文传输");
  expect(document.body.textContent).toContain("qwen3-chat");
  expect(document.body.textContent).toContain("MODELSPHERE_API_KEY");
  expect(document.body.querySelector('[data-slot="sheet-body"]')?.lastElementChild?.textContent).toContain("获取 API 密钥");

  const pythonTab = [...document.body.querySelectorAll('button[role="tab"]')].find((b) => b.textContent === "Python") as HTMLButtonElement;
  await act(() => pythonTab.click());
  expect(document.body.textContent).toContain('os.environ["MODELSPHERE_API_KEY"]');
  expect(document.body.textContent).toContain(`base_url="${endpoint}"`);
  const nodeTab = [...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "Node.js")!;
  await act(() => nodeTab.click());
  expect(document.body.textContent).toContain(`baseURL: "${endpoint}"`);
  expect(document.body.textContent).toContain("process.env.MODELSPHERE_API_KEY");
  const trial = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes("去 Playground"))!;
  await act(() => trial.click());
  expect(lastLocation).toBe("/playground?model=qwen3-chat");
});

it.each([
  { endpoint: undefined, withdrawn: false, managed: false },
  { endpoint: undefined, withdrawn: false, managed: true },
  { endpoint: "https://example.org/not-an-api", withdrawn: false, managed: true },
  { endpoint: baseFleet.status!.endpoint, withdrawn: true, managed: true },
])("does not substitute Console when the gateway is unavailable (%o)", async ({ endpoint, withdrawn, managed }) => {
  const getInvocation = vi.fn();
  await act(() => root.render(
    <MemoryRouter>
      <LocationTracker />
      <FleetInvocationSheet
        fleet={{ ...baseFleet, status: { ...baseFleet.status, endpoint } }}
        scope={managed ? { api: { getInvocation }, account: "uid-user", site: "pilot" } : undefined}
        withdrawn={withdrawn}
        playgroundUrl="/playground?model=qwen3-8b"
        onClose={() => {}}
      />
    </MemoryRouter>,
  ));
  expect(getInvocation).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain(withdrawn ? "模型服务已关闭" : endpoint ? "网关地址格式无效" : "请等待网关同步");
  expect(document.body.querySelector("code")).toBeNull();
  expect(document.body.querySelector('[role="tablist"]')).toBeNull();
  expect(document.body.textContent?.includes("去 Playground")).toBe(!withdrawn);
  const keys = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes("获取 API 密钥"));
  expect(!!keys).toBe(managed && !withdrawn);
  if (keys) {
    await act(() => keys.click());
    expect(lastLocation).toBe("/router/api-keys");
  }
});
