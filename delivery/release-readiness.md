# ProxyHub V1 维护者发布前检查结果与待解决问题（PH29 + 验收口径核对）

更新日期：2026-12-18（维护者决定与交付文档收尾：分支 `Billin9/final-wrapup`，基线 `5fb0c15`）；此前验证记录日期 2026-12-17（验收口径核对：分支 `Billin9/qa-clarify`，基线 `f937e68`；项目许可 Apache-2.0 落地：分支 `Billin9/license-land`，基线 `a00bbe9`；第 12 组真机验证记录：分支 `Billin9/device-record`，基线 `2d11d7c`；B-02 真实线路首次验证：分支 `Billin9/real-line-verify`，基线 `498fc79`；AnyTLS/字符串端口/重复连接身份修复与 B-02 真实复测 Round 2：分支 `Billin9/anytls-compat`，基线 `861473f`）
范围：ProxyHub 首版开源交付核对（含项目许可证 Apache-2.0 落地核对）。本任务只整理证据、文档与检查入口。**2026-12-18 维护者决定：暂缓/不公开发布，进入私有仓库（`Billin9/ProxyHub`）部署测试期；当前全部改动已合并 `master` 并推送至私有仓库，未公开仓库、未公开发布版本、未打 tag、未发布公开镜像**；本任务未修改滴答清单看板。

## 1. 维护者结论建议

**结论（2026-12-18 维护者决定）：暂缓/不公开发布，进入私有仓库部署测试期。** 维护者授权将当前全部改动合并 `master` 并推送至私有仓库 `Billin9/ProxyHub`（不公开仓库、不发公开版本、不打 tag、不发布公开镜像）；维护者先用私有仓库实际部署测试一段时间，再决定 PH27 并发/超时默认值是否有实际影响。**PH27 默认值暂维持当前配置**（轻量 12、浏览器 2、单节点 1 页、单页/单项 30s、整轮 30min、订阅 30s/4MiB/8MiB/5,000 条/深度 32；内存建议 1 GiB 起、浏览器并发 2）。**剩余真实验证不再集中安排补测，由维护者私有部署体验中自行验证**（真实 Gemini 受限/验证码/登录拦截反例、真实长时间高负载、真实设备真实线路缓存、真实第三方订阅服务端过期/403、真实宿主机断电/写满、真实 amd64 原生硬件 R-01、真实屏幕阅读器/字体放大 R-02、QX/小火箭 AnyTLS 真机等），文档继续保留未验证标注。**B-03 许可收尾为正式公开发布前事项，当前私有测试期不阻塞。**

既有验证结论保留：原第 4 项验收口径差异已逐项关闭（见 §3.3），不再需要维护者确认。原 B-01（第 12 组真机验收）已于 2026-12-17 完成并关闭（见 §2.1、§4 与 `apps/server/verification/devices/REAL-CLIENT-RECORD.md`）。B-02 真实线路产品链路阻塞已于 2026-12-17 分支 `Billin9/anytls-compat` 修复并完成真实复测（AnyTLS 三格式/字符串端口/同源保留最后一条去重/真实 Gemini 判定/排名发布/四种导出均通过，脚本 23/23 检查通过）；**真实受限/验证码/登录拦截反例未遇到/未验证**，真实长时间高负载、真实第三方订阅过期/403、真实设备真实线路缓存与真实 amd64 原生硬件（R-01）仍未验证（见 §2.1、§4、§5 与 `apps/server/verification/real-line/RECORD.md` §0）。

- 可以在内部评审源码、自托管文档与受控环境验证结果；私有仓库部署测试期可按 [`deployment-and-recovery.md`](./deployment-and-recovery.md) 自托管部署测试；单容器与核心业务流程在受控/模拟环境全部通过；第 12 组真机客户端已通过受控 fixtures + 纯 HTTP 测试台验证（无脱敏截图——主人口头确认；Quantumult X / Shadowrocket 版本未记录）。
- 正式公开发布前仍需满足以下事项（当前私有仓库部署测试期不阻塞；未验证项保持未验证标注，由维护者私有部署体验中自行验证）：
  1. B-02 真实线路剩余未验证项：产品链路阻塞已关闭（2026-12-17 Round 2 复测：原始 39 条 anytls 经端口规范化与同源保留最后一条去重为 36 条，36 探测 32 `accessible`/0 `restricted`/4 `unknown`、31 合格/14 地区 `published_new`、四种导出逐字段通过、旁路 10 分钟低频 11 轮完成、产品+旁路 59 次真实 Gemini 页面加载 ≤80）；**真实反例（受限/验证码/登录拦截）未遇到/未验证**；真实长时间高负载、真实第三方订阅服务端过期/403、真实设备真实线路缓存与真实 amd64 原生硬件（R-01）未验证；按 2026-12-18 决定，上述剩余项由维护者私有部署体验中自行验证，文档保留未验证标注；
  2. 项目自身许可已选定为 Apache-2.0 并完成落地（根 `LICENSE`/`NOTICE`、`package.json`、Dockerfile 标签与镜像内副本、文档与检查脚本，见 §2.4）；Mihomo 上游 LICENSE/README 为 GPL-3.0 但官方镜像标签写 MIT 且未随镜像附带许可证文本，相关 GPL-3.0 合规材料与第三方声明已随镜像 `/licenses/` 准备，`licenses/Mihomo-NOTICE.md` 已填入上游源码链接与项目仓库 Issue 联系渠道；**正式公开发布前仍需维护者确认该渠道并保存源码归档、与上游沟通官方镜像元数据冲突（当前私有测试期不阻塞）**；
- 原第 4 项 D-03、11-B（G-01）与 PH25 O-1–O-5 已完成核对：O-1 已修复并补回归；其余判定实现符合设计并已对齐文档口径，详见 §3.3。
- 第 12 组真机残余限制（不影响真机通过判定，已如实记录）：无脱敏截图（主人口头确认，按决定不另交截图）；Quantumult X / Shadowrocket 客户端与 iOS 版本未记录；Clash 离线重启步骤未单独列出；真机测试采用 `--plain-http` 纯 HTTP 测试台与用户态局域网地址（仅限临时测试，不用于生产；正式 HTTPS 部署已由 PH23/PH29 受控环境验证）；真实第三方线路、真实 Gemini 页面、真实负载与真实 amd64 原生硬件仍属未验证项。
- B-02 真实线路残余限制（已如实记录，B-02 产品链路阻塞已关闭但保留未验证项）：旁路组件只覆盖 N1–N6 六个节点的串行与 10 分钟低频（独立于产品任务/发布链路，不计产品验收）；真实反例（受限/验证码/登录拦截）未遇到/未验证；真实长时间高负载、真实第三方订阅服务端过期/403、真实宿主机断电/磁盘写满与真实 amd64 原生硬件未验证；QX/Shadowrocket 无 `client-fingerprint` 字段使用客户端默认 TLS 指纹；DNS 问题通过临时容器 `--dns` 使用宿主机网关绕过（未改宿主机系统/Clash/DNS 设置）；详见 `apps/server/verification/real-line/RECORD.md` §0。

## 2. 已完成的发布前检查

### 2.1 功能、故障、设备前置与资源验收

| 检查 | 版本 / 环境 | 实际命令 | 结果 |
| --- | --- | --- | --- |
| 交付综合对照 | 基线 `1d000c7` + PH29 工作树；口径核对分支 `Billin9/qa-clarify`（基线 `f937e68`）；真机验证分支 `Billin9/device-record`（基线 `2d11d7c`）；真实线路首次分支 `Billin9/real-line-verify`（基线 `498fc79`）；AnyTLS/端口/去重修复与 B-02 复测分支 `Billin9/anytls-compat`（基线 `861473f`） | 人工汇总（见 [`acceptance-matrix.md`](./acceptance-matrix.md)） | 01、03–11、13 组模拟/受控项通过；02 模拟通过/真实反例未验证（产品链路 Round 2 已执行真实 Gemini 判定 32 可访问/0 受限/4 未知，真实反例未遇到）；12 真机验证通过（受控 fixtures + 纯 HTTP 测试台；无截图、QX/SR 版本未记录）且真实线路导出抽样逐字段通过（真实设备真实线路缓存未验证）；B-02 产品链路阻塞已关闭并保留真实反例/长时间负载等未验证项；7 项验收口径已关闭，详见对照表 |
| 类型检查 + 全量自动化测试 | Node v24.22.1（宿主），macOS 27.0.1 arm64 | `pnpm check` | **通过**：契约/后端 275 项（274 通过、1 skipped 按需慢探测；含 O-1 新增回归 1 项）、前端 Vitest 10 文件 70 通过 |
| 筛选、模板、导入核心专项 | 同上 | `pnpm test:core`（新增脚本） | **通过**：80 项，0 失败 |
| 浏览器 e2e 回归 | Playwright 1.66.0 / Chromium Headless，宿主 | `pnpm --filter @proxyhub/web run test:e2e` | **通过**：18/18（10.1s） |
| 脱敏 fixtures 校验 | uv + pyyaml | `uv run fixtures/tools/validate_fixtures.py` | **通过**：7290 项检查全部通过 |
| 公开内容与第三方声明检查 | Node 24 | `pnpm check:public` | **通过**：扫描全部已跟踪文本文件 0 命中；声明版本与 Dockerfile 一致（依赖提交后复扫，见 §3.3） |
| 许可证材料、项目 Apache-2.0 落地与本地镜像构建核对 | Docker 29.8.2（OrbStack，linux/arm64 引擎），Node v24.22.1 宿主 | `pnpm check:public`；`docker buildx build --load --platform linux/arm64 -f docker/Dockerfile -t proxyhub/app:license-land-check .`（31.7s）；`docker image inspect`、容器内核对与逐字节比对 | **通过**：镜像 `sha256:4f12a191b6bb9be052f66b0e4cd4a04e958afad1f5845c6b58d41ff736ba592c`（901,755,564 字节，约 860.0 MiB）；`/licenses/` 共 11 个文件（`licenses/` 9 个第三方文件与仓库逐字节一致；`ProxyHub-LICENSE.txt`、`ProxyHub-NOTICE.txt` 与根 `LICENSE`、`NOTICE` 逐字节一致），权限 `0644`、`proxyhub`（uid 10001）可读；镜像标签 `org.opencontainers.image.licenses="Apache-2.0 AND GPL-3.0-only AND MIT AND PSF-2.0 AND BSD-3-Clause"`、`proxyhub.project.license="Apache-2.0"`、`proxyhub.mihomo.license="GPL-3.0-only"`/`proxyhub.mihomo.commit="0455d0d2…"`；Chromium `LICENSE.headless_shell` 保留（SHA-256 `5d51f804…`）；`mihomo -v` 为 v1.19.34、Node v24.24.0、Python 3.12.16（镜像未推送 registry、未公开发布） |
| PH11 隔离与归属（记录既有） | 真实 Mihomo v1.19.34 容器 + 受控出口 | 既有 `probe-isolation/RECORD.md` | 59/59 通过；31 条归属记录真值核对一致、直连泄漏 0（PH29 未重跑，因本次未改探测内核） |
| PH19 探测链路 | 受控本地模拟 | `node apps/server/verification/pipeline/run.ts --out /tmp/ph29-pipeline.json` | **通过**：4 候选、3 探测/1 静态跳过、12 次请求、错配 0、迟到写入 0、活动绑定 0 |
| PH23 单容器端到端联调 | `proxyhub/app:ph29-e2e`，全新卷/网络/容器 | `uv run apps/server/verification/e2e/run.py --image proxyhub/app:ph29-e2e --output /tmp/ph29-e2e-record.json` | **通过**：49/49，20.4s（构建 10.6s） |
| PH25 故障验收 | 受控执行器/虚拟时钟/临时卷 | `node apps/server/verification/faults/run.ts --output /tmp/qa-faults-final.json` | 口径核对后复跑 **103/103 通过**（约 7.5s，泄露审计 0 命中）；O-1 孤儿清单清理检查、O-2–O-5 口径说明与 O-4 聚合快捷地址断言均已更新（见 §3.3）；仓库 `record.json` 保留 PH25 原始记录，复跑说明见 `faults/RECORD.md` |
| PH26 设备服务端准备 | 隔离实例 + 本机只读前置检查 | `node apps/server/verification/devices/run.ts --out /tmp/ph29-devices.json` | 服务端/前置 **296/296 通过**；真机部分原始状态为 0/3 blocked（当时未操作客户端），后续已于 2026-12-17 完成真机验证（见下行与 `devices/REAL-CLIENT-RECORD.md`） |
| 第 12 组真机验证（设备可用性与缓存） | 2026-12-17（Asia/Shanghai）；真实服务端代码 + 受控执行器 + 脱敏 fixtures（`sketch-round` / `sketch-round.round2`）；`harness.ts --plain-http` 纯 HTTP 测试台；ClashX Meta `v1.4.48`（build `803`，核心 Mihomo Meta `v1.19.34`）；iPhone Quantumult X / Shadowrocket（客户端版本未记录） | 人工真机执行（操作步骤见 `apps/server/verification/devices/HARNESS.md`；结果记录见 `devices/REAL-CLIENT-RECORD.md`） | **通过**：Clash 4 份（显式/省略 `path` × 上限 1/5）与 QX 2 份（上限 1/5）配置导入、两轮排名刷新、空结果、删除后刷新/切换；Shadowrocket 单节点订阅/二维码、仅上限隐藏、主动撤销、失去资格、恢复资格、重新签发（新短编号 `5VPSS8`）均符合验收要求与设计口径。QX 模板四轮修正（`57cbcc7`/`c033fce`/`939fc9d`/`2d11d7c`）已合并且 fixtures 校验/测试全绿。**无脱敏截图（主人口头确认，按决定不另交截图）；QX/Shadowrocket 版本未记录**；真实第三方线路、真实 Gemini 反例、真实负载与真实 amd64 原生硬件仍未验证 |
| B-02 真实线路与真实 Gemini 有界验证 | 2026-12-17T10:54:23Z–11:07:54Z（18:54–19:07 UTC+8），耗时 810.7s；分支 `Billin9/anytls-compat`，运行基线 `861473f`；macOS 27.0.1 arm64 + Docker 29.8.2（OrbStack linux/arm64）；临时镜像 `proxyhub/app:real-line-96743`（`sha256:bb86b014…`，860.0 MiB，已删除）；只读真实 provider 原始 39 条 `anytls`（全字符串端口，前 4 条连接身份重复）→ 产品规范化/去重 36 条；`PROXYHUB_GEMINI_URL=https://gemini.google.com/` | `PROXYHUB_REAL_PROVIDER_FILE=<只读 provider> uv run --offline apps/server/verification/real-line/run.py --offline-build`（临时容器 `--dns` 指向宿主机网关绕过 `198.18.0.0/15`，不改宿主机设置；详见 `apps/server/verification/real-line/RECORD.md` §0） | **23/23 检查通过、脱敏审计 0 命中、清理完成；产品链路阻塞已关闭**：原始文件直传导入 HTTP 200/`ok=true`，`nodeCount=36`、`listVersion=1`、`syncState=ok`，nodeKey 36/36 一致；单源真实任务 106.4s 完成 36 探测：`protocolIncompatibleCount=0`、`conversionErrorCount=0`、32 `accessible`、0 `restricted`、4 `unknown`（2 `unrecognized_question_ui` + 2 `timeout`）、31 合格/14 地区、`published_new`；出口观测 34/36（34 唯一出口、无共用、无漂移；2 超时未观测）；快捷 Clash（14 节点）/QX（14 行）/命名配置专属节点（14 节点）+完整配置字节保真/小火箭 anytls URI+订阅逐字段通过。**真实反例未遇到/未验证**。旁路低频补充（不计产品验收）：N1–N6 串行 2 轮 + 10 分钟低频 11 轮全部完成（23/23 `verified`，20 `accessible` + 3 `unrecognized_question_ui`；N5/N3 真实出口漂移；`anyNodeExitMatchesDirect=true` 环境相关）；产品 36 + 旁路 23 = 59 次真实 Gemini 页面加载 ≤80。真实长时间高负载、真实第三方订阅 403/过期、真实设备真实线路缓存、真实 amd64 原生硬件（R-01）仍未验证 |
| PH27 双架构压测（记录既有） | arm64 原生指令集 / amd64 模拟（arm64 引擎） | 既有 `load/RECORD.md`、`load/records/*.json` | arm64 **116/116**、amd64 **50/50**；默认并发/超时/资源上限已据实测确定（PH29 未重跑长耗时矩阵） |
| PH28 浏览器回归（记录既有） | 隔离实例真实后端/前端 + Chromium | 既有 `regression/RECORD.md` | **69/69**；D-01、D-02 已修复；D-03 与 11-B 同名同上限口径已核对关闭（PH29 未重跑，避免覆盖已跟踪截图与记录；本次重跑 web e2e 18/18） |
| PH29 干净环境 Docker 生命周期 | `proxyhub/app:ph29-e2e`，全新卷/网络/容器 | `uv run apps/server/verification/delivery/run.py ...` | **36/36 通过**：启动、可信 HTTPS 基址、数据卷、管理员初始化、订阅导入、重启/重建、可信记录恢复、确认换发恢复、日志脱敏（详见 `delivery/RECORD.md`） |
| 容器运行环境自检（记录既有） | arm64 原生 / amd64 模拟 | 既有 `docker/RECORDS.md`、`docker/records/*.json` | 容器内 29/29、宿主 14/14；1 GiB 内存峰值 522.6/652.7 MiB、无 OOM |

### 2.2 持续集成检查

- 工作流：[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)（`push` master/main、`pull_request`、`workflow_dispatch`；`ubuntu-latest`，Node 24，pnpm 10.32.1，uv，冻结锁文件）。
- 执行内容与顺序：
  1. `pnpm install --frozen-lockfile`
  2. `pnpm --filter @proxyhub/web exec playwright install --with-deps chromium`（无头浏览器测试与 e2e 需要）
  3. `pnpm build`
  4. `pnpm test:core` —— 显式执行**筛选**（`ranking.test.ts`）、**模板**（`templates.test.ts`）、**导入/订阅/配置**（`nodes.test.ts`、`subscription-parse.test.ts`、`subscription-fetch.test.ts`、`sources-management.test.ts`、`sources-cache.test.ts`、`configs-http.test.ts`、`integration-flow.test.ts`）测试
  5. `pnpm check` —— 类型检查 + 全部契约/后端/前端测试
  6. `uv run fixtures/tools/validate_fixtures.py`
  7. `pnpm check:public` —— 敏感内容与第三方许可声明检查
  8. `pnpm --filter @proxyhub/web run test:e2e` —— 浏览器 e2e
- 本地等价命令均已执行并通过；**此前核对时 GitHub Actions 远端尚未实际运行**（当时未推送、未触发远程 CI）。当前改动已合并并推送至私有仓库，私有仓库上的 GitHub Actions 实际运行结果尚待确认；首次远程运行时请核对 Ubuntu 环境下 Chromium 安装与 e2e 通过情况。

### 2.3 敏感内容与日志检查

- 新增 `scripts/check-public-content.mjs`（`pnpm check:public`）：扫描全部已跟踪文本文件，检查本机绝对路径（`/Users/*`、`/home/*` 除 `/home/proxyhub`）、非保留域邮箱、私钥标记、云平台访问令牌样式、易误提交的凭据文件（`.env*`、`*.pem`、`*.key` 等）与未脱敏订阅路径令牌（`/sub/<类型>/<24+ 字符>`）；同时核对 `THIRD_PARTY_NOTICES.md` 中 Mihomo/Playwright/Node/Python 版本、commit 与镜像摘要和 `docker/Dockerfile` 一致、记录 Mihomo 许可差异；核对根 `LICENSE` 存在且与 Apache-2.0 官方标准全文 SHA-256 及关键标记一致、根 `NOTICE` 含项目名/年份/仓库与许可声明、根与各 workspace `package.json` 的 `license="Apache-2.0"`；并核对 `licenses/` 必需文件存在性、上游全文 SHA-256 与关键标记、声明文件版本一致性、Mihomo 书面要约无待填占位且含项目仓库 Issue 渠道、Dockerfile 的 `/licenses/` 与项目 `LICENSE`/`NOTICE` 复制指令及 `chmod 0644`、Chromium `LICENSE.headless_shell` 校验，以及 `PROJECT_LICENSE`/`proxyhub.project.license`/镜像描述为 Apache-2.0、组合许可标签包含 Apache-2.0 且保留 `GPL-3.0-only` 与 `MIT`/`PSF-2.0`/`BSD-3-Clause`、不得单一标宽松许可且无项目许可占位。逐字保留的上游许可证全文（含根 `LICENSE`）仅跳过邮箱规则，其余敏感模式照常扫描。
- 人工抽查：`README.md`、`docker/README.md`、`docker/RECORDS.md`、`apps/server/samples/nodes/*`、`apps/server/verification/*/RECORD.md` 与 `record.json`；PH25 记录 `rawRecordLeakCount=0`；PH23 代理/应用日志无令牌且含 `[REDACTED]`；PH29 记录链接 `[REDACTED]`、可信状态记录不入 record、恢复 CLI 输出无密码/令牌/哈希；主实例容器日志无管理员密码/令牌。
- B-02 真实线路验证泄漏审计（2026-12-17 Round 2）：检查 44 个 provider 敏感值（节点名/服务器/密码/SNI 等）及本次管理员密码，记录、应用日志、侧车日志与旁路输出均 0 命中；旁路输出原始出口 IP 泄漏与 provider 凭据泄漏均为 0；记录中本机绝对路径 0 命中；DNS 摘要不含 DNS 地址/域名/解析 IP；订阅令牌在 `record.json` 与操作日志中全部为 `[REDACTED]`（`real-line/record.json` 的 `leakAudit`）。
- 结论：**已跟踪公开文件与本次生成记录中未发现真实凭据、个人信息或未脱敏令牌**。允许的保留域/文档 IP 与虚构占位值均符合 `fixtures/README.md` 的凭据策略。

### 2.4 Mihomo 分发许可、第三方声明与合规准备状态

核对结果详见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)、[`../licenses/README.md`](../licenses/README.md) 与 [`license-options.md`](./license-options.md)，关键结论与进展：

- **Mihomo v1.19.34**：上游 tag `v1.19.34` 解析到 commit `0455d0d28c4526937380505153e65a843d8612e8`；该 commit 的 `LICENSE` 是 GNU GPL v3 全文（674 行，SHA-256 `3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986`），README License 节声明 GPL-3.0，并附加「非 MetaCubeX 关联下游项目名称不得包含 `mihomo` 一词」（未声明 "or later"，按 `GPL-3.0-only` 处理）。
- **上游镜像元数据冲突**：`metacubex/mihomo:v1.19.34@sha256:4c2495d705f152897a58eac410350f243835fd01ce2fe44949a571faa824d532` 的镜像标签 `org.opencontainers.image.licenses` 写为 `MIT`、`description` 为无关文本，且镜像内**未附带 `LICENSE` 文本**；但其 `org.opencontainers.image.revision` 标签正是上游 commit `0455d0d28c4526937380505153e65a843d8612e8`，`mihomo -v` 输出 `Mihomo Meta v1.19.34`（Go 1.26.11，构建时间 2026-11-11）。ProxyHub 以源码 LICENSE/README 的 GPL-3.0 为准，不依赖错误标签。
- **项目自身许可（2026-12-17 已决策落地）**：维护者选定 **Apache-2.0**。根 `LICENSE` 为 Apache License 2.0 官方标准全文（202 行、11,358 字节，SHA-256 `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`，未改条文）；根 `NOTICE` 声明项目名 ProxyHub、`Copyright 2026 ProxyHub maintainers`、仓库 `https://github.com/Billin9/ProxyHub` 与第三方组件指引（不含真实姓名或邮箱）；根与 `packages/contracts`、`apps/server`、`apps/web` 的 `package.json` 均声明 `"license": "Apache-2.0"`；`README.md`、`THIRD_PARTY_NOTICES.md`、`licenses/README.md`、`delivery/*` 与 `docker/README.md` 已同步；选择记录与落地清单见 [`license-options.md`](./license-options.md)。
- **已准备的随镜像/发布物许可材料（2026-12-17）**：新增仓库 `licenses/`，由 `docker/Dockerfile` 以 `COPY --chown=proxyhub:proxyhub licenses/ /licenses/` 复制进镜像 `/licenses/`；项目根 `LICENSE`、`NOTICE` 复制为 `/licenses/ProxyHub-LICENSE.txt`、`/licenses/ProxyHub-NOTICE.txt` 并 `chmod 0644`：
  - `Mihomo-COPYING.txt`（GPL-3.0 全文，SHA-256 与上游一致）与 `Mihomo-NOTICE.md`（上游仓库/tag/commit、对应源码获取方式、源码归档 URL/摘要、中英文书面要约、项目仓库 Issue 联系渠道、源码修订与名称约束、上游元数据差异、发布前检查清单）；
  - `Node.js-LICENSE.txt`（24.24.0，MIT，含内置第三方声明）、`Playwright-LICENSE.txt`（1.66.0，Apache-2.0）、`Python-LICENSE.txt`（3.12.16，PSF-2.0）、`Chromium-Headless-Shell-NOTICE.md`（`chromium_headless_shell-1259` / `160.0.8195.19` 与镜像内 `LICENSE.headless_shell` 位置、主许可摘录与核对摘要）、`Python-and-Debian-NOTICE.md`（Python 相关包与 Debian `/usr/share/doc/*/copyright` 位置）、`JavaScript-Dependencies-NOTICE.md`（服务端 72 个生产第三方包 + 前端打包 React/ReactDOM/scheduler 的逐包许可文本）；
  - `docker/Dockerfile` 在 Playwright 安装后显式校验 Chromium `LICENSE.headless_shell` 存在并保留；未删除 Playwright 许可文件或 `ABOUT`。
- **镜像标签与打包**：`docker/Dockerfile` 的 `ARG PROJECT_LICENSE=Apache-2.0`、`proxyhub.project.license="${PROJECT_LICENSE}"`；`org.opencontainers.image.licenses` 使用组合 SPDX 表达式 `Apache-2.0 AND GPL-3.0-only AND MIT AND PSF-2.0 AND BSD-3-Clause`（项目自身与 Playwright 为 `Apache-2.0`，Mihomo 为 `GPL-3.0-only`，另含 Node.js、Python 与 Debian/Chromium 等第三方许可），`org.opencontainers.image.description` 说明项目采用 Apache-2.0、镜像含 GPL-3.0-only 的 Mihomo 并指向 `/licenses/`；保留 `proxyhub.mihomo.license="GPL-3.0-only"`、`proxyhub.mihomo.commit`、`proxyhub.python.version`、`proxyhub.licenses.path="/licenses"`、`proxyhub.third-party-notices="/licenses/README.md"` 等标签，不把整体镜像标为单一 MIT 或 Apache-2.0。
- **持续检查**：`pnpm check:public` 已校验根 `LICENSE`（Apache-2.0 标准全文 SHA-256 与关键标记）、根 `NOTICE`（项目名/年份/仓库/许可声明）、根与各 workspace `package.json` 的 `license="Apache-2.0"`、`licenses/` 许可证文件存在性与四份全文 SHA-256/标记、版本/commit/摘要一致性、Mihomo 书面要约无待填占位且含项目仓库 Issue 渠道、Dockerfile 的 `/licenses/` 与项目 `LICENSE`/`NOTICE` 复制/`chmod 0644`、Chromium 许可校验，以及 `PROJECT_LICENSE`/`proxyhub.project.license`/镜像描述为 Apache-2.0、组合标签包含 Apache-2.0 且保留 `GPL-3.0-only` 与第三方许可。
- **Mihomo 源码要约**：`licenses/Mihomo-NOTICE.md` 第 3/4 节已填入上游 tag/commit 链接、官方源码归档 URL 与摘要（2026-12-17 下载核对：1,299,392 字节，SHA-256 `db0cc4145fe4024e9c2386bd4768bf23a69c8789610d56d7243819e2f77c0cfe`）及「通过项目仓库 Issue（`https://github.com/Billin9/ProxyHub`）联系维护者」；正式公开发布前仍需维护者确认该渠道并保存固定源码归档至少三年（不提交大体积归档进仓库；当前私有测试期不阻塞）。
- **剩余公开发布前动作（当前私有测试期不阻塞）**：维护者确认 `https://github.com/Billin9/ProxyHub` Issue 渠道可用并保存固定源码归档；与 MetaCubeX 沟通官方镜像 `MIT`/错误 `description`/缺少 LICENSE 的元数据问题并保存记录；升级版本/digest 时同步更新 `licenses/`、`NOTICE` 与校验值；正式对外分发前复跑 `pnpm check`、`pnpm check:public`、镜像构建核对并复扫公开内容。
- **本地镜像构建核对证据（2026-12-17）**：在 OrbStack linux/arm64 引擎执行 `docker buildx build --load --platform linux/arm64 -f docker/Dockerfile -t proxyhub/app:license-land-check .` 成功（31.7s），镜像 ID `sha256:4f12a191b6bb9be052f66b0e4cd4a04e958afad1f5845c6b58d41ff736ba592c`、901,755,564 字节（约 860.0 MiB）。容器内核对：`/licenses/` 共 11 个文件，9 个第三方文件与仓库 `licenses/` 逐字节一致、`ProxyHub-LICENSE.txt`/`ProxyHub-NOTICE.txt` 与根 `LICENSE`/`NOTICE` 逐字节一致，权限均为 `proxyhub:proxyhub 0644` 且 `proxyhub` 用户（uid 10001）可读；`org.opencontainers.image.licenses` 为 `Apache-2.0 AND GPL-3.0-only AND MIT AND PSF-2.0 AND BSD-3-Clause`，`org.opencontainers.image.description` 说明项目 Apache-2.0、含 GPL-3.0-only 的 Mihomo 并指向 `/licenses/`，`proxyhub.project.license="Apache-2.0"`、`proxyhub.mihomo.license="GPL-3.0-only"`、`proxyhub.mihomo.commit="0455d0d28c4526937380505153e65a843d8612e8"`；`/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux-arm64/LICENSE.headless_shell` 存在（SHA-256 `5d51f804011145f97f03c72def77906d39007700a87c62c0b9f265dd5fa322d7`），`/usr/local/bin/mihomo -v` 输出 `Mihomo Meta v1.19.34`、`node -v` 为 `v24.24.0`、`python3 --version` 为 `3.12.16`。该镜像仅保留在本机用于核对，未推送、未公开发布。

## 3. 交付核对期间发现并处理的事项

### 3.1 已处理（PH29 及后续记录更新）

- **PH25 故障验证脚本 2 项过期断言**：PH28 D-01 修复后，删除最后一条来源时首页快照返回 `state=unpublished` + `unpublishedReason=no_sources`（发布批次仍为 `all_rejected` 空结果并更新发布时间）；PH25 脚本原先仍断言 `published_empty`，导致 `04-F-delete-last` 与 `10-E-delete-and-last-source` 失败。已更新 `apps/server/verification/faults/scenarios/cache.ts`、`permissions.ts` 与 `apps/server/verification/faults/RECORD.md` 对应口径，复跑 **103/103 通过**。未改动产品运行时代码。
- **新增 PH29 干净环境 Docker 复验脚本与记录**：`apps/server/verification/delivery/run.py`（PEP 723，标准库 + 复用 PH23 e2e 受控网络/测试 CA/HTTPS 客户端）与 `record.json`、`RECORD.md`，覆盖任务卡第 2 项全部复验点。
- **新增 CI、公开内容检查与交付文档**：`.github/workflows/ci.yml`、`scripts/check-public-content.mjs`、`delivery/*`、`THIRD_PARTY_NOTICES.md`，并在根 `package.json` 追加 `test:core` 与 `check:public` 脚本（最小追加）。
- **QX 模板样例四轮修正（2026-12-17，真机验证期间）**：真机导入发现 QX 模板语法/模块问题后，在 `master` 完成四轮修正并合并：`57cbcc7`（`server_check_url` 改为 `http://www.gstatic.com/generate_204` 等）、`c033fce`（`[policy]` 行格式）、`939fc9d`（`[policy]` 改 `static=ProxyHub, proxy` 与远程字段合法化）、`2d11d7c`（补齐 `[dns]` 等 12 个标准模块骨架）。仅修改 QX 模板样例、fixtures、草图演示数据与测试/文档，未改产品运行时逻辑；fixtures 校验与测试全绿，真机 QX 导入与刷新通过。
- **第 12 组真机验证记录（2026-12-17，分支 `Billin9/device-record`）**：新增 `apps/server/verification/devices/REAL-CLIENT-RECORD.md` 并在 `devices/RECORD.md` 顶部加引用；同步更新 `delivery/acceptance-matrix.md`、`delivery/release-readiness.md`、`delivery/README.md` 等文档，仅记录结果与更新引用，未改产品运行时逻辑。
- **B-02 真实线路首次验证（2026-12-17，分支 `Billin9/real-line-verify`，基线 `498fc79`）**：新增 `apps/server/verification/real-line/{run.py,sidecar.mjs,direct-probe.mjs,README.md,RECORD.md,record.json}`，在隔离容器/网络/临时卷中用只读真实 provider（39 条 anytls）与真实 `https://gemini.google.com/` 执行产品链路与旁路组件基线；产品链路发现 3 项真实输入/协议兼容阻塞（`port` 字符串、重复连接身份、`anytls` 不支持），旁路基线完成 15 次真实 Gemini 页面探测与真实出口归属/漂移观测（未遇真实反例）；同步更新 `delivery/*` 文档。未修改产品运行时代码。
- **AnyTLS/字符串端口/同源重复连接去重修复与 B-02 真实复测 Round 2（2026-12-17，分支 `Billin9/anytls-compat`，基线 `861473f`）**：`apps/server/src/nodes/` 新增 AnyTLS 兼容表与 Clash/QX/Shadowrocket 转换及身份参数白名单；`subscription/parse.ts` 接受纯数字字符串端口并规范化；`sources/convert.ts` 改为同源重复连接身份保留最后一条去重（不再整源拒收）；同步更新实现/文档/测试（`nodes.test.ts`、`subscription-parse.test.ts`、`sources-cache.test.ts`）。验证脚本 `real-line/run.py` 增加临时容器 DNS 校验/`--dns`、产品链路真实探测与数据库脱敏聚合、AnyTLS 导出逐字段校验；复测 23/23 检查通过并清理全部临时资源。

### 3.2 未修改的既有行为 / 缺陷状态

- PH28 D-01（全部停用/删除最后来源首页引导）与 D-02（下拉菜单初始焦点）已在 master 修复并有回归；本次 e2e/单元测试通过。
- PH26 观察的首页统计口径差异（网页可访问但排名资格无法确认曾被计入 `webUnknownCount`）已由 PH27/PH23 修复（`home/service.ts` 与测试），当前草图核对为 246 = 154 + 59 + 33，原因逐候选互斥。
- PH25 O-1–O-5、PH28 D-03 与 11-B 同名同上限确认已在本轮验收口径核对中逐项关闭（见 §3.3）；除 O-1 的孤儿清单清理修复外未修改产品行为。

### 3.3 验收口径核对与修复（D-03、11-B、PH25 O-1–O-5）

| 编号 | 判定 | 结论与处理 | 文件 / 验证 |
| --- | --- | --- | --- |
| D-03 | 实现符合设计 | 验收 07-B 仅要求测试禁用本地存储；设计使用服务端持久化，产品未使用 `localStorage`/`sessionStorage`，页面无崩溃且可查看/新建；本地存储提示仅存在于草图演示，移除“需提示”口径。 | 对齐 `fixtures/acceptance/cases.json` 07-B、`apps/server/verification/regression/{RECORD.md,run.ts}`（`record.json` 保留 PH28 原始记录）、`delivery/acceptance-matrix.md` |
| 11-B / G-01 | 实现符合设计 | 设计规定每次新建分配独立标识、同名/同模板不覆盖旧记录，无创建前确认弹窗；“确认和撤销”对应丢响应时确认保存结果（同一操作标识幂等）与删除确认（短编号区分、只撤销所选配置及专属节点地址、取消不改数据），撤销后迟到重试不重建。 | 对齐 `fixtures/acceptance/cases.json` 11-B、`fixtures/acceptance/results-table.md`、`apps/server/verification/regression/RECORD.md`；既有测试 `links.test.ts`、`configs-http.test.ts`、`subscriptions.test.tsx` |
| O-1 | 实现问题（低风险）→ 已修复 | `reconcileStartup` 启动时调用 `SourceRepository.pruneOrphanListFiles()`，仅清理来源元数据一致、命名规则匹配、未被 `source_lists.file_path` 引用且内容完整的孤儿清单；保留引用文件、`.tmp`、元数据不一致目录与无法解析文件，清理失败不阻断启动。 | `apps/server/src/storage/sources.ts`、`apps/server/src/publishing/{service.ts,types.ts}`、`apps/server/test/publishing.test.ts`；PH25 `06-A-source-after-rename` 复验重启后仅保留引用 v1 清单，103/103 通过 |
| O-2 | 实现符合设计 | 05-E 仅改 Gemini 地区/字段/功能标记时排名、分组与链接不变；正常完成且有通过项按发布决策表 `published_new` 更新 `publishedAt` 与节点确认时间。验收 05-E 未要求旧发布时间不变，旧记录表述已更正。 | 对齐 fixture 05-E、PH25 `scenarios/publishing.ts`、`faults/RECORD.md`、`delivery/acceptance-matrix.md` |
| O-3 | 实现符合设计 | 05-G 混合轮其他节点通过且任务正常结束时，按发布决策表 `published_new` 发布本轮通过节点，轮换/延迟失败节点旧链接失效；旧结果沿用仅在范围内无通过项且旧记录仍有资格时触发（05-C 全未知覆盖）。 | 对齐 fixture 05-G、PH25 场景说明/RECORD.md、`delivery/acceptance-matrix.md` |
| O-4 | 实现符合既有约定 | 清单不可读时按来源暂停：单节点小火箭 503 `DISTRIBUTION_SUSPENDED`；不可核实节点已移出活动批次，聚合快捷地址不包含这些节点（单一来源批次为空返回 200 空内容），首页显示暂停范围/原因。已在 `links/README.md` 与 fixture 06-A 写明；若要求聚合统一 503 需变更外部契约，不在本次口径核对内改实现。 | 对齐 `apps/server/src/links/README.md`、fixture 06-A、PH25 `scenarios/recovery.ts`、`faults/RECORD.md` |
| O-5 | 实现符合设计 | 旧清单版本不可读返回 `VERSION_CONFLICT`（`storage-core.test.ts` 明确约定），来源停用/删除等状态变化返回 `STATE_CONFLICT`；设计未规定内部错误码，两类均拒收迟到结果且探针未污染。 | 对齐 PH25 `scenarios/publishing.ts`、`faults/RECORD.md`、`delivery/acceptance-matrix.md` |

## 4. 剩余阻塞与复测方法

| 编号 | 阻塞 / 风险 | 当前状态 | 复测方法 |
| --- | --- | --- | --- |
| B-01 | 第 12 组真机设备验收（Clash/ClashX Meta、Quantumult X、Shadowrocket；两轮互换、path 显式/省略、离线/在线、空结果/删除缓存残留、小火箭链接/二维码） | **已解决/完成（2026-12-17 真机验证通过）**：见 `apps/server/verification/devices/REAL-CLIENT-RECORD.md`（受控 fixtures + `harness.ts --plain-http` 纯 HTTP 测试台；ClashX Meta v1.4.48、Quantumult X、Shadowrocket）。Clash/QX 配置导入、两轮排名刷新、空结果、删除、切换，以及 Shadowrocket 单链接/二维码、仅上限隐藏、主动撤销、失去资格、恢复资格、重新签发均符合预期；QX 模板四轮修正（`57cbcc7`/`c033fce`/`939fc9d`/`2d11d7c`）已合并且测试全绿。保留限制：无脱敏截图（主人口头确认，按决定不另交截图）；Quantumult X / Shadowrocket 版本未记录；Clash 离线重启步骤未单独列出；测试采用纯 HTTP 测试台（用户态局域网地址、非生产，正式 HTTPS 部署已由 PH23/PH29 受控环境验证）。真实第三方线路与真实 Gemini 反例仍见 B-02 | 已完成；如需复跑按 `apps/server/verification/devices/HARNESS.md`（`--plain-http`）与 `REAL-CLIENT-RECORD.md` 执行，并补充记录客户端/iOS 版本与脱敏截图（如要求） |
| B-02 | 真实第三方代理线路、真实 Gemini 页面反例（含真实受限/验证码/登录拦截/出口漂移）与真实长时间负载（第 02/09/12/13 组真实部分） | **产品链路阻塞已关闭（2026-12-17 修复后复测）；保留未验证项**：分支 `Billin9/anytls-compat`（基线 `861473f`）在隔离实例中用只读真实 provider（原始 39 条 anytls → 36 条）与真实 `https://gemini.google.com/` 执行 `real-line/run.py`（23/23 检查通过、审计 0、清理完成）。产品链路：原始文件直传导入成功（端口规范化+同源保留最后一条去重），36 探测 `protocolIncompatibleCount=0`、32 `accessible`/0 `restricted`/4 `unknown`、31 合格/14 地区 `published_new`，Clash/QX/小火箭/完整配置导出逐字段通过；出口观测 34/36（无共用/无漂移）；旁路组件 10 分钟低频 11 轮全部完成（N1–N6 串行+低频 23/23 verified，N5/N3 真实出口漂移，`anyNodeExitMatchesDirect=true` 环境相关；DNS 用临时容器 `--dns` 绕过 `198.18.0.0/15`），产品+旁路共 59 次真实 Gemini 页面加载 ≤80。**真实受限/验证码/登录拦截反例未遇到/未验证**；真实长时间高负载、真实第三方订阅服务端过期/403、真实设备真实线路缓存与真实 amd64 原生硬件（R-01）未验证（**保持未验证标注；剩余项由维护者私有部署体验中自行验证（2026-12-18 决定）**） | 由维护者私有部署体验中自行验证（2026-12-18 决定）：真实受限/验证码/登录拦截反例、真实长时间高负载、真实设备真实线路缓存、真实订阅服务端 403/过期、真实 amd64/宿主机故障环境；如复跑 `real-line/run.py --offline-build` 详见 `apps/server/verification/real-line/RECORD.md` §0 |
| B-03 | Mihomo GPL-3.0 分发合规与官方镜像 `MIT` 标签冲突；源码要约联系渠道确认与源码归档保存待维护者完成 | **正式公开发布前需完成（当前私有测试期暂不阻塞发布动作）**：项目许可已完成落地，采用 Apache-2.0 并落地根 `LICENSE`/`NOTICE`、根与各 workspace `package.json`、Dockerfile `PROJECT_LICENSE`/组合标签与镜像内 `/licenses/ProxyHub-LICENSE.txt`、`/licenses/ProxyHub-NOTICE.txt`、文档与检查脚本；`licenses/` 第三方材料（GPL-3.0 全文、源码获取与书面要约、Node/Playwright/Python/Chromium/Debian/JS 依赖声明）就绪且本地镜像核对通过；`licenses/Mihomo-NOTICE.md` 已填入上游源码链接、官方归档 URL/摘要与项目仓库 Issue 联系渠道。剩余（正式公开发布前）：维护者确认 Issue 渠道可用并保存固定源码归档；与 MetaCubeX 沟通官方镜像元数据冲突并保存记录 | 正式公开发布前：确认 `https://github.com/Billin9/ProxyHub` Issue 渠道并保存源码归档；与上游沟通元数据；发布前复跑 `pnpm check`、`pnpm check:public`、镜像构建核对并复扫公开内容 |
| R-01 | 真实 amd64 原生硬件与真实宿主机断电/磁盘写满未验证 | **未验证（残余风险；剩余项由维护者私有部署体验中自行验证（2026-12-18 决定））**：本次 B-02 真实线路验证环境为 macOS 27.0.1 arm64 / OrbStack linux/arm64；可用的 ARM64 测试主机无法验证原生 amd64；未用 QEMU/模拟冒充原生，也未执行真实宿主机断电/写满 | 由维护者私有部署体验中自行验证（2026-12-18 决定）：在真实 amd64 主机复跑 `load/run.py --platform linux/amd64`、故障/早到/超时场景与 `real-line/run.py`；在测试主机做断电/写满恢复演练并保留日志与卷快照 |
| R-02 | 真实屏幕阅读器与真机系统 200% 字体放大未验证 | **未验证（残余风险；剩余项由维护者私有部署体验中自行验证（2026-12-18 决定））** | 由维护者私有部署体验中自行验证（2026-12-18 决定）：使用 VoiceOver/TalkBack 与真机字体放大复测 390×844/320 布局、播报与触控目标 |

> 原 B-04（验收/实现口径差异：D-03、11-B 同名同上限、PH25 O-1–O-5）已逐项关闭并移出阻塞表，结论见 §3.3。

## 5. 待维护者确认的问题清单（汇总；按 2026-12-18 决定更新）

1. 项目开源许可证：**已决策并落地 Apache-2.0**（根 `LICENSE`/`NOTICE`、根与各 workspace `package.json`、Dockerfile 与文档已同步，选择记录与落地清单见 [`license-options.md`](./license-options.md)）；无需再次确认。
2. Mihomo 许可元数据冲突处理与 GPL-3.0 分发合规：合规材料已随镜像准备（见 §2.4 / `THIRD_PARTY_NOTICES.md`）；**仍为正式公开发布前待维护者完成事项，当前私有测试期不阻塞**——维护者确认源码要约中的项目仓库 Issue 联系渠道并保存固定源码归档，与上游沟通官方镜像 `MIT`/错误 `description` 元数据问题并保存记录；版本/digest 变更时同步更新许可材料与正式对外分发前复跑检查同样在正式公开发布前完成。
3. ~~第 12 组真机执行安排与设备/HTTPS 基址准备。~~ **已关闭（2026-12-17 完成真机验证）**：真机客户端验证通过，详见 `apps/server/verification/devices/REAL-CLIENT-RECORD.md`；限制如实保留：无脱敏截图（主人口头确认，按决定不另交截图）、Quantumult X / Shadowrocket 版本未记录、Clash 离线重启步骤未单独记录、采用非生产的纯 HTTP 测试台（正式 HTTPS 已由 PH23/PH29 验证）。
4. B-02 真实线路：① 已修复并关闭产品链路阻塞——AnyTLS 三格式支持、字符串端口规范化与同源重复连接身份保留最后一条去重已在分支 `Billin9/anytls-compat` 落地并通过 Round 2 真实复测（23/23 检查通过，真实 Gemini 判定/排名发布/四种导出通过，10 分钟低频完成）；② **剩余真实验证不再集中安排补测，由维护者私有部署体验中自行验证（2026-12-18 决定）**：真实受限/验证码/登录拦截反例、真实长时间高负载、真实设备真实线路缓存、真实第三方订阅服务端过期/403、真实宿主机断电/写满、真实 amd64 原生硬件（R-01）、真实屏幕阅读器/字体放大（R-02）与 QX/小火箭 AnyTLS 真机等均保持未验证标注；如遇到真实反例按 02-E 与模拟样例分开记录。
5. PH27 默认并发/超时值：**暂保持现状，待私有部署测试后由维护者再决定是否调整**（当前镜像与服务端已按此配置：轻量 12、浏览器 2、单节点 1 页、单页/单项 30s、整轮 30min、订阅 30s/4MiB/8MiB/5,000 条/深度 32；内存建议 1 GiB 起、浏览器并发 2）。
6. 是否还有其它待办：当前无新增阻塞私有部署测试期的待办；正式公开发布前由维护者按 §4 阻塞表与第 2 项许可收尾事项逐项确认，并决定是否及何时公开发布。

## 6. 本任务边界声明

- **当前状态（2026-12-18）**：全部改动（含此前各验证/修复分支）已合并 `master` 并推送至私有仓库 `Billin9/ProxyHub`；仓库保持私有，**未公开仓库、未公开发布版本、未打 tag、未发布公开镜像**。维护者决定暂不公开发布，进入私有仓库部署测试期（见第 1 节）。
- 此前验证与记录的历史边界保留如下（当时各分支以本地提交完成；该批改动现已随合并进入 `master` 并推送至私有仓库，仍未公开发布、未打 tag、未发布公开镜像）：
  - 2026-12-17 许可合规准备（`licenses/`、`delivery/license-options.md`、Dockerfile 与相关文档/检查脚本）当时只在本地分支提交，未发布镜像；本地构建验证使用的镜像仅保留在本机用于核对，未推送镜像仓库。
  - 2026-12-17 项目许可 Apache-2.0 落地（分支 `Billin9/license-land`，基线 `a00bbe9`：根 `LICENSE`/`NOTICE`、根与各 workspace `package.json`、`licenses/Mihomo-NOTICE.md`、Dockerfile、检查脚本与文档）当时同属本地提交，未发布镜像；本地构建镜像 `proxyhub/app:license-land-check` 仅保留本机用于核对，未推送镜像仓库。
  - 2026-12-17 第 12 组真机验证记录（分支 `Billin9/device-record`，基线 `2d11d7c`：新增 `apps/server/verification/devices/REAL-CLIENT-RECORD.md`，更新 `devices/RECORD.md` 与 `delivery/*` 文档）当时同属本地提交；仅文档与记录变更，未改产品运行时逻辑；真机测试在临时测试台上进行，测试令牌随测试台停止失效，无脱敏截图（主人口头确认）。
  - 2026-12-17 B-02 真实线路首次验证（分支 `Billin9/real-line-verify`，基线 `498fc79`）与修复后复测（分支 `Billin9/anytls-compat`，基线 `861473f`）当时同属本地提交，未发布镜像；首次验证未改产品运行时逻辑；复测修改 AnyTLS/字符串端口/同源去重产品逻辑与测试/文档，并小修 `real-line` 验证脚本。真实 provider 文件仅只读经环境变量传入，节点内容仅在内存与验证容器内 `0600` 临时文件，未写入仓库/记录；临时容器、网络、卷、镜像与临时目录已清理；DNS 仅在临时容器使用 `--dns` 宿主机网关，未修改宿主机系统 DNS/Clash 配置/路由；未修改真实 provider 文件、真实订阅或既有数据卷；记录仅含脱敏聚合与 `N1–N6`/`E1–E8`/`D1`，无节点凭据、真实出口 IP、DNS 地址或真实订阅 URL。
- 未修改主工作区、其他 worktree、滴答清单看板或任何真实数据卷/客户端配置；所有 Docker 验证使用独立临时命名卷、临时网络与本地受控模拟服务，结束后清理。
- 未修改真实第三方订阅、真实 provider 文件、真实节点或真实管理员密码；B-02 验证仅按授权在隔离临时容器/网络/卷中只读使用真实 provider 文件探测真实 `https://gemini.google.com/`（未登录、未提交问题、请求有界），并已在结束后清理全部临时资源；示例与记录均已脱敏。
