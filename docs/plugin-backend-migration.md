# ModelFleet 插件后端迁移设计

Fleet API 和后台任务迁入插件的 `fleetd`。Console 通过动态插件代理检查 `backends/inference-fleets` 的权限，再转发用户身份。开关机和撤回使用 PATCH，删除使用 DELETE，创建继续使用 POST。查询沿用 GET。

与 Canary 插件的受信任代理模式一样，Console 校验会话和插件入口权限，然后由 `ReverseProxy` 的 `authProxy` 转发用户及组。Chart 在 fleetd 中启用 `trustConsoleProxy`，使用 ClusterIP 和 NetworkPolicy 限制入站来源，要求同时匹配 Console 的命名空间和 Pod 标签。手工配置 fleetd 时，应先建立同样的网络隔离，再启用该选项。

fleetd 用转发身份在平台作用域的 `IAMRoleBinding` 和 `IAMRole` 中检查对象级 Fleet 权限和目标 Swiss 权限。Chart 为 fleetd ServiceAccount 授予 `list iamrolebindings` 和 `get iamroles`。若配置 `inferenceFleets.rbac.create: false`，这两项权限也由站点维护。Swiss 凭据由插件单独配置。

新建 ModelFleet 时，在 `metadata.annotations["fleet.modelsphere.dev/created-by"]` 写入 Console 确认的用户名。已有资源无需修改 CRD，也无需回填创建人。

后台继续使用现有 ConfigMap 记录、Lease 和 Fleet 注解。迁移旧部署时，使用旧操作命名空间、安装标识及目标 ID，先停止旧 Console worker，再启用 fleetd worker。后端镜像、服务、注册、NetworkPolicy、IAM 和 Kubernetes RBAC 随插件 Chart 发布。Swiss 与 autoconfig 继续承担原有的部署和路由职责。

## 配置与安装

### 部署时自动配置程序身份

每个插件安装使用一个 fleetd ServiceAccount，供该安装管理的成员共用，不为每个模型另建账号。

```text
管理员或 CI 执行 Helm 安装/升级
 -> Chart 创建 ServiceAccount、Role 和 RoleBinding
 -> Deployment.serviceAccountName 引用该 ServiceAccount
 -> Kubernetes 为 Pod 挂载并轮转短期访问凭据
 -> fleetd 使用 InClusterConfig 访问 Kubernetes
```

`templates/service.yaml` 随 release 创建 ServiceAccount，`templates/deployment.yaml` 绑定同一名称；成员权限由 `memberNamespaces` 和操作开关生成。安装命令由有权创建这些 RBAC 对象的部署账号执行，fleetd 运行时使用自己的受限身份，不依赖部署账号的 kubeconfig。默认 `rbac.create: true` 会自动建立绑定；设为 false 时，由站点另行维护授权。

| 运行方式 | 凭据来源 |
| --- | --- |
| Kubernetes 中的 fleetd Pod | Kubernetes 自动注入并轮转的 ServiceAccount 凭据，无需手工签发 Token 或配置 kubeconfig |
| 本机运行的 fleetd | 单独签发短期 ServiceAccount Token，写入仅本机用户可读的 kubeconfig；测试凭据到期后需要重新签发 |

SA 的创建、Pod 绑定和凭据轮转由部署流程处理。默认安装开启创建、开关机、删除和命名空间回收，并部署独立授权控制器。站点可通过 `allowCreate`、`allowShutdown`、`allowDelete` 和 `allowNamespaceCleanup` 按需关闭这些能力。

### 成员命名空间授权

```text
Fleet 创建 namespace，记录插件账号归属与操作 claim
 -> 独立控制器绑定预定义成员权限
 -> fleetd 用实际目标凭据确认全部所需权限可用
 -> Swiss 安装成员 -> 后续开关机、删除与可选回收
```

fleetd 不创建 Role/RoleBinding，也不持有 `bind` 或 `escalate` 权限。授权控制器使用单独的 ServiceAccount，无用户 API；成员 ClusterRole 仅通过各 namespace 内的 RoleBinding 生效，不绑定到全集群。namespace patch/delete 使用按名称限定的独立 ClusterRole，并以 namespace UID 建立 ownerReference。

控制器是受信任的管理组件：Kubernetes RBAC 不能按 namespace 标签限制创建 RoleBinding，因此归属校验由控制器代码执行；其 ServiceAccount 持有绑定固定成员角色，以及管理 namespace 回收授权所需的权限，应与 fleetd 隔离。它不直接读取成员 Secret。不要把控制器凭据交给业务 Pod 或 fleetd。

| 配置 | 行为 |
| --- | --- |
| `inferenceFleets.rbac.autoAuthorizeMembers` | 默认为 true；创建与生命周期操作启用时自动部署授权控制器 |
| `inferenceFleets.rbac.memberNamespaces` | 保留用于历史、共享或外部管理的本地空间；无需每次为新服务修改 |
| `inferenceFleets.rbac.namespaceCleanupResources` | 静态成员角色允许列举的明确 API group/resource 清单 |
| `allowNamespaceCleanup` | 启用空间回收，并在成员空间授予 Lease `get` 和 `delete`。fleetd 先核对 CART Lease 归属，再执行删除和空空间检查 |

创建请求等待实际权限生效，超时返回 `NamespaceAuthorizationPending`，保留同一 operationId 可重试。手工授权模式也会检查 ModelRoute get、Deployment list、Pod list 和声明的成员权限。控制器重启后重新协调，已释放或移除归属标记的空间会撤权；冲突或被修改的授权对象不会被覆盖。namespace 删除后相关动态授权随 ownerReference 回收。

存量独占空间不会仅凭一个管理标签被自动认领。先安装新控制器，再用创建记录核对 UID、claim 与成员路由后迁移：

```sh
python3 scripts/adopt-member-namespace.py qwen-service \
  --fleet-namespace llm-route --owner plugin-namespace/release-fleetd \
  --kubeconfig /path/to/admin.kubeconfig
# 核对 dry-run 结果后，用相同参数加 --apply 写入归属标记。
```

脚本只写带 UID/resourceVersion 前置条件的归属标记，授权仍由控制器建立。共享空间、没有可信创建记录或 namespace 已重建的旧服务，继续用 `memberNamespaces` 显式授权。不要预先创建占位 namespace，创建向导会拒绝已有空间。

额外目标集群需要在该集群部署相同控制器及预定义成员角色，使用该目标 fleetd 凭据的 ServiceAccount 身份，并在 `inferenceFleets.targets[].memberAccess` 配置对应的 `automatic/name/clusterRole/serviceAccount/serviceAccountNamespace/rules/namespaceVerbs`。如果远端使用 Chart 的自动回收权限，同时配置 `listAllNamespaceResources: true`。本地 Chart 不跨集群安装控制器。每个目标会独立校验权限，不能借用默认集群的身份或授权配置。

回收时仅忽略当前安装生成且规则、主体、namespace UID 完全匹配的成员授权对象。额外授权或修改过的对象会保留空间。保留空间释放管理归属后，控制器撤销自动授权。

自动回收使用目标集群的 API discovery。成员角色通过平台管理的 Namespace 内的 RoleBinding 授予所有 namespaced 资源的 `list`，包括安装后新增的 CRD。只有确认空空间才删除 Namespace。检查或授权受阻时，删除任务保留归属并重试，超时后可继续原任务。静态授权仍使用 `namespaceCleanupResources`。fleetd 只按指定名称读取 Fleet namespace 的根证书。

升级前将已有 Fleet 的所有成员 namespace 加入清单（旧对象可能使用共享 namespace）。采用同一 Helm release 升级可自动移除旧的成员集群授权；跨 release 迁移或手工创建的旧 ClusterRoleBinding 需要管理员另行清理。RBAC 授权叠加，保留旧绑定会使新的范围限制失效。

先构建并发布 fleetd 镜像，再将镜像地址写入站点 values。以实际 Console Deployment 标签填写 `console.podLabels`，同命名空间安装时可省略 `console.namespace`。若跨命名空间安装，Console 需要读取插件 Helm release 的权限。fleetd Pod 引用的 Swiss Secret 也须在插件 release 命名空间。

```yaml
image:
  repository: registry.example.com/modelsphere/fleetd
  tag: "0.2.0"
console:
  namespace: console
  podLabels:
    app.kubernetes.io/name: console
    app.kubernetes.io/instance: console
inferenceFleets:
  namespace: llm-route
  swissBackend: swiss
  gateway:
    namespace: higress-system
    authConsumers: [ops]
    upstreamAuthSecretRef: llm-route/openresty-api-keys:keys
operations:
  namespace: console
  owner: console-console
```

示例的 `operations` 值用于接管名为 `console-console` 的旧 Console Deployment 的任务。首次安装可省略此节，使用插件 release 的默认标识。额外集群继续使用 `inferenceFleets.targets`，每个目标指定原有 ID、Fleet 命名空间、Swiss backend 名和 `kubeconfigSecret`，对应的 Swiss URL 和凭据引用加入插件 `backends`。目标集群中的 Kubernetes 权限由各站点配置。

CLI 安装从 `swiss.modelsphere.dev/gateway` capability 获得 Swiss endpoint 和 Secret 引用。已使用同名 CLI release 的站点可执行：

```sh
modelsphere plugin install ./dist/console-inference-fleets-0.2.0.tgz \
  --console-release console --console-namespace console -f fleet-site.yaml
```

如果旧插件使用不同的 Helm release 名，则沿用该 release 执行 Helm upgrade，避免同名 Plugin CR 发生所有权冲突。直接用 Helm 或 Console 内置 Swiss 子 Chart 无法提供 capability 时，在 values 中补充 `swiss.endpoint`、`swiss.apiKeyRef`、`swiss.apiKeyKey`。额外 backend 使用 `backends[].url`（含 `/api`）、`prefix`、`apiKeyRef` 和 `apiKeyKey`。打开生命周期任务的站点需要 Swiss 服务凭据。

| 角色（前缀 `inference-fleets-plugin-`） | `backends/inference-fleets` 权限 | 操作 |
| --- | --- | --- |
| reader | get | 查看 |
| creator | get、create | 创建 Fleet、准备命名空间 |
| operator | get、update | 开机、关机、撤回 |
| deleter | get、delete | 彻底删除 |

Chart 创建角色。管理员将角色绑定给用户或组。保留旧的自定义角色时，只追加对应的 `backends/inference-fleets` 动作，继续保留原有 Fleet 对象和 Swiss 授权范围。Chart 提供的操作角色只授予默认 Swiss backend 的权限，额外集群由站点另行授权。

## 旧任务切换

1. 记录旧 Console 的 Fleet 配置、`POD_NAMESPACE`、`CONSOLE_FLEET_SHUTDOWN_OWNER` 和默认及额外目标 ID，备份 Fleet 操作 ConfigMap。在插件 values 中保留这些任务标识及原目标集群连接。
2. 暂停 Fleet 写入，停止旧 Console worker 并确认旧 Pod 已退出。保持已有 ConfigMap、Lease 和 Fleet 注解。
3. 升级到已释放 Fleet API 路径的 Console，再升级 Fleet 插件和角色绑定。启用所需动作，插件 worker 通过原 Lease 接管原 ConfigMap。若操作仍处于 blocked，维持现有的显式继续流程。
4. 核对同一任务 ID 的进度、创建人注解、各角色能执行的请求，以及普通应用 Pod 无法访问 fleetd。若回退，先停止 fleetd worker，再恢复旧 Console worker。

只读取已有 Fleet 的站点可以先保持写操作关闭。开启命名空间回收前，应审查对应集群范围 RBAC。运行 NetworkPolicy 的网络插件需支持并实际执行入站策略。

### 自动授权集群验收

在已运行授权控制器的测试集群中，准备一份使用实际受限 fleetd kubeconfig、且含对应 `memberAccess` 的配置，再执行：

```sh
FLEET_MEMBER_ACCESS_LIVE_CONFIG=/path/to/fleetd-test.yaml \
  go test ./internal/server -run '^TestLiveAutomaticMemberAuthorization$' -count=1 -v
```

此验收只创建一个唯一命名的空 namespace，验证权限等待、创建重试、实际资源读取和越界拒绝，最后通过 UID 前置条件删除该空间；不会安装模型或使用 GPU。若授权失败导致测试账号无法回收空间，测试会报告准确名称供管理员清理。
