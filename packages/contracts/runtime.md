# 运行时约定（与 PH03 容器任务的接口）

本文件约定本地与容器统一的启动入口、监听范围、持久化目录和环境变量。PH03 编写 Dockerfile/compose 时按此落地；后续任务沿用同一约定。

## 启动入口

- 构建：`pnpm install --frozen-lockfile && pnpm build`（依次构建 `packages/contracts`、`apps/server`、`apps/web`）。
- 启动命令：`node apps/server/dist/index.js`（根脚本 `pnpm start`）。
- 运行时要求：Node.js >= 24（ESM + 原生类型已由 `tsc` 编译为 JS，运行不需要 TypeScript 或 dev 依赖）。
- 进程行为：
  - 启动时创建并检查持久化目录，失败则非零退出。
  - 收到 `SIGTERM` / `SIGINT` 时优雅关闭（`app.close()`）后退出。
  - 启动日志示例（默认明文 HTTP）：`ProxyHub 已启动：http://127.0.0.1:8787（监听 0.0.0.0:8787，数据目录 /data）`；启用内置 HTTPS 时 scheme 为 `https://`，且不打印证书私钥内容。
- 前端静态文件：默认从构建布局中的 `apps/web/dist` 读取（相对于 `apps/server/dist/index.js`），可用 `PROXYHUB_WEB_DIR` 覆盖。若该目录不存在，服务仍会启动，`/api/health` 与 `/api/sample` 正常可用，`/` 返回提示先执行 `pnpm build` 的页面。

PH03 需保证镜像内保留上述相对布局（`apps/server/dist`、`apps/web/dist`、`node_modules` 及其 workspace 链接），或显式设置 `PROXYHUB_WEB_DIR`。

## 监听范围与端口

| 监听对象 | 地址 | 说明 |
| --- | --- | --- |
| 应用入口 | `0.0.0.0:8787`（`PROXYHUB_HOST` / `PROXYHUB_PORT` 可覆盖） | 同端口提供管理页面、管理 API（`/api/*`）与订阅地址；容器内监听所有接口以便端口映射。默认明文 HTTP；可选内置 HTTPS（设置 `PROXYHUB_TLS_CERT_PATH`/`PROXYHUB_TLS_KEY_PATH`）或由外部反向代理终止 TLS。 |
| Mihomo 控制接口 | 容器内 `127.0.0.1`（端口由探测任务确定，如 9090） | 仅容器内回环地址可达，**不得** `EXPOSE` 或发布到宿主机；控制接口使用独立密钥。 |
| 探测监听器（`listeners[].proxy`） | 容器内 `127.0.0.1` | 每个正在探测的节点独立绑定，仅在任务期间存在；同样不得发布。 |

约定：

- 容器只需对外发布应用端口（默认 8787，可映射到宿主机其他端口）。
- 内部地址常量：`INTERNAL_BIND_HOST = '127.0.0.1'`；不要在后续任务中改为 `0.0.0.0`。
- 健康检查：`GET /api/health`，返回 `200` 与 JSON 信封 `{ requestId, data: { service: 'proxyhub', status: 'ok', version, contractVersion, time } }`。可用于容器/反向代理探活。
- 访问安全提示：默认 HTTP 下管理密码、会话 Cookie 与订阅令牌明文传输，仅建议在受信任内网/私有网络/本机使用；公网或不可信网络建议启用内置 HTTPS 或外部反向代理。API 与敏感响应带 `Cache-Control: no-store`；日志隐藏令牌与完整订阅链接。会话 Cookie 的 `Secure` 属性按访问 scheme 设置（内置 TLS 或 `https://` 访问基址带 `Secure`，`http://` 访问基址不带；未配置基址时按请求协议，Fastify `trustProxy` 仅信任本机回环代理转发的 `X-Forwarded-Proto`）。

## 持久化目录

- 环境变量：`PROXYHUB_DATA_DIR`。本地默认 `./data`；**容器内约定 `/data`** 并挂载数据卷/绑定目录。
- 启动时自动创建（目录权限尽量 `0700`）并检查根目录可读写：

```text
${PROXYHUB_DATA_DIR}/
├── proxyhub.sqlite     # 主数据库文件（后续存储任务落地建库与迁移；PH01 不创建）
├── sources/            # 各订阅源原始节点清单缓存
├── templates/          # 已保存的模板内容
└── mihomo/             # Mihomo 运行时工作目录（可重建缓存，不存放唯一副本）
```

约定：

- 所有可恢复的业务状态必须位于 `PROXYHUB_DATA_DIR` 下；重启或使用原数据卷重建容器后可直接恢复。
- 镜像内不要把数据写入应用目录；`/data` 需可写（非 root 运行或赋予卷写权限由 PH03 决定）。
- 原始节点缓存与已发布优选结果分开存放（原始清单不因空结果或失败被清空）。
- 备份/恢复以整个数据卷为单位；恢复流程与隔离检查由后续任务实现。
- 容器内日志输出到 stdout/stderr，不写入数据卷。

## 管理密码初始化与重置（PH13）

首版每个实例只有一位管理员，**没有默认密码**；未初始化时管理页面只显示引导，管理接口拒绝登录与操作。

- 首次部署：在宿主机执行初始化命令设置管理密码（交互输入两次且不回显）：
  ```sh
  pnpm admin init          # 等价于 node apps/server/dist/admin-cli.js init
  ```
  已初始化后 `init` 会拒绝且不改动原密码。容器内通过数据卷持久化，重启或使用原卷重建后沿用已设置的密码。
- 忘记密码：在宿主机执行重置命令，覆盖管理密码并清除全部管理会话：
  ```sh
  pnpm admin reset         # 等价于 node apps/server/dist/admin-cli.js reset
  ```
  重置只更新 `admin_credentials` 并撤销 `admin_sessions`，**不改动**订阅链接、模板、配置订阅、原始节点缓存或调度状态；运行中的服务无需重启即可看到新密码与失效的旧会话。
- 非交互脚本可通过标准输入提供密码（一行密码，或两行“密码 + 确认”），例如 `printf '%s\n%s\n' "$PW" "$PW" | pnpm admin init`。CLI 输出不包含密码、哈希或令牌。
- 容器运行时：PH23 镜像需要保留 `apps/server/dist/admin-cli.js` 相对路径（约定应用目录 `/app`），并在容器环境设置 `PROXYHUB_DATA_DIR=/data`。宿主机交互入口脚本为 `docker/admin-password.sh <init|reset>`，它通过 `docker exec` 在运行中的容器内执行同一个 CLI（可用 `PROXYHUB_CONTAINER`、`PROXYHUB_APP_DIR` 覆盖容器名与容器内应用目录）。也可在停止服务后用同一数据卷启动一次性容器执行 `node /app/apps/server/dist/admin-cli.js <init|reset>`。

## 旧备份隔离恢复（PH24）

恢复历史备份前必须先在宿主机隔离服务并停止对外端口，再挂载旧卷；系统不能只靠卷内记录识别回滚。宿主机入口为 `node apps/server/dist/recovery-cli.js`（`pnpm recovery`）与 `docker/recovery.sh`，支持 `status`、`isolate`、`export-trust` 与交互式 `recover`：

- 启动隔离：`PROXYHUB_RECOVERY_ISOLATED=1` 强制隔离服务进程（优先于卷内状态，不随旧卷回滚），或在挂载旧卷后运行 `recovery-cli.js isolate` 写入 `recovery_state.isolated`。
- 隔离期间不启动调度与发布启动核对，全部 HTTP 请求返回 `503 RECOVERY_ISOLATED`；旧会话不能用于确认。取消、换发失败或中途重启均保持隔离。
- 可核实时按宿主机外部可信状态记录（`export-trust` 导出，保存在备份卷之外）还原密码、会话与撤销状态；无法核实时由宿主机交互入口列明影响范围，确认后重设密码、清除会话、撤销全部旧快捷/完整/内嵌/小火箭地址，并为仍有资格资源换发新地址（完整配置引用新的专属节点地址）；保留原始节点清单。
- 校验旧凭据与旧地址失效后才在同一事务内解除隔离；正常原卷重启、日常改密与忘记密码重置不触发隔离或换发。
- 镜像需保留 `apps/server/dist/recovery-cli.js` 路径（默认 `/app/apps/server/dist/recovery-cli.js`）。完整操作说明见 `apps/server/src/recovery/README.md`。

## 环境变量汇总

| 变量 | 默认值 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `PROXYHUB_HOST` | `0.0.0.0` | server | 应用监听地址（默认明文 HTTP；可选内置 HTTPS 或外部反向代理）。 |
| `PROXYHUB_PORT` | `8787` | server | 应用监听端口（1–65535 整数，非法值启动失败）。 |
| `PROXYHUB_DATA_DIR` | `./data`（容器内约定 `/data`） | server / admin CLI | 持久化目录。 |
| `PROXYHUB_WEB_DIR` | `apps/web/dist` | server | 前端构建产物目录（可选覆盖）。 |
| `PROXYHUB_PUBLIC_BASE_URL` | 未设置 | server | 部署者指定的访问基址（如 `http://192.168.1.10:8080` 或 `https://proxyhub.example.com`，可带路径前缀，末尾斜杠会被规范化）。配置后管理写入的来源校验只接受该 origin；未配置时按请求 Host 与反向代理头推导同源。订阅地址使用该基址生成（接受 `http://` 与 `https://`）；未设置时服务仍可启动与读取已有订阅，但签发/复制订阅链接返回 `BASE_URL_REQUIRED`。启用内置 HTTPS 时若配置则必须为 `https://`。 |
| `PROXYHUB_TLS_CERT_PATH` / `PROXYHUB_TLS_KEY_PATH` | 未设置 | server | 可选内置 HTTPS：两者同时设置为 PEM 证书链与私钥路径时以 HTTPS 监听；仅设置其一、文件不存在/不可读、PEM 格式或证书/私钥配对非法时启动失败（不回落 HTTP）；两者均未设置时默认明文 HTTP。 |
| `PROXYHUB_SUBSCRIPTION_USER_AGENT` | `clash.meta/1.19.34` | server | 订阅源拉取请求专用 `User-Agent`（**仅用于订阅拉取**，不影响健康检查、探测等其它 HTTP 请求）。默认使用 Clash 兼容 UA：订阅内容需为 Clash 格式的 YAML，而机场常按请求 UA 选择返回格式，自报其它 UA 可能返回 Base64 节点 URI 列表。未设置或仅空白时使用默认值；非空值 trim 后生效（如 `ClashX/1.4.48`）；仅允许可打印 ASCII 字符与空格，禁止 CR/LF、控制字符及非 ASCII 字符，最长 256 字符；不要填入含换行的值，非法值启动失败（fail-closed，不静默回退）。 |
| `PROXYHUB_RECOVERY_ISOLATED` | 未设置 | server | 宿主机强制恢复隔离开关：`1`/`true`/`yes` 时无论数据卷状态如何都拒绝全部外部请求（`503 RECOVERY_ISOLATED`），直到移除该变量并重启；用于挂载旧备份卷前从宿主机隔离服务。 |

### 订阅拉取 User-Agent

- 订阅源拉取默认发送 Clash 兼容的 `User-Agent: clash.meta/1.19.34`，且只作用于订阅拉取请求，不影响其它 HTTP 请求。ProxyHub 目前仅支持 Clash 格式的 YAML 订阅，而机场常按请求 UA 选择返回格式（例如返回 Base64 节点 URI 列表），使用 Clash 兼容 UA 可在默认情况下取得标准 Clash 格式 YAML。
- 可用 `PROXYHUB_SUBSCRIPTION_USER_AGENT` 覆盖为其它 Clash 兼容 UA（如 `ClashX/1.4.48`）：未设置或仅空白时回落默认值，非空值 trim 后使用；该变量仅用于订阅拉取，不要填入含换行或控制字符的值；仅允许可打印 ASCII 字符与空格、最长 256 字符，非法值启动失败（fail-closed）。

### 可选内置 HTTPS 与 Cookie Secure

- 未设置 TLS 路径变量时默认明文 HTTP 监听。同时设置 `PROXYHUB_TLS_CERT_PATH` 与 `PROXYHUB_TLS_KEY_PATH` 时读取 PEM 证书链与私钥并以 HTTPS 监听；只设置其中一个、文件不存在/不可读、格式非法或证书与私钥不匹配时启动失败（fail-closed，不静默回落 HTTP）。
- 启用内置 HTTPS 时 `PROXYHUB_PUBLIC_BASE_URL` 若配置则必须为 `https://…`（配置为 `http://` 启动报错）；未配置时可启动，但签发/复制链接保持 `BASE_URL_REQUIRED`。未启用 TLS 时仍允许 `https://` 访问基址（兼容外部反向代理终止 TLS）。
- 管理会话 Cookie 的 `Secure` 属性随访问 scheme 设置：内置 TLS 或 `https://` 访问基址时带 `Secure`；纯 HTTP 访问基址不带 `Secure`；未配置基址时按请求协议判断，仅在直接 TLS 或本机回环可信代理转发时信任 `X-Forwarded-Proto`。

## PH03 对接清单

- [ ] 基础镜像 Node.js >= 24；安装时使用 `pnpm-lock.yaml` 冻结安装。
- [ ] 构建阶段执行 `pnpm build`；运行入口为 `node apps/server/dist/index.js`。
- [ ] 设置 `ENV PROXYHUB_DATA_DIR=/data`、`ENV PROXYHUB_PORT=8787`（或保留默认），声明并发布 8787。
- [ ] 为 `/data` 配置 `VOLUME`/挂载；不要以只读方式挂载。
- [ ] 不发布 Mihomo 控制端口与探测监听器端口。
- [ ] 处理 `SIGTERM` 优雅退出；健康检查使用 `GET /api/health`。
- [ ] 运行时不保留开发依赖（若使用多阶段构建，保留 workspace 链接或整体复制构建结果）。
- [ ] 保留 `apps/server/dist/admin-cli.js`，使宿主机可通过 `docker/admin-password.sh init|reset` 完成管理密码初始化与重置；容器环境按需设置 `PROXYHUB_PUBLIC_BASE_URL`（部署者指定的访问基址，默认 HTTP、可选 HTTPS）以启用严格来源校验与订阅链接生成。
- [ ] 保留 `apps/server/dist/recovery-cli.js`，使宿主机可通过 `docker/recovery.sh` 完成旧备份隔离、可信状态记录导出与交互式恢复（PH24）。

## 真实探测运行时与单容器入口（PH23）

- 容器入口：`docker/entrypoint.sh` 默认 `app` 执行 `node /app/apps/server/dist/index.js`；`selfcheck` 保留 PH03 运行环境自检；其他命令透传。
- 镜像构建上下文为仓库根目录：`docker buildx build --load --platform linux/arm64 -f docker/Dockerfile -t proxyhub/app:local-arm64 .`；镜像内应用位于 `/app`，数据卷 `/data`，Mihomo 位于 `/usr/local/bin/mihomo`，Playwright 无头 Chromium 位于 `/ms-playwright`，运行用户 `proxyhub`（uid/gid 10001）。
- 真实探测执行器在首个检测任务时惰性启动 Mihomo 隔离内核（每节点独立回环监听器、`MATCH,REJECT` 兜底、控制接口回环 + 独立密钥），并按默认 `轻量并发 12 / 浏览器并发 3 / 单节点 1 页 / 单页 30 秒 / 单项 60 秒 / 整轮 30 分钟` 运行；终止应用时关闭内核与浏览器资源。
- `PROXYHUB_UNKNOWN_RETRIES` 默认 `1`，`0` 关闭。浏览器排队只消耗整轮时间。`PROXYHUB_ITEM_TIMEOUT_MS` 默认 `60000`，下限为 `PROXYHUB_PAGE_TIMEOUT_MS`（30000）加两次 `PROXYHUB_EGRESS_TIMEOUT_MS`（各 8000）、一次延迟预算、`PROXYHUB_GEOIP_TIMEOUT_MS`（3000，至少预留 100）和 6000 毫秒清理余量。过小的单项设置自动上调。
- `PROXYHUB_PREFILTER_MAX_LATENCY_MS` 默认 `1000`，`0` 关闭。开启时延迟预算为该阈值与 `PROXYHUB_LATENCY_TIMEOUT_MS`（默认 `5000`）的较小值，关闭时使用延迟目标超时。
- 其他运行时环境变量包括 `PROXYHUB_MIHOMO_BINARY`、`PROXYHUB_EGRESS_URL`、`PROXYHUB_LATENCY_URL`、`PROXYHUB_GEMINI_URL`、`PROXYHUB_GEOIP_URL_TEMPLATE`（可带 `{ip}`）、`PROXYHUB_LIGHTWEIGHT_CONCURRENCY`、`PROXYHUB_BROWSER_CONCURRENCY`、`PROXYHUB_MAX_PAGES_PER_NODE`、`PROXYHUB_PAGE_TIMEOUT_MS`、`PROXYHUB_ITEM_TIMEOUT_MS`、`PROXYHUB_ROUND_TIMEOUT_MS`、`PROXYHUB_MIHOMO_LOG_LEVEL`、`PROXYHUB_PROBE_IPV6`。详见 `docker/README.md`。
- 仅隔离验证环境可显式设置 `PROXYHUB_ISOLATED_TEST_MODE=1`、`PROXYHUB_TEST_ALLOWED_ADDRESSES` 与 `PROXYHUB_TEST_IGNORE_CERT_ERRORS=1` 放行测试网络与测试证书；生产保持未设置，默认仍只允许公网地址。
- 反向代理参考配置见 `docker/nginx-proxy.conf.example`：仅代理应用端口，日志脱敏 `/sub/<类型>/<令牌>` 与查询参数令牌，禁用缓存；应用与代理均不记录会话 Cookie、密码或订阅令牌。
- 首轮联调与受控网络端到端验证：`uv run apps/server/verification/e2e/run.py`（输出脱敏记录 `apps/server/verification/e2e/record.json`，说明见同目录 `RECORD.md`）。
- 恢复隔离集成：镜像保留 `apps/server/dist/recovery-cli.js`；`PROXYHUB_RECOVERY_ISOLATED=1` 或数据卷 `recovery_state.isolated=1` 时，隔离守卫先于管理鉴权与请求标识解析拒绝全部 HTTP 请求（`503 RECOVERY_ISOLATED`），且不启动调度与发布启动核对；隔离解除后运行中服务在下一请求恢复调度。
