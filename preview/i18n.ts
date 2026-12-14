import { Fragment, createElement, useSyncExternalStore, type ReactNode } from "react";
import i18next from "i18next";
import ICU from "i18next-icu";
import { configureUiI18n, uiLocales } from "@modelsphere/ui/i18n-host";
import type { Locale, TFn } from "@modelsphere/plugin-sdk";
import { commonLocales } from "./common";

// The standalone preview supplies the same ICU and UI translation boundary as Console.
const i18n = i18next.createInstance();
void i18n.use(ICU).init({
  lng: "zh-CN", fallbackLng: "zh-CN", defaultNS: "ui", initAsync: false,
  resources: { "zh-CN": { common: commonLocales["zh-CN"], ui: uiLocales["zh-CN"] }, "en-US": { common: commonLocales["en-US"], ui: uiLocales["en-US"] } },
  interpolation: { escapeValue: false }, returnEmptyString: false,
});
const getLocale = (): Locale => i18n.language === "en-US" ? "en-US" : "zh-CN";
const subscribe = (notify: () => void) => {
  i18n.on("languageChanged", notify);
  i18n.store.on("added", notify);
  return () => { i18n.off("languageChanged", notify); i18n.store.off("added", notify); };
};
export function setLocale(locale: Locale) {
  void i18n.changeLanguage(locale);
  document.documentElement.lang = locale;
}
export function useLocale() {
  const locale = useSyncExternalStore(subscribe, getLocale, getLocale);
  return { locale, setLocale };
}
export function registerI18n(namespace: string, resources: Partial<Record<Locale, object>>) {
  for (const [locale, resource] of Object.entries(resources)) i18n.addResourceBundle(locale, namespace, resource, true, true);
}
const translators = new Map<string, TFn>();
export function getT(namespace: string): TFn {
  const key = `${getLocale()}:${namespace}`;
  let translate = translators.get(key);
  if (!translate) {
    const fixed = i18n.getFixedT(getLocale(), namespace);
    translate = (key, options) => String(fixed(key, options));
    translators.set(key, translate);
  }
  return translate;
}
export function useT(namespace: string) { useLocale(); return getT(namespace); }
export function tNodes(t: TFn, key: string, nodes: Record<string, ReactNode>, values: Record<string, unknown> = {}): ReactNode {
  const marker = "\u0001";
  const placeholders = Object.fromEntries(Object.keys(nodes).map(key => [key, `${marker}${key}${marker}`]));
  return createElement(Fragment, null, ...t(key, { ...values, ...placeholders }).split(marker).map((part, index) =>
    index % 2 ? createElement(Fragment, { key: index }, nodes[part]) : part));
}
configureUiI18n({ getLocale, subscribe, t: (locale, key, values) => String(i18n.getFixedT(locale, "ui")(key, values)) });
export const formatDateTime = (value: string | number | Date) => new Date(value).toLocaleString(getLocale(), { hour12: false });
export const formatNumber = (value: number, options?: Intl.NumberFormatOptions) => value.toLocaleString(getLocale(), options);
