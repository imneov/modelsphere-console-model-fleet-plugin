import { useEffect, useRef, useState } from "react";
import { Alert, AlertDescription, Button, ConfirmDialog, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, type StatusVariant } from "@modelsphere/ui";
import { formatApiError, type Fleet, type FleetApi, type FleetDeletionOperation } from "./api";
import { fleetServiceName } from "./memberServices";
import { FleetStatusIndicator, FleetStatusText } from "./FleetStatus";

const phases: Record<FleetDeletionOperation["phase"], string> = {
  pending: "删除检查中", withdrawing: "撤回入口中", draining: "等待排空",
  uninstalling: "卸载中", "deleting-fleet": "清理服务中", "cleaning-namespace": "回收空间中", completed: "已删除", blocked: "删除受阻",
};

export function deletionStatus(op: FleetDeletionOperation) {
  const active = op.phase !== "blocked" && op.phase !== "completed";
  return {
    label: active ? "删除中" : phases[op.phase], stage: active ? phases[op.phase] : undefined,
    variant: (op.phase === "blocked" ? "error" : op.phase === "completed" ? "success" : "info") as StatusVariant,
    animated: active, message: op.message,
  };
}

export function FleetDeletionDialog({ fleet, api, canDelete, onClose, onRefresh }: {
  fleet: Fleet; api: FleetApi; canDelete: boolean; onClose: () => void; onRefresh?: () => void;
}) {
  const [operation, setOperation] = useState(fleet.deletion);
  const [confirmingRetry, setConfirmingRetry] = useState(false);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [submitError, setSubmitError] = useState("");
  const error = loadError || submitError;
  const [reload, setReload] = useState(0);
  const submitInFlight = useRef(false);
  const { uid, name, namespace } = fleet.metadata;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function read() {
      try {
        const result = await api.getFleetDeletion({ name, namespace, uid }, controller.signal);
        if (controller.signal.aborted || submitInFlight.current) return;
        setOperation(result ?? undefined);
        setLoadError("");
        if (result && result.phase !== "blocked") setSubmitError("");
        if (result && result.phase === "completed") onRefreshRef.current?.();
        if (result && result.phase !== "blocked" && result.phase !== "completed") timer = window.setTimeout(() => void read(), 2_000);
      } catch (reason) {
        if (controller.signal.aborted || submitInFlight.current) return;
        setLoadError(formatApiError(reason, "无法核验删除进度，请刷新重试。"));
        timer = window.setTimeout(() => void read(), 5_000);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, name, namespace, uid, reload, fleet.deletion?.id, fleet.deletion?.phase]);

  async function submit() {
    if (submitInFlight.current) throw new Error("删除请求正在提交。");
    submitInFlight.current = true;
    setSubmitting(true);
    setSubmitError("");
    try {
      setOperation(await api.startFleetDeletion(fleet.metadata, name));
      onRefresh?.();
    } catch (reason) {
      setSubmitError(formatApiError(reason, "删除请求未确认，请核对最新进度。"));
      throw reason;
    } finally {
      submitInFlight.current = false;
      setSubmitting(false);
      setReload((value) => value + 1);
    }
  }

  const status = operation && deletionStatus(operation);
  const members = operation?.members ?? fleet.creation?.request.members ?? [];
  const canRetry = canDelete && operation?.phase === "blocked";
  if (!loading && !loadError && canDelete && (!operation || (canRetry && confirmingRetry))) {
    return <ConfirmDialog open title={operation ? "继续删除模型服务" : "彻底删除模型服务"} action="删除"
      items={[{ name: fleetServiceName(fleet), id: name }]} itemsLabel="将要删除的模型服务"
      description={<>
        将撤回统一模型入口并卸载成员，进行中的请求可能中断。删除后无法通过开机恢复。服务创建的专用命名空间将在清空后回收。已有命名空间、模型权重和共享存储保留。无法安全清理时会停止并报告原因。
        <span className="fleet:mt-2 fleet:block">命名空间：{namespace} · 目标集群：{api.targetId || "默认集群"}</span>
        {members.length > 0 && <span className="fleet:mt-2 fleet:block">
          受影响的成员部署（{members.length}）
          <span className="fleet:block fleet:max-h-24 fleet:overflow-auto">{members.map((member) =>
            <span key={member.name} className="fleet:block fleet:break-all">{member.namespace}/{member.release}</span>)}</span>
        </span>}
      </>}
      confirmLabel={operation ? "确认继续删除" : undefined} loading={submitting} error={submitError}
      onConfirm={submit} onCancel={operation ? undefined : onClose}
      onOpenChange={(open) => { if (!open) setConfirmingRetry(false); }} />;
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="fleet:sm:max-w-xl">
        <DialogHeader className="fleet:pr-8"><DialogTitle>删除进度 · {name}</DialogTitle></DialogHeader>
        <div className="fleet:max-h-[60dvh] fleet:space-y-3 fleet:overflow-y-auto">
          <p className="fleet:text-sm fleet:text-muted-foreground">聚合服务：{namespace}/{name} · 目标集群：{api.targetId || "默认集群"}</p>
          {loading && <p role="status">正在核对删除进度…</p>}
          {status && operation && <div className="fleet:space-y-1" role="status">
            <FleetStatusIndicator label={status.label} variant={status.variant} animated={status.animated} />
            {status.stage && <p className="fleet:pl-4.5 fleet:text-xs fleet:text-muted-foreground"><FleetStatusText label={status.stage} /></p>}
            <p className="fleet:text-sm">统一入口：<FleetStatusText label={operation.gateway.state === "withdrawn" ? "已撤回" : operation.gateway.state === "unknown" ? "待核验" : "待撤回"} /></p>
            {operation.phase === "draining" && <p className="fleet:text-sm fleet:text-muted-foreground">入口配置撤回后等待 30 秒，再开始卸载。</p>}
            {operation.message && <p className="fleet:break-words fleet:text-sm fleet:text-muted-foreground">{operation.message}</p>}
          </div>}
          <ul className="fleet:space-y-2 fleet:text-sm">{members.map((member) => <li key={member.name} className="fleet:rounded-md fleet:border fleet:p-3">
            <div className="fleet:flex fleet:justify-between fleet:gap-3"><span>{member.name} · {member.namespace}/{member.release}</span>
              {"phase" in member && <span><FleetStatusText label={member.phase === "stopped" ? "已删除" : member.phase === "blocked" ? "受阻" : member.phase === "uninstalling" ? "卸载中" : member.phase === "verifying" ? "清理核验中" : "待处理"} /></span>}
            </div>
            {"error" in member && !!member.error && <p className="fleet:mt-1 fleet:break-words fleet:text-destructive">{String(member.error)}</p>}
          </li>)}</ul>
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          {operation && operation.phase !== "completed" && <p className="fleet:text-xs fleet:text-muted-foreground">关闭窗口后后台继续执行。遇到错误时保留当前进度。</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>关闭</Button>
          {error && <Button variant="outline" onClick={() => { setLoading(true); setReload((value) => value + 1); }}>刷新进度</Button>}
          {canRetry && <Button variant="destructive" disabled={loading || !!loadError} onClick={() => { setSubmitError(""); setConfirmingRetry(true); }}>继续删除</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
