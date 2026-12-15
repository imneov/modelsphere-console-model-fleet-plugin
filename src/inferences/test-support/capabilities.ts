import { createContext, useContext } from "react";
import type { Capabilities } from "./api";

interface CapabilityState {
  data?: Capabilities;
  loading: boolean;
  failed: boolean;
  retry: () => void;
}
export const CapabilityContext = createContext<CapabilityState>({ data: {}, loading: false, failed: false, retry: () => undefined });
export function useCapabilities(): CapabilityState {
  return useContext(CapabilityContext);
}
