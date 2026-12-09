import {
  Alert, AlertDescription, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader,
  DialogTitle, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, type StatusVariant,
} from "@modelsphere/ui";
import {
  type Fleet, type FleetApi, type FleetShutdownMember, type FleetShutdownOperation, type FleetShutdownWorkload,
} from "./api";
import { FleetStatusIndicator, FleetStatusText } from "./FleetStatus";
import { fleetOperationMessage } from "./fleetOperationMessage";
import { serviceShutdownLabels } from "./statusLabels";
import { fleetOperationActive, useFleetOperation } from "./useFleetOperation";

const states: Record<FleetShutdownOperation["phase"], { label: string; variant: StatusVariant }> = {
  pending: { label: "待关机", variant: "info" },
  withdrawing: { label: "服务关闭中", variant: "info" },
  scaling: { label: "停止实例中", variant: "info" },
  verifying: { label: "核验关机中", variant: "info" },
  completed: { label: "已关机", variant: "default" },
  blocked: { label: "关机受阻", variant: "warning" },
};

const memberLabels: Record<FleetShutdownMember["phase"], string> = {
  pending: "待处理",
  scaling: "停止实例中",
  verifying: "核验中",
  stopped: "已停止",
  blocked: "未完成",
};

function shutdownMessage(message?: string) {
  return message && /\bCART\b/i.test(message) ? "无法核验推理实例状态。" : fleetOperationMessage(message);
}

export function shutdownStatus(operation: FleetShutdownOperation) {
  const active = fleetOperationActive(operation);
  return {
    ...states[operation.phase],
    label: active ? "关机中" : states[operation.phase].label,
    stage: active ? states[operation.phase].label : undefined,
    animated: active,
    message: operation.phase === "completed" ? undefined : shutdownMessage(operation.message),
  };
}

function WorkloadRow({ label, workload }: { label: string; workload?: FleetShutdownWorkload }) {
  return (
    <TableRow>
      <TableCell className="fleet:whitespace-normal">
        {label}
        {workload?.deployment && <span className="fleet:ml-2 fleet:break-all fleet:font-mono fleet:text-xs fleet:text-muted-foreground">{workload.deployment}</span>}
        {workload?.message && <p className="fleet:mt-1 fleet:text-xs fleet:text-muted-foreground">{workload.message}</p>}
      </TableCell>
      <TableCell className="fleet:text-right fleet:tabular-nums">{workload?.desired ?? "待核验"}</TableCell>
      <TableCell className="fleet:text-right fleet:tabular-nums">
        {workload?.pods ?? "待核验"}
        {!!workload?.terminating && <span className="fleet:ml-1 fleet:text-xs fleet:text-muted-foreground">（{workload.terminating} 退出中）</span>}
      </TableCell>
    </TableRow>
  );
}

function MemberProgress({ member }: { member: FleetShutdownMember }) {
  const error = shutdownMessage(member.error);
  return (
    <div className="fleet:space-y-2 fleet:rounded-md fleet:border fleet:p-3">
      <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2">
        <span className="fleet:break-all fleet:font-medium">{member.namespace}/{member.release}</span>
        <span className="fleet:text-xs fleet:text-muted-foreground"><FleetStatusText label={memberLabels[member.phase]} /></span>
      </div>
      {error && <p className="fleet:break-words fleet:text-sm fleet:text-destructive">{error}</p>}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>工作负载</TableHead>
            <TableHead className="fleet:text-right">期望副本</TableHead>
            <TableHead className="fleet:text-right">实际 Pod</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <WorkloadRow label="推理引擎" workload={member.engine} />
        </TableBody>
      </Table>
    </div>
  );
}

interface FleetShutdownDialogProps {
  fleet: Fleet;
  api: FleetApi;
  canShutdown: boolean;
  shutdownUnavailable?: boolean;
  onClose: () => void;
  onRefresh?: () => void;
}

export function FleetShutdownDialog({ fleet, api, canShutdown, shutdownUnavailable, onClose, onRefresh }: FleetShutdownDialogProps) {
  const { name } = fleet.metadata;
  const { operation, loadError, submitError, submitting, submit } = useFleetOperation({
    fleet, listedOperation: fleet.shutdown, readOperation: api.getFleetShutdown, onRefresh,
    loadErrorMessage: "无法读取最新关机进度。",
    submitErrorMessage: "关机请求未确认，请核对当前进度。",
  });
  const status = operation && shutdownStatus(operation);
  const gatewayMessage = operation?.gateway.state === "withdrawn" ? undefined : shutdownMessage(operation?.gateway.message);
  const canSubmit = canShutdown && !shutdownUnavailable && (!operation || operation.phase === "blocked");

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="fleet:sm:max-w-xl">
        <DialogHeader className="fleet:pr-8">
          <DialogTitle>关机 {name}</DialogTitle>
          {!operation && canSubmit && (
            <DialogDescription>关闭模型服务，停止下列推理实例。开机后可恢复服务。</DialogDescription>
          )}
        </DialogHeader>
        <div className="fleet:max-h-[60dvh] fleet:space-y-3 fleet:overflow-y-auto">
          {shutdownUnavailable && (
            <Alert variant="warning">
              <AlertDescription>此集群的后台关机未启用。需要启动关机任务并配置 Swiss 服务凭据。</AlertDescription>
            </Alert>
          )}
          {operation && status ? (
            <>
              <div className="fleet:space-y-1" role="status">
                <FleetStatusIndicator label={status.label} variant={status.variant} animated={status.animated} />
                {status.stage && <p className="fleet:pl-4.5 fleet:text-xs fleet:text-muted-foreground"><FleetStatusText label={status.stage} /></p>}
                <p>模型服务：<FleetStatusText label={serviceShutdownLabels[operation.gateway.state]} /></p>
                {gatewayMessage && <p className="fleet:text-muted-foreground">{gatewayMessage}</p>}
                {status.message && <p className="fleet:text-muted-foreground">{status.message}</p>}
              </div>
              <p className="fleet:text-xs fleet:text-muted-foreground">
                最近更新 <time dateTime={operation.updatedAt}>{new Date(operation.updatedAt).toLocaleString("zh-CN")}</time>
              </p>
              {operation.members.map((member) => <MemberProgress key={member.name} member={member} />)}
            </>
          ) : (
            <div className="fleet:space-y-2">
              {fleet.creation?.request.members.map(({ name: memberName, namespace: memberNamespace, release }) => (
                <p key={memberName} className="fleet:break-all fleet:rounded-md fleet:border fleet:px-3 fleet:py-2">{memberNamespace}/{release}</p>
              ))}
            </div>
          )}
          {(submitError || loadError) && (
            <Alert variant="warning">
              <AlertDescription>{shutdownMessage(submitError || loadError)}</AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>关闭</Button>
          {canSubmit && (
            <Button variant="destructive" disabled={submitting} onClick={() => void submit(() => api.startFleetShutdown(fleet.metadata)).catch(() => {})}>
              {submitting ? "提交中…" : operation?.phase === "blocked" || fleet.spec.members.every(({ disabled }) => disabled)
                ? "继续关机" : "确认关机"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
