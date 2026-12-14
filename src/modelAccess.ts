import { ApiError, type Fleet, type Transport } from "./api";

export type FleetRef = Pick<Fleet["metadata"], "namespace" | "name" | "uid"> & { site: string };
export type InvocationKey = { id: string; name: string; masked: string };
export interface InvocationInfo {
  defaultName: string;
  baseURL: string;
  keys: InvocationKey[];
  managementPath?: string;
}
export interface InvocationAccess {
  getInvocation(fleet: FleetRef, signal?: AbortSignal): Promise<InvocationInfo>;
}

export type InvocationHost = { api: InvocationAccess; account: string };
export type InvocationScope = InvocationHost & { site: string };

function isInvocationKey(entry: unknown): entry is InvocationKey {
  if (!entry || typeof entry !== "object") return false;
  return ["id", "name", "masked"].every((k) => typeof Reflect.get(entry, k) === "string" && Reflect.get(entry, k).length > 0);
}

export function createConsoleModelAccess(transport: Transport): InvocationAccess {
  return {
    async getInvocation(fleet, signal) {
      const query = new URLSearchParams({ site: fleet.site, fleetUID: fleet.uid });
      const response = await transport(`/oapis/router.modelsphere.dev/v1alpha1/me/model-access?${query}`, {
        method: "GET", headers: { Accept: "application/json" }, signal,
      });
      const data = await response.json().catch(() => undefined);
      if (!response.ok) throw new ApiError(typeof data?.error === "string" ? data.error : `无法读取调用信息（HTTP ${response.status}）。`, response.status);
      if (typeof data?.defaultName !== "string" || !data.defaultName || !Array.isArray(data.keys) || !data.keys.every(isInvocationKey)) {
        throw new Error("Console 返回的调用信息格式不正确。");
      }
      let baseURL: URL;
      try { baseURL = new URL(data.baseURL); } catch { throw new Error("Console 调用地址无效。"); }
      const path = baseURL.pathname.replace(/\/+$/, "");
      if (!["https:", "http:"].includes(baseURL.protocol) || baseURL.username || baseURL.password || baseURL.search || baseURL.hash || !path.endsWith("/v1")) {
        throw new Error("Console 调用地址必须是以 /v1 结尾的 HTTP(S) 地址。");
      }
      const managementPath = typeof data.apiKeysPath === "string" && /^\/[A-Za-z0-9/_-]+$/.test(data.apiKeysPath) && !data.apiKeysPath.startsWith("//")
        ? data.apiKeysPath : undefined;
      return { defaultName: data.defaultName, baseURL: baseURL.origin + path, managementPath,
        keys: data.keys.map(({ id, name, masked }: InvocationKey) => ({ id, name, masked })) };
    },
  };
}
