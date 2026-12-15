import { apiFetch, ApiError, type PlaygroundExternalTarget, type PlaygroundTargetProvider } from "@modelsphere/plugin-sdk";
import { joinTargets, type DeploymentSource, type FleetTargetSource, type RouteModels, type Target } from "./playgroundTargets";
import { INSTANCES_TAB_PATH } from "./inferences/path";

const DEPLOYMENTS = "/oapis/swiss.modelsphere.dev/v1alpha1/deployments?page=1&perPage=100";
const ROUTES = "/oapis/router.modelsphere.dev/v1alpha1/routes";
const FLEETS = "/oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleets";

async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await apiFetch(path, { method: "GET", signal });
  if (!response.ok) throw new ApiError(response.status, (await response.text()) || response.statusText);
  return response.json() as Promise<T>;
}

function externalTarget(target: Target): PlaygroundExternalTarget {
  const detailName = target.kind === "fleet" ? target.fleetName! : target.release;
  const detailBase = target.kind === "fleet" ? "/inference-fleets" : "/inferences";
  return {
    id: target.id,
    modelName: target.model,
    label: target.serviceName || target.release,
    status: target.ready ? "ready" : "unavailable",
    route: target.route,
    detailPath: `${detailBase}/${encodeURIComponent(detailName)}/details?${new URLSearchParams({ namespace: target.namespace })}`,
    meta: {
      kind: target.kind,
      namespace: target.namespace,
      release: target.release,
      fleetName: target.fleetName,
      catalogModel: target.catalogModel,
      version: target.version,
      variant: target.variant,
      reason: target.reason,
    },
  };
}

export const playgroundProvider: PlaygroundTargetProvider = {
  id: "inferences",
  permission: "swiss.view",
  catalogPath: "/inferences/catalog",
  managePath: INSTANCES_TAB_PATH,
  async load({ signal }) {
    const [deployments, routes, fleets] = await Promise.allSettled([
      get<{ deployments?: DeploymentSource[] }>(DEPLOYMENTS, signal),
      get<{ routes?: RouteModels[] }>(ROUTES, signal),
      get<{ items?: FleetTargetSource[] }>(FLEETS, signal),
    ]);
    // Only missing/unavailable backends can be omitted. A 403 on the separately
    // permissioned inference-fleets backend is also non-fatal when the swiss.view
    // deployments request succeeded, so Swiss-only users keep their valid targets.
    if (deployments.status === "rejected" && !(deployments.reason instanceof ApiError && [404, 503].includes(deployments.reason.status))) {
      throw deployments.reason;
    }
    const fleetForbiddenWithSwiss = deployments.status === "fulfilled"
      && fleets.status === "rejected"
      && fleets.reason instanceof ApiError
      && fleets.reason.status === 403;
    if (fleets.status === "rejected" && !fleetForbiddenWithSwiss && !(fleets.reason instanceof ApiError && [404, 503].includes(fleets.reason.status))) {
      throw fleets.reason;
    }
    if (deployments.status === "rejected" && fleets.status === "rejected") {
      if (routes.status === "rejected" && !(routes.reason instanceof ApiError && [404, 503].includes(routes.reason.status))) {
        throw routes.reason;
      }
      const models = await get<{ data?: { id: string }[] }>("/v1/models", signal);
      return (models.data ?? []).map((model) => ({ id: `router:${model.id}`, modelName: model.id, label: model.id, status: "ready" }));
    }
    if (routes.status === "rejected") throw routes.reason;
    return joinTargets(
      deployments.status === "fulfilled" ? deployments.value.deployments ?? [] : [],
      routes.value.routes ?? [],
      fleets.status === "fulfilled" ? fleets.value.items ?? [] : undefined,
    ).map(externalTarget);
  },
};
