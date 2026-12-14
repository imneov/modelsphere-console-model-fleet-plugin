import { useMemo, useState, type ReactNode } from "react";
import { createPlugin, getBusiness, getHostSDK, PermissionGuard, usePermissions, type PluginMenu } from "@modelsphere/plugin-sdk";
import { Alert, AlertDescription, LoadingBlock } from "@modelsphere/ui";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { createConsoleApi, type Transport } from "./api";
import { FleetBrowser } from "./FleetBrowser";
import { MemberServiceDetail } from "./MemberServiceDetail";
import { QuickCreate } from "./QuickCreate";
import { MemberConfigEditor } from "./inferences/components/MemberConfigEditor";
import { inferencesPages, InferencesOverview } from "./inferences";
import { playgroundProvider } from "./playgroundProvider";
import { FleetStatusLocale } from "./FleetStatus";
import { FLEETS_LIST_PATH, FLEET_CREATE_PATH, INSTANCES_TAB_PATH, buildFleetCreatePath } from "./inferences/path";

declare const __PLUGIN_VERSION__: string;

const listPath = FLEETS_LIST_PATH;
const createPath = FLEET_CREATE_PATH;
const servicePath = `${listPath}/services`;
const viewPermission = "inference-fleets.view";
const createPermission = "inference-fleets.create";
const shutdownPermission = "inference-fleets.shutdown";

interface ConsoleBusiness {
  console: {
    apiFetch: Transport;
    useAuth: () => { me: { name: string } | null };
  };
}

const api = createConsoleApi((path, init) => {
  const { console } = getBusiness<ConsoleBusiness>();
  return console.apiFetch(path, init);
});

function FleetPage({ children }: { children: ReactNode }) {
  const locale = getHostSDK().useLocale();
  return <FleetStatusLocale.Provider value={locale}>
    <div className="fleet-page fleet:h-full fleet:min-h-0">{children}</div>
  </FleetStatusLocale.Provider>;
}

function ListPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const { fleet = "" } = useParams();
  const [search] = useSearchParams();
  const [listVersion, setListVersion] = useState(0);
  const { hasPermission, loading: permissionsLoading } = usePermissions();
  const { me } = getBusiness<ConsoleBusiness>().console.useAuth();
  const username = me?.name ?? "";
  const actor = useMemo(() => ({ origin: window.location.origin, username }), [username]);
  const recoveryKey = `modelsphere.inference-fleets:${username || "current-user"}`;
  const creating = location.pathname === createPath;

  return (
    <FleetPage>
      {!creating && <FleetBrowser key={listVersion} api={api} permissionsLoading={permissionsLoading}
        selectedFleet={fleet ? { name: fleet, namespace: search.get("namespace") ?? "" } : undefined}
        fleetDetailPath={({ metadata }) => `${listPath}/${encodeURIComponent(metadata.name)}/details?${new URLSearchParams({ namespace: metadata.namespace })}`}
        onBack={() => navigate(listPath)}
        canView={!permissionsLoading && hasPermission(viewPermission)}
        canViewInstances={!permissionsLoading && hasPermission("swiss.view")} canCreate={hasPermission(createPermission)}
        canDelete={hasPermission("inference-fleets.delete")} canShutdown={hasPermission(shutdownPermission)}
        memberServicePath={({ namespace, release }) => {
          const query = new URLSearchParams({ namespace });
          if (hasPermission("swiss.view")) {
            return `/inferences/${encodeURIComponent(release)}/details?${query}`;
          }
          return `${servicePath}/${encodeURIComponent(release)}?${query}`;
        }}
        playgroundPath={hasPermission("playground.use") ? (modelName) => `/playground?${new URLSearchParams({ model: modelName })}` : undefined}
        onCreate={() => navigate(createPath, { state: { from: location.pathname + location.search + location.hash, originState: { ...location.state, listEntry: location.state?.listEntry ?? location.key } } })} />}
      {creating && !permissionsLoading && (
        <QuickCreate
          key={recoveryKey}
          api={api}
          actor={actor}
          canCreate={hasPermission(createPermission)}
          recoveryKey={recoveryKey}
          prefill={Object.fromEntries(["catalog", "model", "variant", "localPath", "node", "modelKey", "labelPrefix"].flatMap((key) => search.has(key) ? [[key, search.get(key)!]] : []))}
          onBack={() => {
            const from = location.state?.from;
            navigate(typeof from === "string" && from.startsWith("/") && !from.startsWith("//") ? from : listPath, { state: location.state?.originState });
          }}
          onComplete={() => {
            setListVersion((value) => value + 1);
            navigate(listPath, { replace: true, state: { afterCreate: true } });
          }}
        />
      )}
    </FleetPage>
  );
}

const CreatePage = ListPage;

function MemberServicePage() {
  const { loading, hasPermission } = usePermissions();
  const { release = "" } = useParams();
  const [searchParams] = useSearchParams();
  const namespace = searchParams.get("namespace") ?? "";
  const canView = !loading && hasPermission(viewPermission);
  return (
    <FleetPage>
      {loading ? <LoadingBlock /> : canView && namespace && release ? (
        <MemberServiceDetail api={api} member={{ namespace, release }} backTo={listPath} />
      ) : (
        <div className="fleet:space-y-4 fleet:p-4">
          <Link className="fleet:text-sm fleet:text-primary fleet:hover:underline" to={listPath}>返回模型服务</Link>
          <Alert variant="destructive">
            <AlertDescription>无法访问该推理实例。</AlertDescription>
          </Alert>
        </div>
      )}
    </FleetPage>
  );
}

const menus: PluginMenu[] = [
  { name: "inference-fleets", title: "模型服务", path: listPath, icon: "layers", section: "inferences", order: 0, scope: "platform", i18nKey: "menu.fleets" },
  { name: "catalog", title: "模型库", path: "/inferences/catalog", icon: "library", section: "inferences", order: 1, authKey: "swiss.view", scope: "platform", i18nKey: "menu.catalog" },
  { name: "runs", title: "操作记录", path: "/inferences/runs", icon: "activity", section: "inferences", order: 3, authKey: "swiss.view", scope: "platform", i18nKey: "menu.runs" },
  { name: "nodes", title: "节点", path: "/inferences/nodes", icon: "server", section: "resources", order: 0, authKey: "swiss.view", scope: "platform", i18nKey: "menu.nodes" },
  { name: "gpus", title: "算力卡", path: "/inferences/gpus", icon: "cpu", section: "resources", order: 1, authKey: "swiss.view", scope: "platform", i18nKey: "menu.gpus" },
  { name: "site-profile", title: "站点配置", path: "/inferences/site-profile", icon: "sliders-horizontal", section: "system", order: 3, authKey: "swiss.view", scope: "platform", i18nKey: "menu.siteProfile" },
];

function LegacyInferenceRedirect() {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  if (params.get("deploy") === "1") {
    return <Navigate replace to={buildFleetCreatePath(params)} state={{ ...location.state, from: INSTANCES_TAB_PATH }} />;
  }
  params.set("tab", "instances");
  return <Navigate replace to={{ pathname: listPath, search: `?${params}`, hash: location.hash }} state={location.state} />;
}

const routes = {
  "/inferences": () => <LegacyInferenceRedirect />,
  [listPath]: () => <ListPage />,
  [createPath]: () => <PermissionGuard permission={createPermission}><CreatePage /></PermissionGuard>,
  [`${servicePath}/:release`]: () => <PermissionGuard permission={viewPermission}><MemberServicePage /></PermissionGuard>,
  [`${listPath}/:fleet/details`]: () => <PermissionGuard permission={viewPermission}><ListPage /></PermissionGuard>,
  ...Object.fromEntries(inferencesPages.map((page) => [
    page.path ? `/inferences/${page.path}` : "/inferences",
    () => <PermissionGuard permission="swiss.view">{page.element}</PermissionGuard>,
  ])),
};

createPlugin({
  name: "inference-fleets",
  version: __PLUGIN_VERSION__,
  displayName: "模型服务",
  icon: "layers",
  menus,
  components: { ListPage, CreatePage, MemberServicePage, MemberConfigEditor },
  routes,
  topbarItems: [{ id: "catalog", label: "模型广场", i18nKey: "menu.catalogTopbar", to: "/inferences/catalog", icon: "library", permission: "swiss.view" }],
  overviewWidgets: [{ id: "inferences", component: InferencesOverview, permission: "swiss.view" }],
  playgroundTargets: [playgroundProvider],
  translations: {
    "zh-CN": { "menu.fleets": "模型服务", "menu.catalog": "模型库", "menu.runs": "操作记录", "menu.nodes": "节点", "menu.gpus": "算力卡", "menu.siteProfile": "站点配置", "menu.catalogTopbar": "模型广场" },
    "en-US": { "menu.fleets": "Model Serving", "menu.catalog": "Model Library", "menu.runs": "Activity", "menu.nodes": "Nodes", "menu.gpus": "Accelerators", "menu.siteProfile": "Site Profile", "menu.catalogTopbar": "Model Hub" },
  },
});
