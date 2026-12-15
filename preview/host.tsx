import * as React from "react";
import { Button } from "@modelsphere/ui";
import type { ConsoleRuntime, Locale } from "@modelsphere/plugin-sdk";
import { useLocation } from "react-router";
import * as i18n from "./i18n";

class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const runtime: ConsoleRuntime = {
  apiFetch: (input, init) => fetch(input, init),
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(path, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    if (!response.ok) throw new ApiError(response.status, await response.text());
    return response.json() as Promise<T>;
  },
  ApiError,
  useAuth: () => ({ me: { name: "preview", groups: [], isAdmin: true, permissions: ["*"], requirePasswordReset: false }, loading: false, login: async () => {}, logout: () => {} }),
  usePermissions: () => ({ has: () => true, username: "preview" }),
  useModulePath: () => {
    const { pathname } = useLocation();
    const base = pathname.startsWith("/inference-fleets") ? "/inference-fleets" : "/inferences";
    return path => path ? `${base}/${path.replace(/^\/+/, "")}` : base;
  },
  PermissionGuard: ({ children }) => children,
  CopyButton: ({ text, label, className }) => <Button type="button" variant="ghost" size="sm" className={className} onClick={() => void navigator.clipboard.writeText(typeof text === "function" ? text() : text)}>{label ?? "复制"}</Button>,
  useResourceExtensionData: () => new Map(),
  useResourceActions: () => () => false,
  evaluateResourceAction: () => false,
  useResourcePresentations: () => [],
  ResourceExtensionSurface: ({ fallback = null }) => fallback,
  ...i18n,
};

// Install before importing any page: inference dictionaries register during evaluation.
Object.assign(globalThis, {
  __MODELSPHERE_SDK__: {
    React,
    business: { console: runtime },
    useLocale: () => i18n.useLocale().locale,
    setLocale: (locale: Locale) => i18n.setLocale(locale),
    usePermissions: () => ({ hasPermission: () => true, loading: false }),
  },
});
