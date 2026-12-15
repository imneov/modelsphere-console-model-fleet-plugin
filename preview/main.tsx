import "./host";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Hexagon, Layers, Rocket } from "lucide-react";
import { Alert, AlertDescription } from "@modelsphere/ui";
import { BrowserRouter, matchPath, useLocation, useNavigate, useSearchParams } from "react-router";
import { FleetBrowser } from "../src/FleetBrowser";
import { FleetShowcase } from "../src/FleetShowcase";
import { MemberServiceDetail } from "../src/MemberServiceDetail";
import { QuickCreate } from "../src/QuickCreate";
import {
  FLEETS_DEPLOYMENTS_PATH,
  FLEETS_LIST_PATH,
  FLEETS_SHOWCASE_PATH,
} from "../src/inferences/path";
import { demoApi, demoCanCreate, demoInvocationHost } from "./data";
import "./styles.css";

const actor = { origin: window.location.origin, username: "preview" };
const fleetPath = FLEETS_LIST_PATH;
const showcasePath = FLEETS_SHOWCASE_PATH;
const deploymentsPath = FLEETS_DEPLOYMENTS_PATH;
const servicesPath = `${fleetPath}/services`;

function withQuery(path: string, query: URLSearchParams) {
  return query.size ? `${path}?${query}` : path;
}

function Preview() {
  const [creating, setCreating] = useState(false);
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const release = matchPath(`${servicesPath}/:release`, pathname)?.params.release;
  const fleet = matchPath(`${deploymentsPath}/:fleet/details`, pathname)?.params.fleet
    ?? matchPath(`${fleetPath}/:fleet/details`, pathname)?.params.fleet;
  const isDeployments = pathname.startsWith(deploymentsPath)
    || search.get("tab") === "instances"
    || search.get("tab") === "fleets"
    || Boolean(fleet)
    || Boolean(release);
  const namespace = search.get("namespace");
  const listQuery = new URLSearchParams(search);
  listQuery.delete("namespace");
  listQuery.delete("target");
  const backToDeployments = withQuery(deploymentsPath, listQuery);

  const returnToDeployments = () => {
    setCreating(false);
    navigate(backToDeployments);
  };
  const openShowcase = () => {
    setCreating(false);
    navigate(showcasePath);
  };
  const openDeployments = () => {
    setCreating(false);
    navigate(deploymentsPath);
  };

  let content;
  if (release) {
    content = namespace ? (
      <MemberServiceDetail api={demoApi} member={{ namespace, release }} backTo={backToDeployments} />
    ) : (
      <Alert variant="destructive" className="m-4"><AlertDescription>请选择有效的命名空间。</AlertDescription></Alert>
    );
  } else if (creating) {
    content = <QuickCreate api={demoApi} actor={actor} canCreate={demoCanCreate} recoveryKey="modelsphere.inference-fleets.preview.recovery" onBack={returnToDeployments} onComplete={returnToDeployments} />;
  } else if (isDeployments) {
    content = <FleetBrowser api={demoApi} invocationHost={demoInvocationHost} canView canCreate={demoCanCreate} canDelete={demoCanCreate} canShutdown={demoCanCreate}
      selectedFleet={fleet ? { name: fleet, namespace: namespace ?? "" } : undefined}
      fleetDetailPath={({ metadata }) => { const query = new URLSearchParams(listQuery); query.set("namespace", metadata.namespace); return withQuery(`${deploymentsPath}/${encodeURIComponent(metadata.name)}/details`, query); }}
      onBack={() => navigate(backToDeployments)}
      onCreate={() => setCreating(true)} memberServicePath={(member) => {
        const query = new URLSearchParams(listQuery);
        query.set("namespace", member.namespace);
        return withQuery(`${servicesPath}/${encodeURIComponent(member.release)}`, query);
      }} />;
  } else {
    content = <FleetShowcase api={demoApi} canView />;
  }

  const navClass = (active: boolean) =>
    `flex w-full items-center gap-2.5 rounded-md px-3 py-2.5 text-left text-sm font-medium transition-colors ${
      active
        ? "bg-accent text-accent-foreground"
        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
    }`;

  return (
    <div className="flex h-full flex-col bg-surface-page text-foreground">
      <header className="flex h-13 shrink-0 items-center justify-between border-b border-border bg-background px-4 sm:px-6">
        <div className="flex items-center gap-2.5 text-sm font-semibold"><Hexagon className="size-5 text-primary" />ModelSphere</div>
        <span className="rounded-full border border-border bg-muted px-2.5 py-1 text-xs text-muted-foreground">本地预览 · 演示数据</span>
      </header>
      <div className="flex min-h-0 flex-1">
        <aside className="hidden w-51 shrink-0 border-r border-border bg-background px-3 py-5 lg:block">
          <p className="px-3 pb-3 text-xs text-muted-foreground">模型服务</p>
          <div className="space-y-1">
            <button type="button" className={navClass(!isDeployments && !creating)} onClick={openShowcase}>
              <Layers className="size-4" />模型服务
            </button>
            <button type="button" className={navClass(isDeployments || creating)} onClick={openDeployments}>
              <Rocket className="size-4" />部署管理
            </button>
          </div>
        </aside>
        <main className="fleet-page min-w-0 flex-1 overflow-auto">
          {content}
        </main>
      </div>
    </div>
  );
}

const queryClient = new QueryClient();
createRoot(document.getElementById("root")!).render(<QueryClientProvider client={queryClient}><BrowserRouter><Preview /></BrowserRouter></QueryClientProvider>);
