// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ResourceTableProps } from "@modelsphere/ui";
import type { Deployment } from "@swiss/lib/api";
import type { Fleet, FleetApi } from "../api";
import { creationMemberships, loadInferenceFleetMemberships } from "../inferenceFleetMembership";
import { InferenceList } from "./InferenceList";

let table: ResourceTableProps<Deployment & { key: string }>;
vi.mock("@modelsphere/ui", async (original) => ({
  ...await original<typeof import("@modelsphere/ui")>(),
  ResourceTable: (props: typeof table) => { table = props; return null; },
}));
const fleet = (name: string, namespace = "models", release = "shared"): Fleet => ({
  metadata: { name, namespace: "fleets", uid: name, generation: 1, creationTimestamp: "" },
  spec: { members: [{ name: "gpu", hardware: { vendor: "nvidia", model: "A100" }, backend: { modelRouteRef: `${namespace}/route` } }] },
  creation: { request: { name, modelName: "Qwen", members: [{ name: "gpu", namespace, release }] } },
});
let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["cluster"], { allowDeploy: false });
  const deployments: Deployment[] = [
    { namespace: "models", release: "shared", model: "Qwen" },
    { namespace: "other", release: "shared", model: "Qwen" },
    ...Array.from({ length: 27 }, (_, index) => ({ namespace: "models", release: `release-${index}`, model: "Llama" })),
  ];
  client.setQueryData(["deployments", "inferences", 1, 25], { deployments: deployments.slice(0, 25), summary: { total: 29 } });
  client.setQueryData(["deployments", "dashboard", "all"], { deployments, summary: { total: 29 } });
});
afterEach(async () => {
  await act(() => root.unmount());
  client.clear();
  host.remove();
});
async function mount(query: string, fleets?: Fleet[]) {
  await act(() => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[`/inference-fleets?tab=instances&${query}`]}><InferenceList embedded fleets={fleets} /></MemoryRouter></QueryClientProvider>));
}
async function renderFleetCell(index = 0) {
  const cell = table.columns.find(({ key }) => key === "fleet")!;
  const cellHost = document.createElement("div");
  const cellRoot = createRoot(cellHost);
  await act(() => cellRoot.render(<MemoryRouter>{cell.render!(table.data[index], index)}</MemoryRouter>));
  const html = cellHost.innerHTML;
  await act(() => cellRoot.unmount());
  return html;
}

it("keys creation records by namespace and release and retains every Fleet association", async () => {
  const memberships = creationMemberships([fleet("first"), fleet("second")]);
  expect(memberships.byRelease.get("models/shared")?.map(({ fleet }) => fleet.metadata.name)).toEqual(["first", "second"]);
  expect(memberships.byRelease.has("other/shared")).toBe(false);
  await mount("ownership=fleet", [fleet("first"), fleet("second")]);
  expect(table.data.map(({ namespace, release }) => `${namespace}/${release}`)).toEqual(["models/shared"]);
  const html = await renderFleetCell();
  expect(html).toContain('/inference-fleets/first/details?namespace=fleets');
  expect(html).toContain('/inference-fleets/second/details?namespace=fleets');
});

it("searches Fleet names against all pages and reports the filtered total", async () => {
  await mount("q=SpecialFleet", [fleet("SpecialFleet", "models", "release-26")]);
  expect(table.mode).toBe("static");
  expect(table.data.map(({ release }) => release)).toEqual(["release-26"]);
  expect(table.total).toBe(1);
});

it("excludes only exact Fleet members from the standalone inventory", async () => {
  await mount("ownership=standalone", [fleet("first")]);
  expect(table.data).toHaveLength(28);
  expect(table.data.some(({ namespace, release }) => namespace === "other" && release === "shared")).toBe(true);
});

it("keeps unreadable Fleet ownership unknown and out of standalone filtering", async () => {
  await mount("");
  expect(await renderFleetCell()).toMatch(/未知|Unknown/);
  await act(() => root.unmount());
  root = createRoot(host);
  await mount("ownership=standalone");
  expect(table.data).toEqual([]);
});

it("resolves legacy members through verified ModelRoute objects", async () => {
  const legacy = fleet("legacy");
  delete legacy.creation;
  const api = {
    listDeployments: vi.fn().mockResolvedValue({ deployments: [{ namespace: "models", release: "actual-release", route: "route" }], perPage: 100, summary: { total: 1 } }),
    releaseObjects: vi.fn().mockImplementation(async ({ release }: { release: string }) => release === "actual-release" ? [{ ref: { apiVersion: "routing.modelsphere.dev/v1alpha1", kind: "ModelRoute", namespace: "models", name: "route" } }] : []),
    releasePlan: vi.fn().mockResolvedValue(null),
  } as unknown as FleetApi;
  const result = await loadInferenceFleetMemberships([legacy], api, new AbortController().signal);
  expect(result.complete).toBe(true);
  expect(result.byRelease.get("models/actual-release")?.[0].fleet.metadata.name).toBe("legacy");
  expect(result.byRelease.has("models/gpu")).toBe(false);
});

it("does not infer standalone when legacy membership resolution is unavailable", async () => {
  const legacy = fleet("legacy");
  delete legacy.creation;
  const result = await loadInferenceFleetMemberships([legacy], undefined, new AbortController().signal);
  expect(result.complete).toBe(false);
});

it("shows unknown after a membership refresh fails even with cached data", async () => {
  await mount("", []);
  expect(await renderFleetCell()).toMatch(/独立实例|Standalone instance/);
  await act(() => {
    client.getQueryCache().find({ queryKey: ["inference-fleet-membership"], exact: false })!.setState({ status: "error", error: new Error("unavailable") });
  });
  await vi.waitFor(async () => expect(await renderFleetCell()).toMatch(/未知|Unknown/));
});

it("resolves legacy ownership when the API becomes available without a targetId", async () => {
  const legacy = fleet("late-api");
  delete legacy.creation;
  const fleets = [legacy];
  const render = async (membershipApi?: FleetApi) => {
    await act(() => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/inference-fleets?tab=instances&ownership=fleet"]}><InferenceList embedded fleets={fleets} membershipApi={membershipApi} /></MemoryRouter></QueryClientProvider>));
  };
  await render();
  expect(table.data).toEqual([]);
  const api = {
    listDeployments: vi.fn().mockResolvedValue({ deployments: [{ namespace: "models", release: "shared", route: "route" }], perPage: 100, summary: { total: 1 } }),
    releaseObjects: vi.fn().mockResolvedValue([{ ref: { apiVersion: "routing.modelsphere.dev/v1alpha1", kind: "ModelRoute", namespace: "models", name: "route" } }]),
    releasePlan: vi.fn().mockResolvedValue(null),
  } as unknown as FleetApi;
  await render(api);
  await vi.waitFor(() => expect(table.data.map(({ namespace, release }) => `${namespace}/${release}`)).toEqual(["models/shared"]));
  expect(api.listDeployments).toHaveBeenCalled();
});
