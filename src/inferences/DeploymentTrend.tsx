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
        className="fleet:inline-flex fleet:items-center fleet:gap-1 fleet:whitespace-nowrap fleet:text-xs fleet:text-primary fleet:hover:underline"
      >
        {isRequests ? t("dashboard.requests.apiKeys") : t("dashboard.trend.records")} <ArrowRight className="fleet:size-3.5" />
      </Link>
    </div>
  );

  return (
    <section className="fleet:min-w-0" aria-label={isRequests ? t("dashboard.requests.title") : t("dashboard.trend.title")}>
      <SectionCard
        className="fleet:min-w-0 fleet:[&>header]:flex-wrap fleet:sm:[&>header]:flex-nowrap"
        title={isRequests ? t("dashboard.requests.title") : t("dashboard.trend.title")}
        icon={isRequests ? <Activity className="fleet:size-4" /> : <ChartNoAxesCombined className="fleet:size-4" />}
        summary={t("dashboard.trend.rangeShort")}
        actions={actions}
        padded={false}
        loading={isRequests ? requests.isPending : history.isPending}
        error={isRequests ? requests.error : history.error}
        onRetry={() => void (isRequests ? requests.refetch() : history.refetch())}
        contentClassName="fleet:min-h-[288px]"
      >
        {isRequests ? (
          !requests.data?.available ? (
            <div className="fleet:flex fleet:min-h-[288px] fleet:flex-col fleet:items-center fleet:justify-center fleet:gap-2 fleet:p-6 fleet:text-center fleet:text-sm fleet:text-muted-foreground">
              <Activity className="fleet:size-6" />
              <span className="fleet:font-medium fleet:text-foreground">{t("dashboard.requests.unconfigured")}</span>
              <span className="fleet:max-w-md fleet:text-xs">{t("dashboard.requests.unconfiguredHint")}</span>
            </div>
          ) : (
            <div className="fleet:space-y-3 fleet:p-4">
              <dl className="fleet:grid fleet:grid-cols-3 fleet:gap-4 fleet:border-b fleet:border-border/60 fleet:pb-3">
                {(["total", "succeeded", "failed"] as const).map((key) => (
                  <div key={key} className="fleet:min-w-0">
                    <dt className="fleet:text-xs fleet:text-muted-foreground">{t(`dashboard.requests.${key}`)}</dt>
                    <dd className="fleet:mt-1 fleet:text-xl fleet:font-semibold fleet:tabular-nums">{requestTotals?.[key] ?? "-"}</dd>
                  </div>
                ))}
              </dl>
              <div className="fleet:h-[200px] fleet:min-w-0" role="img" aria-label={t("dashboard.requests.chartLabel")}>
                <Suspense fallback={<Skeleton className="fleet:h-full fleet:w-full" />}>
                  <RequestTrendPlot buckets={requests.data.buckets} />
                </Suspense>
              </div>
            </div>
          )
        ) : !history.data?.hasStore ? (
          <div className="fleet:flex fleet:min-h-[288px] fleet:flex-col fleet:items-center fleet:justify-center fleet:gap-3 fleet:p-4 fleet:text-sm fleet:text-muted-foreground">
            <Clock className="fleet:size-6" />
            <span>{t("dashboard.trend.noHistory")}</span>
          </div>
        ) : (
          <div className="fleet:space-y-3 fleet:p-4">
            {!history.data.complete && (
              <p className="fleet:flex fleet:items-center fleet:gap-1.5 fleet:text-xs fleet:text-warning" role="status">
                <TriangleAlert className="fleet:size-3.5 fleet:shrink-0" />
                {t("dashboard.trend.incomplete")}
              </p>
            )}
            <dl className="fleet:grid fleet:grid-cols-3 fleet:gap-4 fleet:border-b fleet:border-border/60 fleet:pb-3">
              {(["started", "updated", "failed"] as const).map((key) => (
                <div key={key} className="fleet:min-w-0">
                  <dt className="fleet:text-xs fleet:text-muted-foreground">{t(`dashboard.trend.${key}`)}</dt>
                  <dd className="fleet:mt-1 fleet:text-xl fleet:font-semibold fleet:tabular-nums">{totals?.[key] ?? "-"}</dd>
                </div>
              ))}
            </dl>
            <div className="fleet:h-[200px] fleet:min-w-0" role="img" aria-label={t("dashboard.trend.chartLabel")}>
              <Suspense fallback={<Skeleton className="fleet:h-full fleet:w-full" />}>
                <TrendPlot buckets={history.data.buckets} />
              </Suspense>
            </div>
          </div>
        )}
      </SectionCard>
    </section>
  );
}
