import "./host";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Hexagon, Layers } from "lucide-react";
import { Alert, AlertDescription } from "@modelsphere/ui";
import { BrowserRouter, matchPath, useLocation, useNavigate, useSearchParams } from "react-router";
import { FleetBrowser } from "../src/FleetBrowser";
import { MemberServiceDetail } from "../src/MemberServiceDetail";
import { QuickCreate } from "../src/QuickCreate";
import { demoApi, demoCanCreate } from "./data";
import "./styles.css";

const actor = { origin: window.location.origin, username: "preview" };
const fleetPath = "/inference-fleets";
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
  const fleet = matchPath(`${fleetPath}/:fleet/details`, pathname)?.params.fleet;
  const namespace = search.get("namespace");
  const listQuery = new URLSearchParams(search);
  listQuery.delete("namespace");
  listQuery.delete("target");
  const backTo = withQuery(fleetPath, listQuery);

  const returnToList = () => setCreating(false);
  const openList = () => {
    setCreating(false);
    if (release || fleet) navigate(backTo);
  };

  let content;
  if (release) {
    content = namespace ? (
      <MemberServiceDetail api={demoApi} member={{ namespace, release }} backTo={backTo} />
    ) : (
      <Alert variant="destructive" className="m-4"><AlertDescription>请选择有效的命名空间。</AlertDescription></Alert>
    );
  } else if (creating) {
    content = <QuickCreate api={demoApi} actor={actor} canCreate={demoCanCreate} recoveryKey="modelsphere.inference-fleets.preview.recovery" onBack={returnToList} onComplete={returnToList} />;
  } else {
    content = <FleetBrowser api={demoApi} canView canCreate={demoCanCreate} canDelete={demoCanCreate} canShutdown={demoCanCreate}
      selectedFleet={fleet ? { name: fleet, namespace: namespace ?? "" } : undefined}
      fleetDetailPath={({ metadata }) => { const query = new URLSearchParams(listQuery); query.set("namespace", metadata.namespace); return withQuery(`${fleetPath}/${encodeURIComponent(metadata.name)}/details`, query); }}
      onBack={() => navigate(backTo)}
      onCreate={() => setCreating(true)} memberServicePath={(member) => {
        const query = new URLSearchParams(listQuery);
        query.set("namespace", member.namespace);
        return withQuery(`${servicesPath}/${encodeURIComponent(member.release)}`, query);
      }} />;
  }

  return (
    <div className="flex h-full flex-col bg-surface-page text-foreground">
      <header className="flex h-13 shrink-0 items-center justify-between border-b border-border bg-background px-4 sm:px-6">
        <div className="flex items-center gap-2.5 text-sm font-semibold"><Hexagon className="size-5 text-primary" />ModelSphere</div>
        <span className="rounded-full border border-border bg-muted px-2.5 py-1 text-xs text-muted-foreground">本地预览 · 演示数据</span>
      </header>
      <div className="flex min-h-0 flex-1">
        <aside className="hidden w-51 shrink-0 border-r border-border bg-background px-3 py-5 lg:block">
          <p className="px-3 pb-3 text-xs text-muted-foreground">模型服务</p>
          <button type="button" className="flex w-full items-center gap-2.5 rounded-md bg-accent px-3 py-2.5 text-left text-sm font-medium text-accent-foreground" onClick={openList}>
            <Layers className="size-4" />模型服务
          </button>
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
