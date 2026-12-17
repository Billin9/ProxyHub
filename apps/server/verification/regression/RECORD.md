# PH28 回归验证记录：管理权限、多标签、窄屏与键盘

- 验证入口：`pnpm build && node apps/server/verification/regression/run.ts`（输出同目录 `record.json` 与 `screenshots/*.png`）
- 浏览器回归测试：`apps/web/e2e/ph28-regression.spec.ts`（`pnpm --filter @proxyhub/web run test:e2e`）
- 运行基线：分支 `Billin9/ph28-regression`，基线 commit `db238a6`（合并 PH23 后的 master）；本次缺陷修复与回归产物见本分支后续提交
- 结论：**隔离实例回归 69/69 项通过**；`pnpm check` 通过（契约/后端 265 通过、1 skipped；前端 Vitest 70 通过）；Playwright e2e 18/18 通过。回归发现并修复 2 个缺陷（D-01、D-02）；D-03 与 11-B“同名同上限”经后续验收口径核对确认实现符合设计，已对齐 fixture 与交付文档（见 §3）。
- 口径复核说明：`record.json` 保留 PH28 原始输出（其中 D-03 原 `status=open_for_confirmation`）；已同步更新 `run.ts` 与本文档，下次运行将写入关闭后的结论。

## 1. 环境与证据分类（请勿混用）

| 分类 | 本次内容 | 说明 |
| --- | --- | --- |
| 真实实例（`real-instance`，61 项） | 本地隔离实例：`buildApp` 启动真实 Fastify 后端、SQLite 临时数据卷、发布/链接/配置/调度服务与真实构建前端（`apps/web/dist`）；经本地 HTTPS 反向代理（运行期自签测试证书）访问，`PROXYHUB_PUBLIC_BASE_URL` 为动态 `https://hub.mock.test:<port>` | 探测与订阅拉取使用仓库既有受控执行器与受控订阅源（`createControlledExecutor` / `createFetchStub`）：不访问外网、不启动 Mihomo/Chromium 页面探测；会话 30 天/12 小时边界通过可注入虚拟时钟核对。真实线路与真实设备未验证 |
| 草图演示（`mock-demo`，8 项） | 页面 `?mock=` 内存模拟接口，核对草图示例计数 246/154/58、上限 4/18/28、原因计数与暂停/沿用旧版/缓存复测/单源混合/空结果等演示状态 | 仅验证前端展示与交互，不代表真实后端数据；与真实实例结果在 `record.json` 的 `classification` 中逐项区分 |
| 真实第三方线路 | **未验证** | 本次未使用真实第三方代理节点或真实 Gemini 页面 |
| 真实设备 | **未验证** | 未在真机 Clash / Quantumult X / Shadowrocket 验证；未使用真实屏幕阅读器 |

| 项 | 值 |
| --- | --- |
| 运行平台 | macOS（darwin 27.0.0 arm64） |
| Node / OpenSSL | Node v24.22.1 / OpenSSL 4.0.3 |
| 浏览器 | Playwright 1.66.0 + Chromium Headless Shell 160.0.8195.19（headless） |
| 前端构建 | Vite 8.4.4 生产构建（`pnpm build`） |
| 记录生成时间 | 2026-12-17（见 `record.json.generatedAt`） |
| 数据卷 | 每次实例使用 `mkdtemp` 临时目录，结束后删除；不修改主工作区或其他 worktree |

## 2. 完成标准逐项结果（对照任务卡 1–4）

检查 ID 与完整 `expected`/`actual` 见 `record.json#checks`；截图清单见 `record.json#screenshots`。

### 1）初始化、密码显隐、登录限流、会话 30 天边界、失效重登、退出、改密；管理写入权限、未登录拦截与订阅读取独立

| 检查 ID | 实际结果 |
| --- | --- |
| `auth.uninitialized_ui` / `auth.uninitialized_session` | 未初始化时仅显示「ProxyHub 尚未初始化」与宿主机初始化引导，无密码框/导航/管理数据；`GET /api/session` 返回 `uninitialized`；8 个管理接口均返回 401 |
| `auth.cli_init` / `auth.anonymous_after_init` | `apps/server/dist/admin-cli.js init` 经标准输入两次设置密码成功，输出不含密码或哈希；凭据哈希前缀 `$argon2id$v`；点击「重新检查」进入登录页 |
| `auth.login_form_structure` / `auth.password_show` / `auth.password_hide` | 登录表单仅密码输入与「保持登录 30 天」复选框；显隐切换同步 `type`、`aria-pressed` 与标签（显示密码/隐藏密码） |
| `auth.csrf_write_rejected` | 跨站 Origin、缺失 Origin、`Sec-Fetch-Site: cross-site` 的登录写入均 403 `CSRF_REJECTED` |
| `auth.session_cookie_unremembered` / `auth.session_short_boundary` | 未勾选时 `Set-Cookie` 无 `Max-Age`/`Expires`，带 `Secure; HttpOnly; SameSite=Strict; Path=/`；12 小时边界前有效、到达即失效（401 `expired`） |
| `auth.session_cookie_remember` / `auth.session_remember_boundary` | 勾选后 `Max-Age=2592000`，`expiresAt` 恰为登录后 30 天；30 天边界前 1 ms 有效、到达即过期 |
| `auth.ui_login_remember` / `auth.session_expired_relogin` / `auth.relogin_after_expired` | 页面勾选保持登录后 Cookie 属性与 30 天到期正确；虚拟时钟推至 30 天后刷新回到登录页并提示「登录已过期，请重新登录。」，重新登录恢复且未勾选为会话 Cookie |
| `auth.logout_current_only` | 退出仅撤销当前会话并提示「已退出登录。」；另一独立浏览器上下文会话仍有效 |
| `auth.change_password_validation` / `auth.change_password_revokes_sessions` | 空值、错误当前密码、长度不足、两次不一致均校验并聚焦；成功后提示「密码已修改，请使用新密码重新登录。」，所有旧会话失效（401），旧密码 401、新密码 200 |
| `auth.login_rate_limit` / `auth.login_rate_limit_recovers` | 连续 3 次错误密码返回 429 与 `Retry-After: 30`，页面提示「登录尝试过于频繁，请在 30 秒后重试。」、按钮禁用并倒计时递减；锁定期间正确密码仍 429；虚拟时钟 +31s 后重新登录成功 |
| `auth.admin_write_origin` / `auth.subscription_token_isolated` / `auth.subscription_independent_of_admin_session` | 已登录跨站写入仍 403；订阅地址与令牌不能以 Bearer/查询/会话 Cookie 访问管理接口或跨资源路径；退出与改密后有效订阅仍匿名 200 且内容逐字不变；订阅读取不触发探测任务 |

### 2）多标签并发配置、重复保存、丢响应重开、禁用本地存储、复制失败、名称边界与取消删除

| 检查 ID | 实际结果 |
| --- | --- |
| `config.multitab_create_first` / `config.multitab_two_same_name` | 标签 A 上传 `single-provider.yaml` 创建「日常使用」上限 1 与同名上限 5 两份配置，短编号、配置地址、专属节点地址均不同；表单默认沿用已保存模板与目标 |
| `config.multitab_home_limit_isolated` | 标签 B 将首页上限改为 10 后，两份同名配置仍为上限 1 与 5；标签 A 刷新后首页上限为 10、入选 13 |
| `config.multitab_delete_cancel_confirm` / `config.multitab_no_resurrection` | 删除确认提示完整配置与专属节点同时失效；取消保留记录且焦点返回；确认后列表仅剩一份，已删除配置与专属地址 404；B 改首页上限 3 并双方刷新后删除项不复活、剩余项上限仍 5 |
| `config.rename_keeps_link` | 空白名称拒绝并聚焦；取消不改原值；改名后短编号与完整配置地址不变 |
| `config.duplicate_submit` | 同一表单同步触发两次提交产生两次 POST，共享同一 UUID 幂等键，服务端只新增 1 条记录 |
| `config.lost_response_retry` / `config.lost_response_reopen` | 服务端已保存但响应中断时显示「正在确认保存结果」且输入保留禁用；同一操作标识重试返回同一记录并定位短编号；关闭重开列表仅一条，再次复制得到同一地址、不新增记录 |
| `config.save_failure_form` / `config.save_500_confirm_retry` | 400 明确失败保留输入并显示错误、不产生记录；500 进入确认状态，重试后只新增一条 |
| `config.copy_failure_retry` | 保存后自动复制失败仍保留订阅并提示重试；重试复制同一地址（两次尝试一致）且记录数不增 |
| `config.name_boundaries` | 全空白拒绝并聚焦；单字符「甲」与 60 字符名称保存成功；61 字符被拒绝（不超限保存、不产生半条记录） |
| `config.local_storage_disabled` | 禁用 `window.localStorage` 与 `Storage` 方法的新上下文中无 `pageerror`，可查看已有配置并新建保存；产品使用服务端持久化，不依赖 localStorage，不要求本地存储提示（见 D-03 口径核对） |

### 3）来源全停、无缓存、暂停、沿用旧版、全拒、断网/500、筛选计数、隐藏链接管理与删除最后一源；390×844 首屏

| 检查 ID | 分类 | 实际结果 |
| --- | --- | --- |
| `home.real_unpublished_no_sources` / `sources.real_add_two` | 真实 | 真实实例未添加来源时展示添加引导、无复制按钮；页面添加两份来源后缓存 8/7 个节点并显示已同步与每天 03:00 自动更新 |
| `home.real_round_counts` | 真实 | 15 检测 / 14 可访问 / 1 受限 / 13 可排名出口 / 1 出口重复 / 3 地区；默认上限 5 入选 11（JP 5、SG 5、US 1） |
| `home.real_limit_filtering` | 真实 | 上限 1/3/5/10 与自定义 2 分别入选 3/7/11/13/5；明细显示 14 可访问、去重后 13、受限 1、重复 1、超出上限 10/0；任务数与执行器运行数不变，偏好持久化 |
| `home.real_all_disabled` | 真实 | 停用确认均提示影响范围/失效数量/重新生成；全部停用后回到「所有订阅源已停用」并引导启用，无复制按钮与旧节点（修复 D-01 后通过） |
| `home.real_no_cache` | 真实 | 首次拉取失败且无缓存时显示「订阅源拉取失败，暂无可用缓存」与「更换来源重试」，无复制按钮 |
| `sources.real_delete_last` | 真实 | 删除确认默认聚焦取消，取消不改变数据；确认删除最后一源后列表为空、首页回到「还没有订阅源」、无旧节点、页头计数 0 |
| `home.real_all_rejected` | 真实 | 全受限（受控执行器）发布空结果：0 入选、提示 8 个节点均提示 Gemini 访问受限、保留原始节点说明、可查看检测明细（0 可访问 / 受限 8 / 未知 0，无出口与延迟段），无复制入口 |
| `sources.real_create_errors` / `errors.real_500_offline` | 真实 | 添加订阅源遇 500/断网均显示明确错误并保留输入；首页快照 500/断网与订阅源列表断网均显示可读错误与「重试」，重试后恢复 |
| `links.shadowrocket_issue_hidden` / `links.hidden_manage_revoke` / `links.revoked_not_resurrected` | 真实 | 上限 5 签发第 3 名「东京 03」小火箭链接（二维码可见、Esc 焦点返回节点行）；上限降为 1 后节点行隐藏但管理链接仍展示，复制同一地址、取消无影响、确认撤销后原地址 404 且禁缓存；上限改回 5 后旧链接仍失效，重新生成新短编号/新地址 |
| `links.quick_reuse_and_revoke` | 真实 | 快捷地址 1→5→1 复用原地址；管理链接撤销后旧地址 404，QX 与上限 5 地址仍 200，重新复制生成新地址 |
| `mock.sketch_counts` / `mock.sketch_limits` | 演示 | 草图 246 检测 / 154 可访问 / 58 可排名出口；上限 1/5/10 入选 4/18/28，超出 54/40/30；受限 59、未知 33、地区未知 1、出口变化 6、延迟失败 4、出口重复 85 |
| `mock.states` | 演示 | 从未添加/全部停用/无缓存分别引导；沿用旧版显示数量/来源/最早确认时间/原因与「上次通过」；暂停显示范围/原因/开始时间且无复制入口；缓存复测、单源混合与空结果（含明细）文案计数正确 |
| `mock.hidden_link_management` | 演示 | 草图数据第 3 名小火箭在管理链接中复制/取消/撤销及改回 5 不复活与真实实例一致 |
| `layout.real_390x844_first_screen` / `mock.layout_390x844` | 真实/演示 | 390×844 首屏内两个复制按钮（bottom 332）、管理链接（bottom 382）与首组 5 个节点（bottom 722）完整可见，无横向滚动；真实数据与草图数据均通过 |

### 4）桌面双列、320、长 IPv6、200% 字号、焦点回返、Esc、状态朗读、44px 触控目标与对比度 ≥4.5:1

| 检查 ID | 实际结果 |
| --- | --- |
| `layout.real_desktop_two_columns` | 1280×900 地区卡片网格 2 列，卡片同排且无横向滚动 |
| `layout.real_320px` / `mock.layout_320_config_dialog` | 320 宽首页、页头 4 个入口与配置订阅弹窗均落在视口内，`scrollWidth=320` |
| `mock.layout_320_long_ipv6` | 320 宽长 IPv6：无横向滚动，出口 IP 显示 `2001:db8:…`，行高 47px（>46），延迟与小火箭落在卡片与视口内 |
| `layout.real_200_percent_zoom` / `mock.layout_200_percent_zoom` | 以 1280×900 窗口 200% 页面缩放等价 CSS 视口 640×450 核对：`scrollWidth=640`，标题与复制按钮可达 |
| `a11y.contrast_touch` | 12 个界面（登录页、真实首页 390/1280、订阅源/添加表单、配置列表/表单、导出二维码、管理链接、撤销确认、检测结果、改密弹窗）：最低对比度 **4.58:1**（≥4.5:1），全部触控目标高度 **≥44px**（最小 44px） |
| `a11y.keyboard_focus_and_status` | 弹窗初始焦点正确、背景 `inert`、12 次 Tab 均在弹窗内、Esc 关闭后返回入口；配置表单上限菜单 Esc 先关菜单再关弹窗并逐层返回焦点；上限变更/复制成功通过 `role=status` 播报、`h1 b` 有 `aria-live="polite"`、表单错误 `role=alert` 且通过 `aria-describedby` 与 `aria-invalid` 关联；菜单打开后焦点进入菜单（修复 D-02 后通过） |

## 3. 缺陷复现与复测记录（`record.json#defects`）

| 编号 | 现象 / 复现 | 预期 | 修复前实测 | 根因与修复 | 复测结果 |
| --- | --- | --- | --- | --- | --- |
| D-01 | 在真实实例添加并发布节点后，于「订阅源」停用全部来源（或删除最后一源），刷新首页 | 首页显示「所有订阅源已停用」/「还没有订阅源」并引导启用/添加，无复制入口、无旧节点 | `snapshot.state=published_empty`、`unpublishedReason=null`；界面标题「本轮没有节点入选」、说明「本轮检测的 0 个节点均未通过 Gemini 访问检测或排名资格检查。」 | `buildHomeSnapshot` 仅在发布层 `status.state==='unpublished'` 时推导 `unpublishedReason`；停用/删除来源后发布层留下空批次且状态为 `published_empty`。修复：`apps/server/src/home/service.ts` 在无地区结果且无来源/全部停用/启用来源均无缓存时返回 `unpublished` 与对应原因；同步更新 `apps/server/test/integration-flow.test.ts` | **通过**：`home.real_all_disabled`、`home.real_no_cache`、`sources.real_delete_last` 均通过；截图 `screenshots/17-real-all-disabled.png`；`pnpm check` 通过 |
| D-02 | 点击首页或配置表单的「每个地区最多 N 个」，菜单打开后检查 `document.activeElement` | 焦点进入选中项或首个菜单按钮，方向键与 Esc 在菜单层生效 | `menuFocused=false`，焦点仍在触发按钮；追踪显示菜单项在 `visibility:hidden` 状态下收到 `focus()` 调用导致聚焦失败 | `Menu` 在 `useEffect` 中同步聚焦，早于 `useLayoutEffect` 定位后的 `visibility:visible` 提交。修复：`apps/web/src/components/Menu.tsx` 将初始聚焦移到依赖 `style.visibility` 的 `useEffect`，仅可见后聚焦 | **通过**：`a11y.keyboard_focus_and_status` 中 `limitMenuFocused=true`；新增 `apps/web/e2e/ph28-regression.spec.ts` 菜单焦点与 Esc 返回断言；e2e 18/18 通过 |
| D-03 | 在禁用 `localStorage` 的浏览器上下文登录并新建配置 | 验收 07-B 仅要求测试禁用本地存储；设计使用服务端持久化，不要求本地存储提示（提示仅存在于草图演示） | 页面无崩溃、无 `pageerror`，可查看并新建保存；没有出现本地存储提示 | 产品完全使用服务端持久化，未使用 `localStorage`/`sessionStorage`，因此无降级提示；不回改产品行为 | **已关闭（口径对齐）**：页面无崩溃且可继续操作即符合设计；已更新 `fixtures/acceptance/cases.json` 07-B 与 `delivery/acceptance-matrix.md`、`delivery/release-readiness.md` |

口径差异复核：

- 验收 11-B“同名同上限确认和撤销”：设计明确“每次新建都分配独立标识……按标识管理，同名或同模板也不会覆盖旧记录”，并规定提交丢响应时“确认保存结果”、删除前确认（显示名称、客户端、上限、替换项和短编号）及“撤销后迟到的重试不能重新生成链接”。当前实现按独立标识直接创建同名同模板/同上限记录、不提供创建前确认弹窗；同名记录以短编号区分，删除确认只撤销所选配置及专属节点地址，取消不改数据，撤销后迟到重试返回 `RESOURCE_REVOKED` 不重建。既有测试（`configs-http.test.ts`、`links.test.ts`、`subscriptions.test.tsx`）与契约一致，**判定实现符合设计意图，不改产品行为**；已对齐 `fixtures/acceptance/cases.json` 11-B、`fixtures/acceptance/results-table.md` 与交付文档。
- 200% 字号/缩放通过 1280×900 窗口的等价 CSS 视口 640×450 核对；未使用真实屏幕阅读器，状态朗读通过 ARIA 属性与焦点轨迹验证。

## 4. 实际执行的验证命令与结果

| 命令 | 结果 |
| --- | --- |
| `pnpm build` | 通过（contracts、server tsc、web Vite 构建成功） |
| `node apps/server/verification/regression/run.ts` | **69/69 项通过**（约 27.7s）：P1 权限 23 项、P2 真实核心 33 项、P3 来源状态 5 项、P4 草图演示 8 项；生成 `record.json` 与 28 张截图 |
| `pnpm check` | 通过：类型检查通过；契约/后端测试 265 通过、1 skipped、0 失败；前端 Vitest 10 文件 70 通过 |
| `pnpm --filter @proxyhub/web run test:e2e` | **18/18 通过**（含新增 `ph28-regression.spec.ts` 6 项，约 9.9s） |

## 5. 关键状态截图（`screenshots/`）

| 文件 | 状态 |
| --- | --- |
| `01-uninitialized.png` | 未初始化引导（真实实例） |
| `02-login-password-visible.png` | 登录页密码显隐切换 |
| `03-home-empty.png` | 首次登录后的空首页 |
| `04-session-expired.png` | 会话 30 天到期后重登提示 |
| `05-logged-out.png` / `06-password-changed.png` | 退出登录 / 改密后提示 |
| `07-login-rate-limited.png` | 连续失败限流倒计时 |
| `08-real-home-desktop.png` | 真实实例桌面双列首页与统计 |
| `09-configs-multitab.png` | 多标签同名配置（上限 1 与 5，短编号不同） |
| `10-real-export-dialog.png` | 小火箭导出弹窗与二维码 |
| `11-config-list-real.png` | 真实配置列表 |
| `12-real-mobile-390.png` / `13-real-mobile-390-full.png` | 真实数据 390×844 首屏（视口/整页） |
| `14-real-sources-dialog.png` | 订阅源弹窗（真实） |
| `15-real-results-dialog.png` | 真实检测结果明细 |
| `16-login-mobile.png` | 手机登录页 |
| `17-real-all-disabled.png` | 全部停用后的启用引导（D-01 复测） |
| `18-real-no-cache.png` | 首次拉取失败无缓存 |
| `19-real-home-500.png` | 首页快照 500 与重试入口 |
| `20-real-all-rejected.png` / `21-real-all-rejected-results.png` | 全部受限空结果与明细 |
| `22-mock-desktop.png` / `23-mock-results.png` | 草图演示桌面首页与结果明细（`?mock=`） |
| `24-mock-carried-over.png` / `25-mock-suspended.png` / `26-mock-empty.png` | 沿用旧版 / 暂停分发 / 空结果（演示） |
| `27-mock-mobile-390.png` | 草图数据 390×844 首屏 |
| `28-mock-mobile-320-long-ipv6.png` | 320 宽长 IPv6 换行与操作可达 |

## 6. 未覆盖与后续事项

- 真实第三方代理线路、真实 Gemini 页面检测、旧卷恢复/换发与真实设备（Clash / QX / Shadowrocket）不在本次回归范围；本轮真实实例的节点探测由受控执行器提供，订阅拉取由受控订阅源提供。
- 未在 Docker 容器镜像上重跑本脚本（PH23 单容器镜像联调记录见 `apps/server/verification/e2e/RECORD.md`）；本次验证的是同一后端/前端构建产物在本机隔离实例上的行为。
- 30 天会话与 12 小时会话边界使用注入虚拟时钟核对（`auth.now`），未真实等待 30 天；浏览器侧 Cookie 到期属性另经 `Set-Cookie` 与 Cookie 存储核对。
- 未使用真实屏幕阅读器；200% 缩放以等价 CSS 视口核对；真实手机浏览器字体放大（系统字号）仍可在后续验收补充。
- 暂停/沿用旧版/缓存复测/单源混合/空结果计数来自 `?mock=` 草图演示数据；真实后端对应状态由核心服务与单测/受控执行器覆盖，本次未在真实实例构造暂停与沿用旧版批次。
