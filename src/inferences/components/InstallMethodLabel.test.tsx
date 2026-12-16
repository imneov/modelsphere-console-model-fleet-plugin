import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { setLocale } from "../test-support/i18n";
import { InstallMethodField, InstallMethodLabel } from "./InstallMethodLabel";

vi.mock("@modelsphere/ui", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  FloatingField: ({ children }: { children: ReactNode }) => children,
  FieldSelect: ({ options }: { options: { label: string; badge?: ReactNode; disabled: boolean }[] }) =>
    options.map(({ label, badge, disabled }) => <button key={label} disabled={disabled}>{label}{badge}</button>),
}));

it.each([
  ["zh-CN", "llmsvc", "LLMService默认", "Plan ConfigMap旧版"],
  ["en-US", "helm", "LLMService", "Plan ConfigMapLegacydefault"],
] as const)("separates legacy status from the %s site default", (locale, newInstalls, service, plan) => {
  setLocale(locale);
  const llm = { served: true, available: true, applyWith: newInstalls, newInstalls };
  const html = renderToStaticMarkup(
    <InstallMethodField method={newInstalls === "helm" ? "llmsvc" : "helm"} llm={llm} onChange={() => {}} />,
  );
  expect(html.split("</button>").map((part) => part.replace(/<[^>]+>/g, ""))).toEqual([service, plan, ""]);
  expect(renderToStaticMarkup(<InstallMethodLabel method="llmsvc" />).replace(/<[^>]+>/g, "")).toBe("LLMService");
  expect(renderToStaticMarkup(<InstallMethodLabel method="helm" />)).toContain(locale === "zh-CN" ? "旧版" : "Legacy");
});
