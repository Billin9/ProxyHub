# B-02 真实第三方线路与真实 Gemini 有界验证记录（2026-12-17）


> **记录说明**：本文件包含两次 B-02 验证。**§0 为修复 AnyTLS / 字符串端口 / 重复连接身份后的复测（Round 2，2026-12-17）**，对应当前 `record.json`，是本次验收依据；**§1–§11 保留首次验证（Round 1，2026-12-17，修复前被阻塞）历史记录**。Round 1 发现的 3 项产品兼容问题已在分支 `Billin9/anytls-compat` 修复并补充测试。

## 0. 修复后复测（Round 2，2026-12-17）

- 验证入口：`PROXYHUB_REAL_PROVIDER_FILE=<只读 provider 文件> uv run --offline apps/server/verification/real-line/run.py --offline-build`（真实 provider 文件经环境变量只读传入，路径不写入仓库）
- 原始记录：`apps/server/verification/real-line/record.json`（Round 2 脱敏记录；仅聚合统计、脱敏编号 `N1–N6`、出口标签 `E1–E8`/`D1`、地区码、判定、耗时与请求计数）
- 基线/工作树：分支 `Billin9/anytls-compat`，运行基线 HEAD `861473f85ffdb56e14c24d03af008813a124d21f`（工作树含本次 AnyTLS 协议支持、字符串端口规范化、同源重复连接身份保留最后一条去重与验证脚本小修；最终提交见分支 HEAD）
- 运行时间：2026-12-17T10:54:23Z–11:07:54Z（耗时 810.7 秒）；临时镜像 `proxyhub/app:real-line-96743`（`sha256:bb86b014ca2d87efa950fcc31b835a86e503fd39a221c6fbfbccdae22d1ce23d`，860.0 MiB，linux/arm64，已删除）
- 结论：**脚本检查 23/23 通过、脱敏审计 0 命中、清理完成；产品链路不再阻塞**：原始真实 provider 直接导入成功（39 条 AnyTLS 经端口规范化 + 同源保留最后一条去重为 36 条），36 条全部进入真实探测（`protocolIncompatibleCount=0`）并完成真实 Gemini 判定/排名/发布与 Clash/QX/小火箭/完整配置导出校验；**真实受限/验证码/登录拦截反例仍未遇到/未验证**；补充旁路 10 分钟低频 11 轮完整完成（产品链路 + 旁路共 59 次真实 Gemini 页面加载，≤80 预算）。

### 0.1 环境、输入与 DNS 处理

| 项 | Round 2 结果 |
| --- | --- |
| 宿主机/镜像 | macOS 27.0.1 arm64 + Docker 29.8.2（OrbStack linux/arm64）；镜像内 Node `v24.24.0`、Mihomo Meta `v1.19.34`、Playwright `1.66.0`、Chrome for Testing `160.0.8195.19`；临时镜像构建 20.5s（`--offline-build` 复用固定 digest 基础镜像）；未改仓库 Dockerfile |
| 真实 provider（只读） | `proxies` 39 条全部 `anytls`；`port` 39/39 为字符串（`str`）；连接参数（除 name 外）有 1 组 4 条完全相同（前 3 条占位 + `示例节点`）；字段集 `name/type/server/port/password/udp/client-fingerprint/sni/skip-cert-verify`；期望规范化+保留最后一条去重后 **36** 条（丢弃 3 条） |
| 临时副本与清理 | 原始 provider 仅在内存解析；侧车容器内 `/tmp/provider.yaml`（`0600`，10,101 字节，owner `proxyhub`）随容器删除；宿主机未写节点临时文件；原始文件未修改 |
| DNS 处理（关键） | 临时容器默认解析将 6 个目标域名全部解析到 `198.18.0.0/15`（benchmarking，`resolvedDomains=6, allAddressesPublic=false`）；脚本自动检测宿主机物理网络默认网关，经临时容器 `--dns <宿主机网关>` 后 6/6 目标域名全部解析到公网（provider 服务器域名 + `gemini.google.com`/`www.google.com`/`api.ipify.org`/`ipinfo.io`/`cloudflare.com`），节点端口 TCP 可达；**未修改宿主机系统 DNS、Clash 配置或路由设置**；记录只保存解析摘要（不含 DNS 地址、域名或解析 IP） |
| 请求预算（`record.json.budget`） | 真实 Gemini 页面加载 **59 次** = 产品链路 36 + 旁路补充 23（总预算上限 80，`budgetRespected=true`；旁路单独上限 60）；旁路探测步骤请求尝试 92 次；均未登录、未提交问题、未使用账号凭据 |

### 0.2 产品链路真实结果（`record.json.productChain`）

**来源导入与身份**：

| 项 | 实际结果 |
| --- | --- |
| 原始 provider 直传 `POST /api/sources` | HTTP 200、`ok=true`，来源持久化并触发单源检测；`nodeCount=36`、`listVersion=1`、`syncState=ok`、任务 `completed/updated`；侧车拉取 1 次、10,101 字节与原始文件一致 |
| 端口规范化 + 同源去重 | 原始 39 条 → 产品规范化字符串端口并按连接身份（名称不参与）保留最后一条 → 36 条；丢弃 3 条占位重复项；36/36 nodeKey 与按产品规则独立计算（`computeNodeKey`）完全一致 |
| 单源真实任务 | `manual_single`（scope=sources 仅此来源），`completed`、`endReason=normal`，2026-12-17T10:54:46.748Z–10:56:33.125Z，耗时 **106.4s**；候选/完成 36/36；页面并发峰值 2、页面总计 36 |

**真实 Gemini 判定与发布**（`snapshot.state=published`，`publishedAt=2026-12-17T10:56:33.128Z`，发布决定 `published_new`，活动批次与任务一致）：

| 指标 | 数量 |
| --- | --- |
| 检查节点 `checkedCount` | 36 |
| 可访问 `webAccessibleCount` | **32** |
| 受限 `webRestrictedCount` | **0**（真实受限反例未遇到） |
| 无法确认 `webUnknownCount` | **4**：`unrecognized_question_ui` 2 + `timeout` 2 |
| 协议不兼容 `protocolIncompatibleCount` | **0** |
| 转换异常 `conversionErrorCount` | 0 |
| 排名合格 `rankedNodeCount` | **31** |
| 发布地区 `regionCount` | **14** |
| 出口无法核实 / 前后漂移 / 延迟失败 / 重复出口 | 1 / 0 / 0 / 0（统计字段） |
| 探测日志原因 | `egress_after_unverified=1, item_timeout=1, request_network=1`；归属未知 2；单项超时 1；页面超时 1 |

- 真实出口观测（数据库脱敏聚合）：`observed=34`、`unverifiable=2`（与 2 个超时项对应）；34 次前后出口一致、漂移 0、**34 个唯一出口**、跨节点共用出口 0；Mihomo 延迟 34 个有效值：min 119 / p50 371 / p95 1239 / max 3071 ms；延迟失败 2。
- 真实地区分组/排名（`published_new`，全部 `current_round`；按延迟升序；仅列地区码与数量/延迟）：

| 地区 | 节点数 | 延迟 min/p50/max (ms) | 唯一出口数 |
| --- | --- | --- | --- |
| hk | 5 | 119 / 140 / 336 | 5 |
| tw | 5 | 153 / 307 / 366 | 5 |
| jp | 4 | 253 / 268 / 522 | 4 |
| sg | 4 | 213 / 371 / 399 | 4 |
| us | 4 | 574 / 599 / 642 | 4 |
| de | 1 | 646 | 1 |
| fr | 1 | 3071 | 1 |
| gb | 1 | 1027 | 1 |
| kr | 1 | 442 | 1 |
| my | 1 | 382 | 1 |
| nl | 1 | 664 | 1 |
| ph | 1 | 383 | 1 |
| th | 1 | 303 | 1 |
| tr | 1 | 1239 | 1 |

### 0.3 AnyTLS 三格式与完整配置导出抽样校验

- 快捷 Clash Provider（每地区上限 1 → 14 节点）：HTTP 200/200；`allAnyTls=true`、端口均为整数、名称唯一且与已发布选择一致、14/14 节点字段与 provider 逐字段一致（`password/sni/skip-cert-verify/udp/client-fingerprint` 均存在并相等；`mismatchCount=0`）；响应头 `Cache-Control: no-store`、`Pragma: no-cache`、`X-Content-Type-Options: nosniff`。
- 快捷 QX Server Remote（14 行）：HTTP 200/200；全部 `anytls=` 行，`over-tls=true`、`tls-host`、`tls-verification`、`fast-open=false`、`udp-relay`、`password`、`tag` 14/14 齐全；逐字段与 provider 一致（`mismatchCount=0`）；tag 唯一且与已发布选择一致；`client-fingerprint` 按设计使用 QX 默认 TLS 指纹（不输出）。
- 命名配置订阅：创建 200；专属节点订阅 200（14 节点，anytls 字段与 provider 全部一致）；完整配置订阅 200，正文与模板仅替换专属节点 URL 后逐字节一致（`subscriptionMatchesTemplateWithProviderUrl=true`）。
- 小火箭单节点（抽样 1 个已发布节点）：签发 200、`qrAvailable=true`、链接 `shadowrocket_node`；单节点订阅 200 解码为 `qrPayload + "\n"`；`qrPayload` 为 `anytls://...`，与期望 URI 完全一致（密码 percent-encoding、`sni`、`insecure=1|0`、`/` 与 `?`、URL 编码显示名）；查询参数为 `["insecure","sni"]`，解码后 auth/host/port/name 与 provider 节点一致。
- 已发链接摘要：`config_provider:valid=1`、`config_subscription:valid=1`、`quick_provider:valid=1`、`quick_server_remote:valid=1`、`shadowrocket_node:valid=1`。
- 格式依据：Clash/Mihomo `type: anytls`（`password` 必填，透传 `sni`/`skip-cert-verify`/`udp`/`client-fingerprint`）；Quantumult X 1.5.6+ 官方 sample 的 `anytls=host:port, password=..., over-tls=true, tls-host=..., tls-verification=..., udp-relay=..., tag=...`；Shadowrocket 遵循 anytls-go `docs/uri_scheme.md` 的 `anytls://[auth@]hostname[:port]/?[sni=...&]insecure=0|1#name`（auth 为验证密码并 percent-encoding；`insecure` 取 `1`/`0`；名称 URL 编码；sni 仅在配置时输出，缺省由客户端按 hostname 处理）。

### 0.4 旁路组件 10 分钟低频补充观测（`record.json.directComponentBaseline`，不计入产品验收）

> 复用产品探测隔离/Gemini 浏览器探测组件对 `N1–N6` 六个真实节点做独立观测，提供单节点归属/漂移/耗时细节；**不是产品任务/发布链路**。与 Round 1 相比，DNS 通过临时容器 `--dns` 修复后 11 个低频计划点全部成功执行。

- 直连基线出口：D1 可达（HTTP 200，地区 `gb`，896ms）；**`anyNodeExitMatchesDirect=true`**（本次 6 个选点节点中有 1 个出口与容器直连出口相同；具体节点/IP 脱敏不记录；可能与本机宿主网络/直连出口路径重叠有关；跨节点共用出口仍为 `[]`）。上一轮该值为 `false`，说明直连出口随宿主网络环境变化，记录如实保留。
- 串行基线（2 轮 × 6 节点，正/反序，12 探测）：归属 12/12 `verified`；页面判定 10 `accessible` + 2 `unknown:unrecognized_question_ui`（HTTP 200）；无受限/验证码/登录拦截；N5 与 N3 观测到真实出口漂移（before/after 不一致 2 次：N5 `E5→E6`、N3 `E8→E3`）；释放失败 0；页面耗时 min 1931 / p50 3136 / p95 7950 / max 7950 ms；单次总耗时 min 3346 / p50 4548 / p95 10165 / max 10165 ms；Mihomo 延迟 min 159 / p50 344 / p95 1079 / max 1079 ms。
- 10 分钟低频（600s，60s 间隔，11 个计划点全部完成）：归属 11/11 `verified`；页面判定 10 `accessible` + 1 `unknown:unrecognized_question_ui`（第 2 次 N2，HTTP 200）；无受限/验证码/登录拦截；N3（第 3、9 次）与 N5（第 5、11 次）观测到出口漂移，before/after 不一致 4 次；释放失败 0；页面耗时 min 2245 / p50 3043 / p95 5349 / max 5349 ms；单次总耗时 min 3096 / p50 4252 / p95 8089 / max 8089 ms；Mihomo 延迟 min 148 / p50 271 / p95 783 / max 783 ms。
- 旁路合计 23 次探测、23 次真实 Gemini 页面加载、92 次请求尝试；无共用出口（`sharedExits=[]`）；23/23 归属 `verified`。

### 0.5 真实反例与剩余未验证项

- **真实反例：未遇到 / 未验证。** 产品链路 36 次真实探测中 `webRestrictedCount=0`，未出现地区受限页、验证码或登录拦截（2 次 `unrecognized_question_ui` 与 2 次 `timeout` 属无法确认，不是受限）；旁路低频补充 23 次中 0 受限、3 次 `unrecognized_question_ui`（HTTP 200）。不得将可访问页面视为真实反例已验证。
- 仍**未验证**：
  1. 真实 Gemini 受限页/验证码/登录拦截交互反例（本次未遇到）；
  2. 真实长时间高负载（>10 分钟、高并发/数小时压力）；本次仅完成产品链路单轮 36 节点（106.4s）与旁路 10 分钟 60s 低频；
  3. 真实第三方订阅服务端过期/403/限流行为（本次订阅源为本地临时 HTTPS 侧车，仅返回 200）；
  4. 真实宿主机断电/磁盘写满（第 06 组）；
  5. 真实 `linux/amd64` 原生硬件（R-01）；当前为 macOS arm64 / OrbStack linux/arm64，未用模拟冒充；
  6. 真实手机/桌面客户端在真实第三方线路上的缓存与二维码重扫（第 12 组真实线路部分；真机结论仍基于受控 fixtures）；
  7. 单个只读真实 provider 文件、单一 `anytls` 协议；其他协议/来源未覆盖；QX 与 Shadowrocket 无 `client-fingerprint` 字段，导出使用客户端默认 TLS 指纹。

### 0.6 脱敏审计与清理确认（`record.json.leakAudit` / `.cleanup`）

- 敏感值审计：检查 44 个 provider 敏感值（节点名、服务器、密码、SNI 等）与管理员密码；记录、应用日志、侧车日志、旁路输出均 0 命中；旁路输出原始出口 IP 泄漏 0、provider 凭据泄漏 0；记录中本机绝对路径 0 命中；订阅令牌在记录与操作日志中替换为 `[REDACTED]`。
- 清理核对：应用容器、侧车容器、命名卷、隔离网络、临时镜像（`imageRemoved=true`）、测试证书临时目录均已删除；宿主机未写节点临时文件；未修改真实 provider 文件、真实订阅、Clash 配置、系统 DNS/代理或既有数据卷；DNS 仅使用临时容器 `--dns` 参数。
- 脚本检查：`record.json.checks` **23/23 通过**（DNS 1、管理员/登录 2、产品导入与真实探测/发布/导出 14、旁路 4、泄漏审计与清理 2）。

---


- 验证入口：`uv run apps/server/verification/real-line/run.py --offline-build`（真实 provider 文件经环境变量 `PROXYHUB_REAL_PROVIDER_FILE` 只读传入，路径不记录）
- 原始记录：`apps/server/verification/real-line/record.json`（脱敏；仅 `N1–N6`、`E1–E8`/`D1`、地区码、协议、判定、耗时与请求 ID/计数）
- 运行时间：2026-12-17T09:33:11Z–09:44:49Z（Asia/Shanghai 17:33:11–17:44:49），耗时 697.9 秒
- 基线 / 工作树：分支 `Billin9/real-line-verify`，HEAD `498fc7908195a69526f517207214d34695cc67f3`；工作树新增本目录脚本与记录，未修改产品运行时逻辑
- 临时镜像：`proxyhub/app:real-line-17590`（ID `sha256:b5db66d6ef8b289e7e352d14e3451f212affe8960bccefee6fc3c3b9a78a6782`，860.0 MiB，linux/arm64；基于当前提交构建，运行结束后已删除）
- 结论：**脚本检查 20/20 通过、脱敏审计 0 命中、临时资源清理完成；但产品链路的真实线路验收被 3 项真实输入/协议兼容问题阻塞，未关闭 B-02；旁路组件基线观测到真实 Gemini 可访问页面与真实出口漂移，但未遇到真实受限/验证码/登录拦截反例，且该基线不等于产品链路通过。**

## 1. 证据分类与边界（请勿混用）

| 分类 | 本次内容 | 是否计入产品验收通过 |
| --- | --- | --- |
| **产品链路** | 临时容器/网络/数据卷中运行真实 ProxyHub 镜像（Node 服务 + Mihomo v1.19.34 + Chromium），通过本地临时 HTTPS 侧车提供真实 provider YAML，经产品订阅来源 API 导入，配置 `PROXYHUB_GEMINI_URL=https://gemini.google.com/` 并触发单源/全量检测 | 观察真实导入/解析、静态协议判定、空结果发布与导出链接；**真实 Gemini 判定、真实节点排名与真实节点发布未执行**（见 §5） |
| **旁路组件基线** | 在应用容器内直接调用产品构建产物 `dist/probe/{isolation,probe-attribution}.js` 的 `MihomoProbeIsolator`/`probeNodeIsolated` 与 Gemini 浏览器探测组件，绕过首版协议兼容表，将所选真实 anytls 节点代理对象绑定到 Mihomo 独立回环监听器 | **不计入**产品任务/发布链路验收；仅用于观测真实线路归属/隔离、真实 Gemini 判定与出口漂移（见 §6–§7） |
| **背景参考** | 主工作区 `.gstack/verification/arm-real-nodes/{report.md,browser-report.md}`（不随仓库分发）仅作方法背景，本次未照搬其结果 | 不计入 |
| **未验证** | 产品链路真实 Gemini 判定/真实节点排名发布；真实受限页/验证码/登录交互反例；真实第三方订阅服务端过期/403；真实长时间高负载；真实 amd64 原生硬件（R-01）；真实宿主机断电/磁盘写满（第 06 组） | 保持未验证（见 §8–§9） |

## 2. 环境与版本（`record.json.environment` / `.build`）

| 项 | 值 |
| --- | --- |
| 宿主机 | macOS 27.0.1（arm64），Docker 29.8.2（OrbStack Linux arm64 引擎），Python 3.13.10，OpenSSL 4.0.3 |
| 镜像 | `proxyhub/app:real-line-17590`，`sha256:b5db66d6ef8b289e7e352d14e3451f212affe8960bccefee6fc3c3b9a78a6782`，901,757,434 字节（860.0 MiB），仅声明 `8080/tcp` |
| 镜像内组件 | Node `v24.24.0`、Mihomo Meta `v1.19.34`（linux arm64，go1.26.11）、Playwright Python `1.66.0`、Google Chrome for Testing `160.0.8195.19`（headless shell） |
| 构建方式 | 当前环境访问 `registry-1.docker.io` 超时（拉取 `docker/dockerfile:1` frontend 返回 502/超时），使用 `--offline-build` 在临时目录去掉 `# syntax=` 指令，复用本机与 Dockerfile 固定 digest 一致的基础镜像（`node:24-bookworm-slim`/`python:3.12-slim-bookworm`/`metacubex/mihomo:v1.19.34`）与构建缓存；构建耗时 0.4 秒（缓存命中），未改动仓库 Dockerfile |
| 隔离拓扑 | 独立 bridge 网络 `ph-real-line-net-<pid>`、命名卷 `ph-real-line-vol-<pid>`、侧车容器（`hub.real.test` 反向代理 + `sources.real.test` 临时 HTTPS 订阅源）、应用容器（不发布端口）；测试 CA 自签，仅授予应用容器 `NODE_EXTRA_CA_CERTS`，未启用 Chromium 忽略证书错误 |
| 产品配置 | `PROXYHUB_GEMINI_URL=https://gemini.google.com/`、`PROXYHUB_EGRESS_URL=https://api.ipify.org?format=json`、`PROXYHUB_LATENCY_URL=https://www.google.com/generate_204`、`PROXYHUB_GEOIP_URL_TEMPLATE=https://ipinfo.io/{ip}/json`、`PROXYHUB_PAGE_TIMEOUT_MS=30000`、`PROXYHUB_ROUND_TIMEOUT_MS=300000`、`PROXYHUB_ITEM_TIMEOUT_MS=60000`；未登录、不提交问题 |

## 3. 输入与安全处理（`record.json.provider`）

| 项 | 实际结果 |
| --- | --- |
| 真实 provider 文件 | 只读读取运行开始时内容（10,101 字节，路径不记录）；`proxies` 共 **39** 条，协议全部 `anytls`；字段为 `name/type/server/port/password/udp/client-fingerprint/sni/skip-cert-verify` |
| 真实文件兼容性问题 | 39 条节点的 `port` 均为带引号字符串（YAML 解析类型 `str`）；前 4 条连接字段（服务器/端口/密码/SNI 等，除 `name` 外）完全相同、仅显示名不同（1 组 4 条重复连接身份） |
| 统计与脱敏 | 不记录节点名称、服务器、端口、密码、SNI、真实订阅 URL；不输出真实出口 IP；出口仅以内存映射标签 `E1–E8`/直连 `D1` 表示 |
| 选点（旁路基线） | 按 provider 顺序在地区 `HK/JP/KR/SG/US/GB` 各取首个带地区旗帜节点，脱敏为 `N1–N6`（6 个 anytls 节点）；其余 33 条未探测 |
| 诊断副本（仅内存） | 原始文件未修改。为观察下游使用两级内存诊断副本：① 仅将 39 条 `port` 字符串转整数（39 条）；② 在①基础上按连接身份去重保留带地区旗帜代表项，去掉 3 条重复项（36 条）。两份副本仅经容器内 `0600` 临时文件（`/tmp/provider.yaml`，owner `proxyhub`，随容器删除）提供给本地 HTTPS 侧车 |
| provider 文件状态 | 本次任务无写权限且未修改该文件；运行期间该外部文件 mtime 被其他进程更新（17:37:07 local），本次记录基于 09:33:11Z 的只读快照 |

## 4. 执行步骤与请求预算

1. 只读解析 provider 文件并生成脱敏元数据与内存诊断副本；离线构建临时镜像。
2. 启动隔离网络、临时卷、测试 CA、本地 HTTPS 侧车（`sidecar.mjs`）与应用容器（`app`）。
3. 经 `docker/admin-password.sh init` 初始化管理员并登录；通过 `POST /api/sources` 提交原始 provider（记录失败）→ 删除失败来源 → 提交端口规范化副本（记录失败）→ 删除 → 提交端口规范化+去重副本（导入成功）。
4. 等待单源检测任务完成，提交全量任务并等待完成；读取任务、首页快照、应用日志、Mihomo 运行时配置、快捷/配置/小火箭导出结果。
5. 在应用容器内以 `docker exec -i` 运行 `direct-probe.mjs`（provider YAML 经 stdin 仅内存传入）：直连基线出口核对 → 启动产品探测隔离内核 → 6 节点串行基线 2 轮（正/反顺序）→ 10 分钟低频轮转（60 秒间隔，最多 11 次）。输出仅脱敏 JSON 至容器内 `/data/real-line-direct.json`。
6. 收集版本与日志、执行敏感值泄漏审计、清理容器/网络/卷/镜像/临时目录并核对，写入 `record.json`。

**请求预算（`record.json.budget`）**：

| 项 | 实际用量 |
| --- | --- |
| 真实 Gemini 页面探测预算上限 | 60 次顶层页面探测 |
| 产品链路 Gemini 页面探测 | **0 次**（全部节点静态跳过） |
| 旁路组件基线 Gemini 页面探测 | **15 次**（串行 12 + 低频成功 3；`webStepAttempts=15`，≤60） |
| 旁路探测步骤请求尝试 | 60 次（15 个已绑定探测 × 出口前/页面/出口后/延迟各 1 次；8 次绑定前失败无请求） |
| 直连基线出口查询 | 1 次（Cloudflare trace，经容器直连） |
| 本次会话额外开发冒烟 | 短串行冒烟 6 次真实 Gemini 页面（产品链路冒烟 0 次）；合计会话真实 Gemini 顶层页面探测 21 次，仍低于 60–80 预算量级 |
| 账号行为 | 未登录 Google/Gemini、未提交任何问题/消息、未使用账号凭据 |

## 5. 产品链路逐项结果（`record.json.productChain`）

### 5.1 来源导入与解析

| 步骤 | 输入 | 产品实际结果 |
| --- | --- | --- |
| 原始 provider 文件导入 | 39 条 anytls，`port` 为字符串 | `POST /api/sources` HTTP 200、`ok=false`；来源已持久化但 `syncState=failed_no_cache`、`listVersion=0`、`nodeCount=null`；错误：`订阅清单存在缺少必填字段的节点（字段：port）`；未触发检测。**真实兼容性问题 1** |
| 端口整数化诊断副本（39 条） | 仅 `port` 字符串→整数 | HTTP 200、`ok=false`；`syncState=failed_no_cache`、`nodeCount=null`；错误：`订阅清单存在连接参数重复的节点，已整源拒收`（前 4 条连接身份重复）。**真实兼容性问题 2** |
| 端口规范化+连接身份去重副本（36 条） | 去掉 3 条重复连接身份项 | HTTP 200、`ok=true`；`syncState=ok`、`nodeCount=36`、`listVersion=1`；触发单源任务并完成（`manual_single`，09:33:13.261Z–09:33:13.464Z，`endReason=normal`，`outcome=updated`） |
| 全量检测任务 | `POST /api/tasks` `scope.kind=full` | HTTP 202；任务 `manual_full`，09:33:13.732Z–09:33:13.865Z（133ms），`status=completed`、`endReason=normal`；来源快照 `listVersion=2`（任务前刷新清单成功） |
| 本地 HTTPS 侧车计数 | 原始、端口规范化、去重副本三次添加 + 全量任务前刷新 | `providerFetchCount=4`、`providerBytesServed=38,420`（=10,101 + 9,949 + 2×9,185），与导入路径一致 |

### 5.2 静态协议判定、发布与导出

- 首页快照状态：`state=published_empty`（`publishedAt=2026-12-17T09:33:13.867Z`），`scope.kind=full`，无地区、无已发布节点。
- 统计：`checkedCount=36`、`protocolIncompatibleCount=36`、`webAccessibleCount=0`、`webRestrictedCount=0`、`webUnknownCount=0`、`rankedNodeCount=0`、`regionCount=0`。
- 应用 `[probe]` 日志 2 条（单源任务与全量任务各 1 条）：节点 36、候选 36、完成 36、可访问 0、受限 0、无法确认 0、合格 0、页面总计 0；Mihomo 运行时配置存在且 `proxies=0`、`listeners=0`、`rules=["MATCH,REJECT"]`、`mode=rule`，进程数 1。**真实兼容性问题 3**：首版协议兼容表不含 `anytls`（`nodes/README.md` 说明其他协议按不兼容处理），产品不发起任何真实出口/Gemini/延迟探测。
- 导出链接（空结果路径）：
  - 快捷 Clash：签发 200，读取 200，`proxies` 节点数 0；响应头 `Cache-Control: no-store`、`Pragma: no-cache`、`X-Content-Type-Options: nosniff`。
  - 快捷 QX：签发 200，读取 200，节点行数 0。
  - 命名配置：创建 200；专属节点订阅读取 200、节点数 0；完整配置读取 200，正文与模板仅替换专属节点 URL 后逐字节一致。
  - 小火箭单节点：以不存在的节点身份请求返回 409 `NODE_NOT_ELIGIBLE`（无已发布节点）。
  - 已发链接：`quick_provider:valid=1`、`quick_server_remote:valid=1`、`config_subscription:valid=1`、`config_provider:valid=1`（令牌在 `record.json` 与操作日志中均替换为 `[REDACTED]`）。
- 结论：**产品链路的真实节点导入被解析/连接身份/协议兼容三层阻塞，真实 Gemini 判定、真实出口归属与真实节点排名/发布未在产品链路内执行**；空结果发布与空导出路径按预期工作。未修改产品代码。

## 6. 旁路组件基线逐项结果（`record.json.directComponentBaseline`）

> 本基线复用产品构建产物中的探测隔离与 Gemini 浏览器探测组件，但绕过首版协议兼容表直接绑定真实 anytls 代理对象；**不是产品任务/发布链路，不能作为产品验收通过依据**。原始 provider 端口字符串在内存对象中转为整数后才满足产品 `sanitizeProbeProxy` 的数值端口要求（记录中 `portTypeNormalization.changedCount=6`，仅所选 6 条）。

### 6.1 直连基线与隔离/归属

- 容器直连出口：`https://cloudflare.com/cdn-cgi/trace` HTTP 200，标签 `D1`，地区 `cn`，耗时 653ms。
- 归属核对：所选 6 节点观测到出口标签 `E1–E8`；9 个观测到的原始出口 IP（8 个节点出口 + 直连出口）仅保存在内存映射中，记录输出中原始出口 IP 泄漏审计 `rawExitIpLeaks=0`。
- `anyNodeExitMatchesDirect=false`（所有节点出口标签均不等于直连 `D1`）；`sharedExits=[]`（不同节点之间无共用出口标签）；每个已绑定探测均完成绑定校验与释放（`releaseFailureCount=0`，`release.released=true`）。

### 6.2 串行基线（2 轮 × 6 节点，正/反顺序）

| 轮次 | 节点 | 开始时间（UTC） | 出口前→后标签 | 归属 | Gemini 页面判定 / HTTP / 耗时 | Mihomo 延迟 | 单次总耗时 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | N1 HK | 09:33:15.248Z | E1→E1 | verified | `unknown:unrecognized_question_ui` / 200 / 2379ms | 131ms | 3067ms |
| 1 | N2 JP | 09:33:18.304Z | E2→E2 | verified | `accessible` / 200 / 13187ms | failed（HTTP 503，5053ms 墙钟） | 23650ms |
| 1 | N3 KR | 09:33:41.951Z | E3→E3 | verified | `accessible` / 200 / 3786ms | 361ms | 5015ms |
| 1 | N4 SG | 09:33:46.967Z | E4→E4 | verified | `accessible` / 200 / 2316ms | 224ms | 3250ms |
| 1 | N5 US | 09:33:50.223Z | **E5→E6（漂移）** | verified | `accessible` / 200 / 3892ms | 596ms | 5928ms |
| 1 | N6 GB | 09:33:56.153Z | E7→E7 | verified | `accessible` / 200 / 5970ms | 766ms | 8584ms |
| 2（反序） | N6 GB | 09:34:04.738Z | E7→E7 | verified | `accessible` / 200 / 6141ms | 858ms | 8831ms |
| 2 | N5 US | 09:34:13.570Z | **E5→E6（漂移）** | verified | `accessible` / 200 / 4015ms | 572ms | 6110ms |
| 2 | N4 SG | 09:34:19.682Z | E4→E4 | verified | `accessible` / 200 / 2526ms | 211ms | 3435ms |
| 2 | N3 KR | 09:34:23.122Z | E3→E3 | verified | `accessible` / 200 / 2770ms | 401ms | 4090ms |
| 2 | N2 JP | 09:34:27.218Z | E2→E2 | verified | `accessible` / 200 / 13754ms | 368ms | 16912ms |
| 2 | N1 HK | 09:34:44.124Z | E1→E1 | verified | `accessible` / 200 / 2426ms | 208ms | 3057ms |

- 串行汇总：12/12 归属 `verified`；页面判定 11 `accessible` + 1 `unknown:unrecognized_question_ui`（N1 首轮，HTTP 200，后续轮次可访问）；出口标签：N1 `E1`、N2 `E2`、N3 `E3`、N4 `E4`、N5 `E5/E6`（两轮均前后漂移）、N6 `E7`；before/after 不一致 2 次（均为 N5）；无跨节点共用出口、无直连重叠。
- 耗时分布（串行 12 次）：Gemini 页面 `min 2316 / p50 3786 / p95 13754 / max 13754 ms`；出口前 `253/485/2058/2058 ms`；出口后 `121/347/3288/3288 ms`；Mihomo 延迟有效 11 次 `131/368/858/858 ms`（N2 首轮延迟失败 HTTP 503，但页面可访问、归属 verified）；单次总耗时 `min 3057 / p50 5015 / max 23650 ms`。

### 6.3 10 分钟低频持续探测（目标 60 秒间隔，11 个计划点）

| 迭代 | 计划偏移 | 节点 | 开始时间（UTC） | 结果 |
| --- | --- | --- | --- | --- |
| 1 | 0s | N1 HK | 09:34:47.166Z | verified；E1→E1；`accessible` / 200 / 2487ms；延迟 214ms |
| 2 | 60s | N2 JP | 09:35:47.215Z | verified；E2→E2；`accessible` / 200 / 13796ms；延迟 388ms |
| 3 | 120s | N3 KR | 09:36:47.251Z | verified；**E8→E3（漂移）**；`accessible` / 200 / 3133ms；延迟 366ms |
| 4–11 | 180s–600s | N4,N5,N6,N1,N2,N3,N4,N5 | 09:37:47Z–09:44:47Z | 8 次均在绑定前失败：`attribution=unknown`、`unknownReasons=["acquire:target_blocked"]`、`errorCode=target_blocked`、耗时 8–24ms、`records=[]`（未发起出口/页面/延迟请求）；产品占位 `web=unknown/load_failed` 不是实际 Gemini 页面加载 |

- 低频汇总：23 个总探测中，成功绑定 15（串行 12 + 低频 3），全部归属 `verified`；低频成功 3 次均为 `accessible`；总页面探测 15 次（`webStepAttempts=15`）；总请求尝试 60 次。
- **8 次 `target_blocked` 原因核实（脱敏）**：运行到约 09:37Z 后，容器内系统 DNS 将节点服务器域名解析为 `198.18.0.0/15`（benchmarking 保留地址段；常见于本机代理/fake-IP DNS 接管），产品出站目标校验按设计对非公网地址拒绝（`OutboundValidationError: blocked:benchmarking`），因此在绑定前失败关闭、未发起任何外连。该现象与宿主机网络/DNS 环境有关，本次未修改宿主 DNS/代理配置；同时也表明产品对真实环境中的非公网解析按设计 fail-closed。由于 DNS 后续持续返回保留段，低频持续运行仅完成前 3 个分钟级成功点，**未形成完整的 10 分钟连续成功真实探测，真实长时间负载仍未验证**。
- 旁路内核：Mihomo v1.19.34 独立回环监听器 + 回环 DNS 守卫 + `MATCH,REJECT`；每次成功探测后绑定释放成功。

## 7. 真实 Gemini 反例与出口漂移观察

- **真实反例：未遇到 / 未验证。** 本次 15 次实际真实 Gemini 页面探测（未登录、不提交问题）中：14 次 `accessible`，1 次 `unknown:unrecognized_question_ui`（HTTP 200；非受限/验证码/登录拦截）；**未观察到真实地区受限页、验证码、登录拦截或疑似风控页面，因此真实反例未被验证**，不得将可访问页面视为反例已验证。
- **出口漂移事实**：本次观测到真实节点出口漂移——N5 在串行两轮中均为出口前 `E5`→出口后 `E6`（2 次前后不一致）；N3 在低频第 3 次为 `E8→E3`；总计 before/after 不一致 3 次。漂移期间页面仍判 `accessible`、归属 `verified`（无跨节点串用）。
- **产品判定**：因首版协议兼容表不含 anytls，产品任务流水线未对这些节点执行真实 Gemini 判定，因此“漂移时的产品判定（如排名资格 `egress_changed`）”**未通过产品链路验证**；仅旁路组件基线观测到上述判定与漂移事实。

## 8. 其它真实条件评估

| 项 | 本次状态 | 说明 / 所需条件 |
| --- | --- | --- |
| 第 04 组真实第三方订阅源过期/403 | **未验证** | 本次订阅源为本地临时 HTTPS 侧车（仅返回 200），无法代表真实第三方订阅服务端在过期、403、限流等行为；需在获准环境使用真实订阅服务端复测 |
| 第 06 组真实宿主机断电/磁盘写满 | **未验证** | 当前为 macOS/OrbStack 容器环境，未操作真实宿主机断电/写满；需在测试主机做断电/写满恢复演练并保留日志与卷快照 |
| 第 13 组真实长时间负载 | **未验证（仅完成有界低频前 3 个成功点）** | 计划 10 分钟 11 次低频真实探测，实际前 3 次成功、后 8 次因宿主 DNS 返回 benchmarking 保留段被产品 fail-closed；未做高并发/数小时持续压测；需在 DNS 稳定解析为公网地址的环境复测 |
| 第 13 组 / R-01 真实 amd64 原生硬件 | **未验证** | 本机 macOS arm64 / OrbStack 为 linux/arm64 原生；可用的 ARM64 测试主机无法验证原生 amd64；本次未使用 QEMU 模拟冒充原生，需真实 amd64 主机 |
| 第 12 组设备缓存（真实线路） | **未验证** | 本次未操作任何真实客户端配置/缓存；第 12 组真机结论仍基于受控 fixtures 与纯 HTTP 测试台 |
| 第 02 组产品链路真实 Gemini 判定 | **未验证（阻塞）** | 需维护者决定扩展产品协议/订阅解析兼容性，或提供使用首版兼容协议（ss/vmess/trojan/vless 等）的真实 provider 复验 |

## 9. 限制与未验证项汇总

1. 原始真实 provider 文件为 39 条 anytls，`port` 为字符串且前 4 条连接身份重复；产品链路依次因 `incomplete_node(port)`、`duplicate_node_identity` 整源拒收；端口整数化+去重诊断副本（36 条）仍全部 `protocol_incompatible` 静态跳过。本次未修改产品逻辑。
2. 产品链路未执行真实 Gemini 判定、真实出口归属、真实节点排名与真实节点发布；空结果发布与空导出正常，但不能替代真实线路验收。
3. 旁路组件基线仅覆盖 6/39 个节点、单一 provider、单一协议（anytls）；结果不代表其余节点或其它协议。
4. 真实 Gemini 反例（受限/验证码/登录拦截）未遇到、未验证；真实出口漂移仅记录事实，未验证产品链路判定。
5. 真实长时间高负载、真实第三方订阅服务端过期/403、真实宿主机断电/磁盘写满、真实 amd64 原生硬件（R-01）、真实屏幕阅读器/字体放大（R-02）均未验证。
6. 旁路组件基线使用产品探测组件但绕过首版协议兼容表，且内存规范化了端口类型；不等同产品端到端行为。

## 10. 脱敏审计与清理确认（`record.json.leakAudit` / `.cleanup`）

- 敏感值审计：检查 44 个 provider 敏感值（节点名、服务器、密码、SNI 等）及本次管理员密码；记录、应用日志、侧车日志、旁路输出均 0 命中；旁路输出 `rawExitIpLeaks=0`、`providerSecretLeaks=0`；记录中本机绝对路径命中 0；订阅路径令牌在 `record.json` 与操作日志中均替换为 `[REDACTED]`。
- 清理核对：应用容器、侧车容器、命名卷、隔离网络、临时镜像（`imageRemoved=true`）、测试证书临时目录均已删除；宿主机未写入任何真实节点临时文件（节点内容仅存在于内存与验证容器内 `0600` 临时文件，容器删除后清除）；未修改真实 provider 文件、真实订阅、Clash 配置、系统代理或既有数据卷。
- 脚本检查：`record.json.checks` 20/20 通过（含产品链路 14 项、旁路基线 4 项、泄漏审计与清理 2 项）。

## 11. 复跑方式

```sh
# 只读 provider 文件由环境变量提供；不写入仓库或记录
PROXYHUB_REAL_PROVIDER_FILE=<本机只读真实 provider 文件> \
  uv run apps/server/verification/real-line/run.py --offline-build

# 仅产品链路（0 次真实 Gemini 页面探测）；或复用已有镜像
PROXYHUB_REAL_PROVIDER_FILE=<...> \
  uv run apps/server/verification/real-line/run.py --offline-build --skip-direct --serial-rounds 0 --long-run-seconds 0

# 使用现有镜像（不构建）
PROXYHUB_REAL_PROVIDER_FILE=<...> \
  uv run apps/server/verification/real-line/run.py --no-build --image <镜像标签>
```

复跑注意：若宿主机 DNS 将真实节点域名解析到 `198.18.0.0/15` 等保留段，产品出站目标校验会按设计返回 `target_blocked`（本次低频阶段已观察到）；需在 DNS 正常解析为公网地址的环境复测恢复完整低频持续运行。
