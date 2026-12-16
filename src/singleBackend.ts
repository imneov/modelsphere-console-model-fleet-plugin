import type { FleetApi, FleetTarget } from "./api";
import type { Execution, OperationActor } from "./creation";

export async function resolveTargetApi(api: FleetApi, signal?: AbortSignal): Promise<{ api: FleetApi; defaultTarget: string; target?: FleetTarget }> {
  const { defaultTarget, items } = await api.loadTargets(signal);
  const current = items.find(({ id }) => id === defaultTarget);
  if (current && current.id && current.id !== "default" && current.swissPrefix.startsWith("/api/inference-fleets/targets/")) {
    return { api: api.forTarget(current), defaultTarget, target: current };
  }
  return { api, defaultTarget, target: current };
}

export async function loadSingleBackend(api: FleetApi, signal?: AbortSignal): Promise<FleetTarget> {
  const { defaultTarget, items } = await api.loadTargets(signal);
  const current = items.find(({ id }) => id === defaultTarget);
  const remote = Boolean(current && current.id && current.id !== "default" && current.swissPrefix.startsWith("/api/inference-fleets/targets/"));
  return {
    id: remote ? current!.id : "",
    label: remote ? current!.label : "当前集群",
    swissPrefix: remote ? current!.swissPrefix : (current?.swissPrefix ? "/oapis/swiss.modelsphere.dev/v1alpha1" : ""),
    canDeploy: current?.canDeploy ?? false,
    canShutdown: current?.canShutdown ?? false,
    canDelete: current?.canDelete ?? false,
    shutdownAvailable: current?.shutdownAvailable,
    ...(current?.consoleAccessSite && { consoleAccessSite: current.consoleAccessSite }),
  };
}

export function bindSingleBackend(execution: Execution, actor: OperationActor, context: Awaited<ReturnType<FleetApi["loadRecoveryContext"]>>, defaultTargetId?: string): Execution {
  if (execution.actor.origin !== actor.origin || execution.actor.username !== actor.username
    || (execution.preview.targetId !== undefined && execution.preview.targetId !== defaultTargetId)
    || execution.preview.clusterName !== context.clusterName || execution.preview.fleetNamespace !== context.fleetNamespace) {
    throw new Error("创建记录与当前账号、站点或 Fleet 命名空间不一致。请切回原环境继续。");
  }
  return { ...execution, preview: { ...execution.preview, targetId: context.targetId } };
}
