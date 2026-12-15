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
        icon={<FolderKanban className="fleet:size-4" />}
        actions={
          <div className="fleet:flex fleet:items-center fleet:gap-2.5">
            {headerTabs}
            <Link to={MODEL_FILES_PATH} className="fleet:inline-flex fleet:items-center fleet:gap-1 fleet:whitespace-nowrap fleet:text-xs fleet:text-primary fleet:hover:underline">
              {t("actions.viewAll")}
              <ArrowRight className="fleet:size-3.5" />
            </Link>
          </div>
        }
        padded={false}
        loading={modelFiles.isPending}
        error={modelFiles.error}
        onRetry={() => void modelFiles.refetch()}
      >
        {summary ? (
          <div className="fleet:space-y-3 fleet:p-4">
            {summary.offlineNodes.length > 0 && (
              <div className="fleet:flex fleet:items-center fleet:justify-between fleet:gap-2 fleet:rounded-md fleet:border fleet:border-warning/40 fleet:bg-warning/10 fleet:px-3 fleet:py-2 fleet:text-xs">
                <span className="fleet:flex fleet:min-w-0 fleet:items-center fleet:gap-1.5 fleet:text-foreground">
                  <TriangleAlert className="fleet:size-3.5 fleet:shrink-0 fleet:text-warning" />
                  <span className="fleet:truncate">
                    {t("dashboard.modelFiles.agentOfflineBanner", {
                      nodes: summary.offlineNodes.map((n) => n.name).join(", "),
                    })}
                  </span>
                </span>
                <Link to={inferencePath("nodes")} className="fleet:shrink-0 fleet:font-medium fleet:text-primary fleet:hover:underline">
                  {t("dashboard.modelFiles.inspectNode")}
                </Link>
              </div>
            )}

            <dl className="fleet:grid fleet:grid-cols-3 fleet:gap-3 fleet:border-b fleet:border-border/60 fleet:pb-3">
              <div className="fleet:min-w-0">
                <dt className="fleet:text-xs fleet:text-muted-foreground">{t("dashboard.modelFiles.readyWeights")}</dt>
                <dd className="fleet:mt-1 fleet:text-base fleet:font-semibold fleet:tabular-nums">
                  {summary.readyEntries}
                  <span className="fleet:ml-1 fleet:text-xs fleet:font-normal fleet:text-muted-foreground">
                    {t("dashboard.modelFiles.uniqueCount", { n: summary.uniqueModels })}
                  </span>
                </dd>
              </div>
              <div className="fleet:min-w-0">
                <dt className="fleet:text-xs fleet:text-muted-foreground">{t("dashboard.modelFiles.activeTasks")}</dt>
                <dd className="fleet:mt-1 fleet:text-base fleet:font-semibold fleet:tabular-nums">{activeCount}</dd>
              </div>
              <div className="fleet:min-w-0">
                <dt className="fleet:text-xs fleet:text-muted-foreground">{t("dashboard.modelFiles.diskAvailable")}</dt>
                <dd className="fleet:mt-1 fleet:truncate fleet:text-base fleet:font-semibold fleet:tabular-nums" title={diskText}>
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
              <div className="fleet:flex fleet:flex-col fleet:items-center fleet:justify-center fleet:gap-1.5 fleet:py-6 fleet:text-xs fleet:text-muted-foreground">
                <HardDrive className="fleet:size-5" />
                <span>{t("dashboard.modelFiles.empty")}</span>
              </div>
            )}
          </div>
        ) : (
          <div className="fleet:flex fleet:items-center fleet:justify-center fleet:gap-2 fleet:px-4 fleet:py-8 fleet:text-xs fleet:text-muted-foreground">
            <HardDrive className="fleet:size-4" />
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
      <div className="fleet:min-w-0 fleet:flex-1 fleet:space-y-1">
        <div className="fleet:flex fleet:min-w-0 fleet:items-center fleet:gap-2">
          <Link to={MODEL_FILES_PATH} className="fleet:truncate fleet:text-xs fleet:font-medium fleet:text-foreground fleet:hover:text-primary fleet:hover:underline" title={entry.name}>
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
        <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-x-2 fleet:gap-y-0.5 fleet:text-xs fleet:text-muted-foreground">
          <span className="fleet:truncate">{nodeText}</span>
          <span>·</span>
          <span className="fleet:tabular-nums">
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
          <div className="fleet:h-1.5 fleet:overflow-hidden fleet:rounded-full fleet:bg-muted">
            <div className="fleet:h-full fleet:bg-info" style={{ width: `${entry.progressPct}%` }} />
          </div>
        )}
      </div>
      {deployTo ? (
        <Link to={deployTo} state={{ from, originState }} className="fleet:shrink-0 fleet:text-xs fleet:font-medium fleet:text-primary fleet:hover:underline">
          {t("dashboard.modelFiles.deploy")}
        </Link>
      ) : (
        <Link to={MODEL_FILES_PATH} className="fleet:shrink-0 fleet:text-xs fleet:text-muted-foreground fleet:hover:text-primary fleet:hover:underline">
          {t("actions.detail")}
        </Link>
      )}
    </li>
  );
}
