import type { ComponentType, ReactNode } from "react";
import { getBusiness } from "@modelsphere/plugin-sdk";
import type { LoadedResourceData } from "./data";
import type { ResourceExtensionContext, ResourcePresentationExtension } from "./types";

export interface HostResourceExtensions {
  useResourceExtensionData: (
    resourceType: string,
    resources: readonly { resourceKey: string; resource: unknown }[],
  ) => Map<string, LoadedResourceData>;
  useResourceActions: (
    resourceType: string,
    resources: readonly { resourceKey: string; resource: unknown }[],
  ) => (resourceKey: string, resource: unknown, action: string) => false | string;
  evaluateResourceAction: <T>(
    resourceType: string,
    resourceKey: string,
    resource: T,
    action: string,
    loaded?: LoadedResourceData,
  ) => false | string;
  useResourcePresentations: <T>(
    context: Omit<ResourceExtensionContext<T>, "data"> | null,
    placement: string,
    requireBackendRead?: boolean,
  ) => { key: string; content: ReactNode; tab?: ResourcePresentationExtension["tab"] }[];
  ResourceExtensionSurface: ComponentType<
    Omit<ResourceExtensionContext<any>, "data"> & { placement: string; fallback?: ReactNode }
  >;
}

/**
 * Resolves the host Console's shared resource-extension consumers when running
 * inside Console so plugins like Canary can attach tabs, badges, and action
 * policies to the extracted inference pages.
 */
export function hostResourceExtensions(): HostResourceExtensions | undefined {
  try {
    const runtime = getBusiness<{ console?: Partial<HostResourceExtensions> }>().console;
    if (
      typeof runtime?.useResourceExtensionData === "function" &&
      typeof runtime?.useResourceActions === "function" &&
      typeof runtime?.evaluateResourceAction === "function" &&
      typeof runtime?.useResourcePresentations === "function" &&
      runtime?.ResourceExtensionSurface
    ) {
      return runtime as HostResourceExtensions;
    }
  } catch {
    // Standalone preview and unit tests without a Console host fall back to the local registry.
  }
  return undefined;
}
