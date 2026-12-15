import { TuningBadge } from "./TuningBadge";
import { useEffect, useMemo, useState } from "react";
import { CircleHelp, Code2, ExternalLink, FlaskConical, Layers, MoreHorizontal, Plus, Power, Search, Trash2 } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  FilterSelect,
  Input,
  PageBanner,
  ResourceTable,
  useListState,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  type ResourceColumn,
  type RowAction,
  type StatusVariant,
} from "@modelsphere/ui";
import { type Fleet, type FleetApi, type ReleaseReference } from "./api";
import { FleetShutdownDialog, shutdownStatus } from "./FleetShutdownDialog";
import { fleetOperationMessage } from "./fleetOperationMessage";
import { FleetDeletionDialog, deletionStatus } from "./FleetDeletionDialog";
import { fleetOperationActive } from "./useFleetOperation";
import { FleetStartupDialog, startupStatus } from "./FleetStartupDialog";
import { fleetModelKey, fleetServiceName, loadFleetModels, loadMemberServices, memberHealth, memberRecipePath, type FleetModels, type MemberService } from "./memberServices";
import { FleetInvocationSheet } from "./FleetInvocationSheet";
import type { InvocationScope } from "./modelAccess";
import { useMemberTableLayout } from "./useMemberTableLayout";
import { FleetHardwareProvider, HardwareTag, hardwareFleetKey, useFleetHardware } from "./FleetHardware";
import { FleetStatusIndicator, FleetStatusLocale, FleetStatusText } from "./FleetStatus";
import {
  buildStatusFilterOptions,
  DEFAULT_FLEET_STATUS_FILTER,
  matchesStatusFilter,
  normalizeStatusFilter,
  statusFilterAfterCreate,
  type FleetStatusFilterValue,
} from "./fleetStatusFilter";
import { localizeStatus } from "./statusLabels";
import { useContext } from "react";

interface FleetListProps {
  embedded?: boolean;
  fleets: Fleet[];
  loading: boolean;
  error: string;
  canCreate: boolean;
  onCreate: () => void;
  shutdownApi?: FleetApi;
  canShutdown?: boolean;
  canDelete?: boolean;
  shutdownUnavailable?: boolean;
  onRefresh?: () => void;
  memberApi?: FleetApi;
  memberServicePath?: (member: ReleaseReference) => string;
  playgroundPath?: (modelName: string) => string;
  invocation?: InvocationScope;
  fleetDetailPath: (fleet: Fleet) => string;
}

type FleetRow = Fleet & { key: string; detailPath: string; models?: FleetModels; modelsLoading: boolean };

interface DisplayStatus {
  label: string;
  variant: StatusVariant;
  animated?: boolean;
  stage?: string;
  reason?: string;
  message?: string;
}

const waiting: DisplayStatus = { label: "发布中", variant: "info", animated: true };
const formatNumber = new Intl.NumberFormat("zh-CN");

function numberText(value?: number) {
  return value === undefined ? "—" : formatNumber.format(value);
}

function currentCondition(fleet: Fleet, type: string) {
  return fleet.status?.conditions?.find((condition) =>
    condition.type === type && (condition.observedGeneration ?? fleet.status?.observedGeneration) === fleet.metadata.generation,
  );
}

export function gatewayWithdrawn(fleet: Fleet) {
  const gateway = currentCondition(fleet, "GatewaySynced");
  return gateway?.status === "True" && gateway.reason === "AllMembersDisabled";
}

export function publishedStatus(fleet: Fleet): DisplayStatus {
  if (fleet.deletion) return deletionStatus(fleet.deletion);
  if (fleet.startup && fleet.startup.phase !== "completed") return startupStatus(fleet.startup);
  if (fleet.shutdown && fleet.startup?.phase !== "completed") return shutdownStatus(fleet.shutdown);
  const gateway = currentCondition(fleet, "GatewaySynced");
  const ready = currentCondition(fleet, "Ready");
  const policy = currentCondition(fleet, "PolicyApplied");

  if (gateway?.status === "False") {
    return { label: "同步失败", variant: "error", reason: gateway.reason, message: fleetOperationMessage(gateway.message) };
  }
  if (gateway?.status !== "True") {
    return fleet.spec.members.length > 0 && fleet.spec.members.every(({ disabled }) => disabled)
      ? { label: "服务关闭中", variant: "info", animated: true }
      : waiting;
  }
  if (gateway.reason === "AllMembersDisabled") return { label: "服务已关闭", variant: "default" };
  if (policy?.status === "False") {
    return { label: "流量异常", variant: "warning", reason: policy.reason, message: fleetOperationMessage(policy.message) };
  }
  if (ready?.status === "True") return { label: "已就绪", variant: "success" };
  return { label: "待就绪", variant: "info", animated: true, message: fleetOperationMessage(ready?.message) };
}

function statusIndicator(status: DisplayStatus) {
  return <FleetStatusIndicator label={status.label} variant={status.variant} animated={status.animated} size="sm" />;
}

function MemberTable({ fleet, memberApi, memberServicePath }:
  Pick<FleetListProps, "memberApi" | "memberServicePath"> & { fleet: Fleet }) {
  const byName = new Map(fleet.status?.members?.map((member) => [member.name, member]));
  const [fleetSnapshot] = useState(() => fleet);
  const [services, setServices] = useState<Map<string, MemberService>>();
  const { rootRef, layout } = useMemberTableLayout();
  const { active, setActive, scrollingFromTag } = useFleetHardware();
  const fleetKey = hardwareFleetKey(fleet);
  const memberColumns = (layout?.columns ?? []).flatMap(({ key }) => {
    if (key === "readyReplicas" && layout?.columns.some((column) => column.key === "memberCount")) return [];
    return [{ key, span: key === "memberCount" && layout?.columns.some((column) => column.key === "readyReplicas") ? 2 : 1 }];
  });
  const labels: Record<string, string> = {
    serviceName: "推理实例", status: "推理实例健康", modelName: "配方", hardware: "硬件",
    memberCount: "就绪 / 总推理实例", readyReplicas: "就绪 / 总推理实例", capacity: "实际权重",
  };

  useEffect(() => {
    if (active?.fleet !== fleetKey || active.member || !layout) return;
    const root = rootRef.current;
    const table = root?.closest("table");
    const scroll = table?.parentElement;
    if (!root || !table || !scroll) return;
    const matches = [...root.querySelectorAll<HTMLTableRowElement>("tr[data-hardware-model]")]
      .filter((row) => row.dataset.hardwareModel === active.model);
    const viewport = scroll.getBoundingClientRect();
    const top = Math.max(viewport.top, table.tHead?.getBoundingClientRect().bottom ?? viewport.top);
    if (matches.some((row) => {
      const rect = row.getBoundingClientRect();
      return rect.top >= top && rect.bottom <= viewport.bottom;
    })) return;
    const rect = matches[0]?.getBoundingClientRect();
    if (!rect) return;
    const delta = rect.top < top ? rect.top - top : rect.bottom - viewport.bottom;
    // Scrolling can move another row under a stationary pointer.
    scrollingFromTag.current = true;
    scroll.scrollBy({ top: delta, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [active, fleetKey, layout, rootRef, scrollingFromTag]);

  useEffect(() => {
    if (!memberApi) return;
    const request = new AbortController();
    void loadMemberServices(memberApi, fleetSnapshot, request.signal).then((result) => {
      if (!request.signal.aborted) setServices(result);
    }, () => {
      if (!request.signal.aborted) setServices(new Map());
    });
    return () => request.abort();
  }, [memberApi, fleetSnapshot]);

  return (
    <div ref={rootRef} className="fleet:p-3">
      <div className="fleet:overflow-hidden">
        <table aria-label={`${fleet.metadata.name} 的推理服务`} className="fleet:table-fixed fleet:text-sm"
          style={{ width: layout?.width || "100%", transform: `translateX(${layout?.offset || 0}px)` }}>
          <colgroup>{layout?.columns.map(({ key, width }) => <col key={key} style={{ width }} />)}</colgroup>
          <TableHeader>
            <TableRow>
              {memberColumns.map(({ key, span }) => <TableHead key={key} colSpan={span} aria-hidden={!labels[key] || undefined}
                className={`fleet:h-auto fleet:py-1 ${["memberCount", "readyReplicas", "capacity"].includes(key) ? "fleet:text-right" : ""}`}>{labels[key]}</TableHead>)}
            </TableRow>
          </TableHeader>
          <TableBody>
            {fleet.spec.members.map((member) => {
              const live = byName.get(member.name);
              const service = services?.get(member.name);
              const recipe = service?.recipe;
              const cards = recipe?.totalGpus ?? (recipe?.gpusPerNode && recipe.nodes ? recipe.gpusPerNode * recipe.nodes : undefined);
              const highlighted = active?.fleet === fleetKey && active.model === member.hardware.model && (!active.member || active.member === member.name);
              const highlightMember = () => setActive((current) => current?.fleet === fleetKey && current.member === member.name ? current : { fleet: fleetKey, model: member.hardware.model, member: member.name });
              return (
                <TableRow key={member.name} data-hardware-model={member.hardware.model} data-highlighted={highlighted || undefined}
                  className="fleet:data-[highlighted]:bg-[color-mix(in_oklab,var(--primary)_6%,var(--card))] fleet:data-[highlighted]:hover:bg-[color-mix(in_oklab,var(--primary)_10%,var(--card))]"
                  onMouseEnter={() => { if (!scrollingFromTag.current) highlightMember(); }}
                  onMouseMove={(event) => { if (event.movementX || event.movementY) { scrollingFromTag.current = false; highlightMember(); } }}
                  onMouseLeave={() => setActive((current) => current?.fleet === fleetKey && current.member === member.name ? null : current)}
                  onFocusCapture={() => { scrollingFromTag.current = false; highlightMember(); }}
                  onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setActive(null); }}>
                  {memberColumns.map(({ key, span }) => <TableCell key={key} colSpan={span}
                    aria-hidden={!labels[key] || undefined}
                    className={`fleet:py-1.5 ${["memberCount", "readyReplicas", "capacity"].includes(key) ? "fleet:text-right fleet:tabular-nums" : "fleet:whitespace-normal"}`}>
                  {key === "hardware" ? (
                    <div className="fleet:flex fleet:min-w-0 fleet:whitespace-normal">
                      <HardwareTag fleet={fleet} model={member.hardware.model} cards={cards} />
                    </div>
                  ) : key === "serviceName" ? (
                    service ? (
                      <div className="fleet:min-w-0">
                        <Tooltip>
                          <TooltipTrigger render={memberServicePath ? (
                            <Link className="fleet:block fleet:max-w-full fleet:truncate fleet:font-medium fleet:text-primary fleet:underline-offset-4 fleet:hover:underline" state={{ fromList: true }} to={memberServicePath(service)} />
                          ) : <span className="fleet:block fleet:max-w-full fleet:truncate fleet:font-medium" />}>
                            {service.release}
                          </TooltipTrigger>
                          <TooltipContent className="fleet:[overflow-wrap:anywhere]">{service.release}</TooltipContent>
                        </Tooltip>
                      </div>
                    ) : (
                      <span className="fleet:text-xs fleet:text-muted-foreground">
                        {memberApi && !services ? "正在查找推理实例…" : "暂无法关联推理实例"}
                      </span>
                    )
                  ) : key === "modelName" ? (
                    recipe ? (
                      <div className="fleet:space-y-0.5">
                        <div className="fleet:flex fleet:min-w-0 fleet:items-center fleet:gap-1">
                          <Link state={{ fromList: true }} to={memberRecipePath(recipe)} title={recipe.modelLabel || recipe.model}
                            className="fleet:min-w-0 fleet:truncate fleet:font-medium fleet:text-primary fleet:underline-offset-4 fleet:hover:underline">
                            {recipe.modelLabel || recipe.model}
                          </Link>
                          {(recipe.optimized || recipe.uplift !== undefined) && (
                            <TuningBadge uplift={recipe.uplift} className="fleet:h-4 fleet:px-1 fleet:text-[10px] fleet:leading-none" />
                          )}
                        </div>
                        <div className="fleet:text-xs fleet:text-muted-foreground">
                          {recipe.pd
                            ? <>{recipe.pd.colocate ? "同机 PD" : "PD 分离"} ({recipe.pd.prefillReplicas}P+{recipe.pd.decodeReplicas}D) · <strong className="fleet:font-semibold fleet:tabular-nums fleet:text-foreground">{recipe.pd.totalNodes}</strong> 节点 · <strong className="fleet:font-semibold fleet:tabular-nums fleet:text-foreground">{recipe.pd.totalGpus}</strong> 卡</>
                            : cards ? <><strong className="fleet:font-semibold fleet:tabular-nums fleet:text-foreground">{recipe.nodes}</strong> 节点 × <strong className="fleet:font-semibold fleet:tabular-nums fleet:text-foreground">{recipe.gpusPerNode}</strong> 卡</> : "节点信息未知"}
                        </div>
                      </div>
                    ) : <span className="fleet:text-xs fleet:text-muted-foreground">{memberApi && !services ? "读取配方中…" : "暂无配方信息"}</span>
                  ) : key === "status" ? statusIndicator(memberHealth(service?.status, Boolean(memberApi && !services)))
                    : key === "memberCount" || key === "readyReplicas" ? <>{numberText(service?.status?.warning ? undefined : service?.status?.ready)} / {numberText(service?.status?.warning ? undefined : service?.status?.total)}</>
                    : key === "capacity" ? numberText(live?.effectiveWeight) : null}
                  </TableCell>)}
                </TableRow>
              );
            })}
          </TableBody>
        </table>
      </div>
    </div>
  );
}

function FleetActions({ fleet, actions, playgroundUrl }: { fleet: FleetRow; actions: RowAction<FleetRow>[]; playgroundUrl?: string }) {
  const navigate = useNavigate();
  const openDetail = () => navigate(fleet.detailPath, { state: { fromList: true } });
  return <div className="fleet:flex fleet:items-center fleet:justify-center" onClick={(event) => event.stopPropagation()}>
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon-sm" aria-label={`更多操作 ${fleetServiceName(fleet)}`}>
            <MoreHorizontal className="fleet:size-4" aria-hidden />
          </Button>
        }
      />
      <DropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
        <DropdownMenuItem onClick={openDetail}>
          <ExternalLink className="fleet:size-3.5" aria-hidden />查看详情
        </DropdownMenuItem>
        {playgroundUrl && (
          <DropdownMenuItem onClick={() => navigate(playgroundUrl)}>
            <FlaskConical className="fleet:size-3.5" aria-hidden />打开实验场
          </DropdownMenuItem>
        )}
        {actions.map((action) => <DropdownMenuItem key={action.key} variant={action.danger ? "destructive" : undefined}
          onClick={() => action.onClick(fleet)}>{action.icon}{action.label}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

type FleetColumn = ResourceColumn<FleetRow> & { title: string; titleHelp?: string };

const columns: FleetColumn[] = [
  {
    key: "serviceName",
    title: "服务名称",
    width: 190,
    hideable: false,
    sortable: true,
    sortComparator: (left, right) => fleetServiceName(left).localeCompare(fleetServiceName(right), "zh-CN"),
    render: (fleet) => (
      <Link state={{ fromList: true }} to={fleet.detailPath} title={fleetServiceName(fleet)}
        className="fleet:block fleet:w-fit fleet:max-w-full fleet:truncate fleet:font-medium fleet:text-primary fleet:underline-offset-4 fleet:hover:underline fleet:focus-visible:underline">
        {fleetServiceName(fleet)}
      </Link>
    ),
  },
  {
    key: "status",
    title: "状态",
    width: 126,
    render: (fleet) => {
      const status = publishedStatus(fleet);
      return <div className="fleet:space-y-1">
        {statusIndicator(status)}
        {status.stage && <p className="fleet:break-words fleet:pl-4 fleet:text-xs fleet:text-muted-foreground"><FleetStatusText label={status.stage} /></p>}
      </div>;
    },
  },
  {
    key: "modelName",
    title: "模型",
    width: 180,
    sortable: true,
    sortComparator: (left, right) => (left.models?.names.join(" ") || "").localeCompare(right.models?.names.join(" ") || "", "zh-CN"),
    render: (fleet) => fleet.models?.names.length ? (
      <div className="fleet:space-y-0.5">
        {fleet.models.names.map((name) => <div key={name} className="fleet:truncate" title={name}>{name}</div>)}
        {fleet.models.incomplete && <span className="fleet:text-xs fleet:text-muted-foreground">部分未知</span>}
      </div>
    ) : <span className="fleet:text-muted-foreground">{fleet.modelsLoading ? "读取中…" : "—"}</span>,
  },
  {
    key: "hardware",
    title: "硬件",
    width: 240,
    render: (fleet) => {
      const hardware = [...new Set(fleet.spec.members.map((member) => member.hardware.model))];
      if (!hardware.length) return <span className="fleet:text-muted-foreground">—</span>;
      return (
        <div className="fleet:flex fleet:min-w-0 fleet:flex-col fleet:items-start fleet:gap-1 fleet:whitespace-normal">
          {hardware.map((model) => <HardwareTag key={model} fleet={fleet} model={model} interactive />)}
        </div>
      );
    },
  },
  {
    key: "memberCount",
    title: "推理服务",
    width: 76,
    align: "right",
    render: ({ spec }) => <span className="fleet:tabular-nums">{numberText(spec.members.length)}</span>,
  },
  {
    key: "readyReplicas",
    title: "就绪副本",
    width: 90,
    align: "right",
    render: ({ status }) => <span className="fleet:tabular-nums">{numberText(status?.totalCapacity?.readyReplicas)}</span>,
  },
  {
    key: "capacity",
    title: "并发容量",
    titleHelp: "所有就绪成员的最大并发请求数之和。",
    width: 108,
    align: "right",
    render: ({ status }) => <span className="fleet:tabular-nums">{numberText(status?.totalCapacity?.maxConcurrency)}</span>,
  },
];

export function FleetList({
  embedded = false, fleets, loading, error, canCreate, onCreate, shutdownApi, canShutdown = false, canDelete = false, shutdownUnavailable, onRefresh, memberApi, memberServicePath, playgroundPath, fleetDetailPath, invocation,
}: FleetListProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const locale = useContext(FleetStatusLocale);
  const afterCreate = Boolean((location.state as { afterCreate?: boolean } | null)?.afterCreate);
  const [view, setView] = useListState("inference-fleets.list", location.state?.listEntry ?? location.key, {
    search: "",
    statusFilter: DEFAULT_FLEET_STATUS_FILTER as FleetStatusFilterValue,
    hardwareFilter: "",
    page: 1,
    pageSize: 10,
    columns: {} as Record<string, boolean>,
    expanded: [] as string[],
    sort: null as { key: string; order: "asc" | "desc" } | null,
  });
  const { search, hardwareFilter } = view;
  const statusFilter = normalizeStatusFilter(
    "statusFilter" in view ? view.statusFilter : (view as { statusFilters?: unknown }).statusFilters,
  );
  const setSearch = (search: string) => setView((current) => ({ ...current, search, page: 1 }));
  const setStatusFilter = (next: string) => {
    setView((current) => ({
      ...current,
      statusFilter: normalizeStatusFilter(next || DEFAULT_FLEET_STATUS_FILTER),
      page: 1,
    }));
  };
  const setHardwareFilter = (hardwareFilter: string) => setView((current) => ({ ...current, hardwareFilter, page: 1 }));

  useEffect(() => {
    if (!afterCreate) return;
    setView((current) => {
      const currentStatus = normalizeStatusFilter(
        "statusFilter" in current ? current.statusFilter : (current as { statusFilters?: unknown }).statusFilters,
      );
      return {
        ...current,
        search: "",
        hardwareFilter: "",
        statusFilter: statusFilterAfterCreate(currentStatus),
        page: 1,
      };
    });
    const nextState = { ...(location.state as Record<string, unknown> | null) };
    delete nextState.afterCreate;
    navigate(`${location.pathname}${location.search}`, {
      replace: true,
      state: Object.keys(nextState).length ? nextState : null,
    });
  }, [afterCreate, location.pathname, location.search, location.state, navigate, setView]);
  const [modelReload, setModelReload] = useState(0);
  const [modelInfo, setModelInfo] = useState<{ api: FleetApi; entries: Map<string, FleetModels> }>();
  const modelLookupKey = JSON.stringify(fleets.map(fleetModelKey));

  useEffect(() => {
    if (!memberApi) return;
    const request = new AbortController();
    setModelInfo({ api: memberApi, entries: new Map() });
    void loadFleetModels(memberApi, fleets, request.signal, (key, models) => {
      if (!request.signal.aborted) setModelInfo((current) => ({
        api: memberApi, entries: new Map(current?.entries).set(key, models),
      }));
    }).catch(() => {
      if (!request.signal.aborted) setModelInfo((current) => {
        const entries = new Map(current?.entries);
        for (const fleet of fleets) if (!entries.has(fleetModelKey(fleet))) entries.set(fleetModelKey(fleet), { names: [], incomplete: true });
        return { api: memberApi, entries };
      });
    });
    return () => request.abort();
  }, [memberApi, modelLookupKey, modelReload]);
  const [invocationFleet, setInvocationFleet] = useState<FleetRow | null>(null);
  const selectedFleet = invocationFleet && (fleets.find(({ metadata }) => metadata.uid === invocationFleet.metadata.uid) ?? invocationFleet);
  const [powerAction, setPowerAction] = useState<{ action: "shutdown" | "startup" | "deletion"; fleet: FleetRow } | null>(null);
  const powerFleet = powerAction && (fleets.find(({ metadata }) => metadata.uid === powerAction.fleet.metadata.uid) ?? powerAction.fleet);
  const needle = search.trim().toLowerCase();
  const hardwareOptions = useMemo(
    () => [...new Set(fleets.flatMap((fleet) => fleet.spec.members.map((member) => member.hardware.model)).filter(Boolean))].sort(),
    [fleets],
  );
  const allRows: FleetRow[] = fleets.map((fleet) => {
    const models = modelInfo?.api === memberApi ? modelInfo?.entries.get(fleetModelKey(fleet)) : undefined;
    return { ...fleet, key: `${fleet.metadata.namespace}/${fleet.metadata.name}`, detailPath: fleetDetailPath(fleet), models, modelsLoading: !!memberApi && !models };
  });
  const liveStatuses = useMemo(() => allRows.map((fleet) => publishedStatus(fleet)), [allRows]);
  const statusFilterOptions = useMemo(
    () => buildStatusFilterOptions(liveStatuses, (label) => localizeStatus(label, locale)),
    [liveStatuses, locale],
  );
  const statusRows: FleetRow[] = allRows.filter((fleet) => matchesStatusFilter(publishedStatus(fleet).label, statusFilter));
  const rows: FleetRow[] = statusRows.filter((fleet) => {
    const hardwareOk = !hardwareFilter || fleet.spec.members.some((member) => member.hardware.model === hardwareFilter);
    const searchOk = !needle || [
      fleet.key,
      fleet.spec.modelName ?? "",
      ...fleet.models?.names ?? [],
      ...fleet.spec.members.flatMap((member) => [member.name, member.hardware.model, member.hardware.vendor]),
    ].some((value) => value.toLowerCase().includes(needle));
    return hardwareOk && searchOk;
  });
  const hasFilters = Boolean(needle || hardwareFilter || statusFilter !== DEFAULT_FLEET_STATUS_FILTER);
  const clearFilters = () => setView((current) => ({
    ...current,
    search: "",
    hardwareFilter: "",
    statusFilter: DEFAULT_FLEET_STATUS_FILTER,
    page: 1,
  }));
  const handleRefresh = onRefresh ? () => { setModelReload((value) => value + 1); onRefresh(); } : undefined;
  const playgroundUrlFor = (fleet: Fleet) => {
    if (!playgroundPath) return undefined;
    const status = publishedStatus(fleet);
    if (status.variant === "default" || fleet.deletion) return undefined;
    return playgroundPath(fleetServiceName(fleet));
  };

  const rowActions = (fleet: FleetRow): RowAction<FleetRow>[] => {
    const invocationActions: RowAction<FleetRow>[] = [{
      key: "invocation", label: "调用示例",
      icon: <Code2 className="fleet:size-3.5" aria-hidden />,
      onClick: () => setInvocationFleet(fleet),
    }];
    if (!shutdownApi) return invocationActions;
    const powerInProgress = [fleet.startup, fleet.shutdown].some((op) => op && fleetOperationActive(op));
    const allowNewDeletion = canDelete && !powerInProgress && !!fleet.creation?.request.members.length;
    const deletion: RowAction<FleetRow>[] = fleet.deletion || allowNewDeletion ? [{
      key: "deletion", label: fleet.deletion ? (fleet.deletion.phase === "blocked" ? "删除受阻" : "查看删除进度") : "删除",
      icon: <Trash2 className="fleet:size-3.5" aria-hidden />, danger: true,
      onClick: () => setPowerAction({ action: "deletion", fleet }),
    }] : [];
    if (fleet.deletion) return [...invocationActions, ...deletion];
    const powerActions = (): RowAction<FleetRow>[] => {
      const startupPhase = fleet.startup?.phase;
      const phase = startupPhase === "completed" ? undefined : fleet.shutdown?.phase;
      const managed = !!fleet.creation?.request.members.length;
      const canSubmit = canShutdown && managed;
      const canStart = canSubmit && !shutdownUnavailable && fleet.startupAvailable === true;
      if (startupPhase && startupPhase !== "completed" || phase === "completed" && canStart) {
        return [{
          key: "startup",
          label: startupPhase === "blocked" ? (canStart ? "继续开机" : "查看失败原因") : startupPhase ? "查看开机进度" : "开机",
          icon: <Power className="fleet:size-3.5" aria-hidden />,
          onClick: () => setPowerAction({ action: "startup", fleet }),
        }];
      }
      if (phase === "completed") return [];
      if (!phase && !canSubmit && !(shutdownUnavailable && managed)) return [];
      const canContinue = canSubmit && !shutdownUnavailable && (phase === "blocked" || !phase && gatewayWithdrawn(fleet));
      return [{
        key: "shutdown",
        label: canContinue ? "继续关机" : phase === "blocked" ? "查看失败原因" : phase ? "查看关机进度" : canSubmit ? "关机" : "关机不可用",
        icon: <Power className="fleet:size-3.5" aria-hidden />,
        danger: canSubmit && (!phase || canContinue),
        onClick: () => setPowerAction({ action: "shutdown", fleet }),
      }];
    };
    return [...invocationActions, ...powerActions(), ...deletion];

  };
  const actionsColumn: FleetColumn = {
    key: "actions", title: "操作", width: 72, align: "center", fixed: "right", hideable: false,
    render: (fleet) => <FleetActions fleet={fleet} actions={rowActions(fleet)} playgroundUrl={playgroundUrlFor(fleet)} />,
  };
  const tableColumns = [...columns, actionsColumn].map(({ title, titleHelp, ...column }) => ({
    ...column,
    visibilityLabel: title,
    title: <span data-fleet-column={column.key} className={titleHelp ? "fleet:inline-flex fleet:items-center fleet:gap-1" : undefined}>
      {title}
      {titleHelp && <Tooltip>
        <TooltipTrigger render={<button type="button" aria-label={`${title}说明`} className="fleet:inline-flex fleet:text-muted-foreground" />}>
          <CircleHelp className="fleet:size-3.5" aria-hidden />
        </TooltipTrigger>
        <TooltipContent>{titleHelp}</TooltipContent>
      </Tooltip>}
    </span>,
  }));

  const statusOptionByValue = useMemo(
    () => new Map(statusFilterOptions.map((option) => [option.value, option])),
    [statusFilterOptions],
  );

  const filterControls = (
    <>
      <div className="fleet:relative">
        <Search aria-hidden="true" className="fleet:pointer-events-none fleet:absolute fleet:left-2.5 fleet:top-1/2 fleet:size-4 fleet:-translate-y-1/2 fleet:text-muted-foreground" />
        <Input
          type="search"
          className="fleet:w-64 fleet:pl-8"
          aria-label="搜索模型服务"
          placeholder="搜索模型、服务名称或硬件"
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
        />
      </div>
      <FilterSelect
        title="状态"
        clearable={statusFilter !== DEFAULT_FLEET_STATUS_FILTER}
        options={statusFilterOptions}
        value={statusFilter}
        onValueChange={setStatusFilter}
        renderValue={(option) => option.value === "all"
          ? <span className="fleet:font-normal fleet:text-foreground/80">{option.label}</span>
          : <Badge variant="secondary" className="fleet:rounded-sm fleet:px-1.5">{option.label}</Badge>}
        renderOption={(option) => {
          const meta = statusOptionByValue.get(option.value as FleetStatusFilterValue);
          return (
            <span className="fleet:flex fleet:w-full fleet:items-center fleet:justify-between fleet:gap-3">
              {meta?.variant ? (
                <FleetStatusIndicator
                  label={meta.rawLabel}
                  variant={meta.variant}
                  size="sm"
                />
              ) : (
                <span>{option.label}</span>
              )}
              {option.description && (
                <span className="fleet:text-xs fleet:tabular-nums fleet:text-muted-foreground">{option.description}</span>
              )}
            </span>
          );
        }}
      />
      {hardwareOptions.length > 1 && (
        <FilterSelect
          title="硬件"
          options={hardwareOptions.map((value) => ({ value, label: value }))}
          value={hardwareFilter}
          onValueChange={setHardwareFilter}
        />
      )}
      {hasFilters && (
        <Button type="button" variant="ghost" size="sm" onClick={clearFilters}>
          清除筛选
        </Button>
      )}
    </>
  );

  return (
    <FleetHardwareProvider><div className="fleet:flex fleet:h-full fleet:min-h-0 fleet:flex-col fleet:bg-surface-page">
      {!embedded && <PageBanner title="部署管理" icon={<Layers className="fleet:size-5" />} />}
      <div className="fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col fleet:overflow-hidden fleet:p-4">
        {error && fleets.length > 0 && (
          <Alert variant="warning" className="fleet:mb-3">
            <AlertDescription>刷新失败，当前显示上次读取的数据。{error}</AlertDescription>
          </Alert>
        )}
        <ResourceTable
          data={rows}
          columns={tableColumns}
          page={Math.min(view.page, Math.max(1, Math.ceil(rows.length / view.pageSize)))}
          pageSize={view.pageSize}
          onPageChange={(page) => setView((current) => ({ ...current, page }))}
          onPageSizeChange={(pageSize) => setView((current) => ({ ...current, pageSize, page: 1 }))}
          columnVisibility={view.columns}
          onColumnVisibilityChange={(columns) => setView((current) => ({ ...current, columns }))}
          sort={view.sort}
          onSortChange={(sort) => setView((current) => ({ ...current, sort, page: 1 }))}
          rowKey="key"
          height="fill"
          toolbarLayout="inline"
          loading={loading}
          error={fleets.length ? null : error || null}
          onRetry={handleRefresh}
          showRefresh={!!handleRefresh}
          onRefresh={handleRefresh}
          expandable={{
            trigger: "hover",
            expandedKeys: view.expanded,
            onExpandedChange: (expanded) => setView((current) => ({ ...current, expanded })),
            rowExpandable: (fleet) => fleet.spec.members.length > 0,
            render: (fleet) => (
              <MemberTable
                key={JSON.stringify([
                  fleet.metadata.uid, fleet.metadata.generation, fleet.creation?.request.members,
                  fleet.status?.members?.map(({ name, path }) => [name, path]),
                ])}
                fleet={fleet}
                memberApi={memberApi}
                memberServicePath={memberServicePath}
              />
            ),
          }}
          filters={filterControls}
          toolbarLeft={
            <div className="fleet:flex fleet:items-center fleet:gap-2">
              <span className="fleet:text-xs fleet:text-muted-foreground">{`共 ${rows.length} 个服务`}</span>
              {canCreate && <Button onClick={onCreate}><Plus className="fleet:size-4" />创建模型服务</Button>}
            </div>
          }
          emptyTitle={hasFilters ? "未找到匹配的模型服务" : allRows.length > 0 ? "当前状态下暂无模型服务" : "暂无模型服务"}
          emptyAction={hasFilters ? (
            <Button variant="outline" onClick={clearFilters}>清除筛选</Button>
          ) : canCreate ? <Button onClick={onCreate}><Plus className="fleet:size-4" />创建模型服务</Button> : undefined}
        />
      </div>
      {selectedFleet && (
        <FleetInvocationSheet
          fleet={selectedFleet}
          scope={invocation}
          withdrawn={gatewayWithdrawn(selectedFleet)}
          ready={publishedStatus(selectedFleet).variant === "success"}
          playgroundUrl={playgroundUrlFor(selectedFleet)}
          detailPath={fleetDetailPath?.(selectedFleet)}
          onClose={() => setInvocationFleet(null)}
        />
      )}
      {shutdownApi && powerFleet && powerAction?.action === "deletion" && (
        <FleetDeletionDialog key={powerFleet.metadata.uid} fleet={powerFleet} api={shutdownApi}
          canDelete={canDelete} onClose={() => setPowerAction(null)} onRefresh={onRefresh} />
      )}
      {shutdownApi && powerFleet && powerAction?.action === "shutdown" && (
        <FleetShutdownDialog key={powerFleet.metadata.uid} fleet={powerFleet} api={shutdownApi}
          canShutdown={canShutdown && !!powerFleet.creation?.request.members.length}
          shutdownUnavailable={shutdownUnavailable}
          onClose={() => setPowerAction(null)} onRefresh={onRefresh} />
      )}
      {shutdownApi && powerFleet && powerAction?.action === "startup" && (
        <FleetStartupDialog key={powerFleet.metadata.uid} fleet={powerFleet} api={shutdownApi}
          canStart={canShutdown && !!powerFleet.creation?.request.members.length && !shutdownUnavailable && powerFleet.startupAvailable === true}
          onClose={() => setPowerAction(null)} onRefresh={onRefresh} />
      )}
    </div></FleetHardwareProvider>
  );
}
