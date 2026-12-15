import type { StatusVariant } from "@modelsphere/ui";

export type FleetStatusFilterValue = "all" | "ready" | "stopped" | "notReady";
export type FleetStatusBucketValue = Exclude<FleetStatusFilterValue, "all">;

export interface FleetStatusOption {
  value: FleetStatusFilterValue;
  label: string;
  rawLabel: string;
  variant?: StatusVariant;
  description?: string;
}

export interface FleetShowcaseStatusOption {
  value: FleetStatusBucketValue;
  label: string;
  rawLabel: string;
  variant: StatusVariant;
  description?: string;
}

export const DEFAULT_FLEET_STATUS_FILTER: FleetStatusFilterValue = "all";
export const DEFAULT_SHOWCASE_STATUS_FILTER: FleetStatusBucketValue = "ready";

/**
 * Four status filter options on /inference-fleets:
 * 全部 (all), 就绪 (ready), 已停止 (stopped), 未就绪 (notReady).
 */
export const FLEET_STATUS_FILTER_BUCKETS: readonly {
  value: Exclude<FleetStatusFilterValue, "all">;
  label: string;
  variant: StatusVariant;
}[] = [
  { value: "ready", label: "就绪", variant: "success" },
  { value: "stopped", label: "已停止", variant: "default" },
  { value: "notReady", label: "未就绪", variant: "warning" },
];

const STOPPED_LABELS = new Set(["服务已关闭", "已关机", "已停止"]);

/** Map a live ModelFleet `publishedStatus(fleet).label` into one of the three status buckets. */
export function classifyFleetStatus(statusLabel: string): Exclude<FleetStatusFilterValue, "all"> {
  if (statusLabel === "已就绪" || statusLabel === "就绪") return "ready";
  if (STOPPED_LABELS.has(statusLabel)) return "stopped";
  return "notReady";
}

function normalizeSingleStatusFilter(raw: string): FleetStatusFilterValue | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "all" || trimmed === "全部") return "all";
  if (trimmed === "ready" || trimmed === "已就绪" || trimmed === "就绪") return "ready";
  if (trimmed === "stopped" || STOPPED_LABELS.has(trimmed)) return "stopped";
  if (trimmed === "notReady" || trimmed === "progress" || trimmed === "error") return "notReady";
  return "notReady";
}

/**
 * Normalize persisted/incoming status filter into `all` | `ready` | `stopped` | `notReady`.
 * Defaults to `all` when empty or missing.
 */
export function normalizeStatusFilter(raw: unknown): FleetStatusFilterValue {
  if (typeof raw === "string") {
    return normalizeSingleStatusFilter(raw) ?? DEFAULT_FLEET_STATUS_FILTER;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        const mapped = normalizeSingleStatusFilter(item);
        if (mapped) return mapped;
      }
    }
  }
  return DEFAULT_FLEET_STATUS_FILTER;
}

/**
 * Normalize showcase (/inference-fleets/models) status filter into `ready` | `stopped` | `notReady`.
 * Defaults to `ready` (no `all` option on the consumer showcase page).
 */
export function normalizeShowcaseStatusFilter(raw: unknown): FleetStatusBucketValue {
  const normalized = normalizeStatusFilter(raw);
  return normalized === "all" ? DEFAULT_SHOWCASE_STATUS_FILTER : normalized;
}

/** Return true when `statusLabel` satisfies the selected status filter (`all` matches everything). */
export function matchesStatusFilter(statusLabel: string, selected: FleetStatusFilterValue): boolean {
  return selected === "all" || classifyFleetStatus(statusLabel) === selected;
}

/**
 * Compute the status filter to apply immediately after creating a new ModelFleet.
 * Keeps `all` or `notReady`, and switches from `ready`/`stopped` to `all` so the
 * newly created service (发布中 / 待就绪) is guaranteed visible.
 */
export function statusFilterAfterCreate(current: FleetStatusFilterValue = "all"): FleetStatusFilterValue {
  return current === "notReady" ? "notReady" : "all";
}

/**
 * Build the three showcase status filter options (`就绪`, `已停止`, `未就绪`) without `全部`.
 */
export function buildShowcaseStatusFilterOptions(
  liveStatuses: readonly { label: string }[],
  localize: (label: string) => string = (label) => label,
): FleetShowcaseStatusOption[] {
  const counts = new Map<FleetStatusBucketValue, number>();
  for (const status of liveStatuses) {
    const bucket = classifyFleetStatus(status.label);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return FLEET_STATUS_FILTER_BUCKETS.map((bucket) => {
    const count = counts.get(bucket.value) ?? 0;
    return {
      value: bucket.value,
      rawLabel: bucket.label,
      label: localize(bucket.label),
      variant: bucket.variant,
      description: count > 0 ? String(count) : undefined,
    };
  });
}

/**
 * Build the four status filter options (`全部`, `就绪`, `已停止`, `未就绪`) with live counts.
 */
export function buildStatusFilterOptions(
  liveStatuses: readonly { label: string }[],
  localize: (label: string) => string = (label) => label,
): FleetStatusOption[] {
  const total = liveStatuses.length;
  return [
    {
      value: "all",
      rawLabel: "全部",
      label: localize("全部"),
      description: total > 0 ? String(total) : undefined,
    },
    ...buildShowcaseStatusFilterOptions(liveStatuses, localize),
  ];
}
