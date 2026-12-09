import { useEffect, useRef, useState } from "react";
import { formatApiError, type Fleet, type FleetDeletionOperation, type FleetShutdownOperation, type FleetStartupOperation } from "./api";

type FleetOperation = FleetDeletionOperation | FleetShutdownOperation | FleetStartupOperation;
type FleetIdentity = Pick<Fleet["metadata"], "name" | "namespace" | "uid">;

export function fleetOperationActive(operation: FleetOperation) {
  return operation.phase !== "completed" && operation.phase !== "blocked";
}

export function useFleetOperation<T extends FleetOperation>({
  fleet, listedOperation, readOperation, loadErrorMessage, submitErrorMessage, onRefresh,
}: {
  fleet: Fleet;
  listedOperation?: T;
  readOperation: (identity: FleetIdentity, signal?: AbortSignal) => Promise<T | null>;
  loadErrorMessage: string;
  submitErrorMessage: string;
  onRefresh?: () => void;
}) {
  const { name, namespace, uid } = fleet.metadata;
  const [snapshot, setSnapshot] = useState<T>();
  const [loadError, setLoadError] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [check, setCheck] = useState(0);
  const submitInFlight = useRef(false);
  const operation = listedOperation && (!snapshot || Date.parse(listedOperation.updatedAt) > Date.parse(snapshot.updatedAt))
    ? listedOperation : snapshot;
  const active = !!operation && fleetOperationActive(operation);

  useEffect(() => {
    if (submitting || (!active && !check)) return;
    const controller = new AbortController();
    let timer: number | undefined;

    async function read() {
      try {
        const result = await readOperation({ name, namespace, uid }, controller.signal);
        if (controller.signal.aborted || submitInFlight.current) return;
        if (!result && active) throw new Error(loadErrorMessage);
        setLoadError("");
        if (result) {
          setSnapshot(result);
          if (result.phase !== "blocked") setSubmitError("");
        }
        if (check) setCheck(0);
        else if (result && fleetOperationActive(result)) timer = window.setTimeout(() => void read(), 2_000);
      } catch (reason) {
        if (controller.signal.aborted || submitInFlight.current) return;
        setLoadError(formatApiError(reason, loadErrorMessage));
        timer = window.setTimeout(() => void read(), 5_000);
      }
    }

    if (check) void read();
    else timer = window.setTimeout(() => void read(), 2_000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, check, loadErrorMessage, name, namespace, operation?.id, readOperation, submitting, uid]);

  function refreshProgress() {
    setCheck((value) => value + 1);
  }

  async function submit(startOperation: () => Promise<T>) {
    if (submitInFlight.current) throw new Error("请求正在提交。");
    submitInFlight.current = true;
    setSubmitting(true);
    setCheck(0);
    setLoadError("");
    setSubmitError("");
    try {
      setSnapshot(await startOperation());
    } catch (reason) {
      setSubmitError(formatApiError(reason, submitErrorMessage));
      refreshProgress();
      throw reason;
    } finally {
      submitInFlight.current = false;
      setSubmitting(false);
      onRefresh?.();
    }
  }

  return { operation, submitting, submitError, loadError: active || check ? loadError : "", submit, refreshProgress };
}
