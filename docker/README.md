# ProxyHub 单容器运行环境（PH03）

本目录只维护**单个 Docker 容器的运行环境构建与自检入口**：在一个非特权容器内同时运行 Mihomo 与无头 Chromium（Playwright）。应用接入（管理页面、订阅服务、任务调度等）留给 PH23；当前自检模式使用一个仅监听 `0.0.0.0:8080` 的占位应用入口（`/__selfcheck/health`、`/__selfcheck/page`），用于核对网络暴露面与浏览器交互。

既有双容器 ARM 实验只作为背景参考，**不能替代**本次单容器验证；`records/` 下的记录全部来自本目录的单容器实现。

## 文件

| 文件 | 说明 |
| --- | --- |
| `Dockerfile` | 固定版本的精简镜像构建文件，构建上下文为本目录 |
| `entrypoint.sh` | 容器入口：默认 `selfcheck`，其他参数透传执行（便于调试） |
| `selfcheck.py` | 容器内自检与清理入口 |
| `mihomo-selfcheck.yaml.template` | 自检专用最小 Mihomo 配置模板（回环绑定、占位节点、`MATCH,REJECT`） |
| `test_page.html` | 浏览器自检用本地测试页（`contenteditable` 输入框，无外部资源） |
| `verify.py` | 宿主侧构建、运行、网络复核、优雅退出与记录脚本（仅标准库 + Docker CLI） |
| `records/linux-arm64.json` | arm64 原生运行原始记录 |
| `records/linux-amd64.json` | amd64 模拟运行原始记录 |
| `RECORDS.md` | arm64 / amd64 分项汇总与待测说明 |

## 固定版本与镜像内容

| 项目 | 固定值 |
| --- | --- |
| 基础镜像 | `python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64`（Python 3.12.16，Debian 12 bookworm） |
| Mihomo | `metacubex/mihomo:v1.19.34@sha256:4c2495d705f152897a58eac410350f243835fd01ce2fe44949a571faa824d532`，仅从多阶段复制静态二进制 `/mihomo` 到 `/usr/local/bin/mihomo` |
| Playwright 驱动 | `playwright==1.66.0`（Python wheel，含 bundled Node driver） |
| 无头浏览器 | 仅 `chromium_headless_shell-1259`（Chrome Headless Shell `160.0.8195.19`）；删除 Playwright 附带的 ffmpeg，不包含完整 Chromium、Firefox、WebKit |
| 运行库 | 仅 `libatomic1`、GLib/GTK 基础、NSS/NSPR、X11 常用库、`libgbm1`、`libxkbcommon0`、`libasound2`、`libatspi2.0-0`、`fontconfig`、`fonts-liberation` 等最小集合 |
| 运行用户 | 非 root 用户 `proxyhub`（uid/gid `10001`），容器默认无额外 capability |
| 对外端口 | 仅 `EXPOSE 8080`（应用入口占位；PH23 接入真实应用后沿用该端口） |
| Mihomo 控制接口 | 自检时 `127.0.0.1:19090`，密钥每次运行随机生成 256 bit（模板中仅占位符 `${CONTROLLER_SECRET}`，不写入镜像），运行时配置权限 `0600` |
| 探测监听器 | 自检时 `127.0.0.1:18101`（`listeners[].listen: 127.0.0.1`），指向不可达占位节点，规则 `MATCH,REJECT`，无 `DIRECT` |

注：基础镜像和 Mihomo 镜像按 digest 固定，Playwright/Chromium 按版本固定；Debian 运行库随 `bookworm` 仓库在构建时解析，未逐个锁定 apt 包版本。镜像体积为 `docker image inspect` 的未压缩大小（arm64 676.4 MiB，amd64 655.5 MiB）。

## 构建与自检命令

在仓库根目录执行（`docker/` 为构建上下文）：

```bash
# 构建（以 arm64 为例，amd64 改 --platform linux/amd64）
docker buildx build --load --platform linux/arm64 -f docker/Dockerfile -t proxyhub/container:local-arm64 docker/

# 直接运行容器内自检（默认命令即 selfcheck；只发布应用入口到宿主回环）
docker run --rm --platform linux/arm64 -p 127.0.0.1::8080 proxyhub/container:local-arm64 selfcheck

# 导出容器内报告
mkdir -p out && docker run --rm --platform linux/arm64 -p 127.0.0.1::8080 \
  -v "$PWD/out:/out" proxyhub/container:local-arm64 selfcheck --report /out/report.json
```

宿主侧端到端验证（构建 + 仅发布应用入口运行 + 宿主侧网络复核 + SIGTERM 清理 + JSON 记录）：

```bash
# arm64（本机 macOS arm64 + OrbStack：原生指令集运行）
python3 docker/verify.py --platform linux/arm64 --output docker/records/linux-arm64.json

# amd64（本机为模拟运行，不代表真实 amd64 原生性能）
python3 docker/verify.py --platform linux/amd64 --output docker/records/linux-amd64.json

# 只有构建环境、缺少运行环境时：只构建并标明待测项
python3 docker/verify.py --platform linux/amd64 --build-only --output docker/records/linux-amd64-build-only.json
```

`verify.py` 默认使用 `--memory-limit 1g` 运行容器、结束后移除测试容器与本地镜像；可加 `--keep-image` 保留镜像，或 `--memory-limit none` 取消限制。脚本也可通过 `uv run docker/verify.py ...` 运行（仅依赖 Python 标准库）。

## 自检覆盖内容

容器内 `selfcheck.py` 共 29 项检查，宿主侧 `verify.py` 共 14 项检查，覆盖：

1. **内核启动与隔离**：Mihomo `v1.19.34` 启动与 `/version` 就绪；控制接口无密钥/错误密钥返回 `401`、正确密钥返回 `200`；运行时随机密钥与 `0600` 配置权限；`/proc/net/tcp` 仅见 `127.0.0.1:19090`（控制接口）、`127.0.0.1:18101`（探测监听器）与 `0.0.0.0:8080`（应用入口占位）；配置含 `MATCH,REJECT` 且无 `DIRECT`；经探测监听器访问本地应用入口不会直连命中 `200`，Mihomo 日志无 error/fatal（占位节点拨号 warning 为预期）。
2. **无头浏览器**：Playwright `1.66.0`；实际启动进程为 `/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux-*/chrome-headless-shell`（Chrome `160.0.8195.19`）；`/ms-playwright` 仅含 `chromium_headless_shell-1259`；全新未登录上下文（cookies=0、localStorage=0）打开本地测试页，输入框可见且命中测试通过，真实点击聚焦，键入 `ProxyHub check 123` 并读取一致，`Ctrl+A` + `Backspace` 清空，未按回车/未提交（提交计数 0、事件为空、URL 不变），无外部请求。
3. **退出与清理**：浏览器与 Playwright 驱动进程退出、无残留；浏览器临时目录无残留；Mihomo 收到 SIGTERM 后退出（退出码 0）；应用入口/控制接口/探测监听器端口关闭；无残留进程；临时运行目录删除；宿主 `docker stop` 后容器退出码 0、`OOMKilled=false`，宿主映射端口关闭。
4. **网络暴露面**：镜像 `ExposedPorts` 仅 `8080/tcp`；容器映射仅 `127.0.0.1:<动态端口>->8080/tcp`；宿主可经映射端口访问应用入口健康检查 `200`；宿主回环与容器 IP 访问 `19090/18101` 均被拒绝（容器内绑定 `127.0.0.1` + 未发布端口）；容器内独立 `docker exec` 复核监听表与非 root 用户 `uid=10001`、控制接口无/错密钥 `401`。
5. **资源记录**：架构、内核与 Docker 版本、Mihomo/Playwright/Chromium/Python 版本、镜像未压缩体积、启动耗时分解、cgroup v2 内存峰值与 `oom_kill`、优雅停止耗时。

## 原生、模拟与只构建

- `native`：目标架构与宿主/Docker 引擎架构一致。当前 `linux/arm64` 记录在 macOS arm64 上的 OrbStack Linux arm64 引擎中执行，属于原生指令集运行，但仍是虚拟化 Linux 引擎，不是裸机 Linux。
- `emulated`：目标架构与 Docker 引擎架构不同。当前 `linux/amd64` 记录在 arm64 引擎上模拟执行，耗时与内存包含模拟开销，不代表真实 amd64 硬件表现；**真实 amd64 原生环境运行待测**。
- `build-only`：`verify.py --build-only` 只构建镜像并记录元数据，状态为 `built-only`，不视为运行验证通过；`notes.pending` 列出待运行项。本机已能模拟运行 amd64，因此两条运行记录均为实际运行结果，而非只构建。

## 与 PH23 的衔接约定

- **应用入口**：唯一对外端口 `8080`，应用监听 `0.0.0.0:8080`；自检的占位 HTTP 服务仅存在于 `selfcheck` 模式，PH23 应替换为真实应用入口并保留 `EXPOSE 8080`。
- **Mihomo**：二进制位于 `/usr/local/bin/mihomo`；控制接口只绑 `127.0.0.1` 且使用独立密钥（不要写死或复用应用令牌）；探测监听器通过 `listeners[].listen: 127.0.0.1` 绑定回环；保持 `MATCH,REJECT` 兜底，禁止直连回退。
- **浏览器**：Playwright 与 `chromium_headless_shell` 已装在镜像中，`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`；Chromium 需要 `--no-sandbox` 与 `--disable-dev-shm-usage`（无 `--shm-size` 也可运行）。
- **入口与用户**：`/opt/proxyhub/entrypoint.sh` 默认执行自检；PH23 可扩展为启动应用与 Mihomo 守护。容器以 `proxyhub`（uid/gid 10001）运行，挂载数据卷时需保证该用户可写。
- **旧备份恢复入口**：镜像需同时保留 `apps/server/dist/recovery-cli.js` 与 `docker/recovery.sh` 所需的路径（默认 `/app/apps/server/dist/recovery-cli.js`）；宿主机隔离恢复流程见下节与 `apps/server/src/recovery/README.md`。
- **环境变量**：`PROXYHUB_MIHOMO_VERSION=1.19.34`、`PROXYHUB_PLAYWRIGHT_VERSION=1.66.0` 供自检验证固定版本，升级时同步修改 Dockerfile 参数与自检预期。

## 管理密码初始化与重置（PH13 衔接）

PH13 提供管理 CLI `apps/server/dist/admin-cli.js` 与宿主机 Docker 交互入口 `admin-password.sh`。镜像接入真实应用后（PH23）需保留该 CLI 路径（默认 `PROXYHUB_APP_DIR=/app`，即 `/app/apps/server/dist/admin-cli.js`），并设置 `PROXYHUB_DATA_DIR=/data`：

```bash
# 启动容器后，在宿主机交互设置管理密码（已初始化时拒绝）
PROXYHUB_CONTAINER=proxyhub docker/admin-password.sh init

# 忘记密码：重置并清除全部管理会话（不改动订阅链接、模板、缓存）
PROXYHUB_CONTAINER=proxyhub docker/admin-password.sh reset
```

脚本在宿主机有终端时使用 `docker exec -it`，无终端（管道输入）时使用 `docker exec -i`，密码只在容器内终端交互输入，不经过宿主机参数或日志。也可在服务停止后挂载同一数据卷启动一次性容器执行 `node /app/apps/server/dist/admin-cli.js init|reset`。本地开发等价命令为 `pnpm admin init` / `pnpm admin reset`。

## 旧备份隔离恢复与链接换发（PH24 衔接）

PH24 提供宿主机 CLI `apps/server/dist/recovery-cli.js`（本地 `pnpm recovery`）与宿主机 Docker 交互入口 `docker/recovery.sh`：

```bash
# 在健康实例上导出外部可信状态记录到宿主机可信位置（权限 0600，含敏感信息）
PROXYHUB_CONTAINER=proxyhub docker/recovery.sh export-trust /secure/host/proxyhub-trusted-state.json

# 挂载历史备份卷后：先隔离服务（停止原服务、不发布端口），再显式进入隔离并确认首请求被拒绝
PROXYHUB_CONTAINER=proxyhub docker/recovery.sh isolate
PROXYHUB_CONTAINER=proxyhub docker/recovery.sh status

# 交互式恢复：可核实时按可信记录还原；无法核实时列明影响并要求确认后重设密码、清除会话、换发链接
PROXYHUB_CONTAINER=proxyhub docker/recovery.sh recover [--trusted-record /secure/host/proxyhub-trusted-state.json]
```

- 挂载旧卷前必须先停止原服务；也可在挂载旧卷后以 `PROXYHUB_RECOVERY_ISOLATED=1` 启动隔离容器，此时所有 HTTP 请求返回 `503 RECOVERY_ISOLATED`，直到完成恢复并移除该环境变量重启。
- 无终端或服务停止时，可挂载数据卷启动一次性容器执行 `node /app/apps/server/dist/recovery-cli.js isolate|recover|export-trust`；`recover` 交互提示与密码输入直接走容器终端。
- 完整步骤、可信记录格式、核对规则、影响范围与换发行为见 [`apps/server/src/recovery/README.md`](../apps/server/src/recovery/README.md)。镜像需保留 `apps/server/dist/recovery-cli.js`（默认 `/app/apps/server/dist/recovery-cli.js`）。

## 范围边界与未覆盖项

- 本任务只覆盖容器运行环境与自检；验收第 09、13 组中依赖真实节点/应用逻辑的部分（受控双出口交错探测、DNS 变化与双栈限制、策略丢失停止外连、并发 12/浏览器 2、并发 1/4 对比、30 秒超时、200/2000 候选与多订阅压测、长时间负载、真实 Gemini 受限/验证码/登录拦截负样本）留给 PH23 及后续任务。
- 浏览器自检仅验证本地测试页，未访问真实 Gemini；自检配置不含任何真实节点或凭据。
- 镜像未发布；Mihomo 为 GPL-3.0 许可（已核对上游 LICENSE），发布镜像前需由维护者按设计文档完成许可证与分发合规核对。
