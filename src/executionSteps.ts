import type { Execution } from "./creation";

export type ExecutionStepState = "done" | "active" | "failed" | "pending";

export interface ExecutionStep {
  id: string;
  title: string;
  description?: string;
  statusLabel: string;
  state: ExecutionStepState;
  error?: string;
}

/**
 * Build the complete ordered top-to-bottom list of creation/append steps
 * directly from live Execution state. Completed steps carry `state: "done"`.
 */
export function buildExecutionSteps(execution: Execution, running: boolean): ExecutionStep[] {
  const completed = execution.phase === "complete";
  const appending = execution.mode === "append";
  const failed = execution.phase === "failed";
  const steps: ExecutionStep[] = [];

  const memberById = new Map(execution.members.map((item) => [item.id, item]));
  const anyMemberStarted = execution.members.some((item) => item.phase !== "pending");
  const anyMemberActive = execution.members.some((item) => item.phase === "installing" || item.phase === "waiting-route");
  const allMembersReady = execution.members.every((item) => item.phase === "ready");
  const firstPendingMemberId = execution.preview.members.find((member) => {
    const phase = memberById.get(member.id)?.phase ?? "pending";
    return phase === "pending";
  })?.id;

  const namespaceReady = !execution.namespacePreparation || execution.namespacePreparation === "ready" || completed;

  if (execution.namespacePreparation !== undefined) {
    let state: ExecutionStepState;
    let statusLabel: string;
    let error: string | undefined;

    if (completed || execution.namespacePreparation === "ready") {
      state = "done";
      statusLabel = "已完成";
    } else if (failed && !anyMemberStarted) {
      state = "failed";
      statusLabel = "需要处理";
      error = execution.error;
    } else if (execution.namespacePreparation === "preparing" || (running && execution.phase === "installing")) {
      state = "active";
      statusLabel = "准备中";
    } else {
      state = "pending";
      statusLabel = "待执行";
    }

    steps.push({
      id: "namespace-prepare",
      title: appending ? "核验服务命名空间与访问权限" : "准备服务命名空间与访问权限",
      description: `命名空间 ${execution.preview.input.namespace}`,
      statusLabel,
      state,
      error,
    });
  }

  for (const member of execution.preview.members) {
    const status = memberById.get(member.id);
    const phase = status?.phase ?? "pending";
    const meta = `${member.namespace} · ${member.device} · ${member.variant}${member.version ? ` ${member.version}` : ""}`;
    const failedAtRoute = phase === "failed" && Boolean(status?.revision) && !status?.modelRouteRef;

    // 1) Install inference instance
    let installState: ExecutionStepState;
    let installLabel: string;
    let installError: string | undefined;

    if (completed || phase === "waiting-route" || phase === "ready" || failedAtRoute) {
      installState = "done";
      installLabel = "已完成";
    } else if (phase === "failed") {
      installState = "failed";
      installLabel = "需要处理";
      installError = status?.error;
    } else if (phase === "installing") {
      installState = running ? "active" : "failed";
      installLabel = running ? "安装中" : "已暂停";
      installError = running ? undefined : status?.error;
    } else if (running && namespaceReady && !anyMemberActive && execution.phase === "installing" && member.id === firstPendingMemberId) {
      installState = "active";
      installLabel = "检查部署中";
    } else {
      installState = "pending";
      installLabel = "待执行";
    }

    steps.push({
      id: `member-install:${member.id}`,
      title: `安装推理实例 ${member.release}`,
      description: meta,
      statusLabel: installLabel,
      state: installState,
      error: installError,
    });

    // 2) Verify member ModelRoute
    let routeState: ExecutionStepState;
    let routeLabel: string;
    let routeError: string | undefined;

    if (completed || phase === "ready") {
      routeState = "done";
      routeLabel = "已确认";
    } else if (failedAtRoute) {
      routeState = "failed";
      routeLabel = "需要处理";
      routeError = status?.error;
    } else if (phase === "waiting-route") {
      routeState = running ? "active" : "failed";
      routeLabel = running ? "等待路由" : "待确认";
      routeError = running ? undefined : status?.error;
    } else {
      routeState = "pending";
      routeLabel = "待执行";
    }

    steps.push({
      id: `member-route:${member.id}`,
      title: `确认成员路由 ${member.release}`,
      description: status?.modelRouteRef ? `ModelRoute: ${status.modelRouteRef}` : "等待推理实例生成可用的 ModelRoute",
      statusLabel: routeLabel,
      state: routeState,
      error: routeError,
    });
  }

  // Publish / append ModelFleet
  let publishState: ExecutionStepState;
  let publishLabel: string;
  let publishError: string | undefined;

  if (completed) {
    publishState = "done";
    publishLabel = "已完成";
  } else if (execution.phase === "publishing") {
    publishState = running ? "active" : "failed";
    publishLabel = running ? (appending ? "合入中" : "发布中") : "待重试";
  } else if (failed && namespaceReady && allMembersReady) {
    publishState = "failed";
    publishLabel = appending ? "合入失败" : "发布失败";
    publishError = execution.error;
  } else {
    publishState = "pending";
    publishLabel = "待执行";
  }

  steps.push({
    id: "fleet-publish",
    title: appending ? `合入模型服务 ${execution.preview.input.fleetName}` : `发布模型服务 ${execution.preview.input.fleetName}`,
    description: `Fleet 命名空间 ${execution.preview.fleetNamespace} · 服务名称 ${execution.preview.input.modelName}`,
    statusLabel: publishLabel,
    state: publishState,
    error: publishError,
  });

  // Final completion milestone
  steps.push({
    id: "complete",
    title: appending ? "资源配置已下发" : "部署配置已下发",
    description: completed
      ? "部署配置已下发，正在拉起推理实例。可在服务详情页查看调度事件与启动进度。"
      : "配置下发完成后将跳转至服务详情页查看实例拉起进度",
    statusLabel: completed ? "已完成" : "待完成",
    state: completed ? "done" : "pending",
  });

  return steps;
}
