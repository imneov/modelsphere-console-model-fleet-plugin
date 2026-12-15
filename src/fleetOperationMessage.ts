export const deletionGraceMessage = "模型服务停止接收新请求后，等待 30 秒再卸载推理实例。";

// Progress records can outlive a backend upgrade, so translate messages when displaying them.
const messages = new Map([
  ["Waiting for the gateway to confirm withdrawal again", "正在重新确认模型服务是否已关闭。"],
  ["Checking member deployments and shutdown plans", "正在检查推理实例和关机方案。"],
  ["Checking and withdrawing the Fleet gateway", "正在关闭模型服务。"],
  ["Scaling member deployments", "正在停止推理实例。"],
  ["Checking member deployment and Pod counts", "正在确认推理实例是否已停止。"],
  ["Member preflight failed", "推理实例未通过关机检查。"],
  ["Shutdown is incomplete", "关机未完成。"],
  ["the gateway no longer confirms withdrawal", "无法确认模型服务仍处于关闭状态。"],
  ["timed out while withdrawing the Fleet gateway", "关闭模型服务超时。"],
  ["withdraw the Fleet gateway", "关闭模型服务失败"],
  ["the gateway reported that withdrawal failed", "关闭模型服务失败。"],
  ["timed out waiting for gateway withdrawal", "等待模型服务关闭超时。"],
  ["gateway withdrawal could not be verified at completion", "关机结束时无法确认模型服务已关闭。"],
  ["gateway withdrawal changed before member Apply", "停止推理实例前，模型服务的关闭状态发生了变化。"],
  ["every member is disabled, but this fleet's route could not be taken down", "模型服务关闭失败，仍可能接收请求"],
  ["the Fleet gateway no longer confirms withdrawal", "无法确认模型服务仍处于关闭状态。"],
  ["could not verify the Fleet gateway was withdrawn before startup", "开机前无法确认模型服务已关闭。"],
  ["member restoration changed before gateway publication", "恢复模型服务前，推理实例的恢复状态发生了变化。"],
  ["Restoring the Fleet gateway", "正在恢复模型服务。"],
  ["timed out while restoring the Fleet gateway", "恢复模型服务超时。"],
  ["restore the Fleet gateway", "恢复模型服务失败"],
  ["the Fleet gateway did not confirm readiness before the timeout", "等待模型服务就绪超时。"],
  ["the Fleet gateway reported that publication failed", "恢复模型服务失败。"],
  ["the Fleet gateway could not apply its traffic policy", "无法应用模型服务的流量策略。"],
  ["Withdrawing the Fleet gateway", "正在关闭模型服务。"],
  ["Clearing Console API key bindings", "正在从相关 API Key 中移除此模型池。"],
  ["Console Fleet authorization target changed", "Console 授权站点配置已变更。"],
  ["Console Fleet cleanup token is unavailable", "无法读取 Console 授权清理凭据。"],
  ["cannot confirm Console API key binding cleanup", "无法确认该模型池的 Key 绑定已清理，可继续删除重试。"],
  ["Console API key binding cleanup failed", "清理 API Key 的模型池绑定失败"],
  ["Gateway configuration withdrawn; waiting for the deletion grace period", deletionGraceMessage],
  ["gateway withdrawal is no longer confirmed", "无法确认模型服务仍处于关闭状态。"],
  ["Uninstalling member deployments", "正在卸载推理实例。"],
  ["Checking the service namespace after uninstall", "正在检查模型服务的命名空间能否回收。"],
  ["gateway withdrawal changed before namespace cleanup", "回收命名空间前，模型服务的关闭状态发生了变化。"],
  ["Waiting for Fleet gateway cleanup", "正在清理模型服务配置。"],
  ["gateway withdrawal changed before uninstall", "卸载推理实例前，模型服务的关闭状态发生了变化。"],
  ["Fleet and member deployments deleted", "模型服务和推理实例已删除"],
  ["no member has a ready backend", "暂无就绪的推理后端，请查看资源状态与调度事件。"],
  ["no ready backends", "暂无就绪的推理后端，请查看资源状态与调度事件。"],
  ["waiting for member backends to become ready", "正在等待推理后端就绪。"],
  ["all members are disabled", "模型服务已停止接收请求。"],
]);

export function fleetOperationMessage(message?: string) {
  if (!message) return message;
  const translated = messages.get(message);
  if (translated) return translated;
  const separator = /[.:] /.exec(message);
  if (!separator) return message;
  const summary = messages.get(message.slice(0, separator.index));
  const punctuation = separator[0] === ": " ? "：" : "。";
  return summary ? `${summary}${punctuation}${message.slice(separator.index + separator[0].length)}` : message;
}
