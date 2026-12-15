import type { CatalogResponse, Deployment, ReleaseStatus, Run } from "@swiss/lib/api";
import type { Fleet } from "../api";
import { classifyFleetStatus, type FleetStatusBucketValue } from "../fleetStatusFilter";
import { publishedStatus } from "../FleetList";
import { releaseState, rowState, type State } from "@inferences/lib";

export const HOUR_MS = 3_600_000;
export const HISTORY_LIMIT = 500;
export const DEPLOYMENT_ACTIONS = ["install", "apply", "rollback"] as const;

export interface DeploymentBucket {
  at: string;
  started: number;
  updated: number;
  failed: number;
}

export interface DeploymentTimeline {
  hasStore: boolean;
  from: string;
  to: string;
  buckets: DeploymentBucket[];
  complete: boolean;
}

// A recipe is a variant at the pin its catalog lists now. Older versions are
// left out: a v2 index lists only current pins, and counting history would
// cost a fetch per variant.
export function supportedTotals(catalogs: CatalogResponse[]): { models: number; recipes: number } {
  const models = new Set<string>();
  const recipes = new Set<string>();
  for (const catalog of catalogs) {
    for (const model of catalog.models) {
      if (model.deprecated) continue;
      const identity = [model.name, model.source.hf, model.source.revision ?? ""];
      models.add(JSON.stringify(identity));
      for (const variant of model.variants) {
        recipes.add(JSON.stringify([...identity, variant.id, variant.version, variant.digest]));
      }
    }
  }
  return { models: models.size, recipes: recipes.size };
}

export function recordedTimeline(runs: Run[], from: string, to: string, hasStore: boolean): DeploymentTimeline {
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error("Invalid timeline range");
  // Each action is fetched separately, newest first. A full page can still
  // cover the window when its oldest valid timestamp reaches the start.
  const complete = DEPLOYMENT_ACTIONS.every((action) => {
    const actionRuns = runs.filter((run) => run.action === action);
    return actionRuns.length < HISTORY_LIMIT || actionRuns.some((run) => {
      const at = Date.parse(run.startedAt);
      return Number.isFinite(at) && at <= start;
    });
  });
  const result: DeploymentTimeline = { hasStore, from, to, complete, buckets: [] };
  if (!hasStore) return result;

  const first = Math.floor(start / HOUR_MS) * HOUR_MS;
  for (let hour = first; hour < end; hour += HOUR_MS) {
    result.buckets.push({ at: new Date(hour).toISOString(), started: 0, updated: 0, failed: 0 });
  }
  for (const run of runs) {
    if (!["install", "apply", "rollback"].includes(run.action)) continue;
    const at = Date.parse(run.startedAt);
    if (!Number.isFinite(at)) throw new Error("Invalid deployment timestamp");
    if (at < start || at >= end) continue;
    const bucket = result.buckets[Math.floor((at - first) / HOUR_MS)];
    if (run.error) bucket.failed++;
    else if (run.changed && run.action === "install") bucket.started++;
    else if (run.changed) bucket.updated++;
  }
  return result;
}

export function timelineTotals(timeline: DeploymentTimeline) {
  if (!timeline.hasStore || !timeline.complete) return null;
  return timeline.buckets.reduce(
    (sum, bucket) => ({
      started: sum.started + bucket.started,
      updated: sum.updated + bucket.updated,
      failed: sum.failed + bucket.failed,
    }),
    { started: 0, updated: 0, failed: 0 },
  );
}

export type HealthBucket = "serving" | "failed" | "degraded" | "unknown";
export interface ServiceHealth {
  serving: number;
  failed: number;
  degraded: number;
  ready: number;
  instances: number;
  unknown: number;
}
type StatusSlot = { data?: ReleaseStatus; error?: unknown };

// The state a dashboard row shows: live status when it loaded, the list row
// otherwise, and unknown when the read itself failed.
export function currentState(d: Deployment, s?: StatusSlot): State {
  if (s?.error) return { key: "unknown", tone: "muted" };
  return s?.data ? releaseState(s.data) : rowState(d);
}

export function healthBucket(state: State): HealthBucket {
  if (state.tone === "error") return "failed";
  if (state.key === "serving") return "serving";
  if (state.key === "loading" || state.key === "applying" || state.key === "noPods" || state.key === "uninstalling") return "degraded";
  return "unknown";
}

// Troubled first, so the preview surfaces what needs an operator.
export function healthRank(d: Deployment, s?: StatusSlot): number {
  const bucket = healthBucket(currentState(d, s));
  return bucket === "failed" ? 0 : bucket === "degraded" ? 1 : bucket === "serving" ? 2 : 3;
}

// Health counts assume every row's status read has settled (data or error):
// an unsettled read is unknown, never silently healthy or failed.
export function serviceHealth(rows: readonly Deployment[], statuses: readonly (StatusSlot | undefined)[]): ServiceHealth {
  const out: ServiceHealth = { serving: 0, failed: 0, degraded: 0, ready: 0, instances: 0, unknown: 0 };
  rows.forEach((_, i) => {
    const s = statuses[i];
    if (!s?.error && !s?.data) {
      out.unknown++;
      return;
    }
    out[healthBucket(currentState(rows[i], s))]++;
    if (s.data) {
      out.ready += s.data.ready;
      out.instances += s.data.total;
    }
  });
  return out;
}

export interface FleetHealth {
  total: number;
  ready: number;
  notReady: number;
  stopped: number;
  readyReplicas: number;
  maxConcurrency: number;
}

export function fleetBucket(fleet: Fleet): FleetStatusBucketValue {
  return classifyFleetStatus(publishedStatus(fleet).label);
}

// Surface not-ready services first, then ready services, then intentionally stopped ones.
export function fleetRank(fleet: Fleet): number {
  const bucket = fleetBucket(fleet);
  return bucket === "notReady" ? 0 : bucket === "ready" ? 1 : 2;
}

export function fleetHealth(fleets: readonly Fleet[]): FleetHealth {
  const out: FleetHealth = { total: fleets.length, ready: 0, notReady: 0, stopped: 0, readyReplicas: 0, maxConcurrency: 0 };
  for (const fleet of fleets) {
    out[fleetBucket(fleet)]++;
    out.readyReplicas += fleet.status?.totalCapacity?.readyReplicas ?? 0;
    out.maxConcurrency += fleet.status?.totalCapacity?.maxConcurrency ?? 0;
  }
  return out;
}

export interface ModelStoreDiskStatus {
  path: string;
  totalBytes: number;
  availableBytes: number;
}

export interface ModelStoreNodeSummary {
  name: string;
  ready: boolean;
  nodeReady?: boolean;
  agentReady?: boolean;
  agentStatus?: string;
  agentMessage?: string;
  gpuProduct?: string;
  gpuCount?: string;
  modelDirs?: string[];
  disks?: ModelStoreDiskStatus[];
  readyCount: number;
}

export interface ModelFileRecipeRef {
  catalog: string;
  model: string;
  displayName?: string;
  variantCount?: number;
}

export interface ModelFileItem {
  id: string;
  key: string;
  name: string;
  source?: string;
  sourceType?: string;
  node: string;
  state: string;
  relPath: string;
  rootDir?: string;
  fullPath: string;
  sizeBytes?: number;
  downloadedBytes?: number;
  expectedBytes?: number;
  message?: string;
  createdAt?: string;
  updatedAt?: string;
  matchedRecipe?: ModelFileRecipeRef;
}

export interface ModelStoreConfig {
  defaultCatalogScheme?: string;
  downloaderEnabled?: boolean;
  labelPrefix?: string;
  modelDirs?: string[];
}

export interface ModelFilesSnapshot {
  items: ModelFileItem[];
  nodes: ModelStoreNodeSummary[];
  config?: ModelStoreConfig;
}

export interface ModelFileEntrySummary {
  id: string;
  name: string;
  state: "downloading" | "pending" | "failed" | "ready";
  nodes: string[];
  gpuNodes: string[];
  sizeBytes: number;
  downloadedBytes: number;
  expectedBytes: number;
  progressPct: number | null;
  matchedRecipe?: ModelFileRecipeRef;
  message?: string;
  updatedAt?: string;
  deploySample?: ModelFileItem;
}

export interface OfflineModelStoreNode {
  name: string;
  status?: string;
  message?: string;
  hasGpu: boolean;
}

export interface ModelFilesOverviewSummary {
  totalEntries: number;
  readyEntries: number;
  uniqueModels: number;
  downloading: number;
  pending: number;
  failed: number;
  totalDiskBytes: number;
  availableDiskBytes: number;
  nodeCount: number;
  agentReadyCount: number;
  offlineNodes: OfflineModelStoreNode[];
  rootDir?: string;
  labelPrefix: string;
  entries: ModelFileEntrySummary[];
  nodeFiles: Record<string, { ready: number; active: number }>;
  nodeMap: Record<string, ModelStoreNodeSummary>;
}

export function isModelStoreAgentReady(node: ModelStoreNodeSummary): boolean {
  if (typeof node.agentReady === "boolean") return node.agentReady;
  if (node.agentStatus) {
    const normalized = node.agentStatus.trim().toLowerCase();
    if (normalized && normalized !== "ready" && normalized !== "running") return false;
  }
  return Array.isArray(node.disks) && node.disks.length > 0;
}

export function nodeHasGpu(node: ModelStoreNodeSummary): boolean {
  const count = Number(node.gpuCount ?? 0);
  return (Number.isFinite(count) && count > 0) || Boolean(node.gpuProduct);
}

function normalizeFileState(raw: string): ModelFileEntrySummary["state"] {
  const s = raw.trim().toLowerCase();
  if (s === "downloading") return "downloading";
  if (s === "pending" || s === "queued") return "pending";
  if (s === "failed" || s === "error") return "failed";
  return "ready";
}

function canonicalModelKey(item: ModelFileItem): string {
  const recipe = item.matchedRecipe?.model?.trim().toLowerCase();
  if (recipe) return `recipe:${recipe}`;
  const raw = (item.name || item.relPath || item.key).trim().replace(/^\/+/, "");
  const parts = raw.split("/").filter(Boolean);
  return `name:${(parts.at(-1) ?? raw).toLowerCase()}`;
}

export function summarizeModelFiles(snapshot: ModelFilesSnapshot): ModelFilesOverviewSummary {
  const nodeMap: Record<string, ModelStoreNodeSummary> = {};
  const nodeFiles: Record<string, { ready: number; active: number }> = {};
  let totalDiskBytes = 0;
  let availableDiskBytes = 0;
  let agentReadyCount = 0;
  const offlineNodes: OfflineModelStoreNode[] = [];

  for (const node of snapshot.nodes) {
    nodeMap[node.name] = node;
    nodeFiles[node.name] = { ready: 0, active: 0 };
    if (isModelStoreAgentReady(node)) {
      agentReadyCount++;
    } else {
      offlineNodes.push({
        name: node.name,
        status: node.agentStatus,
        message: node.agentMessage,
        hasGpu: nodeHasGpu(node),
      });
    }
    const seenPaths = new Set<string>();
    for (const disk of node.disks ?? []) {
      if (seenPaths.has(disk.path)) continue;
      seenPaths.add(disk.path);
      if (disk.totalBytes > 0) totalDiskBytes += disk.totalBytes;
      if (disk.availableBytes > 0) availableDiskBytes += disk.availableBytes;
    }
  }

  let readyEntries = 0;
  let downloading = 0;
  let pending = 0;
  let failed = 0;
  const activeEntries: ModelFileEntrySummary[] = [];
  const groupedReady = new Map<string, ModelFileEntrySummary>();

  for (const item of snapshot.items) {
    const state = normalizeFileState(item.state);
    const nodeBucket = nodeFiles[item.node] ?? (nodeFiles[item.node] = { ready: 0, active: 0 });
    const hasGpu = nodeMap[item.node] ? nodeHasGpu(nodeMap[item.node]) : false;

    if (state !== "ready") {
      nodeBucket.active++;
      if (state === "downloading") downloading++;
      else if (state === "pending") pending++;
      else failed++;
      const downloaded = item.downloadedBytes ?? 0;
      const expected = item.expectedBytes ?? 0;
      const progressPct = expected > 0 ? Math.min(100, Math.max(0, Math.round((downloaded / expected) * 100))) : null;
      activeEntries.push({
        id: item.id,
        name: item.name || item.relPath,
        state,
        nodes: [item.node],
        gpuNodes: hasGpu ? [item.node] : [],
        sizeBytes: item.sizeBytes ?? 0,
        downloadedBytes: downloaded,
        expectedBytes: expected,
        progressPct,
        matchedRecipe: item.matchedRecipe,
        message: item.message,
        updatedAt: item.updatedAt || item.createdAt,
      });
      continue;
    }

    readyEntries++;
    nodeBucket.ready++;
    const groupKey = canonicalModelKey(item);
    const existing = groupedReady.get(groupKey);
    const displayName = item.name?.includes("/")
      ? item.name
      : item.matchedRecipe?.displayName || item.name || item.relPath;
    if (!existing) {
      groupedReady.set(groupKey, {
        id: groupKey,
        name: displayName,
        state: "ready",
        nodes: [item.node],
        gpuNodes: hasGpu ? [item.node] : [],
        sizeBytes: item.sizeBytes ?? 0,
        downloadedBytes: item.sizeBytes ?? 0,
        expectedBytes: item.sizeBytes ?? 0,
        progressPct: 100,
        matchedRecipe: item.matchedRecipe,
        updatedAt: item.updatedAt || item.createdAt,
        deploySample: item,
      });
    } else {
      if (!existing.nodes.includes(item.node)) existing.nodes.push(item.node);
      if (hasGpu && !existing.gpuNodes.includes(item.node)) existing.gpuNodes.push(item.node);
      if ((item.sizeBytes ?? 0) > existing.sizeBytes) existing.sizeBytes = item.sizeBytes ?? 0;
      if (item.name?.includes("/") && !existing.name.includes("/")) existing.name = item.name;
      if (!existing.matchedRecipe && item.matchedRecipe) existing.matchedRecipe = item.matchedRecipe;
      const prevTs = Date.parse(existing.updatedAt ?? "");
      const nextTs = Date.parse(item.updatedAt || item.createdAt || "");
      if (Number.isFinite(nextTs) && (!Number.isFinite(prevTs) || nextTs > prevTs)) {
        existing.updatedAt = item.updatedAt || item.createdAt;
      }
      // Prefer a GPU-hosted sample for one-click deploy links.
      const prevHasGpu = existing.deploySample && nodeMap[existing.deploySample.node]
        ? nodeHasGpu(nodeMap[existing.deploySample.node])
        : false;
      if (hasGpu && !prevHasGpu) existing.deploySample = item;
    }
  }

  const stateOrder: Record<ModelFileEntrySummary["state"], number> = {
    downloading: 0,
    failed: 1,
    pending: 2,
    ready: 3,
  };
  activeEntries.sort((a, b) => stateOrder[a.state] - stateOrder[b.state] || a.name.localeCompare(b.name));
  const readyList = [...groupedReady.values()].sort(
    (a, b) => Number(b.gpuNodes.length > 0) - Number(a.gpuNodes.length > 0) || b.sizeBytes - a.sizeBytes || a.name.localeCompare(b.name),
  );

  return {
    totalEntries: snapshot.items.length,
    readyEntries,
    uniqueModels: groupedReady.size,
    downloading,
    pending,
    failed,
    totalDiskBytes,
    availableDiskBytes,
    nodeCount: snapshot.nodes.length,
    agentReadyCount,
    offlineNodes,
    rootDir: snapshot.config?.modelDirs?.[0] ?? snapshot.nodes.find((n) => n.modelDirs?.length)?.modelDirs?.[0],
    labelPrefix: snapshot.config?.labelPrefix || "model.modelsphere.dev",
    entries: [...activeEntries, ...readyList],
    nodeFiles,
    nodeMap,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[idx]}`;
}

export interface ApiAccessSnapshot {
  callableModels: number;
  activeKeys: number | null;
  totalKeys: number | null;
  gatewayHealthy: boolean;
}

export interface RequestMetricBucket {
  at: string;
  total: number;
  succeeded: number;
  failed: number;
}

export interface RequestMetricsTimeline {
  available: boolean;
  from?: string;
  to?: string;
  buckets: RequestMetricBucket[];
  totals?: {
    total: number;
    succeeded: number;
    failed: number;
  };
}

export function isEphemeralCanaryRelease(release: string, namespace: string): boolean {
  return namespace === "canary" && /^ce2e-[0-9a-f]{6,}-/i.test(release);
}
