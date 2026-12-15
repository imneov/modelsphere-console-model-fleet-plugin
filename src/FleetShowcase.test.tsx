// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createConsoleApi, type Fleet } from "./api";
import { FleetShowcase } from "./FleetShowcase";

vi.mock("./FleetInvocationSheet", () => ({
  FleetInvocationSheet: ({ fleet, onClose }: { fleet: Fleet; onClose: () => void }) => (
    <div data-testid="invocation-sheet">
      <span>调用示例:{fleet.spec.modelName ?? fleet.metadata.name}</span>
      <button type="button" onClick={onClose}>关闭</button>
    </div>
  ),
}));

vi.mock("@modelsphere/ui", async (original) => ({
  ...await original<typeof import("@modelsphere/ui")>(),
  PageBanner: ({ title, description }: { title: string; description?: string }) => (
    <header><h1>{title}</h1>{description && <p>{description}</p>}</header>
  ),
  FilterSelect: ({ title, options, value, onValueChange }: {
    title: string;
    options: { value: string; label: string; description?: string }[];
    value?: string;
    onValueChange?: (next: string) => void;
  }) => (
    <select aria-label={title} value={value ?? ""} onChange={(event) => onValueChange?.(event.currentTarget.value)}>
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>{opt.label}{opt.description ? ` (${opt.description})` : ""}</option>
      ))}
    </select>
  ),
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}));

const readyFleet: Fleet = {
  metadata: { name: "qwen3-8b", namespace: "models", uid: "uid-ready", generation: 1, creationTimestamp: "2026-12-09T00:00:00Z" },
  spec: {
    modelName: "Qwen3-8B",
    members: [{ name: "m1", hardware: { vendor: "NVIDIA", model: "H800" }, backend: { modelRouteRef: "models/qwen3" } }],
  },
  status: {
    observedGeneration: 1,
    endpoint: "https://gateway.example/v1",
    totalCapacity: { readyReplicas: 1, maxConcurrency: 50 },
    conditions: [
      { type: "GatewaySynced", status: "True", observedGeneration: 1 },
      { type: "Ready", status: "True", observedGeneration: 1 },
    ],
  },
};

const pendingFleet: Fleet = {
  metadata: { name: "glm-pending", namespace: "models", uid: "uid-pending", generation: 1, creationTimestamp: "2026-12-09T00:00:00Z" },
  spec: {
    modelName: "GLM-5",
    members: [{ name: "m2", hardware: { vendor: "NVIDIA", model: "A100" }, backend: { modelRouteRef: "models/glm" } }],
  },
  status: { observedGeneration: 1 },
};

let root: Root;
let container: HTMLDivElement;
const listFleets = vi.fn(async () => ({ namespace: "models", items: [readyFleet, pendingFleet] }));
const loadTargets = vi.fn(async () => ({ defaultTarget: "", items: [] }));
const api = { ...createConsoleApi(async () => { throw new Error("Unexpected transport call"); }), listFleets, loadTargets };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
});

async function mount(canView: boolean, playgroundPath?: (name: string) => string, onCreate?: () => void) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/inference-fleets/models"]}>
        <FleetShowcase api={api} canView={canView} onCreate={onCreate} playgroundPath={playgroundPath} />
      </MemoryRouter>,
    );
  });
  await act(async () => { await Promise.resolve(); });
}

it("displays ready model service cards by default without operational controls or All status option", async () => {
  await mount(true, (name) => `/playground?model=${encodeURIComponent(name)}`);

  expect(container.textContent).toContain("模型服务");
  expect(container.textContent).toContain("Qwen3-8B");
  expect(container.textContent).not.toContain("GLM-5");

  // Strictly no ops/admin actions on the consumer showcase page.
  for (const forbidden of ["创建模型服务", "关机", "开机", "删除", "查看详情", "更多操作", "卡片视图", "列表视图"]) {
    expect(container.textContent).not.toContain(forbidden);
  }
  expect(container.querySelector('button[aria-label^="更多操作"]')).toBeNull();

  // Status filter is expanded horizontally as 3 radio options (no All), defaulting to ready.
  const statusGroup = container.querySelector('[role="radiogroup"][aria-label="状态筛选"]');
  expect(statusGroup).not.toBeNull();
  const statusButtons = [...statusGroup!.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  expect(statusButtons.map((button) => button.textContent)).toEqual(["就绪1", "已停止0", "未就绪1"]);
  expect(statusButtons[0].getAttribute("aria-checked")).toBe("true");
  expect(statusButtons[2].getAttribute("aria-checked")).toBe("false");

  // Switching to 未就绪 immediately displays the pending model service.
  await act(() => { statusButtons[2].click(); });
  expect(statusButtons[2].getAttribute("aria-checked")).toBe("true");
  expect(container.textContent).toContain("GLM-5");
  expect(container.textContent).not.toContain("Qwen3-8B");

  // Switching back to 就绪 restores the ready service card and opens API invocation sheet on click.
  await act(() => { statusButtons[0].click(); });
  const card = container.querySelector<HTMLElement>('[role="button"][aria-label="查看 Qwen3-8B 调用示例"]');
  expect(card).not.toBeNull();
  await act(() => { card!.click(); });
  expect(container.querySelector('[data-testid="invocation-sheet"]')?.textContent).toContain("调用示例:Qwen3-8B");
});

it("blocks access and sends no requests when canView is false", async () => {
  await mount(false);
  expect(container.textContent).toContain("当前账号没有查看模型服务的权限");
  expect(listFleets).not.toHaveBeenCalled();
  expect(loadTargets).not.toHaveBeenCalled();
});

it("guides users to deploy a model service when no ready services are available", async () => {
  const onCreate = vi.fn();
  listFleets.mockResolvedValueOnce({ namespace: "models", items: [pendingFleet] });
  await mount(true, undefined, onCreate);

  expect(container.textContent).toContain("暂无可访问的模型服务");
  expect(container.textContent).toContain("另有 1 个服务处于其他状态");
  const deployBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.includes("立即部署"));
  expect(deployBtn).toBeTruthy();
  await act(() => { deployBtn!.click(); });
  expect(onCreate).toHaveBeenCalledTimes(1);

  const viewUnreadyBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.includes("查看未就绪服务 (1)"));
  expect(viewUnreadyBtn).toBeTruthy();
  await act(() => { viewUnreadyBtn!.click(); });
  expect(container.textContent).toContain("GLM-5");
});

it("shows clean empty deployment prompt when cluster has zero model services", async () => {
  const onCreate = vi.fn();
  listFleets.mockResolvedValueOnce({ namespace: "models", items: [] });
  await mount(true, undefined, onCreate);

  expect(container.textContent).toContain("暂无可访问的模型服务");
  expect(container.textContent).toContain("您还没有部署任何模型服务，点击下方按钮即可开始。");
  const deployBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.includes("立即部署"));
  expect(deployBtn).toBeTruthy();
  await act(() => { deployBtn!.click(); });
  expect(onCreate).toHaveBeenCalledTimes(1);
});
