import type { InvocationInfo } from "./modelAccess";

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function invocationCurl(info: InvocationInfo): string {
  const { baseURL, defaultName, keys } = info;
  if (!keys.length) return "";
  const payload = JSON.stringify({ model: defaultName, messages: [{ role: "user", content: "hello" }] }, null, 2);
  return [
    `curl ${shellQuote(baseURL.replace(/\/+$/, "") + "/chat/completions")}`,
    "  -H 'Content-Type: application/json'",
    '  -H "Authorization: Bearer ${MODELSPHERE_API_KEY}"',
    `  -d ${shellQuote(payload)}`,
  ].join(" \\\n");
}
