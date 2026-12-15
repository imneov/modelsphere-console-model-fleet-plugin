// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  InferenceMemberConfigContext,
  InferenceMemberConfigEditorProps,
} from "../../memberConfigTypes";
import { mergeValues, parseValues } from "../override-yaml";
import en from "../locales/en-US.json";
import zh from "../locales/zh-CN.json";
import { MemberConfigEditor } from "./MemberConfigEditor";
import { getHostSDK } from "@modelsphere/plugin-sdk";
const setLocale = (locale: string) => getHostSDK().setLocale(locale);
import { memberCardCounts } from "../member-config";

let container: HTMLDivElement;
let root: Root;
const sections = {
  basics: "选择模型与配方",
  runtime: "运行与资源",
  cache: "KV 缓存加速",
  scale: "弹性与 SLO",
  operations: "访问与运行保障",
  review: "检查并保存",
};

function button(...labels: string[]): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((element) =>
    labels.some((label) => element.textContent?.includes(label)),
  );
  if (!found) throw new Error(`Button not found: ${labels.join(" / ")}`);
  return found;
}

async function input(labels: string[], value: string) {
  const element = [...container.querySelectorAll("input, textarea")].find(
    (field) => labels.includes(field.getAttribute("aria-label") ?? ""),
  );
  if (!(
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement
  ))
    throw new Error(`Input not found: ${labels.join(" / ")}`);
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(
      element,
      value,
    );
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function fixture(pd = false) {
  const variant = {
    id: pd ? "sglang-pd" : "sglang-tp2",
    version: "1.0.0",
    digest: "sha256:recipe",
    engine: "sglang",
    chart: { name: "sglang", version: "0.9.0" },
    requires: { gpus: 2, vendor: "nvidia" as const },
    servedName: "qwen",
    image: { repository: "registry.example/sglang", tag: "1" },
    values: {
      model: { gpus: 2 },
      replicaCount: 1,
      image: { repository: "registry.example/sglang", tag: "1" },
      resources: {
        requests: { cpu: "1", memory: "2Gi" },
        limits: { cpu: "2", memory: "4Gi" },
      },
      ...(pd
        ? {
            pd: {
              enabled: true,
              colocate: false,
              prefill: { replicas: 1, gpus: 2 },
              decode: { replicas: 1, gpus: 2 },
            },
          }
        : {}),
    },
  };
  const context: InferenceMemberConfigContext = {
    cluster: {
      name: "member-cluster",
      profile: "site",
      catalog: "default",
      version: "1",
      namespace: "models",
      allowDeploy: true,
      catalogs: [
        {
          name: "default",
          url: "catalog",
          source: "catalog",
          default: true,
          schema: "v2",
        },
      ],
    },
    profile: {
      name: "site",
      model: { pathTemplate: "/models/{{name}}" },
      route: { enabled: true, nginxService: "llm/openresty" },
    },
    nodes: [
      {
        Name: "gpu-01",
        GPUProduct: "H100",
        GPUs: 32,
        Ready: true,
        Schedulable: true,
        gpusFree: 32,
      },
    ],
    model: {
      ref: "main",
      schema: "v2",
      model: {
        name: "Qwen3-8B",
        displayName: "Qwen3-8B",
        source: { hf: "Qwen/Qwen3-8B" },
        defaultVariant: variant.id,
        variants: [variant],
      },
      variant,
    },
    routeOptions: { route: "service", directives: [], advanced: [] },
  };
  const compose = vi.fn(async (request: Record<string, unknown>) => {
    const selected = context.model.model.variants.find(
      (item) => item.id === request.variant,
    ) as typeof variant | undefined;
    const overrides = request.overrides as Record<string, unknown> | undefined;
    const edits =
      typeof request.editsYAML === "string"
        ? parseValues(request.editsYAML)
        : {};
    return {
      apiVersion: "v1",
      hash: "member-plan",
      release: { name: "member-release", namespace: "models" },
      source: {
        model: "Qwen3-8B",
        catalogName: "default",
        version: String(request.version || "1.0.0"),
        variant: String(request.variant || variant.id),
        schema: "v2",
      },
      chart: variant.chart,
      engine: "sglang",
      profile: "site",
      layers: {
        catalog: selected?.values ?? variant.values,
        form: mergeValues(overrides ?? {}, edits),
      },
    };
  });
  const diff = vi.fn(async (hash: string) => ({
    planHash: hash,
    exists: false,
    changed: true,
    output: "+ Deployment/member-release",
    revision: 0,
  }));
  const props: InferenceMemberConfigEditorProps = {
    memberId: "member-a",
    release: "member-release",
    namespace: "models",
    serviceModelName: "service-model",
    gpuGroup: {
      id: "nvidia-h100",
      vendor: "nvidia",
      product: "H100",
      cardsByNode: [32],
      freeCards: 32,
    },
    initialSelection: {
      recipeId: variant.id,
      recipeVersion: "1.0.0",
      minCards: pd ? 4 : 2,
      maxCards: pd ? 4 : 2,
    },
    initialPlanRequest: {},
    initialPlan: {},
    initialDiff: {},
    routeOverrides: {
      max_body_size: "64m",
      modelRoute: {
        nginx: {
          outputConfigMap: "fleet-routes",
          service: "llm/fleet-gateway",
        },
      },
    },
    adapter: { loadContext: vi.fn(async () => context), compose, diff },
    onSave: vi.fn(),
    onCancel: vi.fn(),
    onDirtyChange: vi.fn(),
  };
  return { props, context, compose, diff };
}

async function mount(props: InferenceMemberConfigEditorProps) {
  await act(async () => root.render(<MemberConfigEditor {...props} />));
  await vi.waitFor(() => expect(container.textContent).toContain("Qwen3-8B"));
}

beforeEach(() => {
  setLocale("zh-CN");
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("memberCardCounts", () => {
  it.each([
    {
      name: "TP/PP across distinct nodes",
      nodes: 2,
      values: { model: { gpus: 2 }, replicaCount: 2 },
      cardsByNode: [4, 4],
      cards: 8,
      replicas: 2,
    },
    {
      name: "colocated PD roles",
      nodes: 1,
      values: {
        model: { gpus: 2 },
        pd: {
          enabled: true,
          colocate: true,
          prefill: { gpus: 4, replicas: 1 },
          decode: { gpus: 2, replicas: 1 },
        },
        replicaCount: 2,
      },
      cardsByNode: [6, 6],
      cards: 12,
      replicas: 2,
    },
    {
      name: "LWS size and replica overrides",
      nodes: 2,
      values: {
        model: { gpus: 2 },
        lws: { enabled: true, size: 3, replicas: 2 },
        replicaCount: 99,
      },
      cardsByNode: [4, 4, 4],
      cards: 12,
      replicas: 2,
    },
  ])(
    "counts $name from effective topology",
    ({ nodes, values, cardsByNode, cards, replicas }) => {
      const { props, context } = fixture();
      const variant = {
        ...context.model.variant,
        requires: { ...context.model.variant.requires, nodes },
      };
      expect(
        memberCardCounts(values, variant, { ...props.gpuGroup, cardsByNode }),
      ).toMatchObject({
        minCards: cards,
        maxCards: cards,
        minReplicas: replicas,
        maxReplicas: replicas,
      });
    },
  );

  it("rejects enough total cards packed into too few nodes for TP/PP", () => {
    const { props, context } = fixture();
    const variant = {
      ...context.model.variant,
      requires: { ...context.model.variant.requires, nodes: 2 },
    };
    expect(() =>
      memberCardCounts({ model: { gpus: 2 }, replicaCount: 1 }, variant, {
        ...props.gpuGroup,
        cardsByNode: [8],
      }),
    ).toThrow("不同节点");
  });
});

describe("MemberConfigEditor", () => {
  it("saves an sglang recipe without injecting unsupported model.size", async () => {
    const { props, compose } = fixture();
    const original = compose.getMockImplementation()!;
    compose.mockImplementation(async (request) => {
      for (const values of [
        request.overrides as Record<string, unknown>,
        parseValues(String(request.editsYAML || "")),
      ]) {
        if (Object.hasOwn(values.model as object, "size"))
          throw new Error("model: Additional property size is not allowed");
      }
      return original(request);
    });
    await mount(props);
    await act(async () => button("保存配置").click());
    await vi.waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(
      container.querySelector('[role="alert"]')?.textContent,
    ).toBeUndefined();
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ minReplicas: 1, maxReplicas: 1 }),
    );
  });

  it("preserves model.size when the recipe explicitly declares multiple nodes", async () => {
    const { props, context } = fixture();
    context.model.variant.values = {
      ...context.model.variant.values,
      model: { gpus: 2, size: 2 },
    };
    context.model.variant.requires.nodes = 2;
    props.gpuGroup.cardsByNode = [16, 16];
    props.initialSelection.minCards = 4;
    props.initialSelection.maxCards = 4;
    await mount(props);
    await act(async () => button("保存配置").click());
    await vi.waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1));
    const result = vi.mocked(props.onSave).mock.calls[0][0];
    expect(result.planRequest.overrides).toMatchObject({
      model: { gpus: 2, size: 2 },
    });
    expect(parseValues(String(result.planRequest.editsYAML))).toMatchObject({
      model: { gpus: 2, size: 2 },
    });
    expect(result).toMatchObject({
      selection: { minCards: 4, maxCards: 4 },
      minReplicas: 1,
      maxReplicas: 1,
    });
  });

  it("opens all six sections directly without marking initial context loading dirty", async () => {
    const { props, compose, diff } = fixture();
    await mount(props);
    for (const section of [
      "review",
      "operations",
      "scale",
      "cache",
      "runtime",
      "basics",
    ] as const) {
      const tab = button(sections[section]);
      expect(tab.disabled).toBe(false);
      await act(async () => tab.click());
    }
    expect(props.onDirtyChange).not.toHaveBeenCalledWith(true);
    expect(compose).not.toHaveBeenCalled();
    expect(diff).not.toHaveBeenCalled();
  });

  it.each([
    { pd: false, minCards: 4, maxCards: 8, minReplicas: 2, maxReplicas: 4 },
    { pd: true, minCards: 8, maxCards: 8, minReplicas: 2, maxReplicas: 2 },
  ])(
    "saves final composed card and replica bounds for PD=$pd",
    async ({ pd, minCards, maxCards, minReplicas, maxReplicas }) => {
      const { props, compose, diff } = fixture(pd);
      await mount(props);
      await act(async () => button(sections.scale).click());
      await input(["最小卡数"], String(minCards));
      await input(["最大卡数"], String(maxCards));
      await act(async () => button(sections.cache).click());
      await act(async () =>
        button(
          en.wizard.cache.tiers.host.label,
          zh.wizard.cache.tiers.host.label,
        ).click(),
      );
      expect(props.onDirtyChange).toHaveBeenLastCalledWith(true);
      await act(async () => button("保存配置").click());
      await vi.waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1));
      expect(props.onDirtyChange).toHaveBeenLastCalledWith(false);
      expect(compose).toHaveBeenCalledTimes(1);
      expect(diff.mock.calls[0]?.[0]).toBe("member-plan");
      const request = compose.mock.calls[0][0];
      expect(request).toMatchObject({
        namespace: "models",
        release: "member-release",
        serviceId: "member-release",
        gpuProducts: ["H100"],
      });
      expect(parseValues(String(request.editsYAML))).toMatchObject({
        model: { name: "service-model" },
        modelRoute: { enabled: true },
        max_body_size: "64m",
        localKVOffload: expect.any(Object),
      });
      expect(props.onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          selection: { ...props.initialSelection, minCards, maxCards },
          planRequest: request,
          plan: expect.objectContaining({ hash: "member-plan" }),
          diff: expect.objectContaining({
            exists: false,
            output: "+ Deployment/member-release",
          }),
          minReplicas,
          maxReplicas,
          applyWith: "helm",
        }),
      );
      expect(props.onCancel).toHaveBeenCalledTimes(1);
    },
  );

  it("previews a dirty draft without saving it and delegates cancellation to the parent", async () => {
    const { props, compose, diff } = fixture();
    await mount(props);
    await act(async () => button(sections.review).click());
    await input([zh.wizard.yaml.custom], "terminationGracePeriodSeconds: 90\n");
    await act(async () => button("生成预览").click());
    await vi.waitFor(() => expect(diff).toHaveBeenCalledTimes(1));
    expect(compose).toHaveBeenCalledTimes(1);
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(container.textContent).toContain("+ Deployment/member-release");
    await act(async () => button("取消").click());
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it("closes after the parent commits updated member props during save", async () => {
    const { props } = fixture();
    let finish!: () => void;
    const committed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    props.onSave = vi.fn(() => committed);
    await mount(props);
    await act(async () => button("保存配置").click());
    await vi.waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1));
    expect(props.onCancel).not.toHaveBeenCalled();
    const result = vi.mocked(props.onSave).mock.calls[0][0];
    await act(async () =>
      root.render(
        <MemberConfigEditor
          {...props}
          adapter={{ ...props.adapter }}
          initialPlanRequest={result.planRequest}
          initialPlan={result.plan}
          initialDiff={result.diff}
          initialSelection={result.selection}
        />,
      ),
    );
    await act(async () => finish());
    expect(props.onCancel).toHaveBeenCalledTimes(1);
  });

  it("keeps the editor open and dirty when the parent rejects saving", async () => {
    const { props } = fixture();
    props.onSave = vi.fn(async () => {
      throw new Error("member save failed");
    });
    await mount(props);
    await input(["最小卡数"], "4");
    await input(["最大卡数"], "4");
    await act(async () => button("保存配置").click());
    await vi.waitFor(() =>
      expect(container.textContent).toContain("member save failed"),
    );
    expect(props.onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(props.onCancel).not.toHaveBeenCalled();
  });

  it("loads a selected recipe and version through the member adapter", async () => {
    const { props, context, compose } = fixture();
    const recipe = {
      ...context.model.variant,
      id: "sglang-tp1",
      requires: { gpus: 1, vendor: "nvidia" as const },
      values: {
        ...context.model.variant.values,
        model: { gpus: 1 },
        replicaCount: 1,
      },
    };
    const listedRecipe = { ...recipe, values: undefined };
    context.model.model.variants.push(listedRecipe);
    const original = compose.getMockImplementation()!;
    compose.mockImplementation(async (request) => {
      const plan = await original(request);
      return {
        ...plan,
        layers: {
          ...plan.layers,
          catalog: { ...plan.layers.catalog, model: { gpus: 1 } },
        },
      };
    });
    const load = vi.fn(
      async (
        _catalog: string,
        _model: string,
        id: string,
        version: string,
      ) => ({ ...recipe, id, version: version || "1.0.0" }),
    );
    props.adapter.loadRecipeVersion = load;
    props.adapter.listRecipeVersions = vi.fn(async () => ["1.0.0", "2.0.0"]);
    await mount(props);
    await act(async () => button("sglang-tp1").click());
    await vi.waitFor(() => expect(load).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(button("sglang-tp1").getAttribute("aria-pressed")).toBe("true"),
    );
    const versionTrigger = () =>
      [
        ...container.querySelectorAll<HTMLButtonElement>('[role="combobox"]'),
      ].find((element) => element.textContent?.includes("1.0.0"));
    await vi.waitFor(() => expect(versionTrigger()).toBeDefined());
    const version = versionTrigger();
    await act(async () => version!.click());
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((element) => element.textContent?.includes("2.0.0"));
    expect(option).toBeDefined();
    await act(async () => option!.click());
    await vi.waitFor(() =>
      expect(load).toHaveBeenLastCalledWith(
        "default",
        "Qwen3-8B",
        "sglang-tp1",
        "2.0.0",
        expect.any(AbortSignal),
      ),
    );
    await act(async () => button("保存配置").click());
    await vi.waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).toMatchObject({
      variant: "sglang-tp1",
      version: "2.0.0",
    });
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: {
          recipeId: "sglang-tp1",
          recipeVersion: "2.0.0",
          minCards: 2,
          maxCards: 2,
        },
        minReplicas: 2,
        maxReplicas: 2,
      }),
    );
  });

  it("replaces saved managed topology when switching recipes and preserves custom environment values", async () => {
    const { props, context, compose } = fixture();
    const recipe = {
      ...context.model.variant,
      id: "sglang-tp1",
      requires: { gpus: 1, vendor: "nvidia" as const },
      values: {
        ...context.model.variant.values,
        model: { gpus: 1 },
        pd: { enabled: false },
        lws: { enabled: false },
      },
    };
    context.model.model.variants.push(recipe);
    props.initialPlanRequest = {
      overrides: {
        model: {
          gpus: 2,
          name: props.serviceModelName,
          gpuResource: "nvidia.com/gpu",
        },
        pd: { enabled: false },
        lws: { enabled: false },
        serviceId: props.release,
      },
      editsYAML:
        "model:\n  gpus: 2\n  name: service-model\n  gpuResource: nvidia.com/gpu\npd:\n  enabled: false\nlws:\n  enabled: false\nserviceId: member-release\nmodelRoute:\n  enabled: true\nenv:\n  CUSTOM_SETTING: retained\n",
    };
    const initialRequest = JSON.stringify(props.initialPlanRequest);
    await mount(props);
    await act(async () => button("sglang-tp1").click());
    await vi.waitFor(() =>
      expect(button("sglang-tp1").getAttribute("aria-pressed")).toBe("true"),
    );
    await act(async () => button("保存配置").click());
    await vi.waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1));
    const request = compose.mock.calls[0][0];
    expect(request).toMatchObject({
      variant: "sglang-tp1",
      overrides: { model: { gpus: 1, name: props.serviceModelName } },
    });
    expect(parseValues(String(request.editsYAML))).toMatchObject({
      model: {
        gpus: 1,
        name: props.serviceModelName,
        gpuResource: "nvidia.com/gpu",
      },
      pd: { enabled: false },
      lws: { enabled: false },
      serviceId: props.release,
      modelRoute: { enabled: true },
      env: { CUSTOM_SETTING: "retained" },
    });
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: {
          recipeId: "sglang-tp1",
          recipeVersion: "1.0.0",
          minCards: 2,
          maxCards: 2,
        },
        minReplicas: 2,
        maxReplicas: 2,
      }),
    );
    expect(JSON.stringify(props.initialPlanRequest)).toBe(initialRequest);
  });

  it("rejects differing PD card bounds instead of saving an autoscaled topology", async () => {
    const { props, compose } = fixture(true);
    await mount(props);
    await act(async () => button(sections.scale).click());
    await input(["最大卡数"], "8");
    await act(async () => button("保存配置").click());
    await vi.waitFor(() => expect(container.textContent).toContain("固定拓扑"));
    expect(compose).not.toHaveBeenCalled();
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it("rejects YAML autoscaling for a fixed PD topology", async () => {
    const { props, compose } = fixture(true);
    await mount(props);
    await act(async () => button(sections.review).click());
    await input(
      [zh.wizard.yaml.custom],
      "scaler:\n  enabled: true\n  minReplicas: 1\n  maxReplicas: 2\n",
    );
    await act(async () => button("保存配置").click());
    await vi.waitFor(() =>
      expect(container.querySelector('[role="alert"]')).not.toBeNull(),
    );
    expect(compose).not.toHaveBeenCalled();
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it("preserves the parent's request metadata and opening resource overrides", async () => {
    const { props, compose } = fixture();
    props.initialPlanRequest = {
      catalog: "default",
      chartVersion: "0.9.0",
      additionalAnnotations: { "fleet.example/member": "member-a" },
      overrides: {
        resources: { requests: { cpu: "5" } },
        customFeature: { enabled: true },
      },
      editsYAML: "env:\n  OPENING_VALUE: retained\n",
    };
    const initial = JSON.stringify(props.initialPlanRequest);
    await mount(props);
    await act(async () => button(sections.runtime).click());
    expect(
      container.querySelector<HTMLInputElement>(
        `[aria-label="cpu ${zh.deploy.fields.resourceColRequest}"]`,
      )?.value,
    ).toBe("5");
    await act(async () => button("保存配置").click());
    await vi.waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).toMatchObject({
      catalog: "default",
      chartVersion: "0.9.0",
      additionalAnnotations: { "fleet.example/member": "member-a" },
      overrides: {
        resources: { requests: { cpu: "5" } },
        customFeature: { enabled: true },
      },
    });
    expect(
      parseValues(String(compose.mock.calls[0][0].editsYAML)),
    ).toMatchObject({ env: { OPENING_VALUE: "retained" } });
    expect(JSON.stringify(props.initialPlanRequest)).toBe(initial);
  });

  it("sends runtime form edits and YAML environment edits in the saved request", async () => {
    const { props } = fixture();
    await mount(props);
    await act(async () => button(sections.runtime).click());
    await input([zh.deploy.fields.localPath], "/models/custom-qwen");
    await act(async () => button("编辑").click());
    await input(["image"], "registry.example/custom-sglang:2");
    await input([`cpu ${zh.deploy.fields.resourceColRequest}`], "3");
    await act(async () => button(sections.review).click());
    await input([zh.wizard.yaml.custom], "env:\n  CUSTOM_SETTING: enabled\n");
    await act(async () => button("保存配置").click());
    await vi.waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1));
    const result = vi.mocked(props.onSave).mock.calls[0][0];
    expect(result.planRequest).toMatchObject({
      localPath: "/models/custom-qwen",
      overrides: {
        image: { repository: "registry.example/custom-sglang", tag: "2" },
        resources: { requests: { cpu: "3" } },
      },
    });
    expect(parseValues(String(result.planRequest.editsYAML))).toMatchObject({
      env: { CUSTOM_SETTING: "enabled" },
    });
  });

  it("keeps Fleet identity and route overrides when editing custom YAML", async () => {
    const { props, compose } = fixture();
    await mount(props);
    await act(async () => button(sections.review).click());
    await input(
      [en.wizard.yaml.custom, zh.wizard.yaml.custom],
      "terminationGracePeriodSeconds: 90\n",
    );
    await act(async () => button("保存配置").click());
    await vi.waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1));
    const request = compose.mock.calls[0][0];
    expect(request).toMatchObject({
      namespace: props.namespace,
      release: props.release,
    });
    expect(parseValues(String(request.editsYAML))).toMatchObject({
      terminationGracePeriodSeconds: 90,
      model: { name: props.serviceModelName },
      modelRoute: { enabled: true },
      ...props.routeOverrides,
    });
  });

  it("updates card allocation after YAML changes the replica count", async () => {
    const { props } = fixture();
    await mount(props);
    await act(async () => button(sections.review).click());
    await input([zh.wizard.yaml.custom], "replicaCount: 3\n");
    await act(async () => button(sections.scale).click());
    expect(
      container.querySelector<HTMLInputElement>('[aria-label="最小卡数"]')
        ?.value,
    ).toBe("6");
    expect(
      container.querySelector<HTMLInputElement>('[aria-label="最大卡数"]')
        ?.value,
    ).toBe("6");
    await act(async () => button("保存配置").click());
    await vi.waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1));
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { ...props.initialSelection, minCards: 6, maxCards: 6 },
        minReplicas: 3,
        maxReplicas: 3,
      }),
    );
  });

  it.each([
    "namespace: another-namespace\n",
    "release: another-release\n",
    "model:\n  name: another-service\n",
    "modelRoute:\n  enabled: false\n",
    "max_body_size: 1m\n",
    "modelRoute:\n  nginx:\n    outputConfigMap: another-routes\n",
    "modelRoute:\n  nginx:\n    service: llm/another-gateway\n",
  ])("rejects YAML that changes managed configuration: %s", async (yaml) => {
    const { props, compose, diff } = fixture();
    const initial = JSON.stringify([
      props.initialSelection,
      props.initialPlanRequest,
      props.initialPlan,
      props.initialDiff,
      props.routeOverrides,
    ]);
    await mount(props);
    await act(async () => button(sections.review).click());
    await input([en.wizard.yaml.custom, zh.wizard.yaml.custom], yaml);
    await act(async () => button("保存配置").click());
    await vi.waitFor(() =>
      expect(container.textContent).toContain("由 Fleet 管理"),
    );
    expect(compose).not.toHaveBeenCalled();
    expect(diff).not.toHaveBeenCalled();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(
      JSON.stringify([
        props.initialSelection,
        props.initialPlanRequest,
        props.initialPlan,
        props.initialDiff,
        props.routeOverrides,
      ]),
    ).toBe(initial);
  });

  it.each([
    "compose",
    "diff",
    "empty-diff",
    "existing-release",
    "different-plan",
  ] as const)(
    "leaves parent configuration untouched after %s failure",
    async (failure) => {
      const { props, compose, diff } = fixture();
      if (failure === "compose")
        compose.mockRejectedValue(new Error("compose unavailable"));
      if (failure === "diff")
        diff.mockRejectedValue(new Error("diff unavailable"));
      if (failure === "empty-diff")
        diff.mockResolvedValue({
          planHash: "member-plan",
          exists: false,
          changed: true,
          output: "   ",
          revision: 0,
        });
      if (failure === "existing-release")
        diff.mockResolvedValue({
          planHash: "member-plan",
          exists: true,
          changed: true,
          output: "+ Deployment/member-release",
          revision: 1,
        });
      if (failure === "different-plan") {
        const original = compose.getMockImplementation()!;
        compose.mockImplementation(async (request) => ({
          ...(await original(request)),
          release: { name: "another-release", namespace: "models" },
        }));
      }
      const initial = JSON.stringify([
        props.initialSelection,
        props.initialPlanRequest,
        props.initialPlan,
        props.initialDiff,
      ]);
      await mount(props);
      await act(async () => button("保存配置").click());
      await vi.waitFor(() =>
        expect(container.querySelector('[role="alert"]')).not.toBeNull(),
      );
      expect(props.onSave).not.toHaveBeenCalled();
      expect(props.onCancel).not.toHaveBeenCalled();
      expect(
        JSON.stringify([
          props.initialSelection,
          props.initialPlanRequest,
          props.initialPlan,
          props.initialDiff,
        ]),
      ).toBe(initial);
    },
  );
});
