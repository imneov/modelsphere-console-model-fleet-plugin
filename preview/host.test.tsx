import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";

// Keep this test independent from the migrated modules' test host setup.
vi.hoisted(() => { Reflect.deleteProperty(globalThis, "__MODELSPHERE_SDK__"); });

afterEach(() => { document.body.innerHTML = ""; });

it("boots the standalone preview before inference translations evaluate", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  await import("./main");
  const { getConsoleRuntime } = await import("@modelsphere/plugin-sdk");
  expect(getConsoleRuntime().getT("inferences")("dashboard.catalog")).toBe("模型库");
  await vi.waitFor(() => expect(document.body.textContent).toContain("ModelSphere"));
  expect(document.body.textContent).toContain("本地预览");
}, 30_000);

it("resolves every shared inference label through the preview host in both locales", async () => {
  await import("./host");
  const { getConsoleRuntime } = await import("@modelsphere/plugin-sdk");
  const { setLocale } = await import("./i18n");
  const expected = {
    "zh-CN": { "actions.add": "添加", "actions.edit": "编辑", "actions.delete": "删除", "actions.save": "保存", "actions.cancel": "取消", "actions.close": "关闭", "actions.refresh": "刷新", "status.loading": "加载中…", "table.actions": "操作" },
    "en-US": { "actions.add": "Add", "actions.edit": "Edit", "actions.delete": "Delete", "actions.save": "Save", "actions.cancel": "Cancel", "actions.close": "Close", "actions.refresh": "Refresh", "status.loading": "Loading…", "table.actions": "Actions" },
  };
  for (const locale of ["zh-CN", "en-US"] as const) {
    setLocale(locale);
    const t = getConsoleRuntime().getT("inferences");
    for (const [key, value] of Object.entries(expected[locale])) expect(t(`common:${key}`)).toBe(value);
  }
  setLocale("zh-CN");
});


it.each([
  ["/inference-fleets?tab=instances", "/inference-fleets"],
  ["/inference-fleets/example/details", "/inference-fleets"],
  ["/inferences/example/details", "/inferences"],
  ["/inferences/catalog", "/inferences"],
])("uses the actual router module path at %s", async (path, base) => {
  await import("./host");
  const { getConsoleRuntime } = await import("@modelsphere/plugin-sdk");
  function Probe() {
    const modulePath = getConsoleRuntime().useModulePath();
    return <output>{JSON.stringify([modulePath(""), modulePath("catalog"), modulePath("/setup")])}</output>;
  }
  const html = renderToStaticMarkup(<MemoryRouter initialEntries={[path]}><Probe /></MemoryRouter>);
  expect(html).toContain(JSON.stringify([base, `${base}/catalog`, `${base}/setup`]).replaceAll('"', "&quot;"));
});
