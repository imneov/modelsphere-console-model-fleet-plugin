import type { ReactNode } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { Link } from "react-router";
import { ArrowRight, Bot, TriangleAlert } from "lucide-react";
import { Button, SectionCard } from "@modelsphere/ui";
import type { Deployment, ReleaseStatus } from "@swiss/lib/api";
import { useT } from "@inferences/i18n";
import { detailPath, modelLine, releaseState, rowState } from "@inferences/lib";
import { StatusDot } from "@inferences/components/StatusDot";
import type { ServiceHealth } from "@inferences/dashboard-lib";
import { inferencePath, INSTANCES_TAB_PATH } from "@inferences/path";

const PREVIEW_LIMIT = 4;

export type InstanceRow = Deployment & {
  key: string;
  live: UseQueryResult<ReleaseStatus, Error>;
};

export function ModelInstancesOverview({
  rows,
  health,
  loading,
  error,
  onRetry,
  headerTabs,
}: {
  rows: InstanceRow[];
  health: ServiceHealth | null;
  loading: boolean;
  error: Error | null;
  onRetry: () => void;
  headerTabs?: ReactNode;
}) {
  const t = useT();
  const p = inferencePath;
  const shown = rows.slice(0, PREVIEW_LIMIT);
  const abnormal = health ? health.failed + health.degraded : null;

  return (
    <section aria-label={t("dashboard.modelInstances.title")}>
      <SectionCard
        title={t("dashboard.modelInstances.title")}
        icon={<Bot className="size-4" />}
        actions={
          <div className="fleet:flex fleet:items-center fleet:gap-2.5">
            {headerTabs}
            <Link to={INSTANCES_TAB_PATH} className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-primary hover:underline">
              {t("actions.viewAll")}
              <ArrowRight className="size-3.5" />
            </Link>
          </div>
        }
        padded={false}
        loading={loading}
        error={error}
        onRetry={onRetry}
      >
        <div className="space-y-3 p-4">
          <dl className="fleet:grid fleet:grid-cols-3 fleet:gap-3 fleet:border-b fleet:border-border/60 fleet:pb-3">
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">{t("dashboard.modelInstances.running")}</dt>
              <dd className="fleet:mt-1 fleet:text-base fleet:font-semibold tabular-nums">{health?.serving ?? "-"}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">{t("dashboard.modelInstances.abnormal")}</dt>
              <dd className="fleet:mt-1 fleet:text-base fleet:font-semibold tabular-nums">{abnormal ?? "-"}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">{t("dashboard.modelInstances.readyReplicas")}</dt>
              <dd className="fleet:mt-1 fleet:text-base fleet:font-semibold tabular-nums">
                {health ? `${health.ready} / ${health.instances}` : "-"}
              </dd>
            </div>
          </dl>

          {shown.length > 0 ? (
            <ul className="fleet:divide-y fleet:divide-border/60">
              {shown.map((row) => {
                const sub = modelLine(row) || row.namespace;
                return (
                  <li key={row.key} className="fleet:flex fleet:items-center fleet:justify-between fleet:gap-3 fleet:py-2.5 fleet:first:pt-0 fleet:last:pb-0">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <Link
                          to={p(detailPath(row.release, row.namespace))}
                          className="truncate text-xs font-medium text-primary hover:underline"
                          title={row.release}
                        >
                          {row.release}
                        </Link>
                      </div>
                      <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-x-2 fleet:gap-y-0.5 text-xs text-muted-foreground">
                        <span className="truncate" title={sub}>{sub}</span>
                        <span>·</span>
                        <span className="tabular-nums">
                          {row.live.data ? `${row.live.data.ready} / ${row.live.data.total}` : "-"}
                        </span>
                      </div>
                    </div>
                    <div className="shrink-0">
                      {row.live.error ? (
                        <Button variant="ghost" size="sm" onClick={() => void row.live.refetch()} title={row.live.error.message}>
                          <TriangleAlert className="size-3.5 text-warning" />
                          {t("dashboard.statusError")}
                        </Button>
                      ) : (
                        <StatusDot state={row.live.data ? releaseState(row.live.data) : rowState(row)} />
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="flex flex-col items-center justify-center gap-1.5 py-6 text-xs text-muted-foreground">
              <Bot className="size-5" />
              <span>{t("list.empty")}</span>
            </div>
          )}
        </div>
      </SectionCard>
    </section>
  );
}
