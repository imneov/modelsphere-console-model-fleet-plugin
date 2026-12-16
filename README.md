# 模型服务插件

独立的 ModelSphere Console 插件，提供 ModelFleet 聚合列表和快速创建向导。与 `/inferences` 一样，页面固定使用 `/api/deploy` 对应的单个 Swiss 后端；Fleet 查询和操作使用插件默认目标，不提供集群切换。创建时读取当前 Swiss 的 GPU、模型目录和权重路径。ModelFleet 和它的 Ingress 位于站点的 Fleet 命名空间（通常为 `llm-route`），服务名称直接用作 Fleet Kubernetes 资源名和成员命名空间，不再追加哈希。名称须以小写字母开头，仅含小写字母、数字及连字符，以字母或数字结尾，最多 50 个字符；不合法或保留名称会被拒绝。预览前检查同名 Fleet、已有调用别名和命名空间，已有命名空间不会被复用；实际创建时重新检查冲突，同一创建操作可安全重试。ModelFleet 和 Ingress 的站点命名空间保持不变。

原生接口阶段曾在 `ktest` 核对 `qwen-trial` 的列表及详情。插件部署见[迁移指南](docs/plugin-backend-migration.md)。

插件入口归入 Console 原有的“模型服务”导航分类（`inferences`），仅保留“模型服务 → 模型库 → 操作记录”。资源与系统管理菜单保持原位。

### Phase A：合并列表与统一创建

- `/inference-fleets` 默认显示“模型服务”，`?tab=instances` 显示“推理实例”。切换 Tab 使用 replace，保留实例筛选参数和各列表自己的视图状态。
- 共享页面允许 `inference-fleets.view` 或 `swiss.view` 任一权限进入；各 Tab 独立校验。没有默认 Tab 权限时默认打开可访问 Tab，明确请求无权限 Tab 时显示拒绝访问。SDK 菜单只支持单一权限，因此共享菜单不绑定单个 authKey，无任一权限的用户可能看到菜单，但不能读取列表。
- 推理实例按 `namespace + release` 关联 Fleet，展示完整所属集合；旧成员复用 ModelRoute 解析。关系数据不可用时显示“未知”，不会误标“独立实例”。所属关系筛选和搜索使用完整实例库存，保持分页总数准确。Canary 关系与写限制独立保留。
- 所有创建入口进入 `/inference-fleets/new`，同时检查 `inference-fleets.create` 与后端部署开关。取消返回来源页面，成功返回模型服务 Tab 并刷新。
- 精确旧根 `/inferences` 重定向至实例 Tab，保留查询、hash 和 state；`deploy=1` 旧部署链接移除该标记并保留预填参数，直接进入统一创建地址。所有 `/inferences/*` 子路由保持不变。
- 创建 URL 保留 `catalog/model/variant/localPath/node/modelKey/labelPrefix` 预填参数，由全屏创建向导消费；显式配方不会被默认配方覆盖，硬件或节点不兼容时显示提示。

关机和开机使用原成员命名空间。彻底删除时先卸载成员，再按创建时记录的 UID 核验专用命名空间，清空后回收，最后删除 Fleet。原本存在的命名空间或含其他资源的命名空间会保留。

## 本地预览

依赖同级 `console` 检出中的 SDK 和 UI，目录结构如下：

```text
workspace/
├── console/
└── console-model-fleet-plugin/
```

首次获取源码：

```sh
git clone https://github.com/modelsphere/console.git
git clone https://github.com/modelsphere/console-model-fleet-plugin.git
```

先按 [Console 插件指南](https://github.com/modelsphere/console/blob/main/docs/development/plugins.md) 构建 SDK，再进入 `console-model-fleet-plugin/` 执行：

```sh
npm ci
npm run preview
```

打开 `http://127.0.0.1:5188`。预览使用单个演示站点的 GPU、权重目录和服务列表，模拟创建结果保存在浏览器中。

使用 `?many-gpus=1` 查看 13 种显卡的滚动列表。使用 `?empty=1` 从空列表开始，使用 `?readonly=1` 查看只读页面。`?auth=session` 模拟用户会话过期。

创建向导为全屏三步：

1. **选模型与配方**：同时展示模型、GPU 库存和兼容配方；硬件勾选与右侧配方焦点独立。
2. **配置参数**：左侧切换所选 GPU 组，右侧复用基础配置、运行与资源、KV 缓存、弹性与 SLO、访问与运行保障控件。支持可点击运行时拓扑、三栏 YAML 与最大化，以及非硬件通用配置同步。
3. **检查并创建**：显示服务设置、真实成员 release、最终 YAML 与部署摘要；同名服务可合入，也可选择可用候选名独立新建。

新安装默认使用站点指定的方式。要默认使用 LLMService，在 Swiss site profile 顶层设置 `applyWith: llmsvc`，并确认 `GET /api/cluster` 返回的 `llmservice.newInstalls` 为 `llmsvc`。LLMService 不可用或配方不属于 v2 目录时，仍使用 Plan ConfigMap。已有实例升级和回滚时沿用原安装方式。

参数草稿按 GPU 组保存，不依赖最终服务名称。切换成员、返回第一步、改名及切换新建/合入后，保留所选组的参数；最终绑定服务命名空间和 release 后重新调用 Swiss compose/diff。未生成有效预览时不能提交。创建仍使用原有分步安装、持久化恢复与失败清理流程。

通用配置同步只复制允许的非硬件设置；不复制 GPU 型号、卡数、配方、PD/多节点拓扑或服务身份。每个目标成员仍需通过其自身引擎能力和容量校验。

## 插件构建

```sh
npm test
npm run package
```

生成 `dist/console-inference-fleets-0.2.0.tgz`。Chart 注册 `modelsphere.dev--inference-fleets`，并部署 fleetd。后端镜像使用 `docker build -f Dockerfile.fleetd -t <repository>:0.2.0 .` 构建。接口见[前端契约](docs/frontend-api.md)，部署和旧任务接管见[迁移指南](docs/plugin-backend-migration.md)。

插件自行添加的 Tailwind 工具类使用 `fleet:` 前缀（例如 `fleet:py-2`、`fleet:sm:p-4`）。独立样式表只编译此前缀，避免覆盖宿主 UI 组件的同名工具类；主题变量仍由宿主提供。

默认安装启用创建、开关机和彻底删除（`inferenceFleets.rbac.allowNamespaceCleanup` 默认为 `false` 以遵循最小权限原则，避免默认授予控制器全集群命名空间删除与 ClusterRole/ClusterRoleBinding 写权限；如需删除服务时自动回收空成员命名空间，显式开启 `--set inferenceFleets.rbac.allowNamespaceCleanup=true`）。安装前需确保 `inferenceFleets.namespace`（默认 `llm-route`）已存在，或设置 `--set inferenceFleets.createNamespace=true`。独立控制器自动授权由插件管理的成员命名空间，创建流程等待授权生效后继续部署；历史或共享空间仍可通过 `inferenceFleets.rbac.memberNamespaces` 显式授权。见[成员命名空间授权](docs/plugin-backend-migration.md#成员命名空间授权)。

## 通过隧道测试服务

`scripts/test-fleet-distribution.py` 的 `--fleet` 接受创建页面中用户输入的服务名称（例如 `qwen3.6-35b-a3b`），也兼容内部 Fleet 资源名。脚本按服务名称精确查找当前命名空间的 Fleet，并始终使用其 `spec.modelName` 发起推理请求；旧对象未设置该字段时回退资源名。同一名称匹配多个 Fleet 时会报错，避免测试错误的服务。

Kubernetes API 隧道通过 `--server` 和 `--tls-server-name` 配置，Cilium 推理入口隧道通过 `--cilium-port` 配置。默认验证至少两个启用成员的 SGLang 请求计数；单成员或非 SGLang 服务加 `--smoke-test` 验证 HTTP 状态和最终文本响应。

遇到 HTTP 200 但没有最终文本时，脚本会打印首条异常响应的 `finish_reason`、token 用量、消息字段与推理内容长度。若 `finish_reason=length` 且输出达到 token 上限，可先用 `--requests 1 --max-tokens 1024 --smoke-test` 复测。非 200 响应会打印鉴权提示及截断后的响应体；脚本不会将推理内容本身计为最终文本。

名称解析回归测试：`python3 -B -m unittest discover -s tests -p 'test_fleet_distribution.py'`。

## 详细设计

见 [聚合列表与快速创建](docs/design.md)。

前端实现与联调使用 [前端接口契约](docs/frontend-api.md)，后端实现使用 [后端实施方案](docs/backend-implementation.md)。

## 统一插件迁移（Stage 2）

`src/inferences` 和 `src/swiss` 包含 Console 当前工作区的模块与测试，已删除生产入口不可达的 Swiss 旧路由、组件和 standalone 适配器。所有页面使用 Stage 1 SDK 的宿主 API、权限、翻译和共享组件；编辑器业务类型位于 `src/memberConfigTypes.ts`。插件注册 Fleet 与 inference 共 13 条路由、三个侧栏分区、模型广场顶栏、首页概览和 Playground 目标提供者。

本地 SDK/UI 依赖路径为 `../console/web/packages/{plugin-sdk,ui}`，SDK 应先由 Console Stage 1 构建。本仓安装使用 `npm install`，不需要修改 Console 源码。`npm test` 包含原有 Node 测试、迁移模块 Vitest 测试和独立 preview 启动测试。

`npm run build` 生成 UMD、全 `src/` 的 Tailwind 候选类及四份自定义 CSS；Swiss standalone 主题不打包。`npm run verify:build` 根据构建 metafile 检查共享依赖（含 `recharts`、`d3-*`、`yaml`、`tailwind-merge`、`clsx` 不进入 UMD）、初始化完整 UMD 并核对注册与 CSS 输出。普通工具类仍由宿主合并 candidates 后统一编译。

Stage 1 尚无读取宿主资源扩展注册表的 SDK 接口。目前本地 `src/inferences/extensions` 保留扩展算法和类型，但不能接收其它插件的策略、标签页及展示贡献。完整扩展兼容需要后续宿主公开读取接口，再将本地消费者接到宿主注册表；此阶段没有改动 Console 或部署替换内置模块。

### Slim bundle

插件复用新版 SDK 暴露的宿主 `Recharts`、`YAML`、`TailwindMerge`、`Clsx`，部署前宿主须已提供这些共享库。已清理不可达源码文件及仅覆盖旧模块的测试，并移除 CodeMirror 直接依赖。
