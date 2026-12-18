# ProxyHub V1 · 13 组验收对照表（PH29 汇总 + 验收口径核对）

> 汇总日期：2026-12-17（Asia/Shanghai）；验收口径核对更新：2026-12-17（分支 `Billin9/qa-clarify`，基线 `f937e68`）；第 12 组真机验证记录更新：2026-12-17（分支 `Billin9/device-record`，基线 `2d11d7c`）；B-02 真实线路有界验证更新：2026-12-17 首次（分支 `Billin9/real-line-verify`，基线 `498fc79`）与修复后复测 Round 2（分支 `Billin9/anytls-compat`，基线 `861473f`）；2026-12-18 维护者决定备注：暂缓/不公开发布，进入私有仓库（`Billin9/ProxyHub`）部署测试期（分支 `Billin9/final-wrapup`，基线 `5fb0c15`）
> 验收要求来源：主工作区 `docs/designs/proxyhub-v1/acceptance.md`（未随公开仓库分发）；结构化用例见 `fixtures/acceptance/cases.json`。
> 口径核对结论：D-03、11-B（G-01）与 PH25 O-2–O-5 均判定实现符合设计意图/既有约定，已对齐 fixture 与交付文档；O-1 判定为低风险实现问题，已在 `reconcileStartup` 安全清理未引用完整孤儿清单文件并补回归测试。7 项均已关闭，不再列为待确认项。
> 第 12 组真机验证结论：使用测试台受控 fixtures（`sketch-round` / `sketch-round.round2`）与 `harness.ts --plain-http` 纯 HTTP 测试台，在 macOS ClashX Meta、iPhone Quantumult X 与 Shadowrocket 上完成导入、刷新、两轮排名、空结果、删除、撤销/失去资格/恢复/重新签发与二维码导入；结果符合验收要求与设计口径。**无脱敏截图（主人口头确认，按决定不另交截图）；Quantumult X / Shadowrocket 版本未记录；真实设备在真实第三方线路上的缓存、真实 Gemini 反例、真实长时间负载与真实 amd64 原生硬件仍未验证**（真实线路产品链路导出抽样见 B-02 Round 2）。详见 `apps/server/verification/devices/REAL-CLIENT-RECORD.md`。
> B-02 真实线路有界验证复测结论（2026-12-17，修复 AnyTLS / 字符串端口 / 重复连接身份后，分支 `Billin9/anytls-compat`，基线 `861473f`）：在隔离实例中用只读真实 provider（原始 39 条 anytls；port 全为字符串；前 4 条连接身份重复）与真实 `https://gemini.google.com/` 执行 `apps/server/verification/real-line/run.py`（23/23 检查通过、脱敏审计 0 命中、清理完成）。**产品链路**：原始文件直接导入成功，产品规范化端口并同源保留最后一条去重为 36 条（nodeKey 与期望 36/36 一致）；单源真实检测任务 106.4s 完成 36 探测（`protocolIncompatibleCount=0`、`conversionErrorCount=0`）：**32 accessible、0 restricted、4 unknown（2 `unrecognized_question_ui` + 2 `timeout`）、31 合格节点、14 地区、`published_new`**；出口观测 34/36（34 唯一出口、无跨节点共用、前后一致、漂移 0；2 项超时未观测）；快捷 Clash（14 节点）/快捷 QX（14 行）/命名配置专属节点（14 节点）+ 完整配置字节保真/小火箭 anytls 单节点与订阅内容均逐字段与 provider 一致。**真实反例（受限/验证码/登录拦截）未遇到/未验证**。补充旁路组件（不计产品验收）在临时容器 DNS 修复后完成 N1–N6 串行 2 轮（12/12 verified，10 accessible + 2 `unrecognized_question_ui`）+ 10 分钟低频 11 轮（11/11 verified，10 accessible + 1 `unrecognized_question_ui`），观测到 N5/N3 真实出口漂移；产品链路 36 + 旁路 23 = **59 次真实 Gemini 页面加载**（≤80 预算）。DNS：默认容器解析返回 `198.18.0.0/15`，仅临时容器 `--dns` 指向宿主机网关并验证 6/6 目标域名解析到公网，未改宿主机系统/Clash/DNS 设置。详见 `apps/server/verification/real-line/RECORD.md` §0 与 `record.json`。
> 2026-12-18 维护者决定：暂缓/不公开发布，进入私有仓库（`Billin9/ProxyHub`）部署测试期（全部改动已合并 `master` 并推送至私有仓库，未公开仓库、未打 tag、未发布公开镜像）。本文档所有未验证项保持未验证标注；真实 Gemini 受限/验证码/登录拦截反例、真实长时间高负载、真实设备真实线路缓存、真实第三方订阅服务端过期/403、真实宿主机断电/写满、真实 amd64 原生硬件（R-01）、真实屏幕阅读器/字体放大（R-02）与 QX/小火箭 AnyTLS 真机等剩余真实验证，由维护者私有部署体验中自行验证，不再集中安排补测。
> 部署口径调整（2026-12-18，分支 `Billin9/http-default`，基线 `1146a6a`）：默认部署改为明文 HTTP，可选内置 HTTPS（挂载证书路径）并保留外部 HTTPS 反向代理；Cookie `Secure` 随访问 scheme 设置，`http://` 访问基址可正常签发订阅链接。下表与原始记录中 PH23/PH29 等历史验收采用的 HTTPS 基址/反向代理验证仍然有效；新增默认 HTTP 与内置 TLS 验证见 [`release-readiness.md`](./release-readiness.md) §2.1、§3.1 与 `docker/compose.example.yml`。
> 本表只汇总与核对既有证据，不替代原始记录；所有路径均相对仓库根目录。

## 1. 结论摘要

**总判断：模拟 / 受控环境与自动化验证覆盖的 01、03、04、05、06、07、08、09、10、11、13 组核心要求均已通过；第 02 组模拟/受控页面通过但真实反例未验证；第 12 组真机客户端（ClashX Meta / Quantumult X / Shadowrocket）导入、刷新、两轮排名、空结果、删除、撤销/失去资格/恢复/重新签发与二维码导入已通过真机验证（2026-12-17，受控 fixtures + 纯 HTTP 测试台；无脱敏截图、QX/Shadowrocket 版本未记录；服务端准备 296/296 通过）。**B-02 修复后复测（2026-12-17，分支 `Billin9/anytls-compat`）**：产品链路真实线路阻塞已关闭——AnyTLS 三格式支持、字符串端口规范化、同源重复连接身份保留最后一条去重均在产品链路实测通过（原始 39 条 → 36 条，`protocolIncompatibleCount=0`），完成 36 次真实 Gemini 探测（32 可访问、0 受限、4 未知）与 31 节点/14 地区 `published_new` 发布，Clash/QX/小火箭/完整配置导出逐字段校验通过；真实受限/验证码/登录拦截反例**未遇到/未验证**；旁路 10 分钟低频 11 轮完整完成。第 06 组真实宿主机掉电/磁盘写满、第 13 组真实 amd64 原生硬件与真实长时间高负载、真实第三方订阅服务端过期/403 与真实设备真实线路缓存仍未验证；R-01 仍未验证。原第 11 组“同名同上限确认”口径差异已按设计关闭，第 11 组不再保留待确认项。**B-02 产品链路兼容阻塞已关闭，保留真实反例/真实长时间负载等未验证项。**

| 组 | 主题 | 模拟 / 受控 / 自动化 | 草图演示 | 真实线路 | 设备 | 整组结论（按证据类别） |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | 偏好和排名 | 通过 | 辅助核对 | 不要求（按环境说明） | 不要求 | **通过**（离线样例 + 模拟服务） |
| 02 | Gemini 访问判定 | 通过 | 不适用 | **产品链路实测（2026-12-17 复测）**：36 条真实 anytls 探测 32 accessible / 0 restricted / 4 unknown（2 `unrecognized_question_ui` + 2 `timeout`）；旁路低频补充 23 次 20 accessible / 3 未知；**真实反例未遇到/未验证** | 不要求 | 模拟/受控**通过**；产品链路真实 Gemini 判定已执行；真实反例**未验证** |
| 03 | 模板保真 | 通过 | 不适用 | 不要求 | 不要求（服务端） | **通过**（离线样例 + 模拟服务） |
| 04 | 故障回退 | 通过 | 不适用 | 真实第三方订阅源**未验证**（本次仅本地 HTTPS 侧车 200） | 不适用 | 受控**通过**；真实网络**未验证** |
| 05 | 发布一致性 | 通过 | 不适用 | 不要求（按环境说明） | 不适用 | **通过**（受控 + 虚拟时钟） |
| 06 | 重启与旧卷恢复 | 通过 | 不适用 | 真实宿主机掉电/写满**未验证** | 不适用 | 受控容器与进程级**通过**；真实硬件故障**未验证** |
| 07 | 多标签独立性 | 通过 | 不适用 | 不要求 | 不适用 | **通过**（隔离实例真实后端 + 前端） |
| 08 | 状态、窄屏与键盘 | 通过 | 通过 | 不要求 | 真实屏幕阅读器/真机字体**未验证** | **通过**（Chromium 测量 + 草图演示） |
| 09 | 隔离与探测归属 | 通过（真实 Mihomo 内核 + 受控出口） | 不适用 | **产品链路实测（2026-12-17 复测）**：36 探测中 34 观测出口（34 唯一出口、无跨节点共用、前后一致、漂移 0，2 超时项未观测）；旁路 N1–N6 串行+10 分钟低频 23/23 归属 verified，N5/N3 观测真实出口漂移、无跨节点共用；直连出口重叠标志 `anyNodeExitMatchesDirect=true`（1 个选点出口与宿主直连出口相同，环境相关） | 不适用 | 受控内核**通过**；产品链路真实线路归属/隔离与旁路低频漂移均已观测（真实反例/长时间负载仍见 13 组） |
| 10 | 管理和分发权限 | 通过 | 不适用 | 不要求 | 见第 12 组真机验证（导入已通过） | **通过**（隔离实例 + 容器） |
| 11 | 登录与模板流程 | 通过（含同名同上限口径对齐） | 不适用 | 不要求 | 不适用 | **通过** |
| 12 | 设备可用性与缓存 | 服务端准备通过（296/296）；真机流程通过（受控 fixtures + 纯 HTTP 测试台） | 不适用 | **产品链路导出实测（2026-12-17 复测）**：36 条 anytls 发布 14 地区/31 节点；快捷 Clash/QX、命名配置专属节点+完整配置、小火箭 anytls 单节点/订阅抽样逐字段校验通过；真实设备真实线路缓存**未验证** | **通过**（2026-12-17 真机；ClashX Meta / Quantumult X / Shadowrocket；无截图、QX/SR 版本未记录） | **通过**（真机客户端 + 服务端准备；真实设备真实线路缓存未验证） |
| 13 | 资源退化 | 通过（arm64 原生指令集 + amd64 模拟） | 不适用 | **部分（产品链路 + 旁路）**：产品链路单轮 36 节点真实探测 106.4s；旁路 N1–N6 10 分钟低频 11 轮全部完成（DNS 问题已用临时容器 `--dns` 绕过，23/23 verified），真实 Gemini 页面总 59 次 ≤80；真实长时间高负载与 amd64 原生**未验证** | 不适用 | 受控压测**通过**；10 分钟低频已完成；真实 amd64 硬件与真实长时间高负载**未验证** |

状态口径：**通过** = 在对应证据类别内按用例预期实测满足；**未通过** = 实测不符或存在产品缺陷（受控验收用例无未通过项；发现并修正了 2 项过期验证脚本断言；B-02 Round 1 发现 3 项真实输入/协议兼容阻塞，已在分支 `Billin9/anytls-compat` 修复并补充测试/文档，Round 2 产品链路 23/23 检查通过）；**未验证** = 缺少对应环境或设备证据，不能以其他类别替代勾选。B-02 Round 2 明细见 §2.1、§4.1、§4.2、§4.3 与 `apps/server/verification/real-line/RECORD.md` §0。

## 2. 版本、环境与输入基线

| 项 | 值 / 来源 |
| --- | --- |
| 验收对象版本 | 分支 `Billin9/ph29-delivery`，基线 commit `1d000c7073bfe60bfbd80c48081bdc58558f9196`（含 PH01–PH28 合并）。PH29 未改运行时代码；仅更新 PH25 两处过期验证断言（见第 5 节）、新增交付文档、CI 与 PH29 干净环境 Docker 验证脚本。验收口径核对分支 `Billin9/qa-clarify`（基线 `f937e68`）：O-1 新增启动核对孤儿清单清理及回归测试，其余 D-03/11-B/O-2–O-5 为文档与 fixture 口径对齐，未改产品行为。第 12 组真机验证分支 `Billin9/device-record`（基线 `2d11d7c`，已含 QX 模板四轮修正 `57cbcc7`/`c033fce`/`939fc9d`/`2d11d7c`）：仅新增验证记录与更新交付文档，未改产品运行时逻辑。B-02 真实线路验证分支 `Billin9/real-line-verify`（基线 `498fc79`）：仅新增 `apps/server/verification/real-line/` 验证脚本与记录并更新交付文档，未改产品运行时逻辑。  AnyTLS/字符串端口/同源重复连接去重修复与 B-02 真实复测分支 `Billin9/anytls-compat`（基线 `861473f`）：节点协议/转换/身份（`anytls`）、订阅解析（字符串端口规范化、默认兼容 `anytls`）、来源构建（同源重复连接保留最后一条去重）、测试与文档更新，并小修 `verification/real-line` 脚本完成复测（验证记录 23/23 通过）。 |
| 宿主机环境 | macOS 27.0.1（arm64），Docker 29.8.2（OrbStack Linux arm64 引擎），Python 3.13.10，OpenSSL 4.0.3，Node 宿主 v24.22.1；PH29 记录生成时间 2026-12-16T22:5xZ（2026-12-17 06:5x UTC+8）；验收口径核对复跑 PH25 于 2026-12-17T06:13:20Z（14:13 UTC+8）；第 12 组真机验证于 2026-12-17（Asia/Shanghai）在 macOS（ClashX Meta v1.4.48）与本机局域网连接的 iPhone（Quantumult X、Shadowrocket，版本未记录）完成；B-02 真实线路有界验证于 2026-12-17T09:33:11Z–09:44:49Z（17:33–17:44 UTC+8）在 macOS 27.0.1 arm64 + Docker 29.8.2（OrbStack linux/arm64）完成。  B-02 Round 2 复测于 2026-12-17T10:54:23Z–11:07:54Z（18:54–19:07 UTC+8）在 macOS 27.0.1 arm64 + Docker 29.8.2（OrbStack linux/arm64）完成，耗时 810.7 秒。 |
| 单容器镜像运行环境 | PH29 最终复验镜像 `proxyhub/app:ph29-delivery`（ID `sha256:21c479e532a61d4e2cc255ba733fabdb9ec2ddfa092bd0beaabe65e33fc13154`，`--no-cache` 构建 24.1s，859.6 MiB）；另 PH23 重跑镜像 `proxyhub/app:ph29-e2e`（`sha256:723c8f4c86aa…`，859.6 MiB）及 PH27 镜像 `ph27-arm64`（`sha256:cd9d10ba73ab…`，859.6 MiB）/ `ph27-amd64`（`sha256:8bc480e79c56…`，842.1 MiB）：Node 24.24.0、Mihomo `v1.19.34`、Playwright 1.66.0、`chromium_headless_shell-1259`（Chrome for Testing 160.0.8195.19）、非 root 用户 `proxyhub`（uid 10001）、SQLite schema v5、仅声明 `8080/tcp`。 |
| 脱敏样例基线 | `fixtures/manifest.json`：`fixture_set: proxyhub-v1-ph02`，83 个 fixture 文件；`uv run fixtures/tools/validate_fixtures.py` → **7290 项检查全部通过**（口径核对更新 `cases.json` 05-E/05-G/06-A/07-B/11-B 与 `results-table.md` 后复跑通过）；全部样例使用 `.invalid` / `example.com` / `*.mock.test` 保留域、RFC 5737/3849 文档 IP 与虚构凭据。 |
| 当前自动化测试基线 | 口径核对后 `pnpm check` 通过：契约/后端 275 项（274 通过、1 skipped，skipped 为 `PROXYHUB_SLOW_PROBE_TEST` 按需慢探测；新增 O-1 孤儿清单清理回归 1 项）；前端 Vitest 10 文件 70 通过。`pnpm test:core`（筛选、模板与导入专项）80 通过。`pnpm --filter @proxyhub/web run test:e2e` 18/18 通过。 |
| 主要证据文件 | `fixtures/acceptance/cases.json`、`results-table.md`、`environments.md`、`record-template.md`；`apps/server/test/**`、`apps/web/test/**`、`apps/web/e2e/**`；`apps/server/verification/{pipeline,probe-isolation,e2e,faults,devices,load,regression,delivery,real-line}/`（第 12 组真机验证记录：`devices/REAL-CLIENT-RECORD.md`；服务端准备：`devices/RECORD.md`、`devices/record.json`；B-02 真实线路验证：`real-line/RECORD.md`、`real-line/record.json`）；`docker/RECORDS.md`、`docker/records/*.json`；`packages/contracts/`。 |

### 2.1 证据分类（真实线路、设备、模拟与草图分开记录）

| 分类 | 覆盖内容与边界 | 计入结论的范围 |
| --- | --- | --- |
| **模拟服务 / 受控环境** | PH11 `probe-isolation`（真实 Mihomo v1.19.34 容器 + 受控 HTTP 出口与 stub 目标）、PH19 `pipeline`（FakeProbeKernel/stub 页面）、PH23 `e2e`（单容器 + 真实 Mihomo/Chromium + 受控 Shadowsocks 出口/模拟 Gemini/受控 HTTPS 反向代理）、PH25 `faults`（受控 fetch/执行器/虚拟时钟/临时卷/进程 SIGKILL/SQLite 触发器/ENOSPC）、PH27 `load`（单容器 + 受控模拟网络 + 合成数据）、PH28 `regression` real-instance（真实 Fastify + SQLite + 前端 + 受控执行器）、PH29 `delivery`（干净容器 + 受控网络，36/36）及自动化测试。 | 第 01、03–13 组的模拟/受控/自动化项；不勾选任何真实第三方线路或真机项。 |
| **草图演示（`?mock=`）** | PH28 `mock-demo` 8 项（`mock.sketch_counts`、`mock.sketch_limits`、`mock.states`、`mock.hidden_link_management`、`mock.layout_*`）；`fixtures/acceptance/results-table.md` 与 `sketch-round*.json` 脱敏示例数据。 | 仅核对页面展示、计数与交互（如 246/154/58、上限 4/18/28、暂停/沿用旧版/缓存复测/空结果文案）；不代表真实后端数据或真实设备。 |
| **真实线路（B-02 有界验证）** | **Round 2 产品链路（2026-12-17，分支 `Billin9/anytls-compat`，基线 `861473f`，修复后复测；23/23 检查通过、审计 0、清理完成）**：隔离容器/网络/临时卷与本地 HTTPS 侧车，只读真实 provider（原始 39 条 anytls，全字符串端口、前 4 条连接身份重复）与真实 `https://gemini.google.com/`。原始文件直传导入 HTTP 200/`ok=true`；产品规范化端口并同源保留最后一条去重为 36 条（nodeKey 36/36 一致）；单源真实任务 106.4s 完成 36 探测：`protocolIncompatibleCount=0`、`conversionErrorCount=0`、32 `accessible`、0 `restricted`、4 `unknown`（2 `unrecognized_question_ui` + 2 `timeout`）、31 合格/14 地区、`published_new`；出口观测 34/36（34 唯一出口、无共用、无漂移）。快捷 Clash（14 节点）/QX（14 行）/命名配置专属节点（14 节点）+完整配置字节保真/小火箭 anytls URI+订阅均逐字段通过。DNS：默认容器解析返回 `198.18.0.0/15`，仅临时容器 `--dns` 使用宿主机网关解析 6/6 目标到公网并验证节点端口 TCP，未改宿主机设置。**补充旁路组件（不计产品验收）**：N1–N6 串行 2 轮（12/12 verified，10 `accessible` + 2 `unrecognized_question_ui`）+ 10 分钟低频 11 轮（11/11 verified，10 `accessible` + 1 `unrecognized_question_ui`）；N5/N3 真实出口漂移；任意节点与直连出口重叠标志 `anyNodeExitMatchesDirect=true`（环境相关）；共 23 次真实 Gemini 页面加载，产品+旁路合计 59 次 ≤80。**首次 Round 1（分支 `Billin9/real-line-verify`，基线 `498fc79`）** 曾发现 3 项阻塞（`port` 字符串整源拒收、重复连接身份整源拒收、`anytls` 不在协议兼容表），已在 Round 2 修复并验证；历史记录保留在 `real-line/RECORD.md` §1–§11。**真实反例未遇到/未验证**。详见 `apps/server/verification/real-line/RECORD.md` §0 与 `record.json`。 | 产品链路真实线路导入/解析/探测/排名/发布/四种导出现有证据计入第 02（真实判定分布）/09（真实出口归属与隔离）/12（真实线路导出）/13（10 分钟低频已完成）；真实反例、真实长时间高负载、真实设备真实线路缓存、真实订阅服务端 403/过期、R-01 等仍保持未验证 |
| **设备** | **通过（2026-12-17 真机）**：`apps/server/verification/devices/REAL-CLIENT-RECORD.md`。真实 ProxyHub 服务端代码 + 受控执行器 + 脱敏 fixtures（`sketch-round`/`sketch-round.round2`），`harness.ts --plain-http` 纯 HTTP 测试台（用户态局域网地址，仅限临时测试、不用于生产）；ClashX Meta `v1.4.48`（核心 `Mihomo Meta v1.19.34`）、iPhone Quantumult X（版本未记录）、Shadowrocket（版本未记录）实测导入、刷新、两轮排名、空结果、删除、撤销/失去资格/恢复/重新签发与二维码导入；脱敏截图 0 张（主人口头确认，按决定不另交截图）。**边界**：受控 fixtures、不验证真实第三方线路、真实 Gemini 反例、真实负载与真实 amd64 原生硬件；正式 HTTPS 部署由 PH23/PH29 受控环境验证。 | 第 12 组真机客户端项；服务端准备仍见 PH26 `devices/RECORD.md`（296/296 通过）。 |

## 3. 13 组逐组对照

> 说明：每组「版本/环境」列省略共同基线（见第 2 节）。PH29 汇总的自动化测试在 `1d000c7` 基线 + PH29 工作树通过；验收口径核对在 `f937e68` 基线 + `Billin9/qa-clarify` 工作树复跑 `pnpm check`（275 项：274 通过、1 skipped；前端 70 通过）、`pnpm check:public` 与 fixtures 校验通过；PH25 口径核对复跑为 2026-12-17T06:13:20Z（14:13 UTC+8），详见 `apps/server/verification/faults/RECORD.md`（`record.json` 保留 PH25 原始记录）；PH29 复验记录见 `apps/server/verification/delivery/record.json`。

### 01 偏好和排名

结论：**通过**（离线样例 + 模拟服务；第 01 组环境说明不要求真实线路/设备）。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 01-A | 基线工作树；Node v24.22.1；离线 fixtures + 纯函数测试 | `normal-8c7e.yaml` / `ranking-8c7e.json`：8 条均可访问，jp-08 与 jp-01 共用出口，网页地区 KR/无地区/功能标记假或缺失；预期 7 个出口按延迟排序、jp-08 去重落选、地区差异不计原因、同延迟稳定、同名补后缀。 | `ranking.test.ts` 通过：8→7 顺序 `jp-01(40)…jp-07(100)`，jp-08 仅计 `duplicate`，网页地区不影响分组；`pnpm test:core` 80/80。 | `apps/server/test/ranking.test.ts`；`fixtures/datasets/ranking-8c7e.json`；`fixtures/sources/subscriptions/normal-8c7e.yaml` | **通过** |
| 01-B | 同上 | `zero-pass-restricted-pair.json`：SG 零通过仍保留原因。 | 测试断言通过：零通过地区保留原因计数，同出口慢节点不被快受限节点淘汰。 | `ranking.test.ts`（“快节点受限不淘汰同出口慢节点；地区零通过仍保留原因”）；`fixtures/datasets/zero-pass-restricted-pair.json` | **通过** |
| 01-C | 基线；Node + jsdom 组件测试 | 上限 0、负数、小数、空、溢出、非法字符与取消不改变原值。 | `ranking.test.ts` 覆盖解析/边界抛 `RangeError`；`home.test.tsx` 输入 `0/-1/1.5/abc/99999999999999999999/空` 均保留原值 3，Esc 取消不改值。 | `apps/server/test/ranking.test.ts`（“上限校验…”）；`apps/web/test/home.test.tsx` | **通过** |
| 01-D | 基线；PH23 单容器受控网络；PH28 隔离实例；PH26 服务端；PH27 arm64 受控矩阵；草图 | 固定一轮排名切换 1/3/5/10 及自定义 2；不重新检测；配置订阅按各自上限取值。 | PH23 `home.limit_10`、`configs.provider_limits`（首页 10 时配置仍返回 2/3 节点）、`probe.no_extra_on_reads/tasks`（任务/拉取/探测计数不变）；PH28 `home.real_limit_filtering`（1/3/5/10/自定义 2 → 3/7/11/13/5，任务数不变）、`mock.sketch_limits`（4/18/28）；PH26 六份配置两轮均按 1/5 上限（4/18 节点）；PH27 规模夹具上限 5/10 入选 20/40。 | `apps/server/verification/e2e/RECORD.md`；`regression/RECORD.md`；`devices/RECORD.md`；`load/RECORD.md`；`apps/server/test/ranking.test.ts`、`configs-http.test.ts` | **通过** |
| 01-E | 基线；离线 fixtures | 同出口快节点明确受限、慢节点可访问时保留慢节点。 | `ranking.test.ts` 断言通过：受限节点不参与同出口淘汰，慢节点保留并按延迟参与排名。 | `apps/server/test/ranking.test.ts`；`fixtures/datasets/zero-pass-restricted-pair.json` | **通过** |

### 02 Gemini 访问判定

结论：模拟/受控样例与容器内真实 Chromium 页面**通过**；**产品链路真实 Gemini 判定已执行（2026-12-17 Round 2）**：36 次真实探测 32 `accessible`、0 `restricted`、4 `unknown`（2 `unrecognized_question_ui` + 2 `timeout`）；旁路低频补充 23 次 20 `accessible`、3 未知；**真实反例未遇到/未验证**（无真实受限页/验证码/登录拦截反例）。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 02-A | 基线；Playwright 1.66.0；离线页面 fixtures + 容器真实 Chromium 160.0.8195.19（受控出口） | 未登录、不提交问题；真实提问界面输入框可见、可编辑、可交互；聚焦、输入、清空、未发送。 | `gemini-browser-probe.test.ts` 矩阵通过；PH03 容器自检 29/29 在本地测试页验证新上下文 cookies=0/localStorage=0、点击聚焦、键入 `ProxyHub check 123`、读取一致、Ctrl+A+Backspace 清空、提交计数 0、无外部请求；PH23 端到端 5 个节点经独立 SS 出口/真实 Chromium 判定 4 可访问 1 受限。 | `apps/server/test/gemini-browser-probe.test.ts`；`docker/RECORDS.md`；`apps/server/verification/e2e/RECORD.md` | **通过**（模拟/受控；非真实 Gemini） |
| 02-B | 基线；离线页面 + 受控执行器 | 改变/移除 Gemini 地区、两个内部功能标记为假或缺失，仍通过；分组取出口 GeoIP。 | `gemini-browser-probe.test.ts` 5 个可访问页面（含登录入口、`page_region=KR`、无地区、功能标记假/缺失）均判 `accessible`；`pipeline-single-node.test.ts` 单独切换 Gemini 地区不影响判定/分组/排名资格；PH25 `05-E` 三个变体排名签名一致、全部链接 200。 | `gemini-browser-probe.test.ts`；`apps/server/test/pipeline-single-node.test.ts`；`apps/server/verification/faults/RECORD.md` | **通过**（模拟） |
| 02-C | 基线；离线页面 + 容器真实 Chromium（受控） | 明确受限即落选，即使 HTTP 200 且残留被遮挡输入框。 | `restricted.html`、`restricted-occluded-input.html`（HTTP 200 遮挡）均判 `restricted`；PH23 节点 `A 受限` 判受限且不入选；PH25 05-C/05-F 全拒与唯一节点受限均发布空结果并撤销旧链接；PH26 空结果服务端检查通过。 | `gemini-browser-probe.test.ts`；`fixtures/pages/*`；`apps/server/verification/e2e/RECORD.md`；`faults/RECORD.md`；`devices/RECORD.md` | **通过**（模拟/受控） |
| 02-D | 基线；离线页面 + PH27 arm64 单容器受控网络 | 验证码、登录拦截、超时、空白、仅静态标题、HTTP 200 未渲染、无法判明 → 暂时无法确认。 | `gemini-verdict-matrix.json` 14 项（5 可访问、2 受限、7 未知）与合成页面（服务不可用、HTTP 500、主线程卡死、登录表单、延迟渲染等）全部按预期；PH27 `timeout30` 慢页面 35s 延迟在约 30.184s 归 `unknown/timeout`、整轮正常、只发布快速节点。 | `gemini-browser-probe.test.ts`；`fixtures/datasets/gemini-verdict-matrix.json`；`apps/server/verification/load/RECORD.md` §6 | **通过**（模拟/受控） |
| 02-E | 基线；模拟样例 vs 真实反例；B-02 真实线路复测（2026-12-17，分支 `Billin9/anytls-compat`，基线 `861473f`） | 真实反例与模拟样例分开列出；真实 Gemini 页面未登录、不提交问题。 | 模拟样例见 02-A–D。B-02 Round 2 产品链路：36 条真实 anytls 探测 32 `accessible`、0 `restricted`、4 `unknown`（2 `unrecognized_question_ui` + 2 `timeout`），真实受限/验证码/登录拦截反例**未遇到/未验证**；旁路低频补充 23 次 20 `accessible`、3 `unrecognized_question_ui`，**0 受限**；真实出口漂移在旁路 N5/N3 观测（产品链路 34 个观测出口无漂移），直连出口重叠标志 `anyNodeExitMatchesDirect=true`。首次 Round 1 阻塞与旁路结果保留在 `RECORD.md` §1–§11。 | 本表 §2.1“真实线路”；`apps/server/verification/real-line/RECORD.md` §0、`record.json`；`pipeline/RECORD.md`、`e2e/RECORD.md`、`load/RECORD.md` 的未覆盖声明 | **模拟/受控通过；产品链路真实判定已执行**；真实反例**未验证**（未遇到） |

### 03 模板保真

结论：**通过**（离线模板样例 + 模拟/隔离实例；真实客户端缓存行为见第 12 组真机验证记录）。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 03-A | 基线；离线模板 + PH23 e2e + PH26 服务端 | 两格式单项自动选、多项由人单选。 | `templates.test.ts` 覆盖 `auto_select`/`multi_select`；PH23 `configs.template_preview`、PH26 `templates.preview.clash_auto/qx_selected_line` 通过；`configs-http.test.ts` 模板目录/预览通过。 | `apps/server/test/templates.test.ts`、`configs-http.test.ts`；`e2e/RECORD.md`；`devices/RECORD.md` | **通过** |
| 03-B | 基线；离线模板 + 受控/隔离实例 | BOM、换行、引号、注释、参数、备用源逐字比较；仅改选中 URL 字节范围。 | `templates.test.ts` 逐字节替换全部 15 个模板目标通过，BOM+CRLF 十六进制核对；PH23 `configs.byte_fidelity`；PH26 六份配置 `byte_exact`、QX BOM/CRLF/备用行保留、两轮完整配置哈希稳定。 | `templates.test.ts`；`fixtures/templates/index.json`；`e2e/RECORD.md`；`devices/RECORD.md` | **通过** |
| 03-C | 基线；离线模板 | QX 同域名、无标签、重复标签按原文件行号单选，保留项未变。 | `templates.test.ts` 覆盖 `multi-remote-same-domain.conf` 行号 15/16/17/18 单选与其余字节不变；PH26 `qx_selected_line` 精确到 line:13；`configs-http.test.ts` 同名文件单选通过。 | `templates.test.ts`；`fixtures/templates/qx/*`；`devices/RECORD.md` | **通过** |
| 03-D | 基线；离线模板 + PH26 服务端；2026-12-17 真机（ClashX Meta） | 显式指定、重复使用或省略 `path` 原样保留，缺省不补写，界面无路径冲突检测/提示。 | `templates.test.ts` `path` 显式/重复/省略三种情形均保留原样；PH26 `path_preserved`/`path_omitted`、`no_path_warning` 通过；真机共享缓存行为已由第 12 组实测：Clash 显式同 `path` 共用 `shared-provider.yaml`，省略 `path` 按 URL MD5 独立缓存，上限 1↔5 切换/刷新立即更新（见 `devices/REAL-CLIENT-RECORD.md`）。 | `templates.test.ts`；`apps/server/verification/devices/RECORD.md`；`devices/REAL-CLIENT-RECORD.md` | **通过**（服务端/模板 + 真机缓存观察） |
| 03-E | 基线；离线模板 | 无目标、重复键、共享引用歧义、敏感请求头阻止保存。 | `templates.test.ts`、`configs-http.test.ts` 覆盖四类拒绝原因且错误不泄露模板内容；说明：QX 格式无 YAML 锚点/请求头，`shared_reference_ambiguity` 与 `sensitive_headers` 仅 Clash 样例覆盖（`fixtures/README.md` 已登记该格式假设）。 | `templates.test.ts`；`configs-http.test.ts`；`fixtures/README.md`；`fixtures/templates/clash/reject-*.yaml` | **通过**（按已登记假设） |
| 03-F | 基线；离线模板 + 隔离实例 | 预览不访问外部资源，隐藏凭据与参数。 | `templates.test.ts` 断言解析/预览期间外部请求 0；`configs-http.test.ts` 脱敏预览隐藏 URL/参数/凭据；PH23 `configs.template_preview` 通过。 | `templates.test.ts`；`configs-http.test.ts`；`e2e/RECORD.md` | **通过** |

### 04 故障回退

结论：受控/虚拟时钟/注入场景**通过**；真实第三方订阅源、真实宿主机掉电与真实磁盘写满**未验证**。B-02 Round 2 真实线路复测的订阅源为本地临时 HTTPS 侧车（仅 200），不能代表真实第三方订阅服务端的过期/403/限流行为。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 04-A | 基线；PH25 受控 fetch 桩 + PH28 隔离实例 | 首次拉取失败且无缓存：明确提示、不产生假结果。 | PH25 `multi-source` 5/5 含 `04-A-first-fetch-fail-no-cache`（`failed_no_cache`、无假结果、恢复后成功）；`sources-cache.test.ts`；PH28 `home.real_no_cache`。 | `faults/RECORD.md`；`apps/server/test/sources-cache.test.ts`；`regression/RECORD.md` | **通过**（受控） |
| 04-B | 基线；PH25 临时卷 + 虚拟时钟；PH27 arm64 受控容器 | 200 条后订阅 403 失效，重启跨 03:00 UTC+8 仍复测 200 条；原落选可重新入选；成功时间不变、发布时间更新。 | PH25 `04-B-import-200` 200 条（120 可访问/50 受限/30 未知/90 排名）；02:59:50→03:00:10 UTC+8 重启后定时任务用缓存复测全部 200 条；原落选「狮城 受限 01」重新入选（121/49/30、91 排名）；来源 `lastSuccessAt` 保持 18:50Z、发布时间更新；PH27 慢源/坏压缩等 28/28。 | `faults/RECORD.md` §4–5；`apps/server/verification/faults/record.json`；`apps/server/test/sources-cache.test.ts` | **通过**（虚拟时钟/受控；真实断电未验证） |
| 04-C | 基线；PH25 受控 fetch 桩 + 临时卷 | 换链失败保留原链接/缓存/成功时间；有效 v2 清单原子替换并撤下消失项。 | 换链 404/corrupt 未切换、原数据不变；有效 v2 清单 199 条替换，旧小火箭 `#Y6GLZL` 404/revoked，新增 DE21 可签发 `#M69ZNR`；`sources-management.test.ts` 覆盖。 | `faults/RECORD.md` §4–5；`apps/server/test/sources-management.test.ts` | **通过**（受控） |
| 04-D | 基线；PH25 SQLite 触发器/StorageFs ENOSPC；PH27 arm64 受控网络 | 空列表、损坏、不完整、写入失败（DB/文件写满）整源拒收，缓存/哈希/成功时间/单文件不变。 | PH25 cache 23/23（空/坏/不完整/超时/DB 写满/ENOSPC 均拒收且 200 条缓存不变）；PH27 faults 6 模式 28/28：`bad-gzip`（解压失败）、`entries-over`（5,001 条）、`bytes-over`（>4 MiB）、`decompressed-over`（>8 MiB）、`corrupt`、`slow`（35s→30s 超时）均 `failed_using_cache`、旧缓存复测通过、其他来源不受影响。 | `faults/RECORD.md` §4；`load/RECORD.md` §5；`apps/server/test/sources-cache.test.ts`；`apps/server/test/subscription-fetch.test.ts` | **通过**（受控注入） |
| 04-E | 基线；PH25 三来源受控环境；PH23 e2e；PH27 矩阵 | 仅更新单个来源时其余来源拉取时间/结果不变；合并去重后按各配置上限取值。 | PH25 `multi-source` 5/5：仅 B 更新 v2 时拉取次数 A/B/C=1/2/1，A/C 成功时间保持 20:00Z、B 为 20:20Z，任务只探测 B 的 2 个节点；b-jp-1 404/revoked，连接未变的 b-us-1 200；上限 1/5 配置返回 2/7 节点；PH27 10/100 份订阅读取节点数一致、检测页面请求不随订阅数增加。 | `faults/RECORD.md` §4–5；`e2e/RECORD.md`；`load/RECORD.md` §4 | **通过**（受控） |
| 04-F | 基线；PH25 删除最后来源；PH28 隔离实例真实后端 | 删除最后一条来源后清空发布结果并引导添加订阅源。 | PH25 更新断言后 103/103 通过：删除后来源 0、缓存文件移除、发布地区 0；首页回到 `unpublished` + `unpublishedReason=no_sources`（发布批次为 `all_rejected` 空结果、发布时间更新）；PH28 `sources.real_delete_last`、`home.real_all_disabled`（D-01 修复）通过。 | `faults/RECORD.md` §4–5（PH29 已同步口径）；`regression/RECORD.md` §3；`apps/server/verification/faults/scenarios/cache.ts` | **通过**（受控/隔离实例） |

### 05 发布一致性

结论：**通过**（受控 + 虚拟时钟；无真实线路要求；O-2/O-3 已核对符合发布决策表并完成口径对齐）。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 05-A | 基线；PH25 虚拟时钟 + 门闩执行器 | 单源重复、B/C 排队并集、全量覆盖、删除 B、停用/启用、延迟回包、取消、过期版本、持续触发、换链旧版本迟到写回。 | PH25 publishing 23/23：同源重复去重；B/C 排队取并集；全量覆盖显示「已并入全量检测」且实际全量 8 节点；取消后迟到回包 `TASK_CLOSED`；换链后旧版本写回被拒（`VERSION_CONFLICT`；来源停用等状态变化为 `STATE_CONFLICT`，均不写回，**O-5 已复核**）；`scheduler.test.ts`/`scheduler-api.test.ts` 覆盖。 | `faults/RECORD.md` §4、§9.3；`apps/server/test/scheduler.test.ts`、`scheduler-api.test.ts` | **通过**（虚拟时钟/受控） |
| 05-B | 基线；PH25 固定出口与 A→B→A 数据集 | 同一出口去重胜者 A→B→A，旧单节点地址永久失效。 | PH25 `05-B` 通过：第 1 轮 A `#69BVVR` 200 → 第 2 轮 B 胜出 A 404/revoked → 第 3 轮 A 再胜仍 404，新 A `#4RCFE5` 200；`publishing.test.ts`/`links.test.ts` 覆盖。 | `faults/RECORD.md` §5.2；`apps/server/test/publishing.test.ts`、`links.test.ts` | **通过** |
| 05-C | 基线；PH25；PH27 arm64 受控容器 | 整轮中断、全未知、全拒、混合下的时间与资格；整轮截止/取消/内核异常不部分发布。 | PH25 05-C 通过：全未知保持旧时间；全拒发布空结果并撤销旧链接；混合仅保留未知范围旧项；`engine_exit` 中断撤下明确落选、其余沿用旧时间；PH27 early 场景 deadline/cancel/kernel 均 carried_over、不发布早到项、原发布时间保持、旧 keep 200/lose 404、迟到等待后快照不变、原卷重启一致；`scale-scenarios.test.ts`。 | `faults/RECORD.md` §4–5；`load/RECORD.md` §7；`apps/server/test/publishing.test.ts`、`scale-scenarios.test.ts` | **通过** |
| 05-D | 基线；PH25 固定旧排名 A/B | A 全未知、B 本轮通过：单更只处理 A 并沿用旧 A；全量正常结束只发 B、A 单节点链接永久失效、A 原始缓存不丢。 | PH25 `05-D-single-A` / `05-D-full` 通过：单更只探测 A 3 条、保留 A/B 旧结果与 20:02Z 时间；同 profile 全量只发 B 3 节点、A 3 条小火箭 404/revoked、A 缓存 3 条保留；`publishing.test.ts` 覆盖同场景。 | `faults/RECORD.md` §4–5；`apps/server/test/publishing.test.ts` | **通过** |
| 05-E | 基线；PH25 三个页面变体 | 单独改变/移除 Gemini 地区字段或内部标记为假，排名、分组与已发单节点链接不变。 | PH25 `05-E-*` 通过：三个变体排名签名与基线一致、6 节点、全部链接 200、分组取出口 GeoIP。**O-2 已核对**：验收 05-E 与设计仅要求排名、分组和已发链接不变；本轮正常完成且有通过项，按发布决策表 `published_new` 更新 `publishedAt` 与节点确认时间，符合设计意图；旧记录“旧发布时间不变”为误读，已修正 fixture 与记录口径。 | `faults/RECORD.md` §4、§9.3 O-2；`apps/server/test/publishing.test.ts` | **通过**（O-2 已关闭） |
| 05-F | 基线；PH25；PH26 服务端 | 唯一节点明确受限时发布空结果并使其旧链接失效。 | PH25 `05-F` 通过：`only-1` 小火箭 404/revoked，原始缓存 1 条保留，发布空结果；PH26 空结果：首页 `published_empty`、0 可排名、四份配置专属节点返回空、完整配置字节不变、所有小火箭失效率。 | `faults/RECORD.md` §5；`devices/RECORD.md` §5 | **通过** |
| 05-G | 基线；PH25 固定出口/延迟故障数据 | 网页确认可访问但出口轮换或延迟超时不发布新资格；核对旧结果沿用与显示时间；全拒与全未知分别测试。 | PH25 `05-G-*` 通过：网页判定保持 `accessible`、排名资格 `unconfirmed`（`egress_changed`/`latency_failed`），未误报受限；全未知分支在 05-C 验证沿用旧结果。**O-3 已核对**：同轮其他 5 节点通过且任务正常结束时按 `published_new` 发布其余 5 项、`A 东京 01` 旧链接 404，符合发布决策表；旧结果沿用仅在本次范围内无通过项且旧记录仍有资格时触发，已对齐 fixture/记录口径。 | `faults/RECORD.md` §9.3 O-3；`apps/server/test/pipeline-single-node.test.ts`、`probe-attribution.test.ts` | **通过**（按发布决策表；O-3 已关闭） |

### 06 重启与旧卷恢复

结论：受控容器/临时卷/进程级断电场景**通过**；真实宿主机掉电与真实磁盘写满**未验证**。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 06-A | 基线；PH25 临时卷 + worker SIGKILL + SQLite 触发器 + ENOSPC | 写清单、发布、撤销前后断电与写满；无法核实时暂停受影响资源。 | PH25 recovery 32/32（口径核对后复跑）：6 个断电点（写清单前/rename 后、发布+撤销事务提交前、撤销事务提交前、撤销提交后、任务完成待发布）、DB 写满、清单不可读、文件 ENOSPC 均通过；发布时间保持、活动批次保留、受影响资源按范围暂停（`suspended`/`503 DISTRIBUTION_SUSPENDED`）、恢复后解除暂停并补发布。**O-1 已修复**：清单 rename 后、DB 提交前断电遗留的完整未引用孤儿 v2 JSON 在启动核对时清理，重启后仅保留被引用 v1 文件（无 `.tmp`），新增 `publishing.test.ts` 回归。**O-4 已核对**：清单不可读时按来源暂停，首页显示范围/原因、小火箭 503 `DISTRIBUTION_SUSPENDED`；不可核实节点已移出活动批次，聚合快捷地址不包含这些节点（单一来源时返回 200 空内容），符合 `suspensionBlocksLink` 约定。 | `faults/RECORD.md` §6、§9.3 O-1/O-4；`apps/server/test/publishing.test.ts`、`storage-concurrency.test.ts`；`apps/server/src/links/README.md` | **通过**（进程级模拟；真实断电/写满未验证；O-1/O-4 已关闭） |
| 06-B | 基线；PH25 临时卷；PH29 干净容器（`proxyhub/app:ph29-e2e`） | 原卷重启/原数据卷重建容器保留有效地址；普通改密/重置不换发。 | PH25 矩阵通过；PH29 `restart.same_container`、`restart.recreate_same_volume` 通过：同容器重启与原卷重建后会话仍 `authenticated`、来源缓存 3/2、快照 `published`、快捷地址 200（2 节点）且重复签发复用同一 URL/短编号；`restart.not_isolated` status 正常；PH25 日常改密/宿主机重置不改撤销记录、旧地址保持 200。 | `faults/RECORD.md` §7；`apps/server/verification/delivery/record.json`（checks `restart.*`） | **通过**（受控 + 真实容器） |
| 06-C | 基线；PH25 临时卷副本 + 宿主机 CLI；PH29 真实容器 + 旧卷副本 + `docker/recovery.sh` | 恢复撤销前备份：旧密码、旧会话与已撤销地址不得自动恢复；隔离确认前首次请求、取消、换发中断重启均不开放；有可信记录时按记录还原。 | PH25 06-C 通过：隔离后全部请求 503 `RECOVERY_ISOLATED`、取消保持隔离、换发中断重启保持隔离、可信记录还原后旧备份密码 401/旧会话失效/已撤销地址保持 404/有效地址 200。PH29 容器级 `recovery.trusted.*` 通过：旧卷离线 `recovery-cli isolate` → 首次请求 health/root/登录/旧会话/管理接口/旧地址全部 503 + `no-store` + 无 Cookie；`docker/recovery.sh recover --trusted-record` 退出码 0、输出无密码/令牌/哈希；恢复后旧密码 401、可信密码 200、旧会话 401、旧快捷地址 404、备份后新建地址 200（2 节点）、来源缓存与发布结果保留。 | `faults/RECORD.md` §7；`apps/server/verification/delivery/RECORD.md`；`apps/server/test/recovery.test.ts`、`recovery-http.test.ts` | **通过**（受控临时卷 + 真实容器） |
| 06-D | 基线；PH25；PH29 真实容器 + 旧卷副本 | 无法核实撤销状态时经宿主机确认重设密码、清除会话并换发全部旧快捷/完整/内嵌/单节点地址；重新登录领取新地址；仅原卷重启/普通改密不换发。 | PH25 06-D 通过：换发后旧密码 401、旧会话 anonymous、8 条旧地址全部 404，5 条新地址 200，完整配置正文引用新专属地址且不含旧令牌；原始清单/模板/配置/发布时间/偏好保留，`last_action=reissued`；换发中断重启保持隔离、整体回滚无部分换发。PH29 容器级 `recovery.reissue.*` 通过：隔离首次请求全部 503；确认换发退出码 0、无密钥泄露；新密码 200、旧密码 401、旧会话 401、旧快捷地址 404；新换发快捷地址（同客户端/上限）为新 URL/新短编号且 200（2 节点）；来源 3/2、快照 `published`、`last_action` 确认换发全部链接。 | `faults/RECORD.md` §5–7；`apps/server/verification/delivery/RECORD.md`；`apps/server/test/recovery.test.ts` | **通过**（受控临时卷 + 真实容器） |

### 07 多标签独立性

结论：**通过**（真实隔离实例后端 + 构建前端 + Chromium；不依赖真实线路/设备；D-03 已按设计关闭）。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 07-A | 基线；PH28 real-instance（真实 Fastify + SQLite + 前端，受控执行器/订阅源）；PH23 e2e；PH26 | 同模板创建同名每地区 1/5 配置，B 改首页到 10，重开仍保留且编号不同；删除一份后 B 改 3 不复活。 | PH28 `config.multitab_create_first/two_same_name`（短编号/地址/专属节点均不同）、`config.multitab_home_limit_isolated`（标签 B 改 10 后配置仍 1/5，A 刷新后首页 10/入选 13）、`config.multitab_delete_cancel_confirm`、`config.multitab_no_resurrection` 通过；PH23 `configs.independent`、PH26 六份配置身份/地址独立（6/6）。 | `apps/server/verification/regression/RECORD.md` §2；`e2e/RECORD.md`；`devices/RECORD.md`；`apps/server/test/configs-http.test.ts` | **通过** |
| 07-B | 基线；PH28 real-instance + Chromium | 改名、重复点击、取消、禁用本地存储、复制失败、保存失败。 | PH28 `config.rename_keeps_link`、`config.duplicate_submit`（同 UUID 幂等键只新增 1 条）、`config.save_failure_form`、`config.save_500_confirm_retry`、`config.copy_failure_retry`、`config.local_storage_disabled` 通过；禁用本地存储时无 `pageerror` 且可查看/新建。**D-03 已关闭**：验收 07-B 仅要求测试禁用本地存储；设计采用服务端持久化，产品未使用 `localStorage`/`sessionStorage`，本地存储提示仅存在于草图演示，已对齐 fixture 07-B 与回归记录，移除“需提示”的要求。 | `regression/RECORD.md` §2–3；`apps/web/e2e/ph28-regression.spec.ts`；`apps/web/test/subscriptions.test.tsx` | **通过**（D-03 已关闭） |
| 07-C | 基线；PH28 real-instance；服务端幂等测试 | 提交后丢响应，关闭重开用同一标识确认仅新增一条；再次复制不生成第二条。 | PH28 `config.lost_response_retry`（显示“正在确认保存结果”、同操作标识重试返回同一记录并定位短编号）、`config.lost_response_reopen`（关闭重开列表仅一条、再次复制同一地址、不新增记录）通过；`configs-http.test.ts` 幂等/重放/410 等通过。 | `regression/RECORD.md` §2；`apps/server/test/configs-http.test.ts` | **通过** |

### 08 状态、窄屏与键盘

结论：**通过**（真实隔离实例 + Chromium 测量 + 草图演示）；真实屏幕阅读器与真机系统字号放大**未验证**。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 08-A | 基线；PH28 real-instance + Chromium；草图演示 | 从未添加、全部停用、失败无缓存、旧结果、新版空结果进入操作。 | PH28 `home.real_unpublished_no_sources`（无复制按钮）、`home.real_no_cache`、`home.real_all_disabled`（D-01 修复后通过）、`sources.real_delete_last`、`home.real_all_rejected`（0 入选、8 受限说明、可查看明细、无复制入口）、`mock.states`（沿用旧版/暂停/缓存复测/单源混合文案计数）均通过。 | `apps/server/verification/regression/RECORD.md` §2–3；`regression/screenshots/17–21`；`apps/web/e2e/ph28-regression.spec.ts` | **通过**（真实实例 + 草图演示） |
| 08-B | 基线；PH28；PH23 e2e | 慢请求时关闭重开进度；断网及 500 显示下一步。 | PH28 `sources.real_create_errors`、`errors.real_500_offline`（500/断网可读错误与重试并恢复）、`home.real_all_rejected` 明细入口；PH23 `ui.full_flow` 关闭重开任务进度、`tasks.reopen_same`、`tasks.source_reopen.*` 通过；`integration-flow.test.ts` 任务延迟期间重开查询。 | `regression/RECORD.md` §2；`e2e/RECORD.md`；`apps/web/e2e/sources.spec.ts` | **通过** |
| 08-C | 基线；PH28 Chromium（1280×900、390×844、320、200% 等价视口 640×450）；28 张截图 | 390×844、320、长 IPv6、200% 字号、焦点、Esc、触控、对比度；暂停/旧结果/缓存复测说明。 | PH28 通过：真实/草图 390×844 首屏两个复制按钮（bottom 332）、管理链接（382）、首组 5 节点（722）完整可见；桌面 2 列；320 与长 IPv6 无横向滚动（行高 47px）；200% 等价视口 `scrollWidth=640`；12 个界面最低对比度 **4.58:1**、触控最小 **44px**；弹窗初始焦点/inert/12 次 Tab/Esc 逐层返回、`role=status`、D-02 修复后菜单焦点正确。 | `regression/RECORD.md` §2、§5；`regression/screenshots/*.png`；`apps/server/verification/regression/record.json` | **通过**（Chromium 测量；未用真实屏幕阅读器） |
| 08-D | 基线；PH28 草图演示；PH25 后端语义 | 暂停、旧结果、缓存复测通过三种状态说明与标识/计数。 | PH28 `mock.states` 核对草图演示的沿用旧版（数量/来源/最早确认时间/原因/「上次通过」）、暂停（范围/原因/开始时间/无复制入口）、缓存复测、单源混合与空结果文案；PH25 后端状态/令牌/可见响应通过。注：真实实例未单独构造暂停与沿用旧版批次的前端展示（真实实例检查覆盖其余状态）。 | `regression/RECORD.md` §2、§6；`faults/RECORD.md` §5–7 | **通过**（展示按草图演示核对；真实实例暂停批次展示待补） |
| 08-E | 基线；PH28 草图演示；`integration-flow.test.ts` | 草图 246 检测、154 可访问、58 可排名出口，上限 1/5/10 入选 4/18/28；原因独立计数、每候选只计一个最终原因；全拒仍可看原因；无来源不显示旧节点。 | PH28 `mock.sketch_counts`、`mock.sketch_limits`：246 / 154 / 58；上限 1/5/10 入选 4/18/28、超出 54/40/30；受限 59、未知 33、地区未知 1、出口变化 6、延迟失败 4、出口重复 85；`integration-flow.test.ts` 断言 246=154+59+33 且原因互斥；PH27/PH23 修复后首页计数口径与草图一致。 | `regression/RECORD.md` §2；`apps/web/e2e/ph28-regression.spec.ts`；`apps/server/test/integration-flow.test.ts`、`ranking.test.ts` | **通过**（草图 + 单元/集成） |

### 09 隔离与探测归属

结论：受控网络 + 真实 Mihomo/Chromium 内核 **通过**；B-02 Round 2 产品链路对 36 条真实 anytls 中 34 条完成真实出口观测（34 唯一出口、无跨节点共用、前后一致、漂移 0；2 项超时未观测），真实出口归属/隔离已在产品任务/发布链路内验证；旁路低频补充 N1–N6 23/23 归属 `verified`、N5/N3 真实出口漂移（直连出口重叠标志 `anyNodeExitMatchesDirect=true`，环境相关）。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 09-A | PH11：真实 Mihomo v1.19.34 容器（linux/arm64）+ 受控出口 A/B（80/220ms）+ stub 目标；PH19：FakeProbeKernel/stub；PH23 真实 SS+Mihomo+Chromium；PH27 高并发 | 两个可控出口交错探测与故意延迟，核对出口、页面、毫秒数归属；串行 A→B→A、长连接与迟到响应。 | PH11 59/59：31 条归属记录（29 verified、2 按预期 unknown），31/31 真值日志一致，交错 A/B 与串行 A→B→A 全部匹配、`probe_id` 唯一，长隧道释放关闭 `closedConnections=1`、迟到响应归 unknown 且不污染后续，直连泄漏 0；PH19 4 节点 3 探测/1 静态跳过、12 次请求、错配 0、迟到写入 0、活动绑定 0；PH23 每节点独立绑定（5 节点×独立 SS 通道、8 连接/4 出口/2 页面/2 延迟）；PH27 200/2000 候选归属与计数一致。 | `apps/server/verification/probe-isolation/RECORD.md`；`pipeline/RECORD.md`；`e2e/RECORD.md`；`load/RECORD.md` | **通过**（受控 + 真实内核） |
| 09-B | PH11 真实内核 + 受控网络；`outbound.test.ts`/`node-binding-manager.test.ts`；PH23 暴露面检查 | DNS 变化、双栈目标限制、内部控制端口不可外达、策略丢失停止外连；记录内核版本、平台、权限。 | PH11：控制接口无密钥/错密钥 401；控制/DNS 守卫/探测监听器均 127.0.0.1，同网容器访问 refused；`docker port` 空；`dyn.lab` TTL=0 逐连接解析，私网/混合双栈 502 且目标日志 0；AAAA-only 经 IPv6 成功、`ipv6:false` 时 502 无回退；外部改成 `MATCH,DIRECT`/移除节点/监听器→`policy_lost`/`proxy_missing`，死节点 502 无直连；PH23 容器内非回环监听仅 `0.0.0.0:8080`，Mihomo 控制仅回环且不可从外部访问。 | `probe-isolation/RECORD.md` §§1–3；`e2e/RECORD.md`（exposure）；`apps/server/test/outbound.test.ts`、`node-binding-manager.test.ts` | **通过**（受控 + 真实内核；真实生产 DNS/系统缓存未验证） |
| 09-C | PH11 真实内核；`probe-attribution.test.ts`、`pipeline-executor.test.ts` | 串行 A→B→A、复用长连接并延迟上次响应，核实调用端与内核不串用出口，归属不明归未知。 | 见 09-A：PH11 长连接/迟到/串行全部通过；`probe-attribution.test.ts` 覆盖 `probe_id` 不匹配/缺失、超时与迟到响应丢弃、策略丢失中止并归未知；`pipeline-executor.test.ts` 覆盖并发上限 12/浏览器 2/单节点 1 页、单页/单项超时与取消回收。 | `probe-isolation/RECORD.md` §3；`apps/server/test/probe-attribution.test.ts`、`pipeline-executor.test.ts` | **通过** |
| 09-D | PH19 受控执行器；PH25 05-G；PH27 受控；单元测试 | 页面可访问但出口漂移/地区不足/延迟无效只影响排名资格，不能误报访问受限。 | PH19 N3 egress_changed 保留网页通过、排名资格 `egress_changed`；`pipeline-single-node.test.ts` 按序区分出口无法确认/变化/地区未知/延迟失败；`probe-attribution.test.ts` 覆盖；PH25 05-G `web=accessible`、资格 `egress_changed`/`latency_failed`；PH27 矩阵延迟失败按 `latency_failed` 计数。 | `pipeline/RECORD.md`；`faults/RECORD.md` §5；`load/RECORD.md` §4；`pipeline-single-node.test.ts`、`probe-attribution.test.ts` | **通过**（模拟/受控） |
| 09-E | PH19；离线 fixtures；单元测试 | 全部协议不兼容明确落选；转换异常归未知；静态跳过出口/地区显示未观测。 | PH19 N4 hysteria2 → `protocol_incompatible`、`not_probed`、出口/地区未观测、0 请求；`nodes.test.ts` 覆盖协议兼容表与转换异常；`ranking.test.ts` 断言静态不兼容明确落选、转换异常未知且不误报受限；`pipeline-single-node.test.ts` 一致。 | `pipeline/RECORD.md`；`apps/server/test/nodes.test.ts`、`ranking.test.ts`、`pipeline-single-node.test.ts` | **通过** |
| 09-F | PH11 真实内核 + 受控出口；PH23 e2e；PH27；单元测试 | 各节点独立绑定；重载/移除/策略丢失不直连或切换；核实 IPv4、IPv6、DNS 缓存变化与实际连接地址；出口查询/网页耗时/Mihomo 延迟只用最后一项排名。 | PH11 独立监听器/代理名与真值日志核对、重载移除/策略丢失 fail-closed、IPv4/IPv6/DNS 变化、延迟仅 Mihomo API 结果；`node-binding-manager.test.ts` 覆盖目标校验/回滚/长隧道/端口隔离；PH23 `probe.node_isolation_counts`、`probe.source_fetches`；PH27 2000 候选单节点并发峰值 1、延迟失败按 5s 延迟目标超时。 | `probe-isolation/RECORD.md`；`e2e/RECORD.md`；`load/RECORD.md` §4；`apps/server/test/node-binding-manager.test.ts` | **通过**（受控 + 真实内核；真实第三方协议种类未验证） |

> B-02 真实线路归属观察（Round 2，2026-12-17，`apps/server/verification/real-line/RECORD.md` §0.2、§0.4）：产品链路节点绑定独立 Mihomo 监听器，36 探测中 34 个观测到真实出口（34 唯一出口、无跨节点共用、前后一致、漂移 0；2 项单项/页面超时未观测，归属未知 2）；旁路低频补充对 N1–N6 完成串行 2 轮与 10 分钟低频 11 轮（23/23 归属 `verified`，无共用出口），观测到 N5/N3 真实出口漂移；容器直连基线出口 D1（地区 gb）可用，6 个选点节点中 1 个出口与直连出口相同（`anyNodeExitMatchesDirect=true`，环境相关）；DNS 通过临时容器 `--dns` 使用宿主机网关解析到公网。首次 Round 1（阻塞时）结果见 §1–§11。

### 10 管理和分发权限

结论：**通过**（隔离实例 + 单容器受控网络；真机导入不属于本组通过依据，已由第 12 组真机验证覆盖）。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 10-A | PH28 real-instance + 虚拟认证时钟；PH25；PH29 容器 | 未初始化、登录限流、未保持/30 天边界、退出、改密、重置、跨站写入拒绝、无管理会话访问。 | PH28 23 项 auth 检查通过：未初始化仅引导、8 个管理接口 401；`docker/admin-password.sh init` 成功且输出不含密码；跨站/缺失 Origin/`cross-site` 403 `CSRF_REJECTED`；未勾选会话 Cookie 无 Max-Age、12h 边界；勾选 Max-Age=2592000、30 天边界；退出只撤销当前会话；改密后旧会话/旧密码 401、新密码 200；连续 3 次错误 429 + `Retry-After: 30`，31s 后恢复；PH25 `10-A-*` 通过；PH29 容器 init + 跨站 403 通过。 | `regression/RECORD.md` §2；`faults/RECORD.md` §4；`delivery/record.json`（`admin.*`、`trusted_base.*`）；`apps/server/test/auth*.test.ts` | **通过** |
| 10-B | PH23 单容器 e2e；PH28；PH25；PH29 | 反向代理缓存、日志、基址、令牌隔离与改密不影响订阅。 | PH23 `security.trusted_https`、`security.sensitive_headers`（`Cache-Control: no-store`/`Pragma: no-cache`/`nosniff`、代理 `x-proxy-cache: BYPASS`）、`security.logs_no_tokens`（代理与应用日志均无令牌，含 `[REDACTED]`）、`security.tokens_present`；PH28 订阅令牌不能管理或跨资源、退出/改密后有效订阅仍匿名 200 内容不变；PH25 `10-B-*`；PH29 可信 HTTPS 基址生成链接、容器日志无密码/令牌、`logs.no_secrets`。 | `e2e/RECORD.md`；`regression/RECORD.md` §2；`faults/RECORD.md` §4；`delivery/record.json`；`docker/nginx-proxy.conf.example` | **通过** |
| 10-C | PH23；PH25；PH28；PH29 | 快捷地址 1→5→1 复用；同名不同编号；提交超时重试仍一份；撤销后迟到重试不重建。 | PH23 `links.quick.reuse`（1→5→1 同 URL/短编号）、`configs.idempotent`、`configs.independent`；PH25 `10-C-quick-reuse`、`10-C-config-idempotency-and-same-name`（重放 `replayed=true`，删除后迟到创建 410 `RESOURCE_REVOKED`）；PH28 `links.quick_reuse_and_revoke`；PH29 重建后快捷地址复用同 URL/短编号。 | `e2e/RECORD.md`；`faults/RECORD.md` §4–5；`regression/RECORD.md` §2；`delivery/record.json`；`links-management-http.test.ts`、`configs-http.test.ts` | **通过** |
| 10-D | PH23；PH25；PH28；PH26 服务端；2026-12-17 真机（Shadowrocket） | 第 3 名小火箭链接上限 5→1 后仍可管理链接复制、取消、确认撤销，原地址失效且改回 5 不复活；范围/失效影响清晰。 | PH23 `shadowrocket.link_qr`/`reuse`；PH28 `links.shadowrocket_issue_hidden`（二维码可见、Esc 焦点返回）、`links.hidden_manage_revoke`（管理链接复制/取消/确认撤销，原地址 404 且禁缓存）、`links.revoked_not_resurrected`（改回 5 仍失效，重新生成新短编号/地址）；PH25 `10-D-third-place-rocket-revoke`；PH26 服务端小火箭隐藏/撤销/失去资格/重新入选全部通过。真机 Shadowrocket 实测（东京 03、新加坡 03）：仅上限隐藏仍可刷新/使用；主动撤销后旧地址失效且改回 5 不恢复；失去资格后旧地址 404 且本地副本保留；恢复资格旧地址不复活；重新签发新短编号 `5VPSS8` 可用（见 `devices/REAL-CLIENT-RECORD.md` §4.3）。 | `e2e/RECORD.md`；`faults/RECORD.md` §5.2；`regression/RECORD.md` §2；`devices/RECORD.md` §5；`devices/REAL-CLIENT-RECORD.md` §4.3 | **通过**（服务端/浏览器；真机 Shadowrocket 已由第 12 组验证通过） |
| 10-E | PH25；PH28；服务端测试 | 停用、换链、删除前的影响范围、确认后撤销；取消不改数据。 | PH25 `permissions` 16/16：来源停用/换链/删除影响预览与联动撤销；PH28 `home.real_all_disabled`（停用确认影响范围/失效数量/重新生成要求）、`sources.real_delete_last`（确认默认聚焦取消、取消不改、确认删除清空）；`sources-management.test.ts` 覆盖；`integration-flow.test.ts` 覆盖单源失败/换链。 | `faults/RECORD.md` §4；`regression/RECORD.md` §2–3；`apps/server/test/sources-management.test.ts`、`integration-flow.test.ts` | **通过** |

### 11 登录与模板流程

结论：**通过**（主要项与同名同上限口径均已核对；原“同名同上限确认”按设计解读为独立标识创建与删除/确认撤销，不再保留待确认项）。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 11-A | PH28 real-instance + Chromium；PH23 e2e；前端测试 | 未初始化、密码显隐、限流、过期重登。 | PH28 `auth.uninitialized_ui/session`、`auth.login_form_structure`、`auth.password_show/hide`（同步 `type`/`aria-pressed`/标签）、`auth.login_rate_limit`/`recovers`（提示与倒计时）、`auth.ui_login_remember`、`auth.session_expired_relogin`/`relogin_after_expired`（“登录已过期，请重新登录。”）通过；`apps/web/test/auth.test.tsx`；PH23 页面登录流程通过。 | `regression/RECORD.md` §2；`e2e/RECORD.md`；`apps/web/e2e/ph28-regression.spec.ts`；`apps/web/test/auth.test.tsx` | **通过** |
| 11-B（其余） | PH28 real-instance + Chromium；PH23 e2e；前端/后端测试 | 切换客户端、选择替换项、返回重开、改文件、单字符与长度边界、空白名称、复制重试、备用源提示、键盘确认/取消仅影响选中项。 | PH28 `config.*` 全部通过；`subscriptions.test.tsx` 覆盖客户端切换、替换项单选（备用线路/第 8 行）、返回重开保留选中、同名文件上传、隐藏完整地址/凭据、备用源提示、保存/复制/删除确认与键盘焦点；`configs-http.test.ts` 覆盖名称边界与模板错误；PH23 `configs.template_preview`。 | `regression/RECORD.md` §2；`apps/web/test/subscriptions.test.tsx`、`regions.test.tsx`；`configs-http.test.ts`；`e2e/RECORD.md` | **通过** |
| 11-B（同名同上限） | 基线工作树；设计原文 vs 实现/测试口径核对 | 验收 11-B 列出“同名同上限确认和撤销”；核对是否存在创建前确认弹窗及撤销行为。 | **G-01 已关闭（实现符合设计）**：设计明确每次新建分配独立标识、按标识管理，同名或同模板不覆盖旧记录，未要求创建前确认弹窗；实现按独立标识直接创建同名同模板/同上限记录，短编号与地址不同。设计中的“确认”对应提交丢响应时的“确认保存结果”（同一操作标识幂等）与删除确认（按短编号区分，只撤销所选配置及其专属节点地址，取消不改数据）；撤销后迟到重试返回 `RESOURCE_REVOKED` 不重建。证据：`links.test.ts`（同名同模板独立记录与短编号、撤销联动、迟到重试不重建）、`configs-http.test.ts`（同名独立、删除与 410 迟到重试）、`subscriptions.test.tsx`（同名记录删除确认/取消/改名）；已对齐 fixture 11-B 与 PH28 记录，不改产品行为。 | `regression/RECORD.md` §3 口径复核；`apps/server/test/links.test.ts`、`configs-http.test.ts`；`apps/web/test/subscriptions.test.tsx`；`packages/contracts/http-api.md` | **通过**（G-01 已关闭） |

### 12 设备可用性与缓存

结论：**通过**（真机客户端，2026-12-17；受控 fixtures + `harness.ts --plain-http` 纯 HTTP 测试台）。ClashX Meta、Quantumult X、Shadowrocket 的导入、刷新、两轮排名、空结果、删除、撤销/失去资格/恢复/重新签发与二维码导入均符合验收要求与设计口径；无脱敏截图（主人口头确认，按决定不另交截图）、Quantumult X / Shadowrocket 版本未记录。B-02 Round 2 产品链路真实线路导出补充：36 条 anytls 发布 14 地区/31 节点，快捷 Clash（14 节点）/QX（14 行）/命名配置专属节点（14 节点）+完整配置字节保真/小火箭 anytls 单节点与订阅均逐字段通过；**真实设备真实线路缓存、真实 Gemini 反例、真实长时间负载与真实 amd64 原生硬件仍未验证**。详见 `apps/server/verification/devices/REAL-CLIENT-RECORD.md` 与 `apps/server/verification/real-line/RECORD.md` §0.3。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 12-A | 2026-12-17 真机（真实服务端 + 受控执行器 + 脱敏 fixtures `sketch-round`/`round2` + `--plain-http` 纯 HTTP 测试台）；ClashX Meta v1.4.48（核心 Mihomo Meta v1.19.34）；Quantumult X（版本未记录）；PH26 服务端准备（隔离实例 + 自签 HTTPS + 受控执行器） | 同一时段实例与设备对照；Clash/QX 导入上限 1 和 5，首页设 10；两轮排名互换核对整份下载与内嵌刷新。 | 真机 Clash：4 份配置（显式/省略 × 上限 1/5）导入正常，上限 1 各 4 节点（JP 东京01 / SG 狮城01 / US 西雅图01 / DE 法兰克福01），上限 5 各 18 节点；真机 QX：2 份配置（上限 1/5）导入成功、无语法/模块错误，`server_remote` 主力线路分别拉取 4 / 18 节点，备用线路行与 BOM+CRLF 保留。第 2 轮（round2，各地区前两名延迟互换）刷新 Clash 与 QX 均符合预期：上限 1 → 大阪02 / 狮城02 / 圣何塞02 / 柏林02；上限 5 各地区前两名互换（JP 大阪02、东京01；SG 狮城02、狮城01；US 圣何塞02、西雅图01；DE 柏林02、法兰克福01）。服务端 PH26 6 份配置独立令牌/短编号，两轮排名互换后专属节点返回新排名、完整配置哈希稳定、上限不随首页 10 改变（296/296）。无脱敏截图（口头确认）；QX 版本未记录。 | `apps/server/verification/devices/REAL-CLIENT-RECORD.md` §§3–4；`devices/RECORD.md` §§1–6；`devices/record.json` | **通过**（真机） |
| 12-B | 2026-12-17 真机（ClashX Meta v1.4.48 / Mihomo Meta v1.19.34）；PH26 服务端；参考实验仅背景 | Clash 显式同 path 与省略 path 各测一遍；切换后离线、在线再刷新。 | 真机：显式 `path` 两份配置共用 `~/.config/clash.meta/provider/shared-provider.yaml`；省略 `path` 缓存位于 `~/.config/clash.meta/proxies/<md5(provider URL)>`（省略上限的缓存包含 4 个节点）；完整配置中显式 `path` 原样保留、省略 `path` 不补写。上限 1↔5 切换/刷新后 provider 文件立即更新为最新内容，未出现旧缓存卡住；主人认为显式/省略 path 缓存差异不构成问题，按观察记录。证据汇总未单列断网离线重启步骤；服务端 path 字节保真见 PH26。无脱敏截图（口头确认）。 | `devices/REAL-CLIENT-RECORD.md` §§3–5；`devices/RECORD.md` §5–6；`fixtures/templates/clash/path-*.yaml` | **通过**（真机；离线重启步骤未单独记录） |
| 12-C | 2026-12-17 真机（ClashX Meta、Quantumult X）；PH26 服务端 | 空结果及删除一份后的服务端拒绝与客户端残留。 | 真机 Clash：空结果（`published_empty`，专属节点 `proxies: []`）刷新报错、旧节点保留；上限 1 显式/省略保留各自旧节点；上限 5 省略保留自己的旧节点（独立 MD5 缓存）；上限 5 显式因与上限 1 显式共用 `shared-provider.yaml`、空结果刷新失败未覆盖文件，显示上限 1 的旧 4 节点（已知共享缓存观察项）。删除「Clash 显式上限 5」：服务端完整配置/专属节点旧地址 404，Clash 刷新显式 5 失败并保留旧缓存，显式 1、省略 1、省略 5 正常刷新回第 1 轮（上限 1：东京01/狮城01/西雅图01/法兰克福01；上限 5 省略：18 节点）。真机 QX：空结果（专属节点 200 空内容、完整配置 200）刷新失败/报错、主力线路旧节点保留；删除「QX 上限 5」后服务端旧地址 404，不切换配置时 QX5 仍可用旧节点；切到 QX1 可正常刷新（第 1 轮 4 节点），切回 QX5 提示 404。客户端旧缓存残留不作为通过/失败条件；无脱敏截图（口头确认）。 | `devices/REAL-CLIENT-RECORD.md` §§4–5；`devices/RECORD.md` §§3、5 | **通过**（真机） |
| 12-D | 2026-12-17 真机（iPhone Shadowrocket，版本未记录）；PH26 服务端 | 小火箭实测单链接、二维码、只因上限隐藏和实际失去资格。 | 真机 Shadowrocket：两条单节点订阅链接（东京 03、新加坡 03）导入与刷新正常；两个二维码均可添加，导入后显示为本地单节点而非订阅（符合设计：二维码内容为 `ss://` 分享链接、为当时配置的一次性副本，无法远程撤回；订阅链接才是可撤销的单节点订阅）；仅上限隐藏（首页上限改 1）后东京 03 订阅地址仍可刷新/使用；主动撤销东京 03 后旧订阅地址刷新失败/失效，上限改回 5 也不恢复；失去资格（新加坡 03 置为不兼容/受限并重发布）后旧订阅刷新失败/报错、旧节点副本仍保留本地列表，服务端旧地址 404，SG 由「新加坡 03 备用03」接替；恢复资格后新加坡 03 重新进入 SG 排名但旧订阅地址仍 404（不复活）；重新签发（新短编号 `5VPSS8`）后新订阅地址导入成功可用、新二维码可添加，旧地址仍失效。过程中一次新地址报错为协调者转写 token 大小写错误，非产品问题，更正后正常。服务端链接生命周期见 PH26（隐藏仍有效、撤销/失去资格 404 且不复活、恢复不自动复活、新签发新地址）。Shadowrocket 版本未记录，无脱敏截图（口头确认）。 | `devices/REAL-CLIENT-RECORD.md` §§4.3、5；`devices/RECORD.md` §5–6 | **通过**（真机） |
| 12-E | 2026-12-17 真机（iPhone Quantumult X，版本未记录）；PH26；PH23；PH25；PH29 | QX 文件验证不能替代客户端实测；服务端分别核对两份完整配置及专属节点 URL；共享本地缓存时单独记录切换/刷新表现。 | 真机 QX：导入 2 份配置成功、无语法/模块错误；主力线路 `server_remote` 分别拉取 4 / 18 个节点，备用线路行与 BOM+CRLF 保留；第 2 轮刷新符合预期；空结果（200 空内容）刷新失败/报错、旧节点保留；删除「QX 上限 5」后服务端旧地址 404，不切换时 QX5 仍可使用旧节点，切到 QX1 正常刷新（第 1 轮 4 节点），切回 QX5 提示 404。测试前已合入四轮 QX 模板样例修正（`57cbcc7`/`c033fce`/`939fc9d`/`2d11d7c`：`server_check_url` 改 `http://www.gstatic.com/generate_204`、`[policy]` 改 `static=ProxyHub, proxy`、补齐 `[dns]` 等 12 个标准模块、`update-interval`/`opt-parser` 合法化；fixtures 校验与测试全绿）。服务端 PH26 296/296：6 份配置身份/地址独立、只含自身专属节点 URL、字节保真、QX BOM/CRLF/备用行保留、两轮互换、删除与空结果；PH23 `configs.*`、PH25 链接隔离/撤销、PH29 容器快捷地址与恢复后地址保持。客户端是否自动清除/隔离本地文件不作为通过条件；QX 版本未记录，无脱敏截图（口头确认）。 | `devices/REAL-CLIENT-RECORD.md` §§4.4、5；`devices/RECORD.md`；`e2e/RECORD.md`；`faults/RECORD.md`；`delivery/RECORD.md` | **通过**（真机 + 服务端） |

### 13 资源退化

结论：受控单容器压测**通过**（arm64 原生指令集 + amd64 模拟）；真实 amd64 原生硬件与真实长时间高负载**未验证**。B-02 Round 2 产品链路单源真实检测 36 节点耗时 106.4s；旁路低频补充 10 分钟 60s 间隔 11 轮全部完成（23/23 `verified`、20 `accessible` + 3 `unrecognized_question_ui`；DNS 通过临时容器 `--dns` 绕过 `198.18.0.0/15`，产品+旁路 59 次真实 Gemini 页面加载 ≤80）；仍不构成数小时真实长时间高负载验证。

| 用例 | 版本 / 环境 | 输入与预期 | 实测结果 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 13-A | PH27 arm64 `proxyhub/app:ph27-arm64`（OrbStack Linux arm64 引擎）+ 受控模拟网络 + 合成数据；amd64 `ph27-amd64`（模拟） | 200/2,000 候选、慢源、超限、异常压缩、并发读取与 10,000 行渲染；超限整源拒收、旧缓存不丢、当前轮有截止、未测归未知、请求不中断、撤销可见。 | arm64 116/116、amd64 50/50。200 候选基线 checked 200/可访问 140/受限 40/未知 20/重复出口 10/延迟失败 10/排名 120；2,000 候选（b2）358.5s、峰值 428.3 MiB、完成 2000/2000（可访问 1400/受限 400/未知 200/排名 1200）；2,000 候选仅可访问 1 时 1999 项单项超时、整轮正常；慢源并发读取 48 次 200 p50 13.7/p95 28.7ms、撤销快捷 8.6ms/404 6.9ms；faults 28/28；10,000 行渲染 arm64 249.6ms、DOM 120,199、JS 堆 64.8 MiB、容器峰值 1,030.3 MiB（2 GiB 限制），amd64 模拟 1,544.8ms/1,340.0 MiB。 | `apps/server/verification/load/RECORD.md` §§3–6；`load/records/linux-arm64.json`、`linux-amd64.json` | **通过**（受控；真实负载未验证） |
| 13-B | PH25 虚拟时钟/临时卷；PH27 arm64；`scale-scenarios.test.ts` | 2,000 候选仅一条早到通过：整轮正常发布该条；整轮截止/取消/内核异常中断不发布早到项、保留旧版与原时间、撤下明确落选、重启/迟到回包一致。 | PH25 `scale` 4/4：2,000 候选正常完成约 0.16s（虚拟时钟）仅发布 `scale-early-1`；中断 `timeout/interrupted` 不发布早到项、撤下明确受限、其余沿用旧时间/旧延迟 60ms、迟到写入 `TASK_CLOSED`、重启稳定。PH27 arm64：正常轮 174.6s 完成 2000/2000、仅发布早到节点；deadline/cancel/kernel 分别 5.01s/1.302s/1.288s 中断、carried_over、原发布时间保持、旧保留链接 200/旧落选 404、等待迟到后快照不变、重启一致（4/4、5/5、4/4 检查）。 | `faults/RECORD.md` §4；`load/RECORD.md` §7；`apps/server/test/scale-scenarios.test.ts` | **通过**（受控/合成数据） |
| 13-C | PH27 arm64/amd64；PH03 docker 自检（arm64 原生/amd64 模拟）；PH29 干净容器 | 单容器精简构建在 arm64/amd64 启动、内存限制与浏览器可用性；轻量并发 12、浏览器并发 2 为起点，对照 1/4 与单页 30s 超时；1/10/100 份订阅整轮耗时、内存峰值和失败率；区分候选数与重复请求数。 | 默认值确定：轻量并发 12、浏览器并发 2、单节点 1 页、单页/单项 30s、整轮 30min、订阅 30s/4MiB/8MiB/5,000 条/深度 32；arm64 200 候选 b1/b2/b4：77.8s/367.3 MiB、40.6s/381.0 MiB、23.6s/511.3 MiB；订阅 1/10/100 整轮 40.6s/41.0s/41.0s，页面请求 200（不随订阅数增加），配置读取 100 次全部 200；2,000 候选 s1/s100 358.5s/356.0s，峰值 428.3/430.4 MiB；amd64 模拟 200 候选矩阵（2 GiB 限制，b2 1 GiB 峰值 992.6 MiB 通过，b4 在 1 GiB OOM）b2 185.8s/889.3 MiB；PH03 自检 arm64 676.4 MiB/amd64 655.5 MiB 镜像，29/29+14/14 通过、1 GiB 内存峰值 522.6/652.7 MiB 无 OOM；PH29 镜像 859.6 MiB，干净启动/健康/恢复通过。 | `load/RECORD.md` §§2–4；`docker/RECORDS.md`；`docker/records/*.json`；`delivery/RECORD.md` | **通过**（arm64 原生指令集 + amd64 模拟；真实 amd64 硬件未验证） |

> B-02 真实线路负载观察（Round 2，2026-12-17，`apps/server/verification/real-line/RECORD.md` §0.2、§0.4）：产品链路 36 节点真实探测单轮耗时 106.4s、页面并发峰值 2、页面总计 36；旁路低频补充 10 分钟 11 个计划点全部成功执行（每 60s，N1–N6 轮转，11/11 归属 `verified`，页面耗时 p50 3043ms、总耗时 p50 4252ms），N3/N5 出口漂移 4 次；10 分钟低频已完成，数小时/高并发真实长时间负载与真实 amd64 原生硬件（R-01）仍未验证。

## 4. 未通过 / 未验证与观察项汇总

### 4.1 本次汇总中未通过项

- **受控验收用例未通过：无。** B-02 Round 1 发现的 3 项真实输入/协议兼容阻塞（字符串 `port`、重复连接身份、`anytls` 不在协议表）已在分支 `Billin9/anytls-compat` 修复并补充单元测试（`nodes.test.ts` / `subscription-parse.test.ts` / `sources-cache.test.ts`）；Round 2 产品链路 23/23 检查通过、脱敏审计 0 命中，原始 provider 直传导入与真实探测/排名/发布/导出均符合预期。
- 交付核对过程中发现 PH25 故障验证脚本有 2 项断言未跟进 PH28 D-01 修复（删除最后来源后首页状态由旧断言 `published_empty` 变为当前的 `unpublished` + `unpublishedReason=no_sources`）：已更新 `apps/server/verification/faults/scenarios/cache.ts`、`permissions.ts` 和 `apps/server/verification/faults/RECORD.md` 对应口径，重跑 **103/103 通过**。属验证脚本过期，不是产品功能未通过。

### 4.2 未验证项（不能勾选对应部分）

> 按 2026-12-18 维护者决定，下表未验证项保持未验证标注，剩余真实验证由维护者私有部署体验中自行验证，不再集中安排补测。

| 项 | 说明 | 复测方法 |
| --- | --- | --- |
| 02 真实 Gemini 反例 | 模拟/受控页面通过；B-02 Round 2 产品链路已执行真实 Gemini 判定：36 次探测 32 `accessible`、0 `restricted`、4 `unknown`（2 `unrecognized_question_ui` + 2 `timeout`）；旁路低频补充 23 次 20 `accessible`、3 未知、0 受限；**真实受限/验证码/登录拦截反例未遇到/未验证** | 由维护者私有部署体验中自行验证，遇到真实反例时按 02-E 与模拟样例分开记录；可复跑 `real-line/run.py --offline-build` 并配置 `PROXYHUB_GEMINI_URL=https://gemini.google.com/` |
| 04 真实第三方订阅源过期/403 | 本次订阅源为本地临时 HTTPS 侧车，仅返回 200，无法代表真实第三方订阅服务端的过期/403/限流行为 | 由维护者私有部署体验中自行验证：接入真实订阅服务端，复测过期/403 后缓存回退与跨日任务（参照 04-B） |
| 09/12/13 真实第三方线路（产品链路） | B-02 Round 2 已修复并验证 AnyTLS/字符串端口/重复身份：产品链路 36 条真实 anytls 完成真实探测、31 节点/14 地区 `published_new` 发布与 Clash/QX/小火箭/完整配置导出逐字段校验；出口观测 34/36（无共用/无漂移）；旁路 10 分钟低频 11 轮完成。仍剩余：真实反例未遇到/未验证、真实设备真实线路缓存、真实长时间高负载/数小时持续、真实第三方订阅服务端 403/过期、真实 amd64 原生硬件（R-01）与真实宿主机断电/写满 | 由维护者私有部署体验中自行验证；如需复跑 `real-line/run.py --long-run-seconds 600`；真实设备/真实订阅服务端/amd64/故障环境按对应记录执行 |
| 13 真实长时间负载 | B-02 Round 2 产品链路单源 36 节点真实探测 106.4s、旁路 10 分钟低频 11 轮已完成（DNS 通过临时容器 `--dns` 绕过 `198.18.0.0/15`）；高并发/数小时持续真实长时间负载未验证 | 由维护者私有部署体验中自行验证：真实长时间高负载需更长窗口与资源监控；如需复跑 `real-line/run.py --long-run-seconds 600` |
| 06 真实宿主机掉电与真实磁盘写满 | 仅有进程 `SIGKILL`、SQLite 触发器与 ENOSPC 注入 | 在测试主机验证断电/写满后的恢复与暂停分发，保留原始日志与卷快照 |
| 13 真实 amd64 原生硬件 | amd64 为 arm64 引擎模拟，耗时/内存含模拟开销；2,000 候选/故障/早到仅在 arm64 原生指令集验证 | 在真实 amd64 主机重复 `apps/server/verification/load/run.py --platform linux/amd64` 与故障/早到场景 |
| 08 真实屏幕阅读器与真机字体放大 | 200% 缩放以 1280×900 窗口等价 CSS 视口 640×450 核对，朗读以 ARIA 与焦点轨迹验证 | 使用 VoiceOver/TalkBack 与真机 200% 系统字号复测 390×844/320 布局与播报 |

### 4.3 非阻塞观察项与文档差异（已逐项关闭）

| 编号 | 来源 | 现象 / 差异 | 复核结论 |
| --- | --- | --- | --- |
| D-03 | PH28 | 禁用 `localStorage` 时页面无崩溃且可查看/新建配置，但未出现本地存储提示（产品完全服务端持久化，未用 localStorage） | **已关闭（实现符合设计）**：验收 07-B 仅要求测试禁用本地存储；提示仅存在于草图演示，产品端未使用 localStorage 无需提示。已对齐 `fixtures/acceptance/cases.json`、PH28 记录与本文档。 |
| G-01 | PH28 | 验收 11-B “同名同上限确认和撤销”：当前实现按独立标识直接创建同名同模板记录，无确认弹窗 | **已关闭（实现符合设计）**：设计规定按独立标识创建、同名/同模板不覆盖；确认对应丢响应“确认保存结果”与删除确认（短编号区分），撤销后迟到重试不重建。已对齐 fixture 11-B、PH28 记录与本文档。 |
| O-1 | PH25 | 清单文件 rename 成功但 DB 提交前断电会留下完整未引用孤儿 JSON（无 `.tmp`，服务读旧版本） | **已修复**：`reconcileStartup` 调用 `SourceRepository.pruneOrphanListFiles()` 安全清理未被引用且内容完整的孤儿清单（保留引用文件、`.tmp` 与无法确认文件）；PH25 `06-A-source-after-rename` 复验重启后仅保留引用 v1 文件，新增 `publishing.test.ts` 回归。 |
| O-2 | PH25 | 05-E 仅改 Gemini 地区/功能标记时排名/分组/链接不变，但按 `published_new` 规则 `publishedAt` 更新 | **已关闭（实现符合设计）**：设计决策表规定正常完成且有通过项时发布新批次并更新发布时间；验收 05-E 仅要求排名、分组与已发链接不变，未要求旧发布时间不变。旧记录“旧发布时间不变”为误读，已修正 fixture 与 PH25 记录。 |
| O-3 | PH25 | 05-G 混合轮中其他节点通过时按 `published_new` 发布其余节点，旧轮换/延迟失败节点旧链接 404；未进入“范围无通过项”的沿用分支 | **已关闭（实现符合设计）**：有通过项且正常完成时只发布本轮新通过完整排名；旧结果沿用仅适用于范围内无通过项且旧记录仍有资格（05-C 全未知已验证）。已对齐 fixture 与 PH25 记录。 |
| O-4 | PH25 | 单一来源清单不可读时聚合快捷地址返回 200 空内容，单节点小火箭返回 503 `DISTRIBUTION_SUSPENDED` | **已关闭（实现符合既有暂停约定）**：不可核实节点已移出活动批次，聚合链接不再分发未核实节点（单一来源批次为空返回空内容），单节点按来源阻断 503，首页显示暂停范围/原因；已在 `links/README.md`、fixture 06-A 与 PH25 记录说明。若统一聚合 503 需变更外部契约，不属本次核对。 |
| O-5 | PH25 | 换链期间旧版本迟到写回被拒为 `VERSION_CONFLICT` 而非 `STATE_CONFLICT` | **已关闭（实现符合设计）**：设计未规定内部错误码；旧清单版本不可读返回 `VERSION_CONFLICT`（`storage-core.test.ts` 约定），来源停用/状态变化返回 `STATE_CONFLICT`，两类均拒收且探针未污染。已对齐场景描述与 PH25 记录。 |
| D-01/D-02 | PH28 | D-01（全部停用/删除最后来源首页引导）、D-02（下拉菜单初始焦点）已修复并复测通过 | 无需后续动作 |
| PH26 观察项 | PH26 | 首页统计曾把排名资格无法确认计入 `webUnknownCount` | 已由 PH27/PH23 修复（`df1ee3e` 等）；当前 `integration-flow.test.ts` 与 PH28 草图核对为 246=154+59+33、原因互斥，复测通过 |
| 第 12 组真机观察项 | 2026-12-17 真机验证 | 显式同 `path` 共用 `shared-provider.yaml` 导致空结果后「Clash 显式上限 5」显示上限 1 的最后成功旧节点；空结果/失去资格后各客户端旧节点缓存残留；Shadowrocket 二维码导入为本地单节点副本无法远程撤回 | **正常观察项，不阻塞**：与设计口径一致，已如实记录在 `apps/server/verification/devices/REAL-CLIENT-RECORD.md` §5；客户端旧缓存残留不作为 ProxyHub 通过或失败条件 |
| 第 12 组真机记录限制 | 2026-12-17 真机验证 | 无脱敏截图（主人口头确认，按决定不另交截图）；Quantumult X / Shadowrocket 版本号与 iOS 版本未记录；Clash 离线重启步骤未单独列出；采用 `--plain-http` 纯 HTTP 测试台（非正式 HTTPS 部署） | **已如实记录，不阻塞**：正式 HTTPS 部署由 PH23/PH29 受控环境验证；版本与截图限制详见 `REAL-CLIENT-RECORD.md` §§1、5–6 |
| B-02 真实线路观察项 | 2026-12-17 real-line 验证（Round 2 修复后复测） | 产品链路：原始 39 条 anytls → 36 条（端口规范化+保留最后一条去重），36 探测 32 `accessible`/0 `restricted`/4 `unknown`，31 节点/14 地区 `published_new`，四种导出逐字段通过；旁路低频 10 分钟 11 轮完成，N5/N3 真实出口漂移，`anyNodeExitMatchesDirect=true`；共 59 次真实 Gemini 页面加载；DNS `198.18.0.0/15` 通过临时容器 `--dns` 绕过；真实反例未遇到 | **产品链路阻塞已关闭（2026-12-17）**；B-02 保留真实反例/真实长时间高负载/真实订阅 403/真实设备真实线路缓存等未验证项；R-01 仍开；详见 `real-line/RECORD.md` §0 与 `release-readiness.md` §4/§5 |

## 5. 证据复现命令（摘要）

```sh
pnpm install --frozen-lockfile
pnpm check                                  # 类型检查 + 全量契约/后端/前端测试
pnpm test:core                              # 筛选、模板与导入专项测试（80 项）
pnpm --filter @proxyhub/web run test:e2e    # Playwright e2e 18 项
uv run fixtures/tools/validate_fixtures.py  # 脱敏 fixtures 7290 项校验
pnpm check:public                           # 公开内容/敏感信息/第三方声明检查

# 专项记录复跑（隔离临时目录；不修改仓库记录时可指定临时输出）
node apps/server/verification/pipeline/run.ts --out /tmp/ph19-pipeline.json
# 第 12 组真机测试台（纯 HTTP 测试模式；地址/令牌仅保存在临时状态目录，测完删除）
node apps/server/verification/devices/harness.ts --plain-http
node apps/server/verification/devices/run.ts --out /tmp/ph26-devices.json
node apps/server/verification/faults/run.ts --output /tmp/ph25-faults.json
uv run apps/server/verification/e2e/run.py --image proxyhub/app:ph29-e2e --output /tmp/ph23-e2e.json
uv run apps/server/verification/load/run.py --platform linux/arm64 --output /tmp/ph27-arm64.json
uv run apps/server/verification/delivery/run.py --no-cache --output /tmp/ph29-delivery.json

# B-02 真实线路有界验证（只读真实 provider 文件经环境变量传入；临时镜像/容器/网络/卷/临时文件自动清理）
PROXYHUB_REAL_PROVIDER_FILE=<只读真实 provider 文件> uv run apps/server/verification/real-line/run.py --offline-build
```
