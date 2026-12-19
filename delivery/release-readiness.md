# ProxyHub V1 源码公开与验证记录

> 下文 PH27 参数与容器实测对应当时的镜像。后续检测改动的默认值、内存建议和本地验证范围见[探测性能记录](../apps/server/verification/pipeline/PERF.md)与[部署说明](deployment-and-recovery.md)。

更新日期：2026-12-20

## 1. 发布范围与验证结论

[Billin9/ProxyHub](https://github.com/Billin9/ProxyHub) 仅公开源码和构建说明，不发布预构建镜像。用户按[部署与恢复指南](deployment-and-recovery.md)自行构建。B-03 仅在向他人分发含 Mihomo 的镜像或二进制时适用。

- 2026-12-17 的 B-02 修复后复测覆盖真实 Gemini 页面、排名、发布和四种导出。第 12 组真机验收使用受控样例。两者的证据范围见 §2.1。
- 2026 年 12 月 18–19 日的[自托管实例只读记录](acceptance-matrix.md#22-自托管实例运行记录)补充了真实订阅拉取、HTTP 403 缓存回退和原生 amd64 日常运行证据。实例连续运行超过 23 小时，8 个任务全部完成。最近一次定时全量检测 164 个候选，约 122 秒完成，发布 31 个节点、11 个地区。
- 2026-12-19，维护者确认已在手机上实测 Quantumult X、Shadowrocket 的 AnyTLS，真实线路配置持续使用中。
- 未观察到真实 Gemini 受限、验证码或登录拦截。仍缺少数小时持续高负载、原生 amd64 专项压测及故障演练等证据，详见 §4。

## 2. 既有验证与许可核对

### 2.1 功能、故障、设备前置与资源验收

| 检查 | 版本 / 环境 | 实际命令 | 结果 |
| --- | --- | --- | --- |
| 交付综合对照 | 基线 `1d000c7` + PH29 工作树；口径核对分支 `Billin9/qa-clarify`（基线 `f937e68`）；真机验证分支 `Billin9/device-record`（基线 `2d11d7c`）；真实线路首次分支 `Billin9/real-line-verify`（基线 `498fc79`）；AnyTLS/端口/去重修复与 B-02 复测分支 `Billin9/anytls-compat`（基线 `861473f`） | 人工汇总（见 [`acceptance-matrix.md`](./acceptance-matrix.md)） | 01、03–11、13 组模拟/受控项通过；02 模拟通过/真实反例未验证（产品链路 Round 2 已执行真实 Gemini 判定 32 可访问/0 受限/4 未知，真实反例未遇到）；12 真机验证通过（受控 fixtures + 纯 HTTP 测试台；无截图、QX/SR 版本未记录）且真实线路导出抽样逐字段通过（真实线路下的缓存边界未单独验证）；B-02 产品链路阻塞已关闭并保留真实反例/长时间负载等未验证项；7 项验收口径已关闭，详见对照表 |
| 类型检查 + 全量自动化测试 | Node v24.22.1（宿主），macOS 27.0.1 arm64 | `pnpm check` | **通过**：契约/后端 275 项（274 通过、1 skipped 按需慢探测；含 O-1 新增回归 1 项）、前端 Vitest 10 文件 70 通过 |
| 默认 HTTP / 可选 HTTPS 部署调整验证 | 分支 `Billin9/http-default`（基线 `1146a6a`），Node v24.22.1、macOS 27.0.1 arm64、Docker 29.8.2 linux/arm64 | `pnpm check`、`pnpm check:public`、构建 arm64 镜像并临时容器验证默认 HTTP 与内置 HTTPS | **通过**：契约/后端 285 项（284 通过、1 skipped）、前端 70 通过、公开内容检查通过；临时容器验证 HTTP 健康检查/登录（Cookie 无 Secure）/HTTP 链接签发与 HTTPS 健康检查/登录（Cookie 带 Secure）/HTTPS 链接签发/Docker HEALTHCHECK 均通过；fail-closed 启动报错符合预期；临时容器/卷/证书目录已清理 |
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
| 第 12 组真机验证（设备可用性与缓存） | 2026-12-17（Asia/Shanghai）；真实服务端代码 + 受控执行器 + 脱敏 fixtures（`sketch-round` / `sketch-round.round2`）；`harness.ts --plain-http` 纯 HTTP 测试台；ClashX Meta `v1.4.48`（build `803`，核心 Mihomo Meta `v1.19.34`）；iPhone Quantumult X / Shadowrocket（客户端版本未记录） | 人工真机执行（操作步骤见 `apps/server/verification/devices/HARNESS.md`；结果记录见 `devices/REAL-CLIENT-RECORD.md`） | **通过**：Clash 4 份（显式/省略 `path` × 上限 1/5）与 QX 2 份（上限 1/5）配置导入、两轮排名刷新、空结果、删除后刷新/切换；Shadowrocket 单节点订阅/二维码、仅上限隐藏、主动撤销、失去资格、恢复资格、重新签发（新短编号 `5VPSS8`）均符合验收要求与设计口径。QX 模板四轮修正（`57cbcc7`/`c033fce`/`939fc9d`/`2d11d7c`）已合并且 fixtures 校验/测试全绿。**无脱敏截图（主人口头确认，按决定不另交截图）；QX/Shadowrocket 版本未记录**；本轮只覆盖受控样例，后续维护者真机确认见 §1 |
| B-02 真实线路与真实 Gemini 有界验证 | 2026-12-17T10:54:23Z–11:07:54Z（18:54–19:07 UTC+8），耗时 810.7s；分支 `Billin9/anytls-compat`，运行基线 `861473f`；macOS 27.0.1 arm64 + Docker 29.8.2（OrbStack linux/arm64）；临时镜像 `proxyhub/app:real-line-96743`（`sha256:bb86b014…`，860.0 MiB，已删除）；只读真实 provider 原始 39 条 `anytls`（全字符串端口，前 4 条连接身份重复）→ 产品规范化/去重 36 条；`PROXYHUB_GEMINI_URL=https://gemini.google.com/` | `PROXYHUB_REAL_PROVIDER_FILE=<只读 provider> uv run --offline apps/server/verification/real-line/run.py --offline-build`（临时容器 `--dns` 指向宿主机网关绕过 `198.18.0.0/15`，不改宿主机设置；详见 `apps/server/verification/real-line/RECORD.md` §0） | **23/23 检查通过、脱敏审计 0 命中、清理完成；产品链路阻塞已关闭**：原始文件直传导入 HTTP 200/`ok=true`，`nodeCount=36`、`listVersion=1`、`syncState=ok`，nodeKey 36/36 一致；单源真实任务 106.4s 完成 36 探测：`protocolIncompatibleCount=0`、`conversionErrorCount=0`、32 `accessible`、0 `restricted`、4 `unknown`（2 `unrecognized_question_ui` + 2 `timeout`）、31 合格/14 地区、`published_new`；出口观测 34/36（34 唯一出口、无共用、无漂移；2 超时未观测）；快捷 Clash（14 节点）/QX（14 行）/命名配置专属节点（14 节点）+完整配置字节保真/小火箭 anytls URI+订阅逐字段通过。**真实反例未遇到/未验证**。旁路低频补充（不计产品验收）：N1–N6 串行 2 轮 + 10 分钟低频 11 轮全部完成（23/23 `verified`，20 `accessible` + 3 `unrecognized_question_ui`；N5/N3 真实出口漂移；`anyNodeExitMatchesDirect=true` 环境相关）；产品 36 + 旁路 23 = 59 次真实 Gemini 页面加载 ≤80。本轮使用本地 HTTPS 侧车，后续真实订阅与主机证据见 §1 |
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
- 上述结果为当时的本地验证，远端 GitHub Actions 结果应按对应提交单独核对。

### 2.3 敏感内容与日志检查

- 新增 `scripts/check-public-content.mjs`（`pnpm check:public`）：扫描全部已跟踪文本文件，检查本机绝对路径（`/Users/*`、`/home/*` 除 `/home/proxyhub`）、非保留域邮箱、私钥标记、云平台访问令牌样式、易误提交的凭据文件（`.env*`、`*.pem`、`*.key` 等）与未脱敏订阅路径令牌（`/sub/<类型>/<24+ 字符>`）；同时核对 `THIRD_PARTY_NOTICES.md` 中 Mihomo/Playwright/Node/Python 版本、commit 与镜像摘要和 `docker/Dockerfile` 一致、记录 Mihomo 许可差异；核对根 `LICENSE` 存在且与 Apache-2.0 官方标准全文 SHA-256 及关键标记一致、根 `NOTICE` 含项目名/年份/仓库与许可声明、根与各 workspace `package.json` 的 `license="Apache-2.0"`；并核对 `licenses/` 必需文件存在性、上游全文 SHA-256 与关键标记、声明文件版本一致性、Mihomo 源码与归档链接、发布范围和再分发说明、Dockerfile 的 `/licenses/` 与项目 `LICENSE`/`NOTICE` 复制指令及 `chmod 0644`、Chromium `LICENSE.headless_shell` 校验，以及 `PROJECT_LICENSE`/`proxyhub.project.license`/镜像描述为 Apache-2.0、组合许可标签包含 Apache-2.0 且保留 `GPL-3.0-only` 与 `MIT`/`PSF-2.0`/`BSD-3-Clause`、不得单一标宽松许可且无项目许可占位。逐字保留的上游许可证全文（含根 `LICENSE`）仅跳过邮箱规则，其余敏感模式照常扫描。
- 人工抽查：`README.md`、`docker/README.md`、`docker/RECORDS.md`、`apps/server/samples/nodes/*`、`apps/server/verification/*/RECORD.md` 与 `record.json`；PH25 记录 `rawRecordLeakCount=0`；PH23 代理/应用日志无令牌且含 `[REDACTED]`；PH29 记录链接 `[REDACTED]`、可信状态记录不入 record、恢复 CLI 输出无密码/令牌/哈希；主实例容器日志无管理员密码/令牌。
- B-02 真实线路验证泄漏审计（2026-12-17 Round 2）：检查 44 个 provider 敏感值（节点名/服务器/密码/SNI 等）及本次管理员密码，记录、应用日志、侧车日志与旁路输出均 0 命中；旁路输出原始出口 IP 泄漏与 provider 凭据泄漏均为 0；记录中本机绝对路径 0 命中；DNS 摘要不含 DNS 地址/域名/解析 IP；订阅令牌在 `record.json` 与操作日志中全部为 `[REDACTED]`（`real-line/record.json` 的 `leakAudit`）。
- 检查范围仅限当时已跟踪的文本及专项抽查。未跟踪文件、二进制内容、真实环境地址和完整 Git 历史需单独核查。

### 2.4 Mihomo 分发许可、第三方声明与合规准备状态

核对结果详见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)、[`../licenses/README.md`](../licenses/README.md) 与 [`license-options.md`](./license-options.md)，关键结论与进展：

- **Mihomo v1.19.34**：上游 tag `v1.19.34` 解析到 commit `0455d0d28c4526937380505153e65a843d8612e8`；该 commit 的 `LICENSE` 是 GNU GPL v3 全文（674 行，SHA-256 `3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986`），README License 节声明 GPL-3.0，并附加「非 MetaCubeX 关联下游项目名称不得包含 `mihomo` 一词」（未声明 "or later"，按 `GPL-3.0-only` 处理）。
- **上游镜像元数据冲突**：`metacubex/mihomo:v1.19.34@sha256:4c2495d705f152897a58eac410350f243835fd01ce2fe44949a571faa824d532` 的镜像标签 `org.opencontainers.image.licenses` 写为 `MIT`、`description` 为无关文本，且镜像内**未附带 `LICENSE` 文本**；但其 `org.opencontainers.image.revision` 标签正是上游 commit `0455d0d28c4526937380505153e65a843d8612e8`，`mihomo -v` 输出 `Mihomo Meta v1.19.34`（Go 1.26.11，构建时间 2026-11-11）。ProxyHub 以源码 LICENSE/README 的 GPL-3.0 为准，不依赖错误标签。
- **项目自身许可（2026-12-17 已决策落地）**：维护者选定 **Apache-2.0**。根 `LICENSE` 为 Apache License 2.0 官方标准全文（202 行、11,358 字节，SHA-256 `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`，未改条文）；根 `NOTICE` 声明项目名 ProxyHub、`Copyright 2026 ProxyHub maintainers`、仓库 `https://github.com/Billin9/ProxyHub` 与第三方组件指引（不含真实姓名或邮箱）；根与 `packages/contracts`、`apps/server`、`apps/web` 的 `package.json` 均声明 `"license": "Apache-2.0"`；`README.md`、`THIRD_PARTY_NOTICES.md`、`licenses/README.md`、`delivery/*` 与 `docker/README.md` 已同步；选择记录与落地清单见 [`license-options.md`](./license-options.md)。
- **已准备的随镜像/发布物许可材料（2026-12-17）**：新增仓库 `licenses/`，由 `docker/Dockerfile` 以 `COPY --chown=proxyhub:proxyhub licenses/ /licenses/` 复制进镜像 `/licenses/`；项目根 `LICENSE`、`NOTICE` 复制为 `/licenses/ProxyHub-LICENSE.txt`、`/licenses/ProxyHub-NOTICE.txt` 并 `chmod 0644`：
  - `Mihomo-COPYING.txt`（GPL-3.0 全文，SHA-256 与上游一致）与 `Mihomo-NOTICE.md`（上游仓库/tag/commit、对应源码获取方式、源码归档 URL/摘要、中英文源码信息、源码修订与名称约束、上游元数据差异、再分发检查清单）；
  - `Node.js-LICENSE.txt`（24.24.0，MIT，含内置第三方声明）、`Playwright-LICENSE.txt`（1.66.0，Apache-2.0）、`Python-LICENSE.txt`（3.12.16，PSF-2.0）、`Chromium-Headless-Shell-NOTICE.md`（`chromium_headless_shell-1259` / `160.0.8195.19` 与镜像内 `LICENSE.headless_shell` 位置、主许可摘录与核对摘要）、`Python-and-Debian-NOTICE.md`（Python 相关包与 Debian `/usr/share/doc/*/copyright` 位置）、`JavaScript-Dependencies-NOTICE.md`（服务端 72 个生产第三方包 + 前端打包 React/ReactDOM/scheduler 的逐包许可文本）；
  - `docker/Dockerfile` 在 Playwright 安装后显式校验 Chromium `LICENSE.headless_shell` 存在并保留；未删除 Playwright 许可文件或 `ABOUT`。
- **镜像标签与打包**：`docker/Dockerfile` 的 `ARG PROJECT_LICENSE=Apache-2.0`、`proxyhub.project.license="${PROJECT_LICENSE}"`；`org.opencontainers.image.licenses` 使用组合 SPDX 表达式 `Apache-2.0 AND GPL-3.0-only AND MIT AND PSF-2.0 AND BSD-3-Clause`（项目自身与 Playwright 为 `Apache-2.0`，Mihomo 为 `GPL-3.0-only`，另含 Node.js、Python 与 Debian/Chromium 等第三方许可），`org.opencontainers.image.description` 说明项目采用 Apache-2.0、镜像含 GPL-3.0-only 的 Mihomo 并指向 `/licenses/`；保留 `proxyhub.mihomo.license="GPL-3.0-only"`、`proxyhub.mihomo.commit`、`proxyhub.python.version`、`proxyhub.licenses.path="/licenses"`、`proxyhub.third-party-notices="/licenses/README.md"` 等标签，不把整体镜像标为单一 MIT 或 Apache-2.0。
- **持续检查**：`pnpm check:public` 已校验根 `LICENSE`（Apache-2.0 标准全文 SHA-256 与关键标记）、根 `NOTICE`（项目名/年份/仓库/许可声明）、根与各 workspace `package.json` 的 `license="Apache-2.0"`、`licenses/` 许可证文件存在性与四份全文 SHA-256/标记、版本/commit/摘要一致性、Mihomo 固定提交源码与归档链接、发布范围和再分发说明、Dockerfile 的 `/licenses/` 与项目 `LICENSE`/`NOTICE` 复制/`chmod 0644`、Chromium 许可校验，以及 `PROJECT_LICENSE`/`proxyhub.project.license`/镜像描述为 Apache-2.0、组合标签包含 Apache-2.0 且保留 `GPL-3.0-only` 与第三方许可。
- **源码信息**：[Mihomo 声明](../licenses/Mihomo-NOTICE.md)保留上游源码与归档摘要。上游元数据问题可另行反馈。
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
- **默认 HTTP / 可选 HTTPS 部署调整（2026-12-18，分支 `Billin9/http-default`，基线 `1146a6a`）**：`apps/server/src/links/base-url.ts` 与 `config.ts` 接受并规范化 `http://`/`https://` 访问基址（仍拒绝凭据、查询/片段、空白/控制字符、`//` 路径与其他 scheme；未配置保持 `503 BASE_URL_REQUIRED`，错误文案改为「尚未配置访问基址（PROXYHUB_PUBLIC_BASE_URL）」）；`config.ts` 新增 `PROXYHUB_TLS_CERT_PATH`/`PROXYHUB_TLS_KEY_PATH` 成对校验、文件读取与 `createSecureContext` 格式/配对校验，fail-closed，启用内置 HTTPS 时拒绝 `http://` 访问基址；`app.ts` 按配置创建 HTTPS 监听并设置 `trustProxy: 'loopback'`，`index.ts` 启动日志按 scheme 输出且不打印敏感信息；`auth/{session,service,routes,index}.ts` 的会话与清除 Cookie 按访问 scheme 传入 `Secure`，`http.ts` 更新未配置基址文案；`docker/Dockerfile` 健康检查兼容可选 TLS。测试新增 `apps/server/test/tls.test.ts`（TLS 环境变量成对/缺文件/非法格式/证书私钥不匹配、默认 HTTP 启动 + 非 Secure Cookie + HTTP 链接签发、HTTPS 启动 + Secure Cookie），并更新 `links.test.ts`、`auth.test.ts`、`links-http.test.ts` 等既有断言。验证：`pnpm check` 通过（契约/后端 285 项：284 通过、1 按需跳过；前端 Vitest 70 通过），`pnpm check:public` 通过；本地构建 arm64 镜像 `proxyhub/app:http-default-check` 并用临时容器/卷验证：默认 HTTP 下 `/api/health` 200、管理员初始化与登录 200（`Set-Cookie` 无 `Secure`，保留 `HttpOnly; SameSite=Strict`）、`POST /api/links/quick` 返回 `http://.../sub/clash/<token>` 且 `/api/links` 可列出、退出清除 Cookie 无 `Secure`；挂载临时自签证书后 HTTPS 启动成功、`https` 健康检查 200、登录 Cookie 带 `Secure`、`/api/session` 已认证、快捷链接为 `https://`、Docker HEALTHCHECK 为 `healthy`，启动日志无密码/私钥；只设一个 TLS 变量、TLS + `http://` 基址、证书文件缺失均以退出码 1 明确报错。主工作区 `docs/designs/` 未修改；文档同步 `docker/compose.example.yml`、`docker/nginx-proxy.conf.example`、`docker/README.md`、根 `README.md`、`delivery/*`、`packages/contracts/{runtime.md,http-api.md}` 与相关源码 README。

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

## 4. 验证状态与复测方法

| 编号 | 已有证据 | 未验证项或适用条件 |
| --- | --- | --- |
| B-01 设备 | 第 12 组受控样例真机流程通过。2026-12-19 维护者确认，手机上仍在使用 Quantumult X 和 Shadowrocket 的 AnyTLS 配置 | 受控测试台为 HTTP，未留脱敏截图，Clash 离线重启步骤未单列。真实线路下多轮刷新、切换、删除后的缓存行为未独立验证 |
| B-02 真实线路 | 兼容性阻塞已关闭。实例累计 120 次可访问、60 次未知、0 次受限。两源中一源正常，另一源 403 后保留缓存并继续完成任务 | 真实受限、验证码、登录拦截、明确过期和限流未单独验证。需按场景记录真实结果 |
| B-03 Mihomo 分发 | 本次仅源码，不适用二进制分发检查 | 若将来向他人提供镜像或二进制，按 §2.4 和[再分发说明](../licenses/Mihomo-NOTICE.md)复核许可和完整对应源码 |
| R-01 主机与负载 | 原 ARM64 测试主机上的 amd64 数据来自模拟。后续原生 amd64 实例已验证日常运行和定时全量检测 | 在测试环境另做原生 amd64 正式压测、故障演练、数小时持续高负载、真实断电及磁盘写满恢复验证 |
| R-02 无障碍 | 已检查 ARIA、焦点及等效视口 | 真机 VoiceOver、TalkBack 与系统字号 200% 下的布局、朗读和触控未验证 |

原 B-04 验收口径差异已关闭，见 §3.3。分项复测建议见[验收对照表](acceptance-matrix.md) §4.2。

## 5. 维护与复核

- 项目许可和再分发条件见[许可决策](license-options.md)。升级依赖时同步更新第三方声明、固定版本与摘要，并复核自建镜像中的许可材料。
- 当前浏览器并发默认 3，单项超时默认 60 秒并按阶段预算调整。建议 2 GiB 起观察资源峰值。PH27 的历史参数仅用于解释当时的测量结果。
- 默认 HTTP 仅建议在本机或可信私网使用。公网或不可信网络请使用内置 HTTPS 或 HTTPS 反向代理。

## 6. 证据边界

现场结果来自维护者提供的脱敏统计，不包含主机地址、源链接或节点信息。以下为历史验证记录，不代表对当前提交重新执行了同一批测试。

- 2026-12-17 至 18 日的本地核对范围如下。
  - 2026-12-17 许可合规准备（`licenses/`、`delivery/license-options.md`、Dockerfile 与相关文档/检查脚本）当时只在本地分支提交，未发布镜像；本地构建验证使用的镜像仅保留在本机用于核对，未推送镜像仓库。
  - 2026-12-17 项目许可 Apache-2.0 落地（分支 `Billin9/license-land`，基线 `a00bbe9`：根 `LICENSE`/`NOTICE`、根与各 workspace `package.json`、`licenses/Mihomo-NOTICE.md`、Dockerfile、检查脚本与文档）当时同属本地提交，未发布镜像；本地构建镜像 `proxyhub/app:license-land-check` 仅保留本机用于核对，未推送镜像仓库。
  - 2026-12-17 第 12 组真机验证记录（分支 `Billin9/device-record`，基线 `2d11d7c`：新增 `apps/server/verification/devices/REAL-CLIENT-RECORD.md`，更新 `devices/RECORD.md` 与 `delivery/*` 文档）当时同属本地提交；仅文档与记录变更，未改产品运行时逻辑；真机测试在临时测试台上进行，测试令牌随测试台停止失效，无脱敏截图（主人口头确认）。
  - 2026-12-17 B-02 真实线路首次验证（分支 `Billin9/real-line-verify`，基线 `498fc79`）与修复后复测（分支 `Billin9/anytls-compat`，基线 `861473f`）当时同属本地提交，未发布镜像；首次验证未改产品运行时逻辑；复测修改 AnyTLS/字符串端口/同源去重产品逻辑与测试/文档，并小修 `real-line` 验证脚本。真实 provider 文件仅只读经环境变量传入，节点内容仅在内存与验证容器内 `0600` 临时文件，未写入仓库/记录；临时容器、网络、卷、镜像与临时目录已清理；DNS 仅在临时容器使用 `--dns` 宿主机网关，未修改宿主机系统 DNS/Clash 配置/路由；未修改真实 provider 文件、真实订阅或既有数据卷；记录仅含脱敏聚合与 `N1–N6`/`E1–E8`/`D1`，无节点凭据、真实出口 IP、DNS 地址或真实订阅 URL。
- 未修改主工作区、其他 worktree、滴答清单看板或任何真实数据卷/客户端配置；所有 Docker 验证使用独立临时命名卷、临时网络与本地受控模拟服务，结束后清理。
- 2026-12-18 默认 HTTP/可选 HTTPS 调整（分支 `Billin9/http-default`，基线 `1146a6a`）仅修改产品代码、测试、Docker 示例/健康检查与文档；未修改主工作区 `docs/designs/`、其他 worktree、真实数据卷或运行中服务。Docker 验证使用独立临时容器、命名卷与临时自签证书目录，结束后已清理；验证镜像 `proxyhub/app:http-default-check` 仅在本机构建，未推送镜像仓库。
- 未修改真实第三方订阅、真实 provider 文件、真实节点或真实管理员密码；B-02 验证仅按授权在隔离临时容器/网络/卷中只读使用真实 provider 文件探测真实 `https://gemini.google.com/`（未登录、未提交问题、请求有界），并已在结束后清理全部临时资源；示例与记录均已脱敏。
