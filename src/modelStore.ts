import type { DownloadedModelFile } from "./api";
import type { WizardModel } from "./creation";

function norm(value?: string): string {
  return (value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function repoTail(value?: string): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "";
  const parts = trimmed.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : trimmed;
}

function repoOrgAndName(value?: string): string {
  const trimmed = (value ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length < 2) return "";
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

export function matchesCatalogModel(
  file: DownloadedModelFile,
  model: Pick<WizardModel, "name" | "label" | "catalog" | "source">,
): boolean {
  if (file.matchedRecipe?.model) {
    return (
      file.matchedRecipe.model === model.name &&
      (!file.matchedRecipe.catalog || !model.catalog || file.matchedRecipe.catalog === model.catalog)
    );
  }
  const modelKeys = new Set(
    [model.name, model.label, model.source?.hf, repoTail(model.source?.hf)]
      .map(norm)
      .filter(Boolean),
  );
  const fileKeys = [file.name, file.source, repoTail(file.source), repoTail(file.fullPath)]
    .map(norm)
    .filter(Boolean);
  return fileKeys.some((key) => modelKeys.has(key));
}

/**
 * Stronger match check used before automatically pre-filling a weight path or
 * attaching a scheduling constraint without explicit user selection.
 * Rejects contradictory matchedRecipe identities and requires either an exact
 * matchedRecipe match or a full repo-id (`org/name`) match rather than a bare
 * directory basename match.
 */
export function matchesCatalogModelStrict(
  file: DownloadedModelFile,
  model: Pick<WizardModel, "name" | "label" | "catalog" | "source">,
): boolean {
  if (file.matchedRecipe?.model) {
    return (
      file.matchedRecipe.model === model.name &&
      (!file.matchedRecipe.catalog || !model.catalog || file.matchedRecipe.catalog === model.catalog)
    );
  }
  const hf = (model.source?.hf ?? "").trim();
  if (hf && hf.includes("/")) {
    const expected = norm(hf);
    const candidates = [file.name, file.source, repoOrgAndName(file.fullPath)]
      .filter((item) => Boolean(item && item.includes("/")))
      .map(norm)
      .filter(Boolean);
    return candidates.includes(expected);
  }
  const exactModel = norm(model.name);
  if (!exactModel) return false;
  return [file.name, file.source].map(norm).filter(Boolean).includes(exactModel);
}

export const DEFAULT_MODEL_LABEL_PREFIX = "model.modelsphere.dev";

export interface GroupedDownloadedPath {
  key: string;
  labelPrefix: string;
  eligible: boolean;
  eligibleNodes: string[];
  fullPath: string;
  name: string;
  source: string;
  nodes: string[];
  sizeBytes?: number;
  matchesModel: boolean;
  strictMatchesModel?: boolean;
}

export interface ResolvedModelWeightLabel {
  modelKey: string;
  labelPrefix: string;
  fullPath: string;
  nodes: string[];
}

export function normalizeModelPath(path?: string): string {
  const trimmed = (path ?? "").trim();
  if (!trimmed) return "";
  return trimmed.replace(/\/+$/, "") || "/";
}

function validLabelKey(key?: string): string {
  const trimmed = (key ?? "").trim();
  if (!trimmed || trimmed.includes("/")) return "";
  return trimmed;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function groupDownloadedPaths(
  files: readonly DownloadedModelFile[],
  model?: Pick<WizardModel, "name" | "label" | "catalog" | "source">,
): GroupedDownloadedPath[] {
  const byIdentity = new Map<string, GroupedDownloadedPath>();
  for (const file of files) {
    const normalizedPath = normalizeModelPath(file.fullPath);
    if (!normalizedPath) continue;
    const matched = model ? matchesCatalogModel(file, model) : false;
    const strictMatched = model ? matchesCatalogModelStrict(file, model) : false;
    const eligible = file.eligible !== false;
    const key = validLabelKey(file.key);
    const labelPrefix = (file.labelPrefix ?? "").trim().replace(/\/+$/, "") || DEFAULT_MODEL_LABEL_PREFIX;
    const groupKey = `${normalizedPath}\0${labelPrefix}\0${key}`;
    const existing = byIdentity.get(groupKey);
    if (existing) {
      if (file.node && !existing.nodes.includes(file.node)) existing.nodes.push(file.node);
      if (eligible) {
        existing.eligible = true;
        if (file.node && !existing.eligibleNodes.includes(file.node)) existing.eligibleNodes.push(file.node);
      }
      existing.matchesModel = existing.matchesModel || matched;
      existing.strictMatchesModel = Boolean(existing.strictMatchesModel || strictMatched);
      if (!existing.sizeBytes && file.sizeBytes) existing.sizeBytes = file.sizeBytes;
      continue;
    }
    byIdentity.set(groupKey, {
      key,
      labelPrefix,
      eligible,
      eligibleNodes: eligible && file.node ? [file.node] : [],
      fullPath: file.fullPath.trim(),
      name: file.name || repoTail(file.fullPath),
      source: file.source || "",
      nodes: file.node ? [file.node] : [],
      sizeBytes: file.sizeBytes,
      matchesModel: matched,
      strictMatchesModel: strictMatched,
    });
  }
  return [...byIdentity.values()].sort(
    (a, b) =>
      Number(b.matchesModel) - Number(a.matchesModel) ||
      a.name.localeCompare(b.name) ||
      a.key.localeCompare(b.key),
  );
}

function toResolvedWeightLabel(item: GroupedDownloadedPath): ResolvedModelWeightLabel {
  return {
    modelKey: item.key,
    labelPrefix: item.labelPrefix,
    fullPath: item.fullPath,
    nodes: item.eligibleNodes.length ? item.eligibleNodes : item.nodes,
  };
}

export function resolveModelWeightLabel(
  files: readonly DownloadedModelFile[],
  model?: Pick<WizardModel, "name" | "label" | "catalog" | "source">,
  options?: { localPath?: string; preferredNodes?: ReadonlySet<string> },
): ResolvedModelWeightLabel | undefined {
  if (!files.length) return undefined;
  const grouped = groupDownloadedPaths(files, model);
  const normalizedPath = normalizeModelPath(options?.localPath);
  const preferred = options?.preferredNodes;

  if (normalizedPath) {
    const pathMatches = grouped.filter((item) => normalizeModelPath(item.fullPath) === normalizedPath);
    if (!pathMatches.length) return undefined;
    const modelPathMatches = model ? pathMatches.filter((item) => item.matchesModel) : [];
    const candidates = modelPathMatches.length > 0 ? modelPathMatches : pathMatches;
    const eligible = candidates.filter((item) => item.key && item.eligible);
    if (!eligible.length) return undefined;
    if (eligible.length === 1) return toResolvedWeightLabel(eligible[0]);
    if (preferred && preferred.size > 0) {
      const scored = eligible
        .map((item) => ({
          item,
          hits: item.eligibleNodes.filter((node) => preferred.has(node)).length,
        }))
        .filter((entry) => entry.hits > 0)
        .sort((a, b) => b.hits - a.hits || a.item.key.localeCompare(b.item.key));
      if (scored.length === 1 || (scored.length > 1 && scored[0].hits > scored[1].hits)) {
        return toResolvedWeightLabel(scored[0].item);
      }
    }
    return undefined;
  }

  if (!model) return undefined;
  const eligibleMatches = grouped.filter((item) => item.strictMatchesModel && item.key && item.eligible);
  if (!eligibleMatches.length) return undefined;

  if (preferred && preferred.size > 0) {
    const onPreferred = eligibleMatches
      .map((item) => ({
        item,
        hits: item.eligibleNodes.filter((node) => preferred.has(node)).length,
      }))
      .filter((entry) => entry.hits > 0)
      .sort((a, b) => b.hits - a.hits || a.item.fullPath.localeCompare(b.item.fullPath) || a.item.key.localeCompare(b.item.key));
    if (!onPreferred.length) return undefined;
    if (onPreferred.length > 1 && onPreferred[0].hits === onPreferred[1].hits && onPreferred[0].item.key !== onPreferred[1].item.key) {
      return undefined;
    }
    return toResolvedWeightLabel(onPreferred[0].item);
  }

  if (eligibleMatches.length > 1 && new Set(eligibleMatches.map((item) => item.key)).size > 1) {
    return undefined;
  }
  return toResolvedWeightLabel(eligibleMatches[0]);
}

const PD_AFFINITY_ROLES = ["prefill", "decode"] as const;

function applyModelLabelToAffinity(
  rawAffinity: unknown,
  trimmedKey: string,
  prefix: string,
  labelValue: string,
): Record<string, unknown> {
  const expr = { key: trimmedKey, operator: "In", values: [labelValue] };
  const affinity = isPlainRecord(rawAffinity) ? { ...rawAffinity } : {};
  const nodeAffinity = isPlainRecord(affinity.nodeAffinity) ? { ...affinity.nodeAffinity } : {};
  const required = isPlainRecord(nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution)
    ? { ...nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution }
    : {};
  const rawTerms = Array.isArray(required.nodeSelectorTerms) ? required.nodeSelectorTerms : [];

  const applyToTerm = (term: unknown) => {
    const obj = isPlainRecord(term) ? { ...term } : {};
    const rawExprs = Array.isArray(obj.matchExpressions) ? obj.matchExpressions : [];
    const kept = rawExprs.filter((item) => {
      if (!isPlainRecord(item)) return true;
      const k = item.key;
      if (typeof k !== "string") return true;
      if (k === trimmedKey) return false;
      if (prefix && k.startsWith(prefix)) return false;
      return true;
    });
    return { ...obj, matchExpressions: [...kept, expr] };
  };

  required.nodeSelectorTerms = rawTerms.length > 0 ? rawTerms.map(applyToTerm) : [applyToTerm({})];
  nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution = required;
  affinity.nodeAffinity = nodeAffinity;
  return affinity;
}

function removeModelLabelFromAffinity(
  rawAffinity: unknown,
  trimmedKey: string,
  labelValue: string,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(rawAffinity)) return undefined;
  const affinity = { ...rawAffinity };
  if (!isPlainRecord(affinity.nodeAffinity)) return affinity;
  const nodeAffinity = { ...affinity.nodeAffinity };
  if (!isPlainRecord(nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution)) return affinity;
  const required = { ...nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution };
  if (!Array.isArray(required.nodeSelectorTerms)) return affinity;

  const isTrackedExpr = (item: unknown) => {
    if (!isPlainRecord(item)) return false;
    return (
      item.key === trimmedKey &&
      item.operator === "In" &&
      Array.isArray(item.values) &&
      item.values.length === 1 &&
      item.values[0] === labelValue
    );
  };

  let changed = false;
  const nextTerms: unknown[] = [];
  for (const term of required.nodeSelectorTerms) {
    if (!isPlainRecord(term) || !Array.isArray(term.matchExpressions)) {
      nextTerms.push(term);
      continue;
    }
    const kept = term.matchExpressions.filter((item) => {
      const drop = isTrackedExpr(item);
      if (drop) changed = true;
      return !drop;
    });
    const nextTerm: Record<string, unknown> = { ...term };
    if (kept.length > 0) {
      nextTerm.matchExpressions = kept;
    } else {
      delete nextTerm.matchExpressions;
    }
    const hasFields = Array.isArray(nextTerm.matchFields) && nextTerm.matchFields.length > 0;
    if (kept.length > 0 || hasFields || Object.keys(nextTerm).length > 0) {
      nextTerms.push(nextTerm);
    }
  }
  if (!changed) return rawAffinity;

  if (nextTerms.length > 0) {
    required.nodeSelectorTerms = nextTerms;
    nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution = required;
  } else {
    delete nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution;
  }
  if (Object.keys(nodeAffinity).length > 0) {
    affinity.nodeAffinity = nodeAffinity;
  } else {
    delete affinity.nodeAffinity;
  }
  return Object.keys(affinity).length > 0 ? affinity : undefined;
}

function hasRequiredNodeSelectorTerms(rawAffinity: unknown): boolean {
  if (!isPlainRecord(rawAffinity)) return false;
  const na = rawAffinity.nodeAffinity;
  if (!isPlainRecord(na)) return false;
  const req = na.requiredDuringSchedulingIgnoredDuringExecution;
  if (!isPlainRecord(req)) return false;
  return Array.isArray(req.nodeSelectorTerms) && req.nodeSelectorTerms.length > 0;
}

/**
 * Injects a required nodeAffinity matchExpression (`<labelKey> In [<labelValue>]`)
 * into overrides.affinity (and any effective pd.<role>.affinityReplace),
 * replacing any previous expression sharing the same label prefix. Using
 * affinity.nodeAffinity (instead of top-level nodeSelector) works uniformly
 * across every inference chart (sglang, vllm, minimax-h3, etc.) and composes
 * with Swiss's GPU product nodeAffinity via AndTerms.
 */
export function withModelLabelNodeAffinity(
  overrides: Record<string, unknown> | undefined,
  labelKey: string,
  labelValue = "ready",
  options?: { baseValues?: Record<string, unknown>; pdOnly?: boolean; existingOnly?: boolean },
): Record<string, unknown> {
  const next = isPlainRecord(overrides) ? structuredClone(overrides) : {};
  const trimmedKey = labelKey.trim();
  if (!trimmedKey) return next;
  const slash = trimmedKey.indexOf("/");
  const prefix = slash > 0 ? trimmedKey.slice(0, slash + 1) : "";

  if (!options?.pdOnly && (!options?.existingOnly || hasRequiredNodeSelectorTerms(next.affinity))) {
    next.affinity = applyModelLabelToAffinity(next.affinity, trimmedKey, prefix, labelValue);
  }

  const nextPd = isPlainRecord(next.pd) ? { ...next.pd } : undefined;
  const basePd = isPlainRecord(options?.baseValues?.pd) ? options.baseValues.pd : undefined;
  let pdChanged = false;
  const updatedPd: Record<string, unknown> = nextPd ? { ...nextPd } : {};

  for (const role of PD_AFFINITY_ROLES) {
    const overrideRole = isPlainRecord(nextPd?.[role]) ? nextPd[role] : undefined;
    const baseRole = isPlainRecord(basePd?.[role]) ? basePd[role] : undefined;
    const effectiveReplace = isPlainRecord(overrideRole?.affinityReplace)
      ? overrideRole.affinityReplace
      : overrideRole?.affinityReplace === undefined && isPlainRecord(baseRole?.affinityReplace)
        ? baseRole.affinityReplace
        : undefined;
    if (!effectiveReplace) continue;
    updatedPd[role] = {
      ...(overrideRole ?? {}),
      affinityReplace: applyModelLabelToAffinity(effectiveReplace, trimmedKey, prefix, labelValue),
    };
    pdChanged = true;
  }

  if (pdChanged) {
    next.pd = updatedPd;
  }
  return next;
}

/**
 * Removes a previously auto-injected required nodeAffinity matchExpression
 * (`<labelKey> In [<labelValue>]`) from overrides.affinity and any
 * pd.<role>.affinityReplace, preserving all unrelated user and GPU affinity.
 */
export function withoutModelLabelNodeAffinity(
  overrides: Record<string, unknown> | undefined,
  labelKey: string,
  labelValue = "ready",
): Record<string, unknown> {
  const next = isPlainRecord(overrides) ? structuredClone(overrides) : {};
  const trimmedKey = labelKey.trim();
  if (!trimmedKey) return next;

  if (isPlainRecord(next.affinity)) {
    const cleaned = removeModelLabelFromAffinity(next.affinity, trimmedKey, labelValue);
    if (cleaned) next.affinity = cleaned;
    else delete next.affinity;
  }

  if (isPlainRecord(next.pd)) {
    const nextPd = { ...next.pd };
    for (const role of PD_AFFINITY_ROLES) {
      const roleCfg = nextPd[role];
      if (!isPlainRecord(roleCfg) || !isPlainRecord(roleCfg.affinityReplace)) continue;
      const cleaned = removeModelLabelFromAffinity(roleCfg.affinityReplace, trimmedKey, labelValue);
      const nextRole = { ...roleCfg };
      if (cleaned) nextRole.affinityReplace = cleaned;
      else delete nextRole.affinityReplace;
      if (Object.keys(nextRole).length > 0) nextPd[role] = nextRole;
      else delete nextPd[role];
    }
    if (Object.keys(nextPd).length > 0) next.pd = nextPd;
    else delete next.pd;
  }

  return next;
}

export function formatModelSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}
