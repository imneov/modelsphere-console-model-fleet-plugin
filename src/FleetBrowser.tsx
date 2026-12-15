import { useEffect, useState } from "react";
import { formatApiError, type FleetApi, type FleetTarget, type ReleaseReference } from "./api";
import { FleetList } from "./FleetList";
import { loadSingleBackend } from "./singleBackend";
import { useFleetList, viewDenied } from "./useFleetList";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { Alert, AlertDescription, DetailLoadState, LoadingBlock, PageBanner, PanelTabs, Tabs } from "@modelsphere/ui";
import { FleetDetail } from "./FleetDetail";
import { EmbeddedInferenceList } from "./inferences";
import type { InvocationHost } from "./modelAccess";

interface FleetBrowserProps {
  api: FleetApi;
  permissionsLoading?: boolean;
  canView: boolean;
  canViewInstances?: boolean;
  canCreate: boolean;
  canShutdown: boolean;
  canDelete?: boolean;
  onCreate: () => void;
  memberServicePath?: (member: ReleaseReference) => string;
  playgroundPath?: (modelName: string) => string;
  selectedFleet?: { namespace: string; name: string };
  fleetDetailPath: (fleet: import("./api").Fleet) => string;
  onBack?: () => void;
  invocationHost?: InvocationHost;
}

export function FleetBrowser({ api, permissionsLoading, canView, canViewInstances = false, canCreate, canShutdown, canDelete, onCreate, memberServicePath, playgroundPath, selectedFleet, fleetDetailPath, onBack, invocationHost }: FleetBrowserProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const back = () => location.state?.fromList ? navigate(-1) : onBack?.();
  const [backend, setBackend] = useState<{ target?: FleetTarget; error?: string }>();
  const [reload, setReload] = useState(0);
  const { list, loading, error, accessDenied, refresh } = useFleetList(api, canView);

  useEffect(() => {
    if (!canView) return;
    const request = new AbortController();
    setBackend(undefined);
    loadSingleBackend(api, request.signal).then((target) => {
      if (!request.signal.aborted) setBackend({ target });
    }, (reason) => {
      if (!request.signal.aborted) setBackend({ error: formatApiError(reason, "无法读取部署权限。") });
    });
    return () => request.abort();
  }, [api, canView, reload]);

  const target = canView ? backend?.target : undefined;
  const invocation = invocationHost && target?.consoleAccessSite && !accessDenied && !permissionsLoading
    ? { ...invocationHost, site: target.consoleAccessSite } : undefined;
  if (selectedFleet) {
    const fleet = canView && !permissionsLoading ? list?.items.find(({ metadata }) => metadata.namespace === selectedFleet.namespace && metadata.name === selectedFleet.name) : undefined;
    if (fleet) return <FleetDetail key={fleet.metadata.uid} fleet={fleet} memberApi={target?.swissPrefix && !accessDenied ? api : undefined} memberServicePath={memberServicePath}
      playgroundPath={playgroundPath} invocationScope={invocation} error={error || backend?.error} onBack={back} onRefresh={refresh} />;
    const pending = permissionsLoading || (canView && loading);
    const denied = !canView || accessDenied;
    const tabs = [
      { value: "overview", label: "概览" },
      { value: "members", label: "推理服务" },
      { value: "resources", label: "资源状态" },
      { value: "status", label: "运行状态" },
    ];
    const tab = tabs.find((item) => item.value === params.get("tab"))?.value ?? "overview";
    return <DetailLoadState title={selectedFleet.name} backLabel="部署管理" onBack={back}
      tabs={tabs} tab={tab} onTabChange={(value) => setParams((prev) => {
        const next = new URLSearchParams(prev);
        if (value === "overview") next.delete("tab"); else next.set("tab", value);
        return next;
      }, { replace: true, state: location.state })}
      situation={pending ? undefined : denied ? "forbidden" : error ? "error" : "unavailable"}
      message={denied ? viewDenied : error ? "无法加载模型服务。" : "未找到该模型服务，可能已被删除。"}
      onRetry={error && !denied ? refresh : undefined} />;
  }
  const requestedTab = params.get("tab");
  const tab = requestedTab === "instances" || requestedTab === "fleets"
    ? requestedTab : canView || !canViewInstances ? "fleets" : "instances";
  const allowed = tab === "fleets" ? canView : canViewInstances;
  return <div className="fleet:flex fleet:h-full fleet:min-h-0 fleet:flex-col fleet:bg-surface-page">
    <PageBanner title="部署管理" description="运维管理模型服务与底层推理实例，支持创建、追加异构算力、启停、升级与删除。" />
    <Tabs value={tab} onValueChange={(value) => setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value === "fleets") next.delete("tab"); else next.set("tab", "instances");
      return next;
    }, { replace: true, state: { ...location.state, listEntry: location.state?.listEntry ?? location.key } })} className="fleet:shrink-0 fleet:border-b fleet:border-border fleet:bg-card fleet:px-6 fleet:[&_[data-slot=panel-tabs-sticky]]:bg-card">
      <PanelTabs shell="flush" variant="underline" items={[
        { value: "fleets", label: "模型服务", count: canView && !error ? list?.items.length : undefined },
        { value: "instances", label: "推理实例" },
      ]} />
    </Tabs>
    <div className="fleet:min-h-0 fleet:flex-1">
      {permissionsLoading ? <LoadingBlock /> : !allowed ? (
        <Alert variant="destructive" className="fleet:m-4"><AlertDescription>{tab === "fleets" ? viewDenied : "当前账号没有查看推理实例的权限。"}</AlertDescription></Alert>
      ) : tab === "instances" ? (
        <EmbeddedInferenceList fleets={canView && !error && !accessDenied ? list?.items : undefined}
          membershipApi={target?.swissPrefix && !accessDenied ? api : undefined}
          onRefreshMembership={canView ? refresh : undefined} />
      ) : <FleetList embedded fleets={canView ? list?.items ?? [] : []}
    invocation={invocation}
    fleetDetailPath={fleetDetailPath}
    loading={!!permissionsLoading || (canView && loading)}
    error={permissionsLoading ? "" : !canView ? viewDenied : error || backend?.error || ""}
    memberApi={target?.swissPrefix && !accessDenied ? api : undefined}
    memberServicePath={memberServicePath}
    playgroundPath={playgroundPath}
    canCreate={!!target?.canDeploy && canCreate && !accessDenied} onCreate={onCreate}
    shutdownApi={canView && !accessDenied ? api : undefined}
    canDelete={!!target?.canDelete && !!canDelete && !accessDenied}
    canShutdown={!!target?.canShutdown && canShutdown && !accessDenied}
    shutdownUnavailable={target?.shutdownAvailable === false}
    onRefresh={canView ? () => { refresh(); setReload((value) => value + 1); } : undefined} />}
    </div>
  </div>;
}
