// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useSearchParams } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Deployment } from "@swiss/lib/api";
import type { ResourceTableProps } from "@modelsphere/ui";
import { ModuleProvider } from "@inferences/test-support/module";
import { InferenceList } from "./InferenceList";

type Row = Deployment & { key: string };
let table: ResourceTableProps<Row>;
let currentSearch: string;
let currentState: unknown;
let allowCreate = true;
vi.mock("@modelsphere/plugin-sdk", async (original) => ({
  ...await original<typeof import("@modelsphere/plugin-sdk")>(),
  usePermissions: () => ({ loading: false, hasPermission: () => allowCreate }),
}));
vi.mock("@modelsphere/ui", async (original) => ({
  ...await original<typeof import("@modelsphere/ui")>(),
  ResourceTable: (props: ResourceTableProps<Row>) => { table = props; return null; },
}));

const rows: Deployment[] = [
  { release: "support", namespace: "models", model: "Qwen", route: "chat", status: "deployed" },
  { release: "batch", namespace: "models", model: "Llama", route: "offline", status: "failed" },
  { release: "support-copy", namespace: "staging", model: "Qwen", status: "deployed" },
];
const response = { deployments: rows, summary: { total: rows.length, catalogBehind: 0 } };
let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let sequence = 0;
let replaceFilters: (query: string) => void;

function List() {
  const [, setParams] = useSearchParams();
  const location = useLocation();
  currentSearch = location.search;
  currentState = location.state;
  replaceFilters = (query) => setParams(query, { replace: true, state: location.state });
  return <InferenceList embedded fleets={[]} />;
}
function Detail() {
  const location = useLocation();
  currentSearch = location.search;
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>{String(location.state?.fromList)}</button>;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  allowCreate = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["cluster"], { allowDeploy: false });
  client.setQueryData(["deployments", "dashboard", "all"], response);
  for (const page of [1, 2]) client.setQueryData(["deployments", "inferences", page, 25], response);
});
afterEach(async () => {
  await act(() => root.unmount());
  client.clear();
  container.remove();
});
async function mount(query = "") {
  await act(() => root.render(
    <QueryClientProvider client={client}>
      <ModuleProvider module={{ id: "inferences", title: "Inference", basePath: "/inference-fleets", pages: [] }}>
        <MemoryRouter initialEntries={[{ pathname: "/inferences", search: query, key: `list-${sequence++}` }]}>
          <Routes>
            <Route path="/inferences" element={<List />} />
            <Route path="/inferences/:release/details" element={<Detail />} />
            <Route path="/inference-fleets/new" element={<Create />} />
          </Routes>
        </MemoryRouter>
      </ModuleProvider>
    </QueryClientProvider>,
  ));
}

it.each([
  ["?q=SUPPORT", ["support", "support-copy"]],
  ["?q=qwen&namespace=models&state=applied", ["support"]],
  ["?q=%2Foffline%2F&state=failed", ["batch"]],
  ["?namespace=missing", []],
])("filters the complete inventory for %s", async (query, expected) => {
  await mount(query);
  expect(table.mode).toBe("static");
  expect(table.data.map((row) => row.release)).toEqual(expected);
});

it("restores the page and hidden columns after row navigation", async () => {
  await mount();
  await act(() => table.onPageChange?.(2));
  await act(() => table.onColumnVisibilityChange?.({ model: false }));
  await act(() => table.onRowClick?.(table.data[0]));
  expect(container.textContent).toBe("true");
  await act(() => container.querySelector("button")!.click());
  expect(table.page).toBe(2);
  expect(table.columnVisibility).toEqual({ model: false });
});

it("keeps hidden columns when changing and clearing filters", async () => {
  await mount();
  await act(() => table.onColumnVisibilityChange?.({ model: false }));
  // The clear action uses the same history replacement as the search controls.
  await act(() => table.onClearFilters?.());
  expect(table.columnVisibility).toEqual({ model: false });
  await act(() => replaceFilters("?q=Qwen"));
  expect(table.data.map((row) => row.release)).toEqual(["support", "support-copy"]);
  await act(() => table.onClearFilters?.());
  expect(table.mode).toBe("remote");
  expect(table.columnVisibility).toEqual({ model: false });
});

function Create() {
  const location = useLocation();
  currentState = location.state;
  return <div>Unified creation</div>;
}

it("opens the unified wizard with the instances origin", async () => {
  client.setQueryData(["cluster"], { allowDeploy: true });
  await mount();
  await act(() => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/inference-fleets/deployments?tab=instances"]}>
        <Routes><Route path="/inference-fleets/deployments" element={<InferenceList embedded fleets={[]} />} /><Route path="/inference-fleets/new" element={<Create />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  const { createRoot: createButtonRoot } = await import("react-dom/client");
  const buttonHost = document.createElement("div");
  const buttonRoot = createButtonRoot(buttonHost);
  await act(() => buttonRoot.render(table.toolbarLeft));
  expect(buttonHost.querySelector("button")?.disabled).toBe(false);
  await act(() => buttonHost.querySelector("button")!.click());
  expect(container.textContent).toBe("Unified creation");
  expect(currentState).toMatchObject({ from: "/inference-fleets/deployments?tab=instances", originState: { listEntry: expect.any(String) } });
  await act(() => buttonRoot.unmount());
});

it.each([
  [false, true], [true, false], [true, undefined],
])("requires create permission %s and backend deployment permission %s", async (permission, allowDeploy) => {
  allowCreate = permission;
  client.setQueryData(["cluster"], { allowDeploy });
  await mount();
  const host = document.createElement("div");
  const buttonRoot = createRoot(host);
  await act(() => buttonRoot.render(table.toolbarLeft));
  expect(host.querySelector("button")?.disabled).toBe(true);
  await act(() => buttonRoot.unmount());
});

it("keeps version actions in the inference namespace under the Fleet module", async () => {
  await mount();
  const actions = typeof table.rowActions === "function" ? table.rowActions(table.data[0]) : table.rowActions;
  const versions = actions?.find(({ key }) => key === "versions");
  await act(() => versions?.onClick?.(table.data[0]));
  expect(container.textContent).toBe("true");
  expect(currentSearch).toBe("?namespace=models&tab=versions");
});

it("displays and filters by live pod readiness instead of green applied when status is loaded", async () => {
  client.setQueryData(["status", "models", "support"], {
    release: "support",
    namespace: "models",
    exists: true,
    revision: 1,
    helmStatus: "deployed",
    ready: 0,
    total: 1,
    pods: [{ name: "support-0", phase: "Pending", ready: false, restarts: 0, ageSeconds: 7200 }],
  });
  client.setQueryData(["status", "staging", "support-copy"], {
    release: "support-copy",
    namespace: "staging",
    exists: true,
    revision: 1,
    helmStatus: "deployed",
    ready: 1,
    total: 1,
    pods: [{ name: "support-copy-0", phase: "Running", ready: true, restarts: 0, ageSeconds: 300 }],
  });
  await mount("?state=stalled");
  expect(table.data.map((row) => row.release)).toEqual(["support"]);
  const stateCol = table.columns.find(({ key }) => key === "state")!;
  const cellHost = document.createElement("div");
  const cellRoot = createRoot(cellHost);
  await act(() => cellRoot.render(stateCol.render!(table.data[0], 0)));
  expect(cellHost.textContent).toMatch(/未就绪 0\/1|Not ready 0\/1/);
  expect(cellHost.innerHTML).toContain("bg-destructive");
  await act(() => cellRoot.unmount());
});
