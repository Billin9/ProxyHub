# 独立订阅令牌、权限校验与撤销（PH14 / PH21）

本目录为快捷节点订阅、完整配置、配置专属节点订阅与 Shadowrocket 单节点四类地址提供独立、可撤销的读取权限，并实现令牌签发、有效记录批量查询、订阅读取 HTTP 路由、管理端分发 HTTP 接口（PH21）与供 PH20 使用的资格联动事务撤销接口。实现复用 PH04 的 `issued_links`、`revoked_tokens`、`revocation_records`、`idempotency_records` 与 `config_subscriptions` 数据表，未新增数据库表。

## 地址路径与访问基址

| 类型（`IssuedLinkKind`） | 客户端 | 路径 |
| --- | --- | --- |
| 快捷 Clash Provider（`quick_provider`） | `clash` | `/sub/clash/<token>` |
| 快捷 QX Server Remote（`quick_server_remote`） | `qx` | `/sub/qx/<token>` |
| 完整配置（`config_subscription`） | `clash` / `qx` | `/sub/config/<token>` |
| 配置专属节点订阅（`config_provider`） | `clash` / `qx` | `/sub/provider/<token>` |
| 小火箭单节点（`shadowrocket_node`） | `shadowrocket` | `/sub/rocket/<token>` |

- 订阅路径均位于管理接口 `/api/*` 之外，只接受 `GET`/`HEAD`。
- **令牌**：`generateLinkToken()` 用 32 字节密码学随机数生成 base64url 令牌（43 字符、256 位熵）；短编号 `generateShortId()` 由独立随机数生成（6 位、32 字符集），与令牌无关，不能用于鉴权或查找。
- **访问基址**：复用部署者的 `PROXYHUB_PUBLIC_BASE_URL`（`ENV_KEYS.publicBaseUrl`，`ServerConfig.publicBaseUrl`；PH13 已用于管理写入来源校验）。服务端生成订阅地址时接受 `http://` 与 `https://`（默认 HTTP 部署直接可用；不得含凭据、查询参数、片段或空白；允许路径前缀并规范化末尾斜杠），拒绝其他 scheme。未配置访问基址时服务仍可启动与提供已有订阅读取，但签发/复制地址返回 `BASE_URL_REQUIRED`（HTTP 503）。启用内置 HTTPS（`PROXYHUB_TLS_CERT_PATH`/`PROXYHUB_TLS_KEY_PATH`）时访问基址若配置必须为 `https://`。纯 HTTP 下订阅令牌明文传输，仅建议在受信任内网/私有网络/本机使用。
- 服务端按令牌记录绑定资源、客户端和地区上限；读取路由完全忽略查询参数，修改 `?limit=`、`?client=`、`?token=` 等无法改变输出。生成地址时若基址带路径前缀，路由同时接受保留前缀与反向代理剥离前缀后的路径。
- 生成的地址与令牌不得写入日志。`app.ts` 的请求日志序列化器调用 `redactSensitiveUrl` / `redactSensitiveText`，把订阅路径令牌、`token=` 等查询参数与 `Bearer` 值替换为 `[REDACTED]`；错误处理日志同样脱敏。

## 服务接口（`LinkService`）

`buildApp()` 创建并挂载 `app.linkService`，同时导出 `LinkService` 与 `createLinkService(storage, { baseUrl })` 供测试或其他模块使用。

### 快捷地址

```ts
const result = service.issueQuickLink({ client: 'clash', regionLimit: 5, requestId, idempotency });
// => { link, url, reused, replayed }
```

- 相同客户端与地区上限复用仍有效的地址（`reused: true`）；切换上限不撤销旧地址，例如 1 → 5 → 1 再次得到最初地址。
- Clash 与 QX 独立，不同上限独立；已撤销地址不再复用，重新签发新令牌。
- 传入 `requestId`（UUID）时按 `(requestId, method, path)` 写幂等记录；相同内容重试返回原记录（`replayed: true`），不同内容抛 `REQUEST_ID_CONFLICT`；撤销后迟到重试返回原记录并保留 `revokedAt`，不新建地址。

### 完整配置与配置专属节点（成对签发）

```ts
const pair = service.createConfigSubscriptionWithLinks({
  name, client, templateVersionId, replacements, regionLimit, requestId, idempotency,
});
// => { config, subscriptionLink, providerLink, subscriptionUrl, providerUrl, replayed }
```

- 单个数据库事务内创建配置记录与两枚独立令牌（`config_subscription`、`config_provider`），三者短编号互不相同并与已有记录去重。
- 相同请求标识与内容重试返回同一份记录与令牌；配置删除/链接撤销后迟到重试返回当前记录状态（已标记删除/撤销），不重建配置或令牌。
- 同名同模板新建总是得到新标识、新短编号与新令牌；旧记录与撤销记录保留。
- **完整配置渲染**：`openSubscription('config_subscription', token)` 读取配置模板原始字节，并调用 `options.configRenderer`（`ConfigRenderer`）。未注入时使用内置渲染器：优先按 PH08 模板模块约定读取 `config.replacements.targetId`，调用 `templates.replaceTemplateTarget`（重新解析、仅替换目标 URL 字节并重解析校验）；若替换项未提供 `targetId`，兼容按 `byteSpan: { start, length }`（或顶层 `byteStart`/`byteLength`）直接替换指定字节范围。替换后其余字节（BOM、CRLF、引号、注释、参数等）逐字保留；无法识别目标或替换校验失败时返回 503，不回显原模板。后续配置订阅 HTTP 任务可通过 `configRenderer` 注入其他渲染器，或复用导出的 `replaceBytesAtSpan` / `defaultConfigRenderer`。
- 仅注入 Clash 模板客户端与配置客户端一致时允许创建（不匹配抛 `INVALID_REQUEST`）。

### 小火箭单节点

```ts
const result = service.issueShadowrocketLink({ sourceId, nodeKey, requestId });
```

- `issued_links` 绑定 `source_id` 与 `node_key`（PH06 由来源 ID + 协议/服务器/端口/连接参数生成的稳定摘要，显示名不参与）。仅改名保持身份；连接参数变化形成新节点，旧链接不再有效。
- 签发前核对来源启用、节点在当前完整排名中仍有资格、节点仍在当前来源清单中，并可通过 Shadowrocket 导出；否则抛 `NODE_NOT_ELIGIBLE` / `SHADOWROCKET_UNSUPPORTED`。
- 同一节点仍有有效地址时复用；主动撤销或失去资格后旧链接永久失效，再次签发得到新令牌。仅修改首页地区上限不影响单节点链接。

### 有效记录批量查询

```ts
const valid = service.listValidLinks({ kind?, client?, configSubscriptionId?, sourceId? });
const history = service.listLinks({ ..., includeRevoked: true });
```

- 单次读事务中批量加载来源、配置与活动发布批次；资格依据完整排名（不按首页上限截断），不读取首页偏好，因此与首页显示数量无关。仅从首页隐藏的第 3 名在未撤销前仍为有效记录。
- `valid` 仅包含未撤销、配置未删除、来源启用、节点当前有资格且未被暂停分发的记录；`status` 取 `valid` / `revoked` / `config_deleted` / `source_unavailable` / `node_ineligible` / `suspended`。
- 返回 `url`（未配置基址时为 `null`）、配置/来源/节点上下文与 `nodeName`，供「管理链接」展示客户端、上限、来源、节点名和短编号。
- 失效记录不删除，`listLinks({ includeRevoked: true })` 可查；撤销记录保留在 `revoked_tokens` 与 `revocation_records`。

### 撤销单个链接

```ts
service.revokeLink({ linkId, reason?, revokedAt?, requestId? });
```

- 撤销完整配置链接（`config_subscription`）时同一事务内联动撤销其专属节点订阅链接（存储层 `LinkRepository.revokeIssuedLink` 既有行为）；撤销后配置记录不标记删除。
- 撤销快捷地址、Shadowrocket 单节点链接或单独撤销专属节点链接只影响所选记录；已撤销记录保持原撤销时间，重复调用不产生新撤销记录。
- 保留失效记录并写入 `revoked_tokens`，旧令牌不能重新签发，也不会在重启、同名重建或来源重新启用后复活。

## 订阅读取 HTTP 路由

`registerSubscriptionRoutes(app, service)` 在 `buildApp()` 中注册上述五条路径（带基址路径前缀时同时注册前缀路径）。所有响应（含错误）带 `Cache-Control: no-store`、`Pragma: no-cache`、`X-Content-Type-Options: nosniff`：

- 成功：`200` + 原始订阅内容，`Content-Type` 为 `text/yaml; charset=utf-8`（Clash）或 `text/plain; charset=utf-8`（QX、Shadowrocket）。
- 令牌未知、类型不匹配（跨资源读取）、已撤销、配置已删除、来源停用/缺失、节点失去资格：统一 `404` JSON `{ requestId, error: { code: 'NOT_FOUND', message } }`，不区分原因、不回显令牌，不泄露资源是否存在。
- 暂停分发影响该资源：`503` JSON `error.code = 'DISTRIBUTION_SUSPENDED'`。暂停范围支持 `all`、`resources`（匹配链接 ID 或配置订阅 ID）、`sources`（匹配小火箭来源；聚合链接在活动批次含受影响来源节点时阻断）。当启动核对已将无法核实来源的节点移出活动批次后，聚合链接不包含这些节点，仅单一来源时返回 `200` 空内容，不泄露未核实节点；单节点小火箭链接按来源继续阻断。
- 完整配置模板不可渲染/缺少基址：`503` JSON `error.code = 'INTERNAL_ERROR'`，不回显模板内容。
- 写方法、未知 `/sub/*` 路径返回 `404` JSON，不回落前端页面。
- 订阅路由不设置 Cookie、不读取管理员会话；管理接口必须继续使用管理员会话鉴权，不得把订阅令牌解析结果作为管理鉴权依据。

## 管理端分发 HTTP 接口（PH21）

`registerLinkManagementRoutes(app, linkService)` 在 `buildApp()` 中注册以下接口（均在 `/api/*` 下，受 PH13 管理员会话与同源来源校验保护；契约见 `packages/contracts/http-api.md`「分发与已发链接管理接口（PH21）」）：

| 方法与路径 | 作用 | 响应 `data` |
| --- | --- | --- |
| `POST /api/links/quick` | 按 `{ client, regionLimit? }` 签发/复用快捷地址（省略上限时读取首页偏好） | `QuickLinkIssueData` |
| `POST /api/links/shadowrocket` | 按 `{ sourceId, nodeKey }` 签发/复用单节点链接并返回二维码导入数据 | `ShadowrocketExportData` |
| `GET /api/links` | 批量查询有效链接（`includeRevoked=true` 含失效记录与状态；支持 `kind`/`client`/`configSubscriptionId`/`sourceId` 过滤） | `IssuedLinkApiView[]` |
| `POST /api/links/:linkId/revoke` | 按记录标识撤销链接；完整配置联动撤销专属节点地址 | `RevokeLinkData` |

- 响应中的 `IssuedLinkApiView` 不包含内部令牌字段，复制地址在 `url` 中；短编号只用于展示，撤销接口按记录 UUID 查找，不接受短编号或排名位置。
- 小火箭二维码导入数据 `qrPayload` 为当时节点的分享链接（与 `/sub/rocket/<token>` 返回体解码后的分享链接一致），不含订阅令牌。设备扫码保存后是客户端本地副本，服务端撤销链接只能使订阅地址失效，无法远程撤回已导入的副本。节点不兼容时接口返回 `409 SHADOWROCKET_UNSUPPORTED` 且 `details.disabledReason` 给出原因，不签发链接。
- 快捷/小火箭签发请求支持 `Idempotency-Key`；撤销后迟到重试返回原记录（已撤销状态）而不重建。撤销后重新复制或重新生成会创建新令牌与新短编号。
- 管理接口错误统一映射为 `API_ERROR_CODES`：`INVALID_REQUEST`/`INVALID_LIMIT`（400）、`NOT_FOUND`（404）、`REQUEST_ID_CONFLICT`/`NODE_NOT_ELIGIBLE`/`SHADOWROCKET_UNSUPPORTED`（409）、`RESOURCE_REVOKED`（410）、`BASE_URL_REQUIRED`/`DISTRIBUTION_SUSPENDED`（503）。错误与日志均不包含令牌、完整地址或节点凭据。

## 供 PH20 使用的资格联动事务撤销接口

以下函数必须在调用方已有的 `storage.transaction((tx) => ...)` 写事务内执行；在事务外调用抛 `LinkError('STATE_CONFLICT')`。它们抛出错误时由外层事务整体回滚（包含撤销记录与令牌撤销表）。

```ts
import {
  collectEligibleNodesFromBatch,
  reconcileShadowrocketLinksWithEligibility,
  revokeShadowrocketLinksForNodes,
  revokeShadowrocketLinksForSource,
} from './links/index.ts';

// 发布或回退提交后，在同一写事务内同步撤销失去资格节点的单节点链接
storage.transaction((tx) => {
  const committed = tx.publishing.commitPublishBatch({
    expectedGeneration,
    batch,
  });
  reconcileShadowrocketLinksWithEligibility(tx, {
    eligibleNodes: collectEligibleNodesFromBatch(committed.batch),
    reason: 'eligibility_changed',
    revokedAt,
    requestId,
  });
  return committed;
});

// 来源停用/换链时撤销该来源全部单节点链接
storage.transaction((tx) => {
  tx.sources.setSourceEnabled({ sourceId, enabled: false, updatedAt });
  revokeShadowrocketLinksForSource(tx, { sourceId, reason: 'source_disabled', revokedAt });
});

// 清单替换后撤销已消失/更换连接参数的节点链接
storage.transaction((tx) => {
  tx.sources.replaceSourceList({ sourceId, expectedListVersion, fetchedAt, nodes, newUrl });
  revokeShadowrocketLinksForNodes(tx, { nodes: removedNodeRefs, reason: 'source_changed', revokedAt });
});
```

- 传入的 `eligibleNodes` 应为变更后**完整排名**中的全部合格节点（含沿用旧结果项，不按首页上限截断）；不在集合中的活动 Shadowrocket 链接全部撤销。A→B→A 场景中 A 第 1 轮地址在第 2 轮撤销后，第 3 轮不会复活，必须重新生成新地址。
- 只影响 `shadowrocket_node` 记录，不影响快捷地址、完整配置与专属节点地址（这些地址读取时始终按当前活动批次、来源启用/清单成员资格动态选取，无需在资格变更时撤销令牌）。
- 来源删除可继续使用存储层 `deleteSource`（已在同一事务内撤销绑定该来源的单节点链接）；配置删除使用 `deleteConfigSubscription`（同一事务内标记删除并撤销完整配置与专属节点两枚令牌）。
- 链接撤销失败（例如存储写满）时外层事务回滚，PH20 应按现有发布/暂停机制处理“无法确认撤下结果”，而不是吞掉错误。

## 测试与验证

- `apps/server/test/links.test.ts`：令牌/短编号/基址、快捷地址 1→5→1 复用与幂等、配置成对签发/联动撤销/同名重建、小火箭绑定与改名身份/资格联动/来源停用换链删除、有效记录批量查询、暂停分发、事务回滚原子性、完整配置字节替换、重启恢复。
- `apps/server/test/links-http.test.ts`：四类订阅读取、跨资源 404、查询参数无法越权、缓存头、后台改密不影响订阅、重启与撤销永久生效、基址前缀路由与服务日志脱敏。

```sh
pnpm --filter @proxyhub/server run build
node --test apps/server/test/links.test.ts apps/server/test/links-http.test.ts
```

## 遗留与接续说明

- 管理端分发接口（`/api/links/*`）已由 PH21 实现（见上节）；命名配置订阅管理接口（`/api/templates*`、`/api/config-subscriptions*`）已由 PH22 在 `src/configs/` 实现，复用本模块的 `createConfigSubscriptionWithLinks`、`listLinks` 与 `SENSITIVE_RESPONSE_HEADERS`（`/api/*` 已统一 `Cache-Control: no-store`）。
- 完整配置模板解析与目标字节范围定位由 PH08 `templates` 模块提供；本模块默认渲染器已按 `config.replacements.targetId` 调用 `replaceTemplateTarget`（并保留 `byteSpan` 兼容与 `ConfigRenderer` 注入点），模板/配置 HTTP 路由见 `src/configs/`。
- 旧卷恢复后的全量换发流程已由 PH24 的 `src/recovery/` 实现（见其 README）：先保留并撤销旧记录，再为仍有资格资源签发新令牌；快捷地址按原客户端与地区上限换发，小火箭链接按当前资格换发，既有完整配置成对换发新完整配置与专属节点地址并撤销旧链接，旧令牌保留在 `revoked_tokens` 中。配置订阅视图中优先展示当前未撤销（有效）的完整配置/专属节点链接。
