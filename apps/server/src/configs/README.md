# 模板与命名配置订阅管理接口（PH22）

本目录实现 PH08 模板解析与 PH21 配置成对签发之上的管理 HTTP 接口：上传/复用不可变模板版本、脱敏预览与模板目录，以及命名配置订阅的创建、列表、详情、改名与删除。数据使用 PH04 的 `template_versions`、`config_subscriptions`、`issued_links`、`idempotency_records` 表，未新增数据库表或迁移。HTTP 契约见 `packages/contracts/http-api.md`「模板与命名配置订阅接口（PH22）」。

## 文件

| 文件 | 作用 |
| --- | --- |
| `service.ts` | `ConfigSubscriptionService`：模板目录/预览、配置创建（含上传模板与客户端复用）、列表/详情、改名、删除 |
| `routes.ts` | 注册 `/api/templates`、`/api/templates/preview` 与 `/api/config-subscriptions` 管理路由 |
| `types.ts` | 服务选项与结果类型、上传请求体上限 |

`buildApp()` 创建并挂载 `app.configService`，并注册上述路由；路由均在 `/api/*` 下，由 PH13 守卫统一要求管理员会话与同源写来源校验。

## 行为要点

- **模板版本不可变**：`POST /api/templates/preview` 上传内容只做解析与脱敏预览，不落盘；`POST /api/config-subscriptions` 使用 `template.kind = "upload"` 时，在同一事务内通过 `storage.templates.createTemplateVersion` 追加保存原始字节与配置记录、两枚令牌、幂等记录。任一步失败（含模板写入失败、缺少可信基址、短编号冲突）整体回滚，回滚钩子清理已写出的模板文件。
- **按客户端复用模板**：`GET /api/templates` 按 `clash` / `qx` 分组返回最近的模板版本与脱敏预览；配置列表最近创建在前。创建请求省略 `template` 时，复用该客户端最近一份未删除配置的模板和 `targetId`；若没有配置则使用该客户端最近保存的模板。
- **校验**：名称去首尾空格后非空且最长 60 个字符、不含控制字符；`regionLimit` 为正安全整数；模板文件名去空格后非空且最长 255 个字符；`targetId` 必须存在于模板（单项可省略自动选中，多项必须单选）。校验失败返回统一中文错误；模板错误在 `details.reason` 中给出 PH08 错误码，不回显模板 URL、凭据或原文。
- **保存与幂等**：`createSubscription` 使用 `(requestId, POST, /api/config-subscriptions)` 幂等记录；请求摘要同时覆盖上传模板内容摘要与解析后的 `targetId`，相同请求标识重试返回同一配置、短编号、两枚令牌与地址，且不会重复创建模板版本；不同内容返回 `409 REQUEST_ID_CONFLICT`；删除后迟到重试返回 `410 RESOURCE_REVOKED`，不重建记录或令牌。改名与删除也各自保存幂等记录。
- **完整配置与专属节点**：创建复用 `LinkService.createConfigSubscriptionWithLinks`，在其上传递统一的语义请求摘要（`idempotencyHash`）。配置保存 `replacements: { targetId }`，完整配置渲染按该不可变模板版本替换唯一目标 URL 为专属节点地址；专属节点按配置绑定的 `regionLimit` 从当前活动排名取值。新排名发布后两者即时反映，不触发检测；首页偏好、更换新模板、重命名与重启均不影响既有配置。配置视图优先展示当前未撤销的链接，因此旧备份恢复换发后仍展示新的完整配置与专属节点地址。
- **删除**：`deleteSubscription` 在一个事务内调用 `storage.configs.deleteConfigSubscription`，标记删除并只撤销该配置的完整配置与专属节点两条链接；其他配置、快捷地址、小火箭链接及首页偏好不受影响。
- **脱敏与缓存**：管理响应不包含内部令牌字段（复制地址在 URL 中）；`/api/*` 统一 `Cache-Control: no-store`；日志不输出令牌或模板内容。

## 测试

- `apps/server/test/configs-http.test.ts`：模板目录/脱敏预览/四类阻止保存原因；按客户端复用模板；同名上限 1 与 5 两份配置的短编号与四个地址区分；完整配置逐字保真（Clash/QX、BOM/CRLF）；首页上限 10、更换模板与重启保持原配置；新排名分别刷新专属节点且不增加检测；改名保留地址；删除仅撤销选中配置与专属地址；删除后迟到重试不重建；多标签首页偏好交错、取消/复制重试/同名独立；幂等、并发重复提交、缺少基址原子回滚；参数边界；管理员鉴权、跨站拒绝与令牌隔离。
- `apps/server/test/configs.test.ts`：事务内失败（短编号冲突）整体回滚并清理模板文件；模板写入失败不留下部分记录；相同创建时间下的列表/目录排序。

```sh
pnpm --filter @proxyhub/contracts run build
pnpm --filter @proxyhub/server run build
node --test apps/server/test/configs.test.ts apps/server/test/configs-http.test.ts
```
