# ProxyHub V1 维护者发布前检查结果与待解决问题（PH29 + 验收口径核对）

更新日期：2026-12-17（验收口径核对更新：分支 `Billin9/qa-clarify`，基线 `f937e68`）
范围：ProxyHub 首版开源交付核对。本任务只整理证据、文档与检查入口，**未推送、未开 PR、未对外发布镜像或仓库，也未修改滴答清单看板**。

## 1. 维护者结论建议

**建议：暂缓对外发布（Conditional No-Go），先由维护者处理第 4 节阻塞项；原第 4 项验收口径差异已逐项关闭（见 §3.3），不再需要维护者确认。**

- 可以在内部评审源码、自托管文档与受控环境验证结果；单容器与核心业务流程在受控/模拟环境全部通过。
- 不建议在以下事项解决前对外发布镜像或声明 13 组验收全部通过：
  1. 第 12 组真机客户端（Clash / Quantumult X / Shadowrocket）0/3 未验证；
  2. 真实第三方线路与真实 Gemini 反例（第 02/09/12/13 组真实线路部分）未验证；
  3. 项目自身 `LICENSE` 未选定；Mihomo 上游 LICENSE/README 为 GPL-3.0 但官方镜像标签写 MIT 且未随镜像附带许可证文本，发布镜像前需完成 GPL-3.0 合规与第三方声明打包。
- 原第 4 项 D-03、11-B（G-01）与 PH25 O-1–O-5 已完成核对：O-1 已修复并补回归；其余判定实现符合设计并已对齐文档口径，详见 §3.3。

## 2. 已完成的发布前检查

### 2.1 功能、故障、设备前置与资源验收

| 检查 | 版本 / 环境 | 实际命令 | 结果 |
| --- | --- | --- | --- |
| 交付综合对照 | 基线 `1d000c7` + PH29 工作树；口径核对分支 `Billin9/qa-clarify`（基线 `f937e68`） | 人工汇总（见 [`acceptance-matrix.md`](./acceptance-matrix.md)） | 01、03–11、13 组模拟/受控项通过；02 模拟通过/真实反例未验证；12 真机未验证；7 项验收口径已关闭，详见对照表 |
| 类型检查 + 全量自动化测试 | Node v24.22.1（宿主），macOS 27.0.1 arm64 | `pnpm check` | **通过**：契约/后端 275 项（274 通过、1 skipped 按需慢探测；含 O-1 新增回归 1 项）、前端 Vitest 10 文件 70 通过 |
| 筛选、模板、导入核心专项 | 同上 | `pnpm test:core`（新增脚本） | **通过**：80 项，0 失败 |
| 浏览器 e2e 回归 | Playwright 1.66.0 / Chromium Headless，宿主 | `pnpm --filter @proxyhub/web run test:e2e` | **通过**：18/18（10.1s） |
| 脱敏 fixtures 校验 | uv + pyyaml | `uv run fixtures/tools/validate_fixtures.py` | **通过**：7290 项检查全部通过 |
| 公开内容与第三方声明检查 | Node 24 | `pnpm check:public` | **通过**：扫描全部已跟踪文本文件 0 命中；声明版本与 Dockerfile 一致（口径核对更新后复扫通过） |
| PH11 隔离与归属（记录既有） | 真实 Mihomo v1.19.34 容器 + 受控出口 | 既有 `probe-isolation/RECORD.md` | 59/59 通过；31 条归属记录真值核对一致、直连泄漏 0（PH29 未重跑，因本次未改探测内核） |
| PH19 探测链路 | 受控本地模拟 | `node apps/server/verification/pipeline/run.ts --out /tmp/ph29-pipeline.json` | **通过**：4 候选、3 探测/1 静态跳过、12 次请求、错配 0、迟到写入 0、活动绑定 0 |
| PH23 单容器端到端联调 | `proxyhub/app:ph29-e2e`，全新卷/网络/容器 | `uv run apps/server/verification/e2e/run.py --image proxyhub/app:ph29-e2e --output /tmp/ph29-e2e-record.json` | **通过**：49/49，20.4s（构建 10.6s） |
| PH25 故障验收 | 受控执行器/虚拟时钟/临时卷 | `node apps/server/verification/faults/run.ts --output /tmp/qa-faults-final.json` | 口径核对后复跑 **103/103 通过**（约 7.5s，泄露审计 0 命中）；O-1 孤儿清单清理检查、O-2–O-5 口径说明与 O-4 聚合快捷地址断言均已更新（见 §3.3）；仓库 `record.json` 保留 PH25 原始记录，复跑说明见 `faults/RECORD.md` |
| PH26 设备服务端准备 | 隔离实例 + 本机只读前置检查 | `node apps/server/verification/devices/run.ts --out /tmp/ph29-devices.json` | 服务端/前置 **296/296 通过**；真实客户端 **0/3 blocked**（Clash/QX/Shadowrocket 全部未验证） |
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
- 本地等价命令均已执行并通过；**GitHub Actions 远端尚未实际运行**（本任务不推送、未触发远程 CI）。首次推送后请核对 Ubuntu 环境下 Chromium 安装与 e2e 通过情况。

### 2.3 敏感内容与日志检查

- 新增 `scripts/check-public-content.mjs`（`pnpm check:public`）：扫描全部已跟踪文本文件，检查本机绝对路径（`/Users/*`、`/home/*` 除 `/home/proxyhub`）、非保留域邮箱、私钥标记、云平台访问令牌样式、易误提交的凭据文件（`.env*`、`*.pem`、`*.key` 等）与未脱敏订阅路径令牌（`/sub/<类型>/<24+ 字符>`）；同时核对 `THIRD_PARTY_NOTICES.md` 中 Mihomo/Playwright/Node 版本与摘要及 `docker/Dockerfile` 一致、记录 Mihomo 许可差异。
- 人工抽查：`README.md`、`docker/README.md`、`docker/RECORDS.md`、`apps/server/samples/nodes/*`、`apps/server/verification/*/RECORD.md` 与 `record.json`；PH25 记录 `rawRecordLeakCount=0`；PH23 代理/应用日志无令牌且含 `[REDACTED]`；PH29 记录链接 `[REDACTED]`、可信状态记录不入 record、恢复 CLI 输出无密码/令牌/哈希；主实例容器日志无管理员密码/令牌。
- 结论：**已跟踪公开文件与本次生成记录中未发现真实凭据、个人信息或未脱敏令牌**。允许的保留域/文档 IP 与虚构占位值均符合 `fixtures/README.md` 的凭据策略。

### 2.4 Mihomo 分发许可与第三方声明

核对结果详见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)，关键结论：

- **Mihomo v1.19.34**：上游 tag `v1.19.34` 的 `LICENSE` 是 GNU GPL v3 全文（674 行，SHA-256 `3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986`）；上游 README License 节声明 GPL-3.0，并附加「非 MetaCubeX 关联下游项目名称不得包含 `mihomo` 一词」。
- **上游镜像元数据冲突**：`metacubex/mihomo:v1.19.34@sha256:4c2495d705f152897a58eac410350f243835fd01ce2fe44949a571faa824d532` 的镜像标签 `org.opencontainers.image.licenses` 写为 `MIT`（描述文本也为无关内容），且镜像内**未附带 `LICENSE` 文本**。`docker/Dockerfile` 仅复制其静态二进制 `/mihomo`，当前镜像内因此也没有 Mihomo 许可证文本。
- **合规缺口**：若对外分发含 Mihomo 二进制的镜像，需先与上游确认许可元数据差异，并按 GPL-3.0 履行分发义务（随分发提供 GPL-3.0 许可证文本、版权声明与对应源码获取方式/书面要约），同时确保下游项目名称不含 `mihomo`（当前 `ProxyHub` 符合）。
- **项目自身许可**：仓库尚无 `LICENSE` 文件，需维护者选定并在 README/镜像标签保持一致。
- **其他组件**：Node.js 24.24.0（MIT）、Python 3.12.16（PSF-2.0）、Playwright 1.66.0（Apache-2.0）、Chrome Headless Shell 160.0.8195.19（Chromium BSD 风格 + 内置第三方许可，镜像内 `LICENSE.headless_shell` 已存在并保留）、Debian bookworm 运行库（各自包许可，镜像内 `/usr/share/doc/*/copyright`）、JS 依赖许可字段齐全（MIT/ISC/Apache-2.0/BSD-3-Clause/BSD-2-Clause/BlueOak-1.0.0/MPL-2.0）。
- **建议动作**：补齐 `LICENSE`、生成并随镜像/发布物分发第三方声明包、在 `docker/Dockerfile`/镜像标签中修正 Mihomo 许可说明并附 GPL-3.0 文本；升级依赖或基础镜像 digest 时同步更新 `THIRD_PARTY_NOTICES.md`（`pnpm check:public` 会核对版本一致）。

## 3. 交付核对期间发现并处理的事项

### 3.1 已处理（PH29 内最小改动）

- **PH25 故障验证脚本 2 项过期断言**：PH28 D-01 修复后，删除最后一条来源时首页快照返回 `state=unpublished` + `unpublishedReason=no_sources`（发布批次仍为 `all_rejected` 空结果并更新发布时间）；PH25 脚本原先仍断言 `published_empty`，导致 `04-F-delete-last` 与 `10-E-delete-and-last-source` 失败。已更新 `apps/server/verification/faults/scenarios/cache.ts`、`permissions.ts` 与 `apps/server/verification/faults/RECORD.md` 对应口径，复跑 **103/103 通过**。未改动产品运行时代码。
- **新增 PH29 干净环境 Docker 复验脚本与记录**：`apps/server/verification/delivery/run.py`（PEP 723，标准库 + 复用 PH23 e2e 受控网络/测试 CA/HTTPS 客户端）与 `record.json`、`RECORD.md`，覆盖任务卡第 2 项全部复验点。
- **新增 CI、公开内容检查与交付文档**：`.github/workflows/ci.yml`、`scripts/check-public-content.mjs`、`delivery/*`、`THIRD_PARTY_NOTICES.md`，并在根 `package.json` 追加 `test:core` 与 `check:public` 脚本（最小追加）。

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
| B-01 | 第 12 组真机设备验收（Clash/ClashX Meta、Quantumult X、Shadowrocket；两轮互换、path 显式/省略、离线/在线、空结果/删除缓存残留、小火箭链接/二维码） | **未验证/阻塞**：PH26 服务端准备 296/296，但真机 0/3 blocked（屏幕锁定、无 iOS 设备、客户端未安装）；无真机脱敏截图 | 解锁桌面 GUI + 准备 iOS 真机与可被设备信任的 HTTPS 基址；备份客户端配置后按 `devices/RECORD.md` §6–7 逐项执行并保存脱敏截图、客户端/系统版本、可见节点与时间；服务端结果与客户端缓存残留分开记录 |
| B-02 | 真实第三方代理线路、真实 Gemini 页面反例（含真实受限/验证码/登录拦截/出口漂移）与真实长时间负载（第 02/09/12/13 组真实部分） | **未验证**：现有证据全部为受控出口、模拟页面与合成数据；既有 `.gstack` 实验仅背景参考且不随仓库分发 | 获准后配置真实订阅/节点与 `PROXYHUB_GEMINI_URL=https://gemini.google.com/`，记录节点数/协议/时间/截图与真实判定；真实资源/长时间运行单独记录；真实反例与模拟样例分开保存 |
| B-03 | 项目自身 `LICENSE` 未选定；Mihomo GPL-3.0 分发合规与官方镜像 `MIT` 标签冲突；第三方许可文本未随镜像打包 | **阻塞发布镜像** | 维护者选定项目 LICENSE；与上游确认 Mihomo 许可元数据；在镜像/发布物附带 GPL-3.0 文本与源码获取说明、保留 Chromium `LICENSE.headless_shell`、补齐 JS/其他组件声明；更新 `THIRD_PARTY_NOTICES.md` 与 Dockerfile 标签并执行 `pnpm check:public` |
| R-01 | 真实 amd64 原生硬件与真实宿主机断电/磁盘写满未验证 | **未验证（残余风险）** | 在真实 amd64 主机复跑 `load/run.py --platform linux/amd64`、故障/早到/超时场景；在测试主机做断电/写满恢复演练并保留日志与卷快照 |
| R-02 | 真实屏幕阅读器与真机系统 200% 字体放大未验证 | **未验证（残余风险）** | 使用 VoiceOver/TalkBack 与真机字体放大复测 390×844/320 布局、播报与触控目标 |

> 原 B-04（验收/实现口径差异：D-03、11-B 同名同上限、PH25 O-1–O-5）已逐项关闭并移出阻塞表，结论见 §3.3。

## 5. 待维护者确认的问题清单（汇总）

1. 项目开源许可证选择（仓库目前无 `LICENSE`）。
2. Mihomo 许可元数据冲突处理与 GPL-3.0 分发合规（见 §2.4 / `THIRD_PARTY_NOTICES.md`）。
3. 第 12 组真机执行安排与设备/HTTPS 基址准备。
4. 真实线路/真实 Gemini 反例复测安排。
5. 是否接受 PH27 默认并发/超时值作为首版默认（当前镜像与服务端已按此配置：轻量 12、浏览器 2、单节点 1 页、单页/单项 30s、整轮 30min、订阅 30s/4MiB/8MiB/5,000 条/深度 32；内存建议 1 GiB 起、浏览器并发 2）。

## 6. 本任务边界声明

- 未合并进 `master`、未推送、未开 PR、未发布镜像或制品；所有改动仅在本分支工作树内并已本地提交。
- 未修改主工作区、其他 worktree、滴答清单看板或任何真实数据卷/客户端配置；所有 Docker 验证使用独立临时命名卷、临时网络与本地受控模拟服务，结束后清理。
- 未操作真实第三方订阅、真实节点或真实管理员密码；示例与记录均已脱敏。
