# ProxyHub 单容器应用镜像与自检入口（PH03 / PH23）

本目录维护 **ProxyHub 单容器应用镜像**：同一容器内运行管理页面与管理 API、订阅分发、任务调度、Mihomo 探测内核、无头 Chromium（Playwright）与安全订阅拉取。PH03 的运行环境自检仍以 `selfcheck` 子命令保留。

既有双容器 ARM 实验只作为背景参考，**不能替代**本次单容器验证；`records/` 下的记录全部来自本目录的单容器实现。

## 文件

| 文件 | 说明 |
| --- | --- |
| `Dockerfile` | 固定版本的多阶段应用构建文件（构建上下文为仓库根目录；`COPY` 根目录 `licenses/` 与项目 `LICENSE`/`NOTICE` 到镜像 `/licenses/`，并校验 Chromium `LICENSE.headless_shell`） |
| `entrypoint.sh` | 容器入口：默认 `app` 启动真实应用；`selfcheck` 运行 PH03 自检；其他命令透传 |
| `admin-password.sh` | 宿主机 Docker 交互入口：初始化/重置管理员密码（见 PH13 章节） |
| `recovery.sh` | 宿主机 Docker 交互入口：旧备份隔离、可信状态记录导出与确认换发（PH24） |
| `nginx-proxy.conf.example` | 可选 HTTPS 反向代理参考配置（默认 HTTP 部署不需要）：日志脱敏令牌、禁用代理缓存 |
| `compose.example.yml` | 单容器默认 HTTP 部署示例（发布 `8080:8080`、访问基址与数据卷；注释含内置 TLS 与外部反向代理两种可选 HTTPS 方式） |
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
| Mihomo | `metacubex/mihomo:v1.19.34@sha256:4c2495d705f152897a58eac410350f243835fd01ce2fe44949a571faa824d532`（上游 commit `0455d0d28c4526937380505153e65a843d8612e8`，GPL-3.0-only），仅从多阶段复制静态二进制 `/mihomo` 到 `/usr/local/bin/mihomo` |
| Node.js | `24.24.0`（从 `node:24-bookworm-slim` 构建阶段复制 `/usr/local/bin/node`，MIT） |
| Playwright 驱动 | `playwright==1.66.0`（Python wheel，含 bundled Node driver） |
| 无头浏览器 | 仅 `chromium_headless_shell-1259`（Chrome Headless Shell `160.0.8195.19`）；删除 Playwright 附带的 ffmpeg，不包含完整 Chromium、Firefox、WebKit |
| 运行库 | 仅 `libatomic1`、GLib/GTK 基础、NSS/NSPR、X11 常用库、`libgbm1`、`libxkbcommon0`、`libasound2`、`libatspi2.0-0`、`fontconfig`、`fonts-liberation` 等最小集合 |
| 运行用户 | 非 root 用户 `proxyhub`（uid/gid `10001`），容器默认无额外 capability |
| 对外端口 | 仅 `EXPOSE 8080`（真实应用入口，容器内 `PROXYHUB_PORT=8080`） |
| Mihomo 控制接口 | 自检时 `127.0.0.1:19090`，密钥每次运行随机生成 256 bit（模板中仅占位符 `${CONTROLLER_SECRET}`，不写入镜像），运行时配置权限 `0600` |
| 探测监听器 | 自检时 `127.0.0.1:18101`（`listeners[].listen: 127.0.0.1`），指向不可达占位节点，规则 `MATCH,REJECT`，无 `DIRECT` |
| 项目许可 | Apache-2.0（仓库根 `LICENSE`/`NOTICE`，镜像内 `/licenses/ProxyHub-LICENSE.txt`、`/licenses/ProxyHub-NOTICE.txt`） |

注：基础镜像和 Mihomo 镜像按 digest 固定，Playwright/Chromium 按版本固定；Debian 运行库随 `bookworm` 仓库在构建时解析，未逐个锁定 apt 包版本。`records/` 中 PH03 运行环境阶段未压缩镜像体积为 arm64 676.4 MiB、amd64 655.5 MiB；PH23 接入 Node 运行时与应用后的单容器镜像约 859.4 MiB（arm64，见 `apps/server/verification/e2e/RECORD.md`）。

## 构建、运行与自检命令

在仓库根目录执行（构建上下文为仓库根目录 `.`；`docker/` 仅存放 Dockerfile 与容器脚本）：

```bash
# 构建应用镜像（以 arm64 为例，amd64 改 --platform linux/amd64）
docker buildx build --load --platform linux/arm64 -f docker/Dockerfile -t proxyhub/app:local-arm64 .

# 运行真实应用（默认明文 HTTP；空数据卷；把访问基址改为实际访问地址）
docker volume create proxyhub-data
docker run -d --name proxyhub -p 8080:8080 \
  -e PROXYHUB_PUBLIC_BASE_URL=http://<主机或IP>:8080 \
  -v proxyhub-data:/data proxyhub/app:local-arm64

# 可选：内置 HTTPS（只读挂载 PEM 证书链与私钥，访问基址必须为 https://；证书需对 uid 10001 可读）
docker run -d --name proxyhub -p 8080:8080 \
  -e PROXYHUB_PUBLIC_BASE_URL=https://<主机或域名>:8080 \
  -e PROXYHUB_TLS_CERT_PATH=/certs/fullchain.pem \
  -e PROXYHUB_TLS_KEY_PATH=/certs/privkey.pem \
  -v "$PWD/certs:/certs:ro" \
  -v proxyhub-data:/data proxyhub/app:local-arm64

# 首次初始化管理员密码（宿主机交互；密码不回显、不经命令行参数）
PROXYHUB_CONTAINER=proxyhub docker/admin-password.sh init

# 健康检查
docker exec proxyhub node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>r.text()).then(console.log)"

# 仍可运行 PH03 运行环境自检（显式传入 selfcheck 子命令）
docker run --rm --platform linux/arm64 -p 127.0.0.1::8080 proxyhub/app:local-arm64 selfcheck
```

镜像布局：应用位于 `/app`（`/app/apps/server/dist/index.js`、`/app/apps/server/dist/admin-cli.js`、`/app/apps/server/dist/recovery-cli.js`、`/app/apps/web/dist` 与生产依赖 `/app/node_modules`），数据卷 `/data`，Mihomo 在 `/usr/local/bin/mihomo`，Playwright 无头 Chromium 在 `/ms-playwright`，项目许可证、第三方许可证与声明在 `/licenses/`（项目文件为 `ProxyHub-LICENSE.txt`、`ProxyHub-NOTICE.txt`），以非 root 用户 `proxyhub`（uid/gid 10001）运行。镜像默认明文 HTTP 监听 `8080`，不设置 `PROXYHUB_PUBLIC_BASE_URL` 与 TLS 路径；由部署者通过环境变量指定访问基址（默认 HTTP，可显式 `https://`），需要内置 HTTPS 时成对设置 `PROXYHUB_TLS_CERT_PATH`/`PROXYHUB_TLS_KEY_PATH` 并只读挂载 PEM 证书链/私钥（容器内路径需对 uid 10001 可读），或由外部反向代理终止 TLS。镜像健康检查会在设置了 TLS 路径变量时改用 `https` 探活 `127.0.0.1:8080/api/health`。恢复隔离可由 `PROXYHUB_RECOVERY_ISOLATED=1` 或宿主机 `docker/recovery.sh isolate` 触发。

安全提示：默认明文 HTTP 下管理密码、会话 Cookie 与订阅令牌明文传输，仅建议在受信任内网/私有网络/本机使用；公网或不可信网络请启用内置 HTTPS 或外部反向代理。

### 许可证与第三方声明

- 项目自身采用 **Apache-2.0** 许可（仓库根 [`LICENSE`](../LICENSE) 与 [`NOTICE`](../NOTICE)），Dockerfile 将其复制为镜像内 `/licenses/ProxyHub-LICENSE.txt` 与 `/licenses/ProxyHub-NOTICE.txt` 并设为 `0644`（`proxyhub` 用户可读）。
- 仓库根目录 [`licenses/`](../licenses/README.md) 由 Dockerfile 复制到镜像 `/licenses/`，包含 Mihomo GPL-3.0 全文与源码获取说明（`Mihomo-COPYING.txt`、`Mihomo-NOTICE.md`）、Node.js MIT 全文、Playwright Apache-2.0 全文、Python PSF-2.0 全文、Chromium Headless Shell 许可说明、Python/Debian 运行库说明与生产 JS 依赖逐包许可文本。Chromium 自带的 `LICENSE.headless_shell` 保留在 `/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux-<arch>/`。
- 镜像标签如实标注组件许可与项目许可：`org.opencontainers.image.licenses` 为组合表达式 `Apache-2.0 AND GPL-3.0-only AND MIT AND PSF-2.0 AND BSD-3-Clause`（项目自身与 Playwright 为 `Apache-2.0`，Mihomo 为 `GPL-3.0-only`，另含 Node.js、Python、Debian/Chromium 等第三方许可），`proxyhub.mihomo.license="GPL-3.0-only"`、`proxyhub.mihomo.commit` 固定上游 commit，`proxyhub.project.license="Apache-2.0"`，`proxyhub.third-party-notices="/licenses/README.md"`。**不得把整体镜像标为单一 MIT 或 Apache-2.0**；项目许可决策记录见 [`delivery/license-options.md`](../delivery/license-options.md)。
- 构建后可在宿主机核对：

```sh
docker image inspect proxyhub/app:local-arm64 --format '{{json .Config.Labels}}'
docker run --rm --entrypoint ls proxyhub/app:local-arm64 -la /licenses
docker run --rm --entrypoint sh proxyhub/app:local-arm64 -c \
  'find /ms-playwright -name LICENSE.headless_shell -ls; sha256sum /licenses/Mihomo-COPYING.txt /licenses/ProxyHub-LICENSE.txt /licenses/ProxyHub-NOTICE.txt'
```

- 正式对外分发前，维护者需确认 `licenses/Mihomo-NOTICE.md` 源码要约中的项目仓库 Issue 联系渠道并保存固定源码归档；上游官方 Mihomo 镜像的 `org.opencontainers.image.licenses` 误标为 `MIT` 且未附许可证文本，ProxyHub 已按上游源码 LICENSE/README 的 GPL-3.0 处理并记录，仍需与上游沟通修正。`pnpm check:public` 会持续核对项目 `LICENSE`/`NOTICE`、各 `package.json` 许可字段、许可证文件、版本/摘要与 Dockerfile 一致性。

### 应用入口与真实探测运行时环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PROXYHUB_HOST` / `PROXYHUB_PORT` | `0.0.0.0` / `8080`（镜像内） | 应用监听地址与端口；默认明文 HTTP，直接发布 8080 或仅由反向代理访问。 |
| `PROXYHUB_PUBLIC_BASE_URL` | 未设置 | 部署者指定的访问基址（`http://host:port` 或 `https://host`，可带路径前缀）。配置后管理写入只接受该 origin 且订阅链接使用该基址生成；默认 HTTP 部署建议显式设置为实际访问地址；启用内置 HTTPS 时若配置则必须为 `https://`；未配置时仍可启动与读取已有订阅，但签发/复制链接返回 `503 BASE_URL_REQUIRED`。 |
| `PROXYHUB_TLS_CERT_PATH` / `PROXYHUB_TLS_KEY_PATH` | 未设置 | 可选内置 HTTPS：两者同时设置时读取 PEM 证书链与私钥并以 HTTPS 监听（容器内需只读挂载并确保 `proxyhub` uid 10001 可读）；仅设置其一、文件不存在/不可读、PEM 格式或证书/私钥配对非法时启动失败，不回落 HTTP；两者均未设置时默认明文 HTTP。 |
| `PROXYHUB_SUBSCRIPTION_USER_AGENT` | `clash.meta/1.19.34` | 订阅源拉取请求专用 `User-Agent`（**仅用于订阅拉取**，不影响健康检查、探测等其它 HTTP 请求）。默认使用 Clash 兼容 UA：产品仅解析 Clash YAML，机场常按请求 UA 选择返回格式，自报其它 UA 可能返回 Base64 节点 URI 列表。未设置或仅空白时使用默认值；非空值 trim 后生效（可填 `ClashX/1.4.48` 等 Clash 兼容 UA）；仅允许可打印 ASCII 字符与空格，禁止 CR/LF 与控制字符、非 ASCII 字符，最长 256 字符；不要填入含换行的值，非法值启动失败（fail-closed，不静默回退）。 |
| `PROXYHUB_MIHOMO_BINARY` | `/usr/local/bin/mihomo` | Mihomo 可执行文件；探测内核在首个检测任务时惰性启动 |
| `PROXYHUB_EGRESS_URL` | `https://api.ipify.org?format=json` | 经节点查询出口 IP 的 HTTPS 接口（可返回 `exit_ip`/`probe_id`/`region_code` 等字段） |
| `PROXYHUB_LATENCY_URL` | `https://www.google.com/generate_204` | 统一延迟目标（Mihomo `/proxies/{name}/delay` 测量，毫秒用于排名） |
| `PROXYHUB_GEMINI_URL` | `https://gemini.google.com/` | 无头 Chromium 访问的 Gemini 提问界面地址 |
| `PROXYHUB_GEOIP_URL_TEMPLATE` | 未设置 | 出口 GeoIP 解析模板，必须含 `{ip}`；返回两位地区码或 JSON 地区字段；未设置时使用出口查询响应中的地区字段 |
| `PROXYHUB_MIHOMO_LOG_LEVEL` | `warning` | Mihomo 日志级别（仅输出脱敏日志） |
| `PROXYHUB_LIGHTWEIGHT_CONCURRENCY` / `PROXYHUB_BROWSER_CONCURRENCY` / `PROXYHUB_MAX_PAGES_PER_NODE` | `12` / `3` / `1` | 轻量并发与浏览器并发可调，同一节点仅允许 1 页 |
| `PROXYHUB_PAGE_TIMEOUT_MS` / `PROXYHUB_ITEM_TIMEOUT_MS` / `PROXYHUB_ROUND_TIMEOUT_MS` | `30000` / `60000` / `1800000` | 单页、单次有效探测与整轮截止，单位毫秒。排队只计入整轮 |
| `PROXYHUB_EGRESS_TIMEOUT_MS` / `PROXYHUB_LATENCY_TIMEOUT_MS` / `PROXYHUB_GEOIP_TIMEOUT_MS` | `8000` / `5000` / `3000` | 单次出口查询、Mihomo 延迟目标、GeoIP 查询超时，单位毫秒 |
| `PROXYHUB_PREFILTER_MAX_LATENCY_MS` | `1000` | Gemini 前先测节点延迟。仅有效延迟 ≤ 阈值的节点继续。预筛请求超时取阈值与延迟目标超时的较小值。设为 `0` 时恢复网页和出口复核之后测延迟。 |
| `PROXYHUB_UNKNOWN_RETRIES` | `1` | 暂时性未知最多复测一次，`0` 关闭，其他值启动报错 |
| `PROXYHUB_PROBE_IPV6` | 关闭 | 是否允许 Mihomo 解析/拨号 IPv6 |
| `PROXYHUB_TEST_ALLOWED_ADDRESSES` | 未设置 | **仅当 `PROXYHUB_ISOLATED_TEST_MODE=1` 时生效**：隔离验证环境精确放行受控实验地址；生产保持未设置 |

单项超时设得过短时自动提高到“页面 + 2 × 出口 + 延迟 + GeoIP + 6000 毫秒”，其中延迟仅计一次，开启预筛时按预筛请求超时计，GeoIP 至少预留 100 毫秒。复测重新申请独立绑定，仍受整轮截止与取消约束。整轮中断时沿用既有发布回退规则。

建议先用 2 GiB 上限和浏览器并发 3，监测容器 `memory.peak`、`memory.events` 和探测排队。如果峰值接近上限，先将 `PROXYHUB_BROWSER_CONCURRENCY` 降至 2。1 GiB 环境建议从并发 1 起测。依据与限制见[本地测量](../apps/server/verification/pipeline/PERF.md)。

**升级前备份完整数据卷。** 本版启动时自动将 SQLite 升至 v7，保留历史记录并允许持久化新的超阈值发布结果。旧程序会拒绝打开 v7 数据库，回退旧镜像需配套恢复升级前备份，并按旧卷隔离恢复流程核对撤销和凭据状态。

隔离验证使用 `apps/server/verification/e2e/run.py`（受控 HTTPS 订阅源/反向代理/Shadowsocks 出口/模拟 Gemini 页面），见 `apps/server/verification/e2e/RECORD.md`。该脚本使用测试专用开关 `PROXYHUB_ISOLATED_TEST_MODE=1`、`PROXYHUB_TEST_IGNORE_CERT_ERRORS=1` 与测试 CA，不得用于生产部署。

PH03 宿主侧自检记录脚本（仍可用于自检模式，构建上下文已更新为仓库根目录）：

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

## 与 PH23 的衔接约定（已接入）

- **应用入口**：唯一对外端口 `8080`，应用监听 `0.0.0.0:8080`；默认命令 `app` 启动真实应用，`selfcheck` 模式保留 PH03 自检占位服务。
- **Mihomo**：二进制位于 `/usr/local/bin/mihomo`；控制接口只绑 `127.0.0.1` 且使用独立密钥（不要写死或复用应用令牌）；探测监听器通过 `listeners[].listen: 127.0.0.1` 绑定回环；保持 `MATCH,REJECT` 兜底，禁止直连回退。
- **浏览器**：Playwright 与 `chromium_headless_shell` 已装在镜像中，`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`；Chromium 需要 `--no-sandbox` 与 `--disable-dev-shm-usage`（无 `--shm-size` 也可运行）。
- **入口与用户**：`/opt/proxyhub/entrypoint.sh` 默认执行 `node /app/apps/server/dist/index.js`；容器以 `proxyhub`（uid/gid 10001）运行，使用命名卷或确保挂载的数据卷对该用户可写。
- **旧备份恢复入口**：镜像同时保留 `apps/server/dist/recovery-cli.js` 与 `admin-cli.js`（默认位于 `/app/apps/server/dist/`）；宿主机使用 `docker/recovery.sh` 交互入口完成隔离、可信记录导出与恢复，流程见下节与 [`apps/server/src/recovery/README.md`](../apps/server/src/recovery/README.md)。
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

- PH23 已将前端、管理接口、调度、Mihomo、无头 Chromium 与分发服务接入同一镜像，并用受控网络完成端到端验证（见 `apps/server/verification/e2e/RECORD.md`）。
- PH27 已在受控网络与合成数据下完成单容器压测与资源上限验证（200/2,000 候选、1/10/100 份订阅、浏览器并发 1/2/4、慢源/超限/异常压缩、10,000 行渲染、早到通过与整轮中断），脚本与 arm64/amd64 记录见 [`apps/server/verification/load/RECORD.md`](../apps/server/verification/load/RECORD.md)。第 12 组真机客户端（ClashX Meta / Quantumult X / Shadowrocket）已通过受控 fixtures + 纯 HTTP 测试台验证，B-02 真实线路产品链路阻塞已修复并完成真实复测；真实 Gemini 反例、真实设备真实线路缓存、真实第三方订阅服务端过期/403、真实长时间负载、真实宿主机断电/写满与真实 amd64 原生硬件仍未验证，按 2026-12-18 维护者决定由私有部署体验中自行验证（保留未验证标注，详见 [`delivery/acceptance-matrix.md`](../delivery/acceptance-matrix.md)）。
- 浏览器自检仍只验证本地测试页；自检配置不含任何真实节点或凭据。
- 镜像未公开发布（当前私有仓库测试期，未打 tag、未发布公开镜像）；项目自身采用 Apache-2.0 许可（根 `LICENSE`/`NOTICE`）；Mihomo 为 GPL-3.0-only 许可（已核对上游 LICENSE），官方 Mihomo 镜像标签却写为 MIT 且未附带许可证文本；ProxyHub 已在镜像内 `/licenses/` 分发项目许可证副本、GPL-3.0 全文、源码获取说明与第三方声明并修正自身组合许可标签，正式公开发布前事项（源码要约渠道确认/源码归档与上游元数据沟通）详见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) 与 [`delivery/license-options.md`](../delivery/license-options.md)。
- 干净环境 Docker 启动、访问基址（该次复验经测试 CA 的 HTTPS 反向代理）、数据卷、管理员初始化、订阅导入、重启/重建与旧备份恢复的复验记录见 [`apps/server/verification/delivery/RECORD.md`](../apps/server/verification/delivery/RECORD.md)；面向自托管部署者的可公开说明（含能力边界）见 [`delivery/deployment-and-recovery.md`](../delivery/deployment-and-recovery.md)。
