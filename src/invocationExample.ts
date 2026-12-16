import type { InvocationInfo } from "./modelAccess";

export function fleetGatewayEndpoint(endpoint?: string): string | undefined {
  const value = endpoint?.trim();
  if (!value || !/^https?:\/\//i.test(value) || /[\s\\?#]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/\/+$/, "");
    if (url.username || url.password || !path.endsWith("/v1")) return undefined;
    return url.origin + path;
  } catch {
    return undefined;
  }
}

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function invocationCurl(info: InvocationInfo, endpoint: string): string {
  const { defaultName, keys } = info;
  if (!keys.length) return "";
  const payload = JSON.stringify({ model: defaultName, messages: [{ role: "user", content: "hello" }] }, null, 2);
  return [
    `curl ${shellQuote(endpoint + "/chat/completions")}`,
    "  -H 'Content-Type: application/json'",
    '  -H "Authorization: Bearer ${MODELSPHERE_API_KEY}"',
    `  -d ${shellQuote(payload)}`,
  ].join(" \\\n");
}
