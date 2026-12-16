# Model Services: Frontend API Contract

The Fleet API is provided by fleetd and accessed through the Console dynamic plugin proxy. Member deployments in quick creation continue to use Swiss.

## 1. Scope and API Entry Points

| Item | Contract |
| --- | --- |
| Plugin pages | `/inference-fleets`; quick creation at `/inference-fleets/new`. |
| Fleet API | The plugin backend's OAPI, with the prefix `/oapis/inference-fleets.modelsphere.dev/v1alpha1`. |
| Swiss API | Access the current Swiss `/api` through `/oapis/swiss.modelsphere.dev/v1alpha1`; the legacy Console `/api/deploy` remains supported. |
| HTTP transport | Use the host's `getBusiness().console.apiFetch` to retain its login and session handling. |
| Requests and responses | JSON; set `Content-Type: application/json` for writes and `Accept: application/json` for reads. |
| Site scope | The plugin uses Console's default Fleet target and its namespace and gateway configuration. It does not offer cluster switching. |
| Namespace source | Read the Fleet namespace from `namespace` in the list response. The deployment namespace for new members has the same name as the Fleet's Kubernetes resource. When recovering an older creation task, retain its saved namespace. |
| Frontend submission scope | POST submits only the Fleet name, public model name, operation ID, and member release references. fleetd resolves Route, hardware, gateway, consumer, and credential references. |

Encode each path parameter separately with `encodeURIComponent` and use `URLSearchParams` for query parameters. The browser must not read backend API keys or construct `X-Remote-*` headers itself.

OAPI collections use resource paths without trailing slashes. The original Fleet API paths remain compatible with deployed frontends. The plugin omits the `target` parameter for Fleet list, detail, creation, and power operations to use the default target. The backend continues to accept explicit target parameters.

The canonical paths use the hyphenated spelling shown below. Previously published OAPI spellings remain available for compatibility.

All paths below are relative to the Fleet OAPI prefix. List and create operations use the Fleet namespace configured for the target. Detail and subresource paths include the namespace.

| Method | Path | Purpose |
| --- | --- | --- |
| GET, POST | `/model-fleets` | List, create |
| GET | `/namespaces/{namespace}/model-fleets/{name}` | Get details |
| POST | `/model-fleet-name-checks` | Validate the service name |
| POST | `/model-fleet-namespace-preparations` | Prepare the member namespace |
| GET | `/fleet-targets` | Query targets and operation capabilities |
| PATCH | `/namespaces/{namespace}/model-fleets/{name}/withdraw` | Withdraw traffic |
| GET, PATCH | `/namespaces/{namespace}/model-fleets/{name}/shutdown` | Query, request shutdown |
| GET, PATCH | `/namespaces/{namespace}/model-fleets/{name}/startup` | Query, request startup |
| GET, DELETE | `/namespaces/{namespace}/model-fleets/{name}/deletion` | Query, request deletion |

`GET /oapis/inference-fleets.modelsphere.dev/v1alpha1/fleet-targets` returns `{defaultTarget, items}`. Each item contains `{id, label, swissPrefix, canDeploy, canShutdown, canDelete, shutdownAvailable}`. These fields describe site configuration; the frontend also uses Console UI permissions to control access to operations. In multi-target mode, use `/api/inference-fleets/targets/{id}/deploy` to access the Swiss API used by the Fleet. A single target uses that site's Console Swiss proxy. The creation wizard omits target selection. When recovering older records, verify that the account, site name, Fleet namespace, and old target ID correspond to the current default target, then remove the old target ID after a match.

### Console API Keys and Access Cleanup During Fleet Deletion

Users select Fleets and change each key's scope on Console's "My API Keys" page. The plugin does not write consumer authorization mappings.

Use the Chart to associate the plugin's `inferenceFleets.consoleAccess.site` with the Console authorization site. Set `target` to select a Fleet target, or omit it to use the default target. To enable deletion, also set `inferenceFleets.consoleAccess.url` to the Console service, and use `cleanupTokenSecret.name` and the optional `key` to reference credentials in fleetd's namespace. Console reads the same dedicated cleanup credential through `router.fleetAccess.cleanupTokenEnv`; Helm's `backendSecrets` can inject the corresponding Secret key into that environment variable.

After passing deletion preflight checks, a managed model pool enters the `cleaning-access` phase. fleetd sends `POST /access/close` to Console with the original Fleet UID, target cluster UID, and a stable Fleet deletion task ID. Once Console confirms cleanup and returns 204, the task continues to shut down the service and delete it. Failed tasks are retained for retry. Direct Kubernetes deletion operates independently of this cleanup.

### Members uninstalled outside the Fleet

The instance list disables uninstall for known Fleet members. The confirmation dialog checks membership again, including on direct links to instance details. If the check is inconclusive, it warns about service interruption and requires a second confirmation. Direct Swiss API calls bypass this UI check.

If Swiss explicitly reports `exists: false` for a member, fleetd can continue deletion without sending another uninstall request. The member must match the creation record, and the managed namespace must retain its original UID, manager label and claim. The worker verifies that the ModelRoute, Deployments and Pods are gone before namespace cleanup. A replacement release or changed ownership blocks deletion. For an operation blocked by an earlier version, select **继续删除** to retry after upgrading fleetd.

### Invocation Examples for the Current User

The detail page and the cURL, Python and Node.js examples use the Higress address published in `ModelFleet.status.endpoint`. This must be an HTTP(S) base URL ending in `/v1` that clients can reach. The plugin hides examples when the address is missing, invalid or withdrawn. The UI distinguishes a missing address from an invalid one. It reminds users to check network access and warns that HTTP sends API keys in cleartext. It never substitutes the Console origin. Playground stays on Console so users can select a saved key without exposing its value to the browser.

Direct clients rely on gateway authorization. Changes to key or account status and model permissions take effect there after reconciliation. Verify that the gateway enforces the intended model scope before exposing it to clients.

When the default target's `consoleAccessSite` is associated with a host that has managed inference enabled, the plugin uses `getInvocation` with the current session to read
`GET /oapis/router.modelsphere.dev/v1alpha1/me/model-access?site={site}&fleetUID={uid}`.
Use `defaultName`, the current user's effective keys for this Fleet as `keys: [{id, name, masked}]`, and the key management entry point `apiKeysPath`. Ignore the Console `baseURL` in this response.
The example's `model` uses only the Fleet's default invocation name, and credentials come from the `MODELSPHERE_API_KEY` environment variable. The UI displays only key names and masks.

If the address is missing or invalid, skip the invocation request but keep the key management link for managed users unless the Fleet is withdrawn.

Even when the key list is empty, display the default invocation name and management entry point so users can create or update keys. Failed reads can be retried. If the host does not provide this capability or the current target has no associated site, the plugin retains its deployment, member, status, and operational features.

## 2. Fleet Data Types

The frontend uses the following response fields. The server may add fields, and the frontend ignores unknown fields. An omitted optional field means unknown or not yet populated; do not replace it with `0`, an empty string, or a successful state.

```ts
export interface FleetMemberInput {
  name: string;
  namespace: string;
  release: string;
}

export interface FleetCreateRequest {
  name: string;
  modelName: string;
  operationId?: string | null; // Optional in the API; null means omitted. The plugin must send a nonempty string.
  members: FleetMemberInput[];
}

export interface FleetCondition {
  type: string; // Currently GatewaySynced, Ready, and PolicyApplied; additional types are allowed.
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
      phase?: string; // Ready, Degraded, NotFound, Disabled; additional phases are allowed.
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
  shutdown?: FleetShutdownOperation; // See the shutdown API for fields.
}

export interface FleetListResponse {
  namespace: string;
  items: FleetView[];
}

export interface ApiErrorBody {
  error: string;
  code?: string;
  member?: string; // Corresponds to members[].name in the request.
}
```

`creation` is a recovery record written by fleetd and projected into the response; it is not part of the native ModelFleet spec/status. A manually created Fleet may omit this field entirely. Display it in the list as usual, but do not automatically claim it as part of the current operation. `creation.request` preserves original field values and member order; do not sort when comparing. API creation without an operationId still returns `creation.request` but omits `creation.operationId`. The plugin must not automatically claim such a Fleet based only on its name or matching members.

## 3. New Fleet APIs

### 3.1 List

```http
GET /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleets
```

Success: `200 OK`, with a `FleetListResponse`. There are no pagination, search, or sort parameters. The frontend searches, sorts, and expands members using the returned data. Even an empty list returns the authoritative namespace:

```json
{
  "namespace": "llm-route",
  "items": []
}
```

The following single-member example can be used for mocks. Route names, UIDs, timestamps, and endpoints are illustrative; use actual response values during integration testing.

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

### 3.2 Details

```http
GET /oapis/inference-fleets.modelsphere.dev/v1alpha1/namespaces/{namespace}/model-fleets/{name}
```

Success: `200 OK`, returning `FleetView` directly, without a `fleet` or `item` wrapper.

If the object does not exist or the namespace is outside the configured site, the response is `404` with `code: FleetNotFound`. Use this result to determine that an object is missing during recovery only after confirming that the request reached the deployed Fleet detail endpoint. A 404 for an unknown path, an HTML response, or a JSON parsing failure must not be treated as an empty list or a missing object.

### 3.3 Create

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

| Field | Submission constraints |
| --- | --- |
| `name` | Fleet name. The initial POST API accepts a DNS label of 1–63 characters: lowercase letters, digits, and hyphens, starting and ending with a letter or digit. When deriving release names, the wizard uses the stricter rule of starting with a letter and allowing at most 50 characters, leaving room for the `-01` suffix. GET continues to support valid manually assigned Fleet names. |
| `modelName` | 1–200 characters, not all whitespace. Submit the original value after user confirmation. The server compares it exactly, without changing case or substituting a name. |
| `operationId` | Optional in the API; `null` is also treated as omitted for compatibility. A string must contain 1–128 characters; an explicit empty string returns 400. The plugin generates and persists a nonempty string before the first Install, then reuses it for retries. A UUID or a random 32-character hexadecimal string is recommended. |
| `members` | 1–32 items, preserving their order at confirmation. |
| `members[].name` | A DNS label of 1–63 characters, unique within this Fleet. Stable identifiers such as `member-01` are recommended. |
| `members[].namespace` | The installed release's namespace, a DNS label of 1–63 characters. This is not the Fleet namespace. |
| `members[].release` | The release name actually installed by Swiss. The wizard uses a DNS label of at most 53 characters starting with a letter, and verifies it against the actual identity returned in the Plan. |

The backend rejects duplicate member names, duplicate `namespace/release` pairs, and duplicate resolved Routes. Each member must have completed installation, and **Swiss `status.model` must exactly match the request's `modelName`**. The Plan's `source.model` is the catalog identity; it must not replace `status.model` when validating publication.

POST accepts only the fields listed above. Unknown fields, including client-specified gateway, hardware, or Route values, return `400 InvalidRequest`. The request body is limited to 1 MiB and must contain exactly one JSON object. The site supplies gateway configuration: the consumer list must be explicitly configured; `[]` allows publication but authorizes no consumers. Missing configuration, an invalid gateway address, or an openresty reference outside the site's scope returns `503 FleetUnavailable`. After validating all members, the backend checks Swiss status again. Changes during this interval return `409 MemberStateConflict`; the frontend must query the actual state again first.

Success: `201 Created`, with `FleetView` directly as the response body and the detail path in `Location`. The `creation` field has this form:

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

`201` means the Fleet object has been created; `status` may still be omitted. The frontend returns to the list and continues querying publication status. A POST with the same name always returns `409`, even when the operationId matches. Query with GET first to verify the creation result.

### 3.4 Shutdown

`PATCH /oapis/inference-fleets.modelsphere.dev/v1alpha1/namespaces/{namespace}/model-fleets/{name}/shutdown` submits the current Fleet's `{uid, generation}` to create an operation or continue a retryable shutdown. Success returns `202` or `200` with a shutdown progress object. GET on the same path queries the current record; `404` means there is currently no progress to display. List and detail responses may also include the progress object in the optional `shutdown` field.

| Field | Frontend handling |
| --- | --- |
| `id`, `fleetUID` | Identify the operation and verify that the progress belongs to the current Fleet. |
| `phase` | Display progress for `pending`, `withdrawing`, `scaling`, and `verifying`. Poll while the progress panel is open, and stop polling at `completed` or `blocked`. |
| `gateway.state` | Display the model service state: pending shutdown for `pending`, closed for `withdrawn`, and awaiting verification for `unknown`. |
| `members[]` | For each member, display its release, phase, failure reason, and the desired replicas, actual Pod count, and terminating Pod count for the inference engine and CART. Display missing counts as awaiting verification, and actual `0` values as zero. |
| `message`, `updatedAt` | Display the server's reason and the latest update time. |

For `blocked`, show that shutdown is incomplete and allow authorized users to continue. The frontend requests continuation through the same shutdown API, and progress is persisted on the server. When the page opens, reload progress for the target cluster.

## 4. List and member display rules

| UI content | Data source and rules |
| --- | --- |
| Row key | `metadata.namespace + "/" + metadata.name`. |
| Public model name | Nonempty `spec.modelName`; fall back to `metadata.name` when absent or empty. |
| Hardware and member count | Read hardware from `spec.members`; use the array length for the member count. |
| Ready replicas and concurrency capacity | `status.totalCapacity.readyReplicas/maxConcurrency`. Display `—` when absent and `0` for zero. |
| Member status association | Join spec and status by `name`, never by array index. |
| Desired replicas | `spec.members[].hardware.replicas` is the value declared by the Fleet, not the live scaling target. Display `—` when absent; do not substitute minReplicas or the ready replica count. |
| Effective weight | Display `status.members[].effectiveWeight` as returned. It is a relative weight within a tier; do not append a percent sign. |
| ModelRoute | `backend.modelRouteRef`. Display short names as `namespace/name` using the Fleet namespace; preserve cross-namespace references that already contain `/`. |
| Unified endpoint | Display only the actual `status.endpoint`. Do not construct it from member URLs or append `/v1` again. The expected endpoint in the creation preview may come from the Swiss profile, but must not be treated as the published endpoint. |

Cross-namespace Routes are supported by autoconfig versions with this capability, but must still use the same openresty instance. The backend validates this; the frontend must not reject members solely because their namespaces differ.

Determine publication status in the following order:

1. Check each condition independently against the current `metadata.generation`: use its own `observedGeneration` first, falling back to `status.observedGeneration` only when absent. If both are absent or the selected value does not match, do not treat the condition as current.
2. Current `GatewaySynced=False`: display “Sync failed”. Preserve this error even if the overall observedGeneration is stale and an endpoint already exists. Show reason/message in the details and operation progress views.
3. Current `GatewaySynced` is absent, Unknown, or not yet True: display “Publishing”. Use this branch when the entire status is absent as well.
4. Current `GatewaySynced=True` and `PolicyApplied=False`: display “Policy error”.
5. Current `GatewaySynced=True` and `Ready=True`: display “Ready”; otherwise display “Pending”.

For members, display “Disabled” for `Disabled`, “No route” for `NotFound`, “Not ready” for `Degraded`, and “Ready” for `Ready`; display “Sync pending” when phase is unknown or absent. Do not override a disabled or unknown state based solely on `readyReplicas > 0`.

Status labels must not exceed 5 Chinese characters or 14 English characters, including spaces. English labels follow the host locale; all mappings are defined in `src/statusLabels.ts`.

| Scenario | Chinese / English status labels |
| --- | --- |
| Publication and operation | 发布中 / Publishing; 同步失败 / Sync failed; 服务关闭中 / Disabling; 服务已关闭 / Service off; 流量异常 / Policy error; 已就绪 / Ready; 待就绪 / Pending |
| Shutdown | 关机中 / Stopping; 已关机 / Stopped; 关机受阻 / Stop blocked |
| Startup | 开机中 / Starting; 部分就绪 / Partly ready; 已开机 / Started; 开机受阻 / Start blocked |
| Deletion | 删除中 / Deleting; 已删除 / Deleted; 删除受阻 / Delete blocked |

During startup, Console restores the unified endpoint after the first previously enabled inference instance becomes ready. The remaining instances continue restoring and join automatically when ready. In startup progress, `gatewayPublished` means the gateway has confirmed that the endpoint is restored; display “Endpoint live”. Display “Started” after all members have been restored and the gateway configuration has been confirmed. Stop the animation when blocked; show the error reason in the details or operation progress view.

| Main status | Phases in the description field (Chinese / English) |
| --- | --- |
| Starting | 待开机 / Start queued; 恢复实例中 / Restoring; 服务恢复中 / Enabling |
| Partly ready | 恢复实例中 / Restoring; 入口已恢复 / Endpoint live |
| Stopping | 待关机 / Stop queued; 服务关闭中 / Disabling; 停止实例中 / Stop instances; 核验关机中 / Checking stop |
| Deleting | 删除检查中 / Checking; 清理授权中 / Clearing grants; 服务关闭中 / Disabling; 等待卸载 / Wait to remove; 卸载中 / Uninstalling; 清理服务中 / Cleaning up; 回收空间中 / Reclaiming |

In the list, prioritize deletion progress, then unfinished startup progress, then shutdown progress, before evaluating the current controller status. Once startup completes, the list returns to displaying controller status; “Started” is used in the startup progress window. After deletion completes, the service is removed from the list; “Deleted” remains visible in the deletion progress window.

Inference instance health labels in expanded rows are: Loading, Unknown, Deleting, Missing, Deploy failed, Deploying, Stopped, Not ready, Partly ready, and Healthy.

The recommended refresh interval for the visible list is 5 seconds. On request failure, back off to 15–30 seconds and display the error. Stop timers when the page is hidden or unmounted. Keep manual refresh available and avoid duplicate concurrent queries. Polling only reads state; it must not trigger recreation.

## 5. Permissions and errors

Console checks `backends/inference-fleets` permissions according to the HTTP method. These permissions cover all configured Fleet targets.

| Operation | UI permission | Console permission |
| --- | --- | --- |
| List, details, and progress queries | `inference-fleets.view` | `get` |
| Name checks, namespace preparation, and creation | `inference-fleets.create` | `create` |
| Startup, shutdown, and withdrawal | `inference-fleets.shutdown` | `update` |
| Deletion | `inference-fleets.delete` | `delete` |

When the browser requests Swiss directly, Console checks the corresponding Swiss backend's `get/create` permissions. The Swiss proxy within a Fleet target uses the Fleet backend's `get/create` permissions and exposes only the queries, Plan, Diff, Install, and Apply operations used by Fleet. Swiss and the deployment workflow still check the site's `allowDeploy`. fleetd performs business operations using its own Kubernetes and Swiss service credentials. The frontend must still handle 403 responses from the APIs.

Business errors from Fleet handlers include `code`; errors from Console's shared authentication/authorization middleware and Swiss may contain only `{ "error": "..." }`, so `code` must be optional. The error adapter preserves HTTP status, error, code, and member; business logic must not branch on English messages.

```json
{
  "error": "member member-02 serves qwen-other, expected qwen3-8b",
  "code": "ModelNameMismatch",
  "member": "member-02"
}
```

| HTTP / code | Frontend handling |
| --- | --- |
| `400 InvalidRequest` | Display the input error; do not retry automatically. |
| `401`, code may be absent | When the Console user session expires, let the host restore login. Preserve the operation record and query actual state first after login. |
| `403 Forbidden` or no code | Display a permission error, preserve the record, and stop write operations. |
| `403 DeploymentDisabled` | Indicate that deployment is disabled for the site. |
| `404 FleetNotFound` | Indicates a missing object only in a Fleet details request. |
| `409 FleetAlreadyExists` | GET the Fleet with the same name. Treat the current operation as completed only if operationId, the original request, and actual references all match. |
| `409 ModelNameConflict` | Indicate that the unified model name is already in use and recheck the input. |
| `409 MemberNotReady` | Query the member's status. Wait if it is deploying; enter recovery if it has failed. |
| `409 MemberRoutePending` | Preserve installed members and continue querying the Route; retry Fleet POST when it is ready. |
| `409 MemberStateConflict` | Verify ownership or deployment state; do not overwrite existing objects. |
| `422 ModelNameMismatch/GatewayMismatch/AmbiguousModelRoute/HardwareUnresolved` | Identify the member and display the reason; recheck after correction. |
| `502 UpstreamError/ClusterAccessDenied` | The upstream is unreachable or the Console ServiceAccount lacks permissions. Do not display this as an empty list or an uncreated member. |
| `503 FleetUnavailable` | Site configuration, connectivity, or CRDs are unavailable. Indicate that the feature is temporarily unavailable. |
| `500 InternalError`, other errors, or non-JSON responses | Display the failure and preserve the record. If the outcome of a write request is unknown, query actual state first. |

## 6. Swiss APIs reused by quick creation

The following summarizes the existing APIs. All use the `swissPrefix` returned by target discovery. For complete definitions, see [Swiss OpenAPI](/Users/cattan/Documents/git_repos/modelsphere/swiss/docs/openapi.yaml:739) and the [existing frontend API](/Users/cattan/Documents/git_repos/modelsphere/console/web/src/modules/swiss/lib/api.ts:1051).

| Method and relative path | Response or request used by the frontend |
| --- | --- |
| `GET /cluster?catalogRefs=false` | `name`, `namespace?`, `allowDeploy`, `catalogs?`, `llmservice?`, `clusterUID?`. Read catalog configuration without fetching catalog indexes. With multiple targets, Console uses the Swiss instance paired with the target's Kubernetes connection in the configuration. When Swiss provides `clusterUID`, Console rejects requests with a mismatched identity. |
| `GET /profile` | `{profile?, error?, ...}`. An HTTP 200 response can contain an error without a profile; check for this. |
| `GET /catalog?catalog=...` | `{name, ref, schema, models, ...}`. Initially read only the current catalog, load others on demand when switching, and reuse successful results within the wizard. |
| `GET /deployments?catalogRefs=false` | Use the paginated deployment list to locate members, skipping catalog ref drift comparisons. |
| `GET /catalog/{model}?catalog=...&variant=...&version=...` | Recipe details, including `variant`, `schema`, and `localPath` resolved for the current site. The wizard prefills the weights directory with `localPath`; the member Plan determines the effective value. |
| `GET /nodes` | Read `{cluster?, nodes, usageError?, ...}` from the current Swiss instance; when `cluster` is present, verify it against the selected cluster. Basic fields are `GPUProduct/GPUResource/GPUs/Ready/Schedulable`; usage fields are `gpusUsed/gpusFree`. Missing usage values must not be treated as 0. |
| `POST /plans` | Send a PlanRequest; a 200 response returns the Plan directly. Save the complete request and response. |
| `POST /diff` | `{planHash}` → 200 `{planHash, changed, output, revision, exists}`. |
| `POST /install` | `{planHash, note, applyWith}` → 200 `{planHash, release, revision, output, status, statusError?}`. |
| `POST /apply` | Use `{planHash, note, applyWith, expectRevision}` to recover a failed member; the success response is the same as Install. |
| `GET /releases/{namespace}/{release}/status` | `exists, backend?, revision, helmStatus?, planStatus?, llmservice?, model?, route?, uid?, external?, editedInPlace?`. |
| `GET /releases/{namespace}/{release}/plan` | The current Plan, returned directly as an object. |
| `GET /releases/{namespace}/{release}/objects` | `{objects:[{ref, live?, missing?, error?}]}`; ref contains apiVersion, kind, namespace, and name. |
| `GET /releases/{namespace}/{release}/revisions` | `{release, namespace, revisions:[...]}`. |
| `GET /releases/{namespace}/{release}/revisions/{revision}/plan` | The Plan for the specified revision. |
| `GET /runs?namespace=...&release=...` | `{runs, hasStore}`; each run includes action, planHash, note, revision, error, startedAt, endedAt, and other fields. |

The quick creation PlanRequest uses these existing fields:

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

Choose a compatible recipe independently for each GPU group. Set `gpuProducts` to only that group's products, and use the member's individual release name as `serviceId`. Convert GPU counts into complete inference instances according to the recipe topology. For multi-node recipes, also check how GPUs are distributed across nodes; dividing the total GPU count is insufficient. For a fixed instance count, set `replicaCount` and disable the scaler; for an elastic range, use the existing `scaler.enabled/minReplicas/maxReplicas` fields. Enable `modelRoute.enabled`. The deployment capabilities ultimately available are those accepted by Swiss Plan/Diff.

Use the selected catalog model ID in `model` to look up the recipe, and set `overrides.model.name` to the Fleet's public model name entered by the user. Every new member of the same Fleet uses this override.

After receiving the Plan, verify the actual `release.name/namespace`, recipe version, inference instance range, warnings, and model name before running Diff. Read the model name from `model.name` in the merged Plan, falling back to `source.model` if absent, and compare it exactly with the user-confirmed modelName. Merging follows Swiss layer order and override semantics. Query the actual `status.model` again before publishing. `/probe` does not replace this requirement.

`applyWith` is `helm` or `llmsvc`; determine it during preview based on site capabilities and the recipe, and save it. Do not switch backends during subsequent recovery. When recovering an existing release, use its actual backend. Set `expectRevision` to the value returned by the current Diff. After a 409, reread the state and run Diff again; do not remove this field to bypass the conflict.

## 7. Creation sequence and persistence

```text
GET the Fleet list and save the Fleet namespace
  → Read Swiss catalogs, site configuration, and nodes
  → Plan → Diff for each member
  → Display actual releases / recipe versions / inference instance ranges / diffs
  → Obtain one user confirmation and save the operation record
  → POST /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleet-namespace-preparations with {name, operationId}; record the optional managedNamespaceUID returned
  → Install each member → Query actual status and ModelRoute
  → Once all members are complete, POST the Fleet; include managedNamespaceUID for a managed namespace
  → A 201 response or GET confirms creation by this operation → Return to the list to track publication status
```

Persist the following before sending the first write request, and save it after every state change:

- Operation ID, Console site identity, signed-in user, Fleet namespace, and complete FleetCreateRequest.
- Each member's original PlanRequest, complete confirmed Plan, planHash, Diff contents and revision, applyWith, and inference instance range.
- Each member's phase, whether its request has been submitted, latest error, successful revision, available object UIDs, and actual ModelRoute reference.
- Whether the Fleet POST has been submitted and the Fleet UID returned on success.

Include a consistent, identifiable marker in the Install `note`, such as `inference-fleets:<operationId>:<memberName>`. Do not store login tokens or gateway credentials. After a page refresh, disconnection, or sign-in, query actual state before resuming. Plan changes outside the original confirmation require displaying the Diff again and obtaining confirmation.

## 8. Recovery decisions

| Actual state returned by queries | Next step |
| --- | --- |
| The Fleet exists, and creation.operationId, creation.request, and actual member references all match | The Fleet was created by this operation. Record its UID and return to the list. Any previously saved UID must also match. |
| A Fleet with the same name exists, but the operation record is missing or inconsistent, or the UID has changed | Show a conflict; do not claim or overwrite it. |
| A member is applying, Helm is pending, or the operator is retrying | Wait and refresh status; do not run Install/Apply again. |
| A member is installed, its identity and confirmed Plan match, and its Route exists | Mark it complete; do not reinstall it in subsequent steps. |
| A member is installed but its Route has not been generated | Preserve its installed state and continue querying objects. |
| The actual release has not been created, and the previous installation failed or has not been submitted | Retry Install with the confirmed hash. |
| The Install response was lost, and no actual objects have been found yet | Query status/plan/objects/runs a bounded number of times. Try Install with the original hash only when there is no evidence of an operation in progress; return to querying on a 409. Empty runs alone do not prove that the operation never started. |
| A failed release belonging to this operation remains | Verify identity and Plan, run Diff again, display the recovery action, and run Apply with the new expectRevision after the user chooses to continue. |
| External management, uninstallation in progress, identity changes, or unconfirmed configuration changes are detected | Show a conflict; do not automatically overwrite or uninstall. |
| All members are complete, and only the Fleet POST failed | GET the Fleet first; retry only the Fleet POST once its absence is confirmed. |
| The Fleet was created, and GatewaySynced=False | Show the failure reason in the list and continue reading status; do not reinstall members or create the Fleet again. |

The following existing Swiss semantics must be handled:

- `status.exists=true` may indicate only a Plan record. Use Helm revision/status, planStatus, and LLMService together to determine whether the actual release exists. A 200 response from `/objects` with an empty array is not a query failure; handle each item's `missing/error` as well.
- Swiss installation continues after the browser request disconnects; an HTTP failure does not imply a deployment failure. Even after a successful Install/Apply, query actual status and the Route before publishing the Fleet.
- Autoscaling changes the current hash and note. Verify this operation using the original successful run, original Plan, and object identity, allowing authorized changes to `layers.autoscale` and derived content. Do not replay an old Plan to reset a successful member. If evidence is insufficient, stop automatic recovery and prompt for verification.
- If the Plan store is lost, Install/Apply may return 404 (hash not found) or 503 (no store). This is not FleetNotFound and does not prove that the release is absent. Swiss has no API for uploading an arbitrary complete Plan, and GET for the current Plan does not register its hash again. Run Plan + Diff again using the saved PlanRequest. Reuse the original confirmation only if the hash, recipe identity, and confirmed contents all match; otherwise obtain confirmation again. If the store remains unavailable, retain the record and wait for recovery.
- Without a database, `/runs` returns `{runs:[],hasStore:false}`; do not interpret this as "never executed." Records may be written only when an operation finishes.
- `additionalAnnotations` currently allows only `swiss.modelsphere.dev/inputs`; do not send a custom operationId annotation to Swiss. fleetd saves the Fleet's operationId when creating the Fleet.

References: [Swiss Apply](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/deploy.go:844), [autoscaling](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/autoscale_loop.go:384), and [operation records](/Users/cattan/Documents/git_repos/modelsphere/swiss/internal/server/deploy.go:1216).

## 9. Frontend agent implementation and acceptance checklist

1. `src/api.ts`: use the OAPI paths listed above. Preserve `{namespace, items}` in `listFleets()`. Parse detail and creation responses as unwrapped Fleet objects, retaining metadata, creation, and optional code/member; submit operationId during creation.
2. `src/creation.ts`: save the original PlanRequest and complete Plan; compare operation records, UIDs, member order, and actual Routes during recovery; cover Diff/Apply for failed releases, missing hashes, and autoscaling branches.
3. `src/FleetList.tsx`: show "Publishing" when status is missing; evaluate conditions against the current generation; display Disabled/NotFound correctly and distinguish unknown values from zero.
4. `src/runtime.tsx`, `src/QuickCreate.tsx`: use the authoritative namespace; retain `inference-fleets.view/create` in the UI, while Console validates Fleet API permissions against `backends/inference-fleets`; handle actual 403 responses; retain per-item progress and recovery entry points; return to the list and poll after a 201.
5. Use this document's response format in preview/mock. Cover an empty list, manually created Fleets, missing status, stale generations, a current synchronization failure with an existing endpoint, an effective weight of 0, and an expired user session. Existing compatibility branches for legacy proxy errors may remain, but are not a required part of the contract for this version's new Fleet APIs.
6. Integration-check `llm-route/qwen-trial`: one H800 row, 1 member, 1 ready replica, and concurrency capacity 50; expanding the row shows the actual Route.
7. Validate read-only permissions, missing Fleet and Swiss permissions independently, missing Console SA permissions, same-name conflicts, recovery after the second member fails, lost Install/Fleet responses, retrying the Fleet alone, and recovery of the second member after the first member autoscales.
8. Verify that OAPI collection and detail requests are forwarded directly through the Console dynamic proxy. Acceptance for two hardware types requires two releases, two Routes, one Fleet row, and real inference through the actual status.endpoint using the unified modelName. Completing frontend development does not mean cluster acceptance has passed.

This document and the backend implementation plan jointly define implementation requirements. If the API overview in the original `docs/design.md` or existing mocks differs, use the fields, response envelopes, and recovery rules in this document. Run the plugin's type check and build before delivering changes.

### Member namespace preparation and automatic authorization

`POST /oapis/inference-fleets.modelsphere.dev/v1alpha1/model-fleet-namespace-preparations` (optionally with `?target=<id>`) accepts `{name, operationId}` and returns `{namespace, managedNamespaceUID}` on success. The backend verifies the target Swiss and cluster identities, prepares a namespace with creation ownership, and returns 200 only after using the actual fleetd credentials to confirm access to ModelRoute, Deployment, Pod, and all member permissions declared in the configuration. The frontend installs members only after this succeeds.

If permissions have not taken effect, the controller is unavailable, or manual authorization is missing, return `NamespaceAuthorizationPending`; retry with the original operationId. Do not skip authorization checks because the namespace already exists, and do not change operationId to claim a namespace belonging to another creation operation. The automatic authorization controller handles only namespaces owned by the current plugin instance; migrate existing services only after verifying their creation records and namespace UIDs.
