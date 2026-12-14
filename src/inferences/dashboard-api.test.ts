import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDeploymentTimeline } from "./dashboard-api";
import { HISTORY_LIMIT, timelineTotals } from "./dashboard-lib";

const from = "2026-10-10T12:15:00.000Z";
const to = "2026-10-11T12:15:00.000Z";
const now = Date.parse(to);
const fetchMock = vi.fn();
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("document", { cookie: "" });
});
afterEach(() => vi.unstubAllGlobals());

describe("deployment history using published swissd APIs", () => {
  it("starts all three action queries in parallel and merges their history", async () => {
    const pending: (() => void)[] = [];
    fetchMock.mockImplementation((input: string) => new Promise<Response>((resolve) => {
      const action = new URL(input, "http://test").searchParams.get("action");
      pending.push(() => resolve(json({ hasStore: true, runs: [{
        id: pending.length, namespace: "models", release: "example", action,
        planHash: "hash", changed: true, startedAt: from, endedAt: from,
      }] })));
    }));
    const request = readDeploymentTimeline(now);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(
      ["install", "apply", "rollback"].map((action) =>
        `/oapis/swiss.modelsphere.dev/v1alpha1/runs?action=${action}&limit=${HISTORY_LIMIT}`),
    );
    pending.forEach((resolve) => resolve());
    const result = await request;
    expect(result.hasStore).toBe(true);
    expect(result.complete).toBe(true);
    expect(timelineTotals(result)).toEqual({ started: 1, updated: 2, failed: 0 });
  });

  it("zero-fills a known empty persisted history over the requested window", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ hasStore: true, runs: [] })));
    const result = await readDeploymentTimeline(now);
    expect(result.from).toBe(from);
    expect(result.to).toBe(to);
    expect(result.complete).toBe(true);
    expect(result.buckets).toHaveLength(25);
    expect(timelineTotals(result)).toEqual({ started: 0, updated: 0, failed: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps a server without persistence distinct from zero operations", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ hasStore: false, runs: [] })));
    const result = await readDeploymentTimeline(now);
    expect(result.hasStore).toBe(false);
    expect(result.buckets).toEqual([]);
    expect(timelineTotals(result)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([400, 403, 404, 500, 503])("does not hide HTTP %s failures with another endpoint request", async (status) => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ error: "real backend failure" }, status)));
    await expect(readDeploymentTimeline(now)).rejects.toThrow("real backend failure");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([{ ok: true }, { hasStore: true }, { runs: [] }, { hasStore: true, runs: null }])(
    "rejects malformed history responses",
    async (body) => {
      fetchMock.mockImplementation(() => Promise.resolve(json(body)));
      await expect(readDeploymentTimeline(now)).rejects.toThrow("Invalid deployment history response");
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );
});
