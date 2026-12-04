import { useEffect, useRef, useState } from "react";
import { ApiError, formatApiError, type FleetApi, type FleetListResponse } from "./api";

export const viewDenied = "当前账号没有查看模型服务的权限。";

export function useFleetList(api: FleetApi, canView: boolean) {
  const [list, setList] = useState<FleetListResponse>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [accessDenied, setAccessDenied] = useState(false);
  const manualRefresh = useRef<() => void>(undefined);

  useEffect(() => {
    if (!canView) return;
    let timer: number | undefined;
    let inFlight: AbortController | undefined;
    let failures = 0;
    const stopTimer = () => window.clearTimeout(timer);

    async function refresh(interactive = false) {
      if (inFlight || document.hidden) return;
      stopTimer();
      const request = new AbortController();
      inFlight = request;
      if (interactive) setLoading(true);
      try {
        const result = await api.listFleets(request.signal);
        if (request.signal.aborted) return;
        failures = 0;
        setList(result);
        setError("");
        setAccessDenied(false);
      } catch (reason) {
        if (request.signal.aborted) return;
        failures += 1;
        if (reason instanceof ApiError && (reason.status === 401 || reason.status === 403)) {
          setList(undefined);
          setAccessDenied(true);
        }
        setError(reason instanceof ApiError && reason.status === 403 ? viewDenied
          : formatApiError(reason, "无法读取模型服务。"));
      } finally {
        inFlight = undefined;
        if (!request.signal.aborted) {
          setLoading(false);
          if (!document.hidden) {
            const delay = failures > 1 ? 30_000 : failures ? 15_000 : 5_000;
            timer = window.setTimeout(() => void refresh(), delay);
          }
        }
      }
    }

    function onVisibilityChange() {
      if (document.hidden) stopTimer();
      else void refresh();
    }

    setList(undefined);
    setLoading(true);
    setError("");
    setAccessDenied(false);
    manualRefresh.current = () => void refresh(true);
    document.addEventListener("visibilitychange", onVisibilityChange);
    void refresh();
    return () => {
      manualRefresh.current = undefined;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stopTimer();
      inFlight?.abort();
    };
  }, [api, canView]);

  return { list, loading, error, accessDenied, refresh: () => manualRefresh.current?.() };
}
