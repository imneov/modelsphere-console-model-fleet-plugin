import { useMemo, useState, type ReactNode } from "react";
import { createPlugin, getBusiness, getHostSDK, usePermissions } from "@modelsphere/plugin-sdk";
import { Alert, AlertDescription, LoadingBlock } from "@modelsphere/ui";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { createConsoleApi, type Transport } from "./api";
import { FleetBrowser } from "./FleetBrowser";
import { MemberServiceDetail } from "./MemberServiceDetail";
import { QuickCreate } from "./QuickCreate";
import { FleetStatusLocale } from "./FleetStatus";

declare const __PLUGIN_VERSION__: string;

const listPath = "/inference-fleets";
const createPath = `${listPath}/new`;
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
      <FleetBrowser key={listVersion} api={api} permissionsLoading={permissionsLoading}
        selectedFleet={fleet ? { name: fleet, namespace: search.get("namespace") ?? "" } : undefined}
        fleetDetailPath={({ metadata }) => `${listPath}/${encodeURIComponent(metadata.name)}/details?${new URLSearchParams({ namespace: metadata.namespace })}`}
        onBack={() => navigate(listPath)}
        canView={!permissionsLoading && hasPermission(viewPermission)} canCreate={hasPermission(createPermission)}
        canDelete={hasPermission("inference-fleets.delete")} canShutdown={hasPermission(shutdownPermission)}
        memberServicePath={({ namespace, release }) => {
          const query = new URLSearchParams({ namespace });
          if (hasPermission("swiss.view")) {
            return `/inferences/${encodeURIComponent(release)}/details?${query}`;
          }
          return `${servicePath}/${encodeURIComponent(release)}?${query}`;
        }}
        playgroundPath={hasPermission("playground.use") ? (modelName) => `/playground?${new URLSearchParams({ model: modelName })}` : undefined}
        onCreate={() => navigate(createPath)} />
      {creating && !permissionsLoading && (
        <QuickCreate
          key={recoveryKey}
          api={api}
          actor={actor}
          canCreate={hasPermission(createPermission)}
          recoveryKey={recoveryKey}
          onBack={() => navigate(listPath)}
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

createPlugin({
  name: "inference-fleets",
  version: __PLUGIN_VERSION__,
  displayName: "模型服务",
  icon: "layers",
  menus: [{ name: "inference-fleets", title: "模型服务", path: listPath, scope: "platform", parent: "inferences", authKey: viewPermission }],
  components: { ListPage, CreatePage, MemberServicePage },
  routes: { [listPath]: ListPage, [createPath]: CreatePage, [`${servicePath}/:release`]: MemberServicePage, [`${listPath}/:fleet/details`]: ListPage },
});
