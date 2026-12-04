# ModelFleet 插件后端迁移设计

Fleet API 和后台任务迁入插件的 `fleetd`。Console 通过动态插件代理检查 `backends/inference-fleets` 的权限，再转发用户身份。开关机和撤回使用 PATCH，删除使用 DELETE，创建继续使用 POST。查询沿用 GET。

fleetd 通过 Console 的通用 `POST /api/iam/self-access-review` 检查对象级 Fleet 权限和目标 Swiss 权限。该接口只检查当前会话自身的权限。插件使用转发的会话调用 Console 内网地址，并核对返回的用户名。Swiss 凭据由插件单独配置。插件后端使用 ClusterIP，入站策略同时匹配 Console 的命名空间和 Pod 标签。

新建 ModelFleet 时，在 `metadata.annotations["fleet.modelsphere.dev/created-by"]` 写入 Console 确认的用户名。已有资源无需修改 CRD，也无需回填创建人。

后台继续使用现有 ConfigMap 记录、Lease 和 Fleet 注解。迁移旧部署时，使用旧操作命名空间、安装标识及目标 ID，先停止旧 Console worker，再启用 fleetd worker。后端镜像、服务、注册、NetworkPolicy、IAM 和 Kubernetes RBAC 随插件 Chart 发布。Swiss 与 autoconfig 继续承担原有的部署和路由职责。

## 配置与安装

先构建并发布 fleetd 镜像，再将镜像地址写入站点 values。以实际 Console Service、Service port 和 Deployment 标签填写 `console`，同命名空间安装时可省略 `console.namespace`。若跨命名空间安装，Console 需要读取插件 Helm release 的权限。fleetd Pod 引用的 Swiss Secret 也须在插件 release 命名空间。

```yaml
image:
  repository: registry.example.com/modelsphere/fleetd
  tag: "0.2.0"
console:
  namespace: console
  serviceName: console-console
  servicePort: 8080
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
  rbac:
    allowCreate: true
    allowShutdown: true
    allowDelete: true
    allowNamespaceCleanup: false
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
