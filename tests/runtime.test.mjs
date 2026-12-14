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
      if (args.path === "./FleetStatus") return { contents: "export const FleetStatusLocale = {Provider: () => null};" };
      if (args.path === "./playgroundProvider") return { contents: "export const playgroundProvider = {id: 'inferences'};" };
      return { contents: `const Page = () => null; export { Page as default, Page as FleetBrowser, Page as MemberServiceDetail, Page as QuickCreate, Page as MemberConfigEditor, Page as InferencesOverview, Page as SwissScope, Page as Link, Page as useLocation, Page as useNavigate, Page as useParams, Page as useSearchParams, Page as Alert, Page as AlertDescription, Page as LoadingBlock, Page as Activity, Page as Bot, Page as Cpu, Page as Library, Page as Server, Page as SlidersHorizontal };` };
    });
  } }],
});
await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
const definition = globalThis.__fleetRegistration;
delete globalThis.__fleetRegistration;

const inferencePaths = ["/inferences", "/inferences/:release/details", "/inferences/catalog", "/inferences/catalog/:name", "/inferences/nodes", "/inferences/gpus", "/inferences/runs", "/inferences/site-profile", "/inferences/setup"];

test("shared shell and exact legacy root remain accessible while child routes retain their guards", () => {
  assert.deepEqual(Object.keys(definition.routes).sort(), ["/inference-fleets", "/inference-fleets/new", "/inference-fleets/services/:release", "/inference-fleets/:fleet/details", ...inferencePaths].sort());
  for (const path of inferencePaths.filter(path => path !== "/inferences")) assert.equal(definition.routes[path]().props.permission, "swiss.view", path);
  assert.equal(definition.routes["/inference-fleets/new"]().props.permission, "inference-fleets.create");
  for (const path of ["/inference-fleets/services/:release", "/inference-fleets/:fleet/details"]) assert.equal(definition.routes[path]().props.permission, "inference-fleets.view");
  for (const path of ["/inference-fleets", "/inferences"]) assert.equal(definition.routes[path]().props.permission, undefined);
});

test("legacy list redirect preserves filters, hash and router state", () => {
  const state = { fromList: true, table: { page: 3 } };
  globalThis.__fleetLocation = { pathname: "/inferences", search: "?q=Qwen&namespace=llm-route&state=applied", hash: "#selected", state };
  const route = definition.routes["/inferences"]();
  const redirect = route.type(route.props);
  assert.equal(redirect.props.replace, true);
  assert.equal(redirect.props.to.pathname, "/inference-fleets");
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
  assert.deepEqual(redirect.props.state, { fromList: true, previous: "catalog", from: "/inference-fleets?tab=instances" });
  assert.equal(redirect.props.replace, true);
  delete globalThis.__fleetLocation;
});

test("menus expose one shared entry without inheriting a single-tab permission or index translation", () => {
  assert.deepEqual(definition.menus.map(({name, section, order, icon}) => [name, section, order, icon]), [
    ["inference-fleets", "inferences", 0, "layers"], ["catalog", "inferences", 1, "library"], ["runs", "inferences", 3, "activity"],
    ["nodes", "resources", 0, "server"], ["gpus", "resources", 1, "cpu"], ["site-profile", "system", 3, "sliders-horizontal"],
  ]);
  for (const menu of definition.menus) {
    assert.equal(menu.authKey, menu.name === "inference-fleets" ? undefined : "swiss.view");
    assert.ok(definition.routes[menu.path]);
    for (const locale of ["zh-CN", "en-US"]) assert.ok(definition.translations[locale][menu.i18nKey]);
  }
  for (const translations of Object.values(definition.translations)) assert.equal(Object.hasOwn(translations, "menu.index"), false);
});

test("catalog topbar, overview and Playground provider are registered once", () => {
  assert.deepEqual(definition.topbarItems, [{ id: "catalog", label: "模型广场", i18nKey: "menu.catalogTopbar", to: "/inferences/catalog", icon: "library", permission: "swiss.view" }]);
  assert.equal(definition.overviewWidgets.length, 1);
  assert.equal(definition.overviewWidgets[0].id, "inferences");
  assert.equal(definition.overviewWidgets[0].permission, "swiss.view");
  assert.equal(typeof definition.overviewWidgets[0].component, "function");
  assert.equal(definition.playgroundTargets.length, 1);
  assert.equal(typeof definition.components.MemberConfigEditor, "function");
});

test("standalone and draft editing import the native editor without host capability probing or a review drawer", async () => {
  const [runtimeSource, wizard, memberConfig] = await Promise.all(["runtime.tsx", "QuickCreate.tsx", "memberConfig.ts"].map(path => readFile(new URL(`../src/${path}`, import.meta.url), "utf8")));
  assert.match(runtimeSource, /import \{ MemberConfigEditor \} from "\.\/inferences\/components\/MemberConfigEditor"/);
  assert.match(wizard, /import \{ DraftMemberConfigEditor \} from "\.\/inferences\/components\/MemberConfigEditor"/);
  assert.match(wizard, /<DraftMemberConfigEditor/);
  assert.doesNotMatch(wizard, /MemberConfigDrawer|<Sheet(?:Content)?\b/);
  for (const source of [runtimeSource, wizard, memberConfig]) assert.doesNotMatch(source, /memberConfigCapability|InferenceEditorCapability|getHostSDK\(\)\.inference|hostEditor/);
});
