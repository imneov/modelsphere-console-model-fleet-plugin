# ModelFleet 插件后端

Fleet API 和生命周期任务由插件的 fleetd 提供。Console 验证会话与 IAM，通过动态代理转发请求。Swiss 管理成员服务的 Plan、Diff、Install、Apply 和 Uninstall，autoconfig 根据 ModelFleet 更新路由及状态。

部署、权限和旧任务接管见[迁移指南](plugin-backend-migration.md)，接口见[前端契约](frontend-api.md)。

## 读取接口

| 方法与路径 | 授权 | 成功响应 |
| --- | --- | --- |
| `GET /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleets` | `list modelfleets` | `200`，`{ "namespace": "llm-route", "items": [...] }` |
| `GET /oapis/inference-fleets.modelsphere.dev/v1alpha1/namespaces/{namespace}/model-fleets/{name}` | `get modelfleets`，传入对象名 | `200`，单个 Fleet 视图 |

使用 GVR `routing.modelsphere.dev/v1alpha1/model-fleets`，通过 `.Namespace(configuredNamespace)` 查询。列表包含该命名空间内所有 Fleet，包括手工创建的对象。空列表返回 `items: []`。详情对象缺失或路径 namespace 超出站点范围时返回 `404`；CRD/API 不可用为 `503 FleetUnavailable`，不能显示为空列表。成功的 GET/POST 返回 `Cache-Control: no-store`。

列表与详情采用相同的投影视图，保留以下字段。

| 字段 | 用途 |
| --- | --- |
| `metadata.name/namespace/uid/generation/creationTimestamp` | 对象身份、恢复核对及状态版本 |
| `spec.modelName` | 对外模型名，旧对象省略时按 `metadata.name` 展示 |
| `spec.members[]` | 成员名、`hardware`、`backend.modelRouteRef` 及适用的成员配置 |
| `status.endpoint` | autoconfig 实际回填的统一地址 |
| `status.observedGeneration`、`status.conditions[]` | 发布和同步状态，保留 condition 的 reason、message、observedGeneration |
| `status.totalCapacity` | 就绪副本数和总并发容量 |
| `status.members[]` | 成员 phase、readyReplicas、effectiveWeight、maxConcurrency、path、tier |
| `creation.operationId`、`creation.request` | fleetd 保存的操作标识及原始创建请求，手工对象可以缺省 |

成员配置与状态按成员 `name` 关联。硬件、成员数和 Route 引用从配置读取。就绪副本、实际权重和并发容量从状态读取。成员表的期望副本取 `hardware.replicas`，含义为 Fleet 声明值，缺省显示未知；它不代表自动伸缩后的实时目标。弹性范围来自各成员部署计划，不得把下限或就绪副本当作期望副本。

缺失的 status 字段保留缺省语义，数值零保持为零。前端在状态尚未回填时显示「发布中」。状态判定使用当前 generation 的 conditions，优先展示当前 `GatewaySynced=False` 的错误。统一地址的展示取 `status.endpoint`，同步结果仍由 conditions 判断。[Fleet 状态定义](https://github.com/modelsphere/autoconfig/blob/5e78a7623e7c6e603301af5e4031cc5c6e88878c/api/v1alpha1/modelfleet_types.go#L305-L425)

列表响应中的 `namespace` 是前端保存创建进度和查询恢复结果的权威值。搜索和成员展开使用列表已返回的数据，刷新重新调用 GET。

## 创建接口

`POST /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleet-name-checks` 接收 `{name}`，只读检查服务名格式、保留名称、同站点 Fleet 资源名/调用别名及集群 namespace 是否冲突，返回 `{name}`。Console 要求 `backends/inference-fleets` 的 `create` 权限。名称统一限制为小写字母开头，仅含小写字母、数字、连字符，以字母或数字结尾，最多 50 字符，为成员 Helm release 的 `-NN` 后缀留出空间。格式或保留名称返回 `400 InvalidRequest`，已有 Fleet/调用别名返回 `409 FleetAlreadyExists`，已有 namespace 返回 `409 NamespaceConflict`。

快速创建直接使用填写的服务名称作为 Fleet 资源名和成员 namespace，不再转换字符或追加哈希。生成计划前先调用上述校验；`prepare-namespace` 在实际安装前重复检查，同一操作可通过归属标记重试，其他操作和已有非托管 namespace 均被拒绝。发布 Fleet 时仍检查格式、保留名称和资源名/网关模型名冲突，Kubernetes Create 保证同名 Fleet 并发创建失败。历史 Fleet 及其开关机仍使用原名称和 namespace。

`POST /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleets` 接收已安装成员的 release 引用。Console 检查 `backends/inference-fleets` 的 `create` 权限，fleetd 使用 Swiss 服务凭据验证已安装的成员。`operationId` 为可选字段，快速创建插件始终提交并持久保存同一个非空值。Go 请求类型使用 `*string` 区分缺省与显式空字符串：缺省或 JSON `null` 视为未提供，`""` 返回 `400 InvalidRequest`；未提供时仍保存 `creation.request`，响应省略 `creation.operationId`。POST 只接受一个 JSON 对象，拒绝未知字段和超过 1 MiB 的请求。

```json
{
  "name": "qwen-dual",
  "modelName": "qwen3-8b",
  "operationId": "b72182703d5c4bf18fb9a7599db51d38",
  "members": [
    { "name": "h800", "namespace": "models", "release": "qwen-dual-01" },
    { "name": "a100", "namespace": "models", "release": "qwen-dual-02" }
  ]
}
```

成功返回 `201 Created`，响应体为与 GET 相同的 Fleet 视图，`Location` 指向详情接口。此时 Kubernetes 已创建 Fleet，autoconfig 继续异步发布，列表展示发布进度。

### 创建流程

```text
Console 用户权限检查
  → 输入校验
  → 读取并校验站点配置
  → 查询每个成员的 status、plan、objects
  → 校验模型名、Route、openresty、硬件
  → 组装 ModelFleet
  → Kubernetes Create
  → 返回 201
  → autoconfig 发布并回填状态
```

1. 校验 Fleet 名、成员名、namespace、release 的命名格式。POST 的 Fleet 名遵循上面的 50 字符服务名称规则；成员名和 namespace 使用 1 至 63 位 DNS label；release 沿用 Swiss 命名限制。`modelName` 为 1 至 200 个字符且不能全为空白，成员为 1 至 32 个。成员名、成员 release 引用、最终解析到的 Route 引用都应唯一。可选 `operationId` 发送时为 1 至 128 个字符。GET 不把 POST 的名称限制追加到手工已有对象上。
2. 通过配置的 Swiss backend 及内部只读客户端读取 `/cluster`、`/profile`，验证 `allowDeploy` 和上述站点发布配置。HTTP 成功后继续检查业务字段，`/profile` 可能返回 `200` 和配置解析错误。
3. 逐成员查询 `/releases/{namespace}/{release}/status`、`/plan`、`/objects`。确认 release 安装完成，当前计划可读，且与查询的 release 身份一致。对安装中、卸载中、失败及外部管理对象返回明确的成员错误。
4. 对每个成员严格检查 `status.model == 请求 modelName`。模型名缺失或不一致时返回 `422 ModelNameMismatch`，错误包含成员名、期望名和实际名。再核对当前 Plan 的 release 身份、非空 hash，以及合并后的 `model.name`（缺省回退 `source.model`）与 status 一致；计划与状态冲突返回 `409 MemberStateConflict`。
5. 从 `/objects` 选择实际存在的 `routing.modelsphere.dev/v1alpha1`、kind 为 `ModelRoute` 的对象。存在多条时，以 `status.route` 对照 live `spec.nginx.route`，省略路由短名时回退到对象名。必须得到唯一结果。Route 的名称和命名空间取实际 `ref`。
6. 将每条 Route 的 `spec.nginx.outputConfigMap` 归一化为 `namespace/name`，要求与站点 `route.nginxConfigMap` 一致。Route 声明 `nginx.service` 时，也与站点 Service 比对。目标 ConfigMap 和 openresty Service 均须位于 Fleet 命名空间。这里以站点配置的 Service、ConfigMap 对应关系为依据。
7. 从当前 Plan 的有效 GPU 产品约束和站点 GPU 配置解析成员硬件。快速创建的每个成员应能唯一解析为一个 GPU 产品，vendor 从 GPU resource 对应的站点配置取得。Swiss 对默认 `nvidia.com/gpu` 可以省略 `model.gpuResource`，解析时按 Swiss 与所用 Chart 的默认规则处理。固定实例数取合并后的 `replicaCount`。弹性成员只有在计划提供明确的声明副本目标时才填写 `hardware.replicas`，`scaler.minReplicas` 保持下限含义。就绪副本与并发容量由 autoconfig 回填。
8. 每个成员完成上述检查后再次读取 status，要求仍已安装且 revision、UID、model、route、backend 没有变化，否则返回成员状态冲突。组装 Fleet 的 modelName、gateway、members。同命名空间 Route 保存短名，跨命名空间保存 `namespace/name`。Console 将操作标识和创建请求作为 JSON 保存在 annotation `console.modelsphere.dev/fleet-creation` 中，GET 将其投影为 `creation`。请求包含 name、modelName、members 的 name/namespace/release，保留原值和成员顺序，因为第一个成员参与默认成员选择。
9. 调用一次 Kubernetes `Create`，使用固定 field manager `console-inference-fleets`。已有同名对象由 Kubernetes 返回冲突。`spec.trafficPolicy` 由 decision-gen 管理，`status` 由 autoconfig 管理。

Swiss `/objects` 在 release 缺失时可能返回 `200` 和空数组，单个对象也可能带 `missing` 或 `error`，因此第 5 步需要检查每条结果。创建过程中 Route 暂未生成返回可重试状态，上游权限或查询失败返回上游错误。[Swiss 对象接口](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/objects.go:25) · [GPU 选择写入 Plan](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/deploy.go:254) · [GPU resource 默认值](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/compose/compose.go:355) · [Fleet 字段归属](https://github.com/modelsphere/autoconfig/blob/5e78a7623e7c6e603301af5e4031cc5c6e88878c/README.md#L316-L326)

创建前先列出现有 Fleet，同名对象直接返回 `409 FleetAlreadyExists`；同一网关命名空间已有相同对外 `modelName` 则返回 `409 ModelNameConflict`。旧对象省略 modelName 时回退对象名，省略网关命名空间时使用 `higress-system`。不同对象并发争用同一模型名的最终发布结果由 autoconfig 在同一 Higress 网关范围内裁决，并通过 conditions 返回。[模型名冲突处理](https://github.com/modelsphere/autoconfig/blob/5e78a7623e7c6e603301af5e4031cc5c6e88878c/internal/controller/modelfleet_controller.go#L400-L435)

### 错误契约

Fleet handler 的业务错误保留 Console 的 `error` 字符串，增加稳定的 `code`。成员错误可带 `member`，供插件定位失败项。通用登录、强制改密和 IAM 中间件仍可能只返回 `error`，因此客户端的 `code` 字段必须可选。

```json
{
  "error": "member a100 serves qwen3-8b, expected qwen-prod",
  "code": "ModelNameMismatch",
  "member": "a100"
}
```

| HTTP | code 示例 | 处理 |
| --- | --- | --- |
| 400 | `InvalidRequest` | 修正名称、成员数或重复引用。 |
| 401 | `Unauthenticated` | 恢复 Console 登录。 |
| 403 | `Forbidden`、`DeploymentDisabled` | 用户权限或站点部署开关不满足。 |
| 404 | `FleetNotFound` | 详情对象缺失，或 namespace 超出站点范围。 |
| 409 | `FleetAlreadyExists`、`ModelNameConflict` | 查询已有 Fleet，核对本次操作或提示名称冲突。 |
| 409 | `MemberNotReady`、`MemberRoutePending`、`MemberStateConflict` | 安装中的成员继续查询；失败或归属冲突进入对应恢复流程。 |
| 422 | `ModelNameMismatch`、`GatewayMismatch`、`AmbiguousModelRoute`、`HardwareUnresolved` | 展示具体成员及不兼容原因。 |
| 502 | `UpstreamError`、`ClusterAccessDenied` | Swiss 或 Kubernetes 查询失败，包括 fleetd ServiceAccount 缺权。 |
| 503 | `FleetUnavailable` | Fleet 配置、集群连接或所需 CRD 不可用。 |
| 500 | `InternalError` | 内部错误，记录服务端日志。 |

Kubernetes Create 返回 `AlreadyExists` 时映射为 `409`。fleetd ServiceAccount 的 `403` 映射为 `502`，错误明确指出服务账号缺权；Swiss 代理认证失败同样作为上游错误处理。缺失 CRD 与缺失单个对象分别识别。错误区分可参考现有 Console Kubernetes 处理方式，实现位于 fleetd handler。[错误处理参考](/Users/cattan/Documents/git_repos/modelsphere/console/internal/server/workload.go:93)

## 失败恢复

插件保存操作 ID、Fleet namespace/name、对外模型名，以及每个已确认成员的原始 PlanRequest、完整 Plan、namespace/release、planHash、后端类型和进度。每次 Install 的 Swiss `note` 携带操作 ID，成功后补记返回的 revision 和可取得的对象 UID。恢复先读实际对象，再决定继续哪一步。

| 实际状态 | 恢复动作 |
| --- | --- |
| Fleet 已存在，creation 中的操作标识、创建请求和实际成员引用与本次一致 | 返回列表，跟踪 autoconfig 同步状态。 |
| Fleet 同名但属于其他操作 | 显示冲突。 |
| 成员正在 applying、pending 或由 operator 重试 | 继续查询该成员。 |
| 成员已安装且操作标识、Plan、Route 对应本次操作 | 记为完成，继续后续成员。 |
| 已成功成员发生了自动伸缩 | 核对原操作记录、release 身份及 Plan，允许自动伸缩层变化；保持当前副本状态，记为完成。 |
| 成员实际对象缺失，安装已确认失败或尚未提交 | 使用已确认的 planHash 重试 Install。 |
| Install 已提交但响应丢失，暂时查不到实际对象或安装记录 | 有限次数重查 status、plan 和对应 release 的 runs。实际对象与进行中的操作均未发现时，允许用原 planHash 再次 Install；Swiss 返回 409 时重新查询实际状态。 |
| 成员留下本次操作的失败 release | 查询当前状态和 Plan，重新 Diff。归属、计划及差异核对通过后，通过现有 Swiss Apply 携带 planHash 和新取得的 expectRevision 恢复。 |
| 成员归属或 Plan 与确认内容不一致 | 显示冲突，重新检查该成员。 |
| 所有成员已安装，Fleet POST 失败 | 先 GET Fleet。确认缺失后只重试 Fleet POST。 |
| Fleet 已创建，网关同步失败 | 列表展示当前 condition 的原因，由 autoconfig 持续协调，修正对应站点问题后跟踪恢复。 |

成员状态的 `exists` 需要结合 Helm revision/status、planStatus 和 LLMService 状态判断。仅有 Plan 记录、没有实际 Helm release 的情况仍可 Install。Swiss 安装会脱离浏览器请求继续运行，因此网络失败先进入状态查询。[安装前置检查](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/exec/precondition.go:18) · [安装状态记录](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/backend_helm.go:102)

Install/Apply 依赖 Swiss 计划库中的 hash。hash 缺失可能返回 404，无计划库返回 503；GET 当前 Plan 不会补登记，Swiss 也没有任意完整 Plan 导入接口。插件保存原始 PlanRequest，必要时重新 Plan 和 Diff；仅当 hash、配方身份及已确认内容一致时续用原确认，变化时重新确认。库仍不可用时保留操作记录等待恢复。[计划查询与执行](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/deploy.go:844)

自动伸缩会修改 `layers.autoscale`、重算 planHash 并覆盖当前 note，因此恢复不能只比较当前 hash 和 note。通过 `/runs?namespace=…&release=…` 查询本次成功的 Install 或恢复 Apply，核对原 planHash、note 中的操作 ID、revision 和完成结果，必要时读取历史 revision 的 Plan。当前 Plan 与已确认 Plan 比较时，只允许自动伸缩层及其派生 hash 变化，其余部署配置变化进入冲突核对。缺少足够的操作或对象身份记录时，提示无法自动确认归属。Swiss 的 `additionalAnnotations` 目前只允许 `swiss.modelsphere.dev/inputs`，本方案不依赖新增任意 annotation。[自动伸缩变更](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/autoscale_loop.go:384) · [操作记录接口](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/deploy.go:1216) · [annotation 限制](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/llmsvc/types.go:59)

Apply 恢复只针对明确属于本次操作的失败成员，用户在恢复页查看该项状态和差异后继续。Diff 的计划或确认内容发生变化时，重新确认该成员。LLMService 的 operator 可以自动重试并清理自己首次安装失败的 Helm release，恢复页应保留其实际进度和错误信息。[Swiss Apply 校验](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/backend_llm.go:178) · [operator 失败恢复](/Users/cattan/Documents/git_repos/modelsphere/llm-operator/internal/controller/serving/llmservice_controller.go:380)

每次同名 POST 保持 `409`。丢失创建响应后的恢复通过 GET 的 `creation` 与本地已确认请求逐字段比较完成，创建记录保存在同一次 Create 中。操作 ID 用于恢复关联，授权仍由 IAM 执行。

## 验收

| 阶段 | 用例 | 预期 |
| --- | --- | --- |
| 列表 | 测试站点 `llm-route/qwen-trial` | 一行，H800、1 个成员、1 个就绪副本、并发容量 50，展开显示实际 ModelRoute。 |
| 列表 | 手工 Fleet、缺失 status、缺失部分状态字段 | 对象正常返回，待回填显示「发布中」，未知数值保留缺省。 |
| 权限 | 只读用户调用 GET 与 POST | GET 成功，POST 返回 403。 |
| 权限 | fleetd ServiceAccount 缺少 Fleet 权限，包括第一阶段未授予 create | 返回 502 并指出 SA 权限问题。 |
| 权限 | 用户通过 Console 直接读 Swiss，但缺少对应 Swiss backend 的 get | 该 Swiss 请求返回 403。 |
| 集成 | 使用带尾斜杠的集合 GET/POST | Console 动态代理直接转发，IAM 的 get/create 分别生效。 |
| 详情 | 不存在对象、超出站点 namespace | 返回 404。 |
| 创建 | 同名 POST 与并发同名 POST | 一个 Create 成功，其余返回 409，已有对象可通过 GET 查询。 |
| 创建 | 成员模型名不同、Route 缺失或多义、openresty 不同 | 返回对应成员错误；所有校验通过后才执行 Create。 |
| 创建 | 跨命名空间 Route 接入同一 openresty | 在具备 rc16 支持的测试站点创建成功，引用保存 namespace/name。 |
| 恢复 | 第二成员在实际创建前失败 | 第一成员复用，第二成员以原 planHash 重试。 |
| 恢复 | 第二成员留下本次操作的失败 release | 经核对和 Diff 后完成该成员的 Swiss 恢复流程，再创建 Fleet。 |
| 恢复 | Install 或 Fleet Create 已成功但响应丢失 | 查询实际对象后正确识别已完成项。 |
| 恢复 | 第一成员成功后发生自动伸缩，第二成员需要恢复 | 识别第一成员已完成，保留其当前副本状态，只恢复第二成员。 |
| 恢复 | 成员均已安装，Fleet 发布请求失败 | 后续只重试 Fleet 创建，成功后列表展示同步状态。 |
| 发布 | 当前 generation 的 GatewaySynced 为 False | 显示失败原因；endpoint 存在时仍保留真实同步状态。 |
| 双硬件 | 全链路 | 两个 release、两条 ModelRoute、一条 Fleet 列表记录，并通过测试站点统一 `/v1/chat/completions` 使用统一模型名完成真实推理。 |

测试使用当前站点 `route.gateway` 指向的统一入口，并核对它与用户指定的测试入口一致。真实推理作为发布后的联调验收步骤执行。代码验收包含 Go 单测、`go vet`、Chart 渲染和插件类型检查。集群验收需记录实际 autoconfig 镜像和 CRD 版本、创建对象身份、条件状态及推理结果。
