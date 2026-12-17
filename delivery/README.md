# ProxyHub V1 交付核对与自托管文档（PH29）

更新日期：2026-12-17 · 基线 commit `1d000c7073bfe60bfbd80c48081bdc58558f9196`（含 PH01–PH28 合并）；验收口径核对更新：分支 `Billin9/qa-clarify`（基线 `f937e68`）；项目许可 Apache-2.0 落地：分支 `Billin9/license-land`（基线 `a00bbe9`）；第 12 组真机验证记录更新：分支 `Billin9/device-record`（基线 `2d11d7c`）；B-02 真实线路有界验证更新：分支 `Billin9/real-line-verify`（基线 `498fc79`）

本目录汇总首版 13 组验收对照、可公开的自托管部署与恢复说明、脱敏示例索引、持续集成与维护者发布前检查结果。本任务负责核对与整理，**不对外发布、不推送、不合并**；是否发布由维护者决策。

## 文档索引

| 文件 | 内容 |
| --- | --- |
| [`acceptance-matrix.md`](./acceptance-matrix.md) | **13 组验收对照表**：逐组关联版本、环境、输入、预期、实测与证据；区分模拟/受控、草图演示、真实线路与真实设备；合并 PH11/PH19/PH23/PH25–PH28 专项结果与 PH29 复验；列出未通过/未验证项与已关闭口径项 |
| [`deployment-and-recovery.md`](./deployment-and-recovery.md) | **Docker 部署与恢复文档（可公开自托管说明）**：干净构建、单容器启动、可信 HTTPS 基址与反向代理、数据卷、管理员初始化/重置、订阅导入、正常重启/重建、旧备份隔离恢复两条路径（可信记录还原 / 确认后换发），以及客户端手动缓存、二维码副本与匿名网页检测的能力边界 |
| [`sanitized-examples.md`](./sanitized-examples.md) | **脱敏示例索引**：凭据/域名/IP 策略、部署示例、客户端节点样例、fixtures、验证记录脱敏方式与检查命令 |
| [`release-readiness.md`](./release-readiness.md) | **维护者发布前检查结果与待解决问题**：CI 检查、敏感内容与日志审计、Mihomo 许可与第三方声明、剩余阻塞、风险与复测方法、验收口径核对结论（§3.3） |
| [`license-options.md`](./license-options.md) | **项目许可证选项与决策记录**：比较 MIT、Apache-2.0、GPL-3.0-only / 双许可在独立进程调用 Mihomo + 同镜像分发 GPL-3.0 组件结构下的义务与风险；维护者已选定 **Apache-2.0**，并记录选择结论与落地清单完成状态 |
| [`../THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) | 第三方组件许可核对、随镜像分发材料与发布前许可动作 |
| [`../licenses/README.md`](../licenses/README.md) | 随镜像/发布物分发的许可证全文与声明索引（镜像内 `/licenses/`） |
| [`../.github/workflows/ci.yml`](../.github/workflows/ci.yml) | 持续集成：构建、筛选/模板/导入核心测试、全量测试、fixtures 校验、公开内容与第三方声明检查、浏览器 e2e |
| [`../apps/server/verification/delivery/RECORD.md`](../apps/server/verification/delivery/RECORD.md) | PH29 干净环境 Docker 复验记录（36/36 项检查；原始记录 `record.json`，脚本 `run.py`） |
| [`../apps/server/verification/devices/REAL-CLIENT-RECORD.md`](../apps/server/verification/devices/REAL-CLIENT-RECORD.md) | **第 12 组真机验证记录（2026-12-17）**：ClashX Meta / Quantumult X / Shadowrocket 真机导入、刷新、两轮排名、空结果、删除、撤销/失去资格/恢复/重新签发与二维码结果；受控 fixtures + `--plain-http` 纯 HTTP 测试台；无脱敏截图（口头确认）、QX/Shadowrocket 版本未记录；真实线路/真实 Gemini 仍未验证 |
| [`../apps/server/verification/real-line/RECORD.md`](../apps/server/verification/real-line/RECORD.md) | **B-02 真实线路有界验证记录（2026-12-17）**：隔离实例中使用本机只读真实 provider（39 条 anytls）与真实 `https://gemini.google.com/`；产品链路发现 3 项真实输入/协议兼容阻塞（port 字符串、重复连接身份、anytls 不支持）→ 0 探测/空发布/空导出；旁路组件基线 15 次真实页面探测（14 accessible、1 未知），未遇真实反例，观测到 N5/N3 出口漂移；低频后 8 次因宿主 DNS `target_blocked` fail-closed；B-02 未关闭 |

## 一句话结论

- **受控/模拟与自动化验证**：01、03–11、13 组核心要求通过（D-03、11-B 同名同上限与 PH25 O-1–O-5 口径已逐项关闭：O-1 已修复并补回归，其余实现符合设计并已对齐文档）；02 组模拟页面与受控 Chromium 通过但真实反例未验证。
- **第 12 组真机验证**：2026-12-17 已通过（ClashX Meta、Quantumult X、Shadowrocket；受控 fixtures + `--plain-http` 纯 HTTP 测试台；无脱敏截图、QX/Shadowrocket 版本未记录，详见 [`REAL-CLIENT-RECORD.md`](../apps/server/verification/devices/REAL-CLIENT-RECORD.md)）；原真机阻塞 B-01 已关闭。
- **B-02 真实线路有界验证（2026-12-17，部分完成未关闭）**：产品链路因真实 provider 的 `port` 字符串、前 4 条连接身份重复与 `anytls` 协议不在首版兼容表，被整源拒收/静态跳过（0 探测、`published_empty`、空导出链接），**产品链路真实 Gemini 判定与真实节点排名/发布未验证**；旁路组件基线（复用产品探测组件、绕过协议兼容表，不计入产品验收）完成 15 次真实 Gemini 页面探测（14 accessible、1 unknown），**真实反例未遇到/未验证**，观测到 N5/N3 真实出口漂移，低频后 8 次因宿主 DNS 返回 benchmarking 保留段被产品 `target_blocked` fail-closed。详见 [`real-line/RECORD.md`](../apps/server/verification/real-line/RECORD.md)。
- **未验证/阻塞**：产品链路真实第三方线路与真实 Gemini 反例、真实第三方订阅服务端过期/403、真实宿主机断电/写满、真实 amd64 原生硬件（R-01）与真实长时间负载未验证；B-02 仍未关闭。
- **发布前阻塞**：项目自身许可已选定为 Apache-2.0 并完成落地（根 `LICENSE`/`NOTICE`、`package.json`、Dockerfile 与文档，见 [`license-options.md`](./license-options.md)）；Mihomo GPL-3.0 合规材料与第三方声明已随镜像 `/licenses/` 准备（见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) §4），`licenses/Mihomo-NOTICE.md` 已填入上游源码链接与项目仓库 Issue 联系渠道，仍需维护者确认该渠道并保存源码归档、与上游沟通官方镜像 `MIT` 标签冲突；真实线路/真实 Gemini 反例等复测安排待定。
- 建议维护者先处理 [`release-readiness.md`](./release-readiness.md) 第 4–5 节事项，再决定是否对外发布。本任务未对外发布。

## 复现入口

```sh
pnpm install --frozen-lockfile
pnpm check                                  # 类型检查 + 全量测试（274 pass + 1 skipped / web 70 pass）
pnpm test:core                              # 筛选、模板与导入专项（80 项）
pnpm --filter @proxyhub/web run test:e2e    # 浏览器 e2e（18/18）
uv run fixtures/tools/validate_fixtures.py  # 脱敏 fixtures 校验（7290 项）
pnpm check:public                           # 公开内容敏感信息与第三方声明检查

# PH29 干净环境 Docker 生命周期复验（构建镜像 + 受控网络 + 临时卷；约 1 分钟）
uv run apps/server/verification/delivery/run.py --no-cache

# B-02 真实线路有界验证（只读真实 provider 文件由环境变量提供；临时资源自动清理）
PROXYHUB_REAL_PROVIDER_FILE=<只读真实 provider 文件> uv run apps/server/verification/real-line/run.py --offline-build
```
