import { useEffect, useRef, useState } from "react";
import { Alert, AlertDescription, Button, ConfirmDialog, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, type StatusVariant } from "@modelsphere/ui";
import type { Fleet, FleetApi, FleetDeletionOperation } from "./api";
import { fleetServiceName } from "./memberServices";
import { FleetStatusIndicator, FleetStatusText } from "./FleetStatus";
import { deletionGraceMessage, fleetOperationMessage } from "./fleetOperationMessage";
import { serviceShutdownLabels } from "./statusLabels";
import { fleetOperationActive, useFleetOperation } from "./useFleetOperation";

const phases: Record<FleetDeletionOperation["phase"], string> = {
  pending: "删除检查中", "cleaning-access": "清理授权中", withdrawing: "服务关闭中", draining: "等待卸载",
  uninstalling: "卸载中", "deleting-fleet": "清理服务中", "cleaning-namespace": "回收空间中", completed: "已删除", blocked: "删除受阻",
};

export function deletionStatus(op: FleetDeletionOperation) {
  const active = fleetOperationActive(op);
  return {
    label: active ? "删除中" : phases[op.phase], stage: active ? phases[op.phase] : undefined,
    variant: (op.phase === "blocked" ? "error" : op.phase === "completed" ? "success" : "info") as StatusVariant,
    animated: active, message: fleetOperationMessage(op.message),
  };
}

export function FleetDeletionDialog({ fleet, api, canDelete, onClose, onRefresh }: {
  fleet: Fleet; api: FleetApi; canDelete: boolean; onClose: () => void; onRefresh?: () => void;
}) {
  const [confirmingRetry, setConfirmingRetry] = useState(false);
  const { name, namespace } = fleet.metadata;
  const { operation, loadError, submitError, submitting, submit, refreshProgress } = useFleetOperation({
    fleet, listedOperation: fleet.deletion, readOperation: api.getFleetDeletion, onRefresh,
    loadErrorMessage: "无法核验删除进度，请刷新重试。",
    submitErrorMessage: "删除请求未确认，请核对最新进度。",
  });
  const error = fleetOperationMessage(submitError || loadError);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const completed = operation?.phase === "completed";

  useEffect(() => {
    if (completed) onRefreshRef.current?.();
  }, [completed]);

  const status = operation && deletionStatus(operation);
  const progressMessage = status?.message || (operation?.phase === "draining" ? deletionGraceMessage : undefined);
  const members = operation?.members ?? fleet.creation?.request.members ?? [];
  const canRetry = canDelete && operation?.phase === "blocked";
  if (canDelete && (!operation || (canRetry && confirmingRetry))) {
    return <ConfirmDialog open title={operation ? "继续删除模型服务" : "彻底删除模型服务"} action="删除"
      items={[{ name: fleetServiceName(fleet), id: name }]} itemsLabel="将要删除的模型服务"
      description={<>
        将关闭模型服务并卸载关联的推理实例，进行中的请求可能中断。删除后无法通过开机恢复。服务创建的专用命名空间将在清空后回收。已有命名空间、模型权重和共享存储保留。无法安全清理时会停止并报告原因。
        <span className="fleet:mt-2 fleet:block">命名空间：{namespace} · 目标集群：{api.targetId || "默认集群"}</span>
        {members.length > 0 && <span className="fleet:mt-2 fleet:block">
          将卸载的推理实例（{members.length}）
          <span className="fleet:block fleet:max-h-24 fleet:overflow-auto">{members.map((member) =>
            <span key={member.name} className="fleet:block fleet:break-all">{member.namespace}/{member.release}</span>)}</span>
        </span>}
      </>}
      confirmLabel={operation ? "确认继续删除" : undefined} loading={submitting} error={error}
      onConfirm={() => submit(() => api.startFleetDeletion(fleet.metadata, name))} onCancel={operation ? undefined : onClose}
      onOpenChange={(open) => { if (!open) setConfirmingRetry(false); }} />;
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="fleet:sm:max-w-xl">
        <DialogHeader className="fleet:pr-8"><DialogTitle>删除进度 · {name}</DialogTitle></DialogHeader>
        <div className="fleet:max-h-[60dvh] fleet:space-y-3 fleet:overflow-y-auto">
          <p className="fleet:text-sm fleet:text-muted-foreground">模型服务：{namespace}/{name} · 目标集群：{api.targetId || "默认集群"}</p>
          {status && operation && <div className="fleet:space-y-1" role="status">
            <FleetStatusIndicator label={status.label} variant={status.variant} animated={status.animated} />
            {status.stage && <p className="fleet:pl-4.5 fleet:text-xs fleet:text-muted-foreground"><FleetStatusText label={status.stage} /></p>}
            <p className="fleet:text-sm">服务状态：<FleetStatusText label={serviceShutdownLabels[operation.gateway.state]} /></p>
            {progressMessage && <p className="fleet:break-words fleet:text-sm fleet:text-muted-foreground">{progressMessage}</p>}
          </div>}
          <ul className="fleet:space-y-2 fleet:text-sm">{members.map((member) => <li key={member.name} className="fleet:rounded-md fleet:border fleet:p-3">
            <div className="fleet:flex fleet:justify-between fleet:gap-3"><span>{member.name} · {member.namespace}/{member.release}</span>
              {"phase" in member && <span><FleetStatusText label={member.phase === "stopped" ? "已删除" : member.phase === "blocked" ? "受阻" : member.phase === "uninstalling" ? "卸载中" : member.phase === "verifying" ? "清理核验中" : "待处理"} /></span>}
            </div>
            {"error" in member && !!member.error && <p className="fleet:mt-1 fleet:break-words fleet:text-destructive">{fleetOperationMessage(String(member.error))}</p>}
          </li>)}</ul>
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          {operation && operation.phase !== "completed" && <p className="fleet:text-xs fleet:text-muted-foreground">关闭窗口后后台继续执行。遇到错误时保留当前进度。</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>关闭</Button>
          {error && <Button variant="outline" onClick={refreshProgress}>刷新进度</Button>}
          {canRetry && <Button variant="destructive" onClick={() => setConfirmingRetry(true)}>继续删除</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
