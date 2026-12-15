import { createContext, useContext, type ReactNode } from "react";

export interface ConsoleModule {
  id: string;
  title: string;
  basePath: string;
  pages: { path: string; element: ReactNode }[];
}
const ModuleContext = createContext<ConsoleModule | null>(null);

export function ModuleProvider({ module, basePath, children }: { module: ConsoleModule; basePath?: string; children: ReactNode }) {
  return <ModuleContext.Provider value={basePath ? { ...module, basePath } : module}>{children}</ModuleContext.Provider>;
}
export function useModulePath(): (path: string) => string {
  const module = useContext(ModuleContext);
  if (!module) throw new Error("useModulePath outside a module page");
  return (path) => {
    const relative = path.replace(/^\/+/, "");
    return relative ? `${module.basePath}/${relative}` : module.basePath || "/";
  };
}
