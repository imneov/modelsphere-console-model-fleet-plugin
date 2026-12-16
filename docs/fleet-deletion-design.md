# 聚合服务彻底删除

fleetd 记录删除进度并检查已安装的 Helm release。autoconfig 撤回 Fleet 的网关入口后，fleetd 通过 Swiss 现有接口卸载成员。

## 流程

```text
确认名称和 Fleet UID/generation -> 记录任务 -> 核对所有成员与共享引用
 -> 禁用全部成员 -> 等待当前 generation 的 AllMembersDisabled
 -> 宽限 30 秒 -> 逐项 Swiss 卸载并核验 -> 清理已核验的 CART Lease -> 回收空的专用 namespace 或记录保留原因
 -> 删除 Fleet -> 等待 finalizer 完成
```

- 只支持创建向导管理的单节点 Helm 或 LLMService SGLang/vLLM 成员。阻止卸载包含 PVC、PV、Namespace 的 release，模型权重和共享存储不由此操作删除。
- 使用现有关机任务存储与 Lease；开机、关机和删除共用每 Fleet 的 CAS 记录，互斥执行。任务跨重启恢复；失败显式继续，成功记录保留七天。
- DELETE `/oapis/inference-fleets.modelsphere.dev/v1alpha1/namespaces/{namespace}/model-fleets/{name}/deletion` 接收 `{uid,generation,confirmName}`，返回 202 和进度。重复提交返回原任务；blocked 任务在重新核对后继续。
- GET 同路径，使用 `?uid=…` 查询。Fleet 已删除仍能读取该 UID 的任务，不混淆同名新对象。进度沿用关机视图结构，阶段新增 draining、uninstalling、cleaning-namespace、deleting-fleet，成员 stopped 表示资源已清理。
- 列表和详情增加可选 deletion 视图。目标发现增加可选 canDelete。前端提供独立 inference-fleets.delete 权限。
- Console 检查 `backends/inference-fleets` 的 `delete` 权限，后台使用 fleetd 的 Kubernetes 与 Swiss 服务凭据。fleetd 不申请任何 Kubernetes Secret 读取权限；启用 `inferenceFleets.rbac.allowDelete` 后，Chart 在成员命名空间仅授予只读工作负载查询权限（`modelroutes`、`deployments`、`pods`）。自动回收空成员空间（`allowNamespaceCleanup: true`）需配合 `autoAuthorizeMembers: true` 与 `allowCreate: true`，手动 `memberNamespaces` 模式不授予 `secrets` 权限且不支持开启命名空间回收。[配置与迁移](plugin-backend-migration.md#成员命名空间授权)
- 卸载前重新核对集群 UID、Fleet UID/generation/成员配置、ModelRoute UID、release 身份与版本。记录每次卸载尝试后才调用 Swiss；请求结果未知时先查状态，显式继续才允许重试。
- 每次卸载和最终删除前重新检查共享引用。Fleet 删除使用 UID/resourceVersion 前置条件。
- 确认消息明确提示在途请求可能中断。当前 autoconfig 状态只证明控制面配置已清理，30 秒宽限不代表请求排空；Swiss 未提供原子身份条件，外部工具并发替换 release 的窗口仍存在。

## 验证

使用 fake Kubernetes 与 HTTP Swiss 覆盖权限、确认、并发互斥、先撤回后卸载、共享引用、身份变化、部分失败恢复、残留 Pod、最终删除与删除后的进度读取。

2026-12-03 在独立 kind 集群使用发布版 Swiss 0.7.4、Helm 后端和 autoconfig，通过 Console API 验证了以下结果。成员使用占位容器，Console 使用其 Chart 的 Fleet 权限，Swiss 使用 0.7.4 Chart 的 `rbac.scope=cluster`。

| 操作 | 集群观测 |
| --- | --- |
| 创建 | Swiss 安装两个成员到服务同名 namespace。ModelFleet 与 Ingress 位于 `llm-route`。 |
| 关机和开机 | 两个成员 Pod 从 2 个降到 0 个，再恢复到 2 个。关机时 Ingress 撤回，开机后重新就绪。 |
| 删除，空间为空 | 两个成员和 Fleet 均删除，查询专用 namespace 返回 NotFound。 |
| 删除，空间有外部 ConfigMap | 成员和 Fleet 均删除。namespace 保留原 UID，ConfigMap 数据保留。再次准备同名服务可复用这个 namespace。 |
| 卸载前检查 | 成员的 Helm 测试 hook 声明了 PVC。Swiss 的 release objects 响应没有这个 hook。Console 从已安装的 Secret 识别 PVC 并阻止删除。Ingress、Fleet generation 和两个运行中的 Pod 均保持原状。 |

为使 Swiss 的 Helm diff 能预览上述含 PVC 的测试配方，该负例在成员 namespace 临时授予 Swiss 读取指定 PVC 名称的权限。正常生命周期使用双方 Chart 提供的权限。Console 全量 Go 测试、Console Web 和插件类型检查以及插件的 61 项测试通过。

## 早期本地验证记录

- Console Fleet 定向测试、删除任务 race 测试和 Helm 开关测试通过；覆盖先撤回再卸载、失败后跨存储重建继续、残留 Pod 等待、共享引用、存储资源拦截、成员版本变化、权限与对象删除前置条件。
- Console Web 和插件类型检查通过，插件 35 项测试通过；插件构建、Helm lint/package、Console go vet 和二进制构建通过。
- 浏览器演示列表已确认显示删除入口。实现阶段未执行真实集群删除，也未重启或启用现有 Console 实例。

## 18087 本地实例更新（2026-11-30）

- 已替换本地 Console 和聚合服务插件，并通过本地文件任务存储适配开启删除能力。沿用原登录、测试集群、Swiss 连接、Web shell 和现有任务目录。
- 先以独立临时任务目录启动候选实例，通过就绪检查、页面、插件 JS/CSS 哈希和未登录鉴权检查；确认原实例任务均已结束后切换 18087，新实例复查通过。未执行真实删除。
- 本地发布目录：`/private/tmp/modelsphere-fleet-delete-18087.kyk4nw2_`，包含编译 overlay、插件快照、原启动参数、日志和二进制。该适配仅用于当前本地实例，Swiss 与 autoconfig 无需更新。

## 服务 namespace 的归属和回收

1. 新建服务时，向导先调用 `POST /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleet-namespace-preparations[?target=…]`，请求为 `{name,operationId}`。Console 检查 `backends/inference-fleets` 的 `create` 权限，fleetd 核对站点是否允许部署。成员 namespace 使用服务的 Kubernetes 名称。系统和网关 namespace 不接受准备请求。
2. 返回 `200 {namespace,managedNamespaceUID?}`。fleetd 创建的空间带有基于目标、Fleet namespace、服务名、创建人和 operationId 的归属标记；同一操作可重试。原来已存在的外部空间不加标记、不返回 UID。其他创建操作占用的空间返回冲突。
3. 最终创建 Fleet 时传可选的 `managedNamespaceUID`。服务端独立核对成员 namespace、当前调用人、操作、目标和 Kubernetes UID，才将其与标记一起写入 Fleet 创建记录。旧客户端、已有 Fleet 和借用的空间没有回收凭证。
4. 完成成员卸载后，worker 只回收名称、归属标记与 UID 均匹配的空间。在动态发现的 namespaced 资源中检查残留；无法完整发现、读取或识别，均保留并给出原因。使用 UID 与 resourceVersion 条件提交 Namespace 删除并等待消失。Kubernetes 不提供跨资源的原子空目录检查，部署方应把自动回收的空间专用于该服务。
5. “空”允许 Kubernetes 自动生成的原始 default ServiceAccount、kube-root-ca.crt ConfigMap、短期诊断 Event，以及规则和主体均与当前安装配置完全匹配的成员 Role/RoleBinding。被修改的授权、其他自定义资源或被定制的默认对象都会阻止回收。列举权限由成员 Role 中的明确资源清单授予；发现未授权资源时保留 namespace。保留空间时，仍在场的原 Fleet 阻止同名新建，worker 核对归属和版本后仅清除自己的预留标记；保留的 namespace 仍阻止同名服务新建。
6. 卸载前从已核验的 CART Deployment 读取 `hagate` 指定的 Lease 并记录其 UID。卸载后在专用 namespace 内再次确认成员工作负载消失，按 UID 和 resourceVersion 删除该 Lease，再检查 namespace 是否为空。同名替换的 Lease 会作为剩余资源保留。

## 卸载前检查

fleetd 不直接读取目标集群中的 Helm release Secret，而是在撤回入口前和调用 Swiss 卸载前两次向 Swiss 核对：

1. **不可变 release 身份**：Swiss `/status` 必须为 Helm 与 LLMService 成员均返回非空的不可变 `uid`；fleetd 在预检阶段持久化该 `releaseUID`，并在卸载前与最新状态重新比对，缺失或发生变化（同名同版本被替换）均 fail-closed 拦截。
2. **完整清单与 hooks 存储保护**：Swiss `/objects` 除逐项对象检查外，必须返回 `manifestSummary`（且 `complete: true`、`includesHooks: true`、无 `error`）。若 Swiss 未提供完整摘要（例如未包含 hooks 检查的旧版 Swiss）或清单/hooks 包含 `PersistentVolume`、`PersistentVolumeClaim` 或 `Namespace`，任务保留进度并 fail-closed 阻断卸载。
