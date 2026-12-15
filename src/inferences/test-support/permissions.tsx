import { createContext, useContext, type ReactNode } from "react";
import type { ConsolePermissionsState } from "@modelsphere/plugin-sdk";
import { useAuth } from "./auth";

const PermissionsContext = createContext<ConsolePermissionsState | null>(null);
export function PermissionsProvider({ children }: { children: ReactNode }) {
  const { me } = useAuth();
  const permissions = new Set(me?.permissions ?? []);
  return <PermissionsContext.Provider value={{ has: (permission) => permissions.has("*") || permissions.has(permission), username: me?.name }}>{children}</PermissionsContext.Provider>;
}
export function usePermissions(): ConsolePermissionsState {
  return useContext(PermissionsContext) ?? { has: () => false };
}
export function PermissionGuard({ permission, children, fallback = null }: { permission: string; children: ReactNode; fallback?: ReactNode }) {
  return usePermissions().has(permission) ? children : fallback;
}
