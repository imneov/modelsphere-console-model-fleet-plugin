import { TuningBadge } from "./TuningBadge";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { Alert, AlertDescription, Badge, Button, CopyButton, DetailHeader, PanelTabs, PropertyList, ResourceTable, SectionCard, Tabs, TabsContent, Tooltip, TooltipContent, TooltipTrigger, type ResourceColumn, type StatusVariant } from "@modelsphere/ui";
import { planValues, planWeightPath, type Fleet, type FleetApi, type ReleaseReference, type SwissNode, type SwissObject, type SwissPod } from "./api";
import { FleetStatusIndicator, useStatusLabel } from "./FleetStatus";
import { publishedStatus } from "./FleetList";
import { FleetInvocationSheet, GatewayNotice } from "./FleetInvocationSheet";
import { fleetGatewayEndpoint } from "./invocationExample";
import type { InvocationScope } from "./modelAccess";
import { fleetOperationMessage } from "./fleetOperationMessage";
import { fleetModelKey, fleetServiceName, loadMemberServices, memberHealth, memberRecipePath, type MemberService } from "./memberServices";
import { workloadApi, type K8sEvent } from "@inferences/workload-api";

interface FleetDetailProps {
  fleet: Fleet;
  memberApi?: FleetApi;
  memberServicePath?: (member: ReleaseReference) => string;
  playgroundPath?: (modelName: string) => string;
  invocationScope?: InvocationScope;
  error?: string;
  onBack: () => void;
  onRefresh: () => void;
}

const number = (value?: number) => value === undefined ? "—" : value.toLocaleString("zh-CN");
const date = (value?: string) => value && !Number.isNaN(Date.parse(value)) ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "—";
const conditionLabels: Record<string, string> = { Ready: "实例就绪", GatewaySynced: "服务配置", PolicyApplied: "流量策略" };

function formatDuration(seconds?: number): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 60) return `${Math.floor(seconds)} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  if (hours < 24) return remMin ? `${hours} 小时 ${remMin} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

function isPodScheduled(pod: SwissPod, exactNodeName?: string): boolean {
  const phase = (pod.phase ?? "").toLowerCase();
  const boundNode = Boolean(pod.node?.trim() || exactNodeName?.trim());
  return boundNode && phase !== "failed" && phase !== "succeeded";
}

function formatGpuSummary(allocated?: number, requested?: number, loading?: boolean): string {
  if (allocated === undefined && requested === undefined) return loading ? "读取中…" : "—";
  if (allocated === undefined) return requested !== undefined ? `申请 ${number(requested)} 卡（已分配未知）` : "—";
  const req = requested ?? allocated;
  if (allocated === 0 && req > 0) return `0 卡（申请 ${number(req)} 卡）`;
  if (req > allocated) return `${number(allocated)} / ${number(req)} 卡`;
  return `${number(allocated)} 卡`;
}

function podStatus(pod: SwissPod): { label: string; variant: StatusVariant; animated?: boolean } {
  const phase = (pod.phase ?? "").toLowerCase();
  if (phase === "failed") return { label: "运行异常", variant: "error" };
  if (phase === "succeeded") return { label: "已结束", variant: "default" };
  if (phase === "pending") {
    return pod.node?.trim()
      ? { label: "启动中", variant: "info", animated: true }
      : { label: "调度中", variant: "warning", animated: true };
  }
  if (phase === "running") {
    return pod.ready
      ? { label: "就绪", variant: "success" }
      : { label: "启动中", variant: "info", animated: true };
  }
  return { label: pod.phase || "未知", variant: "default" };
}

function collectPodGroupNames(obj: SwissObject, target: Set<string>) {
  if (obj.ref.kind === "PodGroup" && obj.ref.name) target.add(obj.ref.name);
  const live = obj.live as Record<string, unknown> | undefined;
  if (!isRecord(live)) return;
  const checkAnnotations = (meta: unknown) => {
    if (!isRecord(meta) || !isRecord(meta.annotations)) return;
    const group = meta.annotations["scheduling.k8s.io/group-name"];
    if (typeof group === "string" && group.trim()) target.add(group.trim());
  };
  checkAnnotations(live.metadata);
  if (isRecord(live.spec)) {
    const spec: Record<string, unknown> = live.spec;
    if (isRecord(spec.template)) checkAnnotations(spec.template.metadata);
    if (isRecord(spec.leaderWorkerTemplate)) {
      const lwt = spec.leaderWorkerTemplate;
      if (isRecord(lwt.leaderTemplate)) checkAnnotations(lwt.leaderTemplate.metadata);
      if (isRecord(lwt.workerTemplate)) checkAnnotations(lwt.workerTemplate.metadata);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function describeClusterObject(obj: SwissObject): { status: { label: string; variant: StatusVariant }; summary: string } {
  if (obj.missing) return { status: { label: "已缺失", variant: "error" }, summary: "集群中未找到该资源对象" };
  if (obj.error) return { status: { label: "读取异常", variant: "warning" }, summary: obj.error };
  const live = obj.live;
  const liveStatus = isRecord(live?.status) ? (live.status as Record<string, unknown>) : undefined;
  const liveSpec = isRecord(live?.spec) ? (live.spec as Record<string, unknown>) : undefined;

  if (obj.ref.kind === "ModelRoute") {
    const ready = liveStatus?.ready === true;
    const conditions = Array.isArray(liveStatus?.conditions) ? liveStatus.conditions : [];
    const readyCond = conditions.find((c): c is Record<string, unknown> => isRecord(c) && c.type === "Ready");
    const routeKey = typeof liveStatus?.appliedRouteKey === "string" ? liveStatus.appliedRouteKey : "";
    const backends = typeof liveStatus?.backends === "number" ? liveStatus.backends : undefined;
    const cartPeers = typeof liveStatus?.cartPeers === "number" ? liveStatus.cartPeers : undefined;
    const parts = [
      routeKey ? routeKey.replace(/^session_route_/, "").replace(/\.conf$/, "") : "",
      backends !== undefined ? `${backends} 后端` : "",
      cartPeers !== undefined ? `${cartPeers} Cart` : "",
    ].filter(Boolean);
    const isOk = ready || readyCond?.status === "True" || Boolean(routeKey && (backends ?? 0) > 0);
    return {
      status: isOk ? { label: "已就绪", variant: "success" } : { label: "待就绪", variant: "info" },
      summary: parts.join(" · ") || (typeof readyCond?.message === "string" ? readyCond.message : "网关路由已配置"),
    };
  }

  if (obj.ref.kind === "LLMSLORequirement") {
    const minDep = isRecord(liveSpec?.minimumDeployment) ? liveSpec.minimumDeployment : undefined;
    const minVal = typeof minDep?.value === "number" ? minDep.value : undefined;
    const priority = typeof liveSpec?.priority === "number" ? liveSpec.priority : undefined;
    const parts = [
      minVal !== undefined ? `最低 ${minVal} 副本` : "",
      priority !== undefined ? `优先级 ${priority}` : "",
    ].filter(Boolean);
    return {
      status: { label: "已配置", variant: "success" },
      summary: parts.join(" · ") || "SLO 约束已生效",
    };
  }

  if (obj.ref.kind === "LLMScaler") {
    const current = typeof liveStatus?.currentReplicas === "number" ? liveStatus.currentReplicas : undefined;
    const desired = typeof liveStatus?.desiredReplicas === "number" ? liveStatus.desiredReplicas : undefined;
    const parts = [
      current !== undefined && desired !== undefined ? `当前 ${current} / 目标 ${desired} 副本` : "",
    ].filter(Boolean);
    return {
      status: { label: "已启用", variant: "success" },
      summary: parts.join(" · ") || "弹性伸缩策略运行中",
    };
  }

  const conditions = Array.isArray(liveStatus?.conditions) ? liveStatus.conditions : [];
  const readyCond = conditions.find((c): c is Record<string, unknown> => isRecord(c) && c.type === "Ready");
  if (readyCond) {
    const ok = readyCond.status === "True";
    return {
      status: ok ? { label: "已就绪", variant: "success" } : { label: "未就绪", variant: "warning" },
      summary: (typeof readyCond.message === "string" && readyCond.message) || (typeof readyCond.reason === "string" && readyCond.reason) || "—",
    };
  }
  return {
    status: { label: "正常", variant: "success" },
    summary: live?.generation !== undefined ? `代次 ${live.generation}` : "—",
  };
}

function engineSummary(service?: MemberService): string {
  const plan = service?.plan;
  if (!plan) return "";
  const values = planValues(plan);
  const image = isRecord(values.image) ? values.image : undefined;
  const tag = typeof image?.tag === "string" ? image.tag : "";
  return [plan.engine || plan.chart?.name, tag].filter(Boolean).join(" · ");
}

function podLogPath(basePath: string | undefined, podName: string): string | undefined {
  if (!basePath) return undefined;
  // Only Swiss inference detail routes (/inferences/...) implement tab=logs; the fallback MemberServiceDetail page does not.
  if (!basePath.startsWith("/inferences/")) return undefined;
  const sep = basePath.includes("?") ? "&" : "?";
  return `${basePath}${sep}${new URLSearchParams({ tab: "logs", pod: podName })}`;
}

export function FleetDetail({ fleet, memberApi, memberServicePath, playgroundPath, invocationScope, error, onBack, onRefresh }: FleetDetailProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const rawTab = search.get("tab") ?? "";
  const tab = ["members", "resources", "events", "status"].includes(rawTab) ? rawTab : "overview";
  const [invocationOpen, setInvocationOpen] = useState(false);
  const [reload, setReload] = useState(0);
  const [services, setServices] = useState<Map<string, MemberService>>();
  const [nodes, setNodes] = useState<SwissNode[]>();
  const [events, setEvents] = useState<(K8sEvent & { key: string; namespace: string })[]>();
  const [memberError, setMemberError] = useState("");
  const key = JSON.stringify([fleetModelKey(fleet), fleet.status?.members]);

  useEffect(() => {
    if (!memberApi) return;
    const request = new AbortController();
    setServices(undefined);
    setNodes(undefined);
    setEvents(undefined);
    setMemberError("");
    Promise.all([
      loadMemberServices(memberApi, fleet, request.signal, { includeResources: true }),
      memberApi.listNodes ? memberApi.listNodes(request.signal).catch(() => [] as SwissNode[]) : Promise.resolve([] as SwissNode[]),
    ]).then(([serviceResult, nodeResult]) => {
      if (request.signal.aborted) return;
      setServices(serviceResult);
      setNodes(nodeResult);

      const namespaceScopes = new Map<string, { releases: Set<string>; podNames: Set<string>; podGroupNames: Set<string>; dedicated: boolean }>();
      for (const service of serviceResult.values()) {
        if (!service.namespace) continue;
        const entry = namespaceScopes.get(service.namespace) ?? {
          releases: new Set<string>(),
          podNames: new Set<string>(),
          podGroupNames: new Set<string>(),
          dedicated: service.namespace === fleet.metadata.name,
        };
        if (service.release) entry.releases.add(service.release);
        for (const pod of service.status?.pods ?? []) entry.podNames.add(pod.name);
        for (const obj of service.objects ?? []) collectPodGroupNames(obj, entry.podGroupNames);
        namespaceScopes.set(service.namespace, entry);
      }
      if (!namespaceScopes.size) {
        setEvents([]);
        return;
      }
      void Promise.allSettled(
        [...namespaceScopes.entries()].map(async ([namespace, scope]) => {
          const result = await workloadApi.events(namespace, "");
          return (result.items ?? [])
            .filter((item) => {
              if (scope.dedicated) return true;
              if (scope.podNames.has(item.name)) return true;
              if (item.kind === "PodGroup" && scope.podGroupNames.has(item.name)) return true;
              for (const release of scope.releases) {
                if (item.name === release || item.name.startsWith(`${release}-`)) return true;
              }
              return false;
            })
            .map((item, idx) => ({
              ...item,
              namespace,
              key: `${namespace}/${item.kind}/${item.name}/${item.reason}/${item.lastTimestamp ?? idx}`,
            }));
        }),
      ).then((results) => {
        if (request.signal.aborted) return;
        const seen = new Set<string>();
        const merged = results
          .flatMap((result) => (result.status === "fulfilled" ? result.value : []))
          .filter((item) => {
            if (seen.has(item.key)) return false;
            seen.add(item.key);
            return true;
          })
          .sort((a, b) => {
            const warnDiff = Number(b.type === "Warning") - Number(a.type === "Warning");
            if (warnDiff !== 0) return warnDiff;
            return Date.parse(b.lastTimestamp || b.firstTimestamp || "") - Date.parse(a.lastTimestamp || a.firstTimestamp || "");
          });
        setEvents(merged);
      });
    }, () => {
      if (!request.signal.aborted) {
        setServices(new Map());
        setNodes([]);
        setEvents([]);
        setMemberError("无法读取推理服务与资源详情，请刷新重试。");
      }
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
  const endpoint = withdrawn ? undefined : fleetGatewayEndpoint(fleet.status?.endpoint);
  const isReady = status.variant === "success";
  const playgroundUrl = playgroundPath && isReady ? playgroundPath(fleetServiceName(fleet)) : undefined;
  const warningEvents = (events ?? []).filter((item) => item.type === "Warning");

  const nodeByName = useMemo(() => {
    const map = new Map<string, SwissNode>();
    for (const node of nodes ?? []) {
      if (node.Name) map.set(node.Name, node);
    }
    return map;
  }, [nodes]);

  const gpuByPod = useMemo(() => {
    const map = new Map<string, { gpus: number; gpuProduct: string; nodeName: string }>();
    for (const node of nodes ?? []) {
      for (const pod of node.gpuPods ?? []) {
        map.set(`${pod.namespace}/${pod.name}`, {
          gpus: pod.gpus,
          gpuProduct: node.GPUProduct,
          nodeName: pod.node || node.Name || "",
        });
      }
    }
    return map;
  }, [nodes]);

  const rows = fleet.spec.members.map((member) => {
    const live = fleet.status?.members?.find(({ name }) => name === member.name);
    const service = services?.get(member.name);
    const pods = service?.status?.pods ?? [];
    const recipeCardsPerReplica = service?.recipe?.totalGpus
      ?? (service?.recipe?.nodes && service?.recipe?.gpusPerNode
        ? service.recipe.nodes * service.recipe.gpusPerNode
        : undefined);
    const uniformGpusPerPod = !service?.recipe?.pd && service?.recipe?.gpusPerNode && service.recipe.gpusPerNode > 0
      ? service.recipe.gpusPerNode
      : undefined;
    const exactPodInfo = pods.map((pod) => (service ? gpuByPod.get(`${service.namespace}/${pod.name}`) : undefined));
    const exactPodGpus = exactPodInfo.map((entry) => entry?.gpus);
    const allPodsHaveExactGpus = pods.length > 0 && exactPodGpus.every((count): count is number => count !== undefined);
    const requestedGpus = service?.status?.total === 0 && pods.length === 0
      ? 0
      : allPodsHaveExactGpus
        ? exactPodGpus.reduce((sum, count) => sum + (count ?? 0), 0)
        : service?.recipe?.pd
          ? service.recipe.totalGpus
          : recipeCardsPerReplica !== undefined && service?.status?.total !== undefined
            ? recipeCardsPerReplica * service.status.total
            : undefined;
    let scheduledHasUnknownGpus = false;
    const allocatedGpus = pods.length > 0
      ? pods.reduce((sum, pod, index) => {
        if (!isPodScheduled(pod, exactPodInfo[index]?.nodeName)) return sum;
        const perPod = exactPodGpus[index] ?? uniformGpusPerPod;
        if (perPod === undefined) {
          scheduledHasUnknownGpus = true;
          return sum;
        }
        return sum + perPod;
      }, 0)
      : requestedGpus !== undefined ? 0 : undefined;
    const resolvedAllocatedGpus = scheduledHasUnknownGpus ? undefined : allocatedGpus;
    const memberNodes = [...new Set(pods.map((pod, index) => pod.node || exactPodInfo[index]?.nodeName).filter((n): n is string => Boolean(n)))];
    return { ...member, live, service, pods, gpus: resolvedAllocatedGpus, scheduledHasUnknownGpus, requestedGpus, memberNodes, recipeCardsPerReplica, uniformGpusPerPod };
  });
  type Row = (typeof rows)[number];

  interface PodResourceRow {
    key: string;
    pod: SwissPod;
    namespace: string;
    memberName: string;
    release?: string;
    servicePath?: string;
    hardwareModel: string;
    nodeInfo?: SwissNode;
    scheduled: boolean;
    gpus?: number;
    requestedGpus?: number;
    gpuProduct: string;
  }

  const podRows: PodResourceRow[] = rows.flatMap((row) =>
    row.pods.map((pod) => {
      const namespace = row.service?.namespace ?? fleet.metadata.namespace;
      const exact = gpuByPod.get(`${namespace}/${pod.name}`);
      const nodeName = pod.node || exact?.nodeName;
      const scheduled = isPodScheduled(pod, exact?.nodeName);
      const requested = exact?.gpus ?? row.uniformGpusPerPod;
      return {
        key: `${namespace}/${pod.name}`,
        pod,
        namespace,
        memberName: row.name,
        release: row.service?.release,
        servicePath: row.service && memberServicePath ? memberServicePath(row.service) : undefined,
        hardwareModel: row.hardware.model,
        nodeInfo: nodeName ? nodeByName.get(nodeName) : undefined,
        scheduled,
        gpus: scheduled ? requested : 0,
        requestedGpus: requested,
        gpuProduct: exact?.gpuProduct || row.hardware.model,
      };
    }),
  );

  interface ClusterObjectRow {
    key: string;
    kind: string;
    name: string;
    namespace: string;
    owner: string;
    ownerPath?: string;
    status: { label: string; variant: StatusVariant; animated?: boolean };
    summary: string;
    created?: string;
  }

  const clusterObjectRows: ClusterObjectRow[] = useMemo(() => {
    const items: ClusterObjectRow[] = [
      {
        key: `ModelFleet:${fleet.metadata.namespace}/${fleet.metadata.name}`,
        kind: "ModelFleet",
        name: fleet.metadata.name,
        namespace: fleet.metadata.namespace,
        owner: "模型服务自身",
        status: { label: statusLabel, variant: status.variant, animated: status.animated },
        summary: endpoint ? `入口 ${endpoint}` : withdrawn ? "已停止接收请求" : fleet.status?.endpoint?.trim() ? "网关地址格式无效" : "等待网关同步",
        created: fleet.metadata.creationTimestamp,
      },
    ];
    const seen = new Set<string>(items.map((item) => item.key));
    for (const row of rows) {
      const owner = row.service?.release ?? row.name;
      const ownerPath = row.service && memberServicePath ? memberServicePath(row.service) : undefined;
      for (const obj of row.service?.objects ?? []) {
        const objKey = `${obj.ref.kind}:${obj.ref.namespace}/${obj.ref.name}`;
        if (seen.has(objKey)) continue;
        seen.add(objKey);
        const described = describeClusterObject(obj);
        items.push({
          key: objKey,
          kind: obj.ref.kind,
          name: obj.ref.name,
          namespace: obj.ref.namespace,
          owner,
          ownerPath,
          status: described.status,
          summary: described.summary,
          created: obj.live?.created,
        });
      }
    }
    return items;
  }, [fleet, rows, memberServicePath, statusLabel, status.variant, status.animated, endpoint, withdrawn]);

  const loadingMembers = Boolean(memberApi && !services);
  const anyUnknownAllocated = rows.some((r) => r.scheduledHasUnknownGpus);
  const totalGpus = !anyUnknownAllocated && rows.some((r) => r.gpus !== undefined)
    ? rows.reduce((sum, r) => sum + (r.gpus ?? 0), 0)
    : undefined;
  const totalRequestedGpus = rows.some((r) => r.requestedGpus !== undefined)
    ? rows.reduce((sum, r) => sum + (r.requestedGpus ?? 0), 0)
    : undefined;
  const gpuSummaryText = formatGpuSummary(totalGpus, totalRequestedGpus, loadingMembers);
  const gpusByModel = useMemo(() => {
    const totals = new Map<string, { allocated?: number; unknown: boolean; requested: number }>();
    for (const row of rows) {
      if (row.gpus === undefined && row.requestedGpus === undefined) continue;
      const prev = totals.get(row.hardware.model) ?? { allocated: 0, unknown: false, requested: 0 };
      const unknown = prev.unknown || row.scheduledHasUnknownGpus || row.gpus === undefined;
      totals.set(row.hardware.model, {
        allocated: unknown ? undefined : (prev.allocated ?? 0) + (row.gpus ?? 0),
        unknown,
        requested: prev.requested + (row.requestedGpus ?? row.gpus ?? 0),
      });
    }
    return [...totals.entries()];
  }, [rows]);
  const readyPodCount = podRows.filter((r) => r.pod.ready).length;
  const uniqueNodes = [...new Set(podRows.map((r) => r.pod.node).filter((n): n is string => Boolean(n)))];

  const columns: ResourceColumn<Row>[] = [
    { key: "name", title: "推理服务", width: 230, render: ({ name, service }) => <div className="fleet:min-w-0">
      {service && memberServicePath ? <Link className="fleet:block fleet:truncate fleet:font-medium fleet:text-primary fleet:hover:underline" title={service.release} to={memberServicePath(service)}>{service.release}</Link> : <span>{name}</span>}
      <p className="fleet:mt-1 fleet:text-xs fleet:text-muted-foreground">{service?.namespace || "尚未关联推理服务"}</p>
    </div> },
    { key: "health", title: "服务健康", width: 115, render: ({ service }) => <FleetStatusIndicator {...memberHealth(service?.status, !!memberApi && !services)} size="sm" /> },
    { key: "hardware", title: "硬件 / 配方", width: 240, render: ({ hardware, service }) => <div className="fleet:space-y-1"><Badge variant="outline">{hardware.model}</Badge>
      {service?.recipe && <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-1"><Link className="fleet:block fleet:text-xs fleet:text-primary fleet:hover:underline" to={memberRecipePath(service.recipe)}>{service.recipe.modelLabel || service.recipe.model} · {service.recipe.variant}</Link>
        {(service.recipe.optimized || service.recipe.uplift !== undefined) && <TuningBadge uplift={service.recipe.uplift} />}
      </div>}
    </div> },
    { key: "gpus", title: "占用算力", width: 155, render: ({ gpus, requestedGpus, memberNodes }) => <div className="fleet:min-w-0">
      <div className="fleet:font-medium fleet:tabular-nums">{formatGpuSummary(gpus, requestedGpus)}</div>
      {memberNodes.length > 0 && <p className="fleet:mt-0.5 fleet:truncate fleet:text-xs fleet:text-muted-foreground" title={memberNodes.join(", ")}>{memberNodes.join(", ")}</p>}
    </div> },
    { key: "replicas", title: "就绪 / 总副本", width: 115, align: "right", render: ({ live, service }) => `${number(live?.readyReplicas)} / ${number(service?.status?.total)}` },
    { key: "capacity", title: "并发容量", width: 95, align: "right", render: ({ live }) => number(live?.maxConcurrency) },
    { key: "tier", title: "优先级", width: 85, align: "right", render: ({ live }) => number(live?.tier) },
    { key: "weight", title: "实际权重", width: 95, align: "right", render: ({ live }) => number(live?.effectiveWeight) },
    { key: "enabled", title: "流量状态", width: 105, render: ({ disabled, live }) => <FleetStatusIndicator size="sm" variant={disabled || live?.phase === "Disabled" ? "default" : live?.phase === "Ready" ? "success" : live?.phase === "NotFound" ? "error" : live?.phase === "Degraded" ? "warning" : "info"} label={disabled || live?.phase === "Disabled" ? "已禁用" : live?.phase === "Ready" ? "已就绪" : live?.phase === "Degraded" ? "未就绪" : live?.phase === "NotFound" ? "路由不存在" : "待同步"} /> },
  ];

  const podColumns: ResourceColumn<PodResourceRow>[] = [
    { key: "pod", title: "实例名称（Pod）", width: 220, render: ({ pod, namespace }) => <div className="fleet:min-w-0">
      <div className="fleet:truncate fleet:font-mono fleet:text-xs fleet:font-medium fleet:text-foreground" title={pod.name}>{pod.name}</div>
      <div className="fleet:mt-0.5 fleet:truncate fleet:text-xs fleet:text-muted-foreground" title={pod.message || namespace}>{pod.message || namespace}</div>
    </div> },
    { key: "service", title: "所属推理服务", width: 165, render: ({ release, memberName, servicePath }) => servicePath && release
      ? <Link className="fleet:block fleet:truncate fleet:font-medium fleet:text-primary fleet:hover:underline" title={release} to={servicePath}>{release}</Link>
      : <span className="fleet:truncate">{release || memberName}</span> },
    { key: "status", title: "运行状态", width: 95, render: ({ pod }) => {
      const st = podStatus(pod);
      return <div className="fleet:space-y-0.5">
        <FleetStatusIndicator size="sm" variant={st.variant} animated={st.animated} label={st.label} />
        {pod.phase && <div className="fleet:text-[11px] fleet:text-muted-foreground">{pod.phase}</div>}
      </div>;
    } },
    { key: "node", title: "调度节点", width: 175, render: ({ pod, nodeInfo }) => {
      if (!pod.node) return <span className="fleet:text-muted-foreground">待调度</span>;
      const nodeUsed = nodeInfo?.gpusUsed !== undefined ? `已用 ${nodeInfo.gpusUsed}/${nodeInfo.GPUs} 卡` : nodeInfo?.GPUs ? `共 ${nodeInfo.GPUs} 卡` : "";
      const sub = [nodeInfo?.InternalIP, nodeUsed].filter(Boolean).join(" · ");
      return <div className="fleet:min-w-0">
        <div className="fleet:flex fleet:items-center fleet:gap-1.5">
          <span className="fleet:truncate fleet:font-medium">{pod.node}</span>
          {nodeInfo && <Badge variant={nodeInfo.Ready ? "outline" : "destructive"} className="fleet:h-4 fleet:px-1 fleet:text-[10px] fleet:font-normal">{nodeInfo.Ready ? "就绪" : "异常"}</Badge>}
        </div>
        {sub && <div className="fleet:mt-0.5 fleet:truncate fleet:text-xs fleet:text-muted-foreground">{sub}</div>}
      </div>;
    } },
    { key: "gpu", title: "占用 GPU", width: 205, render: ({ scheduled, gpus, requestedGpus, gpuProduct }) => <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-1">
      <span className={`fleet:font-medium fleet:tabular-nums ${!scheduled && (requestedGpus ?? 0) > 0 ? "fleet:text-muted-foreground" : ""}`}>
        {scheduled
          ? (gpus !== undefined ? `${number(gpus)} 卡` : "—")
          : requestedGpus !== undefined
            ? `0 / ${number(requestedGpus)} 卡（未调度）`
            : "0 卡"}
      </span>
      <Badge variant="outline" className="fleet:max-w-[140px] fleet:truncate fleet:font-normal">{gpuProduct}</Badge>
    </div> },
    { key: "restarts", title: "重启", width: 65, align: "right", render: ({ pod }) => <span className={pod.restarts ? "fleet:font-medium fleet:tabular-nums fleet:text-warning" : "fleet:tabular-nums"}>{number(pod.restarts)}</span> },
    { key: "age", title: "运行时长", width: 95, align: "right", render: ({ scheduled, pod }) => {
      if (!scheduled) {
        return (
          <Tooltip>
            <TooltipTrigger render={<span className="fleet:cursor-default fleet:text-xs fleet:text-muted-foreground" />}>
              未启动
            </TooltipTrigger>
            <TooltipContent>
              {pod.ageSeconds !== undefined ? `Pod 已创建等待 ${formatDuration(pod.ageSeconds)}，尚未调度运行` : "Pod 尚未调度运行"}
            </TooltipContent>
          </Tooltip>
        );
      }
      return <span className="fleet:tabular-nums fleet:text-muted-foreground">{formatDuration(pod.ageSeconds)}</span>;
    } },
    { key: "actions", title: "操作", width: 80, align: "right", fixed: "right", render: ({ servicePath, pod }) => {
      const logUrl = podLogPath(servicePath, pod.name);
      return logUrl ? <Link className="fleet:text-xs fleet:font-medium fleet:text-primary fleet:hover:underline" to={logUrl}>查看日志</Link> : <span className="fleet:text-xs fleet:text-muted-foreground">—</span>;
    } },
  ];

  const objectColumns: ResourceColumn<ClusterObjectRow>[] = [
    { key: "kind", title: "资源类型", width: 170, render: ({ kind }) => <Badge variant="outline" className="fleet:font-mono fleet:text-xs fleet:font-normal">{kind}</Badge> },
    { key: "name", title: "资源名称", width: 240, render: ({ name, namespace }) => <div className="fleet:min-w-0">
      <div className="fleet:truncate fleet:font-medium" title={name}>{name}</div>
      <div className="fleet:mt-0.5 fleet:truncate fleet:text-xs fleet:text-muted-foreground">{namespace}</div>
    </div> },
    { key: "owner", title: "所属服务", width: 200, render: ({ owner, ownerPath }) => ownerPath
      ? <Link className="fleet:block fleet:truncate fleet:text-primary fleet:hover:underline" title={owner} to={ownerPath}>{owner}</Link>
      : <span className="fleet:text-muted-foreground">{owner}</span> },
    { key: "status", title: "状态", width: 110, render: ({ status: st }) => <FleetStatusIndicator size="sm" variant={st.variant} animated={st.animated} label={st.label} /> },
    { key: "summary", title: "状态说明", width: 280, render: ({ summary }) => <span className="fleet:block fleet:truncate fleet:text-xs fleet:text-muted-foreground" title={summary}>{summary}</span> },
    { key: "created", title: "创建时间", width: 165, render: ({ created }) => <span className="fleet:tabular-nums fleet:text-xs fleet:text-muted-foreground">{date(created)}</span> },
  ];

  const eventColumns: ResourceColumn<K8sEvent & { key: string; namespace: string }>[] = [
    { key: "type", title: "级别", width: 85, render: (ev) => <Badge variant={ev.type === "Warning" ? "warning" : "outline"}>{ev.type === "Warning" ? "告警" : "正常"}</Badge> },
    { key: "object", title: "关联对象", width: 220, render: (ev) => <div className="fleet:min-w-0">
      <div className="fleet:truncate fleet:font-mono fleet:text-xs fleet:font-medium" title={`${ev.kind}/${ev.name}`}>{ev.kind}/{ev.name}</div>
      <div className="fleet:mt-0.5 fleet:truncate fleet:text-xs fleet:text-muted-foreground">{ev.namespace}</div>
    </div> },
    { key: "reason", title: "原因", width: 150, render: (ev) => <span className="fleet:font-medium fleet:text-xs">{ev.reason || "—"}</span> },
    { key: "message", title: "事件详情", width: 380, render: (ev) => <span className="fleet:block fleet:whitespace-normal fleet:break-words fleet:text-xs fleet:text-muted-foreground">{ev.message || "—"}</span> },
    { key: "count", title: "次数", width: 65, align: "right", render: (ev) => <span className="fleet:tabular-nums">{number(ev.count)}</span> },
    { key: "time", title: "最近发生", width: 165, render: (ev) => <span className="fleet:tabular-nums fleet:text-xs fleet:text-muted-foreground">{date(ev.lastTimestamp || ev.firstTimestamp)}</span> },
  ];

  const models = [...new Set([...services?.values() ?? []].flatMap(({ recipe }) => recipe ? [recipe.modelLabel || recipe.model] : []))];
  const engines = [...new Set([...services?.values() ?? []].map((s) => engineSummary(s)).filter(Boolean))];
  const weightPaths = [...new Set([...services?.values() ?? []].map((s) => s.plan ? planWeightPath(s.plan) : undefined).filter((p): p is string => Boolean(p)))];
  const hardware = [...new Set(fleet.spec.members.map(({ hardware }) => hardware.model))];
  const modelIncomplete = rows.some(({ service }) => !service?.recipe);
  const refresh = () => { onRefresh(); setReload((value) => value + 1); };

  const headerActions = [
    ...(playgroundUrl ? [{ key: "playground", label: "打开实验场", onClick: () => navigate(playgroundUrl) }] : []),
    { key: "invoke", label: "调用示例", onClick: () => setInvocationOpen(true) },
    { key: "refresh", label: "刷新", onClick: refresh },
  ];

  return <div className="fleet:h-full fleet:overflow-auto fleet:bg-surface-page">
    <div className="fleet:flex fleet:flex-col fleet:gap-4 fleet:p-4">
      {error && <Alert variant="warning"><AlertDescription>刷新失败，当前显示上次读取的数据。{error}</AlertDescription></Alert>}
      <Tabs value={tab} onValueChange={setTab} className="fleet:flex-col fleet:gap-4">
        <DetailHeader title={fleetServiceName(fleet)} onBack={onBack} backLabel="模型服务"
          status={{ tone: status.variant, label: statusLabel, animated: status.animated }}
          notice={status.message || status.reason || status.stage ? { tone: status.variant, title: status.message || stageLabel || statusLabel, detail: status.reason } : undefined}
          actions={headerActions}
          meta={[
            { label: "推理服务", value: `${fleet.spec.members.length} 个 · ${hardware.length} 种硬件` },
            { label: "占用算力", value: gpuSummaryText },
            { label: "就绪副本", value: number(fleet.status?.totalCapacity?.readyReplicas) },
            { label: "并发容量", value: number(fleet.status?.totalCapacity?.maxConcurrency) },
          ]} />
        {!isReady && warningEvents.length > 0 && (
          <Alert variant="warning">
            <AlertDescription className="fleet:flex fleet:flex-wrap fleet:items-start fleet:justify-between fleet:gap-2">
              <div className="fleet:min-w-0 fleet:flex-1 fleet:space-y-1">
                <p className="fleet:text-xs fleet:font-semibold">
                  检测到 {warningEvents.length} 条调度/运行告警（{warningEvents[0].kind} · {warningEvents[0].reason}）
                </p>
                <p className="fleet:break-words fleet:text-xs">{warningEvents[0].message}</p>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={() => setTab("events")}>
                查看全部事件
              </Button>
            </AlertDescription>
          </Alert>
        )}
        <PanelTabs items={[
          { value: "overview", label: "概览" },
          { value: "members", label: "推理服务", count: rows.length },
          { value: "resources", label: "资源状态", count: podRows.length || clusterObjectRows.length },
          { value: "events", label: "调度与事件", count: events?.length },
          { value: "status", label: "运行状态" },
        ]} />
        <TabsContent value="overview">
          <div className="fleet:grid fleet:items-start fleet:gap-4 fleet:lg:grid-cols-[minmax(0,1fr)_22rem]">
            <div className="fleet:min-w-0 fleet:space-y-4">
              <SectionCard title="基本信息"><PropertyList columns={1} labelClassName="fleet:w-24" valueClassName="fleet:whitespace-normal fleet:break-all" items={[
                { label: "服务名称", value: fleetServiceName(fleet) },
                { label: "模型", value: models.length ? `${models.join("、")}${modelIncomplete ? "（部分未知）" : ""}` : loadingMembers ? "读取中…" : "—" },
                ...(engines.length ? [{ label: "推理引擎", value: engines.join("、") }] : []),
                ...(weightPaths.length ? [{ label: "权重目录", value: <code className="fleet:text-xs">{weightPaths.join("、")}</code> }] : []),
                { label: "Fleet 名称", value: fleet.metadata.name },
                { label: "命名空间", value: fleet.metadata.namespace },
                { label: "创建时间", value: date(fleet.metadata.creationTimestamp) },
              ]} /></SectionCard>
              <SectionCard title="模型服务调用" actions={<div className="fleet:flex fleet:items-center fleet:gap-2">
                {playgroundUrl && <Button variant="outline" size="sm" onClick={() => navigate(playgroundUrl)}>打开实验场</Button>}
                <Button variant="outline" size="sm" onClick={() => setInvocationOpen(true)}>调用示例</Button>
              </div>}>
                {endpoint && <PropertyList columns={1} labelClassName="fleet:w-24" valueClassName="fleet:whitespace-normal fleet:break-all" items={[
                  { label: "网关 API 地址", value: <span className="fleet:inline-flex fleet:items-center fleet:gap-2"><code>{endpoint}</code><CopyButton text={endpoint} aria-label="复制访问地址" /></span> },
                  { label: "调用模型名", value: <span className="fleet:inline-flex fleet:items-center fleet:gap-2"><code>{fleetServiceName(fleet)}</code><CopyButton text={fleetServiceName(fleet)} aria-label="复制模型名称" /></span> },
                ]} />}
                {withdrawn ? <p className="fleet:text-sm fleet:text-muted-foreground">模型服务已停止接收请求。</p>
                  : <GatewayNotice endpoint={endpoint} published={fleet.status?.endpoint} />}
              </SectionCard>
            </div>
            <div className="fleet:space-y-4">
              <SectionCard title="算力与容量" hint="并发容量是就绪推理服务的最大并发请求数之和，不代表实时请求数或吞吐。" actions={<div className="fleet:flex fleet:items-center fleet:gap-1.5">
                <Button variant="outline" size="sm" onClick={() => setTab("resources")}>资源状态</Button>
                <Button variant="outline" size="sm" onClick={() => setTab("members")}>推理服务</Button>
              </div>}>
                <PropertyList columns={1} labelClassName="fleet:w-24" items={[
                  { label: "启用服务", value: `${rows.filter(({ disabled }) => !disabled).length} / ${rows.length}` },
                  { label: "占用算力", value: gpuSummaryText },
                  { label: "运行实例", value: podRows.length ? `${readyPodCount} / ${podRows.length} 就绪` : loadingMembers ? "读取中…" : "—" },
                  { label: "就绪副本", value: number(fleet.status?.totalCapacity?.readyReplicas) },
                  { label: "并发容量", value: number(fleet.status?.totalCapacity?.maxConcurrency) },
                ]} />
                <div className="fleet:mt-4 fleet:flex fleet:flex-wrap fleet:gap-1.5">
                  {gpusByModel.length > 0
                    ? gpusByModel.map(([model, cards]) => (
                      <Badge variant="outline" key={model}>
                        {model} × {cards.allocated !== undefined
                          ? `${cards.allocated}${cards.requested > cards.allocated ? ` / ${cards.requested}` : ""}`
                          : `申请 ${cards.requested}`}
                      </Badge>
                    ))
                    : hardware.map((model) => <Badge variant="outline" key={model}>{model}</Badge>)}
                </div>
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
          {(memberError || !memberApi) && <Alert variant="warning" className="fleet:mb-4"><AlertDescription>{memberError || "当前无法读取推理服务部署详情，仅展示 Fleet 上报的数据。"}</AlertDescription></Alert>}
          <p className="fleet:mb-3 fleet:text-xs fleet:text-muted-foreground">优先级数值越小越优先，同级推理服务按实际权重分配流量；并发容量为配置上限。</p>
          <ResourceTable data={rows} columns={columns} rowKey="name" showRefresh onRefresh={refresh} emptyTitle="暂无推理服务" />
        </TabsContent>
        <TabsContent value="resources">
          <div className="fleet:space-y-4">
            {(memberError || !memberApi) && <Alert variant="warning"><AlertDescription>{memberError || "当前无法读取集群实例与节点资源状态，仅展示模型服务自身资源。"}</AlertDescription></Alert>}
            <div className="fleet:grid fleet:gap-3 fleet:sm:grid-cols-2 fleet:lg:grid-cols-4">
              <div className="fleet:rounded-lg fleet:border fleet:border-border fleet:bg-card fleet:p-4">
                <div className="fleet:text-xs fleet:text-muted-foreground">已分配 GPU</div>
                <div className="fleet:mt-1 fleet:text-xl fleet:font-semibold fleet:tabular-nums">{gpuSummaryText}</div>
                <div className="fleet:mt-1 fleet:truncate fleet:text-xs fleet:text-muted-foreground" title={hardware.join(" / ")}>
                  {gpusByModel.length
                    ? gpusByModel.map(([m, c]) => `${m} × ${c.allocated !== undefined ? `${c.allocated}${c.requested > c.allocated ? `/${c.requested}` : ""}` : `申请 ${c.requested}`}`).join(" · ")
                    : hardware.join(" · ") || "—"}
                </div>
              </div>
              <div className="fleet:rounded-lg fleet:border fleet:border-border fleet:bg-card fleet:p-4">
                <div className="fleet:text-xs fleet:text-muted-foreground">推理实例（Pod）</div>
                <div className="fleet:mt-1 fleet:text-xl fleet:font-semibold fleet:tabular-nums">{loadingMembers ? "读取中…" : `${readyPodCount} / ${podRows.length}`}</div>
                <div className="fleet:mt-1 fleet:text-xs fleet:text-muted-foreground">
                  {podRows.length ? `${readyPodCount} 个就绪，${podRows.length - readyPodCount} 个未就绪` : "暂无关联运行实例"}
                </div>
              </div>
              <div className="fleet:rounded-lg fleet:border fleet:border-border fleet:bg-card fleet:p-4">
                <div className="fleet:text-xs fleet:text-muted-foreground">调度节点</div>
                <div className="fleet:mt-1 fleet:text-xl fleet:font-semibold fleet:tabular-nums">{loadingMembers ? "读取中…" : `${uniqueNodes.length} 个`}</div>
                <div className="fleet:mt-1 fleet:truncate fleet:text-xs fleet:text-muted-foreground" title={uniqueNodes.join(", ")}>
                  {uniqueNodes.length ? uniqueNodes.join("、") : "暂无已调度节点"}
                </div>
              </div>
              <div className="fleet:rounded-lg fleet:border fleet:border-border fleet:bg-card fleet:p-4">
                <div className="fleet:text-xs fleet:text-muted-foreground">关联平台资源</div>
                <div className="fleet:mt-1 fleet:text-xl fleet:font-semibold fleet:tabular-nums">{loadingMembers ? "读取中…" : `${clusterObjectRows.length} 个`}</div>
                <div className="fleet:mt-1 fleet:truncate fleet:text-xs fleet:text-muted-foreground">
                  {[...new Set(clusterObjectRows.map((o) => o.kind))].join(" · ")}
                </div>
              </div>
            </div>

            <SectionCard title="算力与推理实例（Pod）" summary={loadingMembers ? "读取中…" : `共 ${podRows.length} 个实例`}>
              <ResourceTable
                data={podRows}
                columns={podColumns}
                rowKey="key"
                loading={loadingMembers}
                showRefresh
                onRefresh={refresh}
                emptyTitle={withdrawn ? "模型服务已关闭，当前无运行实例" : "暂未读取到关联的 Pod 实例"}
              />
            </SectionCard>

            <SectionCard title="关联平台资源" summary={`共 ${clusterObjectRows.length} 个对象`}>
              <ResourceTable
                data={clusterObjectRows}
                columns={objectColumns}
                rowKey="key"
                loading={loadingMembers}
                showRefresh
                onRefresh={refresh}
                emptyTitle="暂无关联平台资源"
              />
            </SectionCard>
          </div>
        </TabsContent>
        <TabsContent value="events">
          <SectionCard
            title="集群调度与运行事件"
            summary={events === undefined ? "读取中…" : `共 ${events.length} 条${warningEvents.length ? ` · ${warningEvents.length} 条告警` : ""}`}
          >
            <ResourceTable
              data={events ?? []}
              columns={eventColumns}
              rowKey="key"
              loading={events === undefined}
              showRefresh
              onRefresh={refresh}
              emptyTitle="暂无相关集群事件"
            />
          </SectionCard>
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
    {invocationOpen && (
      <FleetInvocationSheet
        fleet={fleet}
        scope={invocationScope}
        withdrawn={withdrawn}
        ready={isReady}
        playgroundUrl={playgroundUrl}
        onClose={() => setInvocationOpen(false)}
      />
    )}
  </div>;
}
