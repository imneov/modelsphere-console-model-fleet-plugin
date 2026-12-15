import { useQuery } from "@tanstack/react-query";
import { request, useAuth } from "@modelsphere/plugin-sdk";

export interface Capabilities {
  [backend: string]: { configured: boolean; canRead: boolean; canWrite: boolean };
}

export function useCapabilities() {
  const { me } = useAuth();
  return useQuery({
    queryKey: ["capabilities", me?.name],
    queryFn: () => request<Capabilities>("GET", "/oapis/console.modelsphere.dev/v1alpha1/capabilities"),
    enabled: !!me && !me.requirePasswordReset,
    retry: false,
    gcTime: 0,
  });
}
