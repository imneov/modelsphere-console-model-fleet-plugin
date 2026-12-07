import { useEffect, useRef, useState } from "react";
import {
  Alert, AlertDescription, Button, Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, type StatusVariant,
} from "@modelsphere/ui";
import { formatApiError, type Fleet, type FleetApi, type FleetStartupMember, type FleetStartupOperation } from "./api";
import { FleetStatusIndicator, FleetStatusText } from "./FleetStatus";

const states: Record<FleetStartupOperation["phase"], { label: string; variant: StatusVariant }> = {
  pending: { label: "待开机", variant: "info" },
  restoring: { label: "恢复中", variant: "info" },
  publishing: { label: "恢复入口中", variant: "info" },
  completed: { label: "已开机", variant: "success" },
  blocked: { label: "开机受阻", variant: "warning" },
};

const memberLabels: Record<FleetStartupMember["phase"], string> = {
  pending: "待处理",
  restoring: "恢复中",
  ready: "已就绪",
  blocked: "未完成",
};

function startupMessage(message?: string) {
  return message && /\bCART\b/i.test(message) ? "无法核验成员就绪状态。" : message;
}

export function startupStatus(operation: FleetStartupOperation) {
  const active = operation.phase !== "completed" && operation.phase !== "blocked";
  return {
    ...states[operation.phase],
    label: active ? "开机中" : states[operation.phase].label,
    stage: active ? states[operation.phase].label : undefined,
    animated: active,
    message: operation.phase === "blocked" ? startupMessage(operation.message) : undefined,
  };
}

interface FleetStartupDialogProps {
  fleet: Fleet;
  api: FleetApi;
  canStart: boolean;
  onClose: () => void;
  onRefresh?: () => void;
}

export function FleetStartupDialog({ fleet, api, canStart, onClose, onRefresh }: FleetStartupDialogProps) {
  const { name, namespace, uid } = fleet.metadata;
  const listedOperation = fleet.startup;
  const [snapshot, setSnapshot] = useState<FleetStartupOperation | null>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [reload, setReload] = useState(0);
  const submitInFlight = useRef(false);
  let operation = snapshot === undefined ? listedOperation : snapshot;
  if (operation && listedOperation && Date.parse(listedOperation.updatedAt) > Date.parse(operation.updatedAt)) {
    operation = listedOperation;
  }
  const status = operation && startupStatus(operation);
  const canSubmit = canStart && !loading && !loadError && (!operation || operation.phase === "blocked");

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function read() {
      try {
        const result = await api.getFleetStartup({ name, namespace, uid }, controller.signal);
        if (controller.signal.aborted || submitInFlight.current) return;
        setSnapshot(result);
        setLoadError("");
        if (result && result.phase !== "blocked") setSubmitError("");
        if (result && startupStatus(result).animated) timer = window.setTimeout(() => void read(), 2_000);
      } catch (reason) {
        if (controller.signal.aborted || submitInFlight.current) return;
        setLoadError(formatApiError(reason, "无法读取最新开机进度。"));
        timer = window.setTimeout(() => void read(), 5_000);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void read();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [api, name, namespace, uid, reload, listedOperation?.id, listedOperation?.phase]);

  async function submit() {
    if (!canSubmit || submitInFlight.current) return;
    submitInFlight.current = true;
    setSubmitting(true);
    setSubmitError("");
    try {
      setSnapshot(await api.startFleetStartup(fleet.metadata));
    } catch (reason) {
      setSubmitError(formatApiError(reason, "开机请求未确认，请核对当前进度。"));
    } finally {
      submitInFlight.current = false;
      setSubmitting(false);
      setReload((value) => value + 1);
      onRefresh?.();
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="fleet:sm:max-w-xl">
        <DialogHeader className="fleet:pr-8">
          <DialogTitle>开机 {fleet.spec.modelName || name}</DialogTitle>
          {!operation && !loading && !loadError && canStart && (
            <DialogDescription>按关机前的配置恢复成员，成员就绪后重新开放统一入口。</DialogDescription>
          )}
        </DialogHeader>
        {loading && !operation && <p role="status">正在读取开机进度…</p>}
        {operation && status && (
          <div className="fleet:max-h-[60dvh] fleet:space-y-3 fleet:overflow-y-auto">
            <div className="fleet:space-y-1" role="status">
              <FleetStatusIndicator label={status.label} variant={status.variant} animated={status.animated} />
              {status.stage && <p className="fleet:pl-4.5 fleet:text-xs fleet:text-muted-foreground"><FleetStatusText label={status.stage} /></p>}
              {status.message && <p className="fleet:text-muted-foreground">{status.message}</p>}
            </div>
            <ul className="fleet:space-y-2">
              {operation.members.map((member) => {
                const error = startupMessage(member.error);
                return (
                  <li key={member.name} className="fleet:space-y-1 fleet:rounded-md fleet:border fleet:p-3">
                    <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2">
                      <span className="fleet:break-all fleet:font-medium">{member.namespace}/{member.release}</span>
                      <span className="fleet:text-xs fleet:text-muted-foreground"><FleetStatusText label={memberLabels[member.phase]} /></span>
                    </div>
                    {error && <p className="fleet:break-words fleet:text-destructive">{error}</p>}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {(loadError || submitError) && (
          <Alert variant="warning">
            <AlertDescription>{startupMessage(loadError || submitError)}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>关闭</Button>
          {canSubmit && (
            <Button disabled={submitting} onClick={() => void submit()}>
              {submitting ? "提交中…" : operation?.phase === "blocked" ? "继续开机" : "确认开机"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
