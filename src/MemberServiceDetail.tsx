import { useEffect, useState } from "react";
import { Alert, AlertDescription, PageBanner, SectionCard } from "@modelsphere/ui";
import { ArrowLeft, Server } from "lucide-react";
import { useLocation, useNavigate } from "react-router";
import { formatApiError, type FleetApi, type ReleaseReference, type SwissReleaseStatus } from "./api";

interface MemberServiceDetailProps {
  api: FleetApi;
  member: ReleaseReference;
  backTo: string;
}

type StatusResult = { key: string } & ({ status: SwissReleaseStatus } | { error: string });

export function MemberServiceDetail({ api, member, backTo }: MemberServiceDetailProps) {
  const { namespace, release } = member;
  const location = useLocation();
  const navigate = useNavigate();
  const key = JSON.stringify([namespace, release]);
  const [result, setResult] = useState<StatusResult>();
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const request = new AbortController();
    setResult(undefined);
    api.releaseStatus({ namespace, release }, { signal: request.signal }).then(
      (status) => {
        if (!request.signal.aborted) setResult({ key, status });
      },
      (error) => {
        if (!request.signal.aborted) setResult({ key, error: formatApiError(error, "无法读取推理实例详情。") });
      },
    );
    return () => request.abort();
  }, [api, key, namespace, release, reload]);

  const current = result?.key === key ? result : undefined;
  const status = current && "status" in current ? current.status : undefined;
  const error = current && "error" in current ? current.error : undefined;
  const backend = status?.backend === "llmsvc" ? "LLMService" : status?.backend === "helm" ? "Helm" : "—";
  const phase = status?.llmservice?.operatorPhase || status?.llmservice?.phase || status?.helmStatus || status?.planStatus?.phase;
  const fields = [
    { label: "命名空间", value: namespace },
    { label: "模型名称", value: status?.model || "—" },
    { label: "部署方式", value: backend },
    { label: "部署修订", value: status?.revision || "—" },
    { label: "部署状态", value: phase || "—" },
    { label: "就绪 / 总副本", value: `${status?.ready ?? "—"} / ${status?.total ?? "—"}` },
    { label: "路由路径", value: status?.route || "—" },
  ];
  const notices = [status?.warning, status?.planStatus?.error, status?.llmservice?.message].filter(Boolean);

  return (
    <div className="fleet:flex fleet:h-full fleet:min-h-0 fleet:flex-col">
      <PageBanner title="推理实例详情" icon={<Server aria-hidden="true" className="fleet:size-5" />} />
      <div className="fleet:min-h-0 fleet:flex-1 fleet:space-y-4 fleet:overflow-auto fleet:p-4">
        <button type="button" onClick={() => location.state?.fromList ? navigate(-1) : navigate(backTo)} className="fleet:inline-flex fleet:items-center fleet:gap-1 fleet:text-sm fleet:text-muted-foreground fleet:hover:text-foreground">
          <ArrowLeft aria-hidden="true" className="fleet:size-4" /> 返回模型服务
        </button>
        <SectionCard title={release} loading={!current} error={error} onRetry={() => setReload((value) => value + 1)}>
          {status && (
            <div className="fleet:space-y-4">
              {!status.exists && <Alert variant="warning"><AlertDescription>当前集群中未找到该推理实例。</AlertDescription></Alert>}
              <dl className="fleet:grid fleet:gap-x-8 fleet:gap-y-4 fleet:sm:grid-cols-2 fleet:lg:grid-cols-3">
                {fields.map(({ label, value }) => (
                  <div key={label} className="fleet:min-w-0 fleet:space-y-1 fleet:text-sm">
                    <dt className="fleet:text-muted-foreground">{label}</dt>
                    <dd className="fleet:break-words fleet:font-medium fleet:text-foreground">{value}</dd>
                  </div>
                ))}
              </dl>
              {notices.length > 0 && (
                <Alert variant="warning"><AlertDescription>{[...new Set(notices)].join(" · ")}</AlertDescription></Alert>
              )}
            </div>
          )}
        </SectionCard>
      </div>
    </div>
  );
}
