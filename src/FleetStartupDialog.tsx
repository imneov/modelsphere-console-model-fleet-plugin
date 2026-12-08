import {
  Alert, AlertDescription, Button, Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, type StatusVariant,
} from "@modelsphere/ui";
import type { Fleet, FleetApi, FleetStartupMember, FleetStartupOperation } from "./api";
import { FleetStatusIndicator, FleetStatusText } from "./FleetStatus";
import { fleetOperationMessage } from "./fleetOperationMessage";
import { fleetOperationActive, useFleetOperation } from "./useFleetOperation";

const states: Record<FleetStartupOperation["phase"], { label: string; variant: StatusVariant }> = {
  pending: { label: "待开机", variant: "info" },
  restoring: { label: "恢复实例中", variant: "info" },
  publishing: { label: "服务恢复中", variant: "info" },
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
  return message && /\bCART\b/i.test(message) ? "无法核验推理实例是否就绪。" : fleetOperationMessage(message);
}

export function startupStatus(operation: FleetStartupOperation) {
  const active = fleetOperationActive(operation);
  const partlyReady = operation.phase === "restoring"
    && operation.members.some(({ phase }) => phase === "ready")
    && operation.members.some(({ phase }) => phase !== "ready");
  const activeLabel = operation.gatewayPublished || partlyReady ? "部分就绪" : "开机中";
  return {
    ...states[operation.phase],
    label: active ? activeLabel : states[operation.phase].label,
    stage: operation.gatewayPublished && operation.phase !== "completed"
      ? "入口已恢复"
      : active ? states[operation.phase].label : undefined,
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
  const { name } = fleet.metadata;
  const { operation, loadError, submitError, submitting, submit } = useFleetOperation({
    fleet, listedOperation: fleet.startup, readOperation: api.getFleetStartup, onRefresh,
    loadErrorMessage: "无法读取最新开机进度。",
    submitErrorMessage: "开机请求未确认，请核对当前进度。",
  });
  const status = operation && startupStatus(operation);
  const canSubmit = canStart && (!operation || operation.phase === "blocked");

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="fleet:sm:max-w-xl">
        <DialogHeader className="fleet:pr-8">
          <DialogTitle>开机 {fleet.spec.modelName || name}</DialogTitle>
          {!operation && canStart && (
            <DialogDescription>首个推理实例就绪后恢复统一入口，其余实例就绪后自动加入。</DialogDescription>
          )}
        </DialogHeader>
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
        {(submitError || loadError) && (
          <Alert variant="warning">
            <AlertDescription>{startupMessage(submitError || loadError)}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>关闭</Button>
          {canSubmit && (
            <Button disabled={submitting} onClick={() => void submit(() => api.startFleetStartup(fleet.metadata)).catch(() => {})}>
              {submitting ? "提交中…" : operation?.phase === "blocked" ? "继续开机" : "确认开机"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
