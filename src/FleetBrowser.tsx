import { useEffect, useState } from "react";
import { formatApiError, type FleetApi, type FleetTarget, type ReleaseReference } from "./api";
import { FleetList } from "./FleetList";
import { loadSingleBackend } from "./singleBackend";
import { useFleetList, viewDenied } from "./useFleetList";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { DetailLoadState } from "@modelsphere/ui";
import { FleetDetail } from "./FleetDetail";
import type { InvocationHost } from "./modelAccess";

interface FleetBrowserProps {
  api: FleetApi;
  permissionsLoading?: boolean;
  canView: boolean;
  canCreate: boolean;
  canShutdown: boolean;
  canDelete?: boolean;
  onCreate: () => void;
  memberServicePath?: (member: ReleaseReference) => string;
  selectedFleet?: { namespace: string; name: string };
  fleetDetailPath: (fleet: import("./api").Fleet) => string;
  onBack?: () => void;
  invocationHost?: InvocationHost;
}

export function FleetBrowser({ api, permissionsLoading, canView, canCreate, canShutdown, canDelete, onCreate, memberServicePath, selectedFleet, fleetDetailPath, onBack, invocationHost }: FleetBrowserProps) {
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
  const site = target?.consoleAccessSite;
  const invocation = invocationHost && site && !accessDenied && !permissionsLoading ? { ...invocationHost, site } : undefined;
  if (selectedFleet) {
    const fleet = canView && !permissionsLoading ? list?.items.find(({ metadata }) => metadata.namespace === selectedFleet.namespace && metadata.name === selectedFleet.name) : undefined;
    if (fleet) return <FleetDetail key={fleet.metadata.uid} fleet={fleet} memberApi={target?.swissPrefix && !accessDenied ? api : undefined} memberServicePath={memberServicePath}
      invocation={invocation}
      error={error || backend?.error} onBack={back} onRefresh={refresh} />;
    const pending = permissionsLoading || (canView && loading);
    const denied = !canView || accessDenied;
    const tabs = [{ value: "overview", label: "概览" }, { value: "members", label: "成员服务" }, { value: "status", label: "运行状态" }];
    const tab = tabs.find((item) => item.value === params.get("tab"))?.value ?? "overview";
    return <DetailLoadState title={selectedFleet.name} backLabel="模型服务" onBack={back}
      tabs={tabs} tab={tab} onTabChange={(value) => setParams((prev) => {
        const next = new URLSearchParams(prev);
        if (value === "overview") next.delete("tab"); else next.set("tab", value);
        return next;
      }, { replace: true, state: location.state })}
      situation={pending ? undefined : denied ? "forbidden" : error ? "error" : "unavailable"}
      message={denied ? viewDenied : error ? "无法加载模型服务。" : "未找到该模型服务，可能已被删除。"}
      onRetry={error && !denied ? refresh : undefined} />;
  }
  return <FleetList fleets={canView ? list?.items ?? [] : []}
    fleetDetailPath={fleetDetailPath}
    invocation={invocation}
    loading={!!permissionsLoading || (canView && loading)}
    error={permissionsLoading ? "" : !canView ? viewDenied : error || backend?.error || ""}
    memberApi={target?.swissPrefix && !accessDenied ? api : undefined}
    memberServicePath={memberServicePath}
    canCreate={!!target?.canDeploy && canCreate && !accessDenied} onCreate={onCreate}
    shutdownApi={canView && !accessDenied ? api : undefined}
    canDelete={!!target?.canDelete && !!canDelete && !accessDenied}
    canShutdown={!!target?.canShutdown && canShutdown && !accessDenied}
    shutdownUnavailable={target?.shutdownAvailable === false}
    onRefresh={canView ? () => { refresh(); setReload((value) => value + 1); } : undefined} />;
}
