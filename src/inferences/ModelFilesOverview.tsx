import type { ReactNode } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import { ArrowRight, FolderKanban, HardDrive, TriangleAlert } from "lucide-react";
import { Badge, SectionCard } from "@modelsphere/ui";
import { useT } from "@inferences/i18n";
import {
  formatBytes,
  summarizeModelFiles,
  type ModelFileEntrySummary,
  type ModelFilesSnapshot,
} from "@inferences/dashboard-lib";
import { buildFleetCreatePath, inferencePath, MODEL_FILES_PATH } from "@inferences/path";

const PREVIEW_LIMIT = 4;

export function ModelFilesOverview({
  modelFiles,
  canCreateFleet,
  headerTabs,
}: {
  modelFiles: UseQueryResult<ModelFilesSnapshot | null>;
  canCreateFleet: boolean;
  headerTabs?: ReactNode;
}) {
  const t = useT();
  const location = useLocation();
  const summary = modelFiles.data ? summarizeModelFiles(modelFiles.data) : null;
  const shown = summary?.entries.slice(0, PREVIEW_LIMIT) ?? [];

  const diskText =
    summary && summary.totalDiskBytes > 0
      ? `${formatBytes(summary.availableDiskBytes)} / ${formatBytes(summary.totalDiskBytes)}`
      : "-";
  const diskAvail =
    summary && summary.totalDiskBytes > 0
      ? formatBytes(summary.availableDiskBytes)
      : "-";

  const activeCount = summary ? summary.downloading + summary.pending : 0;

  return (
    <section aria-label={t("dashboard.modelFiles.title")}>
      <SectionCard
        title={t("dashboard.modelFiles.title")}
        icon={<FolderKanban className="size-4" />}
        actions={
          <div className="fleet:flex fleet:items-center fleet:gap-2.5">
            {headerTabs}
            <Link to={MODEL_FILES_PATH} className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-primary hover:underline">
              {t("actions.viewAll")}
              <ArrowRight className="size-3.5" />
            </Link>
          </div>
        }
        padded={false}
        loading={modelFiles.isPending}
        error={modelFiles.error}
        onRetry={() => void modelFiles.refetch()}
      >
        {summary ? (
          <div className="space-y-3 p-4">
            {summary.offlineNodes.length > 0 && (
              <div className="fleet:flex fleet:items-center fleet:justify-between fleet:gap-2 fleet:rounded-md fleet:border fleet:border-warning/40 fleet:bg-warning/10 fleet:px-3 fleet:py-2 fleet:text-xs">
                <span className="fleet:flex fleet:min-w-0 fleet:items-center fleet:gap-1.5 fleet:text-foreground">
                  <TriangleAlert className="size-3.5 shrink-0 text-warning" />
                  <span className="truncate">
                    {t("dashboard.modelFiles.agentOfflineBanner", {
                      nodes: summary.offlineNodes.map((n) => n.name).join(", "),
                    })}
                  </span>
                </span>
                <Link to={inferencePath("nodes")} className="shrink-0 font-medium text-primary hover:underline">
                  {t("dashboard.modelFiles.inspectNode")}
                </Link>
              </div>
            )}

            <dl className="fleet:grid fleet:grid-cols-3 fleet:gap-3 fleet:border-b fleet:border-border/60 fleet:pb-3">
              <div className="min-w-0">
                <dt className="text-xs text-muted-foreground">{t("dashboard.modelFiles.readyWeights")}</dt>
                <dd className="fleet:mt-1 fleet:text-base fleet:font-semibold tabular-nums">
                  {summary.readyEntries}
                  <span className="fleet:ml-1 text-xs font-normal text-muted-foreground">
                    {t("dashboard.modelFiles.uniqueCount", { n: summary.uniqueModels })}
                  </span>
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-muted-foreground">{t("dashboard.modelFiles.activeTasks")}</dt>
                <dd className="fleet:mt-1 fleet:text-base fleet:font-semibold tabular-nums">{activeCount}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-muted-foreground">{t("dashboard.modelFiles.diskAvailable")}</dt>
                <dd className="fleet:mt-1 truncate fleet:text-base fleet:font-semibold tabular-nums" title={diskText}>
                  {diskAvail}
                </dd>
              </div>
            </dl>

            {shown.length > 0 ? (
              <ul className="fleet:divide-y fleet:divide-border/60">
                {shown.map((entry) => (
                  <ModelFileRow
                    key={entry.id}
                    entry={entry}
                    labelPrefix={summary.labelPrefix}
                    canCreateFleet={canCreateFleet}
                    from={location.pathname + location.search + location.hash}
                    originState={location.state}
                  />
                ))}
              </ul>
            ) : (
              <div className="flex flex-col items-center justify-center gap-1.5 py-6 text-xs text-muted-foreground">
                <HardDrive className="size-5" />
                <span>{t("dashboard.modelFiles.empty")}</span>
              </div>
            )}
          </div>
        ) : (
          <div className="flex items-center justify-center gap-2 px-4 py-8 text-xs text-muted-foreground">
            <HardDrive className="size-4" />
            <span>{t("dashboard.modelFiles.empty")}</span>
          </div>
        )}
      </SectionCard>
    </section>
  );
}

function ModelFileRow({
  entry,
  labelPrefix,
  canCreateFleet,
  from,
  originState,
}: {
  entry: ModelFileEntrySummary;
  labelPrefix: string;
  canCreateFleet: boolean;
  from: string;
  originState: unknown;
}) {
  const t = useT();
  const sample = entry.deploySample;
  const canQuickDeploy =
    canCreateFleet &&
    entry.state === "ready" &&
    entry.gpuNodes.length > 0 &&
    Boolean(sample?.fullPath && entry.matchedRecipe);

  const deployTo =
    canQuickDeploy && sample && entry.matchedRecipe
      ? buildFleetCreatePath({
          node: sample.node,
          labelPrefix,
          localPath: sample.fullPath,
          modelKey: sample.key,
          catalog: entry.matchedRecipe.catalog,
          model: entry.matchedRecipe.model,
        })
      : undefined;

  const nodeText =
    entry.nodes.length > 1
      ? t("dashboard.modelFiles.multiNodes", { node: entry.nodes[0], count: entry.nodes.length })
      : entry.nodes[0] || "-";

  return (
    <li className="fleet:flex fleet:items-center fleet:justify-between fleet:gap-3 fleet:py-2.5 fleet:first:pt-0 fleet:last:pb-0">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 items-center gap-2">
          <Link to={MODEL_FILES_PATH} className="truncate text-xs font-medium text-foreground hover:text-primary hover:underline" title={entry.name}>
            {entry.name}
          </Link>
          {entry.state !== "ready" && (
            <Badge variant={entry.state === "failed" ? "destructive" : "secondary"}>
              {t(`dashboard.modelFiles.state.${entry.state}`)}
              {entry.state === "downloading" && entry.progressPct !== null ? ` ${entry.progressPct}%` : ""}
            </Badge>
          )}
          {entry.state === "ready" && entry.gpuNodes.length === 0 && (
            <Badge variant="outline">{t("dashboard.modelFiles.noGpuNode")}</Badge>
          )}
        </div>
        <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-x-2 fleet:gap-y-0.5 text-xs text-muted-foreground">
          <span className="truncate">{nodeText}</span>
          <span>·</span>
          <span className="tabular-nums">
            {entry.state === "downloading" && entry.expectedBytes > 0
              ? `${formatBytes(entry.downloadedBytes)} / ${formatBytes(entry.expectedBytes)}`
              : entry.sizeBytes > 0
                ? formatBytes(entry.sizeBytes)
                : "-"}
          </span>
          {entry.matchedRecipe?.variantCount ? (
            <>
              <span>·</span>
              <span>{t("dashboard.modelFiles.recipesCount", { n: entry.matchedRecipe.variantCount })}</span>
            </>
          ) : null}
        </div>
        {entry.state === "downloading" && entry.progressPct !== null && (
          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
            <div className="h-full bg-info" style={{ width: `${entry.progressPct}%` }} />
          </div>
        )}
      </div>
      {deployTo ? (
        <Link to={deployTo} state={{ from, originState }} className="shrink-0 text-xs font-medium text-primary hover:underline">
          {t("dashboard.modelFiles.deploy")}
        </Link>
      ) : (
        <Link to={MODEL_FILES_PATH} className="shrink-0 text-xs text-muted-foreground hover:text-primary hover:underline">
          {t("actions.detail")}
        </Link>
      )}
    </li>
  );
}
