# ProxyHub V1 交付核对与自托管文档（PH29）

更新日期：2026-12-18 · 默认 HTTP / 可选 HTTPS 部署调整：分支 `Billin9/http-default`（基线 `1146a6a`）；维护者决定与交付文档收尾：分支 `Billin9/final-wrapup`（基线 `5fb0c15`）；此前记录：2026-12-17 基线 commit `1d000c7073bfe60bfbd80c48081bdc58558f9196`（含 PH01–PH28 合并）；验收口径核对：分支 `Billin9/qa-clarify`（基线 `f937e68`）；项目许可 Apache-2.0 落地：分支 `Billin9/license-land`（基线 `a00bbe9`）；第 12 组真机验证记录：分支 `Billin9/device-record`（基线 `2d11d7c`）；B-02 真实线路首次验证：分支 `Billin9/real-line-verify`（基线 `498fc79`）；AnyTLS/字符串端口/重复身份修复与 B-02 真实复测 Round 2：分支 `Billin9/anytls-compat`（基线 `861473f`）

本目录汇总首版 13 组验收对照、可公开的自托管部署与恢复说明、脱敏示例索引、持续集成与维护者发布前检查结果。**2026-12-18 维护者决定：暂缓/不公开发布，进入私有仓库（`Billin9/ProxyHub`）部署测试期；全部改动已合并 `master` 并推送至私有仓库，未公开仓库、未公开发布版本、未打 tag、未发布公开镜像。** 剩余真实验证由维护者私有部署体验中自行验证（保持未验证标注），许可收尾（B-03）为正式公开发布前事项；是否及何时公开发布由维护者后续决定。

**2026-12-18 部署体验调整（维护者反馈）**：维护者自托管试用发现原先「必须 HTTPS + 自签 CA/反向代理」门槛过高，明确要求**默认使用 HTTP 部署，只在指定使用 HTTPS 时才要求/允许挂载证书路径**。现已调整为：默认明文 HTTP 直接部署（`PROXYHUB_PUBLIC_BASE_URL=http://host:port` 即可签发/复制 HTTP 订阅链接）；可选内置 HTTPS（成对设置 `PROXYHUB_TLS_CERT_PATH`/`PROXYHUB_TLS_KEY_PATH` 读取 PEM 证书链与私钥，缺失/非法 fail-closed 不回落 HTTP；HTTPS 模式下访问基址若配置必须为 `https://`）；仍支持外部 HTTPS 反向代理（`https://` 基址）；会话 Cookie `Secure` 随访问 scheme 设置；保留安全响应头/Origin 校验/`BASE_URL_REQUIRED` 语义。HTTP 下密码、Cookie 与订阅令牌明文传输，仅建议在受信任内网/私有网络/本机使用，公网仍建议 HTTPS。这是维护者 2026-12-18 的部署体验决定；主工作区 `docs/designs/` 未修改，原设计中的 HTTPS 前提已据此调整。

## 文档索引

| 文件 | 内容 |
| --- | --- |
| [`acceptance-matrix.md`](./acceptance-matrix.md) | **13 组验收对照表**：逐组关联版本、环境、输入、预期、实测与证据；区分模拟/受控、草图演示、真实线路与真实设备；合并 PH11/PH19/PH23/PH25–PH28 专项结果与 PH29 复验；列出未通过/未验证项与已关闭口径项 |
| [`deployment-and-recovery.md`](./deployment-and-recovery.md) | **Docker 部署与恢复文档（可公开自托管说明）**：干净构建、默认 HTTP 直接部署与访问基址、可选内置 HTTPS（挂载证书路径）或外部 HTTPS 反向代理、HTTP 安全边界、数据卷、管理员初始化/重置、订阅导入、正常重启/重建、旧备份隔离恢复两条路径（可信记录还原 / 确认后换发），以及客户端手动缓存、二维码副本与匿名网页检测的能力边界 |
| [`sanitized-examples.md`](./sanitized-examples.md) | **脱敏示例索引**：凭据/域名/IP 策略、部署示例、客户端节点样例、fixtures、验证记录脱敏方式与检查命令 |
| [`release-readiness.md`](./release-readiness.md) | **维护者发布前检查结果与待解决问题**：CI 检查、敏感内容与日志审计、Mihomo 许可与第三方声明、剩余阻塞、风险与复测方法、验收口径核对结论（§3.3） |
| [`license-options.md`](./license-options.md) | **项目许可证选项与决策记录**：比较 MIT、Apache-2.0、GPL-3.0-only / 双许可在独立进程调用 Mihomo + 同镜像分发 GPL-3.0 组件结构下的义务与风险；维护者已选定 **Apache-2.0**，并记录选择结论与落地清单完成状态 |
| [`../THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) | 第三方组件许可核对、随镜像分发材料与发布前许可动作 |
| [`../licenses/README.md`](../licenses/README.md) | 随镜像/发布物分发的许可证全文与声明索引（镜像内 `/licenses/`） |
| [`../.github/workflows/ci.yml`](../.github/workflows/ci.yml) | 持续集成：构建、筛选/模板/导入核心测试、全量测试、fixtures 校验、公开内容与第三方声明检查、浏览器 e2e |
| [`../apps/server/verification/delivery/RECORD.md`](../apps/server/verification/delivery/RECORD.md) | PH29 干净环境 Docker 复验记录（36/36 项检查；原始记录 `record.json`，脚本 `run.py`） |
| [`../apps/server/verification/devices/REAL-CLIENT-RECORD.md`](../apps/server/verification/devices/REAL-CLIENT-RECORD.md) | **第 12 组真机验证记录（2026-12-17）**：ClashX Meta / Quantumult X / Shadowrocket 真机导入、刷新、两轮排名、空结果、删除、撤销/失去资格/恢复/重新签发与二维码结果；受控 fixtures + `--plain-http` 纯 HTTP 测试台；无脱敏截图（口头确认）、QX/Shadowrocket 版本未记录；真实线路/真实 Gemini 仍未验证 |
| [`../apps/server/verification/real-line/RECORD.md`](../apps/server/verification/real-line/RECORD.md) | **B-02 真实线路有界验证记录（2026-12-17；§0 为修复后复测 Round 2，§1–§11 为首次阻塞历史）**：修复 AnyTLS/字符串端口/同源重复去重后，产品链路直传原始只读真实 provider（39 条 anytls → 36 条）完成 36 次真实 Gemini 探测（32 accessible、0 restricted、4 unknown）、31 节点/14 地区 `published_new` 发布与 Clash/QX/小火箭/完整配置导出逐字段校验；**真实反例未遇到/未验证**；旁路组件在临时容器 DNS 修复后完成串行 2 轮 + 10 分钟低频 11 轮；产品+旁路共 59 次真实 Gemini 页面加载 ≤80；23/23 检查通过、审计 0 命中、清理完成 |

## 一句话结论

- **受控/模拟与自动化验证**：01、03–11、13 组核心要求通过（D-03、11-B 同名同上限与 PH25 O-1–O-5 口径已逐项关闭：O-1 已修复并补回归，其余实现符合设计并已对齐文档）；02 组模拟页面与受控 Chromium 通过但真实反例未验证。
- **第 12 组真机验证**：2026-12-17 已通过（ClashX Meta、Quantumult X、Shadowrocket；受控 fixtures + `--plain-http` 纯 HTTP 测试台；无脱敏截图、QX/Shadowrocket 版本未记录，详见 [`REAL-CLIENT-RECORD.md`](../apps/server/verification/devices/REAL-CLIENT-RECORD.md)）；原真机阻塞 B-01 已关闭。
- **B-02 真实线路有界验证复测（2026-12-17，分支 `Billin9/anytls-compat`，产品链路阻塞已关闭并保留未验证项）**：产品已支持 Clash/QX/Shadowrocket 的 AnyTLS、字符串端口规范化与同源重复连接身份保留最后一条去重；产品链路直传原始只读真实 provider（39 条 anytls → 36 条）并完成 36 次真实 Gemini 探测（**32 accessible、0 restricted、4 unknown** = 2 `unrecognized_question_ui` + 2 `timeout`）、31 合格节点/14 地区 `published_new` 发布与快捷 Clash/QX、命名配置（专属节点+完整配置字节保真）、小火箭 anytls 单节点/订阅逐字段校验；**真实反例未遇到/未验证**。旁路低频补充（不计产品验收）在临时容器 `--dns` 修复 DNS 后完成 N1–N6 串行 2 轮 + 10 分钟低频 11 轮（23/23 `verified`，N5/N3 真实出口漂移，`anyNodeExitMatchesDirect=true` 环境相关），产品+旁路共 59 次真实 Gemini 页面加载（≤80）。首次 Round 1 的 3 项阻塞保留在 `real-line/RECORD.md` §1–§11。详见 [`real-line/RECORD.md`](../apps/server/verification/real-line/RECORD.md) §0。
- **未验证/剩余项**：真实 Gemini 受限/验证码/登录拦截反例、真实长时间高负载、真实设备真实线路缓存、真实第三方订阅服务端过期/403、真实宿主机断电/写满、真实 amd64 原生硬件（R-01）、真实屏幕阅读器/字体放大（R-02）与 QX/小火箭 AnyTLS 真机等未验证；B-02 产品链路阻塞已关闭但保留上述未验证项，R-01 仍开。**按 2026-12-18 决定，上述剩余真实验证由维护者私有部署体验中自行验证，文档保留未验证标注。**
- **正式公开发布前事项（当前私有测试期不阻塞）**：项目自身许可已选定为 Apache-2.0 并完成落地（根 `LICENSE`/`NOTICE`、`package.json`、Dockerfile 与文档，见 [`license-options.md`](./license-options.md)）；Mihomo GPL-3.0 合规材料与第三方声明已随镜像 `/licenses/` 准备（见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) §4），`licenses/Mihomo-NOTICE.md` 已填入上游源码链接与项目仓库 Issue 联系渠道，正式公开发布前仍需维护者确认该渠道并保存源码归档、与上游沟通官方镜像 `MIT` 标签冲突。
- **当前阶段**：私有仓库部署测试期，未公开发布、未公开仓库、未打 tag、未发布公开镜像；维护者先实际部署测试，再决定是否及何时公开发布与 PH27 默认值是否调整。
- **默认 HTTP / 可选 HTTPS 部署口径（2026-12-18）**：默认明文 HTTP 直接部署；可选内置 HTTPS（挂载证书路径）保留外部反向代理；Cookie `Secure` 按访问 scheme 设置；启用内置 HTTPS 时访问基址须为 `https://`（配置 `http://` 启动报错）；未配置访问基址仍为 `503 BASE_URL_REQUIRED`。HTTP 仅建议受信任内网/私有网络/本机使用，公网仍建议 HTTPS。
- 正式公开发布前请按 [`release-readiness.md`](./release-readiness.md) 第 4–5 节逐项确认剩余事项。

## 复现入口

```sh
pnpm install --frozen-lockfile
pnpm check                                  # 类型检查 + 全量测试（285 项：284 pass + 1 skipped / web 70 pass）
pnpm test:core                              # 筛选、模板与导入专项（80 项）
pnpm --filter @proxyhub/web run test:e2e    # 浏览器 e2e（18/18）
uv run fixtures/tools/validate_fixtures.py  # 脱敏 fixtures 校验（7290 项）
pnpm check:public                           # 公开内容敏感信息与第三方声明检查

# PH29 干净环境 Docker 生命周期复验（构建镜像 + 受控网络 + 临时卷；约 1 分钟）
uv run apps/server/verification/delivery/run.py --no-cache

# B-02 真实线路有界验证（只读真实 provider 文件由环境变量提供；临时资源自动清理）
PROXYHUB_REAL_PROVIDER_FILE=<只读真实 provider 文件> uv run apps/server/verification/real-line/run.py --offline-build
```
