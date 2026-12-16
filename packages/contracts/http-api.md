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
- 错误码（`API_ERROR_CODES`）：`INVALID_REQUEST`、`INVALID_REQUEST_ID`、`REQUEST_ID_CONFLICT`、`INVALID_LIMIT`、`UNAUTHORIZED`、`FORBIDDEN`、`CSRF_REJECTED`、`NOT_FOUND`、`RESOURCE_REVOKED`、`DISTRIBUTION_SUSPENDED`、`RATE_LIMITED`、`INTERNAL_ERROR`、`BASE_URL_REQUIRED`、`NODE_NOT_ELIGIBLE`、`SHADOWROCKET_UNSUPPORTED`。后续可按需追加。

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
- 会话 Cookie 属性固定为 `Path=/; HttpOnly; Secure; SameSite=Strict`；退出、改密成功时返回 `Max-Age=0` 与过期时间清除 Cookie。
- 密码长度 8–128 个字符（与前端一致）；服务端使用 Argon2id 加盐哈希存储（PHC 格式），数据库只保存会话令牌的 SHA-256 摘要。
- 登录失败限流：默认连续失败 3 次后锁定 30 秒；限流期间即使密码正确也返回 `429 RATE_LIMITED`，带 `Retry-After` 响应头与 `error.details.retryAfterSeconds`，消息为中文提示。成功登录清零该客户端计数；改密或宿主机重置后清除进程内限流状态。
- 错误响应不包含提交的密码、哈希、令牌或 Cookie 值；日志同样不记录密码、令牌与 Cookie（启用 Fastify 日志时对 `req.headers.cookie`、`req.headers.authorization`、`res.headers["set-cookie"]` 做脱敏）。

### 管理接口鉴权与跨站防护

- 公开接口白名单：`GET /api/health`、`GET /api/sample`、`GET /api/session`、`POST /api/sessions`。其余已匹配的 `/api/*` 路由（含后续任务新增的管理接口）统一要求有效管理会话 Cookie；未初始化、缺失、过期、已撤销或无效会话返回 `401 UNAUTHORIZED`，`error.details.reason` 为 `uninitialized` / `missing` / `expired` / `invalid`。
- 服务端**只**从名为 `proxyhub_session` 的 Cookie 读取管理会话令牌；查询参数、`Authorization` 头或其他 Cookie 中的令牌（含订阅令牌）不会被视为管理会话，也不能访问管理接口。订阅地址与令牌不得放在 `/api/*` 下，订阅路由位于 `/sub/*`（`/api/*` 之外），不受管理守卫拦截。
- **管理写入来源校验**：所有非 `GET`/`HEAD`/`OPTIONS` 的 `/api/*` 请求（包括登录、退出、改密及后续管理写接口）必须提供 `Origin`（缺失时回退 `Referer`），且其 origin 与以下之一完全一致：
  - 配置了 `PROXYHUB_PUBLIC_BASE_URL` 时：该可信基址的 origin；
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
- 单项超时由执行器按 `itemTimeoutMs` 归为该节点「暂时无法确认」，整轮仍可为 `normal`；整轮截止由调度器以 `roundTimeoutMs` 判定为 `timeout` 中断。两者不混用。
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
- 未配置可信 HTTPS 基址（`PROXYHUB_PUBLIC_BASE_URL`）时返回 `503 BASE_URL_REQUIRED`。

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

## 后续接口建议（由对应任务细化，本骨架不实现）

- 管理接口统一放在 `/api/` 下，按资源划分：`/api/sources`、`/api/tasks`、`/api/results`、`/api/distribution`、`/api/preferences`、`/api/config-subscriptions`、`/api/links` 等；具体路径由后续任务在 `api.ts` 与本文档登记，避免不同工作树冲突。新增的匹配 `/api/*` 路由默认受上述管理会话与来源校验保护，无需各自重复实现鉴权。
- 地区上限更新接口若收到的值不满足 `RegionLimit`（0、负数、小数、溢出、空），返回 `400 INVALID_LIMIT`，不改变原值。
- 容量上限（下载体积、条目数、整轮时间等）超限时按设计方案拒收或暂停分发，并在错误码/状态中体现。
