import { apiFetch, ApiError } from "@modelsphere/plugin-sdk";
import { api, type DeploymentsResponse } from "@swiss/lib/api";
import type { FleetListResponse } from "../api";
import {
  DEPLOYMENT_ACTIONS,
  HISTORY_LIMIT,
  HOUR_MS,
  recordedTimeline,
  type ApiAccessSnapshot,
  type DeploymentTimeline,
  type ModelFileItem,
  type ModelFilesSnapshot,
  type ModelStoreConfig,
  type ModelStoreNodeSummary,
  type RequestMetricsTimeline,
} from "@inferences/dashboard-lib";

const FLEET_BASE = "/oapis/inference-fleets.modelsphere.dev/v1alpha1";
const MODEL_STORE_BASE = "/oapis/model-store.modelsphere.dev/v1alpha1/api/v1";
const ROUTER_BASE = "/oapis/router.modelsphere.dev/v1alpha1";

async function readOptionalJson<T>(path: string, signal?: AbortSignal): Promise<T | null> {
  const res = await apiFetch(path, { signal });
  if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 501) return null;
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new ApiError(res.status, typeof body?.error === "string" ? body.error : res.statusText);
  }
  return (await res.json()) as T;
}

export async function readDashboardFleets(signal?: AbortSignal): Promise<FleetListResponse | null> {
  const data = await readOptionalJson<{ namespace?: string; items?: FleetListResponse["items"] }>(
    `${FLEET_BASE}/model-fleets`,
    signal,
  );
  if (!data) return null;
  return { namespace: data.namespace ?? "", items: Array.isArray(data.items) ? data.items : [] };
}

export async function readDashboardModelFiles(signal?: AbortSignal): Promise<ModelFilesSnapshot | null> {
  const [filesRes, nodesRes, configRes] = await Promise.all([
    readOptionalJson<{ items?: ModelFileItem[] }>(`${MODEL_STORE_BASE}/model-files`, signal),
    readOptionalJson<{ items?: ModelStoreNodeSummary[] }>(`${MODEL_STORE_BASE}/nodes`, signal),
    readOptionalJson<ModelStoreConfig>(`${MODEL_STORE_BASE}/config`, signal).catch(() => null),
  ]);
  if (!filesRes && !nodesRes) return null;
  return {
    items: Array.isArray(filesRes?.items) ? filesRes.items : [],
    nodes: Array.isArray(nodesRes?.items) ? nodesRes.items : [],
    config: configRes ?? undefined,
  };
}

interface RawApiKey {
  expired?: boolean;
  state?: string;
}

export async function readDashboardApiAccess(signal?: AbortSignal): Promise<ApiAccessSnapshot | null> {
  const [modelsRes, selfKeysRes] = await Promise.all([
    readOptionalJson<{ data?: { id: string }[] }>("/v1/models", signal).catch(() => null),
    readOptionalJson<{ items?: RawApiKey[] }>(`${ROUTER_BASE}/me/apikeys`, signal).catch(() => null),
  ]);
  const keysRes = selfKeysRes ?? (await readOptionalJson<{ items?: RawApiKey[] }>(`${ROUTER_BASE}/apikeys`, signal).catch(() => null));
  if (!modelsRes && !keysRes) return null;
  const keys = Array.isArray(keysRes?.items) ? keysRes.items : null;
  const activeKeys = keys ? keys.filter((k) => !k.expired && k.state !== "deleted" && k.state !== "deleting").length : null;
  return {
    callableModels: Array.isArray(modelsRes?.data) ? modelsRes.data.length : 0,
    activeKeys,
    totalKeys: keys ? keys.length : null,
    gatewayHealthy: modelsRes !== null,
  };
}

export async function readRequestMetrics(signal?: AbortSignal): Promise<RequestMetricsTimeline> {
  const data = await readOptionalJson<RequestMetricsTimeline>(`${FLEET_BASE}/request-metrics`, signal);
  if (!data || !data.available || !Array.isArray(data.buckets)) {
    return { available: false, buckets: [] };
  }
  return data;
}

export async function readDeploymentTimeline(now = Date.now()): Promise<DeploymentTimeline> {
  const from = new Date(now - 24 * HOUR_MS).toISOString();
  const to = new Date(now).toISOString();
  const slices = await Promise.all(DEPLOYMENT_ACTIONS.map(async (action) => {
    const data = await api.runs({ action, limit: HISTORY_LIMIT });
    if (typeof data.hasStore !== "boolean" || !Array.isArray(data.runs)) {
      throw new Error("Invalid deployment history response");
    }
    return data;
  }));
  return recordedTimeline(slices.flatMap((data) => data.runs), from, to, slices.every((data) => data.hasStore));
}

// swissd caps a page at 100; health counts must cover every service, so keep
// paging until the server total is reached.
const PAGE = 100;
export async function allDeployments(): Promise<DeploymentsResponse> {
  const first = await api.deployments(1, PAGE);
  const pages = Math.ceil(first.summary.total / PAGE);
  if (pages <= 1) return first;
  const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => api.deployments(i + 2, PAGE)));
  return { ...first, deployments: [...first.deployments, ...rest.flatMap((r) => r.deployments)] };
}

export const allDeploymentsQuery = {
  queryKey: ["deployments", "dashboard", "all"],
  queryFn: allDeployments,
};
