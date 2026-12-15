// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Run } from "@swiss/lib/api";
import { DeploymentTrend } from "./DeploymentTrend";
import { HISTORY_LIMIT, recordedTimeline, type DeploymentBucket, type RequestMetricBucket } from "./dashboard-lib";

// Test the lazy chart mount contract here; live Console verifies host Recharts.
vi.mock("@inferences/TrendPlot", () => ({
  TrendPlot: ({ buckets }: { buckets: DeploymentBucket[] }) =>
    <svg data-testid="trend-plot" data-started={buckets.reduce((n, b) => n + b.started, 0)} />,
  RequestTrendPlot: ({ buckets }: { buckets: RequestMetricBucket[] }) =>
    <svg data-testid="request-plot" data-total={buckets.reduce((n, b) => n + b.total, 0)} />,
}));
let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
});
afterEach(async () => {
  await act(() => root.unmount());
  client.clear();
  container.remove();
});

it.each([true, false])("renders capped history with complete=%s and only warns for partial data", async (complete) => {
  const from = "2026-10-10T12:15:00.000Z";
  const to = "2026-10-11T12:15:00.000Z";
  const runs: Run[] = Array.from({ length: HISTORY_LIMIT }, (_, i) => ({
    id: i, namespace: "models", release: "test", action: "install", changed: true, planHash: "hash",
    startedAt: complete && i === 499 ? "2026-10-10T11:00:00Z" : "2026-10-10T14:30:00Z", endedAt: to,
  }));
  client.setQueryData(["fleets", "dashboard", "request-metrics"], { available: false, buckets: [] });
  client.setQueryData(["runs", "dashboard", "timeline"], recordedTimeline(runs, from, to, true));
  await act(async () => {
    root.render(<QueryClientProvider client={client}><MemoryRouter><DeploymentTrend /></MemoryRouter></QueryClientProvider>);
  });
  await vi.waitFor(() => expect(container.querySelector('[data-testid="trend-plot"]')).not.toBeNull());
  expect(container.querySelector('[data-testid="trend-plot"]')?.getAttribute("data-started")).toBe(complete ? "499" : "500");
  expect(container.querySelector('[role="status"]') !== null).toBe(!complete);
});

it("defaults to request volume curve when Prometheus metrics are available", async () => {
  client.setQueryData(["fleets", "dashboard", "request-metrics"], {
    available: true,
    buckets: [
      { at: "2026-10-10T12:00:00.000Z", total: 120, succeeded: 118, failed: 2 },
      { at: "2026-10-10T13:00:00.000Z", total: 80, succeeded: 80, failed: 0 },
    ],
    totals: { total: 200, succeeded: 198, failed: 2 },
  });
  client.setQueryData(["runs", "dashboard", "timeline"], recordedTimeline([], "2026-10-10T12:15:00.000Z", "2026-10-11T12:15:00.000Z", true));
  await act(async () => {
    root.render(<QueryClientProvider client={client}><MemoryRouter><DeploymentTrend /></MemoryRouter></QueryClientProvider>);
  });
  await vi.waitFor(() => expect(container.querySelector('[data-testid="request-plot"]')).not.toBeNull());
  expect(container.querySelector('[data-testid="request-plot"]')?.getAttribute("data-total")).toBe("200");
});
