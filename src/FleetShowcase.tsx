import { useContext, useEffect, useMemo, useState } from "react";
import { Box, Code2, FlaskConical, Layers, Plus, RefreshCw, Search } from "lucide-react";
import { useLocation, useNavigate } from "react-router";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  FilterSelect,
  Input,
  LoadingBlock,
  LoadingOverlay,
  PageBanner,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useListState,
} from "@modelsphere/ui";
import { formatApiError, type Fleet, type FleetApi, type FleetTarget } from "./api";
import { FleetInvocationSheet } from "./FleetInvocationSheet";
import { gatewayWithdrawn, publishedStatus } from "./FleetList";
import { FleetStatusIndicator, FleetStatusLocale, FleetStatusText } from "./FleetStatus";
import {
  buildShowcaseStatusFilterOptions,
  DEFAULT_SHOWCASE_STATUS_FILTER,
  matchesStatusFilter,
  normalizeShowcaseStatusFilter,
  type FleetStatusBucketValue,
} from "./fleetStatusFilter";
import { fleetModelKey, fleetServiceName, loadFleetModels, type FleetModels } from "./memberServices";
import { loadSingleBackend } from "./singleBackend";
import { localizeStatus } from "./statusLabels";
import { useFleetList, viewDenied } from "./useFleetList";

export interface FleetShowcaseProps {
  api: FleetApi;
  permissionsLoading?: boolean;
  canView: boolean;
  onCreate?: () => void;
  playgroundPath?: (modelName: string) => string;
  fleetDetailPath?: (fleet: Fleet) => string;
}

type ShowcaseRow = Fleet & { key: string; models?: FleetModels; modelsLoading: boolean };

const formatNumber = new Intl.NumberFormat("zh-CN");

function numberText(value?: number) {
  return value === undefined ? "—" : formatNumber.format(value);
}

function ShowcaseStatus({ fleet }: { fleet: Fleet }) {
  const status = publishedStatus(fleet);
  const indicator = (
    <FleetStatusIndicator
      label={status.label}
      variant={status.variant}
      animated={status.animated}
      size="sm"
    />
  );
  if (!status.message && !status.reason) return indicator;
  return (
    <Tooltip>
      <TooltipTrigger render={<span tabIndex={0} className="fleet:inline-flex" />}>{indicator}</TooltipTrigger>
      <TooltipContent className="fleet:max-w-xs fleet:whitespace-normal">
        {status.reason && <div className="fleet:font-medium">{status.reason}</div>}
        {status.message && <div>{status.message}</div>}
      </TooltipContent>
    </Tooltip>
  );
}

function FleetShowcaseCard({
  fleet,
  playgroundUrl,
  onInspect,
}: {
  fleet: ShowcaseRow;
  playgroundUrl?: string;
  onInspect: (fleet: ShowcaseRow) => void;
}) {
  const navigate = useNavigate();
  const serviceName = fleetServiceName(fleet);
  const status = publishedStatus(fleet);
  const hardware = [...new Set(fleet.spec.members.map((member) => member.hardware.model).filter(Boolean))];
  const isReady = status.variant === "success";

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`查看 ${serviceName} 调用示例`}
      onClick={() => onInspect(fleet)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        onInspect(fleet);
      }}
      className="fleet:group fleet:flex fleet:cursor-pointer fleet:flex-col fleet:gap-3.5 fleet:rounded-lg fleet:border fleet:border-border fleet:bg-card fleet:p-4 fleet:text-left fleet:transition-colors fleet:hover:border-primary/45 fleet:focus-visible:outline-2 fleet:focus-visible:outline-ring"
    >
      <div className="fleet:flex fleet:items-start fleet:gap-3">
        <span className="fleet:flex fleet:size-9 fleet:shrink-0 fleet:items-center fleet:justify-center fleet:rounded-md fleet:bg-primary/10 fleet:text-primary">
          <Layers className="fleet:size-4" aria-hidden />
        </span>
        <div className="fleet:min-w-0 fleet:flex-1">
          <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-2">
            <span
              title={serviceName}
              className="fleet:min-w-0 fleet:truncate fleet:text-sm fleet:font-semibold fleet:text-foreground fleet:group-hover:text-primary"
            >
              {serviceName}
            </span>
            <ShowcaseStatus fleet={fleet} />
          </div>
          <p
            className="fleet:mt-0.5 fleet:truncate fleet:text-xs fleet:text-muted-foreground"
            title={fleet.models?.names.join(" · ") || fleet.metadata.namespace}
          >
            {fleet.models?.names.length
              ? fleet.models.names.join(" · ")
              : fleet.modelsLoading
                ? "正在读取模型…"
                : fleet.metadata.namespace}
          </p>
        </div>
      </div>

      {status.stage && (
        <p className="fleet:truncate fleet:text-xs fleet:text-muted-foreground">
          <FleetStatusText label={status.stage} />
        </p>
      )}

      <dl className="fleet:grid fleet:grid-cols-3 fleet:gap-2 fleet:rounded-md fleet:bg-muted/40 fleet:px-3 fleet:py-2 fleet:text-xs">
        <div>
          <dt className="fleet:text-muted-foreground">推理服务</dt>
          <dd className="fleet:mt-0.5 fleet:font-medium fleet:tabular-nums fleet:text-foreground">
            {numberText(fleet.spec.members.length)}
          </dd>
        </div>
        <div>
          <dt className="fleet:text-muted-foreground">就绪副本</dt>
          <dd className="fleet:mt-0.5 fleet:font-medium fleet:tabular-nums fleet:text-foreground">
            {numberText(fleet.status?.totalCapacity?.readyReplicas)}
          </dd>
        </div>
        <div>
          <dt className="fleet:text-muted-foreground">并发容量</dt>
          <dd className="fleet:mt-0.5 fleet:font-medium fleet:tabular-nums fleet:text-foreground">
            {numberText(fleet.status?.totalCapacity?.maxConcurrency)}
          </dd>
        </div>
      </dl>

      <div className="fleet:mt-auto fleet:flex fleet:items-center fleet:justify-between fleet:gap-2 fleet:pt-0.5">
        <div className="fleet:flex fleet:min-w-0 fleet:flex-wrap fleet:items-center fleet:gap-1.5">
          {hardware.length > 0 ? (
            <>
              {hardware.slice(0, 2).map((model) => (
                <Badge key={model} variant="outline" className="fleet:max-w-[160px] fleet:truncate fleet:font-normal">
                  {model}
                </Badge>
              ))}
              {hardware.length > 2 && <Badge variant="outline">+{hardware.length - 2}</Badge>}
            </>
          ) : (
            <Badge variant="outline" className="fleet:font-normal fleet:text-muted-foreground">LLM 服务</Badge>
          )}
        </div>
        <div className="fleet:flex fleet:shrink-0 fleet:items-center fleet:gap-1.5" onClick={(event) => event.stopPropagation()}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="fleet:h-7 fleet:px-2 fleet:text-xs"
            onClick={() => onInspect(fleet)}
          >
            <Code2 className="fleet:size-3.5" aria-hidden />
            调用示例
          </Button>
          {playgroundUrl && isReady && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="fleet:h-7 fleet:px-2.5 fleet:text-xs"
              onClick={() => navigate(playgroundUrl)}
            >
              <FlaskConical className="fleet:size-3.5" aria-hidden />
              打开实验场
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Consumer-facing read-only showcase of published ModelFleets (parallel to GPUStack /models/user-models).
 * Contains no operational mutations (no create, shutdown, startup, delete, or ops detail management).
 */
export function FleetShowcase({ api, permissionsLoading = false, canView, onCreate, playgroundPath, fleetDetailPath }: FleetShowcaseProps) {
  const location = useLocation();
  const locale = useContext(FleetStatusLocale);
  const [backend, setBackend] = useState<{ target?: FleetTarget; error?: string }>();
  const [reload, setReload] = useState(0);
  const [modelReload, setModelReload] = useState(0);
  const [modelInfo, setModelInfo] = useState<{ api: FleetApi; entries: Map<string, FleetModels> }>();
  const [invocationFleet, setInvocationFleet] = useState<ShowcaseRow | null>(null);

  const { list, loading, error, accessDenied, refresh } = useFleetList(api, canView);

  const [view, setView] = useListState("inference-fleets.showcase", location.state?.listEntry ?? location.key, {
    search: "",
    statusFilter: DEFAULT_SHOWCASE_STATUS_FILTER as FleetStatusBucketValue,
    hardwareFilter: "",
  });

  useEffect(() => {
    if (!canView) return;
    const request = new AbortController();
    setBackend(undefined);
    loadSingleBackend(api, request.signal).then((target) => {
      if (!request.signal.aborted) setBackend({ target });
    }, (reason) => {
      if (!request.signal.aborted) setBackend({ error: formatApiError(reason, "无法读取站点信息。") });
    });
    return () => request.abort();
  }, [api, canView, reload]);

  const fleets = canView ? list?.items ?? [] : [];
  const memberApi = canView && backend?.target?.swissPrefix && !accessDenied ? api : undefined;
  const modelLookupKey = JSON.stringify(fleets.map(fleetModelKey));

  useEffect(() => {
    if (!memberApi) return;
    const request = new AbortController();
    setModelInfo({ api: memberApi, entries: new Map() });
    void loadFleetModels(memberApi, fleets, request.signal, (key, models) => {
      if (!request.signal.aborted) {
        setModelInfo((current) => ({
          api: memberApi,
          entries: new Map(current?.entries).set(key, models),
        }));
      }
    }).catch(() => {
      if (!request.signal.aborted) {
        setModelInfo((current) => {
          const entries = new Map(current?.entries);
          for (const fleet of fleets) {
            if (!entries.has(fleetModelKey(fleet))) entries.set(fleetModelKey(fleet), { names: [], incomplete: true });
          }
          return { api: memberApi, entries };
        });
      }
    });
    return () => request.abort();
  }, [memberApi, modelLookupKey, modelReload]);

  const { search, hardwareFilter } = view;
  const statusFilter = normalizeShowcaseStatusFilter(view.statusFilter);
  const setSearch = (next: string) => setView((current) => ({ ...current, search: next }));
  const setStatusFilter = (next: string) =>
    setView((current) => ({
      ...current,
      statusFilter: normalizeShowcaseStatusFilter(next || DEFAULT_SHOWCASE_STATUS_FILTER),
    }));
  const setHardwareFilter = (next: string) => setView((current) => ({ ...current, hardwareFilter: next }));

  const needle = search.trim().toLowerCase();
  const hardwareOptions = useMemo(
    () => [...new Set(fleets.flatMap((fleet) => fleet.spec.members.map((member) => member.hardware.model)).filter(Boolean))].sort(),
    [fleets],
  );
  const allRows: ShowcaseRow[] = fleets.map((fleet) => {
    const models = modelInfo?.api === memberApi ? modelInfo?.entries.get(fleetModelKey(fleet)) : undefined;
    return {
      ...fleet,
      key: `${fleet.metadata.namespace}/${fleet.metadata.name}`,
      models,
      modelsLoading: !!memberApi && !models,
    };
  });
  const liveStatuses = useMemo(() => allRows.map((fleet) => publishedStatus(fleet)), [allRows]);
  const statusFilterOptions = useMemo(
    () => buildShowcaseStatusFilterOptions(liveStatuses, (label) => localizeStatus(label, locale)),
    [liveStatuses, locale],
  );

  const rows = allRows
    .filter((fleet) => matchesStatusFilter(publishedStatus(fleet).label, statusFilter))
    .filter((fleet) => {
      const hardwareOk = !hardwareFilter || fleet.spec.members.some((member) => member.hardware.model === hardwareFilter);
      const searchOk = !needle || [
        fleet.key,
        fleet.spec.modelName ?? "",
        ...(fleet.models?.names ?? []),
        ...fleet.spec.members.flatMap((member) => [member.name, member.hardware.model, member.hardware.vendor]),
      ].some((value) => value.toLowerCase().includes(needle));
      return hardwareOk && searchOk;
    });

  const hasFilters = Boolean(needle || hardwareFilter || statusFilter !== DEFAULT_SHOWCASE_STATUS_FILTER);
  const clearFilters = () =>
    setView((current) => ({
      ...current,
      search: "",
      hardwareFilter: "",
      statusFilter: DEFAULT_SHOWCASE_STATUS_FILTER,
    }));

  const handleRefresh = () => {
    setModelReload((value) => value + 1);
    setReload((value) => value + 1);
    refresh();
  };

  const playgroundUrlFor = (fleet: Fleet) => {
    if (!playgroundPath) return undefined;
    const status = publishedStatus(fleet);
    if (status.variant === "default" || fleet.deletion) return undefined;
    return playgroundPath(fleetServiceName(fleet));
  };

  const selectedFleet = invocationFleet
    && (fleets.find(({ metadata }) => metadata.uid === invocationFleet.metadata.uid) ?? invocationFleet);
  const listError = permissionsLoading ? "" : !canView || accessDenied ? viewDenied : error || "";

  return (
    <div className="fleet:flex fleet:h-full fleet:min-h-0 fleet:flex-col fleet:bg-surface-page">
      <PageBanner
        title="模型服务"
        description="浏览当前已发布的模型服务状态、算力规格与 API 接入信息。"
        icon={<Layers className="fleet:size-5" />}
      />
      <div className="fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col fleet:overflow-hidden fleet:p-4">
        {permissionsLoading ? (
          <LoadingBlock />
        ) : !canView || accessDenied ? (
          <Alert variant="destructive">
            <AlertDescription>{viewDenied}</AlertDescription>
          </Alert>
        ) : (
          <>
            {listError && fleets.length > 0 && (
              <Alert variant="warning" className="fleet:mb-3">
                <AlertDescription>刷新失败，当前显示上次读取的数据。{listError}</AlertDescription>
              </Alert>
            )}
            <div className="fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col fleet:overflow-hidden fleet:rounded-lg fleet:border fleet:border-border fleet:bg-card">
              <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-2.5 fleet:border-b fleet:border-border fleet:px-4 fleet:py-3">
                <div className="fleet:relative">
                  <Search
                    aria-hidden="true"
                    className="fleet:pointer-events-none fleet:absolute fleet:left-2.5 fleet:top-1/2 fleet:size-4 fleet:-translate-y-1/2 fleet:text-muted-foreground"
                  />
                  <Input
                    type="search"
                    className="fleet:w-64 fleet:pl-8"
                    aria-label="搜索模型服务"
                    placeholder="搜索模型、服务名称或硬件"
                    value={search}
                    onChange={(event) => setSearch(event.currentTarget.value)}
                  />
                </div>
                <div
                  role="radiogroup"
                  aria-label="状态筛选"
                  className="fleet:inline-flex fleet:h-9 fleet:items-center fleet:gap-0.5 fleet:rounded-lg fleet:border fleet:border-border fleet:bg-muted/50 fleet:p-0.5"
                >
                  {statusFilterOptions.map((option) => {
                    const active = statusFilter === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => setStatusFilter(option.value)}
                        className={`fleet:inline-flex fleet:h-full fleet:cursor-pointer fleet:items-center fleet:gap-1.5 fleet:rounded-md fleet:px-2.5 fleet:text-xs fleet:transition-colors fleet:focus-visible:outline-2 fleet:focus-visible:outline-ring ${
                          active
                            ? "fleet:bg-background fleet:font-medium fleet:text-foreground fleet:shadow-xs"
                            : "fleet:text-muted-foreground fleet:hover:text-foreground"
                        }`}
                      >
                        <FleetStatusIndicator
                          label={option.rawLabel}
                          variant={option.variant}
                          size="sm"
                        />
                        <span
                          className={`fleet:rounded-full fleet:px-1.5 fleet:py-0.5 fleet:text-[11px] fleet:leading-none fleet:tabular-nums ${
                            active
                              ? "fleet:bg-muted fleet:text-foreground"
                              : "fleet:text-muted-foreground"
                          }`}
                        >
                          {option.description ?? "0"}
                        </span>
                      </button>
                    );
                  })}
                </div>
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
                <div className="fleet:ml-auto fleet:flex fleet:items-center fleet:gap-2">
                  <span className="fleet:text-xs fleet:tabular-nums fleet:text-muted-foreground">
                    {`共 ${rows.length} 个服务`}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    aria-label="刷新"
                    title="刷新"
                    onClick={handleRefresh}
                  >
                    <RefreshCw className={`fleet:size-4 ${loading ? "fleet:animate-spin" : ""}`} aria-hidden />
                  </Button>
                </div>
              </div>
              <div className="fleet:relative fleet:min-h-0 fleet:flex-1 fleet:overflow-y-auto fleet:p-4">
                <LoadingOverlay loading={loading && fleets.length > 0} className="fleet:top-0" />
                {loading && !fleets.length ? (
                  <LoadingBlock className="fleet:bg-transparent" />
                ) : listError && !fleets.length ? (
                  <div className="fleet:flex fleet:flex-col fleet:items-center fleet:justify-center fleet:gap-3 fleet:py-16 fleet:text-center">
                    <p className="fleet:text-sm fleet:text-destructive">{listError}</p>
                    <Button variant="outline" onClick={handleRefresh}>重试</Button>
                  </div>
                ) : rows.length === 0 ? (() => {
                  const hasQueryFilters = Boolean(needle || hardwareFilter);
                  const unreadyOption = statusFilterOptions.find((option) => option.value === "notReady");
                  const stoppedOption = statusFilterOptions.find((option) => option.value === "stopped");
                  const unreadyCount = Number(unreadyOption?.description || 0);
                  const stoppedCount = Number(stoppedOption?.description || 0);
                  const fallbackStatusOption =
                    statusFilter === "ready"
                      ? (unreadyOption && unreadyCount > 0 ? { option: unreadyOption, count: unreadyCount } : stoppedOption && stoppedCount > 0 ? { option: stoppedOption, count: stoppedCount } : undefined)
                      : undefined;
                  const emptyTitle = hasQueryFilters
                    ? "未找到匹配的模型服务"
                    : statusFilter === "ready" || allRows.length === 0
                      ? "暂无可访问的模型服务"
                      : "当前状态下暂无模型服务";
                  const emptyDescription = hasQueryFilters
                    ? "请尝试调整搜索关键词或硬件筛选条件。"
                    : allRows.length === 0
                      ? onCreate
                        ? "您还没有部署任何模型服务，点击下方按钮即可开始。"
                        : "当前集群尚未部署任何模型服务。"
                      : statusFilter === "ready"
                        ? onCreate
                          ? `当前没有已就绪的模型服务（另有 ${allRows.length} 个服务处于其他状态），可切换上方状态查看，或点击下方按钮立即部署。`
                          : `当前没有已就绪的模型服务（另有 ${allRows.length} 个服务处于其他状态），可切换上方状态查看。`
                        : onCreate
                          ? "可切换上方状态查看已有服务，或点击下方按钮立即部署新的模型服务。"
                          : "当前状态下暂无模型服务，可切换上方状态筛选查看。";
                  return (
                    <Empty className="fleet:py-20">
                      <EmptyHeader>
                        <EmptyMedia>
                          <Box className="fleet:size-10 fleet:text-muted-foreground/60" strokeWidth={1.5} aria-hidden />
                        </EmptyMedia>
                        <EmptyTitle>{emptyTitle}</EmptyTitle>
                        <EmptyDescription>{emptyDescription}</EmptyDescription>
                      </EmptyHeader>
                      <EmptyContent>
                        <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-center fleet:gap-2">
                          {hasQueryFilters ? (
                            <Button type="button" variant="outline" onClick={clearFilters}>清除筛选</Button>
                          ) : (
                            <>
                              {onCreate && (
                                <Button type="button" variant="outline" onClick={onCreate}>
                                  <Plus className="fleet:size-4" aria-hidden />
                                  立即部署
                                </Button>
                              )}
                              {fallbackStatusOption && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  onClick={() => setStatusFilter(fallbackStatusOption.option.value)}
                                >
                                  查看{fallbackStatusOption.option.rawLabel}服务 ({fallbackStatusOption.count})
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                      </EmptyContent>
                    </Empty>
                  );
                })() : (
                  <div className="fleet:grid fleet:gap-4 fleet:sm:grid-cols-2 fleet:lg:grid-cols-3">
                    {rows.map((fleet) => (
                      <FleetShowcaseCard
                        key={fleet.key}
                        fleet={fleet}
                        playgroundUrl={playgroundUrlFor(fleet)}
                        onInspect={setInvocationFleet}
                      />
                    ))}
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
      {selectedFleet && (
        <FleetInvocationSheet
          fleet={selectedFleet}
          withdrawn={gatewayWithdrawn(selectedFleet)}
          ready={publishedStatus(selectedFleet).variant === "success"}
          playgroundUrl={playgroundUrlFor(selectedFleet)}
          detailPath={fleetDetailPath?.(selectedFleet)}
          onClose={() => setInvocationFleet(null)}
        />
      )}
    </div>
  );
}
