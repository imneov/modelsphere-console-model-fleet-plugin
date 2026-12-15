import { API_KEYS_PATH, inferencePath } from "./path";
import { lazy, Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { Activity, ArrowRight, ChartNoAxesCombined, Clock, TriangleAlert } from "lucide-react";
import { SectionCard, Skeleton } from "@modelsphere/ui";
import { readDeploymentTimeline, readRequestMetrics } from "@inferences/dashboard-api";
import { timelineTotals, type RequestMetricsTimeline } from "@inferences/dashboard-lib";
import { useT } from "@inferences/i18n";

const TrendPlot = lazy(() => import("@inferences/TrendPlot").then((m) => ({ default: m.TrendPlot })));
const RequestTrendPlot = lazy(() => import("@inferences/TrendPlot").then((m) => ({ default: m.RequestTrendPlot })));

type TrendTab = "requests" | "deployments";

export function DeploymentTrend({ showRequestTab = true }: { showRequestTab?: boolean }) {
  const t = useT();
  const p = inferencePath;
  const [selectedTab, setSelectedTab] = useState<TrendTab | null>(null);
  const requests = useQuery<RequestMetricsTimeline>({
    queryKey: ["fleets", "dashboard", "request-metrics"],
    queryFn: ({ signal }) => readRequestMetrics(signal).catch((): RequestMetricsTimeline => ({ available: false, buckets: [] })),
    refetchInterval: 30_000,
    retry: false,
    enabled: showRequestTab,
  });
  const history = useQuery({
    queryKey: ["runs", "dashboard", "timeline"],
    queryFn: () => readDeploymentTimeline(),
    refetchInterval: 30_000,
  });

  const activeTab: TrendTab = selectedTab ?? (showRequestTab && requests.data?.available ? "requests" : "deployments");
  const isRequests = activeTab === "requests";
  const totals = history.data ? timelineTotals(history.data) : null;
  const requestTotals = requests.data?.totals;

  const tabClass = (active: boolean) =>
    active
      ? "fleet:rounded fleet:bg-card fleet:px-2.5 fleet:py-0.5 fleet:text-xs fleet:font-medium fleet:text-foreground fleet:shadow-xs"
      : "fleet:rounded fleet:px-2.5 fleet:py-0.5 fleet:text-xs fleet:text-muted-foreground fleet:hover:text-foreground";

  const actions = (
    <div className="fleet:flex fleet:items-center fleet:gap-2.5">
      {showRequestTab && (
        <div role="tablist" aria-label={t("dashboard.trend.modeSwitch")} className="fleet:inline-flex fleet:rounded-md fleet:bg-muted fleet:p-0.5">
          <button type="button" role="tab" aria-selected={isRequests} className={tabClass(isRequests)} onClick={() => setSelectedTab("requests")}>
            {t("dashboard.requests.tab")}
          </button>
          <button type="button" role="tab" aria-selected={!isRequests} className={tabClass(!isRequests)} onClick={() => setSelectedTab("deployments")}>
            {t("dashboard.trend.tab")}
          </button>
        </div>
      )}
      <Link
        to={isRequests ? API_KEYS_PATH : p("runs")}
        className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-primary hover:underline"
      >
        {isRequests ? t("dashboard.requests.apiKeys") : t("dashboard.trend.records")} <ArrowRight className="size-3.5" />
      </Link>
    </div>
  );

  return (
    <section className="min-w-0" aria-label={isRequests ? t("dashboard.requests.title") : t("dashboard.trend.title")}>
      <SectionCard
        className="min-w-0 [&>header]:flex-wrap sm:[&>header]:flex-nowrap"
        title={isRequests ? t("dashboard.requests.title") : t("dashboard.trend.title")}
        icon={isRequests ? <Activity className="size-4" /> : <ChartNoAxesCombined className="size-4" />}
        summary={t("dashboard.trend.rangeShort")}
        actions={actions}
        padded={false}
        loading={isRequests ? requests.isPending : history.isPending}
        error={isRequests ? requests.error : history.error}
        onRetry={() => void (isRequests ? requests.refetch() : history.refetch())}
        contentClassName="min-h-[288px]"
      >
        {isRequests ? (
          !requests.data?.available ? (
            <div className="flex min-h-[288px] flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
              <Activity className="size-6" />
              <span className="font-medium text-foreground">{t("dashboard.requests.unconfigured")}</span>
              <span className="fleet:max-w-md text-xs">{t("dashboard.requests.unconfiguredHint")}</span>
            </div>
          ) : (
            <div className="space-y-3 p-4">
              <dl className="grid grid-cols-3 gap-4 border-b border-border/60 pb-3">
                {(["total", "succeeded", "failed"] as const).map((key) => (
                  <div key={key} className="min-w-0">
                    <dt className="text-xs text-muted-foreground">{t(`dashboard.requests.${key}`)}</dt>
                    <dd className="mt-1 text-xl font-semibold tabular-nums">{requestTotals?.[key] ?? "-"}</dd>
                  </div>
                ))}
              </dl>
              <div className="h-[200px] min-w-0" role="img" aria-label={t("dashboard.requests.chartLabel")}>
                <Suspense fallback={<Skeleton className="h-full w-full" />}>
                  <RequestTrendPlot buckets={requests.data.buckets} />
                </Suspense>
              </div>
            </div>
          )
        ) : !history.data?.hasStore ? (
          <div className="flex min-h-[288px] flex-col items-center justify-center gap-3 p-4 text-sm text-muted-foreground">
            <Clock className="size-6" />
            <span>{t("dashboard.trend.noHistory")}</span>
          </div>
        ) : (
          <div className="space-y-3 p-4">
            {!history.data.complete && (
              <p className="flex items-center gap-1.5 text-xs text-warning" role="status">
                <TriangleAlert className="size-3.5 shrink-0" />
                {t("dashboard.trend.incomplete")}
              </p>
            )}
            <dl className="grid grid-cols-3 gap-4 border-b border-border/60 pb-3">
              {(["started", "updated", "failed"] as const).map((key) => (
                <div key={key} className="min-w-0">
                  <dt className="text-xs text-muted-foreground">{t(`dashboard.trend.${key}`)}</dt>
                  <dd className="mt-1 text-xl font-semibold tabular-nums">{totals?.[key] ?? "-"}</dd>
                </div>
              ))}
            </dl>
            <div className="h-[200px] min-w-0" role="img" aria-label={t("dashboard.trend.chartLabel")}>
              <Suspense fallback={<Skeleton className="h-full w-full" />}>
                <TrendPlot buckets={history.data.buckets} />
              </Suspense>
            </div>
          </div>
        )}
      </SectionCard>
    </section>
  );
}
