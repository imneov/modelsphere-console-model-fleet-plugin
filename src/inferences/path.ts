export const FLEETS_LIST_PATH = "/inference-fleets";
export const FLEETS_SHOWCASE_PATH = `${FLEETS_LIST_PATH}/models`;
export const FLEETS_DEPLOYMENTS_PATH = `${FLEETS_LIST_PATH}/deployments`;
export const INSTANCES_TAB_PATH = `${FLEETS_DEPLOYMENTS_PATH}?tab=instances`;
export const FLEET_CREATE_PATH = `${FLEETS_LIST_PATH}/new`;
export const MODEL_FILES_PATH = "/model-files";
export const PLAYGROUND_PATH = "/playground";
export const API_KEYS_PATH = "/router/api-keys";

export function fleetDetailPath(name: string, namespace: string): string {
  return `${FLEETS_DEPLOYMENTS_PATH}/${encodeURIComponent(name)}/details?${new URLSearchParams({ namespace })}`;
}

export function playgroundModelPath(modelName: string): string {
  return `${PLAYGROUND_PATH}?${new URLSearchParams({ model: modelName })}`;
}

export function buildFleetCreatePath(params: URLSearchParams | Record<string, string | undefined> = {}): string {
  const query = params instanceof URLSearchParams ? new URLSearchParams(params) : new URLSearchParams(
    Object.entries(params).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  query.delete("deploy");
  const search = query.toString();
  return search ? `${FLEET_CREATE_PATH}?${search}` : FLEET_CREATE_PATH;
}

// Overview widgets mount under the fleet plugin while inference pages retain
// their own /inferences route namespace.
export function inferencePath(path: string): string {
  const relative = path.replace(/^\/+/, "");
  return relative ? `/inferences/${relative}` : "/inferences";
}
