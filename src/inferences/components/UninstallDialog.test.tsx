// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { ConfirmDialog } from "@modelsphere/ui";
import { UninstallDialog } from "./UninstallDialog";

const { listFleets, uninstall } = vi.hoisted(() => ({ listFleets: vi.fn(), uninstall: vi.fn() }));
vi.mock("../../api", async (original) => ({
  ...await original<typeof import("../../api")>(),
  createConsoleApi: () => ({ listFleets }),
}));
vi.mock("@swiss/lib/api", () => ({
  api: { status: async () => ({ exists: true }) },
  deployApi: { uninstall },
}));
let confirm: ComponentProps<typeof ConfirmDialog>["onConfirm"];
vi.mock("@modelsphere/ui", () => ({
  ConfirmDialog: (props: ComponentProps<typeof ConfirmDialog>) => { confirm = props.onConfirm; return null; },
}));

const target = { namespace: "models", release: "qwen" };
const rootForTest = () => createRoot(document.createElement("div"));
let root: ReturnType<typeof rootForTest>;
async function mount() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = rootForTest();
  uninstall.mockResolvedValue({});
  await act(() => root.render(<QueryClientProvider client={new QueryClient()}>
    <UninstallDialog target={target} onClose={() => {}} />
  </QueryClientProvider>));
}
afterEach(async () => {
  await act(() => root.unmount());
  vi.resetAllMocks();
});

it("checks current Fleet membership on confirm, including after an inconclusive check", async () => {
  await mount();
  const member = { name: "gpu", ...target };
  listFleets.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue({
    items: [{ metadata: { name: "qwen-2" }, spec: { members: [member] }, creation: { request: { members: [member] } } }],
  });
  await act(async () => { await expect(confirm()).rejects.toThrow(/无法确认|Could not verify/); });
  await act(async () => { await expect(confirm()).rejects.toThrow(/qwen-2/); });
  expect(uninstall).not.toHaveBeenCalled();
});

it("allows the same release name in an unrelated namespace", async () => {
  await mount();
  const member = { name: "gpu", ...target, namespace: "other" };
  listFleets.mockResolvedValue({ items: [{ spec: { members: [member] }, creation: { request: { members: [member] } } }] });
  await act(async () => { await confirm(); });
  expect(uninstall).toHaveBeenCalledWith("models", "qwen");
});

it("requires a second confirmation when membership cannot be verified", async () => {
  await mount();
  listFleets.mockRejectedValue(new Error("forbidden"));
  await act(async () => { await expect(confirm()).rejects.toThrow(/无法确认|Could not verify/); });
  expect(uninstall).not.toHaveBeenCalled();
  await act(async () => { await confirm(); });
  expect(listFleets).toHaveBeenCalledTimes(2);
  expect(uninstall).toHaveBeenCalledTimes(1);
});
