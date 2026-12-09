# 模型服务列表与快速创建

ModelFleet 插件提供聚合列表和三步创建页面，fleetd 通过 Console 动态代理提供 Fleet API。页面固定通过 `/api/deploy` 使用当前 Swiss 后端，Fleet API 使用插件默认目标。Swiss 安装成员服务，autoconfig 配置 Higress 并回填 Fleet 状态。

本文为交互概述。具体接口字段、响应包装、权限和恢复行为以 [前端接口契约](frontend-api.md) 为准，后端落点见 [实施方案](backend-implementation.md)。

## 页面与交互

| 页面 | 内容 | 主要操作 |
| --- | --- | --- |
| `/inference-fleets` | 每行一个 Fleet。列顺序为服务名称、状态、模型、硬件、成员数、就绪副本、并发容量、操作。服务名称显示调用别名（`spec.modelName`，未设置时回退 `metadata.name`）；模型来自成员部署计划的 `source.model`，优先使用目录显示名，同名去重、多模型逐项展示，读取失败显示“—”，部分成员未知时标注“部分未知”，不展示内部对象路径。成员表按推理实例、推理实例健康、配方、硬件、就绪 / 总推理实例、实际权重排列。子表复用主表的列边界并同步横向滚动，就绪 / 总推理实例跨主表的成员数和就绪副本两列。操作列常驻“详情”占位按钮（点击暂无行为），其他操作收在下拉图标菜单中。硬件型号在主表和子表中统一使用完整标签展示；推理实例仅展示名称。配方突出模型名、硬件及总卡数，正提升显示绿色“调优 +x%”标签；数据按已部署版本读取，无测量数据时不显示提升。健康信息来自 Swiss 推理实例状态。 | 搜索、刷新、复制统一地址、快速创建、[关机](shutdown-design.md)。 |
| `/inference-fleets/new` | 分三步收集模型、硬件和部署信息。提交后在同页显示逐项结果，发布成功后返回列表。 | 选择、检查、创建、恢复未完成的操作。 |

硬件列在主表和成员表中使用同一种型号标签，展示全部型号，长文本换行。悬停主表硬件标签时高亮匹配的成员行，并将匹配行滚动到可视区域；悬停成员行时高亮对应的主表硬件标签。并发容量表头提供提示：所有就绪成员的最大并发请求数之和。

聚合列表使用集群中的 Fleet CR，因此可以展示 `llm-route/qwen-trial` 等已有对象。成员配置来自 `spec.members`，运行状态按成员 `name` 对应 `status.members`。并发容量容量使用 `status.totalCapacity.maxConcurrency`，副本数使用 `readyReplicas`。发布状态结合当前 `metadata.generation`、已观测的 generation 与 `GatewaySynced`、`Ready`、`PolicyApplied` 表达。地址显示实际 `status.endpoint`。

### 第一步 · 选择模型

读取当前 Swiss 后端的模型目录。模型身份用目录和模型名共同确定，可以搜索模型名、目录或能力标签。更换模型会清除之前的硬件配方选择。

### 第二步 · 选择部署配方

读取当前 Swiss 的节点库存和可用配方。硬件按 GPU 型号、厂商与 Kubernetes 扩展资源分组。每组选匹配配方和版本，再填最少、最多卡数。可选多组，每组对应一个独立成员。

界面按单个推理实例节点数和单节点卡数换算可部署的完整推理实例。空闲卡数及节点分布不足时禁用配方，提示需要卡数和当前空闲卡数。无可部署配方的硬件组不能勾选，默认选择第一个可部署配方。空闲卡数未知时显示未知，刷新 GPU 库存后可重新检查。固定实例数或弹性范围的最少实例数受空闲卡数约束，弹性上限受硬件总容量约束。Swiss Plan 校验最终的配方、拓扑、镜像和站点配置。

### 第三步 · 检查并创建

第三步采用左侧服务设置、右侧模型和部署配方摘要的 3:2 双栏布局，部署预览在下方通栏展示；窄屏按顺序堆叠。

- 不重复展示步骤标题、说明文案、模型描述或预期统一入口。服务设置填写服务名称，同时作为对外模型名、Fleet 资源名及成员命名空间，不再转换字符或追加哈希；前后端均校验小写字母开头、只含小写字母/数字/连字符、以字母或数字结尾、最多 50 字符，并拒绝保留名称。预览前通过只读校验接口检查同名 Fleet、调用别名和命名空间，创建时重新检查冲突；“更多配置”只允许修改权重目录。宽屏下命名空间与权重目录按 1:3 分配宽度，展示与编辑使用相同比例，窄屏堆叠。默认路径来自 Swiss 解析出的 `localPath`，可以手动覆盖。展开后命名空间和权重目录并排展示，不重复显示默认目录说明；左侧标题字号与右侧一致，使用紧凑字段和间距，服务名称、更多配置及展开字段铺满左栏可用宽度。桌面以右侧卡片的自然高度对齐左侧标题和配置区；分割线位于右侧两张卡片间隙的中线，不增高模型卡片和部署配方行。更多配置与部署配方文本的底部留白均为 14px，与模型信息一致。
- 右侧上方仅展示模型名称、目录和目标集群；下方以常展开的紧凑列表展示部署配方，硬件型号右侧显示引擎和单个推理实例规格，标题后优先显示调优提升标签，没有调优时按目录元数据展示默认、基线标签；引擎名称、节点数和卡数加粗。列表每行 40px，最多显示三行，超过三行在卡片内部滚动；溢出时滚动条持续可见，不重复展示配方名称和版本。两张卡片标题右侧提供更换模型和调整部署配方入口。
- 底部保留生成预览、确认创建操作。「推理实例预览」使用浅色标题条，展示所选成员最少／最多卡数之和，「待创建」状态紧跟总卡数后。每张成员卡首行展示不含命名空间的服务名称和右上角的眼睛图标；第二行展示硬件，右侧以次要文字展示配方名称；第三行仅展示固定或自动扩缩容的推理实例范围和卡数范围。点击眼睛图标打开右侧抽屉，默认展示合成后部署配置的 YAML；抽屉还提供部署配置和 Diff 页签，可切换上一个／下一个成员、放大查看，并通过关闭按钮、Esc 或遮罩关闭。不展示独立服务和扩缩容说明文案，实际预览警告集中展示；校验错误沿用页面错误提示，不显示设计图中的示例错误。修改配置后清除旧预览，重新生成后才能创建。

Fleet 名由对外模型名派生，并用于生成各成员 release 名；成员 `serviceId` 各自唯一。向导将对外模型名写入每个新成员部署计划的 `model.name`，发布前核对各成员的 Swiss `status.model`。详情抽屉可查看每个成员实际 Plan 中的权重目录、Diff、配方和推理实例数。

确认后按已预览的 `planHash` 逐项请求 Install，由 Swiss 用实时库存校验初始 GPU 需求。每项成功后查询 release 状态和对象，拿到实际 `ModelRoute`。全部成员都确认后，调用一次 Fleet 插件创建接口。安装完成、等待 Route、发布 Fleet 和发布结果在创建页分别呈现。

未完成的创建记录可通过“重新开始新建”清除并回到模型选择。已部署的成员服务保留；请求进行中或其他页面持有创建锁时，不能清除记录。

## 接口契约

| 请求 | 用途 |
| --- | --- |
| `GET /oapis/inference-fleets.modelsphere.dev/v1alpha1/fleet-targets` | 仅用于读取默认目标的部署和操作权限，不用于选择或切换后端。 |
| `GET /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleets` | 返回默认目标的 `{ "namespace": "...", "items": [...] }`，每项是一个带 `metadata`、`spec` 和可选 `status` 的 Fleet。 |
| `GET /oapis/inference-fleets.modelsphere.dev/v1alpha1/namespaces/{namespace}/model-fleets/{name}` | 返回对应的 Fleet。创建回包中断后可查询实际结果。 |
| `POST /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleets` | 接收 Fleet 名、对外模型名、操作 ID 与成员 release 引用，返回已创建的 Fleet。 |
| Swiss `/catalog`、`/nodes`、`/cluster`、`/profile` | 通过固定 `/api/deploy` 前缀 读取目录、库存、站点与部署能力。 |
| Swiss `/plans`、`/diff`、`/install` | 在同一目标按成员预览和安装。 |
| Swiss `/releases/{namespace}/{release}/{status,plan,objects}` | 核对该目标的成员部署、计划和实际路由。 |

```json
{
  "name": "qwen-dual",
  "modelName": "qwen3-8b",
  "operationId": "b72182703d5c4bf18fb9a7599db51d38",
  "members": [
    { "name": "h800", "namespace": "qwen-dual", "release": "qwen-dual-01" },
    { "name": "a100", "namespace": "qwen-dual", "release": "qwen-dual-02" }
  ]
}
```

Console 用 Swiss 返回的对象 GVK、命名空间和对象名解析 `modelRouteRef`。Fleet 放在 openresty 所在命名空间。成员 Route 可用 `namespace/name` 引用其他命名空间里的对象，Route 写入同一套 openresty 配置。Fleet 的网关根地址从 Swiss Site Profile 的 `route.gateway` 读取。授权消费者和上游 Secret 引用从受运维管理的 Console 站点配置获取。

Console 按请求方法检查 `backends/inference-fleets` 的权限。fleetd 使用目标的 Kubernetes 客户端和限定命名空间权限读写 Fleet。同名服务可在不同目标各自创建，同一目标的同名对象返回冲突。恢复和关机继续使用该记录的目标 ID。集合的有/无尾斜杠路径直接兼容，无重定向。

## 失败与恢复

| 情况 | 页面处理 |
| --- | --- |
| 预览发现同名 release | 停在确认前，提示使用其它名称。 |
| 成员部署仍在进行或 Route 尚未出现 | 查询实际 release 状态，保留进度并提示等待。 |
| 某个成员安装失败 | 保留已部署成员。实际未创建时重试 Install；存在本次失败 release 时核对后 Diff → Apply，具体按接口契约恢复。 |
| 只有 Fleet 创建失败 | 保留成员，继续时重试 Fleet 创建。 |
| 页面刷新或请求断开 | 恢复名称、Plan hash 和操作标识，先查实际部署。成功的成员与本次安装记录核对后直接复用。 |
| Fleet 已创建但网关尚未生效 | 列表显示当前同步状态。联调使用授权消费者的真实请求独立验收统一入口。 |

## 实施验收

Fleet API、生命周期 worker 和站点配置由插件 Chart 交付，服务端授权经 Console IAM，Kubernetes 权限授予 fleetd ServiceAccount。见[迁移指南](plugin-backend-migration.md)。

已用本地 Console 通过 `ktest` 真实集群完成 `qwen-trial` 的 GET 列表与详情核对，列表满足 H800、1 成员、就绪 1、容量 50；越界和缺失对象重试返回预期 404。缺失对象首次超时、实际 endpoint 及开发鉴权范围见 [后端验证记录](backend-implementation.md#实施状态)。本次未执行真实创建、Swiss 部署或推理。原方案中的单硬件、双硬件、失败恢复和旧单服务入口回归保留为后续验收项。双硬件用例最终应有两个 release、两条成员 `ModelRoute`、一个 Fleet，并能通过测试站点统一 `/v1` 使用统一模型名完成推理。

## 彻底删除

列表提供独立的“彻底删除…”操作和名称确认，按 `inference-fleets.delete` 与目标 `canDelete` 显示。任务提交后显示模型服务关闭、等待卸载、推理实例卸载和最终清理进度；关闭页面后由 Console 继续执行。共享或归属无法核实的成员会阻止删除；完成后服务移出列表，当前弹窗仍可按原 Fleet UID 查询完成结果。

接口为 DELETE `/oapis/inference-fleets.modelsphere.dev/v1alpha1/namespaces/{namespace}/model-fleets/{name}/deletion`，提交 `{uid,generation,confirmName}`；GET 同路径携带 `uid` 查询进度。多集群请求沿用 `target`。后端实现和约束见 [删除设计](fleet-deletion-design.md)。
