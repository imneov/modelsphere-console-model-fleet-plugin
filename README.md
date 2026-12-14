# 模型服务插件

独立的 ModelSphere Console 插件，提供 ModelFleet 聚合列表和快速创建向导。与 `/inferences` 一样，页面固定使用 `/api/deploy` 对应的单个 Swiss 后端；Fleet 查询和操作使用插件默认目标，不提供集群切换。创建时读取当前 Swiss 的 GPU、模型目录和权重路径。ModelFleet 和它的 Ingress 位于站点的 Fleet 命名空间（通常为 `llm-route`），服务名称直接用作 Fleet Kubernetes 资源名和成员命名空间，不再追加哈希。名称须以小写字母开头，仅含小写字母、数字及连字符，以字母或数字结尾，最多 50 个字符；不合法或保留名称会被拒绝。预览前检查同名 Fleet、已有调用别名和命名空间，已有命名空间不会被复用；实际创建时重新检查冲突，同一创建操作可安全重试。ModelFleet 和 Ingress 的站点命名空间保持不变。

原生接口阶段曾在 `ktest` 核对 `qwen-trial` 的列表及详情。插件部署见[迁移指南](docs/plugin-backend-migration.md)。

插件入口归入 Console 原有的“模型服务”导航分类（`inferences`），按“模型库 → 模型服务 → 推理实例”排列，不创建独立分类。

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

调用示例夹具使用 `?invocation=default`、`?invocation=none` 或 `?invocation=retry`，分别模拟有适用 Key、无适用 Key和接口失败后重试。不带该参数时可检查宿主只提供 Fleet 运维的界面。

进入“检查并创建”后自动生成部署预览。左侧显示服务设置和模型，右侧将配方、硬件和成员部署信息合并展示。修改服务名称或模型权重目录，停止输入 500ms 后自动重新生成；加载状态显示在预览标题中，预览就绪后才可创建。

在成员的“部署详情 → YAML”中点击“编辑 YAML”。编辑器使用 CodeMirror 6，支持 YAML 高亮、两空格缩进、折叠、搜索和撤销。点击“保存并提交”或按 Ctrl/⌘+S，会向 Swiss 提交配置覆盖并重新生成此成员的计划与 Diff；最终点击“创建模型服务”时才安装修改后的配置。取消编辑保留原预览，提交失败保留编辑内容。

## 插件构建

```sh
npm test
npm run package
```

生成 `dist/console-inference-fleets-0.2.0.tgz`。Chart 注册 `modelsphere.dev--inference-fleets`，并部署 fleetd。后端镜像使用 `docker build -f Dockerfile.fleetd -t <repository>:0.2.0 .` 构建。接口见[前端契约](docs/frontend-api.md)，部署和旧任务接管见[迁移指南](docs/plugin-backend-migration.md)。

插件自行添加的 Tailwind 工具类使用 `fleet:` 前缀（例如 `fleet:py-2`、`fleet:sm:p-4`）。独立样式表只编译此前缀，避免覆盖宿主 UI 组件的同名工具类；主题变量仍由宿主提供。

默认安装启用创建、开关机、彻底删除和命名空间回收。独立控制器自动授权由插件管理的成员命名空间，创建流程等待授权生效后继续部署。回收会发现目标集群实际安装的资源类型。历史或共享空间仍可通过 `inferenceFleets.rbac.memberNamespaces` 显式授权。见[成员命名空间授权](docs/plugin-backend-migration.md#成员命名空间授权)。

## 通过隧道测试服务

`scripts/test-fleet-distribution.py` 的 `--fleet` 接受创建页面中用户输入的服务名称（例如 `qwen3.6-35b-a3b`），也兼容内部 Fleet 资源名。脚本按服务名称精确查找当前命名空间的 Fleet，并始终使用其 `spec.modelName` 发起推理请求；旧对象未设置该字段时回退资源名。同一名称匹配多个 Fleet 时会报错，避免测试错误的服务。

Kubernetes API 隧道通过 `--server` 和 `--tls-server-name` 配置，Cilium 推理入口隧道通过 `--cilium-port` 配置。默认验证至少两个启用成员的 SGLang 请求计数；单成员或非 SGLang 服务加 `--smoke-test` 验证 HTTP 状态和最终文本响应。

遇到 HTTP 200 但没有最终文本时，脚本会打印首条异常响应的 `finish_reason`、token 用量、消息字段与推理内容长度。若 `finish_reason=length` 且输出达到 token 上限，可先用 `--requests 1 --max-tokens 1024 --smoke-test` 复测。非 200 响应会打印鉴权提示及截断后的响应体；脚本不会将推理内容本身计为最终文本。

名称解析回归测试：`python3 -B -m unittest discover -s tests -p 'test_fleet_distribution.py'`。

## 详细设计

见 [聚合列表与快速创建](docs/design.md)。

前端实现与联调使用 [前端接口契约](docs/frontend-api.md)，后端实现使用 [后端实施方案](docs/backend-implementation.md)。
