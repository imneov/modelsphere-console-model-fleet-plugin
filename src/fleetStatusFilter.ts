import type { StatusVariant } from "@modelsphere/ui";

export interface FleetStatusOption {
  value: string;
  label: string;
  variant: StatusVariant;
  animated?: boolean;
  description?: string;
}

/**
 * Canonical ModelFleet status labels matching `publishedStatus(fleet).label`
 * (and `startupStatus` / `shutdownStatus` / `deletionStatus`), in lifecycle order.
 */
export const CANONICAL_FLEET_STATUSES: readonly { label: string; variant: StatusVariant; animated?: boolean }[] = [
  { label: "已就绪", variant: "success" },
  { label: "待就绪", variant: "info", animated: true },
  { label: "发布中", variant: "info", animated: true },
  { label: "开机中", variant: "info", animated: true },
  { label: "部分就绪", variant: "info", animated: true },
  { label: "关机中", variant: "info", animated: true },
  { label: "服务关闭中", variant: "info", animated: true },
  { label: "服务已关闭", variant: "default" },
  { label: "已关机", variant: "default" },
  { label: "删除中", variant: "info", animated: true },
  { label: "同步失败", variant: "error" },
  { label: "流量异常", variant: "warning" },
  { label: "开机受阻", variant: "warning" },
  { label: "关机受阻", variant: "warning" },
  { label: "删除受阻", variant: "error" },
];

/** Statuses a newly created or starting-up ModelFleet may occupy immediately after creation. */
export const CREATION_VISIBLE_STATUSES = [
  "已就绪",
  "待就绪",
  "发布中",
  "开机中",
  "部分就绪",
] as const;

const LEGACY_STATUS_MAP: Record<string, string[]> = {
  ready: ["已就绪"],
  progress: ["发布中", "待就绪", "开机中", "部分就绪", "关机中", "服务关闭中", "删除中"],
  stopped: ["服务已关闭", "已关机"],
  error: ["同步失败", "流量异常", "开机受阻", "关机受阻", "删除受阻"],
};

/**
 * Normalize persisted/incoming status filters into an array of exact service status labels.
 * Empty array means unrestricted (show all statuses).
 */
export function normalizeStatusFilters(raw: unknown): string[] {
  const expand = (item: string): string[] => {
    const trimmed = item.trim();
    if (!trimmed) return [];
    return LEGACY_STATUS_MAP[trimmed] ?? [trimmed];
  };
  if (Array.isArray(raw)) {
    return [...new Set(raw.flatMap((item) => (typeof item === "string" ? expand(item) : [])))];
  }
  if (typeof raw === "string") {
    return [...new Set(expand(raw))];
  }
  return [];
}

/** Return true when `statusLabel` satisfies the multi-select `selected` filter (empty = unrestricted). */
export function matchesStatusFilter(statusLabel: string, selected: readonly string[]): boolean {
  return selected.length === 0 || selected.includes(statusLabel);
}

/**
 * Compute the status filter to apply after creating a new ModelFleet so the newly created
 * service (which may be 发布中 / 待就绪 / 开机中 / 部分就绪 / 已就绪) is guaranteed visible.
 * If already unrestricted (`[]`) or already covering all creation-visible statuses, preserves it;
 * otherwise resets to unrestricted (`[]`).
 */
export function statusFiltersAfterCreate(current: readonly string[]): string[] {
  if (current.length === 0) return [];
  if (CREATION_VISIBLE_STATUSES.every((status) => current.includes(status))) {
    return [...current];
  }
  return [];
}

/**
 * Build status filter options whose values and labels stay 1:1 with `publishedStatus(fleet).label`.
 * Includes all canonical statuses plus any extra live or selected status labels so nothing is hidden.
 */
export function buildStatusFilterOptions(
  liveStatuses: readonly { label: string; variant: StatusVariant; animated?: boolean }[],
  selected: readonly string[],
  localize: (label: string) => string = (label) => label,
): FleetStatusOption[] {
  const counts = new Map<string, number>();
  const liveMeta = new Map<string, { variant: StatusVariant; animated?: boolean }>();
  for (const status of liveStatuses) {
    counts.set(status.label, (counts.get(status.label) ?? 0) + 1);
    if (!liveMeta.has(status.label)) {
      liveMeta.set(status.label, { variant: status.variant, animated: status.animated });
    }
  }

  const seen = new Set<string>();
  const options: FleetStatusOption[] = [];
  const push = (label: string, variant: StatusVariant, animated?: boolean) => {
    if (!label || seen.has(label)) return;
    seen.add(label);
    const count = counts.get(label) ?? 0;
    options.push({
      value: label,
      label: localize(label),
      variant,
      animated,
      description: count > 0 ? String(count) : undefined,
    });
  };

  for (const entry of CANONICAL_FLEET_STATUSES) {
    const meta = liveMeta.get(entry.label);
    push(entry.label, meta?.variant ?? entry.variant, meta?.animated ?? entry.animated);
  }
  for (const status of liveStatuses) {
    push(status.label, status.variant, status.animated);
  }
  for (const label of selected) {
    const meta = liveMeta.get(label);
    push(label, meta?.variant ?? "default", meta?.animated);
  }
  return options;
}
