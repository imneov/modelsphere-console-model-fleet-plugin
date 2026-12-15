import * as React from "react";
import { vi } from "vitest";
import type { ConsoleRuntime, Locale } from "@modelsphere/plugin-sdk";
import { useAuth } from "./auth";
import { useModulePath } from "./module";
import { PermissionGuard, usePermissions } from "./permissions";
import * as i18n from "./i18n";
import { localEvaluateResourceAction } from "../extensions/registry";
import { localUseResourceActions, localUseResourceExtensionData } from "../extensions/queries";
import { LocalResourceExtensionSurface, localUseResourcePresentations } from "../extensions/surface";

vi.mock("@inferences/extensions/capabilities", async () => {
  const fixture = await import("./capabilities");
  return { useCapabilities: fixture.useCapabilities };
});

class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const runtime: ConsoleRuntime = {
  apiFetch: (input, init = {}) => fetch(input, { ...init, headers: new Headers(init.headers), credentials: "include" }),
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(path, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    if (!response.ok) throw new ApiError(response.status, await response.text());
    return response.json() as Promise<T>;
  },
  ApiError,
  useAuth,
  usePermissions,
  useModulePath,
  PermissionGuard,
  CopyButton: ({ text, label, className }) => React.createElement("button", { className, onClick: () => navigator.clipboard?.writeText(typeof text === "function" ? text() : text) }, label ?? "复制"),
  registerI18n: i18n.registerI18n,
  getT: i18n.getT,
  useT: i18n.useT,
  useLocale: i18n.useLocale,
  tNodes: i18n.tNodes,
  formatDateTime: i18n.formatDateTime,
  formatNumber: i18n.formatNumber,
  useResourceExtensionData: localUseResourceExtensionData,
  useResourceActions: localUseResourceActions,
  evaluateResourceAction: localEvaluateResourceAction,
  useResourcePresentations: localUseResourcePresentations,
  ResourceExtensionSurface: LocalResourceExtensionSurface,
};

// The migrated code exercises actual SDK wrappers against this host boundary.
// No Console source modules or runtime registries are imported by the tests.
Object.assign(globalThis, {
  __MODELSPHERE_SDK__: {
    React,
    business: { console: runtime },
    useLocale: () => i18n.useLocale().locale,
    setLocale: (locale: string) => i18n.setLocale(locale as Locale),
    usePermissions: () => ({ hasPermission: usePermissions().has, loading: false }),
  },
});
