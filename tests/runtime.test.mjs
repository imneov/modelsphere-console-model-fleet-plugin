import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Execute the real registration and route table without loading the host or page dependencies.
const runtime = fileURLToPath(new URL("../src/runtime.tsx", import.meta.url));
const inferenceIndex = fileURLToPath(new URL("../src/inferences/index.tsx", import.meta.url));
const inferencePath = fileURLToPath(new URL("../src/inferences/path.ts", import.meta.url));
const sdk = `export const createPlugin = definition => { globalThis.__fleetRegistration = definition; };
export const PermissionGuard = ({children}) => children;
export const getBusiness = () => ({});
export const getHostSDK = () => ({});
export const usePermissions = () => ({});`;
const result = await build({
  entryPoints: [runtime], bundle: true, write: false, format: "esm", platform: "node", jsx: "automatic",
  define: { __PLUGIN_VERSION__: '"test"' },
  plugins: [{ name: "host-boundaries", setup(builder) {
    builder.onResolve({ filter: /^@modelsphere\/plugin-sdk$/ }, () => ({ path: "sdk", namespace: "stub" }));
    builder.onResolve({ filter: /^\.\/inferences\/path$/ }, () => ({ path: inferencePath }));
    builder.onResolve({ filter: /^\.\/inferences$/ }, () => ({ path: inferenceIndex }));
    builder.onResolve({ filter: /^(@inferences\/|@\/|\.\/|react-router$|@modelsphere\/ui$|lucide-react$)/ }, args => {
      if (args.importer !== runtime && args.importer !== inferenceIndex) return;
      return { path: args.path, namespace: "stub" };
    });
    builder.onLoad({ filter: /.*/, namespace: "stub" }, args => {
      if (args.path === "react-router") return { contents: `export const useLocation = () => globalThis.__fleetLocation;
export const Navigate = () => null;
const Page = () => null; export {Page as Link, Page as useNavigate, Page as useParams, Page as useSearchParams};` };
      if (args.path === "sdk") return { contents: sdk };
      if (args.path === "./api") return { contents: "export const createConsoleApi = () => ({});" };
      if (args.path === "./modelAccess") return { contents: "export const createConsoleModelAccess = () => ({});" };
      if (args.path === "./FleetStatus") return { contents: "export const FleetStatusLocale = {Provider: () => null};" };
      if (args.path === "./playgroundProvider") return { contents: "export const playgroundProvider = {id: 'inferences'};" };
      return { contents: `const Page = () => null; export { Page as default, Page as FleetBrowser, Page as FleetShowcase, Page as MemberServiceDetail, Page as QuickCreate, Page as MemberConfigEditor, Page as InferencesOverview, Page as SwissScope, Page as Link, Page as useLocation, Page as useNavigate, Page as useParams, Page as useSearchParams, Page as Alert, Page as AlertDescription, Page as LoadingBlock, Page as Activity, Page as Bot, Page as Cpu, Page as Library, Page as Server, Page as SlidersHorizontal };` };
    });
  } }],
});
const runtimeMod = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
const definition = globalThis.__fleetRegistration;
delete globalThis.__fleetRegistration;

const inferencePaths = ["/inferences", "/inferences/:release/details", "/inferences/catalog", "/inferences/catalog/:name", "/inferences/nodes", "/inferences/gpus", "/inferences/runs", "/inferences/site-profile", "/inferences/setup"];

test("showcase, deployments and legacy root remain accessible while child routes retain their guards", () => {
  assert.deepEqual(
    Object.keys(definition.routes).sort(),
    [
      "/inference-fleets",
      "/inference-fleets/models",
      "/inference-fleets/deployments",
      "/inference-fleets/deployments/new",
      "/inference-fleets/deployments/:fleet/details",
      "/inference-fleets/new",
      "/inference-fleets/services/:release",
      "/inference-fleets/:fleet/details",
      ...inferencePaths,
    ].sort(),
  );
  for (const path of inferencePaths.filter(path => path !== "/inferences")) assert.equal(definition.routes[path]().props.permission, "swiss.view", path);
  for (const path of ["/inference-fleets/new", "/inference-fleets/deployments/new"]) assert.equal(definition.routes[path]().props.permission, "inference-fleets.create", path);
  for (const path of ["/inference-fleets/services/:release", "/inference-fleets/:fleet/details", "/inference-fleets/deployments/:fleet/details"]) assert.equal(definition.routes[path]().props.permission, "inference-fleets.view", path);
  for (const path of ["/inference-fleets", "/inference-fleets/models", "/inference-fleets/deployments", "/inferences"]) assert.equal(definition.routes[path]().props.permission, undefined, path);
});

test("legacy root redirects bare visits to model showcase and tab visits to deployments", () => {
  globalThis.__fleetLocation = { pathname: "/inference-fleets", search: "?q=Qwen", hash: "", state: { origin: "link" } };
  let route = definition.routes["/inference-fleets"]();
  let redirect = route.type(route.props);
  assert.equal(redirect.props.replace, true);
  assert.equal(redirect.props.to.pathname, "/inference-fleets/models");
  assert.equal(redirect.props.to.search, "?q=Qwen");
  assert.deepEqual(redirect.props.state, { origin: "link" });

  globalThis.__fleetLocation = { pathname: "/inference-fleets", search: "?tab=instances&q=Qwen", hash: "#top", state: { origin: "tab" } };
  route = definition.routes["/inference-fleets"]();
  redirect = route.type(route.props);
  assert.equal(redirect.props.replace, true);
  assert.equal(redirect.props.to.pathname, "/inference-fleets/deployments");
  assert.equal(redirect.props.to.search, "?tab=instances&q=Qwen");
  assert.equal(redirect.props.to.hash, "#top");
  delete globalThis.__fleetLocation;
});

test("legacy list redirect preserves filters, hash and router state", () => {
  const state = { fromList: true, table: { page: 3 } };
  globalThis.__fleetLocation = { pathname: "/inferences", search: "?q=Qwen&namespace=llm-route&state=applied", hash: "#selected", state };
  const route = definition.routes["/inferences"]();
  const redirect = route.type(route.props);
  assert.equal(redirect.props.replace, true);
  assert.equal(redirect.props.to.pathname, "/inference-fleets/deployments");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(redirect.props.to.search)), { q: "Qwen", namespace: "llm-route", state: "applied", tab: "instances" });
  assert.equal(redirect.props.to.hash, "#selected");
  assert.equal(redirect.props.state, state);
  delete globalThis.__fleetLocation;
});

test("legacy deploy redirect removes only deploy and carries every prefill with the instances origin", () => {
  const prefill = { catalog: "internal", model: "Qwen/32B", variant: "recipe-a", node: "gpu-1", localPath: "/weights/qwen", modelKey: "models/qwen", labelPrefix: "chat", namespace: "llm", extra: "keep" };
  globalThis.__fleetLocation = { pathname: "/inferences", search: `?deploy=1&${new URLSearchParams(prefill)}`, hash: "", state: { fromList: true, previous: "catalog" } };
  const route = definition.routes["/inferences"]();
  const redirect = route.type(route.props);
  const target = new URL(redirect.props.to, "https://console.example");
  assert.equal(target.pathname, "/inference-fleets/new");
  assert.deepEqual(Object.fromEntries(target.searchParams), prefill);
  assert.deepEqual(redirect.props.state, { fromList: true, previous: "catalog", from: "/inference-fleets/deployments?tab=instances" });
  assert.equal(redirect.props.replace, true);
  delete globalThis.__fleetLocation;
});

test("menus split read-only model showcase and deployments ops cleanly under inferences", () => {
  assert.deepEqual(definition.menus.map(({ name, path, section, order, icon }) => [name, path, section, order, icon]), [
    ["inference-fleets", "/inference-fleets/models", "inferences", 0, "layers"],
    ["catalog", "/inferences/catalog", "inferences", 1, "library"],
    ["deployments", "/inference-fleets/deployments", "inferences", 2, "rocket"],
    ["runs", "/inferences/runs", "inferences", 4, "activity"],
    ["nodes", "/inferences/nodes", "resources", 0, "server"],
    ["gpus", "/inferences/gpus", "resources", 1, "cpu"],
    ["site-profile", "/inferences/site-profile", "system", 3, "sliders-horizontal"],
  ]);
  for (const menu of definition.menus) {
    assert.equal(menu.authKey, menu.name === "inference-fleets" || menu.name === "deployments" ? undefined : "swiss.view");
    assert.ok(definition.routes[menu.path]);
    for (const locale of ["zh-CN", "en-US"]) assert.ok(definition.translations[locale][menu.i18nKey]);
  }
  for (const translations of Object.values(definition.translations)) assert.equal(Object.hasOwn(translations, "menu.index"), false);
});

test("catalog topbar, overview and Playground provider are registered once", () => {
  assert.deepEqual(definition.topbarItems, [{ id: "catalog", label: "模型库", i18nKey: "menu.catalogTopbar", to: "/inferences/catalog", icon: "library", permission: "swiss.view" }]);
  assert.equal(definition.overviewWidgets.length, 1);
  assert.equal(definition.overviewWidgets[0].id, "inferences");
  assert.equal(definition.overviewWidgets[0].permission, "swiss.view");
  assert.equal(typeof definition.overviewWidgets[0].component, "function");
  assert.equal(definition.playgroundTargets.length, 1);
  assert.equal(typeof definition.components.MemberConfigEditor, "function");
});

test("create wizard back pops in-app history instead of pushing a loop back to /inference-fleets/new", () => {
  const { resolveCreateBackNavigation } = runtimeMod;
  assert.deepEqual(
    resolveCreateBackNavigation({ from: "/inferences/catalog/deepseek-v4-flash?catalog=upstreamv2", originState: { fromList: true } }, 2),
    { delta: -1 },
  );
  assert.deepEqual(
    resolveCreateBackNavigation({ from: "/inferences/catalog/deepseek-v4-flash?catalog=upstreamv2", originState: { fromList: true } }, 0),
    { to: "/inferences/catalog/deepseek-v4-flash?catalog=upstreamv2", replace: true, state: { fromList: true } },
  );
  assert.deepEqual(
    resolveCreateBackNavigation({ from: "/inference-fleets/deployments?tab=instances" }, 2),
    { to: "/inference-fleets/deployments?tab=instances", replace: true, state: undefined },
  );
  assert.deepEqual(
    resolveCreateBackNavigation(null, 2),
    { to: "/inference-fleets/deployments", replace: true, state: undefined },
  );
  assert.deepEqual(
    resolveCreateBackNavigation({ from: "//evil.example/phish" }, 0),
    { to: "/inference-fleets/deployments", replace: true, state: undefined },
  );
});

test("standalone and draft editing import the native editor without host capability probing or a review drawer", async () => {
  const [runtimeSource, wizard, memberConfig] = await Promise.all(["runtime.tsx", "QuickCreate.tsx", "memberConfig.ts"].map(path => readFile(new URL(`../src/${path}`, import.meta.url), "utf8")));
  assert.match(runtimeSource, /import \{ MemberConfigEditor \} from "\.\/inferences\/components\/MemberConfigEditor"/);
  assert.match(wizard, /import \{ DraftMemberConfigEditor \} from "\.\/inferences\/components\/MemberConfigEditor"/);
  assert.match(wizard, /<DraftMemberConfigEditor/);
  assert.doesNotMatch(wizard, /MemberConfigDrawer|<Sheet(?:Content)?\b/);
  for (const source of [runtimeSource, wizard, memberConfig]) assert.doesNotMatch(source, /memberConfigCapability|InferenceEditorCapability|getHostSDK\(\)\.inference|hostEditor/);
});
