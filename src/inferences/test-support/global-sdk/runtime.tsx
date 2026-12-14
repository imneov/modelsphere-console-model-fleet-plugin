import type { ComponentType } from "react";
import type { PresentationExtensionRegistration } from "@modelsphere/plugin-sdk";
import type { ResourcePresentationProps } from "../../extensions/types";
import { registerPresentationExtension } from "../../extensions/registry";

export interface InstalledPlugin {
  id: string;
  entry: string;
  backend?: { name: string; prefix: string };
}

// Local registry fixture for the migrated ModelPage composition tests.
// This does not install or claim a production SDK-to-extension-registry bridge.
export function createRegistration() {
  let installed: InstalledPlugin;
  const components = new Map<string, ComponentType<ResourcePresentationProps>>();
  const undo: (() => void)[] = [];
  return {
    begin(plugin: InstalledPlugin) { installed = plugin; },
    finish() {},
    end() {},
    rollback() { for (const remove of undo.splice(0).reverse()) remove(); },
    sdk: {
      registerPlugin(_definition: { name: string; version: string; menus: { name: string; path: string }[] }) {},
      registerPluginRoutes(_plugin: string, _routes: Record<string, ComponentType>) {},
      registerPluginComponent(plugin: string, name: string, component: ComponentType<ResourcePresentationProps>) {
        components.set(`${plugin}/${name}`, component);
      },
      registerPresentationExtension(plugin: string, extension: PresentationExtensionRegistration) {
        const Component = components.get(`${plugin}/${extension.component}`);
        if (!Component) throw new Error(`Missing test component ${plugin}/${extension.component}`);
        const capability = installed.backend?.name;
        undo.push(registerPresentationExtension({ ...extension, plugin, capability, component: Component }));
      },
    },
  };
}
