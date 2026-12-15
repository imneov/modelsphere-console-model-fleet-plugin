import { describe, expect, it } from "vitest";
import type { CatalogResponse, Deployment, ReleaseStatus, Run } from "@swiss/lib/api";
import type { Fleet } from "../api";
import {
  currentState,
  fleetHealth,
  fleetRank,
  formatBytes,
  healthBucket,
  HISTORY_LIMIT,
  isEphemeralCanaryRelease,
  isModelStoreAgentReady,
  recordedTimeline,
  summarizeModelFiles,
  supportedTotals,
  timelineTotals,
} from "./dashboard-lib";

const from = "2026-10-10T12:15:00.000Z";
const to = "2026-10-11T12:15:00.000Z";
const run = (id: number, startedAt: string, action = "install", extra: Partial<Run> = {}): Run => ({
  id,
  startedAt,
  endedAt: startedAt,
  action,
  namespace: "models",
  release: `model-${id}`,
  planHash: "hash",
  changed: true,
  ...extra,
});
const catalog: CatalogResponse = {
  name: "default",
  ref: "main",
  source: "https://catalog.example",
  schema: "v2",
  models: [
    {
      name: "alpha",
      source: { hf: "org/alpha" },
      defaultVariant: "base",
      variants: [
        { id: "base", version: "2", digest: "b2", engine: "vllm", chart: { name: "vllm", version: "2" }, requires: { gpus: 1 } },
        { id: "tuned", version: "1", digest: "t1", engine: "sglang", chart: { name: "sglang", version: "2" }, requires: { gpus: 2 } },
      ],
    },
  ],
};

describe("supported catalog totals", () => {
  it("counts every variant at the pin its catalog lists now", () =>
    expect(supportedTotals([catalog])).toEqual({ models: 1, recipes: 2 }));
  it("does not double-count mirrored catalog entries", () =>
    expect(supportedTotals([catalog, { ...catalog, name: "mirror" }])).toEqual({ models: 1, recipes: 2 }));
  it("does not count deprecated models as current support", () => {
    const old = { ...catalog, models: catalog.models.map((m) => ({ ...m, deprecated: "retired" })) };
    expect(supportedTotals([old])).toEqual({ models: 0, recipes: 0 });
  });
  it("distinguishes different model sources and recipe pins", () => {
    const other = { ...catalog, models: catalog.models.map((m) => ({ ...m, source: { hf: "other/alpha" } })) };
    const moved = {
      ...catalog,
      models: catalog.models.map((m) => ({ ...m, variants: m.variants.map((v) => ({ ...v, version: "3", digest: "x" })) })),
    };
    expect(supportedTotals([catalog, other])).toEqual({ models: 2, recipes: 4 });
    expect(supportedTotals([catalog, moved])).toEqual({ models: 1, recipes: 4 });
  });
});

describe("service health while uninstalling", () => {
  const row = (over: Partial<Deployment> = {}): Deployment => ({ release: "q", namespace: "models", revision: 1, ...over });
  const live = (over: Partial<ReleaseStatus> = {}): ReleaseStatus => ({
    release: "q",
    namespace: "models",
    exists: true,
    revision: 1,
    pods: [],
    ready: 0,
    total: 0,
    ...over,
  });

  it("counts an uninstalling release as degraded, from the list row or the live status", () => {
    expect(healthBucket(currentState(row({ phase: "uninstalling", status: "failed" })))).toBe("degraded");
    expect(healthBucket(currentState(row({ status: "deployed", phase: "applied" }), { data: live({ exists: false, helmStatus: "failed", planStatus: { phase: "uninstalling" } }) }))).toBe("degraded");
    expect(healthBucket(currentState(row({ status: "deployed" }), { data: live({ ready: 1, total: 1, llmservice: { phase: "uninstalling" } }) }))).toBe("degraded");
  });
});

describe("recorded deployment timeline", () => {
  it("zero-fills a complete 24-hour window including partial edge hours", () => {
    const data = recordedTimeline([], from, to, true);
    expect(data.buckets).toHaveLength(25);
    expect(data.buckets[0].at).toBe("2026-10-10T12:00:00.000Z");
    expect(data.buckets.at(-1)?.at).toBe("2026-10-11T12:00:00.000Z");
    expect(timelineTotals(data)).toEqual({ started: 0, updated: 0, failed: 0 });
  });
  it("includes the start boundary and excludes the end and future records", () => {
    const data = recordedTimeline(
      [run(1, from), run(2, "2026-10-10T12:14:59Z"), run(3, to), run(4, "2026-10-11T13:00:00Z")],
      from,
      to,
      true,
    );
    expect(timelineTotals(data)?.started).toBe(1);
  });
  it("classifies starts updates rollbacks and failures and excludes no-op or unrelated operations", () => {
    const at = "2026-10-10T14:30:00Z";
    const data = recordedTimeline(
      [
        run(1, at),
        run(2, at, "apply"),
        run(3, at, "rollback"),
        run(4, at, "install", { error: "failed", changed: false }),
        run(5, at, "apply", { changed: false }),
        run(6, at, "diff"),
        run(7, at, "uninstall"),
      ],
      from,
      to,
      true,
    );
    expect(timelineTotals(data)).toEqual({ started: 1, updated: 2, failed: 1 });
    expect(data.buckets.find((b) => b.at.includes("14:00:00"))).toMatchObject({ started: 1, updated: 2, failed: 1 });
  });
  it("buckets offset timestamps by their actual UTC instant", () => {
    const data = recordedTimeline([run(1, "2026-10-10T16:30:00+02:00")], from, to, true);
    expect(data.buckets.find((b) => b.at === "2026-10-10T14:00:00.000Z")?.started).toBe(1);
  });
  it("never fabricates a zero curve when persistence is absent", () => {
    const data = recordedTimeline([], from, to, false);
    expect(data.buckets).toEqual([]);
    expect(timelineTotals(data)).toBeNull();
  });
  it("does not treat a capped history response as a complete day", () => {
    const data = recordedTimeline(
      Array.from({ length: HISTORY_LIMIT }, (_, i) => run(i, "2026-10-10T14:30:00Z")),
      from,
      to,
      true,
    );
    expect(data.complete).toBe(false);
    expect(data.buckets).toHaveLength(25);
    expect(data.buckets.reduce((n, b) => n + b.started, 0)).toBe(500);
    expect(timelineTotals(data)).toBeNull();
  });
  it.each([from, "2026-10-10T11:00:00Z"])("treats a capped action reaching %s as complete", (oldest) => {
    const runs = Array.from({ length: HISTORY_LIMIT }, (_, i) => run(i, i === 499 ? oldest : "2026-10-10T14:30:00Z"));
    const data = recordedTimeline(runs, from, to, true);
    expect(data.complete).toBe(true);
    expect(data.buckets).toHaveLength(25);
    expect(timelineTotals(data)?.started).toBe(oldest === from ? 500 : 499);
  });
  it("assesses each action cap independently", () => {
    const runs = ["install", "apply", "rollback"].flatMap((action) =>
      Array.from({ length: 200 }, (_, i) => run(i, "2026-10-10T14:30:00Z", action)));
    expect(recordedTimeline(runs, from, to, true).complete).toBe(true);
    runs.push(...Array.from({ length: 300 }, (_, i) => run(i, "2026-10-10T14:30:00Z", "apply")));
    runs.push(run(900, from, "install"));
    expect(recordedTimeline(runs, from, to, true).complete).toBe(false);
  });
  it("reports malformed relevant timestamps instead of silently hiding events", () =>
    expect(() => recordedTimeline([run(1, "bad-time")], from, to, true)).toThrow("timestamp"));
  it("rejects invalid or inverted time windows", () =>
    expect(() => recordedTimeline([], to, from, true)).toThrow("range"));
});

describe("fleet health and ranking", () => {
  const makeFleet = (name: string, conditions: NonNullable<Fleet["status"]>["conditions"], readyReplicas = 0, maxConcurrency = 0): Fleet => ({
    metadata: { name, namespace: "llm-route", uid: `uid-${name}`, generation: 1, creationTimestamp: from },
    spec: {
      modelName: name,
      members: [{ name: "m1", hardware: { vendor: "nvidia", model: "NVIDIA-H800" }, backend: { modelRouteRef: "r1" } }],
    },
    status: {
      observedGeneration: 1,
      conditions,
      totalCapacity: { readyReplicas, maxConcurrency },
    },
  });

  it("classifies ready, notReady, and stopped fleets and sums capacity", () => {
    const ready = makeFleet("a-ready", [
      { type: "GatewaySynced", status: "True" },
      { type: "Ready", status: "True" },
    ], 2, 128);
    const pending = makeFleet("b-pending", [
      { type: "GatewaySynced", status: "True" },
      { type: "Ready", status: "False", message: "no member has a ready backend" },
    ], 0, 0);
    const stopped = makeFleet("c-stopped", [
      { type: "GatewaySynced", status: "True", reason: "AllMembersDisabled" },
    ], 0, 0);

    expect(fleetHealth([ready, pending, stopped])).toEqual({
      total: 3,
      ready: 1,
      notReady: 1,
      stopped: 1,
      readyReplicas: 2,
      maxConcurrency: 128,
    });
    expect(fleetRank(pending)).toBeLessThan(fleetRank(ready));
    expect(fleetRank(ready)).toBeLessThan(fleetRank(stopped));
  });
});

describe("model files overview summary", () => {
  it("detects offline agents, groups ready models across nodes, and puts active downloads first", () => {
    const summary = summarizeModelFiles({
      config: { modelDirs: ["/mnt/disk0/models"], labelPrefix: "model.modelsphere.dev" },
      nodes: [
        { name: "h800-36", ready: true, gpuProduct: "NVIDIA-H800", gpuCount: "8", readyCount: 0 },
        {
          name: "gpu-16",
          ready: true,
          readyCount: 2,
          disks: [{ path: "/mnt/disk0/models", totalBytes: 2 * 1024 ** 4, availableBytes: 1.5 * 1024 ** 4 }],
        },
        {
          name: "gpu-17",
          ready: true,
          agentReady: true,
          gpuProduct: "NVIDIA-H800",
          gpuCount: "8",
          readyCount: 1,
          disks: [{ path: "/mnt/disk0/models", totalBytes: 2 * 1024 ** 4, availableBytes: 1.5 * 1024 ** 4 }],
        },
      ],
      items: [
        {
          id: "gpu-16/qwen3",
          key: "qwen3",
          name: "Qwen/Qwen3-8B",
          node: "gpu-16",
          state: "ready",
          relPath: "Qwen/Qwen3-8B",
          fullPath: "/mnt/disk0/models/Qwen/Qwen3-8B",
          sizeBytes: 16 * 1024 ** 3,
          matchedRecipe: { catalog: "upstreamv2", model: "qwen3-8b", variantCount: 3 },
        },
        {
          id: "gpu-17/qwen3",
          key: "qwen3",
          name: "Qwen/Qwen3-8B",
          node: "gpu-17",
          state: "ready",
          relPath: "Qwen/Qwen3-8B",
          fullPath: "/mnt/disk0/models/Qwen/Qwen3-8B",
          sizeBytes: 16 * 1024 ** 3,
          matchedRecipe: { catalog: "upstreamv2", model: "qwen3-8b", variantCount: 3 },
        },
        {
          id: "gpu-17/dl",
          key: "dl",
          name: "Qwen/Qwen3-32B",
          node: "gpu-17",
          state: "downloading",
          relPath: "Qwen3-32B",
          fullPath: "/mnt/disk0/models/Qwen3-32B",
          downloadedBytes: 500,
          expectedBytes: 1000,
        },
      ],
    });

    expect(isModelStoreAgentReady({ name: "h800-36", ready: true, readyCount: 0 })).toBe(false);
    expect(isModelStoreAgentReady({ name: "x", ready: true, agentReady: false, disks: [{ path: "/", totalBytes: 1, availableBytes: 1 }], readyCount: 0 })).toBe(false);
    expect(summary.agentReadyCount).toBe(2);
    expect(summary.offlineNodes.map((n) => n.name)).toEqual(["h800-36"]);
    expect(summary.readyEntries).toBe(2);
    expect(summary.uniqueModels).toBe(1);
    expect(summary.downloading).toBe(1);
    expect(summary.entries[0].state).toBe("downloading");
    expect(summary.entries[0].progressPct).toBe(50);
    expect(summary.entries[1].nodes).toEqual(["gpu-16", "gpu-17"]);
    expect(summary.entries[1].gpuNodes).toEqual(["gpu-17"]);
    expect(summary.entries[1].deploySample?.node).toBe("gpu-17");
    expect(formatBytes(1536 * 1024 ** 3)).toBe("1.50 TiB");
  });

  it("identifies ephemeral canary e2e releases without touching normal releases", () => {
    expect(isEphemeralCanaryRelease("ce2e-82639c9f-provisioned-p", "canary")).toBe(true);
    expect(isEphemeralCanaryRelease("qwen3-6-35b-a3b-01", "qwen3-6-35b-a3b")).toBe(false);
    expect(isEphemeralCanaryRelease("prod-canary", "canary")).toBe(false);
  });
});
