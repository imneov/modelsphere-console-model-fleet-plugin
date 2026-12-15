import {
  API_KEYS_PATH,
  FLEET_CREATE_PATH,
  FLEETS_DEPLOYMENTS_PATH,
  fleetDetailPath,
  INSTANCES_TAB_PATH,
  inferencePath,
  MODEL_FILES_PATH,
  PLAYGROUND_PATH,
  playgroundModelPath,
} from "./path";
import { useState, type ReactNode } from "react";
import { useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import {
  Activity,
  ArrowRight,
  Bot,
  BrainCircuit,
  Cpu,
  FolderKanban,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  ResourceTable,
  SectionCard,
  type ResourceColumn,
} from "@modelsphere/ui";
import {
  formatDateTime,
  PermissionGuard,
  usePermissions,
  useShellLocale,
  type ModuleOverviewProps,
} from "@modelsphere/plugin-sdk";
import { api, type Deployment, type NodesResponse, type ReleaseStatus, type Run } from "@swiss/lib/api";
import type { Fleet, FleetListResponse } from "../api";
import { publishedStatus } from "../FleetList";
import { FleetStatusIndicator, FleetStatusLocale } from "../FleetStatus";
import { fleetServiceName } from "../memberServices";
import { useT } from "@inferences/i18n";
import { detailPath, modelLine, releaseState, rowState, runsPath } from "@inferences/lib";
import { StatusDot } from "@inferences/components/StatusDot";
import { ResourceOverview } from "@inferences/ResourceOverview";
import { ClusterOverview } from "@inferences/ClusterOverview";
import { DeploymentTrend } from "@inferences/DeploymentTrend";
import { ModelFilesOverview } from "@inferences/ModelFilesOverview";
import { ModelInstancesOverview } from "@inferences/ModelInstancesOverview";
import { useSupportedTotals } from "@inferences/useSupportedTotals";
import {
  allDeploymentsQuery,
  readDashboardApiAccess,
  readDashboardFleets,
  readDashboardModelFiles,
} from "@inferences/dashboard-api";
import {
  fleetHealth,
  fleetRank,
  healthRank,
  isEphemeralCanaryRelease,
  serviceHealth,
  summarizeModelFiles,
  type ModelFilesSnapshot,
} from "@inferences/dashboard-lib";

export const DASHBOARD_PAGE_SIZE = 6;

type Row = Deployment & { key: string; live: UseQueryResult<ReleaseStatus, Error> };
type FleetRow = Fleet & { key: string };
type SecondaryTab = "instances" | "activity";

export function InferencesOverview({ session }: ModuleOverviewProps) {
  return (
    <PermissionGuard permission="swiss.view" fallback={<div className="col-span-full">{session}</div>}>
      <Dashboard session={session} />
    </PermissionGuard>
  );
}

function Dashboard({ session }: ModuleOverviewProps) {
  const t = useT();
  const p = inferencePath;
  const location = useLocation();
  const { locale } = useShellLocale();
  const { hasPermission } = usePermissions();
  const [selectedSecondaryTab, setSelectedSecondaryTab] = useState<SecondaryTab>("instances");

  const canViewFleets = hasPermission("inference-fleets.view");
  const canViewModelFiles = hasPermission("model-files.view");
  const canUsePlayground = hasPermission("playground.use");
  const canViewApiKeys = hasPermission("apikeys.view");

  const list = useQuery({
    ...allDeploymentsQuery,
    refetchInterval: 15_000,
    placeholderData: (prev) => prev,
  });
  const fleetsQuery = useQuery<FleetListResponse | null>({
    queryKey: ["fleets", "dashboard", "list"],
    queryFn: ({ signal }) => readDashboardFleets(signal).catch(() => null),
    enabled: canViewFleets,
    refetchInterval: 15_000,
    retry: false,
  });
  const modelFiles = useQuery<ModelFilesSnapshot | null>({
    queryKey: ["model-files", "dashboard", "overview"],
    queryFn: ({ signal }) => readDashboardModelFiles(signal).catch(() => null),
    enabled: canViewModelFiles,
    refetchInterval: 20_000,
    retry: false,
  });
  const apiAccess = useQuery({
    queryKey: ["router", "dashboard", "access"],
    queryFn: ({ signal }) => readDashboardApiAccess(signal).catch(() => null),
    refetchInterval: 30_000,
    retry: false,
  });
  const nodes = useQuery({ queryKey: ["nodes"], queryFn: api.nodes, refetchInterval: 30_000 });
  const runs = useQuery({
    queryKey: ["runs", "dashboard"],
    queryFn: () => api.runs({ limit: 50 }),
    refetchInterval: 20_000,
  });
  const cluster = useQuery({ queryKey: ["cluster"], queryFn: api.cluster });
  const supported = useSupportedTotals(cluster);

  const deployments = list.data?.deployments ?? [];
  const statuses = useQueries({
    queries: deployments.map((d) => ({
      queryKey: ["status", d.namespace, d.release],
      queryFn: () => api.status(d.namespace, d.release),
      refetchInterval: 15_000,
    })),
  });
  const rows: Row[] = deployments.map((d, i) => ({ ...d, key: `${d.namespace}/${d.release}`, live: statuses[i] }));
  const settled = rows.every((_, i) => statuses[i] && (statuses[i].data || statuses[i].error));
  const health = settled ? serviceHealth(rows, statuses) : null;
  const sortedInstances = rows
    .slice()
    .sort((a, b) => healthRank(a, a.live) - healthRank(b, b.live) || a.release.localeCompare(b.release));
  const shownInstances = sortedInstances.slice(0, DASHBOARD_PAGE_SIZE);

  const fleetsAvailable = canViewFleets && fleetsQuery.data !== null && fleetsQuery.data !== undefined;
  const fleetRows: FleetRow[] = (fleetsQuery.data?.items ?? []).map((f) => ({
    ...f,
    key: `${f.metadata.namespace}/${f.metadata.name}`,
  }));
  const fleetTotals = fleetsAvailable ? fleetHealth(fleetRows) : null;
  const shownFleets = fleetRows
    .slice()
    .sort((a, b) => fleetRank(a) - fleetRank(b) || fleetServiceName(a).localeCompare(fleetServiceName(b)))
    .slice(0, DASHBOARD_PAGE_SIZE);

  const modelFilesAvailable = canViewModelFiles && modelFiles.data !== null && modelFiles.data !== undefined;
  const fileSummary = modelFilesAvailable ? summarizeModelFiles(modelFiles.data!) : null;
  const canCreateFleet = hasPermission("inference-fleets.create") && Boolean(cluster.data?.allowDeploy);
  const createState = { from: location.pathname + location.search + location.hash, originState: location.state };

  const nodesData = nodes.data;
  const gpusKnown = Boolean(nodesData && !nodesData.usageError);
  const freeGpus = gpusKnown ? Math.max(0, nodesData!.summary.gpus - nodesData!.summary.gpusUsed) : null;

  const metrics = [
    fleetsAvailable && fleetTotals
      ? {
          icon: Layers,
          label: t("dashboard.modelServices"),
          value: `${fleetTotals.ready} / ${fleetTotals.total}`,
          detail:
            fleetTotals.notReady > 0
              ? t("dashboard.modelServicesDetailAlert", { notReady: fleetTotals.notReady, cap: fleetTotals.maxConcurrency })
              : t("dashboard.modelServicesDetailOk", { cap: fleetTotals.maxConcurrency }),
          to: FLEETS_DEPLOYMENTS_PATH,
        }
      : {
          icon: Layers,
          label: t("dashboard.serving"),
          value: health?.serving ?? "-",
          detail: health ? t("dashboard.instancesDetail", { failed: health.failed, changing: health.degraded }) : undefined,
          to: INSTANCES_TAB_PATH,
        },
    {
      icon: Bot,
      label: t("dashboard.instances"),
      value: health ? `${health.ready} / ${health.instances}` : "-",
      detail: health ? t("dashboard.instancesDetail", { failed: health.failed, changing: health.degraded }) : undefined,
      to: INSTANCES_TAB_PATH,
    },
    fileSummary
      ? {
          icon: FolderKanban,
          label: t("dashboard.modelFiles.title"),
          value: fileSummary.readyEntries,
          detail:
            fileSummary.downloading + fileSummary.pending > 0
              ? t("dashboard.modelFiles.metricDownloading", { n: fileSummary.downloading + fileSummary.pending })
              : fileSummary.offlineNodes.length > 0
                ? t("dashboard.modelFiles.metricAgentOffline", { n: fileSummary.offlineNodes.length })
                : t("dashboard.modelFiles.metricModels", { n: fileSummary.uniqueModels }),
          to: MODEL_FILES_PATH,
        }
      : {
          icon: Layers,
          label: t("dashboard.recipeTotal"),
          value: supported.totals?.recipes ?? "-",
          to: p("catalog"),
        },
    {
      icon: Cpu,
      label: t("dashboard.availableGpus"),
      value: freeGpus !== null && nodesData ? `${freeGpus} / ${nodesData.summary.gpus}` : "-",
      detail: gpusKnown && nodesData ? t("dashboard.allocatedGpusDetail", { used: nodesData.summary.gpusUsed, total: nodesData.summary.gpus }) : undefined,
      to: p("gpus"),
    },
    apiAccess.data
      ? {
          icon: KeyRound,
          label: t("dashboard.apiAccess"),
          value: apiAccess.data.callableModels,
          detail:
            apiAccess.data.activeKeys !== null
              ? t("dashboard.apiAccessDetailKeys", { keys: apiAccess.data.activeKeys })
              : t("dashboard.apiAccessDetailGateway"),
          to: canViewApiKeys ? API_KEYS_PATH : PLAYGROUND_PATH,
        }
      : {
          icon: TriangleAlert,
          label: t("dashboard.failedServices"),
          value: health?.failed ?? "-",
          to: INSTANCES_TAB_PATH,
        },
    {
      icon: BrainCircuit,
      label: t("dashboard.catalog"),
      value: supported.totals?.models ?? "-",
      detail: supported.totals ? t("dashboard.recipesSub", { n: supported.totals.recipes }) : undefined,
      to: p("catalog"),
    },
  ];

  const fleetColumns: ResourceColumn<FleetRow>[] = [
    {
      key: "name",
      title: t("dashboard.fleets.name"),
      width: 172,
      hideable: false,
      render: (fleet) => {
        const serviceName = fleetServiceName(fleet);
        const detailTo = fleetDetailPath(fleet.metadata.name, fleet.metadata.namespace);
        const subtitle = fleet.spec.modelName && fleet.spec.modelName !== serviceName
          ? fleet.spec.modelName
          : fleet.metadata.namespace;
        return (
          <div className="min-w-0">
            <Link to={detailTo} className="block truncate font-medium text-primary hover:underline" title={serviceName}>
              {serviceName}
            </Link>
            <span className="block truncate text-xs text-muted-foreground" title={subtitle}>
              {subtitle}
            </span>
          </div>
        );
      },
    },
    {
      key: "status",
      title: t("list.columns.state"),
      width: 168,
      render: (fleet) => {
        const status = publishedStatus(fleet);
        const hint = status.stage || status.message;
        return (
          <div className="min-w-0 space-y-0.5">
            <FleetStatusIndicator label={status.label} variant={status.variant} animated={status.animated} size="sm" />
            {hint && (
              <span className="block truncate text-xs text-muted-foreground" title={hint}>
                {hint}
              </span>
            )}
          </div>
        );
      },
    },
    {
      key: "hardware",
      title: t("dashboard.fleets.hardware"),
      width: 176,
      render: (fleet) => {
        const hardware = [...new Set(fleet.spec.members.map((m) => m.hardware.model).filter(Boolean))];
        if (!hardware.length) return <span className="text-muted-foreground">-</span>;
        return (
          <div className="flex flex-wrap gap-1">
            {hardware.slice(0, 2).map((hw) => (
              <Badge key={hw} variant="outline">
                {hw}
              </Badge>
            ))}
            {hardware.length > 2 && <Badge variant="secondary">+{hardware.length - 2}</Badge>}
          </div>
        );
      },
    },
    {
      key: "members",
      title: t("dashboard.fleets.members"),
      width: 68,
      render: (fleet) => <span className="tabular-nums">{fleet.spec.members.length}</span>,
    },
    {
      key: "capacity",
      title: t("dashboard.fleets.replicasAndCap"),
      width: 108,
      render: (fleet) => {
        const readyReplicas = fleet.status?.totalCapacity?.readyReplicas ?? 0;
        const maxConcurrency = fleet.status?.totalCapacity?.maxConcurrency ?? 0;
        return (
          <span className="tabular-nums">
            {readyReplicas} · {maxConcurrency}
          </span>
        );
      },
    },
    {
      key: "actions",
      title: t("dashboard.fleets.actions"),
      width: 84,
      render: (fleet) => {
        const serviceName = fleetServiceName(fleet);
        const status = publishedStatus(fleet);
        const ready = status.variant === "success";
        return (
          <div className="flex items-center gap-3 text-xs">
            {ready && canUsePlayground && (
              <Link to={playgroundModelPath(serviceName)} className="text-primary hover:underline">
                {t("dashboard.fleets.chat")}
              </Link>
            )}
            <Link to={fleetDetailPath(fleet.metadata.name, fleet.metadata.namespace)} className="text-primary hover:underline">
              {t("actions.detail")}
            </Link>
          </div>
        );
      },
    },
  ];

  const instanceColumns: ResourceColumn<Row>[] = [
    {
      key: "release",
      title: t("list.columns.name"),
      width: 240,
      hideable: false,
      render: (row) => (
        <div className="min-w-0">
          <Link
            to={p(detailPath(row.release, row.namespace))}
            className="block truncate font-medium text-primary hover:underline"
            title={row.release}
          >
            {row.release}
          </Link>
          <span className="block truncate text-xs text-muted-foreground" title={modelLine(row)}>
            {modelLine(row) || t("list.untracked")}
          </span>
        </div>
      ),
    },
    {
      key: "state",
      title: t("list.columns.state"),
      width: 112,
      render: (row) =>
        row.live.error ? (
          <Button variant="ghost" size="sm" onClick={() => void row.live.refetch()} title={row.live.error.message}>
            <TriangleAlert className="size-3.5 text-warning" />
            {t("dashboard.statusError")}
          </Button>
        ) : (
          <StatusDot state={row.live.data ? releaseState(row.live.data) : rowState(row)} />
        ),
    },
    {
      key: "instances",
      title: t("dashboard.instances"),
      width: 96,
      render: (row) => (
        <span className="tabular-nums">{row.live.data ? `${row.live.data.ready} / ${row.live.data.total}` : "-"}</span>
      ),
    },
    { key: "namespace", title: t("list.columns.namespace"), width: 180 },
    {
      key: "route",
      title: t("list.columns.route"),
      width: 160,
      render: (row) => <span className="font-mono text-xs">{row.route ? `/${row.route}/` : "-"}</span>,
    },
  ];

  const createFleetButton = canCreateFleet ? (
    <Button
      size="sm"
      render={<Link to={FLEET_CREATE_PATH} state={createState} />}
      nativeButton={false}
    >
      <Plus className="size-3.5" />
      {t("list.createFleet")}
    </Button>
  ) : undefined;

  const tabClass = (active: boolean) =>
    active
      ? "fleet:rounded fleet:bg-card fleet:px-2.5 fleet:py-0.5 fleet:text-xs fleet:font-medium fleet:text-foreground fleet:shadow-xs"
      : "fleet:rounded fleet:px-2.5 fleet:py-0.5 fleet:text-xs fleet:text-muted-foreground fleet:hover:text-foreground";

  const serviceTableActions = (
    <div className="fleet:flex fleet:items-center fleet:gap-2.5">
      {createFleetButton}
      <Link
        to={fleetsAvailable ? FLEETS_DEPLOYMENTS_PATH : INSTANCES_TAB_PATH}
        className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-primary hover:underline"
      >
        {t("actions.viewAll")}
        <ArrowRight className="size-3.5" />
      </Link>
    </div>
  );

  const instanceActivityTabs = (
    <div role="tablist" aria-label={t("dashboard.modelInstances.viewSwitch")} className="fleet:inline-flex fleet:rounded-md fleet:bg-muted fleet:p-0.5">
      <button type="button" role="tab" aria-selected={selectedSecondaryTab === "instances"} className={tabClass(selectedSecondaryTab === "instances")} onClick={() => setSelectedSecondaryTab("instances")}>
        {t("dashboard.modelInstances.tab")}
      </button>
      <button type="button" role="tab" aria-selected={selectedSecondaryTab === "activity"} className={tabClass(selectedSecondaryTab === "activity")} onClick={() => setSelectedSecondaryTab("activity")}>
        {t("dashboard.activityTab")}
      </button>
    </div>
  );

  return (
    <FleetStatusLocale.Provider value={locale}>
      <section className="col-span-full min-w-0 space-y-4" aria-label={t("dashboard.title")}>
        <div className="fleet:grid fleet:grid-cols-2 fleet:gap-3 fleet:sm:grid-cols-3 fleet:xl:grid-cols-6">
          {metrics.map((metric) => (
            <Link key={metric.label} to={metric.to} className="min-w-0 rounded-lg focus-visible:outline-2 focus-visible:outline-ring">
              <Metric {...metric} />
            </Link>
          ))}
        </div>

        {supported.error && (
          <QueryWarning message={t("dashboard.catalogError", { error: supported.error.message })} retry={supported.retry} />
        )}
        {health && health.unknown > 0 && (
          <QueryWarning
            message={t("dashboard.healthUnknown", { n: health.unknown })}
            retry={() =>
              statuses.forEach((s) => {
                if (s.error) void s.refetch();
              })
            }
          />
        )}
        {cluster.data?.warnings?.map((message) => (
          <QueryWarning key={message} message={message} />
        ))}
        {nodes.data?.usageError && (
          <QueryWarning message={t("nodes.usageError", { error: nodes.data.usageError })} retry={() => void nodes.refetch()} />
        )}

        <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_320px] 2xl:grid-cols-[minmax(0,1fr)_minmax(360px,20%)]">
          <div className="min-w-0 space-y-4">
            <div className="grid min-w-0 grid-cols-1 items-stretch gap-4 lg:grid-cols-[minmax(0,1fr)_280px] min-[120rem]:grid-cols-[minmax(0,1fr)_minmax(320px,30%)]">
              <DeploymentTrend />
              <CapacityGauges nodes={nodes} modelFiles={modelFiles} />
            </div>

            <section
              className="min-w-0 overflow-hidden rounded-lg border border-border bg-card"
              aria-label={fleetsAvailable ? t("dashboard.modelServices") : t("list.title")}
            >
              {fleetsAvailable ? (
                <ResourceTable<FleetRow>
                  title={t("dashboard.modelServices")}
                  titleIcon={<Layers className="size-4" />}
                  titleSummary={t("dashboard.fleets.preview", { shown: shownFleets.length, total: fleetRows.length })}
                  titleActions={serviceTableActions}
                  toolbarLayout="inline"
                  data={shownFleets}
                  columns={fleetColumns}
                  rowKey="key"
                  loading={fleetsQuery.isPending}
                  error={fleetsQuery.error}
                  onRetry={() => void fleetsQuery.refetch()}
                  pagination={false}
                  showColumnToggle={false}
                  emptySize="compact"
                  emptyTitle={t("dashboard.fleets.empty")}
                  emptyAction={createFleetButton}
                />
              ) : (
                <>
                  {list.isPending && (
                    <span role="status" className="sr-only">
                      {t("common:status.loading")}
                    </span>
                  )}
                  <ResourceTable<Row>
                    title={t("list.title")}
                    titleIcon={<Bot className="size-4" />}
                    titleSummary={list.data && t("dashboard.preview", { shown: shownInstances.length, total: list.data.summary.total })}
                    titleActions={serviceTableActions}
                    toolbarLayout="inline"
                    data={shownInstances}
                    columns={instanceColumns}
                    rowKey="key"
                    loading={list.isPending}
                    error={list.error}
                    onRetry={() => void list.refetch()}
                    pagination={false}
                    showColumnToggle={false}
                    emptySize="compact"
                    emptyTitle={t("list.empty")}
                    emptyAction={createFleetButton}
                  />
                </>
              )}
            </section>

            <div className="grid min-w-0 gap-4 md:grid-cols-2">
              {modelFilesAvailable && fleetsAvailable ? (
                <>
                  <ModelFilesOverview modelFiles={modelFiles} canCreateFleet={canCreateFleet} />
                  {selectedSecondaryTab === "instances" ? (
                    <ModelInstancesOverview
                      rows={sortedInstances}
                      health={health}
                      loading={list.isPending}
                      error={list.error}
                      onRetry={() => void list.refetch()}
                      headerTabs={instanceActivityTabs}
                    />
                  ) : (
                    <RecentActivityCard runs={runs} headerTabs={instanceActivityTabs} />
                  )}
                </>
              ) : fleetsAvailable ? (
                <>
                  <ModelInstancesOverview
                    rows={sortedInstances}
                    health={health}
                    loading={list.isPending}
                    error={list.error}
                    onRetry={() => void list.refetch()}
                  />
                  <RecentActivityCard runs={runs} />
                </>
              ) : modelFilesAvailable ? (
                <>
                  <ModelFilesOverview modelFiles={modelFiles} canCreateFleet={canCreateFleet} />
                  <RecentActivityCard runs={runs} />
                </>
              ) : (
                <RecentActivityCard runs={runs} />
              )}
            </div>
          </div>

          <aside className="min-w-0 space-y-4">
            <ClusterOverview cluster={cluster} nodes={nodes} modelFiles={modelFiles} apiAccess={apiAccess} />
            <ResourceOverview nodes={nodes} modelFiles={modelFilesAvailable ? modelFiles : undefined} />
            {session}
          </aside>
        </div>
      </section>
    </FleetStatusLocale.Provider>
  );
}

function RecentActivityCard({
  runs,
  headerTabs,
}: {
  runs: UseQueryResult<{ hasStore?: boolean; runs: Run[] }>;
  headerTabs?: ReactNode;
}) {
  const t = useT();
  const p = inferencePath;
  const raw = runs.data?.runs ?? [];
  const business = raw.filter((run) => !isEphemeralCanaryRelease(run.release, run.namespace));
  const shown = (business.length > 0 ? business : raw).slice(0, 5);

  return (
    <section aria-label={t("dashboard.activity")}>
      <SectionCard
        title={t("dashboard.activity")}
        icon={<Activity className="size-4" />}
        actions={
          <div className="fleet:flex fleet:items-center fleet:gap-2.5">
            {headerTabs}
            <Link to={p("runs")} className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-primary hover:underline">
              {t("actions.viewAll")}
              <ArrowRight className="size-3.5" />
            </Link>
          </div>
        }
        padded={false}
        loading={runs.isPending}
        error={runs.error}
        onRetry={() => void runs.refetch()}
      >
        {shown.length ? (
          <ol className="divide-y divide-border">
            {shown.map((run) => (
              <li key={run.id} className="space-y-1.5 px-4 py-3">
                <div className="flex min-w-0 items-center justify-between gap-3">
                  <Link
                    to={p(runsPath(run.release, run.namespace))}
                    className="truncate text-sm font-medium text-primary hover:underline"
                  >
                    {run.release}
                  </Link>
                  <Badge variant={run.error ? "destructive" : run.changed ? "success" : "secondary"}>
                    {t(run.error ? "runs.failed" : run.changed ? "runs.changed" : "runs.unchanged")}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span>{t(`runsPage.actions.${run.action}`, { defaultValue: run.action })}</span>
                  <time dateTime={run.startedAt}>{formatDateTime(run.startedAt)}</time>
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <div className="flex items-center justify-center gap-2 px-4 py-8 text-xs text-muted-foreground">
            <Activity className="size-4" />
            <span>{t(runs.data?.hasStore === false ? "overview.noStore" : "runs.empty")}</span>
          </div>
        )}
      </SectionCard>
    </section>
  );
}

function CapacityGauges({
  nodes,
  modelFiles,
}: {
  nodes: UseQueryResult<NodesResponse>;
  modelFiles?: UseQueryResult<ModelFilesSnapshot | null>;
}) {
  const t = useT();
  const data = nodes.data;
  const known = !!data && !data.usageError;
  const ready = data ? data.nodes.filter((n) => n.Ready).length : null;
  const storeSummary = modelFiles?.data ? summarizeModelFiles(modelFiles.data) : null;

  const onlineDetail =
    ready === null || !data
      ? t("dashboard.resources.unknown")
      : storeSummary && storeSummary.offlineNodes.length > 0
        ? t("dashboard.resources.readyWithAgents", {
            ready,
            total: data.summary.nodes,
            agents: storeSummary.agentReadyCount,
          })
        : t("dashboard.resources.readyCount", { ready, total: data.summary.nodes });

  const gauges = [
    {
      label: t("dashboard.resources.allocation"),
      value: known ? data.summary.gpusUsed : null,
      total: data?.summary.gpus ?? null,
      color: "var(--info)",
      detail: known
        ? t("dashboard.resources.freeCount", { n: Math.max(0, data!.summary.gpus - data!.summary.gpusUsed) })
        : t("dashboard.resources.unknown"),
    },
    {
      label: t("dashboard.resources.online"),
      value: ready,
      total: data?.summary.nodes ?? null,
      color: storeSummary && storeSummary.offlineNodes.length > 0 ? "var(--warning)" : "var(--success)",
      detail: onlineDetail,
    },
  ];
  return (
    <section className="min-w-0 h-full" aria-label={t("dashboard.capacity")}>
      <SectionCard
        className="flex h-full flex-col"
        contentClassName="flex flex-1 items-center justify-center"
        title={t("dashboard.capacity")}
        icon={<Cpu className="size-4" />}
        loading={nodes.isPending}
        error={nodes.error}
        onRetry={() => void nodes.refetch()}
      >
        <div className="grid w-full grid-cols-2 gap-4 p-4">
          {gauges.map((gauge) => {
            const value = gauge.value;
            const total = gauge.total;
            const measured = value !== null && total !== null && total > 0;
            const percent = measured ? Math.min(100, Math.max(0, Math.round((value / total) * 100))) : null;
            const angle = Math.min(100, percent ?? 0) * 3.6;
            return (
              <div key={gauge.label} className="flex min-w-0 flex-col items-center gap-2 text-center">
                <div
                  role={measured ? "meter" : "img"}
                  aria-label={gauge.label}
                  aria-valuetext={measured ? `${value} / ${total}` : undefined}
                  className="relative grid aspect-square w-full max-w-24 place-items-center rounded-full 2xl:max-w-28"
                  style={{ background: `conic-gradient(${gauge.color} 0deg ${angle}deg, var(--muted) ${angle}deg 360deg)` }}
                >
                  <div className="absolute inset-1.5 rounded-full bg-card" />
                  <span className="relative text-xl font-semibold tabular-nums">{percent === null ? "-" : `${percent}%`}</span>
                </div>
                <div className="break-words text-xs font-medium">{gauge.label}</div>
                <div className="break-words text-xs text-muted-foreground">{gauge.detail}</div>
              </div>
            );
          })}
        </div>
      </SectionCard>
    </section>
  );
}

function Metric({
  icon: Icon,
  label,
  value,
  detail,
}: {
  icon: LucideIcon;
  label: string;
  value: number | string;
  detail?: string;
}) {
  return (
    <Card role="group" aria-label={`${label}: ${value}`} className="fleet:min-h-[96px] rounded-lg py-0">
      <CardContent className="fleet:flex fleet:flex-1 fleet:flex-col fleet:justify-center fleet:gap-1.5 fleet:p-3.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="break-words text-xs text-muted-foreground">{label}</span>
          <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        </div>
        <div className="text-2xl font-semibold tabular-nums">{value}</div>
        {detail && (
          <div className="truncate text-xs text-muted-foreground" title={detail}>
            {detail}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function QueryWarning({ message, retry }: { message: string; retry?: () => void }) {
  const t = useT();
  return (
    <Alert variant="warning">
      <TriangleAlert />
      <AlertDescription className="flex min-w-0 flex-wrap items-center gap-2 break-words">
        <span className="min-w-0 flex-1 break-words">{message}</span>
        {retry && (
          <Button variant="ghost" size="sm" onClick={retry}>
            <RefreshCw className="size-3.5" />
            {t("dashboard.retry")}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}
