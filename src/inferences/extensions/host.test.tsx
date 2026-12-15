// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateResourceAction } from "./registry";
import { useResourceActions, useResourceExtensionData } from "./queries";
import { ResourceExtensionSurface, useResourcePresentations } from "./surface";

const scope = globalThis as typeof globalThis & { __MODELSPHERE_SDK__?: Record<string, unknown> };
const originalSDK = scope.__MODELSPHERE_SDK__;

afterEach(() => {
  if (originalSDK === undefined) delete scope.__MODELSPHERE_SDK__;
  else scope.__MODELSPHERE_SDK__ = originalSDK;
  vi.restoreAllMocks();
});

describe("host resource extension bridge", () => {
  it("delegates extension hooks and surfaces to the host console runtime when present", async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const loaded = new Map([["ns/svc", { extensions: [{ plugin: "canary", id: "policy" }], values: [{ mutable: false }] }]]);
    const actionCheck = vi.fn(() => "Managed by canary");
    const hostPresentations = [{ key: "canary:tab", content: <span>Canary Tab</span>, tab: { title: "Canary" } }];
    const hostConsole = {
      useResourceExtensionData: vi.fn(() => loaded),
      useResourceActions: vi.fn(() => actionCheck),
      evaluateResourceAction: vi.fn(() => "Blocked by host"),
      useResourcePresentations: vi.fn(() => hostPresentations),
      ResourceExtensionSurface: vi.fn(({ resourceKey, placement }: { resourceKey: string; placement: string }) => (
        <div data-testid="host-surface">{`${resourceKey}@${placement}`}</div>
      )),
    };
    scope.__MODELSPHERE_SDK__ = {
      ...(originalSDK ?? {}),
      business: { console: hostConsole },
    };

    let observedData: Map<string, unknown> | undefined;
    let observedAction: false | string | undefined;
    let observedPresentations: unknown;
    function Consumer() {
      observedData = useResourceExtensionData("inference-service", [{ resourceKey: "ns/svc", resource: { name: "svc" } }]);
      const check = useResourceActions("inference-service", [{ resourceKey: "ns/svc", resource: { name: "svc" } }]);
      observedAction = check("ns/svc", { name: "svc" }, "delete");
      observedPresentations = useResourcePresentations(
        { resourceType: "catalog-model", resourceKey: "qwen", resource: {} },
        "resource.tabs",
        true,
      );
      return (
        <ResourceExtensionSurface
          resourceType="inference-service"
          resourceKey="ns/svc"
          resource={{ name: "svc" }}
          placement="resource.badges"
        />
      );
    }

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Consumer />);
    });

    expect(observedData).toBe(loaded);
    expect(observedAction).toBe("Managed by canary");
    expect(observedPresentations).toBe(hostPresentations);
    expect(evaluateResourceAction("inference-service", "ns/svc", { name: "svc" }, "delete", loaded.get("ns/svc"))).toBe("Blocked by host");
    expect(container.textContent).toBe("ns/svc@resource.badges");
    expect(hostConsole.useResourceExtensionData).toHaveBeenCalledTimes(1);
    expect(hostConsole.useResourceActions).toHaveBeenCalledTimes(1);
    expect(hostConsole.useResourcePresentations).toHaveBeenCalledWith(
      { resourceType: "catalog-model", resourceKey: "qwen", resource: {} },
      "resource.tabs",
      true,
    );
    expect(hostConsole.ResourceExtensionSurface).toHaveBeenCalledTimes(1);

    await act(() => root.unmount());
    container.remove();
  });
});
