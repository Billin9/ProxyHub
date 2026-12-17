# B-02 真实第三方线路与真实 Gemini 验证（有界、脱敏）

本目录提供可复跑的隔离验证脚本与一次实际运行记录（`record.json` / `RECORD.md`），用于
B-02 / R-01 中“真实第三方线路、真实 Gemini 页面、真实长时间负载”部分的证据收集。证据严格
分为两层，记录与文档不得混用：

1. **产品链路（`productChain`）**：在隔离的临时容器/网络/数据卷中启动真实 ProxyHub 镜像
   （Node 服务 + Mihomo `v1.19.34` + 无头 Chromium），把本机只读真实 provider YAML 通过
   临时本地 HTTPS 订阅侧车导入产品，配置 `PROXYHUB_GEMINI_URL=https://gemini.google.com/`，
   观察真实导入/解析、检测、发布、排名与导出链接。
2. **旁路组件基线（`directComponentBaseline`）**：首版产品协议兼容表不含 `anytls`，产品任务
   流水线会把真实 provider 节点全部静态判为 `protocol_incompatible`。为在不修改产品逻辑的
   前提下观测真实线路与真实 Gemini，脚本在验证容器内直接调用产品构建产物中的探测隔离
   （`MihomoProbeIsolator` / `probeNodeIsolated`）与 Gemini 浏览器探测组件，绕过协议兼容表
   绑定真实节点对象，完成串行探测与有界低频持续探测。**该基线不是产品任务/发布链路，不得
   用于勾选产品验收通过。**

## 安全与脱敏约定

- 只读使用真实 provider 文件（路径由 `--provider-file` 或 `PROXYHUB_REAL_PROVIDER_FILE`
  提供，不写入仓库、脚本或记录）；节点内容仅经内存与验证容器内 `0600` 临时文件传递，
  容器销毁后随之清除，不在宿主机生成节点临时文件。
- 记录只包含脱敏编号 `N1–N6`、出口标签 `E1–En` / `D1`（仅内存映射，不落盘原始 IP）、
  地区码、协议、判定、耗时与请求计数；不包含节点名称、服务器、端口、密码、SNI、订阅 URL
  或真实出口 IP。脚本结束前对记录、应用日志、侧车日志与旁路输出做敏感值扫描审计。
- 不登录任何 Google/Gemini 账号、不提交问题、不使用账号凭据；不修改主人的 Clash 配置、
  provider 文件、真实订阅、系统代理或既有数据卷。
- 真实 Gemini 页面探测次数有界（默认总预算上限 60 次；记录 `budget` 字段注明实际用量）。
- 临时容器、网络、卷、本次构建的临时镜像与测试证书目录在结束时清理并核对。

## 运行

前置：Docker CLI/引擎、`uv`、`openssl`、仓库根目录；真实节点只读文件由环境变量提供。
脚本为 PEP 723（依赖 `pyyaml`），默认从当前工作树构建临时镜像并在结束时删除：

```sh
PROXYHUB_REAL_PROVIDER_FILE=<本机只读真实 provider 文件> \
  uv run apps/server/verification/real-line/run.py
```

常用参数：

| 参数 | 说明 |
| --- | --- |
| `--provider-file PATH` | 真实 provider YAML（只读）；也可用环境变量 `PROXYHUB_REAL_PROVIDER_FILE` |
| `--image TAG` / `--no-build` | 复用已有应用镜像（默认基于当前工作树构建临时标签并清理） |
| `--platform` | 目标平台，默认 `linux/arm64`（macOS arm64 / OrbStack） |
| `--output PATH` | 脱敏记录路径，默认本目录 `record.json` |
| `--serial-rounds N` | 旁路串行基线轮数（默认 2，正反顺序交替） |
| `--long-run-seconds S` | 旁路低频持续运行秒数（默认 600；0 跳过） |
| `--long-run-interval S` | 低频轮转间隔秒数（默认 60） |
| `--max-gemini-pages N` | 真实 Gemini 页面探测总预算上限（默认 60） |
| `--skip-direct` | 只执行产品链路（0 次真实 Gemini 页面） |
| `--offline-build` | 构建临时镜像时去掉 `# syntax=` 指令以复用本机固定 digest 基础镜像（镜像仓库不可达时） |
| `--keep-image` | 保留本次构建的临时镜像（默认删除） |

执行流程（`run.py`）：

1. 只读解析真实 provider 文件，生成脱敏元数据；仅在内存构造两级诊断副本（端口字符串 →
   整数；连接身份去重），不修改原始文件。
2. 构建临时应用镜像，创建隔离网络、临时卷、测试 CA 与本地 HTTPS 侧车
   （`sidecar.mjs`：`hub.real.test` 管理 API 反向代理 + `sources.real.test` 临时订阅源）。
3. 启动真实应用容器，初始化管理员并登录；先导入原始 provider 文件（记录真实解析结果），
   如被产品拒收则依次通过诊断副本继续观察后续层（端口规范化 → 连接身份去重 → 协议兼容层）。
4. 触发全量检测任务，读取任务、首页快照、应用探测日志、Mihomo 运行时配置与快捷/配置/小火箭
   导出结果。
5. 在应用容器内以 `docker exec -i` 调用 `direct-probe.mjs`（stdin 传入 provider YAML，仅内存）：
   直连基线出口核对 → 启动产品探测隔离内核 → 6 节点串行基线（正反顺序）→ 10 分钟低频轮转
   （受总页面预算约束）。输出仅脱敏 JSON。
6. 收集版本、日志，执行敏感值泄漏审计；清理并核对全部临时资源；写入脱敏 `record.json`。

## 文件

| 文件 | 说明 |
| --- | --- |
| `run.py` | 验证入口（PEP 723；Docker 隔离编排、产品 API 流程、旁路基线调度、审计与清理） |
| `sidecar.mjs` | 本地 HTTPS 反向代理与临时订阅源侧车（不记录节点内容与令牌） |
| `direct-probe.mjs` | 容器内旁路组件基线（调用产品构建产物的探测隔离与 Gemini 浏览器探测组件；仅输出脱敏结果） |
| `record.json` | 本次正式运行的脱敏结构化记录 |
| `RECORD.md` | 人工可读记录：环境、执行步骤、逐项结果、限制与清理确认 |

## 结论边界（务必与记录一起引用）

- 产品链路与旁路组件基线分开记录；真实 Gemini 可访问页面不等于真实反例已验证；未遇到的
  受限页/验证码/登录拦截必须明确写为“未遇到/未验证”。
- 真实长时间负载、真实 `linux/amd64` 原生硬件（R-01）、真实宿主机断电/磁盘写满（第 06 组）
  与真实第三方订阅服务端过期/403 行为需单独环境与授权，不在本脚本能力内自动勾选。
