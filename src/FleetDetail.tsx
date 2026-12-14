import { TuningBadge } from "./TuningBadge";
import { useEffect, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { Alert, AlertDescription, Badge, Button, CopyButton, DetailHeader, PanelTabs, PropertyList, ResourceTable, SectionCard, Tabs, TabsContent, type ResourceColumn } from "@modelsphere/ui";
import type { Fleet, FleetApi, ReleaseReference } from "./api";
import { FleetStatusIndicator, useStatusLabel } from "./FleetStatus";
import { publishedStatus } from "./FleetList";
import { FleetInvocationSheet } from "./FleetInvocationSheet";
import type { InvocationScope } from "./modelAccess";
import { fleetOperationMessage } from "./fleetOperationMessage";
import { fleetModelKey, fleetServiceName, loadMemberServices, memberHealth, memberRecipePath, type MemberService } from "./memberServices";

interface FleetDetailProps {
  fleet: Fleet;
  memberApi?: FleetApi;
  memberServicePath?: (member: ReleaseReference) => string;
  error?: string;
  onBack: () => void;
  onRefresh: () => void;
  invocation?: InvocationScope;
}

const number = (value?: number) => value === undefined ? "—" : value.toLocaleString("zh-CN");
const date = (value?: string) => value && !Number.isNaN(Date.parse(value)) ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "—";
const conditionLabels: Record<string, string> = { Ready: "实例就绪", GatewaySynced: "服务配置", PolicyApplied: "流量策略" };

export function FleetDetail({ fleet, memberApi, memberServicePath, error, onBack, onRefresh, invocation }: FleetDetailProps) {
  const location = useLocation();
  const [search, setSearch] = useSearchParams();
  const tab = ["members", "status"].includes(search.get("tab") ?? "") ? search.get("tab")! : "overview";
  const [invocationOpen, setInvocationOpen] = useState(false);
  const [reload, setReload] = useState(0);
  const [services, setServices] = useState<Map<string, MemberService>>();
  const [memberError, setMemberError] = useState("");
  const key = JSON.stringify([fleetModelKey(fleet), fleet.status?.members]);
  useEffect(() => {
    if (!memberApi) return;
    const request = new AbortController();
    setServices(undefined);
    setMemberError("");
    loadMemberServices(memberApi, fleet, request.signal).then((result) => {
      if (!request.signal.aborted) setServices(result);
    }, () => {
      if (!request.signal.aborted) { setServices(new Map()); setMemberError("无法读取成员服务详情，请刷新重试。"); }
    });
    return () => request.abort();
  }, [memberApi, key, reload]);
  const setTab = (value: string) => setSearch((query) => {
    if (value === "overview") query.delete("tab"); else query.set("tab", value);
    return query;
  }, { replace: true, state: location.state });
  const status = publishedStatus(fleet);
  const statusLabel = useStatusLabel(status.label);
  const stageLabel = useStatusLabel(status.stage ?? "");
  const conditions = fleet.status?.conditions ?? [];
  const current = (condition: (typeof conditions)[number]) => (condition.observedGeneration ?? fleet.status?.observedGeneration) === fleet.metadata.generation;
  const withdrawn = conditions.some((condition) => current(condition) && condition.type === "GatewaySynced" && condition.status === "True" && condition.reason === "AllMembersDisabled");
  const endpoint = withdrawn ? undefined : fleet.status?.endpoint;
  const rows = fleet.spec.members.map((member) => ({ ...member, live: fleet.status?.members?.find(({ name }) => name === member.name), service: services?.get(member.name) }));
  type Row = (typeof rows)[number];
  const columns: ResourceColumn<Row>[] = [
    { key: "name", title: "成员服务", width: 240, render: ({ name, service }) => <div className="fleet:min-w-0">
      {service && memberServicePath ? <Link className="fleet:block fleet:truncate fleet:font-medium fleet:text-primary fleet:hover:underline" title={service.release} to={memberServicePath(service)}>{service.release}</Link> : <span>{name}</span>}
      <p className="fleet:mt-1 fleet:text-xs fleet:text-muted-foreground">{service?.namespace || "尚未关联推理实例"}</p>
    </div> },
    { key: "health", title: "推理实例健康", width: 125, render: ({ service }) => <FleetStatusIndicator {...memberHealth(service?.status, !!memberApi && !services)} size="sm" /> },
    { key: "hardware", title: "硬件 / 配方", width: 250, render: ({ hardware, service }) => <div className="fleet:space-y-1"><Badge variant="outline">{hardware.model}</Badge>
      {service?.recipe && <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-1"><Link className="fleet:block fleet:text-xs fleet:text-primary fleet:hover:underline" to={memberRecipePath(service.recipe)}>{service.recipe.modelLabel || service.recipe.model} · {service.recipe.variant}</Link>
        {(service.recipe.optimized || service.recipe.uplift !== undefined) && <TuningBadge uplift={service.recipe.uplift} />}
      </div>}
    </div> },
    { key: "replicas", title: "就绪 / 总副本", width: 120, align: "right", render: ({ live, service }) => `${number(live?.readyReplicas)} / ${number(service?.status?.total)}` },
    { key: "capacity", title: "并发容量", width: 100, align: "right", render: ({ live }) => number(live?.maxConcurrency) },
    { key: "tier", title: "优先级", width: 95, align: "right", render: ({ live }) => number(live?.tier) },
    { key: "weight", title: "实际权重", width: 100, align: "right", render: ({ live }) => number(live?.effectiveWeight) },
    { key: "enabled", title: "流量状态", width: 110, render: ({ disabled, live }) => <FleetStatusIndicator size="sm" variant={disabled || live?.phase === "Disabled" ? "default" : live?.phase === "Ready" ? "success" : live?.phase === "NotFound" ? "error" : live?.phase === "Degraded" ? "warning" : "info"} label={disabled || live?.phase === "Disabled" ? "已禁用" : live?.phase === "Ready" ? "已就绪" : live?.phase === "Degraded" ? "未就绪" : live?.phase === "NotFound" ? "路由不存在" : "待同步"} /> },
  ];
  const models = [...new Set([...services?.values() ?? []].flatMap(({ recipe }) => recipe ? [recipe.modelLabel || recipe.model] : []))];
  const hardware = [...new Set(fleet.spec.members.map(({ hardware }) => hardware.model))];
  const modelIncomplete = rows.some(({ service }) => !service?.recipe);
  const refresh = () => { onRefresh(); setReload((value) => value + 1); };

  return <div className="fleet:h-full fleet:overflow-auto fleet:bg-surface-page">
    <div className="fleet:flex fleet:flex-col fleet:gap-4 fleet:p-4">
      {error && <Alert variant="warning"><AlertDescription>刷新失败，当前显示上次读取的数据。{error}</AlertDescription></Alert>}
      <Tabs value={tab} onValueChange={setTab} className="fleet:flex-col fleet:gap-4">
        <DetailHeader title={fleetServiceName(fleet)} onBack={onBack} backLabel="模型服务"
          status={{ tone: status.variant, label: statusLabel, animated: status.animated }}
          notice={status.message || status.reason || status.stage ? { tone: status.variant, title: status.message || stageLabel || statusLabel, detail: status.reason } : undefined}
          actions={[
            ...(invocation ? [{ key: "invoke", label: "调用示例", onClick: () => setInvocationOpen(true) }] : []),
            { key: "refresh", label: "刷新", onClick: refresh },
          ]}
          meta={[
            { label: "命名空间", value: fleet.metadata.namespace },
            { label: "成员服务", value: `${fleet.spec.members.length} 个 · ${hardware.length} 种硬件` },
            { label: "就绪副本", value: number(fleet.status?.totalCapacity?.readyReplicas) },
            { label: "并发容量", value: number(fleet.status?.totalCapacity?.maxConcurrency) },
          ]} />
        <PanelTabs items={[{ value: "overview", label: "概览" }, { value: "members", label: "成员服务", count: rows.length }, { value: "status", label: "运行状态" }]} />
        <TabsContent value="overview">
          <div className="fleet:grid fleet:items-start fleet:gap-4 fleet:lg:grid-cols-[minmax(0,1fr)_22rem]">
            <div className="fleet:min-w-0 fleet:space-y-4">
              <SectionCard title="基本信息"><PropertyList columns={1} labelClassName="fleet:w-24" valueClassName="fleet:whitespace-normal fleet:break-all" items={[
                { label: "服务名称", value: fleetServiceName(fleet) },
                { label: "模型", value: models.length ? `${models.join("、")}${modelIncomplete ? "（部分未知）" : ""}` : memberApi && !services ? "读取中…" : "—" },
                { label: "Fleet 名称", value: fleet.metadata.name },
                { label: "命名空间", value: fleet.metadata.namespace },
                { label: "创建时间", value: date(fleet.metadata.creationTimestamp) },
              ]} /></SectionCard>
              <SectionCard title="网关"
                actions={invocation ? <Button variant="outline" size="sm" onClick={() => setInvocationOpen(true)}>调用示例</Button> : undefined}>
                {endpoint ? <PropertyList columns={1} labelClassName="fleet:w-24" valueClassName="fleet:whitespace-normal fleet:break-all" items={[
                  { label: "网关地址", value: <span className="fleet:inline-flex fleet:items-center fleet:gap-2"><code>{endpoint}</code><CopyButton text={endpoint} aria-label="复制网关地址" /></span> },
                  { label: "服务模型名", value: <span className="fleet:inline-flex fleet:items-center fleet:gap-2"><code>{fleetServiceName(fleet)}</code><CopyButton text={fleetServiceName(fleet)} aria-label="复制模型名称" /></span> },
                ]} /> : <p className="fleet:text-sm fleet:text-muted-foreground">{withdrawn ? "模型服务已停止接收请求。" : "模型服务暂未提供访问地址。"}</p>}
              </SectionCard>
            </div>
            <div className="fleet:space-y-4">
              <SectionCard title="聚合容量" hint="并发容量是就绪成员的最大并发请求数之和，不代表实时请求数或吞吐。" actions={<Button variant="outline" size="sm" onClick={() => setTab("members")}>查看成员</Button>}>
                <PropertyList columns={1} labelClassName="fleet:w-24" items={[
                  { label: "启用成员", value: `${rows.filter(({ disabled }) => !disabled).length} / ${rows.length}` },
                  { label: "就绪副本", value: number(fleet.status?.totalCapacity?.readyReplicas) },
                  { label: "并发容量", value: number(fleet.status?.totalCapacity?.maxConcurrency) },
                ]} />
                <div className="fleet:mt-4 fleet:flex fleet:flex-wrap fleet:gap-1.5">{hardware.map((model) => <Badge variant="outline" key={model}>{model}</Badge>)}</div>
              </SectionCard>
              <SectionCard title="发布状态" actions={<Button variant="outline" size="sm" onClick={() => setTab("status")}>查看详情</Button>}>
                <div className="fleet:space-y-3">{["Ready", "GatewaySynced", "PolicyApplied"].map((type) => {
                  const condition = conditions.find((item) => item.type === type);
                  const fresh = condition && current(condition);
                  return <div key={type} className="fleet:flex fleet:items-center fleet:justify-between fleet:gap-2 fleet:text-sm"><span>{conditionLabels[type]}</span><FleetStatusIndicator size="sm" variant={!fresh || condition.status === "Unknown" ? "default" : condition.status === "True" ? "success" : "warning"} label={!fresh ? "待同步" : condition.status === "True" ? "已完成" : condition.status === "False" ? "未完成" : "未知"} /></div>;
                })}</div>
              </SectionCard>
            </div>
          </div>
        </TabsContent>
        <TabsContent value="members">
          {(memberError || !memberApi) && <Alert variant="warning" className="fleet:mb-4"><AlertDescription>{memberError || "当前无法读取成员部署详情，仅展示 Fleet 上报的数据。"}</AlertDescription></Alert>}
          <p className="fleet:mb-3 fleet:text-xs fleet:text-muted-foreground">优先级数值越小越优先，同级成员按实际权重分配流量；并发容量为配置上限。</p>
          <ResourceTable data={rows} columns={columns} rowKey="name" showRefresh onRefresh={refresh} emptyTitle="暂无成员服务" />
        </TabsContent>
        <TabsContent value="status">
          <SectionCard title="控制器状态" summary={`配置代次 ${fleet.metadata.generation} · 已观察 ${fleet.status?.observedGeneration ?? "—"}`}>
            {conditions.length ? <div className="fleet:divide-y fleet:divide-border">{conditions.map((condition) => <div key={condition.type} className="fleet:space-y-2 fleet:py-3 fleet:first:pt-0 fleet:last:pb-0">
              <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2"><span className="fleet:text-sm fleet:font-medium">{conditionLabels[condition.type] || condition.type}</span><FleetStatusIndicator size="sm" variant={!current(condition) || condition.status === "Unknown" ? "default" : condition.status === "True" ? "success" : "warning"} label={!current(condition) ? "待同步" : condition.status === "True" ? "已完成" : condition.status === "False" ? "未完成" : "未知"} /></div>
              <p className="fleet:break-words fleet:text-sm">{condition.reason === "AllMembersDisabled" ? "模型服务已停止接收请求。" : fleetOperationMessage(condition.message) || condition.reason || "—"}</p>
              <p className="fleet:text-xs fleet:text-muted-foreground">{condition.reason} · {date(condition.lastTransitionTime)}</p>
            </div>)}</div> : <p className="fleet:text-sm fleet:text-muted-foreground">暂无控制器状态。</p>}
          </SectionCard>
        </TabsContent>
      </Tabs>
    </div>
    {invocation && invocationOpen && <FleetInvocationSheet fleet={fleet.metadata} scope={invocation} onClose={() => setInvocationOpen(false)} />}
  </div>;
}
