# ProxyHub V1 交付核对与自托管文档（PH29）

更新日期：2026-12-20

ProxyHub 仅公开源码和构建说明，不发布预构建镜像。请从[部署与恢复](deployment-and-recovery.md)开始。默认 HTTP 仅建议在本机或可信私网使用，公网或不可信网络请启用 HTTPS。

仅管理你有权使用的订阅。项目不提供节点或代理服务，请遵守适用法律和服务条款。软件按现状提供，不保证匿名性、检测准确性或持续可用性。普通问题可在 [Issues](https://github.com/Billin9/ProxyHub/issues) 反馈，安全问题请按[安全政策](../SECURITY.md)私下报告。

## 文档索引

| 文件 | 内容 |
| --- | --- |
| [`acceptance-matrix.md`](./acceptance-matrix.md) | **13 组验收对照表**：逐组关联版本、环境、输入、预期、实测与证据；区分模拟/受控、草图演示、真实线路与真实设备；合并 PH11/PH19/PH23/PH25–PH28 专项结果与 PH29 复验；列出未通过/未验证项与已关闭口径项 |
| [`deployment-and-recovery.md`](./deployment-and-recovery.md) | **Docker 部署与恢复文档（可公开自托管说明）**：干净构建、默认 HTTP 直接部署与访问基址、可选内置 HTTPS（挂载证书路径）或外部 HTTPS 反向代理、HTTP 安全边界、数据卷、管理员初始化/重置、订阅导入、正常重启/重建、旧备份隔离恢复两条路径（可信记录还原 / 确认后换发），以及客户端手动缓存、二维码副本与匿名网页检测的能力边界 |
| [`sanitized-examples.md`](./sanitized-examples.md) | **脱敏示例索引**：凭据/域名/IP 策略、部署示例、客户端节点样例、fixtures、验证记录脱敏方式与检查命令 |
| [源码公开与验证记录](release-readiness.md) | 历史验证、许可核对、现场证据边界与复测方法 |
| [`license-options.md`](./license-options.md) | **项目许可证选项与决策记录**：比较 MIT、Apache-2.0、GPL-3.0-only / 双许可在独立进程调用 Mihomo + 同镜像分发 GPL-3.0 组件结构下的义务与风险；维护者已选定 **Apache-2.0**，并记录选择结论与落地清单完成状态 |
| [第三方声明](../THIRD_PARTY_NOTICES.md) | 组件许可、固定版本与镜像再分发注意事项 |
| [许可材料](../licenses/README.md) | 仓库与自建镜像中的许可文本和声明索引 |
| [`../.github/workflows/ci.yml`](../.github/workflows/ci.yml) | 持续集成：构建、筛选/模板/导入核心测试、全量测试、fixtures 校验、公开内容与第三方声明检查、浏览器 e2e |
| [`../apps/server/verification/delivery/RECORD.md`](../apps/server/verification/delivery/RECORD.md) | PH29 干净环境 Docker 复验记录（36/36 项检查；原始记录 `record.json`，脚本 `run.py`） |
| [`../apps/server/verification/devices/REAL-CLIENT-RECORD.md`](../apps/server/verification/devices/REAL-CLIENT-RECORD.md) | **第 12 组真机验证记录（2026-12-17）**：ClashX Meta / Quantumult X / Shadowrocket 真机导入、刷新、两轮排名、空结果、删除、撤销/失去资格/恢复/重新签发与二维码结果；受控 fixtures + `--plain-http` 纯 HTTP 测试台；无脱敏截图（口头确认）、QX/Shadowrocket 版本未记录；该次测试不含真实线路或真实 Gemini 页面 |
| [`../apps/server/verification/real-line/RECORD.md`](../apps/server/verification/real-line/RECORD.md) | **B-02 真实线路有界验证记录（2026-12-17；§0 为修复后复测 Round 2，§1–§11 为首次阻塞历史）**：修复 AnyTLS/字符串端口/同源重复去重后，产品链路直传原始只读真实 provider（39 条 anytls → 36 条）完成 36 次真实 Gemini 探测（32 accessible、0 restricted、4 unknown）、31 节点/14 地区 `published_new` 发布与 Clash/QX/小火箭/完整配置导出逐字段校验；**真实反例未遇到/未验证**；旁路组件在临时容器 DNS 修复后完成串行 2 轮 + 10 分钟低频 11 轮；产品+旁路共 59 次真实 Gemini 页面加载 ≤80；23/23 检查通过、审计 0 命中、清理完成 |

## 验证范围

- 2026-12-17 的真实线路复测覆盖 Gemini 页面、排名发布与四种导出。第 12 组真机流程使用受控样例。
- 12 月 18–19 日的[自托管实例记录](acceptance-matrix.md#22-自托管实例运行记录)补充了真实订阅拉取、HTTP 403 后的缓存回退和原生 amd64 日常运行。连续运行超过 23 小时，最近一次定时全量检测 164 个候选，约 122 秒完成。
- 2026-12-19 维护者确认，Quantumult X 与 Shadowrocket 的 AnyTLS 已在手机上实测，真实线路配置持续使用中。
- 真实 Gemini 受限、验证码和登录拦截，订阅过期和限流，真实线路下多轮刷新、切换和删除后的设备缓存行为，屏幕阅读器和真机 200% 字号，数小时持续高负载，原生 amd64 专项压测与故障演练，真实断电和磁盘写满仍未验证。详见[验收对照表](acceptance-matrix.md) §4.2。
- 项目代码采用 Apache-2.0。B-03 仅在向他人分发含 Mihomo 的镜像或二进制时适用，详见[再分发说明](../licenses/Mihomo-NOTICE.md)。

## 复现入口

```sh
pnpm install --frozen-lockfile
pnpm --filter @proxyhub/web exec playwright install --with-deps chromium
pnpm check                                  # 类型检查 + 全量测试
pnpm test:core                              # 筛选、模板与导入专项
pnpm --filter @proxyhub/web run test:e2e    # 浏览器 e2e
uv run fixtures/tools/validate_fixtures.py  # 脱敏 fixtures 校验
pnpm check:public                           # 公开内容敏感信息与第三方声明检查

# PH29 干净环境 Docker 生命周期复验（构建镜像 + 受控网络 + 临时卷；约 1 分钟）
uv run apps/server/verification/delivery/run.py --no-cache

# B-02 真实线路有界验证（只读真实 provider 文件由环境变量提供；临时资源自动清理）
PROXYHUB_REAL_PROVIDER_FILE=<只读真实 provider 文件> uv run apps/server/verification/real-line/run.py --offline-build
```
