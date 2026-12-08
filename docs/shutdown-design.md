# 模型服务关机

关机撤回统一网关入口，再将成员的推理引擎和 CART 副本缩到零。已有 Swiss release 修订可用于恢复成员部署。

## 接口和执行顺序

1. 前端向 `PATCH /oapis/inference-fleets.modelsphere.dev/v1alpha1/namespaces/{namespace}/model-fleets/{name}/shutdown` 提交 `{ "uid": "…", "generation": 1 }`。Console 检查权限，fleetd 核对目标身份，并在自己的 Kubernetes 命名空间保存该 Fleet 的关机记录。重复提交返回当前操作，用户可以通过同一接口继续被阻塞的操作。
2. fleetd 核对 Fleet 成员、ModelRoute、当前部署和关机 Diff，再向 Fleet 写入 `disabled: true`。只有当前 generation 的 `GatewaySynced=True` 且原因为 `AllMembersDisabled` 时，才允许缩容。
3. Swiss 按成员执行关机 Plan，将推理和启用的 CART 副本设为零，关闭 scaler 和 SLORequirement。fleetd 先记录 Apply 尝试，再携带 Diff revision 提交。恢复时根据关机计划、尝试记录、release revision 和实际资源决定等待、核验或重试。
4. 前端通过同一路径的 GET 和 Fleet 列表查看入口、成员、期望副本、实际 Pod 数与错误。期望副本和实际 Pod 都归零后才显示已关机。查询失败时展示待核验。页面关闭后后台继续执行。

## 部署和记录

- Helm 关机重算会在最终编辑层保留当前计划的强制节点亲和性，避免 Swiss 用配方默认的 GPU 列表替换已部署的限制。预检仍逐项核对最终值、配方、Chart 和注解，其他变化会阻止关机。
- 支持创建向导管理的单节点 SGLang 或 vLLM 成员。PD 和多节点拓扑由预检拦截。站点需安装支持 `AllMembersDisabled` 的 autoconfig 和对应 CRD。
- 页面使用 `inference-fleets.shutdown` 控制入口。Console 检查 `backends/inference-fleets` 的 `update` 权限。后台通过该目标的服务端 Swiss 凭据调用 `allowDeploy` 接口。fleetd 还需要读取目标 ModelRoute、Deployment、Pod 和集群 UID。
- fleetd 通过 Kubernetes Lease 协调多个副本。待处理或可继续的记录可跨重启恢复。完成记录保留七天。清理前将本次结果写入 Fleet 注解，直到 Fleet generation 变更。提交与完成结果写入服务日志。
- Helm 使用 `inferenceFleets.rbac.allowShutdown` 启用后台任务。独立运行 fleetd 时使用 `operations.shutdown: true`。目标 Swiss 需要启用计划存储和写入。
- `inferenceFleets.swissBackend` 为默认集群引用 fleetd 配置的 Swiss backend。额外集群在 `inferenceFleets.targets` 中配对 Kubernetes 连接和 Swiss backend。fleetd 记录目标 Kubernetes 的 `kube-system` 命名空间 UID，恢复时核对原集群。Swiss 返回 `clusterUID` 时也会核对该 UID。
- 站点使用所配置的 Fleet 命名空间作为共享 ModelRoute 检查范围。入口撤回依据 autoconfig 返回的当前 generation 状态。成员实际副本数和 Pod 数取自目标集群。
