# HTTP 接口约定

本文件约定 HTTP 路径、响应信封、错误格式、请求标识与缓存头。后续任务实现业务接口时沿用；新增接口在 `packages/contracts/src/api.ts` 补充类型与错误码。

## 基础约定

- 管理 API 使用前缀 `/api/*`，请求与响应均为 JSON（UTF-8）。
- 客户端订阅地址（快捷节点订阅、完整配置、配置专属节点订阅、Shadowrocket 单节点链接）使用各自独立、可撤销的随机令牌，路径位于管理接口 `/api/*` 之外的 `/sub/*`：`/sub/clash/<token>`（Clash Provider）、`/sub/qx/<token>`（QX Server Remote）、`/sub/config/<token>`（完整配置）、`/sub/provider/<token>`（配置专属节点订阅）、`/sub/rocket/<token>`（Shadowrocket 单节点）。**不得**与 `/api/*` 混用，不能通过修改查询参数改变地区上限，也不能访问管理接口；所有订阅响应（含错误）禁止缓存，令牌不得写入日志。实现见 `apps/server/src/links/`。
- 时间字段统一 ISO 8601 UTC（`Z`）。
- `GET /api/health`、`GET /api/sample` 为骨架公开接口，只返回静态元数据与契约示例，不含真实用户数据或密钥。后续管理接口需要管理员会话；未登录时管理接口返回 `401 UNAUTHORIZED`，页面展示登录页。
- 所有 `/api/*` 响应带 `Cache-Control: no-store`；前端入口 `index.html` 也不缓存；Vite 构建的 `/assets/*` 内容带哈希，可长时间不可变缓存。
- 日志不得包含令牌、完整订阅链接、密码等敏感信息；骨架只记录必要的错误消息与请求标识。

## 响应信封

成功：

```json
{
  "requestId": "6f1c2a0e-6a7d-4a3a-9d9e-2f6f8a1b2c3d",
  "data": { }
}
```

失败：

```json
{
  "requestId": "6f1c2a0e-6a7d-4a3a-9d9e-2f6f8a1b2c3d",
  "error": {
    "code": "INVALID_REQUEST_ID",
    "message": "请求标识无效：Idempotency-Key 需为 UUID"
  }
}
```

- `requestId` 始终存在，并与响应头 `X-Request-Id` 一致。
- 失败时 HTTP 状态码表达语义：`400` 参数/请求标识无效，`401` 未登录，`403` 跨站/权限不足，`404` 不存在，`409` 请求标识冲突，`410` 资源已撤销，`429` 登录限流，`500` 内部错误，`503` 服务暂不可用。
- 错误 `message` 面向用户使用中文；`details` 为可选结构化信息（不得泄露敏感内容）。
- 错误码（`API_ERROR_CODES`）：`INVALID_REQUEST`、`INVALID_REQUEST_ID`、`REQUEST_ID_CONFLICT`、`INVALID_LIMIT`、`UNAUTHORIZED`、`FORBIDDEN`、`CSRF_REJECTED`、`NOT_FOUND`、`RESOURCE_REVOKED`、`DISTRIBUTION_SUSPENDED`、`RATE_LIMITED`、`INTERNAL_ERROR`、`BASE_URL_REQUIRED`、`NODE_NOT_ELIGIBLE`、`SHADOWROCKET_UNSUPPORTED`、`RECOVERY_ISOLATED`。后续可按需追加。

## 请求标识与幂等

- 客户端生成 UUID，放在请求头 `Idempotency-Key`（常量 `REQUEST_ID_HEADER`）。
- 服务端校验该头：存在但非 UUID → `400 INVALID_REQUEST_ID`；未提供时服务端生成 UUID（读请求可用）。
- 写操作（创建配置订阅、撤销等）必须实现第 8 节约定的幂等语义：相同 `(requestId, method, path)` + 相同请求摘要返回首次结果；不同摘要 `409 REQUEST_ID_CONFLICT`；已撤销记录的迟到重试不得重建。骨架已统一解析并回显请求标识，幂等存储由后续任务落地。
- 前端在提交后丢失响应时保留输入，并以同一请求标识重试/核对。

## 现有接口

### `GET /api/health`

健康检查，匿名可访问。

响应 `data`（`HealthData`）：

```json
{
  "service": "proxyhub",
  "status": "ok",
  "version": "0.1.0",
  "contractVersion": "1",
  "time": "2026-12-17T00:00:00.000Z"
}
```

### `GET /api/sample`

示例接口，匿名可访问；返回契约版本、上限约定与分发状态样例（`SampleData`）：

```json
{
  "contractVersion": "1",
  "limits": {
    "presets": [1, 3, 5, 10],
    "default": 5,
    "custom": "positive_safe_integer"
  },
  "shortIdExample": "K7M2QX",
  "distributionExamples": [
    { "key": "unpublished", "label": "未发布", "limit": 5, "selectedCount": 0, "description": "…", "status": { } },
    { "key": "published_empty", "label": "已发布空结果", "limit": 5, "selectedCount": 0, "description": "…", "status": { } },
    { "key": "carried_over", "label": "沿用旧版", "limit": 5, "selectedCount": 4, "description": "…", "status": { } },
    { "key": "suspended", "label": "暂停分发", "limit": 5, "selectedCount": 0, "description": "…", "status": { } },
    { "key": "published", "label": "正常发布", "limit": 5, "selectedCount": 7, "description": "…", "status": { } }
  ]
}
```

`distributionExamples` 的完整 JSON 与 `packages/contracts/src/examples.ts` 中 `PUBLISH_STATE_EXAMPLES` 一致；含义见 [`README.md`](./README.md) 第 5 节。

### 静态资源与回退

- `GET /` 与未匹配的非 `/api/*` GET 请求：返回 `apps/web/dist/index.html`（单页应用回退），带 `Cache-Control: no-store`。
- `/assets/*`：由 `@fastify/static` 提供，带内容哈希，`Cache-Control: public, max-age=31536000, immutable`。
- 未匹配的 `/api` 或 `/api/*`：`404` JSON 错误信封（`NOT_FOUND`）。
- 非 GET/HEAD 的未匹配非 API 路径：`404` JSON 错误信封。
- 前端尚未构建时，`GET /` 返回 `200` 的 HTML 提示页（提示先运行 `pnpm build`），`/api/*` 不受影响。

## 管理认证与会话接口（PH13）

管理员密码由部署者在宿主机通过 Docker 交互命令初始化（`node apps/server/dist/admin-cli.js init`）或重置（`reset`）；**没有默认密码**，未初始化时 `GET /api/session` 返回 `uninitialized`，所有管理操作与登录均被拒绝。

### 接口

| 方法与路径 | 鉴权 | 请求体 | 成功 `data` |
| --- | --- | --- | --- |
| `GET /api/session` | 公开 | 无 | `SessionStatus`（见下） |
| `POST /api/sessions` | 公开（仍需来源校验） | `{ "password": string, "remember": boolean }`（`remember` 可省略，默认 `false`） | `{ "state": "authenticated", "remember": boolean, "expiresAt": ISO8601 }`，并设置会话 Cookie |
| `DELETE /api/sessions/current` | 管理会话 | 无 | `{ "loggedOut": true }`，并清除会话 Cookie；只撤销当前会话 |
| `PUT /api/password` | 管理会话 | `{ "currentPassword": string, "newPassword": string }` | `{ "changed": true, "revokedSessionCount": number }`，并清除 Cookie；撤销全部管理会话 |

路径常量：`ROUTES.session`、`ROUTES.sessions`、`ROUTES.currentSession`、`ROUTES.password`。

`SessionStatus`（契约类型见 `src/auth.ts`）：

```json
{ "state": "uninitialized" }
{ "state": "anonymous", "reason": "initial" }
{ "state": "anonymous", "reason": "expired" }
{ "state": "authenticated", "remember": false, "expiresAt": "2026-12-17T12:00:00.000Z" }
```

- `reason` 取 `initial`（未登录）、`expired`（Cookie 对应会话已过期）；`logged_out`、`password_changed` 供前端在主动退出/改密后本地展示。
- 登录成功：`remember=false` 发放**会话 Cookie**（不带 `Max-Age`/`Expires`，服务端 12 小时后到期）；`remember=true` 从登录起固定保留 **30 天**（`Max-Age=2592000`，不随访问续期；服务端到期时间与登录时间一致，不会超过 30 天）。
- 会话 Cookie 属性固定为 `Path=/; HttpOnly; SameSite=Strict`，`Secure` 随访问 scheme 设置：内置 TLS 或 `https://` 访问基址时带 `Secure`，纯 HTTP 部署不带（否则浏览器不会回传 Cookie）；退出、改密成功时返回 `Max-Age=0` 与过期时间清除 Cookie。
- 密码长度 8–128 个字符（与前端一致）；服务端使用 Argon2id 加盐哈希存储（PHC 格式），数据库只保存会话令牌的 SHA-256 摘要。
- 登录失败限流：默认连续失败 3 次后锁定 30 秒；限流期间即使密码正确也返回 `429 RATE_LIMITED`，带 `Retry-After` 响应头与 `error.details.retryAfterSeconds`，消息为中文提示。成功登录清零该客户端计数；改密或宿主机重置后清除进程内限流状态。
- 错误响应不包含提交的密码、哈希、令牌或 Cookie 值；日志同样不记录密码、令牌与 Cookie（启用 Fastify 日志时对 `req.headers.cookie`、`req.headers.authorization`、`res.headers["set-cookie"]` 做脱敏）。

### 管理接口鉴权与跨站防护

- 公开接口白名单：`GET /api/health`、`GET /api/sample`、`GET /api/session`、`POST /api/sessions`。其余已匹配的 `/api/*` 路由（含后续任务新增的管理接口）统一要求有效管理会话 Cookie；未初始化、缺失、过期、已撤销或无效会话返回 `401 UNAUTHORIZED`，`error.details.reason` 为 `uninitialized` / `missing` / `expired` / `invalid`。
- 服务端**只**从名为 `proxyhub_session` 的 Cookie 读取管理会话令牌；查询参数、`Authorization` 头或其他 Cookie 中的令牌（含订阅令牌）不会被视为管理会话，也不能访问管理接口。订阅地址与令牌不得放在 `/api/*` 下，订阅路由位于 `/sub/*`（`/api/*` 之外），不受管理守卫拦截。
- **管理写入来源校验**：所有非 `GET`/`HEAD`/`OPTIONS` 的 `/api/*` 请求（包括登录、退出、改密及后续管理写接口）必须提供 `Origin`（缺失时回退 `Referer`），且其 origin 与以下之一完全一致：
  - 配置了 `PROXYHUB_PUBLIC_BASE_URL` 时：该访问基址（`http://` 或 `https://`）的 origin；
  - 未配置时：由 `X-Forwarded-Proto`（缺省取请求协议）+ `X-Forwarded-Host`（缺省取 `Host`）推导的同源 origin。
- 缺失 `Origin` 与 `Referer`、`Origin: null`、跨站 origin、`Sec-Fetch-Site: cross-site` 一律返回 `403 CSRF_REJECTED`（消息“请求来源校验失败，已拒绝跨站写入”）。浏览器同源 `fetch` 会自动携带 `Origin`；命令行与自动化测试在写请求中需显式带上匹配的 `Origin` 头。
- 鉴权与跨站检查发生在处理请求体之前；被拒绝的写请求不改变会话、密码或任何业务数据。未匹配的 `/api/*` 路径仍按既有约定返回 `404 NOT_FOUND`（由 SPA 回退/静态通配路由命中的请求不会被误判为管理接口）。

## 任务接口（PH15）

任务接口提供手动全量、单源立即更新（及添加来源触发首轮）与可重复读取的任务状态。所有响应沿用统一信封；读请求可省略 `Idempotency-Key`。

### `POST /api/tasks`

提交手动检测请求，`Idempotency-Key`（缺省由服务端生成 UUID）作为 `TaskRequest.id`：

```json
{ "scope": { "kind": "full" } }
```

或单源（`sourceIds` 必须恰好一个元素）：

```json
{ "scope": { "kind": "sources", "sourceIds": ["<sourceId>"] } }
```

- 成功返回 `202`，`data` 为 `TaskSubmitResult`：`{ request: TaskRequestStatusView, task: TaskStatusView | null, deduplicated: boolean }`。
- 全量请求触发方式为 `manual_full`，单源为 `manual_single`；不改变每日 03:00（UTC+8）自动计划。
- 同请求标识重复提交、同一来源同一 `listVersion` 仍在等待/运行、以及并入已有排队任务时返回 `deduplicated: true`，不新增执行轮次。
- 待执行全量请求覆盖排队中的单源请求：被覆盖请求的 `request.mergedIntoTaskId` 指向全量任务，`mergedIntoFull: true`；全量任务仍等待时 `displayLabel` 为「已并入全量检测」。
- 错误：请求体/范围无效 `400 INVALID_REQUEST`；来源不存在 `404 NOT_FOUND`；来源已停用 `409 INVALID_REQUEST`。

### `GET /api/tasks/current`

返回 `TaskCurrentStatus`：`{ running: TaskStatusView | null, queuedRequests: TaskRequestStatusView[] }`。`running` 为当前检测中任务（检测期间继续分发上一版结果）；`queuedRequests` 含等待中的请求与已并入待执行全量任务的请求。

### `GET /api/tasks`

返回 `TaskListData`：`{ running, queuedRequests, tasks }`；`tasks` 为最近任务状态视图，按请求时间倒序（`TaskStatusView` 内含 `requests`）。

### `GET /api/tasks/:taskId`

返回指定任务的 `TaskStatusView`；不存在 `404 NOT_FOUND`。可反复读取，关闭并重新打开进度仍得到同一任务。

### `GET /api/tasks/requests/:requestId`

返回指定请求的 `TaskRequestStatusView`；不存在 `404 NOT_FOUND`。

### `POST /api/tasks/:taskId/cancel`

取消运行中任务或尚未开始的排队任务，返回 `TaskStatusView`（`endReason: 'cancelled'`、`interrupted: true`）。任务不存在 `404 NOT_FOUND`；已完成任务 `409 INVALID_REQUEST`。被取消任务的迟到回包不会覆盖结论，后续排队任务继续执行。

### 状态视图语义

`TaskStatusView = { task: DetectionTask, statusLabel, interrupted, endReasonLabel, requests }`：

- `statusLabel` 取 `TASK_STATUS_LABELS`：`queued` 等待、`running` 检测中、`completed` 完成。
- `interrupted`：`status === 'completed' && endReason !== 'normal'`；`endReasonLabel` 取 `TASK_END_REASON_LABELS`（`normal` 正常完成、`timeout` 超过整轮时限、`cancelled` 已取消、`engine_exit` 内核异常退出）。
- `TaskRequestStatusView = { request: TaskRequest, taskId, status, statusLabel, displayLabel, mergedIntoFull, interrupted, endReason, endReasonLabel }`；`displayLabel` 在排队且被全量覆盖时为「已并入全量检测」，其余与 `statusLabel` 相同。
- `itemTimeoutMs` 只计单次有效执行时间，等待浏览器槽位时暂停。暂时性未知最多复测一次，最终超时的节点仍为「暂时无法确认」，整轮可为 `normal`。整轮截止 `roundTimeoutMs` 覆盖排队和复测，到期按 `timeout` 中断。
- 管理鉴权：任务路由注册在 `/api/*` 下，由 PH13 统一守卫保护：除公开接口外均要求有效管理会话 Cookie，写请求（提交、取消）还需通过同源来源校验（`Origin`/`Referer`），否则返回 `401 UNAUTHORIZED` / `403 CSRF_REJECTED`。
- 来源模块（PH12）接入：`SourceService` 的 `onDetectionRequest` 可使用 `createSourceDetectionHandler(app.scheduler)`，将来源添加/刷新/换链/重新启用产生的 `SourceDetectionRequest` 提交为单源任务。

## 分发与已发链接管理接口（PH21）

管理端分发接口均位于 `/api/*` 下，由 PH13 统一守卫保护：要求有效管理员会话 Cookie；写操作还必须通过同源来源校验（`Origin`/`Referer`，缺失或跨站返回 `403 CSRF_REJECTED`）。订阅令牌不能作为管理会话或访问这些接口。响应类型定义见 `packages/contracts/src/api.ts`（`IssuedLinkApiView`、`QuickLinkIssueData`、`ShadowrocketExportData`、`RevokeLinkData`）。管理接口响应不包含内部令牌字段（复制地址在 `url` 中）；链接记录与令牌均不得写入日志。

路径常量：`ROUTES.links`（`/api/links`）、`ROUTES.linksQuick`（`/api/links/quick`）、`ROUTES.linksShadowrocket`（`/api/links/shadowrocket`）。

### `POST /api/links/quick`

按客户端与地区上限签发或复用快捷节点订阅地址（Clash Provider / QX Server Remote）：

```json
{ "client": "clash", "regionLimit": 5 }
```

- `client` 必须为 `clash` 或 `qx`；`regionLimit` 可省略，省略时使用已保存的首页地区上限（默认 5）。无效上限返回 `400 INVALID_LIMIT`。
- 相同客户端与地区上限重复调用复用仍有效的地址（`reused: true`）；切换上限不撤销旧地址，`1 → 5 → 1` 再次得到最初地址。撤销后不再复用，重新调用生成新令牌与新短编号。
- 写操作支持 `Idempotency-Key`：相同请求标识与相同 `client`/`regionLimit` 重放返回原记录（`replayed: true`）；不同内容返回 `409 REQUEST_ID_CONFLICT`；撤销后迟到重试返回原记录状态（`link.status: "revoked"`），不重建地址。
- 未配置访问基址（`PROXYHUB_PUBLIC_BASE_URL`）时返回 `503 BASE_URL_REQUIRED`。

成功 `data`（`QuickLinkIssueData`）：

```json
{
  "link": {
    "id": "…", "kind": "quick_provider", "client": "clash",
    "shortId": "K7M2QX", "url": "https://hub.example.com/sub/clash/<token>",
    "createdAt": "2026-12-17T00:00:00.000Z", "revokedAt": null, "revokedReason": null,
    "status": "valid", "valid": true, "regionLimit": 5,
    "configSubscriptionId": null, "sourceId": null, "sourceName": null,
    "nodeKey": null, "nodeName": null, "config": null, "source": null, "node": null
  },
  "url": "https://hub.example.com/sub/clash/<token>",
  "reused": false,
  "replayed": false
}
```

### `POST /api/links/shadowrocket`

按来源与连接身份（`sourceId` + `nodeKey`）签发或复用 Shadowrocket 单节点订阅链接，并返回当前节点的二维码导入数据：

```json
{ "sourceId": "src-jp", "nodeKey": "jp-3" }
```

- 节点必须在当前活动的完整排名中有发布资格、来源已启用且仍在当前清单中，并且可导出到 Shadowrocket；否则不签发链接：来源不存在 `404 NOT_FOUND`，节点无资格/来源停用 `409 NODE_NOT_ELIGIBLE`，小火箭格式不兼容 `409 SHADOWROCKET_UNSUPPORTED`（`error.details.disabledReason` 给出 `code`/`message`/`protocol` 等禁用原因）。
- 同一来源与同一连接身份（`nodeKey` 与显示名无关）在有效期内复用同一地址与短编号；仅改名保持身份，连接参数变化视为新节点。首页地区上限调整不影响单节点链接资格（第 3 名仍可查看、复制与撤销）。
- 撤销、失去资格（含去重胜者 A→B→A）或身份变化后旧地址永久失效，再次需要时必须重新生成。二维码数据 `qrPayload` 是当时的节点分享链接（含节点连接凭据），不包含订阅令牌；设备扫码保存副本后无法远程撤回，撤销链接只停止服务端订阅地址的提供。

成功 `data`（`ShadowrocketExportData`，`link` 结构同上，`kind` 为 `shadowrocket_node`、`client` 为 `shadowrocket`）：

```json
{
  "link": { "…": "…" },
  "url": "https://hub.example.com/sub/rocket/<token>",
  "reused": false,
  "replayed": false,
  "qrAvailable": true,
  "qrPayload": "trojan://…",
  "qrUnavailableReason": null
}
```

### `GET /api/links`

批量查询已签发链接及其当前资格（单次批量判定，不触发检测）：

- 默认仅返回当前仍有效的记录（未撤销、配置未删除、来源启用、节点有资格且未被暂停分发），与首页当前上限无关。
- 查询参数：`kind`（`quick_provider` / `quick_server_remote` / `config_subscription` / `config_provider` / `shadowrocket_node`）、`client`（`clash` / `qx` / `shadowrocket`）、`configSubscriptionId`、`sourceId`、`includeRevoked=true|false`。`includeRevoked=true` 时返回全部记录（含已撤销、已删除、失去资格、暂停分发），以 `valid` 与 `status`（`valid` / `revoked` / `config_deleted` / `source_unavailable` / `node_ineligible` / `suspended`）标明当前状态。
- 响应 `data` 为 `IssuedLinkApiView[]`，按创建时间倒序。`shortId` 仅用于界面区分同名记录，不可用于撤销或查找。

### `POST /api/links/:linkId/revoke`

按链接记录标识（UUID，不是短编号或排名位置）撤销一条已签发链接；请求体可省略或为 `{ "reason": "…" }`，默认原因 `user_revoked`：

```json
{}
```

- 撤销完整配置链接（`config_subscription`）时，同一事务内同时撤销该配置的专属节点地址（`config_provider`）；撤销快捷地址、单节点链接或单独撤销专属节点地址只影响所选记录。撤销后旧令牌与旧地址立即失效，记录保留在历史中，改回首页上限、同名重建或再次入选都不会恢复旧地址。
- 同一记录重复撤销幂等：返回原撤销时间，`revokedLinkIds: []`、`alreadyRevoked: true`。未知记录 `404 NOT_FOUND`。

成功 `data`（`RevokeLinkData`）：

```json
{
  "link": { "…": "…", "status": "revoked", "valid": false, "revokedAt": "2026-12-17T02:00:00.000Z" },
  "revokedLinkIds": ["<linkId>"],
  "alreadyRevoked": false
}
```

### 分发错误映射

`LinkService` 错误转换为统一错误信封：`INVALID_REQUEST`（400）、`INVALID_LIMIT`（400）、`REQUEST_ID_CONFLICT`（409）、`NOT_FOUND`（404）、`RESOURCE_REVOKED`（410）、`NODE_NOT_ELIGIBLE`（409）、`SHADOWROCKET_UNSUPPORTED`（409）、`BASE_URL_REQUIRED`（503）、`DISTRIBUTION_SUSPENDED`（503）、`INTERNAL_ERROR`（500/503）。错误消息与 `details` 不包含令牌、完整订阅地址或节点凭据。

## 模板与命名配置订阅接口（PH22）

管理端模板与命名配置订阅接口均位于 `/api/*` 下，由 PH13 统一守卫保护（管理员会话 Cookie；写操作需通过同源来源校验）。响应类型见 `packages/contracts/src/api.ts`（`ApiTemplateCatalog`、`ApiTemplatePreview`、`ApiConfigTemplateSummary`、`ConfigSubscriptionApiView`、`ConfigSubscriptionMutationData`、`ConfigSubscriptionDeleteData`）。管理响应不包含内部令牌字段，可复制地址在 `subscriptionUrl` / `providerUrl`（及 `links`）中；未配置访问基址时为 `null`。路径常量：`ROUTES.templates`（`/api/templates`）、`ROUTES.templatesPreview`（`/api/templates/preview`）、`ROUTES.configSubscriptions`（`/api/config-subscriptions`）。

上传模板的预览与创建请求体上限为 16 MiB（模板本身仍按 PH08 限制 4 MiB）；模板解析只解析文本，不执行模板脚本、不访问模板中的外部资源。

### `GET /api/templates`

返回按客户端分组的已保存模板目录 `ApiTemplateCatalog`：`{ clash: { templates: ApiStoredTemplate[] }, qx: { templates: ApiStoredTemplate[] } }`。每个客户端内按创建时间倒序（最近保存的在前）；每项含 `templateVersionId`、`filename`、`sha256`、`createdAt` 与脱敏 `preview`。上传模板在创建配置订阅成功时保存为不可变版本并立即出现在对应客户端目录中；同客户端新建订阅可复用该 `templateVersionId`。

### `POST /api/templates/preview`

预览上传文件或已保存模板，不保存上传文件，不访问外部资源：

```json
{ "kind": "stored", "client": "clash", "templateVersionId": "…", "targetId": "daily" }
```

或

```json
{ "kind": "upload", "client": "qx", "filename": "日常使用.conf", "content": "…", "targetId": "line:9" }
```

成功 `data` 为 `ApiTemplatePreview`（脱敏目标标签/行号、脱敏域名、来源数量、BOM 与换行风格、`version` 等；不包含完整 URL、参数、令牌或凭据）。

- 仅一个可替换目标时 `selectionMode: "auto_select"` 且自动选中；多个目标时必须传 `targetId` 才能得到 `selectedTarget`（单选）；省略 `targetId` 时返回全部 `targets` 且 `selectedTargetId` / `selectedTarget` 为 `null`，不自动选中任何项。
- 阻止保存或解析失败返回 `400 INVALID_REQUEST`，`error.details.reason` 取 PH08 错误码（`no_target`、`duplicate_key`、`shared_reference_ambiguity`、`sensitive_headers`、`target_required`、`unknown_target`、`invalid_template`、`invalid_encoding`、`too_large` 等）；错误消息与 `details` 不回显模板 URL、参数或凭据。
- 已保存模板不存在返回 `404 NOT_FOUND`；请求客户端与模板版本客户端不一致返回 `400 INVALID_REQUEST`。未配置访问基址也可预览。

### `POST /api/config-subscriptions`

新建命名配置订阅，并在同一数据库事务内保存（如有）新模板版本、配置记录与两枚互相独立的令牌（完整配置 `config_subscription` + 专属节点 `config_provider`）：

```json
{
  "name": "日常精简版",
  "client": "clash",
  "template": { "kind": "upload", "filename": "日常使用.yaml", "content": "…" },
  "targetId": "primary",
  "regionLimit": 1
}
```

- `name` 去除首尾空格后不得为空，最长 60 个字符，不得含控制字符；否则 `400 INVALID_REQUEST`。
- `regionLimit` 必须为正的安全整数（与首页、快捷地址各自独立保存）；否则 `400 INVALID_LIMIT`。
- `template` 可为 `{ "kind": "stored", "templateVersionId" }` 或 `{ "kind": "upload", "filename", "content" }`。省略 `template` 时按 `client` 复用最近一份未删除配置的模板与替换项；没有配置时复用该客户端最近保存的模板（此时 `targetId` 需可确定）。无可用模板返回 `400 INVALID_REQUEST`（`details.reason: "template_required"`）。
- 模板只有一个目标时可省略 `targetId` 自动选中；多个目标未选返回 `400 INVALID_REQUEST`（`details.reason: "target_required"`）；未知目标 `unknown_target`。上传模板解析失败时阻止保存，不留下模板版本、配置或链接。
- 保存的 `replacements` 至少包含不可变的 `targetId`；模板版本只追加不覆盖，已有配置始终引用原模板版本。
- 写操作按 `(Idempotency-Key, POST, /api/config-subscriptions)` 幂等：相同请求标识与相同内容重试返回同一配置、短编号、两枚令牌与地址（`replayed: true`），不新增记录或模板版本；不同内容返回 `409 REQUEST_ID_CONFLICT`。配置及其链接被删除后，迟到的相同重试返回 `410 RESOURCE_REVOKED`，不重建配置或令牌。
- 未配置访问基址时返回 `503 BASE_URL_REQUIRED`，事务整体回滚（不保存模板版本或配置）。成功返回 `ConfigSubscriptionMutationData`：`{ config: ConfigSubscriptionApiView, replayed: boolean }`。

### `GET /api/config-subscriptions`

返回未删除的命名配置订阅列表，最近创建的在前 (`ConfigSubscriptionApiView[]`)。每项含名称、`shortId`、客户端、`templateVersionId`、不可变模板摘要、`replacements` 与解析出的 `target`（标签、行号、脱敏域名）、`regionLimit`、`subscriptionUrl`、`providerUrl` 与两条 `links` 视图（含当前撤销/暂停状态）。列表不读取首页偏好，也不触发检测。

### `GET /api/config-subscriptions/:configId`

返回单个未删除配置订阅详情（`ConfigSubscriptionApiView`）；不存在或已删除返回 `404 NOT_FOUND`。

### `POST /api/config-subscriptions/:configId/rename`

请求体 `{ "name": string }`。只修改显示名称并更新 `updatedAt`；模板版本、替换项、地区上限、`shortId` 与两个地址（令牌）保持不变。校验规则同创建名称。成功返回 `ConfigSubscriptionMutationData`。不存在 `404 NOT_FOUND`；已删除 `410 RESOURCE_REVOKED`。写操作按 `(Idempotency-Key, POST, /api/config-subscriptions/:configId/rename)` 幂等。

### `DELETE /api/config-subscriptions/:configId`

请求体可省略或为 `{ "reason": "…" }`（默认 `user_deleted`）。在同一事务内将配置标记删除，并撤销该配置的完整配置链接及其专属节点链接；其他配置、快捷地址与小火箭链接不受影响。记录与撤销记录保留。成功返回 `ConfigSubscriptionDeleteData`：

```json
{
  "config": { "…": "…", "deletedAt": "2026-12-17T02:00:00.000Z", "deletedReason": "user_deleted" },
  "revokedLinkIds": ["<config link id>", "<provider link id>"],
  "alreadyDeleted": false,
  "replayed": false
}
```

- 重复删除（新的请求标识）幂等：返回 `alreadyDeleted: true`、`revokedLinkIds: []`，撤销时间不变；已删除后再次使用相同操作标识重放返回首次撤销结果（`replayed: true`）。未知配置 `404 NOT_FOUND`。
- 删除后 `/sub/config/<token>` 与 `/sub/provider/<token>` 均返回 `404`；其他配置的地址继续按各自上限刷新。

### 读取与刷新约定

- 完整配置读取仍为 `GET /sub/config/<token>`，按已保存模板版本只替换选中目标 URL 为该配置专属节点订阅地址，其余字节逐字保留；专属节点刷新为 `GET /sub/provider/<token>`，按该配置绑定的地区上限从当前活动排名取值。
- 两份订阅即使同名同模板也各有独立配置标识、短编号、完整配置地址与专属节点地址；修改首页地区上限、上传更换新模板、重命名或重启均不改变既有配置的模板、上限与地址。新排名发布后，各专属节点地址按各自上限返回新节点，不触发任何检测任务。
- 令牌与资源绑定：完整配置令牌与专属节点令牌不可互换，也不能访问 `/api/*`；查询参数不能改变上限或客户端。

### 配置订阅错误映射

`INVALID_REQUEST`（400，含模板错误 `details.reason`）、`INVALID_LIMIT`（400）、`INVALID_REQUEST_ID`（400）、`NOT_FOUND`（404）、`REQUEST_ID_CONFLICT`（409）、`RESOURCE_REVOKED`（410）、`BASE_URL_REQUIRED`（503）、`INTERNAL_ERROR`（500）。错误消息、`details` 与日志不包含模板原文、模板完整 URL/凭据或订阅令牌。

## 旧备份恢复隔离状态（PH24）

宿主机通过 `PROXYHUB_RECOVERY_ISOLATED=1` 环境变量或 `recovery-cli.js isolate` 使数据卷处于恢复隔离状态（详见 `apps/server/src/recovery/README.md`）。隔离期间**不新增任何 HTTP 恢复接口**，旧管理会话不能确认恢复；所有 HTTP 请求（含 `/api/health`、登录、管理接口、订阅地址、静态页面与未匹配路径）在请求体解析、请求标识校验与管理鉴权之前统一返回：

```json
{
  "requestId": "…",
  "error": { "code": "RECOVERY_ISOLATED", "message": "服务处于恢复隔离状态，暂不对外开放" }
}
```

- HTTP 状态码 `503`；响应带 `Cache-Control: no-store`、`Pragma: no-cache`、`X-Content-Type-Options: nosniff`，不设置 Cookie，不返回任何业务内容、模板、节点或令牌。
- 隔离判断先于 `Idempotency-Key` 校验：即使请求头无效或方法/路径不存在，也返回 `503 RECOVERY_ISOLATED`。
- 隔离解除只能由宿主机交互入口在完成校验的同一写事务内写入；解除后运行中的服务在下一次请求时恢复对外服务（环境变量强制隔离仍需移除变量并重启）。

## 后续接口建议（由对应任务细化，本骨架不实现）

- 管理接口统一放在 `/api/` 下，按资源划分：`/api/sources`、`/api/tasks`、`/api/results`、`/api/distribution`、`/api/preferences`、`/api/config-subscriptions`、`/api/links` 等；具体路径由后续任务在 `api.ts` 与本文档登记，避免不同工作树冲突。新增的匹配 `/api/*` 路由默认受上述管理会话与来源校验保护，无需各自重复实现鉴权。
- 地区上限更新接口若收到的值不满足 `RegionLimit`（0、负数、小数、溢出、空），返回 `400 INVALID_LIMIT`，不改变原值。
- 容量上限（下载体积、条目数、整轮时间等）超限时按设计方案拒收或暂停分发，并在错误码/状态中体现。

## 订阅源管理与首页快照接口（PH23）

管理端来源与首页接口均位于 `/api/*` 下，由 PH13 统一守卫保护（管理员会话 Cookie；写操作需通过同源来源校验）。响应类型定义在 `packages/contracts/src/api.ts`（`ApiSourceItem`、`ApiSourceActionResult`、`ApiSourceImpactPreview`、`ApiChangeLinkPreviewResult`、`ApiHomeSnapshot`、`HomeLimitUpdateData`）。路径常量：`ROUTES.sources`（`/api/sources`）、`ROUTES.homeSnapshot`（`/api/home/snapshot`）、`ROUTES.homeLimit`（`/api/preferences/home-limit`）。

### 订阅源接口

| 方法与路径 | 请求体 | 成功 `data` |
| --- | --- | --- |
| `GET /api/sources` | 无 | `ApiSourceItem[]`：名称、脱敏域名、`nodeCount`、`listVersion`、同步状态/提示、上次成功时间、启用状态与最近单源任务 `updateTask` |
| `POST /api/sources` | `{ "name", "url" }` | `ApiSourceActionResult`：立即拉取并保存清单；首次拉取失败且无缓存时 `ok: false`、来源记录保留为 `failed_no_cache` |
| `PUT /api/sources/:sourceId` | `{ "name", "url" }` | `ApiSourceActionResult`：仅改名保留来源身份、版本与缓存；换链先拉取校验新清单，失败时 `ok: false` 且保留原链接与缓存 |
| `DELETE /api/sources/:sourceId` | 可省略或 `{ "reason" }` | `ApiSourceActionResult`：清除该源缓存并撤下相关发布内容 |
| `POST /api/sources/:sourceId/refresh` | 空对象或 `{}` | `202` + `ApiSourceUpdateTask`：提交单源立即更新任务（任务启动前刷新该源清单，失败保留缓存复测） |
| `GET /api/sources/:sourceId/update-task` | 无 | `ApiSourceUpdateTask | null`：最近一次单源任务状态（等待/检测中/完成、是否并入全量、结果与时间），关闭重开仍可读取 |
| `POST /api/sources/:sourceId/enabled` | `{ "enabled": boolean }` | `ApiSourceActionResult`：停用保留缓存并撤销单节点链接；重新启用先复测再分发 |
| `POST /api/sources/:sourceId/impact-preview` | `{ "action": "disable" | "delete" }` | `ApiSourceImpactPreview`：只读影响范围、受影响已发单节点数与重新生成要求 |
| `POST /api/sources/:sourceId/change-link-preview` | `{ "url" }` | `ApiChangeLinkPreviewResult`：只读验证新链接并返回精确影响预览；失败 `ok: false` 提示未切换 |

- 来源列表中的 `listVersion` 与 `updateTask` 可用于对照清单版本、任务范围与时间；任务状态同时可通过 `/api/tasks*` 反复读取。
- 添加/换链/刷新/重新启用触发的单源任务由调度器执行；全量任务（每日 03:00 UTC+8 或手动）与单源任务启动前逐源刷新清单，单个来源拉取失败不阻止其他来源，失败时保留缓存继续检测。
- 错误映射：`INVALID_REQUEST`（400）、`NOT_FOUND`（404）、`INVALID_REQUEST`（409，来源停用/版本冲突等）、`INTERNAL_ERROR`（500/503）。错误消息不包含订阅链接令牌、完整链接或节点凭据。

### 首页快照与偏好接口

- `GET /api/home/snapshot` 返回 `ApiHomeSnapshot`：只读取最近发布批次、来源、偏好与落选证据，不触发任何拉取或探测，也不按首页上限截断完整排名。包含 `limit`、`state`、`resultTaskId`（当前检测统计所属任务，无结果任务时为 `null`）、`regions`（完整排名与各地区未入选原因）、`stats`（检测总数含延迟预筛未通过的候选，`latencyOverThresholdCount` 单列，Gemini 三类计数只按网页判定与既有静态转换异常口径）、`scope`、`carryOver`、`suspension`、`cacheRetest`、`unpublishedReason`、`publishedAt`。
- `sourceSummaries` 按订阅源列表顺序返回所有已配置来源，含已停用项。`nodeCount` 是当前缓存的节点数。每个来源独立选取清单版本匹配、`status=completed` 且 `endReason=normal` 的任务，按结束时间取最新，同一结束时间按请求时间及任务标识决出先后。`checkedAt` 是该任务的结束时间。暂无匹配任务时为 `null`，结果计数为零。
  - `checkedCount` 是该来源、该版本的本轮候选结果数。每个候选仅计一次，旧分发的沿用或撤回记录须有同轮探测证据才计入。
  - `qualifiedCount` 统计 `published`，已执行出口去重，独立于首页每地区上限。`latencyFailedCount` 统计 `latency_failed`，`latencyOverThresholdCount` 统计 `latency_over_threshold`，`geminiFailedCount` 合计 `web_restricted` 与 `web_unknown`。`otherUnqualifiedCount` 归集其余原因，使各类合计等于 `checkedCount`。
  - `prefilterMaxLatencyMs` 是当前运行配置 `PROXYHUB_PREFILTER_MAX_LATENCY_MS`，默认 1000 毫秒。设置为 0 时关闭预筛，概览的超阈值计数为零，历史超阈值结果归入 `otherUnqualifiedCount`。
- `PUT /api/preferences/home-limit` 请求体 `{ "limit": number }`（兼容 `regionLimit`）；只写首页个人偏好单行，返回 `{ "limit": number }`。非正安全整数返回 `400 INVALID_LIMIT` 且保持原值；不修改配置订阅列表，也不触发检测。
- `stats.probe` 是上述快照对应批次的探测汇总。首次检测全未知或混合落选且未产生批次时，仅展示已正常完成发布处理、来源仍启用且版本匹配的最近任务统计，分发状态仍为 `unpublished`。未检测、旧数据或诊断不完整时省略。它只包含脱敏计数和毫秒数，不包含节点名称、请求标识、IP 或错误原文。
  - `retryCount` 是完整节点复测次数，每个候选最多一次。`retryAccessibleCount` 是复测后网页可访问数，仍需单独核实排名资格。
  - `unknownReasonCounts` 按 `PROBE_UNKNOWN_LABELS` 的键统计最终网页未知原因，合计等于 `webUnknownCount`，零值可省略。转换异常计入未知，协议不兼容单列。排队中断不生成单项超时原因。
  - `averageMs` 含 `queueWaitMs`、`egressBeforeMs`、`webMs`、`egressAfterMs`、`latencyWallMs`、`cleanupMs`、`totalMs`。每项按参与该步骤的候选求平均，先合计候选首测及复测，再四舍五入到毫秒。页面不含排队，清理指释放绑定，总耗时含排队及绑定等开销。`maxQueueWaitMs` 为单候选最长累计排队。没有样本的耗时为 `null`。
- 首页统计与地区未入选明细仅计本轮任务实际探测的候选；沿用旧版或撤回的旧发布节点只计入 `carryOver` / 节点来源标记，不混入本轮检测数。
- 快捷地址、小火箭链接、完整配置与专属节点读取分别使用 PH21 / PH22 接口，不新增检测任务或探测请求。
