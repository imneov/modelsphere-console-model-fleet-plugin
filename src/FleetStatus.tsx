import { createContext, useContext, type ComponentProps } from "react";
import { StatusIndicator } from "@modelsphere/ui";
import { localizeStatus } from "./statusLabels";

export const FleetStatusLocale = createContext("zh-CN");

export function FleetStatusIndicator(props: ComponentProps<typeof StatusIndicator>) {
  const label = useStatusLabel(props.label ?? "");
  return <StatusIndicator {...props} label={label} />;
}

export function FleetStatusText({ label }: { label: string }) {
  return <>{useStatusLabel(label)}</>;
}

export function useStatusLabel(label: string) {
  const locale = useContext(FleetStatusLocale);
  return localizeStatus(label, locale);
}
