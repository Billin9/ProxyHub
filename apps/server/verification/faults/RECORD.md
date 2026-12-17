# PH25 故障验收记录：缓存回退、发布一致性、断电与旧卷恢复、撤销和令牌对照

- 验证入口：`node apps/server/verification/faults/run.ts --output apps/server/verification/faults/record.json`
- 原始记录：`apps/server/verification/faults/record.json`（103 项检查、发布版本与令牌对照表、对外可见状态矩阵、脱敏日志样本、复现矩阵）
- 运行前置：先在仓库根目录执行 `pnpm build`（`run.ts` 依赖 `apps/server/dist/recovery-cli.js` 与 `admin-cli.js`）
- 验证时间：2026-12-16T20:35:52Z（2026-12-17 04:35 UTC+8），约 5.6 秒
- 分支 / 验证时 HEAD：`Billin9/ph25-faults` / `267878f9973197ee3a1d0b6a459edbbffe214644`（在 `db238a6` 基础上新增本验证脚本）
- 口径复核复跑：2026-12-17T06:13:20Z（2026-12-17 14:13 UTC+8），分支 `Billin9/qa-clarify` / `f937e68e2d93cfd4c3f72618d262930c468b401d`，约 7.5 秒，103/103 项通过（含 O-1 启动清理断言与 O-2–O-5 口径更新）；为避免替换既有短编号/指纹对照，本次复跑输出到临时文件，仓库 `record.json` 保留 PH25 原始记录，场景脚本已同步更新供下次重跑使用
- 结论：**受控隔离环境 6 个场景、103/103 项检查通过**；记录敏感信息泄露审计 0 命中。口径复核：O-1 已修复（启动核对清理未引用完整孤儿清单）并复验；O-2–O-5 判定实现符合设计/既有约定，已对齐文档口径，不再列为待确认项。真实第三方线路、真实 Gemini 页面、真实设备客户端、真实宿主机掉电/写满与多架构压测未验证（见第 10 节）。

## 1. 对应目标与完成标准

| 任务卡要求 | 覆盖场景与检查 |
| --- | --- |
| 1. 导入 200 条后订阅失效，重启并跨过 03:00（UTC+8）仍复测 200 条，原落选节点重新入选；覆盖空列表、损坏清单、换链失败、写满、停用、删除、新清单撤下 | `cache`（`04-cache-fallback`，23 项）+ `multi-source`（`04-multi-source-update`，5 项） |
| 2. 虚拟时钟验证去重排队、全量覆盖、取消、中断、局部未知、全拒、部分通过与迟到回包；A 源全未知时单更/全量差异、A→B→A 旧链接失效与发布原时间保留 | `publishing`（`05-publish-consistency`，23 项）+ `scale`（`13-scale-early-pass`，4 项） |
| 3. 缓存写入、发布、撤销前后模拟断电；无法核实时暂停范围；原卷重建、旧卷首次请求、取消恢复、换发中重启；逐类核实密码、会话与四类地址并记录每次对外可见状态 | `recovery`（`06-recovery-and-power-loss`，32 项） |
| 接续资料：验收第 10 组管理与分发权限 | `permissions`（`10-permissions-and-links`，16 项） |
| 接续资料：验收第 13 组资源退化 | `scale` 覆盖 13-B（2,000 候选早到通过/整轮中断/重启/迟到回包）；`cache` 覆盖写满/损坏等退化故障；13-A 其余项与 13-C 多架构压测未覆盖（见第 10 节） |

## 2. 环境与证据分类

| 分类 | 本次内容 | 说明 |
| --- | --- | --- |
| 离线样例 | `fixtures/datasets/*.json`、`fixtures/sources/subscriptions/*.yaml`、`fixtures/sources/responses/*`、`fixtures/templates/clash/single-provider.yaml` | 全部使用 `.invalid` / `example.com` 虚构域名与虚构凭据；`record.json.inputs` 记录 24 个输入的 SHA-256 |
| 受控模拟服务 | 受控 fetch 桩（按 URL 返回 fixture 文本或 HTTP 错误/超时）；数据集驱动受控探测执行器（按节点名写入网页判定、出口、延迟、排名资格）；`ManualClock` 虚拟时钟 | 不访问网络、不启动 Mihomo 与 Chromium；仍经真实 Fastify HTTP、调度器、SQLite 存储校验、排名、发布、撤销与订阅渲染链路 |
| 断电/写满注入 | worker 进程在写清单 rename 后、发布/撤销事务提交前、换发事务中途执行 `SIGKILL`；SQLite 触发器 `RAISE(ABORT)` 模拟数据库写满；注入 `StorageFs` ENOSPC 模拟清单文件写满 | 进程级模拟，不是真实宿主机掉电或真实磁盘耗尽；每个场景使用 `mkdtemp` 临时数据目录，不触碰生产卷 |
| 旧卷恢复 | `seedRecoveryVolume` 构造的脱敏临时数据卷副本 + `apps/server/dist/recovery-cli.js` / `admin-cli.js` 宿主机 CLI | 隔离、取消、换发、重启、可信记录还原均在临时目录副本执行；未操作任何真实数据卷 |
| 真实线路 | **未验证** | 未使用真实第三方代理节点或真实 Gemini 页面 |
| 设备 | **未验证** | 未使用 Clash / Quantumult X / Shadowrocket 真机 |

运行时：Node.js 版本与平台见 `record.json.environment.runtime`（本机 `darwin` / `arm64`）。虚拟时钟时间以 UTC 记录，并在说明中换算 UTC+8（例如 `2026-12-16T18:59:50Z` = 2026-12-17 02:59:50 UTC+8；`19:00:10Z` = 03:00:10 UTC+8）。

## 3. 交付物

| 文件 | 用途 |
| --- | --- |
| `apps/server/verification/faults/run.ts` | 可重复验证入口；支持 `--scenario cache\|multi-source\|publishing\|scale\|recovery\|permissions` 与 `--output <path>`，有失败或记录泄露时退出码非 0 |
| `apps/server/verification/faults/lib.ts` | 隔离应用/虚拟时钟/受控执行器、数据集行为映射、令牌登记与脱敏、检查记录与状态捕获 |
| `apps/server/verification/faults/scenarios/*.ts` | 6 个场景实现（见第 4 节） |
| `apps/server/verification/faults/worker/power-loss.ts` | 断电/换发中断 worker（写清单前后、发布/撤销事务内、换发事务内、任务完成待发布） |
| `apps/server/verification/faults/record.json` | 原始脱敏记录：全部检查的 expected/actual/evidence、发布版本对照表、可见状态矩阵、脱敏日志样本、复现矩阵、未覆盖项、泄露审计 |
| `apps/server/verification/faults/RECORD.md` | 本报告 |

## 4. 场景与检查摘要

复跑命令：`pnpm build && node apps/server/verification/faults/run.ts`（或单场景加 `--scenario <key>`）。

| 场景（key / id） | 检查数 | 关键结果 |
| --- | --- | --- |
| cache / `04-cache-fallback` | 23/23 | 200 条导入后首轮 120 可访问、50 受限、30 未知、90 排名（JP25/SG25/US20/DE20）；403 失效重启并在 02:59:50→03:00:10 UTC+8 跨 03:00 后定时任务用缓存复测全部 200 条，原落选「狮城 受限 01」通过并重新入选（121/49/30、91 排名），来源成功时间保持 18:50Z 而发布时间更新；空列表/损坏 YAML/不完整/超时/DB 写满/文件写满均整源拒收且 200 条缓存、哈希、成功时间与单文件不变；换链 404/corrupt 未切换；有效 v2 清单 199 条替换并撤下消失项（JP24/SG25/US20/DE21，旧小火箭 404）；停用/启用（复测前不分发）/删除最后来源（首页回到未发布引导 `unpublished` + `no_sources`，发布批次为 `all_rejected` 空结果且发布时间更新）均符合预期 |
| multi-source / `04-multi-source-update` | 5/5 | A/B/C 三源合并 v1 排名；仅刷新 B 为 v2 时拉取次数 A/B/C = 1/2/1，A/C 成功时间保持 20:00Z，B 为 20:20Z，任务只探测 B 的 2 个节点；合并后 v2 排名按 a-jp-1 胜出；b-jp-1 旧链接 404/revoked，连接未变的 b-us-1 旧链接 200；上限 1/5 配置分别返回 2/7 个节点；首次拉取 500 无缓存时 `failed_no_cache`、无假结果，恢复后重试成功 |
| publishing / `05-publish-consistency` | 23/23 | 基线 6 节点；A 全未知单更只探测 A 3 条、保留 A/B 旧结果与 20:02Z 发布时间；同 profile 全量只发 B 3 节点、A 3 条小火箭链接永久失效、A 缓存保留 3 条；全未知/全拒/混合/中断（engine_exit）均按决策表处理；页面地区/字段/标记变化排名与分组逐项一致且链接有效；出口轮换/延迟超时保持网页 accessible、排名资格 unconfirmed；唯一节点受限发布空结果并使链接失效；A→B→A 胜者切换旧地址永久失效；虚拟时钟下重复去重、B/C 排队并集、全量覆盖并显示「已并入全量检测」、实际全量 8 节点、持续触发合并同一等待任务、取消后迟到回包 `TASK_CLOSED`、后续任务继续、换链导致旧版本写回被拒 |
| scale / `13-scale-early-pass` | 4/4 | 2,000 候选 YAML 正常完成：探测 2,000、可访问 1、未知 1,999、排名 1，仅发布 `scale-early-1`（约 0.16 秒）；第二轮早到通过后推进虚拟时钟越过 5 分钟整轮截止 → `timeout`/`interrupted`，不发布早到项，撤下明确受限节点，其余沿用旧时间且旧延迟保持 60ms；迟到写入 `TASK_CLOSED`；重启后批次、发布时间与链接状态不变 |
| recovery / `06-recovery-and-power-loss` | 32/32 | 6 个断电点、写满暂停/恢复、清单不可读暂停/恢复、旧卷隔离首次请求、取消恢复、换发事务中断电重启、换发完成、可信记录还原、正常原卷重启/重建/日常改密/宿主机重置全部通过；12 个阶段对外可见状态见第 7 节 |
| permissions / `10-permissions-and-links` | 16/16 | 快捷地址 1→5→1 复用；订阅禁缓存头与可信 HTTPS 基址、查询参数忽略、订阅令牌不可管理/跨资源；第 3 名小火箭在上限 5→1 后仍有效、撤销后 404、改回 5 不复活、重新生成新令牌；同名同模板两份配置独立、幂等重试、冲突 409、改名保地址、删除只撤销该配置且迟到重试 410；未初始化/宿主机初始化/限流/30 天边界/退出仅当前会话/跨站写入拒绝；来源停用/换链/删除影响预览与联动撤销；日志脱敏 0 泄露 |

## 5. 发布版本与令牌对照表

说明：**发布版本**为当前场景数据卷内 `publish_batches` 的顺序版本号（同一场景内自增，独立场景/卷之间不比较）；**令牌**不记录明文，均以短编号（`#` + 6 位）与令牌 SHA-256 前 12 位指纹表示；完整逐行数据见 `record.json.publishVersionTable`。

### 5.1 关键轮次发布版本与时间

| 场景 / 步骤 | 版本 | 决策 | 分发状态 | 发布时间（UTC / UTC+8） | 发布内容 | 令牌与地址变化 |
| --- | --- | --- | --- | --- | --- | --- |
| cache 基线（200 条） | v1 | published_new | published | 12-16 18:50Z / 12-17 02:50 | 90 节点（JP25/SG25/US20/DE20） | 签发快捷 Clash/QX 与小火箭 JP 25，均 200 |
| cache 跨 03:00 缓存复测 | v2 | published_new | published | 19:00Z / 03:00 | 91 节点（SG 含狮城受限 01） | 原快捷与小火箭链接仍 200；来源成功时间保持 18:50Z |
| cache 空/坏/不完整/超时/写满 | v3–v7 | published_new | published | 19:01:10–19:05:10Z | 每轮 91 节点（继续用缓存） | 链接均 200；缓存哈希与成功时间不变 |
| cache 有效 v2 清单替换 | v9 | published_new | published | 19:08:10Z / 03:08:10 | 90 节点（JP24/SG25/US20/DE21） | 消失节点 JP 缓存线路 25 小火箭 `#Y6GLZL` 404/revoked；新增 DE21 可签发 `#M69ZNR` |
| cache 停用 / 启用 / 删除最后来源 | v10 / v11 / v12 | all_rejected / published_new / all_rejected | published_empty / published / unpublished（首页引导；发布批次为空） | 19:09:10 / 19:10:10 / 19:11:10Z | 0 / 90 / 0 节点 | 停用/启用期间旧小火箭保持 404；快捷地址 200（停用与删除后空内容）；删除后来源为空，首页回到 `no_sources` 引导 |
| multi-source v1 → B 更新 v2 | v3 → v5 | published_new → published_new | published → published | 12-15 20:00Z → 20:20Z | 7 → 7 节点（JP/US 排名按数据集切换） | b-jp-1 `404/revoked`；b-us-1 `200`（连接未变）；上限 1/5 配置节点数 2/7 |
| publishing 基线（A+B） | v5 | published_new | published | 12-15 20:02Z | 6 节点（A/B 各 3） | 6 条小火箭 + 快捷 Clash/QX + 完整配置/专属节点，共 10 条地址均 200 |
| publishing 仅更新 A（A 全未知） | v7 | all_unknown | carried_over | 保持 20:02Z | 6 节点全部 carried_over | 全部链接仍 200；只探测 A 3 条，B 不复测 |
| publishing 全量（A 全未知 B 通过） | v10 | published_new | published | 20:15Z / 04:15 | B 3 节点 | A 3 条小火箭全部 `404/revoked`；B 链接 200；A 缓存 3 条保留 |
| publishing 全未知 | v8 | all_unknown | carried_over | 保持 20:02Z | 6 节点 carried_over | 全部链接 200 |
| publishing 全拒 | v8 | all_rejected | published_empty | 20:21Z / 04:21 | 0 节点 | 6 条小火箭全部 `404/revoked`；快捷地址 200 空内容；缓存保留 |
| publishing 混合（A 拒 / B 未知） | v8 | pruned_and_carried | carried_over | 保持 20:02Z | 仅 B 3 节点 carried_over | A 链接 404；B 链接 200 |
| publishing 整轮中断（engine_exit，已有部分通过） | v8 | interrupted | carried_over | 保持 20:02Z | 5 节点 carried_over（B 东京 01 旧延迟 50ms） | 明确落选 A 东京 01 链接 404；其余 5 条 200；通过探针结果 `interrupted` |
| publishing 页面地区/字段/标记 3 个变体 | v8 | published_new | published | 20:30–20:32Z | 6 节点，排名签名与基线一致 | 全部链接 200 |
| publishing 出口轮换 / 延迟超时 | v8 | published_new | published | 20:40Z / 20:41Z | 其余 5 节点 | A 东京 01 `404/revoked`；其余 5 条 200；网页判定保持 accessible、资格 unconfirmed |
| publishing 唯一节点受限 | v3 | all_rejected | published_empty | 21:00Z / 05:00 | 0 节点 | only-1 小火箭 `404/revoked`；原始缓存 1 条保留 |
| publishing 05-A 全量覆盖完成 / 取消后继续 | v9 / v17 | published_new / published_new | published / published | 21:44Z / 21:45Z | 8 / 8 节点（A/B/C） | 取消任务 G 0 探针；迟到写入 `TASK_CLOSED`；H 正常发布 8 节点；旧版本换链写回被拒（`VERSION_CONFLICT`），新版本单源任务发布 |
| scale 正常 2,000 候选早到通过 | v1 | published_new | published | 22:00Z | 仅 `scale-early-1` | 统计 2000/1/0/1999/1 |
| scale 中断轮 | v3 | interrupted | carried_over | 保持 22:00Z | `scale-early-1`、`scale-old-keep`（旧时间/旧延迟） | `scale-old-reject` 小火箭 `#R3CQTF` `404/revoked`；早到/保留 `#UQD5GJ`/`#NXTCRS` 200；重启后相同 |
| recovery 发布写入失败（写满）→ 恢复 | v1（仍 batch-1）→ v2 | published_new（旧批次保留）→ published_new | suspended → published | 00:00Z（保持）→ 06:10Z | 旧批次 2 节点 → 新批次 东京 02/东京 03 | 暂停期间 quick/QX/完整配置/专属节点/jp1/jp3 均 `503 DISTRIBUTION_SUSPENDED`（已删除配置 404）；恢复后 jp1 404/revoked，quick/完整配置 200 |
| recovery 清单不可读 → 恢复 | v2 → v3 | pruned_and_carried | suspended → carried_over | 保持 00:00Z | 0 → 3 节点（沿用旧确认时间） | 暂停期小火箭 `503 DISTRIBUTION_SUSPENDED`，聚合快捷地址 200 空内容；恢复后两链接均 200 |
| permissions 第 3 名小火箭 / 停用 / 启用 / 换链 | v1 / v6 / v7 / v9 | published_new / pruned_and_carried / published_new / published_new | published / carried_over / published / published | 22:00Z / 00:02Z / 00:04Z / 00:04Z | 7 / 3 / 6 / 7 节点 | 第 3 名链接撤销后 404，重新生成新令牌 200；停用只撤销 A 链接（B 与快捷/配置仍 200）；换链后 A 消失节点链接 404 |

### 5.2 令牌/地址生命周期对照表

| 场景 | 地址/短编号 | 令牌指纹（SHA-256 前 12 位） | 状态与对外响应 |
| --- | --- | --- | --- |
| 快捷地址复用（10-C） | Clash 1 `#FGADAU` | — | 首次 200；上限 1→5→1 再次调用 `reused=true` 且同短编号/同 URL；响应体 200 |
| 快捷地址复用（10-C） | Clash 5 `#H25TVA` / QX 1 `#WBB62M` / QX 5 `#LEXB5Y` | — | 与 Clash 1 互相独立；QX/Clash 响应 200 且差异仅客户端/上限 |
| 同名配置（10-C） | cfg1 `#UBPARD` | 完整配置 `955f929a1237` / 专属节点 `c18d0ac55962` | 创建 200；同 `Idempotency-Key` 重试 `replayed=true` 同记录；改名后 URL 不变、200；删除另一份后仍 200 |
| 同名配置（10-C） | cfg2 `#NC2YV8` | — | 同名同模板新建独立标识；删除后完整配置/专属节点均 404；同 key 删除重放 200；删除后迟到创建同 key 返回 `410 RESOURCE_REVOKED`，列表只剩 1 份 |
| 第 3 名小火箭（10-D） | 原 `#VBP9AJ` | `9c5f7ea50b00` | 上限 5 与 1 下读取均 200，管理链接 `valid=true`；确认撤销后 404；改回 5 仍 404 |
| 第 3 名小火箭（10-D） | 重新生成 `#C2VZC9` | `96de035a2324` | 200；短编号与指纹均不同于原地址（A→B→A 同类规则） |
| 去重胜者 A→B→A（05-B） | 第 1 轮 A `#69BVVR` | `8e45787eb6b3` | 第 1 轮 200；第 2 轮 B 胜出后 404/revoked；第 3 轮 A 再胜仍 404 |
| 去重胜者 A→B→A（05-B） | 第 2 轮 B `#URNAAX` | `70df1d87e906` | 第 2 轮 200；第 3 轮 A 胜出后 404/revoked |
| 去重胜者 A→B→A（05-B） | 第 3 轮新 A `#4RCFE5` | `c827749042a0` | 新令牌新短编号，200；旧 A 链接不复活 |
| 缓存 v2 撤下（04-C） | JP 缓存线路 25 `#Y6GLZL` | — | 清单替换后 404/revoked；新增 DE21 签发 `#M69ZNR` 200 |
| 换发完成（06-D） | 快捷 Clash 5 `#7BL8XJ` | `8b926a7e884f` | 新地址 200 |
| 换发完成（06-D） | 快捷 QX 3 `#DJXLF6` | `b6414fdd065e` | 新地址 200 |
| 换发完成（06-D） | 完整配置 `#B8QG4J` | `c6e06cbbf2b5` | 新地址 200，正文引用新专属节点地址且不含旧令牌 |
| 换发完成（06-D） | 专属节点 `#KJUCJH` | `5b6075c0ee9f` | 新地址 200，返回 `proxies:` 节点列表 |
| 换发完成（06-D） | 小火箭 东京 01 `#5M8UNW` | `656c83fd429e` | 新地址 200；已失效的东京 03 不换发（旧链接保持 404） |

## 6. 断电点、写满与暂停范围

| 注入点 | 模拟方式 | 断电/失败后外部与卷内状态 | 恢复/重启结果 |
| --- | --- | --- | --- |
| 写清单前 | worker 在 `StorageFs.writeAtomic` 前 `SIGKILL` | `listVersion=1`、3 节点、1 个清单文件、活动批次 `batch-1`；重启后旧地址 200 | 无半成品；旧缓存可用 |
| 写清单后、DB 提交前 | `writeAtomic` rename 成功后 `SIGKILL` | `listVersion=1`、3 节点、活动批次 `batch-1`；目录 2 个文件、0 个 `.tmp`，新增 1 个**完整但未引用的孤儿 v2 清单 JSON**；重启后旧地址/配置 200 | 服务读取旧版本；启动核对清理孤儿文件，目录仅保留被引用的 v1 清单（已修复 O-1） |
| 发布 + 撤销同一事务提交前 | 事务内 `commitPublishBatch` + `revokeIssuedLink` 后 `SIGKILL` | 活动批次仍 `batch-1`、`publishedAt` 仍 15T00:00Z；`ph25-crash-batch` 不存在；jp1 链接未撤销、撤销记录数不变（3） | SQLite 回滚；旧链接与旧批次继续对外可用 |
| 撤销事务提交前 | 事务内 `revokeIssuedLink` 后 `SIGKILL` | quick_qx `revokedAt=null`；`revoked_tokens`（2）与撤销记录（3）不变 | 地址仍 200 |
| 撤销提交后 | 经 API `POST /api/links/:id/revoke` 成功后重启 | 撤销记录持久；jp1 链接 404 | 重启后仍 404，其他链接 200 |
| 任务完成、发布回调前 | worker 任务 `completed/normal` 并写入 3 条探针后，在 `onTaskFinished` 中 `SIGKILL` | 无发布处理记录；活动批次仍 `batch-1` | 重启 `reconcileStartup` 自动补发布 3 节点、发布时间更新、旧 jp1/quick 仍 200；二次重启批次与时间稳定 |
| 发布写入失败（数据库写满） | SQLite 触发器 `BEFORE INSERT ON publish_batches` 中止 | 保留旧批次与旧发布时间；首页 `suspended`、`scope=sources[src-jp]`、`reason=revocation_unverified`、消息含「发布写入或撤销失败」；受影响来源的 quick/QX/完整配置/专属节点/小火箭均 `503 DISTRIBUTION_SUSPENDED`（已撤销删除配置 404）；撤销记录不增加 | 移除触发器并重启：补处理完成任务发布 东京 02/03，撤销 jp1 链接，解除暂停；缓存 3 条保留 |
| 清单不可读（无法核实撤下范围） | 移除来源清单文件后重启 | 首页 `suspended`、`scope=sources[该来源]`、原因 `revocation_unverified`、消息含「无法核实来源清单」；发布时间保持；保留池与单节点链接不撤销；单节点链接 `503 DISTRIBUTION_SUSPENDED`；**聚合快捷地址因活动批次已剔除不可核实节点而返回 200 空内容** | 恢复清单文件并重启：解除暂停，恢复 3 个旧节点（carried_over），快捷与小火箭地址均 200，发布时间保持 |
| 清单文件写满（StorageFs ENOSPC） | 注入 `StorageFs` 在 sources 写入时抛 ENOSPC | fetch 失败 `storage_write_failed`、`listVersion=1`、缓存 200 条与哈希不变、目录仍 1 个文件且无 `.tmp` | 解除后重试成功：v2 199 条、目录仅 1 个清单文件 |
| 换发事务中断电 | worker 在 `reissueAfterConfirm` 生成第 2 个令牌时 `SIGKILL` | 重启后所有 HTTP 仍 503；卷内 `isolated=true`、`lastAction=null`；旧密码仍有效、新密码未写入、旧有效链接全部未撤销；无部分换发 | 重新执行 `recovery-cli recover` 确认换发成功并解除隔离 |

## 7. 旧卷恢复对外可见状态矩阵

临时数据卷：`seedRecoveryVolume`（来源 `src-jp` 3 节点、活动批次 `batch-1` 东京 01/02、模板与 1 份配置、快捷 Clash 5 / QX 3、完整配置、专属节点、小火箭 jp1/jp3、已删除配置及其两条地址）。每个阶段调用真实 HTTP 注入并记录状态码；隔离阶段全部为 `503 RECOVERY_ISOLATED`、`Cache-Control: no-store`、无 `Set-Cookie`、响应体 < 400 字节。

| 阶段 | 隔离 | 密码 | 会话 | 快捷 Clash | 快捷 QX | 完整配置 | 专属节点 | 小火箭 jp1 | 小火箭 jp3 | 已删除配置地址 | 管理接口（有会话） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 原卷（备份前） | 否 | 旧密码 200 | authenticated | 200 | 200 | 200 | 200 | 200 | 404 | 404 | 200 |
| 当前实例（备份后改密/撤销部分/新建） | 否 | 旧 401 / 可信 200 | old=anonymous / trusted=authenticated | 404（已撤销） | 200 | 404（已撤销） | 404（已撤销） | 200 | 404（已撤销） | 404 | 200 |
| 旧卷隔离后首次请求 | **是** | 旧/可信 503 | 旧/可信 503 | 503 | 503 | 503 | 503 | 503 | 503 | 503 | 503 |
| 取消恢复后（含重启） | **是** | 旧 503 | 旧 503 | 503 | 503 | 503 | 503 | 503 | 503 | 503 | 503 |
| 换发中途断电重启后 | **是** | 旧/新 503 | 旧 503 | 503 | 503 | 503 | 503 | 503 | 503 | 503 | 503 |
| 确认换发完成 | 否 | 旧 401 / 新 200 | 旧 anonymous | 404 | 404 | 404 | 404 | 404 | 404 | 404 | 401（旧会话）；新会话管理接口 200，5 条新地址均 200 |
| 按可信记录还原 | 否 | 旧 401 / 可信 200 | old=anonymous / trusted=authenticated | 404 | 200 | 404 | 404 | 200 | 404 | 404 | 200；新快捷地址 200 |
| 正常原卷 | 否 | 旧 200 | authenticated | 200 | 200 | 200 | 200 | 200 | 404 | 404 | 200 |
| 正常原卷重启 | 否 | 旧 200 | authenticated | 200 | 200 | 200 | 200 | 200 | 404 | 404 | 200 |
| 原数据卷复制重建 | 否 | 旧 200 | authenticated | 200 | 200 | 200 | 200 | 200 | 404 | 404 | 200 |
| 日常改密 | 否 | 旧 401 / 新 200 | old/current 均 anonymous | 200 | 200 | 200 | 200 | 200 | 404 | 404 | 401（会话已清） |
| 宿主机重置密码 | 否 | 前密码 401 / 重置密码 200 | daily anonymous | 200 | 200 | 200 | 200 | 200 | 404 | 404 | 401（会话已清） |

补充核对：
- 隔离期间旧密码、旧会话、四类地址、`/`、`/api/health`、管理接口、带非法 `Idempotency-Key` 的写请求全部 503 `RECOVERY_ISOLATED`，不返回业务内容或令牌；写入拒绝先于请求标识解析与请求体校验。
- 确认换发后：旧密码 401、新密码 200；旧会话 anonymous；8 条旧地址（4 类有效 + jp3 + 2 条已删除配置）全部 404；管理链接 5 条有效新地址全部 200；完整配置正文包含新专属地址且不含旧令牌；`sources.getSourceList('src-jp')` 3 节点、模板、配置名、活动批次 `batch-1`、首页偏好 7 均保持不变；`last_action=reissued`。
- 可信记录还原后：旧备份密码/旧会话保持失效；已撤销的 quickClash、完整配置/专属节点、jp3 保持 404；可信记录中的 quickQx、jp1、新快捷地址恢复 200；已删除配置保持删除；`last_action=restored`。
- 正常原卷重启、原卷复制重建、日常改密（`PUT /api/password`）与宿主机 `admin-cli reset` 均不隔离、不换发，撤销记录数保持基线。

## 8. 脱敏日志

- 记录中密码、会话 Cookie、订阅令牌、完整订阅地址与节点凭据均不入库；`record.json.leakAudit` 对登记的全部秘密做原始 JSON 扫描，结果 `rawRecordLeakCount=0`、`passed=true`。
- 收集的应用日志行数：recovery 196 行（57 行含 `[REDACTED]`）、permissions 266 行（50 行含 `[REDACTED]`）、cache 50 行含 `[REDACTED]`；`record.json` 各场景 `tables.sanitizedLogSample` 含脱敏样例，`04-cache-fallback.tables.operationLog` 含操作时间线。
- 样例（来自 `record.json`，令牌路径已被应用日志序列化器替换为 `[REDACTED]`）：

```text
GET /sub/clash/[REDACTED]   host=hub.example.test:443  status=200
GET /sub/qx/[REDACTED]      host=hub.example.test:443  status=200
GET /sub/config/[REDACTED]  host=localhost:80          status=503 RECOVERY_ISOLATED
GET /sub/provider/[REDACTED] host=localhost:80         status=503 RECOVERY_ISOLATED
GET /sub/rocket/[REDACTED]  host=hub.example.test:443  status=404
GET /sub/clash/[REDACTED]?limit=10&client=qx&token=[REDACTED] status=200
```

（以上为对 `record.json` 中 Fastify JSON 日志行的字段摘要展示；完整原始行见 `record.json`。）

## 9. 失败复现步骤与观察项

### 9.1 本次失败项

**无**。`record.json.summary.allPassed=true`、`failureReproSteps=[]`。若后续运行出现失败，`run.ts` 会把每个失败检查的 expected/actual/evidence 与单场景复现命令写入 `failureReproSteps`，并以退出码 1 结束。

### 9.2 故障复现矩阵

完整矩阵见 `record.json.faultReproMatrix`；常用命令：

```sh
pnpm build
node apps/server/verification/faults/run.ts                                   # 全部 6 场景（约 6 秒）
node apps/server/verification/faults/run.ts --scenario cache                  # 04 缓存/写满/换链/停用删除
node apps/server/verification/faults/run.ts --scenario multi-source           # 04-E 多来源单更 + 04-A
node apps/server/verification/faults/run.ts --scenario publishing             # 05 虚拟时钟/回退/ABA/迟到回包
node apps/server/verification/faults/run.ts --scenario scale                  # 13-B 2,000 候选早到通过/超时
node apps/server/verification/faults/run.ts --scenario recovery               # 06 断电/暂停/旧卷隔离/换发/可信还原
node apps/server/verification/faults/run.ts --scenario permissions            # 10 令牌/配置幂等/第 3 名/来源影响/认证
```

手工定位故障复现要点：
1. **200 条缓存跨 03:00**：`cache` 场景先以 `normal-200.yaml` 建立缓存并发布，切 fetch 路由为 403、重启应用并把 `ManualClock` 从 `2026-12-16T18:59:50Z` 推到 `19:00:10Z`；预期定时任务 `scheduled_full/normal`、200 条探针、来源 `failed_using_cache` 且 `lastSuccessAt` 不变、发布时间更新。
2. **写满**：`cache` 用 `CREATE TRIGGER ph25_fail_source_list BEFORE INSERT ON source_lists BEGIN SELECT RAISE(ABORT...); END;` 或注入 `StorageFs` 在 `sources/` 写入时抛 ENOSPC；`recovery` 用 `BEFORE INSERT ON publish_batches` 触发器，验证旧批次保留与 `suspended` 范围。
3. **断电点**：`worker/power-loss.ts` 按 `PH25_WORKER_MODE` 在 `source-list-before-write-kill` / `source-list-after-rename-kill` / `publish-inside-tx-kill` / `revoke-inside-tx-kill` / `reissue-mid-tx-kill` / `publish-after-task-before-publish-kill` 执行 `SIGKILL`；复现时运行对应场景即可。
4. **旧卷恢复**：将临时数据卷复制为备份副本，运行 `node apps/server/dist/recovery-cli.js isolate` 后再启动应用；取消输入 `取消\n`，确认换发输入 `确认\n<新密码>\n<新密码>\n`，可信还原使用 `recover --trusted-record <文件>` + `确认\n`。
5. **迟到回包**：`publishing` 的取消/中断场景在门闩处挂起执行器，取消或替换清单后释放门闩；预期写入抛 `TASK_CLOSED`（任务已结束）或 `VERSION_CONFLICT`/`STATE_CONFLICT`（旧清单版本不可读/已替换），探针记录不增加。

### 9.3 非阻塞观察项（验收口径复核结论）

| 编号 | 现象 | 复现命令 | 复核结论 |
| --- | --- | --- | --- |
| O-1 | 断电点位于“清单文件 rename 成功、DB 提交前”时，`sources/<sourceId>/` 会留下 1 个**完整且可解析**的新版本 JSON 孤儿文件（无 `.tmp` 半写文件）；DB 仍指向旧版本，服务与旧链接正常 | `--scenario recovery` 检查 `06-A-source-after-rename` | **已修复（低风险实现修正）**：`reconcileStartup` 启动时调用 `SourceRepository.pruneOrphanListFiles()`，只删除来源元数据一致、命名符合写入规则、未被 `source_lists.file_path` 引用且内容完整匹配的完整孤儿清单；被引用文件、`.tmp`、元数据不一致目录与无法解析文件一律保留。复跑验证重启后目录仅保留被引用的 v1 清单、旧链接与旧配置 200；新增 `publishing.test.ts` 回归。 |
| O-2 | 05-E 仅改变 Gemini 页面地区/移除地区字段/内部标记为假时，排名与分组完全一致，但按 `published_new` 规则 `publishedAt` 更新为本轮发布时刻、旧链接保持 200 | `--scenario publishing` 检查 `05-E-*` | **实现符合设计，已对齐口径**：设计规定正常完成且有通过项时发布新批次并更新优选结果发布时间（`published_new`），验收 05-E 与设计“Gemini 访问判定”仅要求排名、分组与已发链接不变，并未要求旧发布时间不变；旧记录所引“旧发布时间不变”为误读，已同步修正 fixture 与交付文档。 |
| O-3 | 05-G 出口轮换/延迟超时：同轮其他 5 个节点通过，因此按 `published_new` 发布其余 5 个节点，`A 东京 01` 不再保留旧资格且旧链接 404；未进入“沿用旧结果”分支（该分支要求本范围内无通过项） | `--scenario publishing` 检查 `05-G-*` | **实现符合发布决策表，已对齐口径**：网页判定保持 `accessible`、未误报受限，资格原因分别为 `egress_changed` / `latency_failed`；有通过项且正常完成时只发布本轮新通过完整排名，旧结果沿用仅适用于范围内无通过项且旧记录仍有资格（05-C 全未知已验证）。已修正 fixture 与交付文档。 |
| O-4 | 清单不可读且仅单一来源时，活动批次被核对为空（旧节点移除且暂停），聚合快捷地址返回 200 空内容，单节点小火箭链接返回 503 `DISTRIBUTION_SUSPENDED` | `--scenario recovery` 检查 `06-A-list-unreadable` | **实现符合既有暂停约定，不改对外契约**：`suspensionBlocksLink` 对来源范围暂停阻断该来源单节点链接，聚合链接仅在活动批次仍含受影响来源节点时阻断；清单不可读时不可核实节点已移出活动批次，聚合链接不再分发任何未核实节点（单一来源批次为空即返回 200 空内容），首页明确显示暂停范围与原因。已在 `links/README.md` 与 fixture 06-A 说明；若要求聚合链接统一返回 503 需修订外部约定，不属本次口径核对。 |
| O-5 | 换链中途旧版本迟到写回被拒的错误码为 `VERSION_CONFLICT`（旧清单版本已不可读），而非 `STATE_CONFLICT`；任务探针 0 条、旧结果未被污染 | `--scenario publishing` 检查 `05-A-stale-version-rejected` | **实现符合设计，保留现状**：设计未规定内部错误码；旧清单版本不可读时 `getSourceListVersion` 返回 `VERSION_CONFLICT`（`storage-core.test.ts` 明确约定），来源停用/删除/快照不符等状态变化返回 `STATE_CONFLICT`；执行器对两类均丢弃迟到结果且探针未被污染。场景说明已与实现对齐。 |

## 10. 未覆盖与遗留风险

- 真实第三方代理线路、真实 Gemini 页面（受限/验证码/登录拦截/空白页等反例）与真实设备客户端（Clash/ClashX Meta、Quantumult X、Shadowrocket）导入和本地缓存行为：需在获准环境与真机执行（第 02/12 组）。
- 真实容器内挂载旧数据卷并运行 `docker/recovery.sh`（容器级）与真实宿主机断电/真实磁盘写满/文件系统损坏：本次使用临时目录副本、宿主机 Node CLI、进程 `SIGKILL`、SQLite 触发器与 ENOSPC 注入模拟；PH23/PH24 的镜像级与单元/HTTP 测试已另外覆盖隔离守卫与恢复入口。
- 第 13 组其余部分：2,000 候选完整基线（1,400 可访问等分布）、慢源、超限清单、异常压缩（bad-gzip）、并发读取、10,000 行页面渲染、arm64/amd64 精简单容器与内存限制、浏览器并发 1/2/4 与 1/10/100 份订阅压测（属 PH26–PH28 或后续任务）。
- 检测途中直接删除来源的门闩场景未单独构造；换链导致清单版本变化（O-5）与来源删除/停用的事务回滚、撤销封存在 `cache`、`permissions`、`recovery` 场景分别覆盖，存储层对来源删除后的迟到写回有统一校验。
- 前端页面交互（管理链接确认弹窗文案、取消按钮、键盘/窄屏/对比度与多标签）属于前端测试与验收第 07/08/11 组，不在本次后端故障脚本范围。
- 受控执行器不启动真实 Mihomo/Chromium，因此不验证节点连接层、出口归属与页面渲染细节（由 PH23 端到端与第 02/09 组覆盖）。

## 11. 结论

- 在隔离临时数据卷、受控订阅源、虚拟时钟与数据集驱动探测结果的受控环境中，任务卡三项故障验收要求与验收第 04、05、06、10 组核心链路、第 13-B 组均按预期通过（103/103 项检查，0 失败、0 场景异常）。
- 所有发布版本、发布时间、四类地址（快捷 Clash/QX、完整配置、专属节点、小火箭单节点）与撤销状态均从真实 HTTP/存储链路观测并整理为对照表；旧卷恢复逐阶段记录了密码、会话与四类地址的对外可见状态。
- 未发现会阻塞通过的功能缺陷；第 9.3 节列出的 5 项已逐项复核：O-1 已修复并复验，O-2–O-5 判定实现符合设计意图/既有约定且已完成文档口径对齐；真实线路、真实设备、真实断电/写满与资源矩阵仍需后续在获准环境补充验证。
