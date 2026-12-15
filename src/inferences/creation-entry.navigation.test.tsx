// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@inferences/test-support/i18n";
import { ModuleProvider } from "@inferences/test-support/module";
import { CatalogPage } from "./CatalogPage";
import { InferencesOverview } from "./Dashboard";
import { SetupPage } from "./SetupPage";
import { API_KEYS_PATH, buildFleetCreatePath, FLEETS_DEPLOYMENTS_PATH, INSTANCES_TAB_PATH, MODEL_FILES_PATH } from "./path";

let allowCreate = true;
let saveComplete: () => void;
let current: ReturnType<typeof useLocation>;
vi.mock("@modelsphere/plugin-sdk", async (original) => ({
  ...await original<typeof import("@modelsphere/plugin-sdk")>(),
  usePermissions: () => ({ loading: false, hasPermission: () => allowCreate }),
  PermissionGuard: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@modelsphere/ui", async (original) => ({
  ...await original<typeof import("@modelsphere/ui")>(),
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: () => null,
  DropdownMenuContent: ({ children, onClick }: { children: ReactNode; onClick?: import("react").MouseEventHandler<HTMLDivElement> }) => <div onClick={onClick}>{children}</div>,
  DropdownMenuItem: ({ children, onClick }: { children: ReactNode; onClick: () => void }) => <button onClick={onClick}>{children}</button>,
  ResourceTable: ({ titleActions, emptyAction }: { titleActions: ReactNode; emptyAction: ReactNode }) => <div data-table>{titleActions}{emptyAction}</div>,
}));
vi.mock("./ResourceOverview", () => ({ ResourceOverview: () => null }));
vi.mock("./ClusterOverview", () => ({ ClusterOverview: () => null }));
vi.mock("./DeploymentTrend", () => ({ DeploymentTrend: () => null }));
vi.mock("./components/ProfileEditor", () => ({
  useProfileEditor: (_profile: unknown, _yaml: string, onComplete: () => void) => { saveComplete = onComplete; return {}; },
  ProfileEditorBody: () => null,
  SaveButton: () => <button onClick={() => saveComplete()}>Save setup</button>,
}));

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
const originState = { fromList: true };
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  allowCreate = true;
  setLocale("en-US");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["cluster"], { allowDeploy: true, catalogs: [{ name: "private catalog", source: "https://catalog.example", schema: "v2" }] });
  client.setQueryData(["catalog", "private catalog"], { schema: "v2", models: [{ name: "team/qwen", source: { hf: "team/qwen" }, variants: [{ id: "recipe", engine: "vllm", requires: { gpus: 1 } }] }] });
  client.setQueryData(["profile"], { profile: {} });
  client.setQueryData(["nodes"], { nodes: [], summary: { gpus: 0, gpusUsed: 0 } });
  client.setQueryData(["deployments", "dashboard", "all"], { deployments: [], summary: { total: 0 } });
  client.setQueryData(["fleets", "dashboard", "list"], { namespace: "llm-route", items: [] });
  client.setQueryData(["model-files", "dashboard", "overview"], { items: [], nodes: [] });
  client.setQueryData(["router", "dashboard", "access"], { callableModels: 0, activeKeys: 0, totalKeys: 0, gatewayHealthy: true });
  client.setQueryData(["runs", "dashboard"], { runs: [] });
  client.setQueryData(["profile-template"], { profile: {}, yaml: "" });
});
afterEach(async () => {
  await act(() => root.unmount());
  client.clear();
  container.remove();
});
function Location() { current = useLocation(); return null; }
async function mount(path: string, page: ReactNode) {
  await act(() => root.render(
    <QueryClientProvider client={client}>
      <ModuleProvider module={{ id: "inferences", title: "Inference", basePath: "/inferences", pages: [] }}>
        <MemoryRouter initialEntries={[{ ...parsePath(path), state: originState }]}>
          <Location />
          <Routes><Route path="*" element={page} /><Route path="/inference-fleets/new" element={<p>Unified wizard</p>} /><Route path="/inference-fleets/deployments" element={<p>Instances</p>} /></Routes>
        </MemoryRouter>
      </ModuleProvider>
    </QueryClientProvider>,
  ));
}
function parsePath(path: string) {
  const url = new URL(path, "https://console.example");
  return { pathname: url.pathname, search: url.search, hash: url.hash };
}

it("catalog card deploy preserves model, catalog and cancellation context", async () => {
  const origin = "/inferences/catalog?catalog=private+catalog&q=qwen#models";
  await mount(origin, <CatalogPage />);
  const deploy = [...container.querySelectorAll("button")].find((button) => button.textContent === "Deploy");
  expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toContain("Deploy");
  await act(() => deploy!.click());
  expect(current.pathname).toBe("/inference-fleets/new");
  expect(new URLSearchParams(current.search).get("catalog")).toBe("private catalog");
  expect(new URLSearchParams(current.search).get("model")).toBe("team/qwen");
  expect(current.state).toEqual({ from: origin, originState });
});

it.each(["permission", "allowDeploy"])("catalog hides deployment without %s", async (blocked) => {
  if (blocked === "permission") allowCreate = false;
  else client.setQueryData(["cluster"], { ...client.getQueryData<object>(["cluster"]), allowDeploy: false });
  await mount("/inferences/catalog?catalog=private+catalog", <CatalogPage />);
  expect([...container.querySelectorAll("button")].some((button) => button.textContent === "Deploy")).toBe(false);
});

it("dashboard links its six overview metrics and model services table to the upgraded destinations and empty action to creation", async () => {
  await mount("/overview?range=day#inferences", <InferencesOverview session={null} />);
  const metricLinks = [...container.querySelectorAll("a")].filter((link) => link.querySelector('[role="group"]'));
  expect(metricLinks).toHaveLength(6);
  expect(metricLinks.map((link) => link.getAttribute("href"))).toEqual([
    FLEETS_DEPLOYMENTS_PATH,
    INSTANCES_TAB_PATH,
    MODEL_FILES_PATH,
    "/inferences/gpus",
    API_KEYS_PATH,
    "/inferences/catalog",
  ]);
  expect(container.querySelector(`[data-table] a[href="${FLEETS_DEPLOYMENTS_PATH}"]`)).not.toBeNull();
  const create = container.querySelector<HTMLAnchorElement>('[data-table] a[href="/inference-fleets/new"]');
  expect(create).not.toBeNull();
  await act(() => create!.click());
  expect(current.state).toEqual({ from: "/overview?range=day#inferences", originState });
});

it.each(["permission", "allowDeploy"])("dashboard hides empty creation without %s", async (blocked) => {
  if (blocked === "permission") allowCreate = false;
  else client.setQueryData(["cluster"], { ...client.getQueryData<object>(["cluster"]), allowDeploy: false });
  await mount("/overview", <InferencesOverview session={null} />);
  expect(container.querySelector('a[href="/inference-fleets/new"]')).toBeNull();
});

it("setup completion navigates to the instances tab", async () => {
  await mount("/inferences/setup", <SetupPage />);
  expect(container.textContent).toContain("Save setup");
  await act(() => [...container.querySelectorAll("button")].find((button) => button.textContent === "Save setup")!.click());
  expect(current.pathname + current.search).toBe(INSTANCES_TAB_PATH);
});

it("create paths retain legacy hints and explicit recipe without mutating the input", () => {
  const params = new URLSearchParams({ deploy: "1", catalog: "a/b", model: "team/qwen", variant: "pinned recipe", node: "gpu-a", localPath: "/weights/qwen", modelKey: "model:key", labelPrefix: "prefix" });
  const before = params.toString();
  const path = buildFleetCreatePath(params);
  expect(path.split("?")[0]).toBe("/inference-fleets/new");
  const result = new URLSearchParams(path.split("?")[1]);
  expect(result.has("deploy")).toBe(false);
  for (const [key, value] of params) if (key !== "deploy") expect(result.get(key)).toBe(value);
  expect(params.toString()).toBe(before);
});
