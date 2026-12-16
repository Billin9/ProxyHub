# HTTP 接口约定

本文件约定 HTTP 路径、响应信封、错误格式、请求标识与缓存头。后续任务实现业务接口时沿用；新增接口在 `packages/contracts/src/api.ts` 补充类型与错误码。

## 基础约定

- 管理 API 使用前缀 `/api/*`，请求与响应均为 JSON（UTF-8）。
- 客户端订阅地址（快捷节点订阅、完整配置、配置专属节点订阅、Shadowrocket 单节点链接）由后续链接任务设计独立路径，使用各自独立、可撤销的随机令牌；**不得**与 `/api/*` 混用，不能通过修改查询参数改变地区上限，也不能访问管理接口。本骨架暂未实现订阅地址。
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
- 错误码（`API_ERROR_CODES`）：`INVALID_REQUEST`、`INVALID_REQUEST_ID`、`REQUEST_ID_CONFLICT`、`INVALID_LIMIT`、`UNAUTHORIZED`、`FORBIDDEN`、`CSRF_REJECTED`、`NOT_FOUND`、`RESOURCE_REVOKED`、`DISTRIBUTION_SUSPENDED`、`RATE_LIMITED`、`INTERNAL_ERROR`。后续可按需追加。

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

## 后续接口建议（由对应任务细化，本骨架不实现）

- 管理接口统一放在 `/api/` 下，按资源划分：`/api/sessions`、`/api/password`、`/api/sources`、`/api/tasks`、`/api/results`、`/api/distribution`、`/api/preferences`、`/api/config-subscriptions`、`/api/links` 等；具体路径由后续任务在 `api.ts` 与本文档登记，避免不同工作树冲突。
- 管理写操作校验来源（CSRF/Origin），登录限流返回 `429 RATE_LIMITED`，跨站写入返回 `403 CSRF_REJECTED`。
- 地区上限更新接口若收到的值不满足 `RegionLimit`（0、负数、小数、溢出、空），返回 `400 INVALID_LIMIT`，不改变原值。
- 容量上限（下载体积、条目数、整轮时间等）超限时按设计方案拒收或暂停分发，并在错误码/状态中体现。
