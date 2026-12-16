import { useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Badge,
  Button,
  FilterSelect,
  Input,
  PageBanner,
  ResourceNameCell,
  ResourceTable,
  useListState,
  ValueText,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  type ResourceColumn,
  type ResourceRowAction,
} from "@modelsphere/ui";
import { formatDateTime, usePermissions } from "@modelsphere/plugin-sdk";
import { api, type Deployment, type ReleaseStatus } from "@swiss/lib/api";
import { isUninstalling } from "@swiss/lib/phase";
import { pollOptions, usePollingPaused } from "@swiss/lib/polling";
import { useT } from "@inferences/i18n";
import { allDeploymentsQuery } from "./dashboard-api";
import { detailPath, instanceRowState, modelLine, type State } from "@inferences/lib";
import { useResourceActions } from "@inferences/extensions/queries";
import { ResourceExtensionSurface } from "@inferences/extensions/surface";
import { serviceRelationship } from "./service-relationship";
import { ServiceRelationshipBadge } from "@inferences/components/ServiceOwnership";
import { StatusDot } from "@inferences/components/StatusDot";
import { DeploySheet, type DeployTarget } from "@inferences/components/DeploySheet";
import type { Fleet, FleetApi } from "../api";
import { creationMemberships, loadInferenceFleetMemberships } from "../inferenceFleetMembership";
import { inferencePath, FLEET_CREATE_PATH, INSTANCES_TAB_PATH } from "./path";
import { UninstallDialog, type UninstallTarget } from "@inferences/components/UninstallDialog";

// swissd caps a page at 100.
const FILTER_STATES = ["serving", "loading", "stalled", "noPods", "applying", "uninstalling", "failed", "unknown", "other"];
const LIST_STATES = [...FILTER_STATES, "applied"];
const PAGE_SIZES = [10, 25, 50, 100];

const DEFAULT_INSTANCE_COLUMNS: Record<string, boolean> = {
  route: false,
  chart: false,
  revision: false,
  drift: false,
};

type Row = Deployment & { key: string };

export function InferenceList({ embedded = false, fleets, membershipApi, onRefreshMembership }: { embedded?: boolean; fleets?: Fleet[]; membershipApi?: FleetApi; onRefreshMembership?: () => void } = {}) {
  const t = useT();
  const p = inferencePath;
  const { hasPermission, loading: permissionsLoading } = usePermissions();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const location = useLocation();
  const [view, setView] = useListState("inferences.instances", location.state?.listEntry ?? location.key, {
    page: 1, pageSize: 25, columns: DEFAULT_INSTANCE_COLUMNS,
  });
  const { page, pageSize } = view;
  const setPage = (page: number) => setView((current) => ({ ...current, page }));
  const [uninstalling, setUninstalling] = useState<UninstallTarget | null>(null);
  const [upgrading, setUpgrading] = useState<DeployTarget | null>(null);
  const paused = usePollingPaused();

  const [params, setParams] = useSearchParams();
  const cluster = useQuery({ queryKey: ["cluster"], queryFn: api.cluster });
  const readOnly = cluster.data ? !cluster.data.allowDeploy : false;
  const canCreate = !permissionsLoading && hasPermission("inference-fleets.create") && cluster.data?.allowDeploy === true;
  const membership = useQuery({
    queryKey: ["inference-fleet-membership", Boolean(membershipApi), membershipApi?.targetId, fleets],
    queryFn: ({ signal }) => loadInferenceFleetMemberships(fleets!, membershipApi, signal),
    enabled: fleets !== undefined,
  });
  const ownerships = fleets === undefined || membership.isError ? undefined : membership.data ?? creationMemberships(fleets);
  const search = params.get("q") ?? "";
  const needle = search.trim().toLowerCase();
  const namespace = params.get("namespace") ?? "";
  const states = params.getAll("state").filter((state) => LIST_STATES.includes(state));
  const ownership = params.get("ownership") === "fleet" ? "fleet" : params.get("ownership") === "standalone" ? "standalone" : "";
  const filtered = Boolean(needle || namespace || states.length || ownership);
  const [loadNamespaces, setLoadNamespaces] = useState(false);

  function setFilters(patch: { q?: string; namespace?: string; state?: string[]; ownership?: string }) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(patch)) {
      next.delete(key);
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item) next.append(key, item);
      }
    }
    setPage(1);
    setParams(next, { replace: true, state: { ...location.state, listEntry: location.state?.listEntry ?? location.key } });
  }

  const paged = useQuery({
    queryKey: ["deployments", "inferences", page, pageSize],
    queryFn: () => api.deployments(page, pageSize),
    enabled: !filtered,
    ...pollOptions(!upgrading && !paused, 15_000),
    placeholderData: (prev) => prev,
  });
  const completePage = paged.data && !paged.isPlaceholderData && paged.data.deployments.length === paged.data.summary.total ? paged.data : undefined;
  const inventory = useQuery({
    ...allDeploymentsQuery,
    enabled: filtered || (loadNamespaces && !completePage),
    placeholderData: completePage,
    ...pollOptions(!upgrading && !paused, filtered ? 15_000 : false),
  });
  const list = filtered ? inventory : paged;
  const deployments = list.data?.deployments ?? [];
  const statusQueries = useQueries({
    queries: deployments.map((d) => ({
      queryKey: ["status", d.namespace, d.release],
      queryFn: () => api.status(d.namespace, d.release),
      ...pollOptions(!upgrading && !paused, 15_000),
    })),
  });
  const statusByKey = new Map(
    deployments.map((d, i) => [`${d.namespace}/${d.release}`, statusQueries[i]?.data]),
  );
  const rowLiveState = (d: Deployment): { state: State; live?: ReleaseStatus } => {
    const live = statusByKey.get(`${d.namespace}/${d.release}`);
    return { state: instanceRowState(d, live), live };
  };
  const rows: Row[] = deployments
    .filter((d) => (!namespace || d.namespace === namespace)
      && (!states.length || states.includes(rowLiveState(d).state.key))
      && (!ownership || (ownership === "fleet" ? Boolean(ownerships?.byRelease.get(`${d.namespace}/${d.release}`)?.length) : Boolean(ownerships?.complete && !ownerships.byRelease.has(`${d.namespace}/${d.release}`))))
      && (!needle || [d.release, d.model, d.route && `/${d.route}/`, ...(ownerships?.byRelease.get(`${d.namespace}/${d.release}`) ?? []).map(({ fleet }) => fleet.metadata.name)].some((v) => v?.toLowerCase().includes(needle))))
    .map((d) => ({ ...d, key: `${d.namespace}/${d.release}` }));

  const evaluateAction = useResourceActions("inference-service", rows.map((resource) => ({ resourceKey: resource.key, resource })));

  const namespaceData = filtered ? inventory.data : completePage ?? inventory.data;
  const namespaces = new Set(namespaceData?.deployments.map((d) => d.namespace));
  const namespaceError = loadNamespaces && !namespaceData ? inventory.error : null;
  if (namespace) namespaces.add(namespace);
  const visibleStates = states.includes("applied") ? LIST_STATES : FILTER_STATES;
  const stateOptions = visibleStates.map((value) => ({
    value,
    label: value === "other" ? t("list.otherStates") : t(`state.${value}`),
  }));
  const activeFilters = [
    { key: "q", label: t("list.search"), display: search.trim() },
    { key: "namespace", label: t("list.columns.namespace"), display: namespace },
    { key: "ownership", label: t("list.ownership"), display: ownership ? t(ownership === "fleet" ? "list.ownershipFleet" : "list.ownershipStandalone") : "" },
    { key: "state", label: t("list.columns.state"), display: stateOptions.filter((o) => states.includes(o.value)).map((o) => o.label).join(", ") },
  ].filter((f) => f.display);

  const open = (d: Deployment) => navigate(p(detailPath(d.release, d.namespace)), { state: { fromList: true } });

  const columns: ResourceColumn<Row>[] = [
    {
      key: "release",
      title: t("list.columns.name"),
      width: 176,
      fixed: "left",
      hideable: false,
      render: (d) => (
        <div className="min-w-0">
          <ResourceNameCell name={
            <Link state={{ fromList: true }} to={p(detailPath(d.release, d.namespace))} title={d.release} className="block truncate rounded text-primary hover:bg-foreground/[0.06]">
              {d.release}
            </Link>
          } />
          {d.editedInPlace && <div className="truncate text-xs text-muted-foreground">{t("list.editedInPlace")}</div>}
          <ResourceExtensionSurface
            resourceType="inference-service"
            resourceKey={`${d.namespace}/${d.release}`}
            resource={d}
            placement="collection.row"
            fallback={<ServiceRelationshipBadge service={d} compact />}
          />
        </div>
      ),
    },
    {
      key: "fleet", title: t("list.columns.fleet"), width: 164,
      render: (d) => {
        const members = ownerships?.byRelease.get(`${d.namespace}/${d.release}`) ?? [];
        return members.length ? <div className="space-y-1">{members.map(({ fleet, member, tier }) =>
          <div key={`${fleet.metadata.namespace}/${fleet.metadata.name}/${member}`}>
            <Link onClick={(event) => event.stopPropagation()} className="text-primary hover:underline" to={`/inference-fleets/${encodeURIComponent(fleet.metadata.name)}/details?${new URLSearchParams({ namespace: fleet.metadata.namespace })}`}>{fleet.metadata.name}</Link>
            {tier !== undefined && <span className="ml-1 text-xs text-muted-foreground">{tier === 0 ? t("list.primaryMember") : t("list.overflowMember", { index: tier })}</span>}
          </div>,
        )}</div> : <span className="text-muted-foreground">{t(ownerships?.complete ? "list.ownershipStandalone" : "list.ownershipUnknown")}</span>;
      },
    },
    {
      key: "state",
      title: t("list.columns.state"),
      width: 104,
      render: (d) => {
        const { state, live } = rowLiveState(d);
        const suffix = live && live.total > 0 && (state.key === "serving" || state.key === "loading" || state.key === "stalled")
          ? `${live.ready}/${live.total}`
          : undefined;
        return <StatusDot state={state} suffix={suffix} />;
      },
    },
    {
      key: "model",
      title: t("list.columns.model"),
      render: (d) => d.model ? (
        <div title={modelLine(d)}>
          <div className="truncate">{d.model}</div>
          <div className="truncate text-xs text-muted-foreground">{[d.version && `v${d.version}`, d.variant].filter(Boolean).join(" · ")}</div>
        </div>
      ) : t("list.untracked"),
    },
    { key: "namespace", title: t("list.columns.namespace"), width: 128 },
    {
      key: "route",
      title: t("list.columns.route"),
      width: 132,
      render: (d) => (d.route ? <ValueText value={`/${d.route}/`} mono truncate valueClassName="text-xs" /> : <span className="text-muted-foreground">-</span>),
    },
    {
      key: "chart",
      title: t("list.columns.chart"),
      width: 132,
      render: (d) => (
        <span className="text-sm">
          {d.chart || "-"}
          {d.revision !== undefined && <span className="ml-1 text-xs tabular-nums text-muted-foreground">r{d.revision}</span>}
        </span>
      ),
    },
    { key: "revision", title: t("list.columns.revision"), width: 56, render: (d) => <span className="tabular-nums">{d.revision ?? "-"}</span> },
    {
      key: "updated",
      title: t("list.columns.updated"),
      width: 148,
      render: (d) => <span className="tabular-nums">{d.updated ? formatDateTime(d.updated) : "-"}</span>,
    },
    {
      key: "drift",
      title: t("list.columns.catalog"),
      width: 92,
      render: (d) =>
        d.drift ? (
          <Tooltip>
            <TooltipTrigger render={<span />}>
              <Badge variant="warning">{t("list.behind")}</Badge>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm">{d.drift}</TooltipContent>
          </Tooltip>
        ) : (
          <span className="text-muted-foreground">-</span>
        ),
    },
  ];

  const writeBlocked = (d: Deployment, untracked = false, adaptive = false): boolean | string => {
    const action = adaptive ? "upgrade" : "uninstall";
    const extensionBlocked = evaluateAction(`${d.namespace}/${d.release}`, d, action);
    if (extensionBlocked) return extensionBlocked;
    const members = ownerships?.byRelease.get(`${d.namespace}/${d.release}`);
    if (action === "uninstall" && members?.length) {
      return t("uninstall.fleetMember", { names: members.map(({ fleet }) => fleet.metadata.name).join(", ") });
    }
    const rel = serviceRelationship(d);
    if (rel.owned) return t("disabled.serviceManaged");
    if (action === "uninstall" && rel.uninstallLocked) return t("disabled.serviceAssigned");
    if (rel.assignmentLocked && !(adaptive && rel.adaptiveOnly)) return t("disabled.serviceAssigned");
    return readOnly ? t("disabled.readOnly") : isUninstalling(d) ? t("disabled.uninstalling") : untracked && d.external ? t("disabled.external") : untracked && !d.model ? t("disabled.untracked") : false;
  };

  const rowActions: ResourceRowAction<Row>[] = [
    { key: "detail", label: t("actions.detail"), onClick: open },
    { key: "upgrade", label: t("actions.upgrade"), onClick: (d) => setUpgrading({ kind: "upgrade", namespace: d.namespace, release: d.release }), disabled: (d) => writeBlocked(d, true, true) },
    { key: "versions", label: t("actions.versions"), onClick: (d) => navigate(p(detailPath(d.release, d.namespace, "versions")), { state: { fromList: true } }) },
    {
      key: "uninstall",
      label: t("actions.uninstall"),
      danger: true,
      onClick: (d) => setUninstalling({ namespace: d.namespace, release: d.release }),
      disabled: (d) => writeBlocked(d),
    },
  ];

  const deploy = (
    <Button disabled={!canCreate} onClick={() => navigate(FLEET_CREATE_PATH, { state: { from: INSTANCES_TAB_PATH, originState: { ...location.state, listEntry: location.state?.listEntry ?? location.key } } })}>
      {t("list.createFleet")}
    </Button>
  );

  return (
    <div className="flex h-full flex-col bg-surface-page">
      {!embedded && <PageBanner title={t("list.title")} description={t("list.description")} />}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
        <ResourceTable<Row>
          height="fill"
          toolbarLayout="inline"
          unpinBelow={640}
          mode={filtered ? "static" : "remote"}
          filters={
            <>
              <Input type="search" placeholder={t("list.instanceSearch")} value={search} onChange={(e) => setFilters({ q: e.target.value })} />
              <span className="inline-flex" onFocusCapture={() => setLoadNamespaces(true)} onPointerDownCapture={() => setLoadNamespaces(true)}>
                <FilterSelect
                  title={t("list.columns.namespace")}
                  searchable
                  openWhileLoading
                  options={[...namespaces].sort().map((value) => ({ value, label: value }))}
                  value={namespace}
                  onValueChange={(value) => setFilters({ namespace: value })}
                  loading={loadNamespaces && !namespaces.size && inventory.isFetching}
                />
              </span>
              <FilterSelect title={t("list.ownership")} value={ownership} options={[{ value: "fleet", label: t("list.ownershipFleet") }, { value: "standalone", label: t("list.ownershipStandalone") }]} onValueChange={(value) => setFilters({ ownership: value })} />
              <FilterSelect title={t("list.columns.state")} multiple values={states} options={stateOptions} onValuesChange={(value) => setFilters({ state: value })} />
            </>
          }
          activeFilters={activeFilters}
          onClearFilters={() => setFilters({ q: "", namespace: "", state: [], ownership: "" })}
          data={rows}
          loading={list.isFetching}
          error={list.error ?? namespaceError}
          onRetry={() => void (namespaceError ? inventory : list).refetch()}
          rowKey="key"
          onRowClick={open}
          columns={columns}
          columnVisibility={view.columns}
          onColumnVisibilityChange={(columns) => setView((current) => ({ ...current, columns }))}
          page={filtered ? Math.min(page, Math.max(1, Math.ceil(rows.length / pageSize))) : page}
          pageSize={pageSize}
          total={filtered ? rows.length : list.data?.summary.total ?? 0}
          pageSizeOptions={PAGE_SIZES}
          onPageChange={setPage}
          onPageSizeChange={(n) => {
            setView((current) => ({ ...current, pageSize: n, page: 1 }));
          }}
          showRefresh
          onRefresh={() => {
            void qc.invalidateQueries({ queryKey: ["deployments"] });
            void qc.invalidateQueries({ queryKey: ["status"] });
            void qc.invalidateQueries({ queryKey: ["inference-fleet-membership"] });
            onRefreshMembership?.();
          }}
          rowActions={rowActions}
          toolbarLeft={deploy}
          emptyTitle={t("list.empty")}
          emptyAction={deploy}
        />
      </div>
      <UninstallDialog target={uninstalling} onClose={() => setUninstalling(null)} />
      <DeploySheet target={upgrading} onClose={() => setUpgrading(null)} />
    </div>
  );
}
