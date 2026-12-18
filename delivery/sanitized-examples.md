# ProxyHub V1 脱敏示例索引与检查

更新日期：2026-12-18

本仓库的示例、fixtures 与验证记录全部为合成/脱敏内容，用于自托管部署演示、自动化测试与验收复核；**不包含真实订阅地址、真实节点凭据、真实管理员密码或真实设备配置**。不要在示例文件里填入真实凭据。

## 1. 凭据与数据策略

- 域名使用保留域：`*.invalid`、`example.com` / `*.example`、`*.test`（受控验证网络使用 `*.mock.test`）。
- IP 使用文档/保留地址：RFC 5737（`192.0.2.0/24`、`198.51.100.0/24`、`203.0.113.0/24`）、RFC 3849 IPv6 文档前缀（`2001:db8::/32`）、RFC 2544 基准地址；受控实验标签地址仅出现在明确标注的隔离验证记录中。
- 密码、令牌、UUID、分享链接凭据均为虚构占位值（如 `fixture-*`、`not-real`）。
- 公开仓库中的验证记录/截图/日志来自隔离实例、模拟/受控网络及受控测试台真机验证（脱敏 fixtures）：订阅路径令牌替换为 `[REDACTED]`，不保存管理员密码、会话 Cookie、节点凭据或真实订阅地址；应用与反向代理日志不记录令牌。B-02 真实线路记录（`apps/server/verification/real-line/record.json`）仅使用脱敏编号 `N1–N6` 与内存出口标签 `E1–E8`/`D1`，不包含节点名称、服务器、端口、密码、SNI、真实出口 IP、真实订阅 URL 或本机绝对路径；脚本结束前对记录/日志/输出做了敏感值泄漏审计（0 命中）。
- 应用运行数据默认写入数据卷 `/data`（不随仓库提交）；`.gitignore` 排除 `node_modules/`、`dist/`、`data/`、`*.log` 等。

## 2. 示例文件与用途

### 2.1 部署与容器示例

| 文件 | 用途 |
| --- | --- |
| [`docker/compose.example.yml`](../docker/compose.example.yml) | 单容器 Compose 示例：默认 HTTP 直接部署（发布 `8080:8080`、访问基址与数据卷 `/data`；注释含内置 TLS 挂载证书与外部反向代理两种可选 HTTPS 方式）、内存限制与安全选项 |
| [`docker/nginx-proxy.conf.example`](../docker/nginx-proxy.conf.example) | 可选 HTTPS 反向代理参考配置（默认 HTTP 部署不需要）：日志脱敏 `/sub/` 令牌、禁用代理缓存、仅转发应用端口 |
| [`docker/Dockerfile`](../docker/Dockerfile) | 固定版本/摘要的单容器多阶段构建（Node 应用 + Mihomo + Playwright 无头 Chromium） |
| [`docker/mihomo-selfcheck.yaml.template`](../docker/mihomo-selfcheck.yaml.template) | 容器运行环境自检专用最小 Mihomo 配置模板（回环绑定、占位节点、`MATCH,REJECT`、密钥占位符） |
| [`docker/test_page.html`](../docker/test_page.html) | 自检用本地测试页（`contenteditable` 输入框、无外部资源） |
| [`docker/admin-password.sh`](../docker/admin-password.sh)、[`docker/recovery.sh`](../docker/recovery.sh) | 宿主机 Docker 交互入口：管理员初始化/重置与旧备份隔离恢复 |

### 2.2 客户端节点格式样例（`apps/server/samples/nodes/`）

由 `apps/server/src/nodes/` 转换函数生成并由 `nodes.test.ts` 比对，修改转换逻辑后需同步更新：

| 文件 | 用途 |
| --- | --- |
| [`input-proxies.json`](../apps/server/samples/nodes/input-proxies.json) | 6 个虚构候选节点输入（4 Shadowsocks、1 VMess、1 不兼容 Hysteria2） |
| [`clash-provider.yaml`](../apps/server/samples/nodes/clash-provider.yaml) | Clash Provider 全量输出（5 个可排名节点，含同名短后缀与 `v2ray-plugin`） |
| [`qx-server-remote.snippet`](../apps/server/samples/nodes/qx-server-remote.snippet) | QX Server Remote 全量输出（5 行，含协议/参数映射） |
| [`shadowrocket-single-node.txt`](../apps/server/samples/nodes/shadowrocket-single-node.txt) | Shadowrocket 单节点分享链接明文（`ss://`） |
| [`shadowrocket-single-node-subscription.txt`](../apps/server/samples/nodes/shadowrocket-single-node-subscription.txt) | 小火箭单节点订阅响应体（上述链接的 Base64） |
| [`shadowrocket-qr-payload.txt`](../apps/server/samples/nodes/shadowrocket-qr-payload.txt) | 二维码导入数据（与单节点分享链接相同，示例用途） |
| [`shadowrocket-availability.json`](../apps/server/samples/nodes/shadowrocket-availability.json) | 各输入节点的小火箭可用性与禁用原因、排名资格对照 |
| [`README.md`](../apps/server/samples/nodes/README.md) | 样例说明与校验方式 |

### 2.3 测试 fixtures（`fixtures/`）

| 路径 | 用途 |
| --- | --- |
| [`fixtures/README.md`](../fixtures/README.md)、[`manifest.json`](../fixtures/manifest.json) | 凭据策略、目录说明与全部 fixture 的大小/SHA-256/BOM/换行清单 |
| [`fixtures/acceptance/`](../fixtures/acceptance/README.md) | 13 组验收用例（`cases.json`）、预期对照表（`results-table.md`）、环境声明（`environments.md`）、记录模板 |
| [`fixtures/datasets/`](../fixtures/datasets/) | 排名 8→7、草图 246/154/58、两轮排名互换、200 条缓存、发布一致性、去重 A→B→A、Gemini 判定矩阵、延迟预筛、协议兼容、长 IPv6、规模与 UI 状态等数据集 |
| [`fixtures/sources/subscriptions/`](../fixtures/sources/subscriptions/)、[`fixtures/sources/responses/`](../fixtures/sources/responses/) | 脱敏 Clash 订阅清单（正常/故障/多源/发布/草图来源/长 IPv6）与故障响应（空/损坏/不完整/403/坏压缩） |
| [`fixtures/templates/clash/`](../fixtures/templates/clash/)、[`fixtures/templates/qx/`](../fixtures/templates/qx/)、[`fixtures/templates/index.json`](../fixtures/templates/index.json) | Clash/QX 模板样例与索引：单项/多项、BOM+CRLF 保真、`path` 显式/重复/省略、拒绝保存样例、精确替换 `byte_span` |
| [`fixtures/pages/`](../fixtures/pages/) | 自包含 Gemini 页面样例（可访问/地区变化/功能标记/明确受限/遮挡输入/验证码/登录拦截/空白/静态标题/未渲染/无法判明） |
| [`fixtures/mock/`](../fixtures/mock/) | 模拟服务路由声明（来源/页面/故障） |
| [`fixtures/tools/`](../fixtures/tools/) | 确定性构建与校验脚本（`build_fixtures.py`、`validate_fixtures.py`） |

### 2.4 验证记录与脱敏样例

| 路径 | 内容与脱敏方式 |
| --- | --- |
| `apps/server/verification/pipeline/RECORD.md` + `record.json` | PH19 受控本地模拟探测链路；采样仅保留出口标签 E1–E4，不含节点名/服务器/凭据/原始 IP |
| `apps/server/verification/probe-isolation/RECORD.md` + `record.json` | PH11 隔离与归属实测；实验私网地址仅用于受控网络文档 |
| `apps/server/verification/e2e/RECORD.md` + `record.json` | PH23 单容器端到端；全部 `/sub/<类型>/<令牌>` 在写盘前递归替换为 `[REDACTED]` |
| `apps/server/verification/faults/RECORD.md` + `record.json` | PH25 故障验收；令牌以短编号 + SHA-256 前 12 位指纹表示，无明文；原始记录泄露审计 0 命中 |
| `apps/server/verification/devices/RECORD.md` + `record.json` | PH26 设备服务端准备；令牌/凭据/内部 ID 脱敏，真机 0 项 |
| `apps/server/verification/devices/REAL-CLIENT-RECORD.md` | 第 12 组真机验证记录（2026-12-17）；订阅地址/令牌全部以 `[REDACTED]` 或占位省略，缓存路径仅写 `~` 相对路径与 MD5 示例，无本机绝对路径/真实凭据；无脱敏截图（主人口头确认），Quantumult X / Shadowrocket 版本未记录；真机测试使用受控 fixtures + 纯 HTTP 测试台 |
| `apps/server/verification/load/RECORD.md` + `records/*.json` | PH27 压测；合成节点/模拟网络，记录中无真实管理员密码/订阅/节点 |
| `apps/server/verification/regression/RECORD.md` + `record.json` + `screenshots/*.png` | PH28 浏览器回归与 28 张隔离实例/草图截图（无真实设备、无真实线路） |
| `apps/server/verification/delivery/RECORD.md` + `record.json` | PH29 干净环境 Docker 生命周期复验；记录中链接为 `[REDACTED]`，可信记录文件仅保留摘要/计数不落盘敏感内容 |
| `apps/server/verification/real-line/RECORD.md` + `record.json` | B-02 真实线路有界验证（2026-12-17，首次阻塞记录见 git 历史与 `RECORD.md` 历史章节；`record.json` 为 AnyTLS/字符串端口/重复身份修复后的复测记录）；产品链路仅保留脱敏聚合（节点数、判定分布/原因、地区计数与延迟统计、导出校验布尔值与字段名、泄漏审计），旁路低频补充观测仅使用 `N1–N6`/出口标签 `E1–E8`/`D1`、地区码、判定、耗时与请求 ID/计数；无节点名称/服务器/端口/密码/SNI/真实出口 IP/DNS 地址/真实订阅 URL/本机绝对路径；临时容器内 provider 副本 `0600` 随容器删除；泄漏审计 0 命中 |
| `docker/RECORDS.md` + `docker/records/*.json` | PH03 容器运行环境自检；仅本地测试页/占位节点，无真实凭据 |

## 3. 检查与验证结果

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| Fixture 结构/预期/字节范围/页面/虚构凭据 | `uv run fixtures/tools/validate_fixtures.py` | **7290 项检查全部通过** |
| 仓库公开内容与敏感信息扫描 | `pnpm check:public`（`scripts/check-public-content.mjs`） | 扫描全部已跟踪文本文件：未发现本机绝对路径、非保留域邮箱、私钥标记、疑似云平台令牌、凭据文件或未脱敏订阅令牌；第三方声明版本与 `docker/Dockerfile` 一致，`licenses/` 许可证文件摘要/标记及镜像许可标签校验通过（逐字保留的上游许可证全文仅跳过邮箱规则） |
| PH25 故障记录泄露审计 | `node apps/server/verification/faults/run.ts` | `rawRecordLeakCount=0`、`passed=true`；收集日志中密码/会话/令牌 0 泄露，`[REDACTED]` 脱敏 |
| PH23 容器端到端日志审计 | `uv run apps/server/verification/e2e/run.py` | 代理与应用日志均不含签发令牌/查询令牌，存在 `[REDACTED]`，敏感响应禁缓存 |
| PH29 干净环境容器复验 | `uv run apps/server/verification/delivery/run.py` | 日志不含密码/令牌；恢复路径新旧凭据与地址状态符合预期；记录已脱敏（36/36 通过） |
| B-02 真实线路泄漏审计 | `PROXYHUB_REAL_PROVIDER_FILE=<只读文件> uv run apps/server/verification/real-line/run.py --offline-build` | 检查 44 个 provider 敏感值与管理密码：记录/应用日志/侧车日志/旁路输出 0 命中；原始出口 IP 泄漏 0；绝对路径 0；订阅令牌均为 `[REDACTED]` |

## 4. 校验与重建

```sh
# 校验 fixtures（当前样例基线）
uv run fixtures/tools/validate_fixtures.py
# 额外校验 2,000 节点与 10,000 行合成生成器
uv run fixtures/tools/validate_fixtures.py --with-scale

# 修改模板/页面/数据集后确定性重建派生样例与 manifest.json
uv run fixtures/tools/build_fixtures.py

# 修改节点转换逻辑后同步样例并校验
node --test apps/server/test/nodes.test.ts

# 公开内容与第三方声明检查
pnpm check:public
```

注意：不要把真实订阅、真实节点凭据、管理员密码、会话 Cookie、`export-trust` 导出的可信状态文件或真实设备配置复制进 `fixtures/`、验证记录或仓库其他目录。
