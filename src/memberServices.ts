import { normalizedRoute, type Fleet, type FleetApi, type MemberRecipe, type ReleaseReference, type SwissDeployment, type SwissObject, type SwissPlan, type SwissReleaseStatus } from "./api";

export interface MemberService extends ReleaseReference {
  status?: SwissReleaseStatus;
  deployment?: SwissDeployment;
  recipe?: MemberRecipe;
  objects?: SwissObject[];
  plan?: SwissPlan;
}

export function memberRecipePath(recipe: MemberRecipe) {
  const query = new URLSearchParams();
  if (recipe.catalogName) query.set("catalog", recipe.catalogName);
  query.set("variant", recipe.variant);
  return `/inferences/catalog/${encodeURIComponent(recipe.model)}?${query}`;
}

export function fleetServiceName(fleet: Fleet) {
  return fleet.spec.modelName?.trim() || fleet.metadata.name;
}

export interface FleetModels {
  names: string[];
  incomplete: boolean;
}

export function fleetModelKey(fleet: Fleet) {
  return JSON.stringify([
    fleet.metadata.uid, fleet.metadata.generation, fleet.spec.members,
    fleet.creation?.request.members, fleet.status?.members?.map(({ name, path }) => [name, path]),
  ]);
}

export async function loadFleetModels(api: FleetApi, fleets: Fleet[], signal: AbortSignal, onLoad: (key: string, models: FleetModels) => void) {
  const reads = new Map<string, Promise<unknown>>();
  const queue: (() => void)[] = [];
  let active = 0;
  function read<T>(key: string, fetch: () => Promise<T>): Promise<T> {
    const cached = reads.get(key);
    if (cached) return cached as Promise<T>;
    const result = new Promise<T>((resolve, reject) => {
      const run = () => {
        active += 1;
        void Promise.resolve().then(() => { signal.throwIfAborted(); return fetch(); })
          .then(resolve, reject).finally(() => { active -= 1; queue.shift()?.(); });
      };
      if (active < 4) run();
      else queue.push(run);
    });
    reads.set(key, result);
    return result;
  }
  const shared: FleetApi = {
    ...api,
    listDeployments: (page) => read(`deployments:${page}`, () => api.listDeployments(page, signal)),
    releaseObjects: (ref) => read(`objects:${releaseKey(ref)}`, () => api.releaseObjects(ref, signal)),
    releasePlan: (ref) => read(`plan:${releaseKey(ref)}`, () => api.releasePlan(ref, signal)),
    memberRecipe: (source) => read(`recipe:${JSON.stringify(source)}`, () => api.memberRecipe(source, signal)),
  };
  await Promise.all(fleets.map(async (fleet) => {
    const services = await loadMemberServices(shared, fleet, signal, { includeStatus: false });
    const models = new Map<string, string>();
    for (const service of services.values()) {
      if (service.recipe) models.set(service.recipe.model, service.recipe.modelLabel || service.recipe.model);
    }
    signal.throwIfAborted();
    onLoad(fleetModelKey(fleet), {
      names: [...models.values()].sort((a, b) => a.localeCompare(b, "zh-CN")),
      incomplete: fleet.spec.members.some(({ name }) => !services.get(name)?.recipe),
    });
  }));
}

export function memberHealth(status?: SwissReleaseStatus, loading = false): {
  label: string;
  variant: "default" | "info" | "success" | "warning" | "error";
  animated?: boolean;
} {
  if (!status) return loading
    ? { label: "读取中", variant: "info", animated: true }
    : { label: "状态未知", variant: "default" };
  const phases = [status.planStatus?.phase, status.helmStatus, status.llmservice?.phase, status.llmservice?.operatorPhase]
    .map((phase) => phase?.toLowerCase());
  if (phases.includes("uninstalling")) return { label: "删除中", variant: "info", animated: true };
  if (!status.exists) return { label: "实例不存在", variant: "error" };
  if (phases.includes("failed")) return { label: "部署异常", variant: "error" };
  if (phases.some((phase) => phase === "applying" || phase?.startsWith("pending"))) {
    return { label: "部署中", variant: "info", animated: true };
  }
  if (status.warning || status.ready === undefined || status.total === undefined) {
    return { label: "状态未知", variant: "default" };
  }
  if (status.total === 0) return { label: "无运行实例", variant: "default" };
  if (status.ready === 0) return { label: "未就绪", variant: "warning" };
  if (status.ready < status.total) return { label: "部分就绪", variant: "warning" };
  return { label: "健康", variant: "success" };
}

const lookupConcurrency = 6;
const resourceName = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const releaseKey = ({ namespace, release }: ReleaseReference) => `${namespace}/${release}`;

async function inBatches<T>(items: T[], signal: AbortSignal, visit: (item: T) => Promise<void>) {
  for (let start = 0; start < items.length; start += lookupConcurrency) {
    signal.throwIfAborted();
    await Promise.all(items.slice(start, start + lookupConcurrency).map(visit));
  }
}

async function tryRead<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  signal.throwIfAborted();
  try {
    const result = await read();
    signal.throwIfAborted();
    return result;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

export async function loadMemberServices(api: FleetApi, fleet: Fleet, signal: AbortSignal, { includeStatus = true, includeResources = false } = {}): Promise<Map<string, MemberService>> {
  signal.throwIfAborted();
  const routes = new Map(fleet.spec.members.map(({ name, backend: { modelRouteRef } }) => [
    name, modelRouteRef.includes("/") ? modelRouteRef : `${fleet.metadata.namespace}/${modelRouteRef}`,
  ]));
  const matches = new Map<string, MemberService>();
  const ambiguous = new Set<string>();
  const objectLookups = new Map<string, Promise<Set<string>>>();
  const rawObjects = new Map<string, SwissObject[]>();

  function modelRoutes(ref: ReleaseReference) {
    const key = releaseKey(ref);
    const existing = objectLookups.get(key);
    if (existing) return existing;
    const read = tryRead(() => api.releaseObjects(ref, signal), signal).then((objects) => {
      if (objects) rawObjects.set(key, objects);
      return new Set(
        objects?.flatMap(({ ref }) => ref.kind === "ModelRoute" && ref.apiVersion === "routing.modelsphere.dev/v1alpha1"
          ? [`${ref.namespace}/${ref.name}`] : []),
      );
    });
    objectLookups.set(key, read);
    return read;
  }

  await inBatches(fleet.creation?.request.members ?? [], signal, async ({ name, namespace, release }) => {
    const route = routes.get(name);
    if (!route || !resourceName.test(namespace) || !resourceName.test(release)) return;
    const ref = { namespace, release };
    if ((await modelRoutes(ref)).has(route)) matches.set(name, ref);
  });

  const unresolved = () => [...routes].filter(([name]) => !matches.has(name) && !ambiguous.has(name));

  async function matchCandidates(candidates: MemberService[], targets: [string, string][]) {
    await inBatches(candidates, signal, async (candidate) => {
      const { namespace, release } = candidate;
      if (!resourceName.test(namespace) || !resourceName.test(release)) return;
      const refs = await modelRoutes(candidate);
      for (const [name, route] of targets) {
        if (!refs.has(route) || ambiguous.has(name)) continue;
        const match = matches.get(name);
        if (match && releaseKey(match) !== releaseKey(candidate)) {
          matches.delete(name);
          ambiguous.add(name);
        } else {
          matches.set(name, candidate);
        }
      }
    });
  }

  if (unresolved().length) {
    const paths = new Map(fleet.status?.members?.map(({ name, path }) => [name, path]));
    const deferred: MemberService[] = [];
    let lastPage = 1;
    for (let page = 1; page <= lastPage && unresolved().length; page += 1) {
      const result = await tryRead(() => api.listDeployments(page, signal), signal);
      if (!result) break;
      if (page === 1) lastPage = Math.ceil(result.summary.total / result.perPage);
      const targets = unresolved();
      const hints = new Set(targets.flatMap(([name, route]) => [name, route.split("/").at(-1), normalizedRoute(paths.get(name) ?? "")]));
      const prioritized: MemberService[] = [];
      for (const deployment of result.deployments) {
        const service = { namespace: deployment.namespace, release: deployment.release, deployment };
        if (hints.has(deployment.release) || (deployment.route && hints.has(normalizedRoute(deployment.route)))) {
          prioritized.push(service);
        } else {
          deferred.push(service);
        }
      }
      await matchCandidates(prioritized, targets);
    }
    if (unresolved().length) await matchCandidates(deferred, unresolved());

    // Swiss does not list Helm releases without a Swiss plan.
    const direct = new Map<string, ReleaseReference>();
    for (const [name, route] of unresolved()) {
      const [namespace, routeName] = route.split("/");
      for (const release of [routeName, name]) {
        const ref = { namespace, release };
        direct.set(releaseKey(ref), ref);
      }
    }
    await matchCandidates([...direct.values()], unresolved());
  }

  const details = new Map<string, Promise<Pick<MemberService, "status" | "recipe" | "objects" | "plan">>>();
  const recipes = new Map<string, Promise<MemberRecipe | undefined>>();
  await inBatches([...matches], signal, async ([name, match]) => {
    const key = releaseKey(match);
    const read = details.get(key) ?? Promise.all([
      includeStatus ? tryRead(() => api.releaseStatus(match, { signal }), signal) : Promise.resolve(undefined),
      tryRead(() => api.releasePlan(match, signal), signal),
    ]).then(async ([status, plan]) => {
      const resourceExtras = includeResources ? { objects: rawObjects.get(key), plan: plan ?? undefined } : {};
      if (!plan) return { status, ...resourceExtras };
      const source = plan.source;
      const recipeKey = JSON.stringify([source.catalogName || source.catalog || "", source.model, source.variant, source.version]);
      const recipeRead = recipes.get(recipeKey) ?? tryRead(() => api.memberRecipe(source, signal), signal);
      recipes.set(recipeKey, recipeRead);
      return { status, recipe: await recipeRead ?? source, ...resourceExtras };
    });
    details.set(key, read);
    matches.set(name, { ...match, ...await read });
  });
  signal.throwIfAborted();
  return matches;
}
