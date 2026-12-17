# 第 12 组真机验收记录（设备可用性与缓存）

- 验证日期：2026-12-17（Asia/Shanghai）
- 验证对象：ProxyHub 真实服务端代码 + 受控执行器 + 脱敏 fixtures（`sketch-round` / `sketch-round.round2`）
- 测试入口：`apps/server/verification/devices/harness.ts --plain-http`（纯 HTTP 测试模式；用户态局域网地址，仅限临时测试，不用于生产）
- 操作说明：`apps/server/verification/devices/HARNESS.md`；PH26 服务端准备与前置核对见同目录 `RECORD.md`（296/296 通过）
- 结论：**第 12 组真机客户端导入、刷新、两轮排名、空结果、删除、撤销/失去资格/恢复/重新签发、二维码导入均已实测，结果符合验收要求与设计口径**。证据来自测试台受控 fixtures 与纯 HTTP 测试入口；**不验证真实第三方线路与真实 Gemini 页面**，这些仍属未验证项（见第 6 节）。
- 脱敏截图：**无**。主人已确认为口头确认，按决定不另交脱敏截图；本记录如实注明。
- 令牌与地址：所有测试令牌均随测试台停止失效；本记录不写仍有效令牌或完整测试 URL，地址仅用脱敏占位表示。

## 1. 环境与测试台

| 项 | 实际结果 |
| --- | --- |
| 日期 | 2026-12-17（Asia/Shanghai） |
| 测试对象 | 真实 ProxyHub 服务端代码（Fastify + SQLite + 发布/链接服务）+ 受控执行器 + 脱敏 fixtures（`sketch-round` / `sketch-round.round2`） |
| 测试台模式 | `harness.ts --plain-http` 纯 HTTP 测试模式：不生成/不需要测试 CA、不装描述文件、不改钥匙串；全部测试入口经 HTTP 反向代理提供，地址为用户态局域网地址，仅用于临时测试，不用于正式部署（正式 HTTPS 部署已由 PH23/PH29 受控环境验证） |
| Clash 客户端 | macOS 上的 ClashX Meta `v1.4.48`（build `803`，核心 `Mihomo Meta v1.19.34`）；未改动系统代理；原 Clash 配置保持未改（已只读备份） |
| iPhone 客户端 | Quantumult X（客户端版本号**未记录**）与 Shadowrocket（客户端版本号**未记录**）；iOS 系统版本未记录 |
| 测试配置 | 测试台默认创建：Clash 4 份（显式 `path` 上限 1/5、省略 `path` 上限 1/5）、QX 2 份（上限 1/5）、小火箭单节点订阅 2 条（东京 03、新加坡 03）及对应二维码 PNG；首页上限默认 10 |
| 脱敏截图 | **0 张**（口头确认；无脱敏截图） |
| 数据与清理 | 测试台使用临时状态目录与临时数据目录；测试结束后停止测试台，测试令牌全部失效 |

## 2. 客户端版本对应表

| 客户端 | 平台 | 版本 | 记录情况 |
| --- | --- | --- | --- |
| ClashX Meta | macOS | GUI `v1.4.48`（build `803`），核心 `Mihomo Meta v1.19.34` | 已记录 |
| Quantumult X | iPhone（iOS） | — | **未记录**（主人未提供） |
| Shadowrocket | iPhone（iOS） | — | **未记录**（主人未提供） |

## 3. 配置与地址对应表（脱敏）

测试台为本次运行重新签发独立令牌；短编号与完整令牌不写入本记录（重新签发用例仅记录新短编号 `5VPSS8`）。完整配置地址与专属节点地址均以占位形式表示。

| 配置名称 | 客户端 | 模板 / 目标 | 每地区上限 | 完整配置地址（脱敏） | 专属节点地址（脱敏） | 真机内操作 |
| --- | --- | --- | --- | --- | --- | --- |
| Clash 显式上限 1 | ClashX Meta | `templates/clash/path-explicit.yaml` / `main` | 1 | `/sub/config/[REDACTED]` | `/sub/provider/[REDACTED]` | 导入、刷新、空结果、删除后刷新 |
| Clash 显式上限 5 | ClashX Meta | `templates/clash/path-explicit.yaml` / `main` | 5 | `/sub/config/[REDACTED]` | `/sub/provider/[REDACTED]` | 导入、刷新、空结果、删除用例中删除 |
| Clash 省略上限 1 | ClashX Meta | `templates/clash/path-omitted.yaml` / `main` | 1 | `/sub/config/[REDACTED]` | `/sub/provider/[REDACTED]` | 导入、刷新、空结果、删除后刷新 |
| Clash 省略上限 5 | ClashX Meta | `templates/clash/path-omitted.yaml` / `main` | 5 | `/sub/config/[REDACTED]` | `/sub/provider/[REDACTED]` | 导入、刷新、空结果、删除后刷新 |
| QX 上限 1 | Quantumult X | `templates/qx/fidelity-bom-crlf.conf` / `line:7` | 1 | `/sub/config/[REDACTED]` | `/sub/provider/[REDACTED]` | 导入、刷新、空结果、删除后切换 |
| QX 上限 5 | Quantumult X | `templates/qx/fidelity-bom-crlf.conf` / `line:7` | 5 | `/sub/config/[REDACTED]` | `/sub/provider/[REDACTED]` | 导入、刷新、空结果、删除用例中删除 |
| 小火箭 东京 03 | Shadowrocket | 单节点订阅（`/sub/rocket/[REDACTED]`）与二维码 | — | — | 单节点订阅 `/sub/rocket/[REDACTED]` | 导入、隐藏、主动撤销、重新签发（新短编号 `5VPSS8`） |
| 小火箭 新加坡 03 | Shadowrocket | 单节点订阅（`/sub/rocket/[REDACTED]`）与二维码 | — | — | 单节点订阅 `/sub/rocket/[REDACTED]` | 导入、实际失去资格、恢复资格 |

真机观察到的 Clash 本地缓存位置（均为主机用户目录相对路径，不记录本机绝对路径）：

- 显式 `path` 的两份配置共用 `~/.config/clash.meta/provider/shared-provider.yaml`。
- 省略 `path` 的缓存位于 `~/.config/clash.meta/proxies/<md5(provider URL)>`；省略上限的缓存包含 4 个节点。
- 完整配置中显式 `path` 原样保留，省略 `path` 不补写。

## 4. 逐项结果

### 4.1 与验收用例 12-A–12-E 对照

| 用例 | ClashX Meta | Quantumult X | Shadowrocket | 结果 |
| --- | --- | --- | --- | --- |
| 12-A（导入上限 1/5、两轮排名互换、首页 10） | 4 份配置导入正常；上限 1 各 4 节点（JP 东京01 / SG 狮城01 / US 西雅图01 / DE 法兰克福01），上限 5 各 18 节点；第 2 轮刷新符合预期 | 2 份配置导入成功、无语法/模块错误；主力线路 `server_remote` 分别拉取 4 / 18 节点；第 2 轮刷新符合预期 | 不适用（单节点链接/二维码见 12-D） | **通过** |
| 12-B（显式/省略 path、切换与刷新） | 显式同 `path` 共用 `shared-provider.yaml`；省略 `path` 按 URL MD5 独立缓存；上限 1↔5 切换/刷新后 provider 文件立即更新为最新内容，无旧缓存卡住 | 配置刷新与切换见 12-E；QX 旧节点缓存保留行为符合设计口径 | 不适用 | **通过**（离线重启步骤未单独记录，见第 5 节） |
| 12-C（空结果与删除一份后的残留） | 空结果刷新报错、旧节点保留；显式 1/省略 1 保留各自旧节点，省略 5 保留自身旧节点，显式 5 显示显式 1 旧节点（共享缓存观察项）；删除显式 5 后服务端 404、刷新失败保留旧缓存，其余 3 份正常刷回第 1 轮 | 空结果刷新失败/报错、主力线路旧节点保留；删除 QX 上限 5 后服务端 404，不切换时 QX 5 仍可用旧节点，切到 QX 1 可正常刷新（第 1 轮 4 节点），切回 QX 5 提示 404 | 不适用 | **通过** |
| 12-D（小火箭单链接、二维码、仅上限隐藏、失去资格） | 不适用 | 不适用 | 单节点订阅导入/刷新正常；二维码可添加但为本地单节点副本（非订阅）；仅上限隐藏仍可用；主动撤销后失效且不恢复；失去资格后旧地址 404、本地副本残留；恢复资格旧地址不复活；重新签发新地址可用、旧地址仍失效 | **通过** |
| 12-E（QX 模板与真机导入/刷新/空结果/删除） | 不适用 | 导入 2 份成功、无语法/模块错误；`server_remote` 拉取 4/18 节点；备用线路行与 BOM+CRLF 保留；两轮刷新、空结果、删除与切换表现符合预期 | 不适用 | **通过** |

### 4.2 ClashX Meta 实测结果

1. **导入 4 份配置正常**：上限 1 的各 4 节点（JP 东京01 / SG 狮城01 / US 西雅图01 / DE 法兰克福01），上限 5 的各 18 节点。
2. **缓存位置观察**：显式 `path` 的两份配置共用 `~/.config/clash.meta/provider/shared-provider.yaml`；省略 `path` 的缓存位于 `~/.config/clash.meta/proxies/<md5(provider URL)>`（省略上限的缓存包含 4 个节点）；完整配置中显式 `path` 原样保留、省略 `path` 不补写。
3. **上限 1↔5 切换/刷新**：provider 文件立即更新为最新内容，未出现旧缓存卡住；主人认为显式/省略 `path` 缓存差异不构成问题，按观察记录。
4. **第 2 轮刷新（round2，各地区前两名延迟互换）**：符合预期——上限 1 变为大阪02 / 狮城02 / 圣何塞02 / 柏林02；上限 5 前两名互换（JP 大阪02、东京01；SG 狮城02、狮城01；US 圣何塞02、西雅图01；DE 柏林02、法兰克福01）。
5. **空结果（`published_empty`，专属节点 `proxies: []`）**：Clash 刷新报错，旧节点保留；上限 1 显式/省略保留各自旧节点；上限 5 省略保留自己的旧节点（独立 MD5 缓存）；上限 5 显式显示成上限 1 的旧节点——原因是显式同 `path` 共用 `shared-provider.yaml`，空结果刷新失败不覆盖该文件，文件停在最后一次成功写入的上限 1 4 节点；属已知共享缓存观察项，主人认为正常观察项。
6. **删除「Clash 显式上限 5」**：服务端其完整配置/专属节点旧地址 404；Clash 刷新显式 5 失败（旧缓存保留），显式 1、省略 1、省略 5 正常刷新回第 1 轮（上限 1：东京01 / 狮城01 / 西雅图01 / 法兰克福01；上限 5 省略：18 节点）。

### 4.3 Shadowrocket（iPhone）实测结果

1. 两条单节点订阅链接（`/sub/rocket/[REDACTED]`，东京 03、新加坡 03）导入与刷新正常。
2. 两个二维码均可正常添加，但导入后在 Shadowrocket 中显示为本地单节点而非订阅——符合设计（「Shadowrocket 单节点订阅链接或当前节点的导入二维码」；二维码内容为 `ss://` 分享链接，为当时配置的一次性副本，无法远程撤回；订阅链接才是可撤销的单节点订阅）。
3. **仅上限隐藏**：把首页上限调到 1 后，东京 03 的订阅地址仍可刷新/使用。
4. **主动撤销东京 03**：旧订阅地址刷新失败/失效；把上限改回 5 也不恢复。
5. **失去资格**（新加坡 03 被置为不兼容/受限并重新发布）：在 Shadowrocket 刷新旧订阅提示失败/报错，但旧节点副本仍保留在本地列表（客户端缓存残留属正常观察项）；服务端旧地址 404，SG 由「新加坡 03 备用03」接替。
6. **恢复资格**（restore）：新加坡 03 重新进入 SG 排名，但旧订阅地址仍 404（不复活）。
7. **重新签发**（reissue，新短编号 `5VPSS8`）：新订阅地址导入成功可用，新二维码可添加；旧地址仍失效。

> 过程中一次新地址报错经查为协调者转写 token 大小写错误，非产品问题，更正后即正常。

### 4.4 Quantumult X（iPhone）实测结果

测试前因真机发现语法问题，已在 `master` 完成四轮 QX 模板样例修正（`57cbcc7` / `c033fce` / `939fc9d` / `2d11d7c`）：包括 `server_check_url` 改为 `http://www.gstatic.com/generate_204`、`[policy]` 改为 `static=ProxyHub, proxy`、补齐 `[dns]` 等 12 个标准模块、`update-interval`/`opt-parser` 合法化；均已合并，fixtures 校验与测试全绿。

1. 导入 2 份 QX 配置成功、不再报语法/模块错误；主力线路 `server_remote` 分别拉取 4 / 18 个节点，备用线路行与 BOM+CRLF 保留。
2. **第 2 轮刷新**：符合预期——上限 1 变为大阪02 / 狮城02 / 圣何塞02 / 柏林02；上限 5 地区前两名互换（同上）。
3. **空结果**（专属节点返回 200 空内容、完整配置 200）：QX 刷新失败/报错，主力线路旧节点仍保留（客户端缓存残留属正常观察项，与 Clash 一致）。
4. **删除「QX 上限 5」**：服务端其完整配置/专属节点旧地址 404；不切换配置时 QX5 仍可正常使用并看到旧节点；切到 QX1 后 QX1 可正常刷新（第 1 轮 4 节点）；此时切回 QX5 提示 404——主人认为符合要求。

## 5. 观察项、记录限制与结论口径

### 5.1 正常观察项（不作为通过/失败条件）

- **客户端缓存残留**：空结果或节点失去资格后，Clash / Quantumult X / Shadowrocket 可能保留旧节点副本或旧缓存文件，刷新失败或报错；与服务端 404/空列表响应分开记录，不作为 ProxyHub 通过或失败条件。
- **显式同 `path` 共享本地缓存**：Clash 显式上限 5 在空结果刷新失败后显示同 `shared-provider.yaml` 中上限 1 的最后成功内容；省略 `path` 按 URL MD5 独立缓存。属已记录的设计约束与正常观察项。
- **二维码副本不可远程撤回**：Shadowrocket 扫码导入后保存为本地单节点副本（非订阅）；服务端撤销/失去资格只影响订阅地址，无法远程撤回已保存副本；需要撤回时在客户端删除并重新导入新地址。
- **转写错误**：一次新签发地址报错为协调者转写 token 大小写错误，非产品问题，更正后正常。

### 5.2 记录限制

- **无脱敏截图**：主人确认为口头确认，按决定不另交截图；本记录逐项文字记录实际可见结果。
- **版本未记录**：Quantumult X 与 Shadowrocket 的客户端版本号（及 iOS 版本）主人未提供，本记录标注为未记录；ClashX Meta 版本已记录。
- **离线重启步骤未单独列出**：证据汇总中的 Clash 刷新为切换/在线刷新与两轮刷新，未单独列出断网/离线重启步骤；本记录不推断未记录的步骤。
- **纯 HTTP 测试台**：本次测试采用 `--plain-http` 纯 HTTP 测试模式与用户态局域网地址，仅用于临时真机验证；不用于生产，也不代替正式 HTTPS 部署验证（PH23/PH29 已在受控环境验证正式 HTTPS 基址）。

## 6. 仍未验证项

以下项目不属于本次真机验证范围，仍为未验证项：

- 真实第三方代理线路与真实订阅源（本次使用受控执行器与脱敏 fixtures）。
- 真实 Gemini 页面反例（真实受限页、验证码、登录拦截、真实出口漂移）。
- 真实长时间负载与真实 amd64 原生硬件。
- Quantumult X / Shadowrocket / iOS 的具体版本兼容性记录（版本号未记录）。

## 7. 关联记录与入口

- 服务端准备与前置核对（PH26）：`apps/server/verification/devices/RECORD.md`、`record.json`（296/296 通过）。
- 测试台使用与操作步骤：`apps/server/verification/devices/HARNESS.md`、`harness.ts`（`--plain-http` 纯 HTTP 测试模式）。
- QX 模板四轮修正提交：`57cbcc7`、`c033fce`、`939fc9d`、`2d11d7c`（基线 `2d11d7c` 已含全部修正）。
- 验收对照与发布检查：[`delivery/acceptance-matrix.md`](../../../../delivery/acceptance-matrix.md)、[`delivery/release-readiness.md`](../../../../delivery/release-readiness.md)。
