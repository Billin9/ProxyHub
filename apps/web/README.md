# @proxyhub/web · 管理页面

响应式单页管理界面：管理员登录与修改密码、订阅源管理、首页/优选节点、链接管理（含小火箭导出二维码）与命名配置订阅。默认使用同源真实 HTTP 接口（`src/api/http.ts`）；查询参数含 `mock` 时切换为离线演示模拟接口。

## 目录与边界

```text
apps/web/src/
├── api/
│   ├── errors.ts        # ApiRequestError（错误码对齐 @proxyhub/contracts 的 API_ERROR_CODES）
│   ├── types.ts         # AuthApi / ProxyHubApi / SessionStatus / 密码长度常量
│   ├── http.ts          # 真实 HTTP 接口实现（/api/* 与 /sub/* 同源访问、错误映射与幂等请求头）
│   ├── mockAuth.ts      # 登录、注销、改密、限流、会话到期的模拟实现
│   ├── mock.ts          # createMockApi：组合认证与三个业务区域的模拟实现
│   └── index.ts         # getDefaultApi()、?mock= 演示场景解析
├── auth/                # AuthGate（会话门禁）、登录页、未初始化/错误页、修改密码弹窗
├── shell/AppShell.tsx   # 登录后的页面框架：页头、主区域、页脚与三个区域弹窗挂载点
├── components/          # Dialog、Menu、LayerStack、FeedbackProvider、CopyButton、PasswordField、LimitMenu、Icons
├── lib/                 # clipboard、UTC+8 时间格式、UUID 请求标识、useMediaQuery
├── regions/             # 三个业务区域的独立接入位置（见下表）
└── styles.css           # 草图视觉语言、响应式断点与可访问样式
```

### 三个业务区域（供 PH16、PH17、PH18 接续）

| 业务区域 | 目录（公共出口 `index.ts`） | 独立组件与 Props | 模拟接口边界 | 当前模拟范围 |
| --- | --- | --- | --- | --- |
| 首页 / 优选节点（PH17） | `src/regions/home/` | `HomeRegion`：`api: HomeApi`、`onOpenSources`、`onLimitChange` | `HomeApi`：`getSnapshot`、`setLimit`、`getQuickLink(client)`、`getNodeExport(nodeId)`、`listLinks()`、`revokeLink(id)`、`requestRefresh`；模拟实现 `createMockHomeApi` | 草图中的 246 检测 / 154 可访问 / 58 可排名出口示例；上限 1/3/5/10 与自定义切换、订阅源检测概览、展开地区上限之外的合格节点、缓存复测通过 / 沿用旧结果 / 暂停分发 / 单源混合、小火箭链接与二维码、管理链接按短编号复制与撤销 |
| 订阅源（PH16） | `src/regions/sources/` | `SourcesRegion`：`open`、`onClose`、`api: SourcesApi`、`onSourceCountChange` | `SourcesApi`：`list`、`create`、`update`、`remove`、`requestUpdate`；模拟实现 `createMockSourcesApi` | 3 条示例线路；列表、添加/编辑校验、删除确认、立即更新状态、同步状态可读播报 |
| 配置订阅（PH18） | `src/regions/subscriptions/` | `SubscriptionsRegion`：`open`、`onClose`、`api: SubscriptionsApi`、`defaultLimit` | `SubscriptionsApi`：`getTemplateCatalog`、`list`、`create(input, requestId)`、`rename`、`remove`；模拟实现 `createMockSubscriptionsApi` | 空列表直接进入表单、Clash/QX 切换、模板与替换项单选、表单内独立上限、保存并复制（含失败重试）、重命名、删除确认、幂等请求标识（内存模拟） |

约定：

- 三个区域**互不共享状态**，只依赖各自的 `XxxApi`、`@proxyhub/contracts` 与 `src/components/` 公共组件；弹窗的开合、背景 inert 与焦点返回由 `AppShell` + `Dialog` 统一处理。
- 任务对应：PH16（订阅源弹窗与单源更新进度）→ `regions/sources`；PH17（地区首页、数量筛选与链接管理）→ `regions/home`；PH18（命名配置的创建、复制与管理）→ `regions/subscriptions`。各目录可独立替换，不影响其他区域。
- 接续真实实现时：
  1. 在对应区域目录中按 `api.ts` 接口实现 HTTP 适配（或调整接口并同步 `src/api/types.ts` 的 `ProxyHubApi`）；
  2. 在 `src/api/mock.ts` / `src/api/index.ts` 的 `getDefaultApi()` 中把该区域的 `createMockXxxApi` 替换为真实实现，其余区域可继续使用模拟接口；也可直接替换该区域 `mock.ts` 中工厂的实现而保持导出名不变，避免改动其他目录；
  3. 错误统一抛出 `ApiRequestError`（`UNAUTHORIZED`、`RATE_LIMITED` 等，`RATE_LIMITED` 携带 `retryAfterSeconds`），写操作通过 `createRequestId()` 生成 `Idempotency-Key`；
  4. 数据与状态语义遵循 `packages/contracts/README.md` 与 `packages/contracts/http-api.md`。

首页地区卡片按各地区全部合格节点的最低延迟升序展示，最低延迟相同按地区代码升序，缺少有效延迟的地区排在末尾。每地区上限仅影响入选和超限列表。旗帜使用内置的 249 份 4:3 SVG，支持 ISO 3166-1 alpha-2 地区代码（`uk` 视为 `gb`），未知代码显示地球图标。资源由 Vite 本地打包，来源为 flag-icons 7.5.0，许可见 [MIT 原文](../../licenses/Flag-Icons-LICENSE.txt)。

首页「订阅源检测概览」使用 `sourceSummaries` 展示来源总数、各来源的缓存节点数和最近一次匹配当前清单的合格数。已检测来源默认收起，可独立展开查看延迟检测失败、超过当前预筛阈值、Gemini 未通过和非零的其他未入选数量。已停用来源仍列出，尚未检测的来源以「—」表示合格数。

首页将同轮检测的单源范围、缓存复测通过和沿用旧结果合并为一条顶部信息通知。含缓存复测通过或沿用旧结果时显示 6 秒，同一页面会话内按检测任务 ID 去重，刷新后也只提示一次。暂停分发时跳过通知，无可显示节点时省略沿用说明。沿用节点在地区卡片中仍标注「上次通过」和确认时间。

### 认证接口边界

- `AuthApi`（`src/api/types.ts`）：`getSession()`、`login({ password, remember })`、`logout()`、`changePassword({ currentPassword, newPassword })`、可选 `subscribeSession(listener)`（会话到期/改密/他处退出时推送状态）。
- 模拟实现 `createMockAuthApi`（`src/api/mockAuth.ts`）覆盖：未初始化、密码错误、连续失败限流、保持登录 30 天与到期、退出、改密后全部会话失效、密码长度 8–128 校验。
- 真实后端可在约定路径（建议 `GET /api/session`、`POST /api/sessions`、`DELETE /api/sessions/current`、`PUT /api/password`，最终由后端任务登记到契约）实现同一接口；`401` 映射为 `anonymous` 并带上到期原因，`429` 抛出 `RATE_LIMITED` + `retryAfterSeconds`。

## 模拟演示

默认使用同源真实 HTTP 接口（`getDefaultApi()` 无 `mock` 参数时返回 `createHttpApi()`）；仅在 URL 含 `?mock` 时使用模拟接口，演示密码为 `proxyhub-demo`（仅用于离线演示，界面不展示密码提示）。

可通过查询参数 `?mock=` 组合演示场景（逗号分隔）：

| 场景 | 说明 |
| --- | --- |
| `uninitialized` | 未初始化管理密码，只显示宿主机初始化引导，不展示登录表单或管理数据 |
| `expired` | 首次打开即显示「登录已过期，请重新登录」 |
| `authenticated` | 直接进入管理页面（演示/截图用） |
| `rate-limited` | 登录处于限流冷却中，提交后显示重试等待 |
| `empty` | 已发布空结果页面（全部访问受限），仍可打开检测明细 |
| `unpublished` | 未添加订阅源 |
| `disabled` | 全部订阅源已停用 |
| `no-cache` | 首次拉取失败且暂无可用缓存 |
| `carried-over` | 沿用旧结果（节点显示「上次通过」与时间） |
| `suspended` | 暂停分发，优先展示范围、原因与开始时间 |
| `cache-retest` | 使用缓存清单复测通过，节点为本轮新通过 |
| `single-source` | 单源更新：检测数与分发数分列，同一地区内新旧结果混合 |
| `long-ipv6` | 节点出口使用长 IPv6，验证窄屏换行 |

例如：`/?mock=authenticated,long-ipv6`、`/?mock=authenticated,single-source`、`/?mock=uninitialized`。默认（无参数）为未登录状态。

模拟状态仅保存在内存中，刷新页面后重置；不访问任何真实订阅地址，也不上传模板。真实模式下页面通过同源 `/api/*` 与后端交互，订阅地址读取经 `/sub/*` 令牌路径完成。

## 登录、改密与页面框架约定

- 登录页只输入管理密码，支持密码显隐（`aria-pressed` / 动态标签）与「保持登录 30 天」。未登录、未初始化、会话到期或退出时，管理页面不挂载，不保留任何管理数据。
- 页头仅保留：品牌、`订阅源`（带数量）、`配置订阅`、`修改密码`、`退出登录`；不显示全局更新计划、上次成功时间或倒计时。更新计划文字仅出现在「订阅源」弹窗标题旁。
- 桌面端（> 940px）地区双列、手机/平板单列；`每个地区最多 N 个` 在桌面位于「重新检测」左侧，手机（≤ 725px）位于「全部优选订阅」右侧，通过 `matchMedia` 只渲染一个可聚焦触发按钮。
- 公共交互：
  - `Dialog`：portal 到 body、背景 `inert` + `aria-hidden`、焦点陷阱、Esc 关闭；关闭后焦点返回打开前的触发元素（等待背景 inert 移除后补试）。
  - `Menu`（上限菜单、订阅详情菜单）：贴近触发按钮定位、方向键移动、Esc/点击外部关闭并返回焦点；与弹窗组合时作为独立层，Esc 逐层关闭。
  - `FeedbackProvider` / `useFeedback`：统一状态反馈，成功/信息为 `role="status"`，错误/警告为 `role="alert"`；表单错误同时通过 `aria-describedby` 关联字段并聚焦首个无效字段。
  - `CopyButton`：成功后原位短暂显示「✓ 已复制」；失败显示「复制失败，重试」，再次点击重试**同一地址**（不换发链接），并播报错误。
  - `LimitMenu`：预设 1/3/5/10 或自定义正整数，使用 `parseRegionLimitInput` 校验；无效输入、取消与 Esc 均保留原值。
- 样式：主要文字对比度 ≥ 4.5:1；交互控件目标高度 44px；320px 宽无横向滚动，长 IPv6 允许换行、行高增加；具备 `prefers-reduced-motion` 降级。

## 验证命令

```sh
# 前端类型检查（包含测试与 e2e 源码）
pnpm --filter @proxyhub/web run typecheck

# 组件与交互测试（Vitest + jsdom + Testing Library）
pnpm --filter @proxyhub/web run test

# 真实浏览器布局/键盘/Esc/复制重试测试（Playwright + Chromium）
# 首次运行先安装浏览器：pnpm --filter @proxyhub/web exec playwright install chromium
# 或指向本机已有 Chromium：PLAYWRIGHT_EXECUTABLE_PATH=/path/to/chrome pnpm --filter @proxyhub/web run test:e2e
pnpm --filter @proxyhub/web run test:e2e

# 仓库整体（包含契约、后端与上述前端单元测试）
pnpm check
```

## 已知边界与后续任务

- 首页区域（`regions/home`）已完成 PH17 的界面与模拟接口：5 种分发状态、检测明细、上限切换、快捷订阅、小火箭二维码与「管理链接」弹窗均可交互；快捷链路、小火箭单节点链接与短编号仍在内存中模拟，尚未连接真实令牌下发与撤销接口，`重新检测` 仍为模拟提交（无任务进度）。
- 小火箭二维码由 `regions/home/qr.ts` 在本地生成（字节模式、纠错等级 L、版本 1–15），不访问外部服务，也不在页面展示原始分享链接。
- 订阅源真实拉取、缓存、停用/启用、任务进度由 PH16 接入；配置订阅的模板上传/解析、真实令牌签发与持久化幂等由 PH18 及后端任务接入。
- 修改密码使用模拟接口，管理后端接口与 Argon2id/会话 Cookie/CSRF 由后端任务实现。
- 真实接口替换前，前端不会向 `/api/*` 发起管理请求；`GET /api/health`、`/api/sample` 仍保持原有骨架行为。
