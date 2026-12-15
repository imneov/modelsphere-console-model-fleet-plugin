// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApi, planValues, type Transport } from "./api";
import { QuickCreate } from "./QuickCreate";
import { mockTransport, newMockState } from "../preview/data";
import { setLocale } from "./inferences/test-support/i18n";

let root: Root;
let container: HTMLDivElement;
const actor = { origin: "https://console.example", username: "wizard-test" };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  setLocale("zh-CN");
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function button(label: string) {
  const found = [...container.querySelectorAll("button")].find(element =>
    !element.closest("[hidden]") && (element.textContent?.trim() === label || element.getAttribute("aria-label") === label));
  if (!found) throw new Error(`Missing button ${label}: ${container.textContent}`);
  return found;
}
async function ready(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    check();
  }, { timeout: 3000, interval: 15 });
}
async function click(label: string) {
  await act(() => button(label).click());
}
function field(label: string) {
  return [...container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea")]
    .find(element => !element.closest("[hidden]") && (element.getAttribute("aria-label") === label || element.labels?.[0]?.textContent?.includes(label)));
}
async function input(label: string, value: string) {
  const element = field(label);
  if (!element) throw new Error(`Missing input ${label}`);
  await act(() => {
    Object.getOwnPropertyDescriptor(element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function harness(seed = false) {
  let state = newMockState(seed ? undefined : []);
  const calls: { path: string; method?: string; body?: Record<string, unknown> }[] = [];
  const backend = mockTransport(() => state, next => { state = next; });
  const transport: Transport = async (path, init) => {
    calls.push({ path, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const response = await backend(path, init);
    // The preview data omits node names; add stable identities for legacy node hints.
    if (path.endsWith("/nodes")) {
      const payload = await response.json();
      payload.nodes = payload.nodes.map((node: { GPUProduct: string }, index: number) => ({ ...node, Name: `gpu-${node.GPUProduct.toLowerCase()}-${index}` }));
      return Response.json(payload);
    }
    if (path.includes("/catalog/") && !path.includes("/history")) {
      const payload = await response.json();
      payload.variant.values = { model: { gpus: payload.variant.requires.gpus }, replicaCount: 1, image: { repository: "registry.example/engine", tag: "1" } };
      return Response.json(payload);
    }
    return response;
  };
  const api = createApi(transport);
  const completed = vi.fn();
  const back = vi.fn();
  return { api, calls, completed, back, state: () => state };
}
async function mount(test: ReturnType<typeof harness>, prefill?: ComponentProps<typeof QuickCreate>["prefill"], canCreate = true) {
  await act(() => root.render(<QuickCreate api={test.api} actor={actor} canCreate={canCreate}
    recoveryKey="wizard-test" onBack={test.back} onComplete={test.completed} prefill={prefill} />));
}
async function configure() {
  await ready(() => expect(button("下一步：配置参数").disabled).toBe(false));
  await click("下一步：配置参数");
  await ready(() => expect(container.querySelector('[aria-label="GPU 卡数"]'), container.textContent ?? "").not.toBeNull());
}
async function review() {
  await ready(() => expect(button("下一步：检查并创建").disabled).toBe(false));
  await click("下一步：检查并创建");
  await ready(() => expect(button("创建模型服务").disabled).toBe(false));
}

it("loads inventory in step one and completes all three steps through real compose, Diff, install and Fleet publication", async () => {
  const test = harness();
  await mount(test);
  await ready(() => expect(container.querySelector('[aria-label="选择 H800"]')).not.toBeNull());
  expect(test.calls.some(call => call.path.endsWith("/nodes"))).toBe(true);
  expect(test.calls.some(call => call.path.endsWith("/plans"))).toBe(false);
  expect(container.querySelector('[data-slot="sheet-content"]')).toBeNull();
  await configure();
  expect(test.calls.some(call => call.path.endsWith("/install"))).toBe(false);
  await review();
  expect(test.calls.some(call => call.path.endsWith("/diff"))).toBe(true);
  await click("创建模型服务");
  await ready(() => {
    const list = container.querySelector('ol[aria-label="创建执行步骤"]');
    expect(list).not.toBeNull();
    const items = [...list!.querySelectorAll("li.fleet-exec-step")];
    expect(items.length).toBeGreaterThanOrEqual(4);
    expect(items.every((item) => item.getAttribute("data-state") === "done")).toBe(true);
  });
  await ready(() => expect(test.completed).toHaveBeenCalledOnce());
  expect(test.state().fleets).toHaveLength(1);
  expect(test.state().fleets[0].creation?.request.members).toHaveLength(1);
  expect(test.calls.filter(call => call.path.endsWith("/install"))).toHaveLength(1);
  expect(localStorage.getItem("wizard-test")).toBeNull();
});

it("honors an explicit recipe over the automatic model default", async () => {
  const test = harness();
  await mount(test, { catalog: "models", model: "qwen3-8b", variant: "sglang-tp2-h800" });
  await ready(() => expect(container.querySelector<HTMLInputElement>('[aria-label="选择 H800"]')?.checked).toBe(true));
  expect(container.querySelector<HTMLInputElement>('[aria-label="选择 A100"]')?.checked).toBe(false);
  await configure();
  await review();
  const compositions = test.calls.filter(call => call.path.endsWith("/plans"));
  expect(compositions.length).toBeGreaterThan(0);
  expect(compositions.every(call => call.body?.variant === "sglang-tp2-h800")).toBe(true);
});

it("blocks creation without permission and performs no bootstrap or write requests", async () => {
  const test = harness();
  await mount(test, undefined, false);
  expect(container.textContent).toContain("权限");
  expect(test.calls).toEqual([]);
});

it("keeps independent member card drafts when switching, returning from review and renaming", async () => {
  const test = harness();
  await mount(test);
  await ready(() => expect(container.querySelector('[aria-label="选择 H800"]')).not.toBeNull());
  await act(() => container.querySelector<HTMLInputElement>('[aria-label="选择 H800"]')!.click());
  await configure();
  await click("配置 A100");
  await ready(() => expect(field("GPU 卡数")?.value).toBe("1"));
  await input("GPU 卡数", "2");
  await click("配置 H800");
  await ready(() => expect(field("GPU 卡数")?.value).toBe("2"));
  await input("GPU 卡数", "4");
  await click("配置 A100");
  await ready(() => expect(field("GPU 卡数")?.value).toBe("2"));
  await review();
  await input("服务名称", "renamed-service");
  await ready(() => expect(button("创建模型服务").disabled).toBe(false));
  await click("返回第 2 步调整");
  await click("配置 H800");
  await ready(() => expect(field("GPU 卡数")?.value).toBe("4"));
  await click("配置 A100");
  await ready(() => expect(field("GPU 卡数")?.value).toBe("2"));
  await review();
  await click("创建模型服务");
  await ready(() => {
    const list = container.querySelector('ol[aria-label="创建执行步骤"]');
    expect(list).not.toBeNull();
    const items = [...list!.querySelectorAll("li.fleet-exec-step")];
    expect(items.length).toBeGreaterThanOrEqual(4);
    expect(items.every((item) => item.getAttribute("data-state") === "done")).toBe(true);
  });
  await ready(() => expect(test.completed).toHaveBeenCalledOnce());
  const plans = Object.values(test.state().releases).map(release => release.plan);
  expect(plans).toHaveLength(2);
  expect(plans.every(plan => plan.release.namespace === "renamed-service")).toBe(true);
  expect(Object.fromEntries(plans.map(plan => [(planValues(plan).model as { gpuProduct: string }).gpuProduct, planValues(plan).replicaCount]))).toEqual({ A100: 2, H800: 2 });
});

it("submits append from the review after changing to an existing service name", async () => {
  const test = harness();
  await mount(test);
  await configure();
  await review();
  await input("服务名称", "existing-service");
  await ready(() => expect(button("创建模型服务").disabled).toBe(false));
  await click("创建模型服务");
  await ready(() => {
    const list = container.querySelector('ol[aria-label="创建执行步骤"]');
    expect(list).not.toBeNull();
    const items = [...list!.querySelectorAll("li.fleet-exec-step")];
    expect(items.length).toBeGreaterThanOrEqual(4);
    expect(items.every((item) => item.getAttribute("data-state") === "done")).toBe(true);
  });
  await ready(() => expect(test.completed).toHaveBeenCalledOnce());
  await act(() => root.unmount());
  root = createRoot(container);
  test.completed.mockClear();
  const before = test.calls.length;
  await mount(test);
  await configure();
  await input("GPU 卡数", "2");
  await review();
  await input("服务名称", "existing-service");
  await ready(() => expect(button("确认合入模型服务").disabled).toBe(false));
  const rename = [...container.querySelectorAll("button")].find(element => element.textContent?.startsWith("改名新建 ("))!;
  await act(() => rename.click());
  await ready(() => expect(button("创建模型服务").disabled).toBe(false));
  const append = [...container.querySelectorAll("button")].find(element => element.textContent?.startsWith("改为合入已有 ("))!;
  await act(() => append.click());
  await ready(() => expect(button("确认合入模型服务").disabled).toBe(false));
  await click("确认合入模型服务");
  await ready(() => expect(test.completed).toHaveBeenCalledOnce());
  expect(test.state().fleets).toHaveLength(1);
  expect(test.state().fleets[0].spec.members).toHaveLength(2);
  expect(planValues(test.state().releases["existing-service/existing-service-02"].plan).replicaCount).toBe(2);
  expect(test.calls.slice(before).filter(call => call.method === "POST" && call.path.endsWith("/members"))).toHaveLength(1);
  expect(test.calls.slice(before).filter(call => call.method === "POST" && call.path.endsWith("/model-fleets"))).toHaveLength(0);
}, 15_000);

it("resolves catalog/model/recipe and retains legacy path, node and model-label hints in the final plan", async () => {
  const test = harness();
  await mount(test, { catalog: "models", model: "qwen3-8b", variant: "sglang-tp2-h800", localPath: "/weights/prefilled", node: "gpu-h800-0", modelKey: "qwen-ready", labelPrefix: "models.example" });
  await configure();
  await review();
  await click("创建模型服务");
  await ready(() => {
    const list = container.querySelector('ol[aria-label="创建执行步骤"]');
    expect(list).not.toBeNull();
    const items = [...list!.querySelectorAll("li.fleet-exec-step")];
    expect(items.length).toBeGreaterThanOrEqual(4);
    expect(items.every((item) => item.getAttribute("data-state") === "done")).toBe(true);
  });
  await ready(() => expect(test.completed).toHaveBeenCalledOnce());
  const plan = Object.values(test.state().releases)[0].plan;
  expect(plan.source).toMatchObject({ catalogName: "models", model: "qwen3-8b", variant: "sglang-tp2-h800" });
  const values = planValues(plan);
  expect(values.model).toMatchObject({ localPath: "/weights/prefilled" });
  expect(values.nodeSelector).toMatchObject({ "kubernetes.io/hostname": "gpu-h800-0", "models.example/qwen-ready": "ready" });
});

it("shows a conflicting node hint and blocks review instead of discarding the hint", async () => {
  const test = harness();
  await mount(test, { catalog: "models", model: "qwen3-8b", variant: "sglang-tp2-h800", node: "gpu-a100-4" });
  await ready(() => expect(button("下一步：配置参数").disabled).toBe(false));
  await click("下一步：配置参数");
  await ready(() => expect(container.textContent).toContain("指定节点 gpu-a100-4 不满足 H800"));
  await click("下一步：检查并创建");
  expect(container.textContent).toContain("请完成各成员的参数配置");
  expect(test.calls.some(call => call.path.endsWith("/plans") || call.path.endsWith("/install"))).toBe(false);
});

it.each([
  ["A100", "H800", "每引擎主机缓存预算", "32GB", "主机内存缓存预算（GB）", "96"],
  ["H800", "A100", "主机内存缓存预算（GB）", "32", "每引擎主机缓存预算", "96GB"],
])("syncs host KV mode from %s to %s while preserving the target recipe, GPU allocation and engine budget", async (source, target, sourceBudget, sourceValue, targetBudget, targetValue) => {
  const test = harness();
  await mount(test);
  await ready(() => expect(container.querySelector('[aria-label="选择 H800"]')).not.toBeNull());
  await act(() => container.querySelector<HTMLInputElement>('[aria-label="选择 H800"]')!.click());
  await configure();
  await click(`配置 ${target}`);
  await input("GPU 卡数", target === "H800" ? "4" : "2");
  await click("KV 缓存加速");
  const host = [...container.querySelectorAll("button")].find(element => !element.closest("[hidden]") && element.textContent?.startsWith("本机内存"))!;
  await act(() => host.click());
  await input(targetBudget, targetValue);
  await click(`配置 ${source}`);
  await click("KV 缓存加速");
  const sourceHost = [...container.querySelectorAll("button")].find(element => !element.closest("[hidden]") && element.textContent?.startsWith("本机内存"))!;
  await act(() => sourceHost.click());
  await input(sourceBudget, sourceValue);
  await ready(() => expect(button("同步通用配置").disabled).toBe(false));
  await click("同步通用配置");
  await click(`配置 ${target}`);
  await ready(() => expect(field("GPU 卡数")?.value).toBe(target === "H800" ? "4" : "2"));
  await click("KV 缓存加速");
  await ready(() => expect(field(targetBudget)?.value).toBe(targetValue));
  const targetHost = [...container.querySelectorAll("button")].find(element => !element.closest("[hidden]") && element.textContent?.startsWith("本机内存"))!;
  expect(targetHost.getAttribute("aria-pressed")).toBe("true");
  await review();
  await click("创建模型服务");
  await ready(() => {
    const list = container.querySelector('ol[aria-label="创建执行步骤"]');
    expect(list).not.toBeNull();
    const items = [...list!.querySelectorAll("li.fleet-exec-step")];
    expect(items.length).toBeGreaterThanOrEqual(4);
    expect(items.every((item) => item.getAttribute("data-state") === "done")).toBe(true);
  });
  await ready(() => expect(test.completed).toHaveBeenCalledOnce());
  const plan = Object.values(test.state().releases).map(release => release.plan).find(plan => (planValues(plan).model as { gpuProduct: string }).gpuProduct === target)!;
  expect(plan.source.variant).toBe(target === "H800" ? "sglang-tp2-h800" : "vllm-tp1-a100");
  expect(planValues(plan).replicaCount).toBe(2);
  expect(planValues(plan).localKVOffload).toMatchObject({ enabled: true, ...(target === "H800" ? { hicache: { size: 96 } } : { mooncakeStore: { globalSegmentSize: "96GB" } }) });
});

it("preserves invalid YAML across member switches and step remounts, restores layout, and blocks review until corrected", async () => {
  const test = harness();
  await mount(test);
  await ready(() => expect(container.querySelector('[aria-label="选择 H800"]')).not.toBeNull());
  await act(() => container.querySelector<HTMLInputElement>('[aria-label="选择 H800"]')!.click());
  await configure();
  await click("配置 H800");
  await click("编辑 YAML");
  expect(container.querySelector('.fleet-member-editor-instance:not([hidden]) [aria-label="配置章节"]')).toBeNull();
  await input("自定义配置", "model: [");
  await click("最大化");
  expect(container.querySelector(".fleet-inline-editor-maximized")).not.toBeNull();
  await click("还原");
  expect(container.querySelector(".fleet-inline-editor-maximized")).toBeNull();
  await click("最大化");
  await click("编辑 YAML");
  expect(container.querySelector(".fleet-inline-editor-maximized")).toBeNull();
  await click("配置 A100");
  await click("编辑 YAML");
  await input("自定义配置", "env:\n  - name: ONLY_A100\n    value: kept\n");
  await click("配置 H800");
  await click("编辑 YAML");
  expect(field("自定义配置")?.value).toBe("model: [");
  await click("上一步");
  await configure();
  await click("配置 H800");
  await click("编辑 YAML");
  expect(field("自定义配置")?.value).toBe("model: [");
  await click("下一步：检查并创建");
  expect(button("下一步：检查并创建")).toBeDefined();
  expect(test.calls.some(call => call.path.endsWith("/plans"))).toBe(false);
  await input("自定义配置", "extraArgs:\n  - --only-h800\n");
  await review();
  await click("创建模型服务");
  await ready(() => {
    const list = container.querySelector('ol[aria-label="创建执行步骤"]');
    expect(list).not.toBeNull();
    const items = [...list!.querySelectorAll("li.fleet-exec-step")];
    expect(items.length).toBeGreaterThanOrEqual(4);
    expect(items.every((item) => item.getAttribute("data-state") === "done")).toBe(true);
  });
  await ready(() => expect(test.completed).toHaveBeenCalledOnce());
  const plans = Object.values(test.state().releases).map(release => release.plan);
  const a100 = plans.find(plan => plan.source.variant === "vllm-tp1-a100")!;
  const h800 = plans.find(plan => plan.source.variant === "sglang-tp2-h800")!;
  expect(planValues(a100).env).toEqual([{ name: "ONLY_A100", value: "kept" }]);
  expect(planValues(h800).extraArgs).toEqual(["--only-h800"]);
  expect(planValues(h800).env).toBeUndefined();
});

it("opens each runtime topology box's corresponding real configuration tab", async () => {
  const test = harness();
  await mount(test);
  await configure();
  const workspace = container.querySelector('.fleet-member-editor-instance:not([hidden])')!;
  expect(workspace.querySelector('[aria-label="切换部署配方"]')).toBeNull();
  const toolbar = workspace.querySelector('.fleet-member-toolbar')!;
  expect(toolbar.querySelectorAll('[aria-label="配置章节"] button')).toHaveLength(5);
  expect(toolbar.textContent).toContain("编辑 YAML");
  const memberCard = container.querySelector('.fleet-member-rail > button')!;
  expect(memberCard.querySelectorAll('.fleet-member-card-row')).toHaveLength(2);
  expect(memberCard.textContent).not.toMatch(/预计|个可选配方/);
  for (const [box, tab] of [
    ["访问与运行保障", "访问与运行保障"], ["并发控制与队列", "访问与运行保障"],
    ["运行与资源（核心引擎）", "运行与资源"], ["KV 缓存加速", "KV 缓存加速"],
    ["弹性与 SLO（LLMScaler）", "弹性与 SLO"], ["底层算力与编译缓存", "运行与资源"],
  ]) {
    await click("基础配置");
    const diagram = [...container.querySelectorAll('[aria-label="推理服务运行时拓扑与参数概览"]')].find(element => !element.closest("[hidden]"))!;
    const destination = [...diagram.querySelectorAll("button")].find(element => element.querySelector("strong")?.textContent?.startsWith(box))!;
    await act(() => destination.click());
    const active = [...container.querySelectorAll('[aria-label="配置章节"] button[aria-current="step"]')].find(element => !element.closest("[hidden]"));
    expect(active?.textContent).toBe(tab);
    expect(diagram.isConnected).toBe(false);
  }
});

it("rejects unsupported shared KV sync without changing either member or reporting success", async () => {
  const test = harness();
  await mount(test);
  await ready(() => expect(container.querySelector('[aria-label="选择 H800"]')).not.toBeNull());
  await act(() => container.querySelector<HTMLInputElement>('[aria-label="选择 H800"]')!.click());
  await configure();
  await click("配置 A100");
  await input("GPU 卡数", "2");
  await click("编辑 YAML");
  const targetYaml = "env:\n  - name: TARGET_ONLY\n    value: retained\n";
  await input("自定义配置", targetYaml);
  await click("配置 H800");
  await click("编辑 YAML");
  const sourceYaml = "storageKVOffload:\n  enabled: true\n  storage_backend: mooncake\n  mooncake:\n    master: mooncake:50051\n";
  await input("自定义配置", sourceYaml);
  await click("编辑 YAML");
  await ready(() => expect(button("同步通用配置").disabled).toBe(false));
  await click("同步通用配置");
  expect(container.textContent).toContain("不支持共享 KV");
  expect(container.textContent).not.toContain("已将非硬件绑定通用配置同步");
  await click("编辑 YAML");
  expect(field("自定义配置")?.value).toBe(sourceYaml);
  await click("配置 A100");
  expect(field("自定义配置")?.value).toBe(targetYaml);
  await click("编辑 YAML");
  expect(field("GPU 卡数")?.value).toBe("2");
  expect(test.calls.some(call => call.path.endsWith("/plans") || call.path.endsWith("/install"))).toBe(false);
});
