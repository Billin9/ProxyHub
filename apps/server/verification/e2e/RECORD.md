# PH23 首轮联调验证记录（单容器 + 受控网络）

- 验证入口：`uv run apps/server/verification/e2e/run.py --output record.json`
- 原始记录：`apps/server/verification/e2e/record.json`（脱敏；写盘前递归替换全部订阅令牌与查询令牌）
- 验证时间：2026-12-17 04:02（Asia/Shanghai，UTC 2026-12-16T20:02Z）
- 基线：已 rebase 到含 PH24 旧备份隔离恢复的 master（`9a28b88`），数据库 schema v5（含 `recovery_state` 隔离表）
- 结论：**受控环境 49/49 项检查通过**（镜像构建 + 空数据卷初始化 + 真实页面流程 + API 契约核对 + 真实 Mihomo/无头 Chromium 探测 + 分发与安全边界 + PH24 恢复入口/隔离守卫集成）。

## 1. 证据分类（请勿混用）

| 分类 | 本次内容 | 说明 |
| --- | --- | --- |
| 模拟环境 | 受控 HTTPS 反向代理、受控 HTTPS 订阅源、出口 GeoIP 服务、模拟 Gemini 页面（`fixtures/pages/accessible.html`、`restricted.html`）；可信基址证书由测试 CA 签发 | 由 `mock-network.mjs` 提供，仅测试使用 |
| 受控出口 | 5 个 Shadowsocks（aes-128-gcm）节点：3 个 JP、1 个 SG、1 个受限；`A 东京` 与 `B 共享` 共享出口 `203.0.113.10`；延迟通过受控延迟目标区分 | 使用 RFC 5737 文档地址；由真实 Mihomo 经每节点独立监听器接入 |
| 真实线路 | **未验证** | 本次未使用真实第三方代理节点、真实 Gemini 页面或真实设备 |
| 设备 | **未验证** | Clash / Quantumult X / Shadowrocket 真机导入与缓存行为待第 12 组或后续任务执行 |
| 单容器内真实组件 | Node.js v24.24.0 应用、Mihomo v1.19.34 子进程、Playwright 1.66.0 + Chrome Headless Shell 160.0.8195.19、SQLite 数据卷、真实 HTTPS 代理链路 | 在 `linux/arm64` Docker 镜像中实际运行 |

## 2. 环境与版本（`record.json.versions` / `.image`）

| 项 | 值 |
| --- | --- |
| 分支 / HEAD | `Billin9/ph23-integration`（记录生成自 `141be13`，见 `record.json` 的 `branch`/`head`） |
| 宿主机 | macOS 27.0.1 arm64，Docker 29.8.2（OrbStack Linux arm64 引擎） |
| 镜像 | `proxyhub/app:e2e-88322`，ID `sha256:66c1eff2...`，未压缩 859.6 MiB，仅 `EXPOSE 8080/tcp` |
| 镜像内容 | Node 24.24.0、Mihomo v1.19.34、Playwright 1.66.0、`chromium_headless_shell-1259`（Google Chrome for Testing 160.0.8195.19）、应用 `/app`（含 `admin-cli.js` 与 `recovery-cli.js`）、数据卷 `/data`、SQLite schema v5、非 root 用户 `proxyhub`（uid 10001） |
| 受控网络 | `mock-network.mjs`（Node 标准库）：HTTPS 8443（`hub.mock.test` 反向代理、`sources.mock.test` 订阅、`geoip.mock.test` GeoIP）、5 个 Shadowsocks 监听端口 24001–24005、每节点出口/页面/延迟目标 |

受控网络与测试证书只存在于隔离测试容器；应用容器不向宿主机发布端口，仅通过测试反向代理以 `https://hub.mock.test:<动态端口>` 访问，`PROXYHUB_PUBLIC_BASE_URL` 与该 HTTPS 基址一致。

## 3. 覆盖与结果摘要（`record.json.checks` 共 49 项）

| 完成标准 | 检查项（节选） | 实际结果 |
| --- | --- | --- |
| 空数据卷初始化管理员 | `admin.uninitialized` / `admin.init` / `admin.anonymous_after_init` | 未初始化状态确认；`docker/admin-password.sh init` 交互输入两次密码成功，输出不含密码；初始化后登录前为 anonymous |
| 从页面添加两份受控订阅 | `ui.full_flow`、`sources.count`、`sources.cache_counts`、`sources.sync_and_task` | Playwright 通过真实 HTTPS 页面登录并添加「主线路」（3 节点）与「备用线路」（2 节点）；列表显示已同步与节点数 |
| 跟踪拉取、缓存、逐节点检测 | `probe.source_fetches`、`probe.node_isolation_counts` | 添加与全量刷新各拉取一次（每源共 2 次）；5 个节点均经独立 Mihomo 节点绑定完成出口前/浏览器/出口后/延迟探测（每节点 8 条 SS 连接、4 次出口、2 次页面、2 次延迟） |
| 去重排名与首版发布 | `home.state_and_stats`、`home.ranking` | 全量一轮：5 检测、4 可访问、1 受限、3 排名出口、1 出口重复；JP：`B 共享`→`A 大阪`（`A 东京` 因共享出口延迟更高落选，JP 拒绝原因：受限 1、出口重复 1）；SG：`B 新加坡` |
| 来源版本、任务范围与时间；关闭重开可查 | `tasks.full_round`、`tasks.time_fields`、`tasks.reopen_same`、`tasks.source_reopen.*`、`ui.full_flow` 步骤 3 | 来源 `listVersion` 与任务 `sourceSnapshots` 一致（全量刷新后为 2）；任务 scope=`full`、trigger=`manual_full`、status=`completed`、endReason=`normal`，请求/开始/完成时间齐全；页面与 API 重开均返回同一任务状态 |
| 快捷地址 | `links.quick.*`、`links.revoke*` | Clash 上限 1 返回 2 节点、上限 5 返回 3 节点；1→5→1 复用原地址与短编号；省略上限使用首页上限 10；QX 独立返回 2 行；撤销后旧地址 404 且不缓存，重新复制生成新令牌与短编号 |
| 命名配置与专属节点刷新 | `configs.template_preview`、`configs.idempotent`、`configs.independent`、`configs.provider_limits`、`configs.byte_fidelity`、`configs.query_params_ignored` | 同模板创建上限 1 与 5 两份配置：标识、短编号、完整配置地址、专属节点地址均独立；首页上限 10 时专属节点仍分别返回 2 与 3 个；完整配置与模板逐字一致，仅替换选中 URL；查询参数不能改变上限；相同幂等键重放不新增记录 |
| 小火箭链接与二维码 | `shadowrocket.link_qr`、`shadowrocket.reuse`、`ui.full_flow` 步骤 8 | 单节点链接复用；二维码内容与 `/sub/rocket/<token>` 解码后的分享链接一致；页面二维码可见 |
| 复制和订阅读取不新增探测 | `probe.no_extra_on_reads`、`probe.no_extra_tasks` | 快捷复制、配置创建/读取、专属节点刷新、小火箭签发/读取、撤销与首页上限调整前后，拉取/SS/出口/页面/延迟/GeoIP 计数与任务轮次完全不变 |
| 可信 HTTPS 基址与真实响应 | `security.trusted_https`、`security.sensitive_headers`、`security.tokens_present` | 使用测试 CA 严格校验证书链与 `hub.mock.test` 主机名；全部生成地址以该 HTTPS 基址开头；敏感订阅响应带 `Cache-Control: no-store`、`Pragma: no-cache`、`X-Content-Type-Options: nosniff`，代理返回 `x-proxy-cache: BYPASS` |
| 反向代理与应用不记录令牌、不缓存敏感响应 | `security.logs_no_tokens`、`security.sensitive_headers`、`mockNetworkStats.proxyLogContainsRawToken=false` | 代理访问日志与应用日志（262 行）均不含任何签发令牌或测试查询令牌；均存在 `[REDACTED]` 脱敏标记；参考反向代理配置见 `docker/nginx-proxy.conf.example` |
| 仅暴露应用服务 | `exposure.image_ports`、`exposure.app_host_ports`、`exposure.listeners` | 镜像仅声明 `8080/tcp`；应用容器未向宿主机发布端口；容器内非回环监听仅 `0.0.0.0:8080`；Mihomo 控制端口仅 `127.0.0.1`，从受控网络侧访问被拒绝 |
| PH24 恢复入口与隔离守卫集成 | `recovery.image_paths`、`recovery.wrapper_status`、`recovery.wrapper_export_trust`、`recovery.volume_isolation_guard`、`recovery.env_isolation_startup` | 镜像保留 `/app/apps/server/dist/admin-cli.js` 与 `recovery-cli.js`；宿主机 `docker/recovery.sh status` 读取数据卷正常、`export-trust` 导出 0600 可信状态记录（仅核对结构，不落记录）；`isolate` 后 `/api/health`、`/` 与订阅地址均返回 `503 RECOVERY_ISOLATED` 且带禁缓存头；`PROXYHUB_RECOVERY_ISOLATED=1` 启动时全部 HTTP 请求 503 且未启动 Mihomo 探测内核 |
| 可复建镜像 | `docker buildx build ...`（`record.json.build`） | 多阶段固定 Node/Python/Mihomo 基础镜像 digest 与 Playwright 版本，使用 `pnpm-lock.yaml` 冻结安装；产物为 `docker/Dockerfile` |

完整逐项 expected/actual、脱敏操作日志（`operationLog`）与 UI 流程步骤见 `record.json`；记录中所有 `/sub/<类型>/<令牌>` 已替换为 `[REDACTED]`，不含管理员密码、Cookie 或节点凭据。

## 4. 复跑方式（供 PH25–PH28 复用基线）

```sh
# 构建镜像并在全新隔离容器/数据卷/受控网络上执行完整验证（约 15–30 秒，含缓存构建）
uv run apps/server/verification/e2e/run.py --output record.json

# 复用已构建镜像
uv run apps/server/verification/e2e/run.py --no-build --image proxyhub/app:e2e-88322 --output record.json

# 仅更新页面流程或受控网络后可单独核对：
# 1) 应用镜像默认命令 app；2) 自检入口仍为 `selfcheck`；3) 受控网络脚本见 mock-network.mjs
```

复现要点：

1. 受控网络脚本依赖仓库 `fixtures/` 与临时生成的测试 CA/服务器证书（`openssl`），测试资源挂载为只读；测试结束后自动删除容器、网络、数据卷与临时目录。
2. 测试专用开关仅用于隔离环境：`PROXYHUB_ISOLATED_TEST_MODE=1`、`PROXYHUB_TEST_ALLOWED_ADDRESSES=<受控网络容器 IP>`、`PROXYHUB_TEST_IGNORE_CERT_ERRORS=1`、`NODE_EXTRA_CA_CERTS=/test-certs/ca.crt`；生产部署保持默认值（只允许公网地址、校验证书）。
3. 生产入口通过 `PROXYHUB_EGRESS_URL` / `PROXYHUB_LATENCY_URL` / `PROXYHUB_GEMINI_URL` / `PROXYHUB_GEOIP_URL_TEMPLATE` 指向获准环境核实的真实目标；PH25–28 复验真实线路时请沿用 `record.json` 的环境分类与 `versions`/`checks`/`operationLog` 结构，把真实线路与设备证据单独标注，不并入本记录。
4. 反向代理接入时使用 `docker/nginx-proxy.conf.example` 的脱敏日志与禁用缓存规则，并保持 `PROXYHUB_PUBLIC_BASE_URL` 与外部可信 HTTPS 基址一致。

## 5. 未覆盖与后续事项

- 真实第三方代理线路、真实 Gemini 页面（含受限/验证码/登录拦截反例）与真实设备客户端导入/缓存行为未在本次验证；需在获准环境补充。
- `linux/amd64` 原生运行（本次仅验证 `linux/arm64`）、200/2000 候选、1/10/100 份订阅与长时间负载/并发对照（浏览器并发 1/2/4）留待 PH27/PH28。
- PH24 交互式恢复（按可信记录还原/确认换发）的完整流程由 PH24 单元测试与 HTTP 测试覆盖（`pnpm check` 中包含）；本次镜像级 e2e 验证了恢复入口与隔离守卫，未执行交互式恢复；旧卷恢复与换发中断重启（PH26）待测。
- Mihomo 为 GPL-3.0；镜像未发布，发布前需维护者完成许可与分发合规核对。
