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

export function matchesCatalogModel(
  file: DownloadedModelFile,
  model: Pick<WizardModel, "name" | "label" | "catalog" | "source">,
): boolean {
  if (file.matchedRecipe?.model) {
    if (
      file.matchedRecipe.model === model.name &&
      (!file.matchedRecipe.catalog || !model.catalog || file.matchedRecipe.catalog === model.catalog)
    ) {
      return true;
    }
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

export interface GroupedDownloadedPath {
  fullPath: string;
  name: string;
  source: string;
  nodes: string[];
  sizeBytes?: number;
  matchesModel: boolean;
}

export function groupDownloadedPaths(
  files: readonly DownloadedModelFile[],
  model?: Pick<WizardModel, "name" | "label" | "catalog" | "source">,
): GroupedDownloadedPath[] {
  const byPath = new Map<string, GroupedDownloadedPath>();
  for (const file of files) {
    if (!file.fullPath) continue;
    const matched = model ? matchesCatalogModel(file, model) : false;
    const existing = byPath.get(file.fullPath);
    if (existing) {
      if (file.node && !existing.nodes.includes(file.node)) existing.nodes.push(file.node);
      existing.matchesModel = existing.matchesModel || matched;
      if (!existing.sizeBytes && file.sizeBytes) existing.sizeBytes = file.sizeBytes;
      continue;
    }
    byPath.set(file.fullPath, {
      fullPath: file.fullPath,
      name: file.name || repoTail(file.fullPath),
      source: file.source || "",
      nodes: file.node ? [file.node] : [],
      sizeBytes: file.sizeBytes,
      matchesModel: matched,
    });
  }
  return [...byPath.values()].sort((a, b) => Number(b.matchesModel) - Number(a.matchesModel) || a.name.localeCompare(b.name));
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
