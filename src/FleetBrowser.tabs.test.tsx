// @vitest-environment happy-dom
import { act, useEffect, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createConsoleApi, type Fleet } from "./api";
import { FleetBrowser } from "./FleetBrowser";

const spies = vi.hoisted(() => ({ instances: vi.fn(), fleets: vi.fn(), instanceRequest: vi.fn() }));
vi.mock("./FleetList", () => ({ FleetList: (props: ComponentProps<typeof import("./FleetList").FleetList>) => {
  spies.fleets(props);
  return <div>Fleet collection</div>;
} }));
vi.mock("./FleetDetail", () => ({ FleetDetail: () => null }));
vi.mock("./inferences", () => ({ EmbeddedInferenceList: (props: unknown) => {
  spies.instances(props);
  useEffect(() => { spies.instanceRequest(); }, []);
  return <div>Instance collection</div>;
} }));
vi.mock("@modelsphere/ui", async (original) => ({
  ...await original<typeof import("@modelsphere/ui")>(),
  PageBanner: ({ title }: { title: string }) => <h1>{title}</h1>,
  Tabs: ({ value, onValueChange, children }: { value: string; onValueChange: (value: string) => void; children: ReactNode }) => <div data-tab={value}>
    <button onClick={() => onValueChange("fleets")}>Show fleets</button>
    <button onClick={() => onValueChange("instances")}>Show instances</button>{children}
  </div>,
  PanelTabs: ({ items }: { items: { value: string; label: string; count?: number }[] }) => <div>{items.map(item => <span key={item.value} data-count={item.value}>{item.count}</span>)}</div>,
}));

const fleets: Fleet[] = ["alpha", "beta"].map(name => ({
  metadata: { name, namespace: "models", uid: name, generation: 1, creationTimestamp: "2026-12-09T00:00:00Z" },
  spec: { members: [] },
}));
let root: Root;
let container: HTMLDivElement;
let currentLocation: ReturnType<typeof useLocation>;
const listFleets = vi.fn(async () => ({ namespace: "models", items: fleets }));
const loadTargets = vi.fn(async () => ({ defaultTarget: "", items: [] }));
const api = { ...createConsoleApi(async () => { throw new Error("Unexpected transport call"); }), listFleets, loadTargets };
function Location() { currentLocation = useLocation(); return null; }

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
async function mount(canView: boolean, canViewInstances: boolean, search = "", permissionsLoading = false) {
  await act(() => root.render(<MemoryRouter initialEntries={[{ pathname: "/inference-fleets", search, state: { fromList: true, table: { page: 3 } }, key: "list-entry" }]}>
    <Location />
    <FleetBrowser api={api} canView={canView} canViewInstances={canViewInstances} permissionsLoading={permissionsLoading}
      canCreate={false} canShutdown={false} onCreate={() => undefined} fleetDetailPath={() => "/details"} />
  </MemoryRouter>));
}

it.each([
  [true, false, "fleets", "Fleet collection"],
  [false, true, "instances", "Instance collection"],
  [true, true, "fleets", "Fleet collection"],
])("allows the shared shell with Fleet=%s and Swiss=%s", async (canView, canViewInstances, tab, content) => {
  await mount(canView, canViewInstances);
  expect(container.querySelector("[data-tab]")?.getAttribute("data-tab")).toBe(tab);
  expect(container.textContent).toContain(content);
  expect(listFleets.mock.calls.length > 0).toBe(canView);
  expect(loadTargets.mock.calls.length > 0).toBe(canView);
  expect(spies.instanceRequest.mock.calls.length > 0).toBe(tab === "instances");
});

it("denies both collections without permission and sends no requests", async () => {
  await mount(false, false);
  expect(container.textContent).toContain("当前账号没有查看模型服务的权限");
  expect(listFleets).not.toHaveBeenCalled();
  expect(loadTargets).not.toHaveBeenCalled();
  expect(spies.fleets).not.toHaveBeenCalled();
  expect(spies.instanceRequest).not.toHaveBeenCalled();
});

it.each([
  [true, false, "instances", "推理实例"],
  [false, true, "fleets", "模型服务"],
])("keeps an explicitly denied tab visible without mounting it", async (canView, canViewInstances, tab, label) => {
  await mount(canView, canViewInstances, `?tab=${tab}`);
  expect(container.querySelector("[data-tab]")?.getAttribute("data-tab")).toBe(tab);
  expect(container.textContent).toContain(`当前账号没有查看${label}的权限`);
  expect(spies.fleets).not.toHaveBeenCalled();
  expect(spies.instanceRequest).not.toHaveBeenCalled();
  if (!canView) {
    expect(listFleets).not.toHaveBeenCalled();
    expect(loadTargets).not.toHaveBeenCalled();
  }
});

it("does not mount either collection while permissions are loading", async () => {
  await mount(false, false, "?tab=instances", true);
  expect(spies.fleets).not.toHaveBeenCalled();
  expect(spies.instanceRequest).not.toHaveBeenCalled();
  expect(listFleets).not.toHaveBeenCalled();
});

it("preserves filters and router state across both tab changes", async () => {
  await mount(true, true, "?q=Qwen&namespace=models&state=applied");
  await act(() => container.querySelectorAll("button")[1].click());
  expect(Object.fromEntries(new URLSearchParams(currentLocation.search))).toEqual({ q: "Qwen", namespace: "models", state: "applied", tab: "instances" });
  expect(currentLocation.state).toMatchObject({ fromList: true, table: { page: 3 }, listEntry: "list-entry" });
  await act(() => container.querySelectorAll("button")[0].click());
  expect(Object.fromEntries(new URLSearchParams(currentLocation.search))).toEqual({ q: "Qwen", namespace: "models", state: "applied" });
  expect(currentLocation.state).toMatchObject({ fromList: true, table: { page: 3 }, listEntry: "list-entry" });
});

it("shows only the authorized Fleet count and passes its inventory to the instance list", async () => {
  await mount(true, true, "?tab=instances");
  expect(container.querySelector('[data-count="fleets"]')?.textContent).toBe("2");
  expect(container.querySelector('[data-count="instances"]')?.textContent).toBe("");
  expect(spies.instances.mock.lastCall?.[0]).toMatchObject({ fleets });
});

it("omits the Fleet count and membership inventory for Swiss-only users", async () => {
  await mount(false, true);
  expect(container.querySelector('[data-count="fleets"]')?.textContent).toBe("");
  expect(spies.instances.mock.lastCall?.[0]).toMatchObject({ fleets: undefined, membershipApi: undefined });
});
