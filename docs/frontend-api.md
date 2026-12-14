# 模型服务：前端接口契约

Fleet API 由 fleetd 提供，经 Console 动态插件代理访问。快速创建的成员部署依旧调用 Swiss。

## 1. 范围与调用入口

| 项目 | 约定 |
| --- | --- |
| 插件页面 | `/inference-fleets`；快速创建 `/inference-fleets/new`。 |
| Fleet API | 插件后端的 OAPI，前缀为 `/oapis/inference-fleets.modelsphere.dev/v1alpha1`。 |
| Swiss API | 通过 `/oapis/swiss.modelsphere.dev/v1alpha1` 访问当前 Swiss 的 `/api`，兼容旧 Console 的 `/api/deploy`。 |
| HTTP transport | 使用宿主 `getBusiness().console.apiFetch`，沿用登录与会话处理。 |
| 请求与响应 | JSON；写请求设置 `Content-Type: application/json`，读取设置 `Accept: application/json`。 |
| 站点范围 | 插件使用 Console 默认 Fleet 目标及其命名空间、网关配置，不提供集群切换。 |
| 命名空间来源 | Fleet namespace 取列表响应的 `namespace`；新建成员的部署 namespace 与 Fleet 的 Kubernetes 资源名相同。恢复旧创建任务时沿用已保存的 namespace。 |
| 前端提交范围 | POST 只提交 Fleet 名、对外模型名、操作 ID、成员 release 引用。Route、硬件、网关、消费者和凭据引用由 fleetd 解析。 |

所有路径参数分别使用 `encodeURIComponent`，查询参数使用 `URLSearchParams`。浏览器不读取后端 API Key，不自行构造 `X-Remote-*`。

OAPI 集合使用无尾斜杠的资源路径。原 Fleet API 路径继续兼容已部署的前端。插件的 Fleet 列表、详情、创建及电源操作均省略 `target` 参数，使用默认目标。后端仍兼容显式目标参数。

正式路径使用下表的短横线拼法。此前发布的 OAPI 拼法继续作为兼容入口。

以下路径均相对于 Fleet OAPI 前缀。列表与创建使用目标配置的 Fleet 命名空间。详情及子资源在路径中携带命名空间。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET、POST | `/model-fleets` | 列表、创建 |
| GET | `/namespaces/{namespace}/model-fleets/{name}` | 详情 |
| POST | `/model-fleet-name-checks` | 校验服务名 |
| POST | `/model-fleet-namespace-preparations` | 准备成员命名空间 |
| GET | `/fleet-targets` | 查询目标和操作能力 |
| PATCH | `/namespaces/{namespace}/model-fleets/{name}/withdraw` | 撤下流量 |
| GET、PATCH | `/namespaces/{namespace}/model-fleets/{name}/shutdown` | 查询、提交关机 |
| GET、PATCH | `/namespaces/{namespace}/model-fleets/{name}/startup` | 查询、提交开机 |
| GET、DELETE | `/namespaces/{namespace}/model-fleets/{name}/deletion` | 查询、提交删除 |

`GET /oapis/inference-fleets.modelsphere.dev/v1alpha1/fleet-targets` 返回 `{defaultTarget, items}`。每项包含 `{id, label, swissPrefix, canDeploy, canShutdown, canDelete, shutdownAvailable}`。这些字段描述站点配置，前端同时使用 Console 的 UI 权限控制操作入口。多目标模式使用 `/api/inference-fleets/targets/{id}/deploy` 访问 Fleet 使用的 Swiss 接口。单目标使用该站点的 Console Swiss 代理。创建向导省略目标选择。恢复旧记录时校验账号、站点名、Fleet 命名空间及旧目标 ID 是否对应当前默认目标，匹配后移除旧目标 ID。

### Console API Key 与删池清理

用户在 Console 的「我的 API Key」选择 Fleet 并修改各把 Key 的范围。插件不写入消费者的授权映射。

通过 Chart 将插件的 `inferenceFleets.consoleAccess.site` 关联到 Console 授权站点。可用 `target` 指定 Fleet 目标，省略时采用默认目标。启用删除时，另配置 `inferenceFleets.consoleAccess.url` 指向 Console 服务，`cleanupTokenSecret.name` 和可选的 `key` 指向 fleetd 所在命名空间的凭据。Console 通过 `router.fleetAccess.cleanupTokenEnv` 读取相同的清理专用凭据，Helm 的 `backendSecrets` 可将相应 Secret 键注入该环境变量。

受管模型池通过删除预检后进入 `cleaning-access` 阶段。fleetd 向 Console 发出 `POST /access/close`，携带原 Fleet UID、目标集群 UID 和稳定的删池任务 ID。Console 确认清理完成并返回 204 后，任务继续关闭服务和删除。失败保留任务供重试。直接调用 Kubernetes 删除的流程独立于这项清理。

### 本人调用示例

默认目标的 `consoleAccessSite` 关联启用受管推理的宿主后，插件通过 `getInvocation` 使用当前会话读取
`GET /oapis/router.modelsphere.dev/v1alpha1/me/model-access?site={site}&fleetUID={uid}`。
返回 `defaultName`、Console 的公开 `baseURL`、本人对此 Fleet 已生效的 `keys: [{id, name, masked}]` 以及 Key 管理入口 `apiKeysPath`。
示例中的 `model` 只取 Fleet 的默认调用名，凭据使用环境变量 `MODELSPHERE_API_KEY`。界面只展示 Key 名称和掩码。

返回空 Key 列表时仍展示默认调用名与管理入口，方便用户创建或修改 Key。读取失败可重试。宿主未提供此能力或当前目标未关联站点时，插件保留部署、成员、状态及运维功能。

## 2. Fleet 数据类型

以下是前端依赖的响应字段。允许服务端增加字段，前端忽略未知字段；可选字段缺省表示未知或尚未回填，不补成 `0`、空字符串或成功状态。

```ts
export interface FleetMemberInput {
  name: string;
  namespace: string;
  release: string;
}

export interface FleetCreateRequest {
  name: string;
  modelName: string;
  operationId?: string | null; // API 可选，null 视为缺省；插件必须发送非空字符串。
  members: FleetMemberInput[];
}

export interface FleetCondition {
  type: string; // 当前使用 GatewaySynced、Ready、PolicyApplied；允许新增。
  status: "True" | "False" | "Unknown";
  observedGeneration?: number;
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
}

export interface FleetView {
  metadata: {
    name: string;
    namespace: string;
    uid: string;
    generation: number;
    creationTimestamp: string; // RFC3339
  };
  spec: {
    modelName?: string;
    members: Array<{
      name: string;
      hardware: { vendor: string; model: string; replicas?: number };
      disabled?: boolean;
      backend: { modelRouteRef: string };
    }>;
  };
  status?: {
    endpoint?: string;
    observedGeneration?: number;
    conditions?: FleetCondition[];
    totalCapacity?: { readyReplicas?: number; maxConcurrency?: number };
    members?: Array<{
      name: string;
      phase?: string; // Ready、Degraded、NotFound、Disabled；允许新增。
      readyReplicas?: number;
      effectiveWeight?: number;
      maxConcurrency?: number;
      path?: string;
      tier?: number;
    }>;
  };
  creation?: {
    operationId?: string;
    request: Omit<FleetCreateRequest, "operationId">;
  };
  shutdown?: FleetShutdownOperation; // 字段见关机接口。
}

export interface FleetListResponse {
  namespace: string;
  items: FleetView[];
}

export interface ApiErrorBody {
  error: string;
  code?: string;
  member?: string; // 对应请求 members[].name。
}
```

`creation` 是 fleetd 写入并投影返回的恢复记录，不属于 ModelFleet 原生 spec/status。手工创建的 Fleet 可以完全没有该字段；列表照常显示，但不能把它自动认领为本次操作。`creation.request` 保留原始字段值及成员顺序，比较时不排序。不提供 operationId 的 API 创建仍返回 `creation.request`，但省略 `creation.operationId`；插件不能仅凭同名或相同成员自动认领它。

## 3. 新增 Fleet 接口

### 3.1 列表

```http
GET /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleets
```

成功：`200 OK`，响应为 `FleetListResponse`。没有分页、搜索或排序参数，前端在返回数据上搜索、排序和展开成员。空列表也返回权威 namespace：

```json
{
  "namespace": "llm-route",
  "items": []
}
```

下面是供 mock 使用的单成员示例。Route 名、UID、时间和 endpoint 均为示意，联调时读取实际返回值。

```json
{
  "namespace": "llm-route",
  "items": [
    {
      "metadata": {
        "name": "qwen-trial",
        "namespace": "llm-route",
        "uid": "demo-qwen-trial",
        "generation": 1,
        "creationTimestamp": "2026-11-26T00:00:00Z"
      },
      "spec": {
        "modelName": "qwen3-8b",
        "members": [
          {
            "name": "h800",
            "hardware": { "vendor": "nvidia", "model": "H800", "replicas": 1 },
            "backend": { "modelRouteRef": "qwen-trial-route" }
          }
        ]
      },
      "status": {
        "endpoint": "https://inference.example.com/v1",
        "observedGeneration": 1,
        "conditions": [
          { "type": "GatewaySynced", "status": "True", "observedGeneration": 1 },
          { "type": "Ready", "status": "True", "observedGeneration": 1 },
          { "type": "PolicyApplied", "status": "True", "observedGeneration": 1 }
        ],
        "totalCapacity": { "readyReplicas": 1, "maxConcurrency": 50 },
        "members": [
          { "name": "h800", "phase": "Ready", "readyReplicas": 1, "effectiveWeight": 100, "maxConcurrency": 50, "tier": 0 }
        ]
      }
    }
  ]
}
```

### 3.2 详情

```http
GET /oapis/inference-fleets.modelsphere.dev/v1alpha1/namespaces/{namespace}/model-fleets/{name}
```

成功：`200 OK`，直接返回 `FleetView`，没有 `fleet` 或 `item` 包装。

对象不存在，或 namespace 不属于配置站点：`404`、`code: FleetNotFound`。只有确认命中了已上线的 Fleet 详情接口后，才可把这个结果用于“对象缺失”的恢复判断；未知路径的 404、HTML 响应或 JSON 解析失败不能当作空列表或缺失对象。

### 3.3 创建

```http
POST /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleets
Content-Type: application/json
```

```json
{
  "name": "qwen-dual",
  "modelName": "qwen3-8b",
  "operationId": "b72182703d5c4bf18fb9a7599db51d38",
  "members": [
    { "name": "member-01", "namespace": "models", "release": "qwen-dual-01" },
    { "name": "member-02", "namespace": "models", "release": "qwen-dual-02" }
  ]
}
```

| 字段 | 提交约束 |
| --- | --- |
| `name` | Fleet 名。首版 POST 使用 1–63 位 DNS label：小写字母、数字、连字符，首尾为字母或数字。向导派生 release 时采用更严格的“字母开头、最多 50 位”，给 `-01` 后缀保留空间。GET 仍支持读取合法的手工 Fleet 名。 |
| `modelName` | 1–200 个字符，不能全为空白。用户确认后按原值提交，服务端精确比较，不自动改大小写或替换名称。 |
| `operationId` | API 可省略，兼容 `null` 视为省略；字符串为 1–128 个字符，显式空字符串返回 400。插件在首次 Install 前生成并持久保存非空字符串，此后重试使用相同值。推荐 UUID 或 32 位随机十六进制字符串。 |
| `members` | 1–32 项，保留确认时的顺序。 |
| `members[].name` | 1–63 位 DNS label，在本 Fleet 内唯一；建议使用稳定的 `member-01` 等标识。 |
| `members[].namespace` | 已安装 release 的 namespace，1–63 位 DNS label。不是 Fleet namespace。 |
| `members[].release` | Swiss 实际安装的 release 名。向导使用最多 53 位、字母开头的 DNS label，并以 Plan 返回的实际身份核对。 |

后端拒绝重复成员名、重复 `namespace/release` 或重复实际 Route。每个成员必须已安装完成，且 **Swiss `status.model` 与此请求的 `modelName` 精确相等**；Plan 的 `source.model` 是目录身份，不应用它替代 `status.model` 做发布校验。

POST 仅接受上表字段，未知字段（包括自行指定 gateway、硬件或 Route）返回 `400 InvalidRequest`；请求体上限为 1 MiB，且只能包含一个 JSON 对象。网关配置由站点提供：消费者名单必须显式配置，`[]` 可发布但不允许任何消费者；配置缺省、无效 gateway 地址或 openresty 引用不满足站点范围时返回 `503 FleetUnavailable`。各成员完成校验后还会复查 Swiss 状态，期间变更返回 `409 MemberStateConflict`，前端先重新查询实际状态。

成功：`201 Created`，响应体直接为 `FleetView`，`Location` 为详情路径。`creation` 形如：

```json
{
  "operationId": "b72182703d5c4bf18fb9a7599db51d38",
  "request": {
    "name": "qwen-dual",
    "modelName": "qwen3-8b",
    "members": [
      { "name": "member-01", "namespace": "models", "release": "qwen-dual-01" },
      { "name": "member-02", "namespace": "models", "release": "qwen-dual-02" }
    ]
  }
}
```

`201` 表示 Fleet 对象已创建，此时 `status` 可以缺省。前端返回列表并继续查询发布状态。同名 POST 始终 `409`，即使 operationId 相同也不转成成功；先 GET 核对创建结果。

### 3.4 关机

`PATCH /oapis/inference-fleets.modelsphere.dev/v1alpha1/namespaces/{namespace}/model-fleets/{name}/shutdown` 提交当前 Fleet 的 `{uid, generation}`，创建操作或继续可重试的关机。成功返回 `202` 或 `200`，响应为关机进度对象。同路径 GET 查询当前记录，`404` 表示当前没有进度可展示。列表和详情也可以通过可选的 `shutdown` 字段返回进度对象。

| 字段 | 前端处理 |
| --- | --- |
| `id`、`fleetUID` | 识别操作，核对进度属于当前 Fleet。 |
| `phase` | `pending`、`withdrawing`、`scaling`、`verifying` 显示进度。打开进度面板时轮询，`completed` 或 `blocked` 停止轮询。 |
| `gateway.state` | 显示模型服务状态。`pending` 显示「待关闭」，`withdrawn` 显示「已关闭」，`unknown` 显示「待核验」。 |
| `members[]` | 按成员显示 release、阶段、失败原因，以及推理引擎和 CART 的期望副本、实际 Pod 数、退出中的 Pod 数。缺失的计数显示「待核验」，真实的 `0` 显示为零。 |
| `message`、`updatedAt` | 显示服务端原因及最近更新时间。 |

`blocked` 显示「关机未完成」，有权限的用户可以继续关机。前端通过原关机接口请求继续，进度在服务端保存。打开页面时按目标集群重新读取进度。

## 4. 列表与成员显示规则

| UI 内容 | 数据来源与规则 |
| --- | --- |
| 行主键 | `metadata.namespace + "/" + metadata.name`。 |
| 对外模型名 | 非空 `spec.modelName`；缺省或空值回退 `metadata.name`。 |
| 硬件、成员数 | 从 `spec.members` 取 hardware，成员数用数组长度。 |
| 就绪副本、并发容量 | `status.totalCapacity.readyReplicas/maxConcurrency`。缺省显示 `—`，零显示 `0`。 |
| 成员状态关联 | 以 `name` 连接 spec 和 status；不能按数组索引对应。 |
| 期望副本 | `spec.members[].hardware.replicas`，表示 Fleet 声明值；不是实时伸缩目标。缺省显示 `—`，不从 minReplicas 或就绪数补值。 |
| 实际权重 | `status.members[].effectiveWeight`，按原值显示。它是层级内的相对权重，不直接加百分号。 |
| ModelRoute | `backend.modelRouteRef`。短名按 Fleet namespace 展示为 `namespace/name`；已有 `/` 的跨命名空间引用保持原值。 |
| 统一地址 | 只显示实际 `status.endpoint`，不得从成员 URL 拼接，不再重复追加 `/v1`。创建预览中的预期地址可以来自 Swiss profile，但不能充当发布结果。 |

跨命名空间 Route 在具备该能力的 autoconfig 上受支持，仍须接入同一套 openresty。后端负责校验；前端不因 namespace 不同而拒绝成员。

发布状态按以下顺序判定：

1. 每条 condition 独立判断是否对应当前 `metadata.generation`：优先使用其 `observedGeneration`，缺省才回退 `status.observedGeneration`。两者都缺省或不相等，该 condition 不作为当前结论。
2. 当前 `GatewaySynced=False`：显示「同步失败」。即使总体 observedGeneration 仍旧、endpoint 已存在，也保留此错误。reason/message 在详情和操作进度查看。
3. 当前 `GatewaySynced` 缺省、Unknown 或尚未 True：显示「发布中」。整个 status 缺省也走此分支。
4. 当前 `GatewaySynced=True`、`PolicyApplied=False`：显示「流量异常」。
5. 当前 `GatewaySynced=True`、`Ready=True`：显示「已就绪」；其他情况显示「待就绪」。

成员的 `Disabled` 显示「已禁用」，`NotFound` 显示「路由不存在」，`Degraded` 显示「未就绪」，`Ready` 显示「已就绪」；未知或缺省 phase 显示「待同步」。不能仅凭 `readyReplicas > 0` 覆盖停用或未知状态。

状态中文不超过 5 字，英文不超过 14 个字符（含空格）。英文随宿主语言切换，映射统一定义于 `src/statusLabels.ts`。

| 场景 | 中文状态 / 英文状态 |
| --- | --- |
| 发布及运行 | 发布中 / Publishing；同步失败 / Sync failed；服务关闭中 / Disabling；服务已关闭 / Service off；流量异常 / Policy error；已就绪 / Ready；待就绪 / Pending |
| 关机 | 关机中 / Stopping；已关机 / Stopped；关机受阻 / Stop blocked |
| 开机 | 开机中 / Starting；部分就绪 / Partly ready；已开机 / Started；开机受阻 / Start blocked |
| 删除 | 删除中 / Deleting；已删除 / Deleted；删除受阻 / Delete blocked |

开机时，首个原先启用的推理实例就绪后，Console 恢复统一入口。其余实例继续恢复，就绪后自动加入。开机进度的 `gatewayPublished` 表示网关已确认恢复入口，界面显示「入口已恢复」。所有成员恢复并确认网关配置后显示「已开机」。受阻时停止动画，错误原因可在详情或操作进度查看。

| 主状态 | 说明字段中的阶段 |
| --- | --- |
| 开机中 | 待开机 / Start queued；恢复实例中 / Restoring；服务恢复中 / Enabling |
| 部分就绪 | 恢复实例中 / Restoring；入口已恢复 / Endpoint live |
| 关机中 | 待关机 / Stop queued；服务关闭中 / Disabling；停止实例中 / Stop instances；核验关机中 / Checking stop |
| 删除中 | 删除检查中 / Checking；清理授权中 / Clearing grants；服务关闭中 / Disabling；等待卸载 / Wait to remove；卸载中 / Uninstalling；清理服务中 / Cleaning up；回收空间中 / Reclaiming |

列表优先展示删除进度、未完成的开机进度、关机进度，再判断当前控制器状态。开机完成后，列表重新展示控制器状态；「已开机」用于开机进度窗口。删除完成后服务会从列表移除，「已删除」可在删除进度窗口查看。

展开行的推理实例健康状态：读取中 / Loading、状态未知 / Unknown、删除中 / Deleting、实例不存在 / Missing、部署异常 / Deploy failed、部署中 / Deploying、无运行实例 / Stopped、未就绪 / Not ready、部分就绪 / Partly ready、健康 / Healthy。

建议可见列表每 5 秒刷新一次；请求失败退避至 15–30 秒并显示错误，页面隐藏或卸载时停止定时器。保留手动刷新，避免并发重复查询。轮询只是读取，不触发重新创建。

## 5. 权限与错误

Console 按 HTTP 方法检查 `backends/inference-fleets`。权限覆盖配置中的全部 Fleet 目标。

| 操作 | UI 权限 | Console 权限 |
| --- | --- | --- |
| 列表、详情与进度查询 | `inference-fleets.view` | `get` |
| 名称检查、命名空间准备、创建 | `inference-fleets.create` | `create` |
| 开机、关机、撤回 | `inference-fleets.shutdown` | `update` |
| 删除 | `inference-fleets.delete` | `delete` |

浏览器直接请求 Swiss 时，Console 按对应 Swiss backend 的 `get/create` 权限放行。Fleet 的目标内 Swiss 代理使用 Fleet backend 的 `get/create` 权限，仅开放 Fleet 使用的查询、Plan、Diff、Install 和 Apply。站点的 `allowDeploy` 仍由 Swiss 和部署流程检查。fleetd 用自己的 Kubernetes 和 Swiss 服务凭据执行业务操作。前端仍须处理接口返回的 403。

Fleet handler 的业务错误包含 `code`；Console 通用登录/授权中间件和 Swiss 错误可能只有 `{ "error": "..." }`，因此 `code` 必须可选。错误适配器保存 HTTP status、error、code、member；不依赖英文 message 做业务分支。

```json
{
  "error": "member member-02 serves qwen-other, expected qwen3-8b",
  "code": "ModelNameMismatch",
  "member": "member-02"
}
```

| HTTP / code | 前端处理 |
| --- | --- |
| `400 InvalidRequest` | 展示输入错误，不自动重试。 |
| `401`，code 可缺省 | Console 用户会话失效时交给宿主恢复登录，保留操作记录，登录后先查询实际状态。 |
| `403 Forbidden` 或无 code | 提示无权限，保留记录，停止写操作。 |
| `403 DeploymentDisabled` | 提示站点未开放部署。 |
| `404 FleetNotFound` | 仅在 Fleet 详情调用中表示缺失。 |
| `409 FleetAlreadyExists` | GET 同名 Fleet；operationId、原请求及实际引用一致才可视作本次已完成。 |
| `409 ModelNameConflict` | 提示统一模型名被占用，重新检查输入。 |
| `409 MemberNotReady` | 查询对应成员状态；正在部署则等待，失败则进入恢复流程。 |
| `409 MemberRoutePending` | 保留已安装成员，继续查 Route；就绪后重试 Fleet POST。 |
| `409 MemberStateConflict` | 核对归属或部署状态，不覆盖现有对象。 |
| `422 ModelNameMismatch/GatewayMismatch/AmbiguousModelRoute/HardwareUnresolved` | 定位 member 并展示原因，修正后重新检查。 |
| `502 UpstreamError/ClusterAccessDenied` | 上游不可达或 Console ServiceAccount 缺权；不能显示成空列表或成员未创建。 |
| `503 FleetUnavailable` | 站点配置、连接或 CRD 不可用，提示功能暂不可用。 |
| `500 InternalError`、其他错误或非 JSON 响应 | 展示失败并保留记录；写请求的结果未知时先查询实际状态。 |

## 6. 快速创建复用的 Swiss API

以下为现有接口摘要，均使用目标发现返回的 `swissPrefix`。完整定义见 [Swiss OpenAPI](/Users/cattan/Documents/git_repos/modelsphere/swiss/docs/openapi.yaml:739) 和 [现有前端 API](/Users/cattan/Documents/git_repos/modelsphere/console/web/src/modules/swiss/lib/api.ts:1051)。

| 方法与相对路径 | 前端使用的响应或请求 |
| --- | --- |
| `GET /cluster?catalogRefs=false` | `name`、`namespace?`、`allowDeploy`、`catalogs?`、`llmservice?`、`clusterUID?`。只读目录配置，跳过目录索引。多目标时，Console 使用配置中与目标 Kubernetes 连接配对的 Swiss。Swiss 提供 `clusterUID` 时，Console 拒绝不匹配的请求。 |
| `GET /profile` | `{profile?, error?, ...}`。HTTP 200 也可能没有 profile 而带 error，必须检查。 |
| `GET /catalog?catalog=...` | `{name, ref, schema, models, ...}`。第一步只读取当前目录，切换时按需加载，向导内复用成功结果。 |
| `GET /deployments?catalogRefs=false` | 成员定位使用分页部署列表，跳过 catalog ref 漂移比对。 |
| `GET /catalog/{model}?catalog=...&variant=...&version=...` | 配方详情，含 `variant`、`schema`、当前站点解析后的 `localPath` 等。向导用 `localPath` 预填权重目录，实际生效值以成员 Plan 为准。 |
| `GET /nodes` | 读取当前 Swiss 的 `{cluster?, nodes, usageError?, ...}`；有 `cluster` 时核对所选集群。基础字段为 `GPUProduct/GPUResource/GPUs/Ready/Schedulable`，用量字段为 `gpusUsed/gpusFree`。缺省用量不能当 0。 |
| `POST /plans` | 传 PlanRequest，200 直接返回 Plan，保存完整请求和响应。 |
| `POST /diff` | `{planHash}` → 200 `{planHash, changed, output, revision, exists}`。 |
| `POST /install` | `{planHash, note, applyWith}` → 200 `{planHash, release, revision, output, status, statusError?}`。 |
| `POST /apply` | 失败成员恢复用 `{planHash, note, applyWith, expectRevision}`；成功响应同 Install。 |
| `GET /releases/{namespace}/{release}/status` | `exists, backend?, revision, helmStatus?, planStatus?, llmservice?, model?, route?, uid?, external?, editedInPlace?`。 |
| `GET /releases/{namespace}/{release}/plan` | 当前 Plan，直接返回对象。 |
| `GET /releases/{namespace}/{release}/objects` | `{objects:[{ref, live?, missing?, error?}]}`；ref 包含 apiVersion、kind、namespace、name。 |
| `GET /releases/{namespace}/{release}/revisions` | `{release, namespace, revisions:[...]}`。 |
| `GET /releases/{namespace}/{release}/revisions/{revision}/plan` | 指定 revision 的 Plan。 |
| `GET /runs?namespace=...&release=...` | `{runs, hasStore}`；run 包含 action、planHash、note、revision、error、startedAt、endedAt 等。 |

快速创建 PlanRequest 使用这些既有字段：

```ts
interface FleetMemberPlanRequest {
  catalog?: string;
  model: string;
  version?: string;
  variant: string;
  release: string;
  namespace: string;
  serviceId: string;
  localPath?: string;
  gpuProducts: string[];
  gpuResource?: string;
  chartVersion?: string;
  overrides: Record<string, unknown>;
}
```

每组 GPU 独立选兼容配方，`gpuProducts` 只填写该组产品，`serviceId` 使用成员独立 release 名。按配方拓扑把卡数换算成完整推理实例；多节点配方还须检查卡在节点上的分布，不能只用总卡数除法。固定推理实例数写入 `replicaCount` 并关闭 scaler；弹性范围写入已有 `scaler.enabled/minReplicas/maxReplicas`。开启 `modelRoute.enabled`。最终部署能力以 Swiss Plan/Diff 接受的内容为准。

`model` 用所选目录 ID 查找配方，`overrides.model.name` 使用用户填写的 Fleet 对外模型名。同一 Fleet 的每个新成员都使用该覆盖值。

Plan 返回后，核对实际 `release.name/namespace`、配方版本、推理实例范围、警告和模型名，再执行 Diff。模型名按合并 Plan 的 `model.name` 取值，缺省回退 `source.model`，与用户确认的 modelName 精确比较；合并遵循 Swiss layer 顺序和覆盖语义。发布前再次查询实际 `status.model`。`/probe` 不替代此约束。

`applyWith` 为 `helm` 或 `llmsvc`，预览时按站点能力和配方确定并保存；后续恢复不切换后端。已有 release 的恢复使用实际 backend。`expectRevision` 使用本次 Diff 返回值，409 后重新读取和 Diff，不能删除该字段绕过冲突。

## 7. 创建顺序与持久化

```text
GET Fleet 列表，保存 Fleet namespace
  → 读取 Swiss 目录、站点、节点
  → 每个成员 Plan → Diff
  → 展示实际 release / 配方版本 / 推理实例范围 / 差异
  → 用户确认一次，保存操作记录
  → POST /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleet-namespace-preparations，提交 {name, operationId}，记录返回的可选 managedNamespaceUID
  → 逐成员 Install → 查询实际状态与 ModelRoute
  → 全部完成后 POST Fleet，托管命名空间随请求传入 managedNamespaceUID
  → 201 或 GET 确认本次已创建 → 返回列表跟踪发布状态
```

首次写请求发出前持久化以下内容，并在每个状态变化时保存：

- 操作 ID、Console 站点身份、登录用户、Fleet namespace、完整 FleetCreateRequest。
- 每个成员的原 PlanRequest、完整已确认 Plan、planHash、Diff 内容及 revision、applyWith、推理实例范围。
- 每个成员的阶段、是否已提交、最近错误、成功 revision、可取得的对象 UID、实际 ModelRoute 引用。
- Fleet POST 是否已提交及成功返回的 Fleet UID。

Install 的 `note` 统一携带可识别的标记，例如 `inference-fleets:<operationId>:<memberName>`。存储中不包含登录 token 或网关凭据。页面刷新、断线或重新登录后先查询实际状态，再恢复步骤。原始确认之外的计划变化需要重新展示 Diff 并确认。

## 8. 恢复决策

| 查询得到的实际状态 | 下一步 |
| --- | --- |
| Fleet 已存在，creation.operationId、creation.request 和实际成员引用均一致 | 本次 Fleet 已创建，记录 UID 并返回列表。存在已保存 UID 时也必须一致。 |
| Fleet 同名但操作记录缺失、不一致或 UID 已变化 | 显示冲突，不认领、不覆盖。 |
| 成员 applying、Helm pending 或 operator 正在重试 | 等待并刷新状态，不再次 Install/Apply。 |
| 成员已安装、身份及确认计划一致，Route 已存在 | 记为完成；后续流程不重新安装它。 |
| 成员已安装但 Route 尚未生成 | 保留安装完成状态，继续查询 objects。 |
| 实际 release 未创建，且上次安装已失败或尚未提交 | 使用已确认 hash 重试 Install。 |
| Install 响应丢失，暂未发现实际对象 | 有限次数查询 status/plan/objects/runs；无进行中证据后才尝试原 hash 的 Install，409 则回到查询。空 runs 本身不能证明操作未开始。 |
| 留下属于本次操作的失败 release | 核对身份和计划，重新 Diff，展示恢复动作，经用户继续后 Apply，携带新 expectRevision。 |
| 发现外部管理、卸载中、身份变化或未经确认的配置变化 | 提示冲突，不自动覆盖或卸载。 |
| 全部成员完成，只有 Fleet POST 失败 | 先 GET Fleet；确认缺失时只重试 Fleet POST。 |
| Fleet 已创建，GatewaySynced=False | 列表展示失败原因并继续读取状态；不重装成员、不再次创建 Fleet。 |

必须处理的现有 Swiss 语义：

- `status.exists=true` 可能只有 Plan 记录；结合 Helm revision/status、planStatus 和 LLMService 判断真实 release。`/objects` 返回 200 空数组不代表查询失败，逐项的 `missing/error` 也要处理。
- Swiss 的安装在浏览器请求断开后仍会继续；HTTP 失败不等于部署失败。Install/Apply 成功后也查询实际状态和 Route，再发布 Fleet。
- 自动伸缩会修改当前 hash 和 note。用原成功 run、原始计划和对象身份核对本次操作，允许已授权的 `layers.autoscale` 及派生内容变化；不重放旧 Plan 重置已成功成员。缺少足够证据时停止自动恢复，提示核对。
- 计划库丢失时 Install/Apply 可能 404（hash 不存在）或 503（无库）；这不是 FleetNotFound，也不证明 release 缺失。Swiss 没有任意完整 Plan 上传接口，GET 当前 Plan 不会重新登记 hash。使用保存的 PlanRequest 重新 Plan + Diff；仅当 hash、配方身份和确认内容均一致时沿用原确认，否则重新确认。库仍不可用时保留记录等待恢复。
- `/runs` 无数据库时返回 `{runs:[],hasStore:false}`；不要把它当作“从未执行”。记录可能在操作结束才写入。
- `additionalAnnotations` 当前只允许 `swiss.modelsphere.dev/inputs`，不向 Swiss 发送自造 operationId annotation。Fleet 的 operationId 由 fleetd 在创建 Fleet 时保存。

相关依据：[Swiss Apply](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/deploy.go:844)、[自动伸缩](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/autoscale_loop.go:384)、[操作记录](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/deploy.go:1216)。

## 9. 前端 agent 的修改与验收清单

1. `src/api.ts` 使用上表的 OAPI 路径。`listFleets()` 保留 `{namespace, items}`。详情和创建按裸 Fleet 解析，保留 metadata、creation、可选 code/member，创建提交 operationId。
2. `src/creation.ts`：保存原始 PlanRequest 和完整 Plan；恢复比较操作记录、UID、成员顺序及实际 Route；覆盖失败 release 的 Diff/Apply、hash 丢失和自动伸缩分支。
3. `src/FleetList.tsx`：缺失状态显示「发布中」；按当前 generation 判断条件；正确展示 Disabled/NotFound，保留未知与零的区别。
4. `src/runtime.tsx`、`src/QuickCreate.tsx`：使用权威 namespace；UI 保留 `inference-fleets.view/create`，Fleet API 权限由 Console 按 `backends/inference-fleets` 校验；处理真实 403；保留逐项进度和恢复入口；201 后返回列表并轮询。
5. preview/mock 使用本文响应格式，覆盖空列表、手工 Fleet、无 status、旧 generation、当前同步失败但 endpoint 存在、实际权重为 0、用户会话过期。已有旧代理错误兼容分支可以保留，但不作为本版 Fleet 新接口的必需契约。
6. 联调 `llm-route/qwen-trial`：一行 H800、1 成员、1 就绪副本、并发容量 50，展开显示实际 Route。
7. 验收只读权限、Fleet 与 Swiss 分别缺权、Console SA 缺权、同名冲突、第二成员失败恢复、Install/Fleet 响应丢失、Fleet 单独重试，以及第一成员自动伸缩后恢复第二成员。
8. 验证 OAPI 集合和详情请求经 Console 动态代理直接转发。双硬件验收须得到两个 release、两条 Route、一行 Fleet，并通过实际 status.endpoint 使用统一 modelName 完成真实推理；前端开发完成不等于集群验收已通过。

本文与后端实施方案共同约束实现；原 `docs/design.md` 的接口概述和现有 mock 有差异时，以本文的字段、包装和恢复规则为准。修改交付时运行插件类型检查与构建。

### 成员空间准备与自动授权

`POST /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleet-namespace-preparations`（可带 `?target=<id>`）接收 `{name, operationId}`，成功返回 `{namespace, managedNamespaceUID}`。后端核对目标 Swiss 与集群身份、准备带创建归属的 namespace，并用实际 fleetd 凭据确认 ModelRoute、Deployment、Pod 及配置声明的全部成员权限可用后才返回 200。前端随后才安装成员。

权限尚未生效、控制器不可用或手工授权缺失时，返回 `NamespaceAuthorizationPending`；保留原 operationId 重试。不得因空间已经创建就跳过授权检查，也不得换 operationId 认领另一创建操作的空间。自动授权控制器只处理当前插件实例拥有的空间；历史服务需经创建记录与 namespace UID 核验后迁入。
