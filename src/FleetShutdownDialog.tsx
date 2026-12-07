import { useEffect, useRef, useState } from "react";
import {
  Alert, AlertDescription, Button, Dialog, DialogContent, DialogFooter, DialogHeader,
  DialogTitle, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, type StatusVariant,
} from "@modelsphere/ui";
import {
  formatApiError, type Fleet, type FleetApi, type FleetShutdownMember, type FleetShutdownOperation, type FleetShutdownWorkload,
} from "./api";
import { FleetStatusIndicator, FleetStatusText } from "./FleetStatus";

const states: Record<FleetShutdownOperation["phase"], { label: string; variant: StatusVariant }> = {
  pending: { label: "待关机", variant: "info" },
  withdrawing: { label: "撤回入口中", variant: "info" },
  scaling: { label: "缩容中", variant: "info" },
  verifying: { label: "核验关机中", variant: "info" },
  completed: { label: "已关机", variant: "default" },
  blocked: { label: "关机受阻", variant: "warning" },
};

const gatewayLabels: Record<FleetShutdownOperation["gateway"]["state"], string> = {
  pending: "待撤回",
  withdrawn: "已撤回",
  unknown: "待核验",
};

const memberLabels: Record<FleetShutdownMember["phase"], string> = {
  pending: "待处理",
  scaling: "缩容中",
  verifying: "核验中",
  stopped: "已停止",
  blocked: "未完成",
};

function shutdownMessage(message?: string) {
  return message && /\bCART\b/i.test(message) ? "无法核验成员工作负载状态。" : message;
}

export function shutdownStatus(operation: FleetShutdownOperation) {
  const active = operation.phase !== "completed" && operation.phase !== "blocked";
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
  const { name, namespace, uid } = fleet.metadata;
  const [snapshot, setSnapshot] = useState<FleetShutdownOperation | null>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [reload, setReload] = useState(0);
  const submitInFlight = useRef(false);
  let operation = snapshot === undefined ? fleet.shutdown : snapshot;
  if (operation && fleet.shutdown && Date.parse(fleet.shutdown.updatedAt) > Date.parse(operation.updatedAt)) {
    operation = fleet.shutdown;
  }
  const status = operation && shutdownStatus(operation);
  const gatewayMessage = operation?.gateway.state === "withdrawn" ? undefined : shutdownMessage(operation?.gateway.message);
  const canSubmit = canShutdown && !shutdownUnavailable && !loading && !loadError && (!operation || operation.phase === "blocked");
  const listedOperationId = fleet.shutdown?.id;
  const listedPhase = fleet.shutdown?.phase;

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function read() {
      try {
        // Only the identity fields are needed for a progress query. The
        // submission uses the generation currently displayed by the Fleet.
        const result = await api.getFleetShutdown({ name, namespace, uid }, controller.signal);
        if (controller.signal.aborted || submitInFlight.current) return;
        setSnapshot(result);
        setLoadError("");
        if (result && result.phase !== "blocked") setSubmitError("");
        if (result && shutdownStatus(result).animated) timer = window.setTimeout(() => void read(), 2_000);
      } catch (reason) {
        if (controller.signal.aborted || submitInFlight.current) return;
        setLoadError(formatApiError(reason, "无法读取最新关机进度。"));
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
  }, [api, name, namespace, uid, reload, listedOperationId, listedPhase]);

  async function submit() {
    if (!canSubmit || submitInFlight.current) return;
    submitInFlight.current = true;
    setSubmitting(true);
    setSubmitError("");
    try {
      setSnapshot(await api.startFleetShutdown(fleet.metadata));
    } catch (reason) {
      setSubmitError(formatApiError(reason, "关机请求未确认，请核对当前进度。"));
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
          <DialogTitle>关机 {name}</DialogTitle>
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
                <p>统一入口：<FleetStatusText label={gatewayLabels[operation.gateway.state]} /></p>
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
              {loading && <p role="status">正在读取关机进度…</p>}
              {fleet.creation?.request.members.map(({ name: memberName, namespace: memberNamespace, release }) => (
                <p key={memberName} className="fleet:break-all fleet:rounded-md fleet:border fleet:px-3 fleet:py-2">{memberNamespace}/{release}</p>
              ))}
            </div>
          )}
          {(loadError || submitError) && (
            <Alert variant="warning">
              <AlertDescription>{loadError || submitError}</AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>关闭</Button>
          {canSubmit && (
            <Button variant="destructive" disabled={submitting} onClick={() => void submit()}>
              {submitting ? "提交中…" : operation?.phase === "blocked" || fleet.spec.members.every(({ disabled }) => disabled)
                ? "继续关机" : "确认关机"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
