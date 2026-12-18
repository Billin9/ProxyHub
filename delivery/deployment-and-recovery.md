# ProxyHub V1 自托管部署、重启与恢复说明

适用版本：ProxyHub 首版（单容器镜像，Node.js 应用 + Mihomo 探测内核 + 无头 Chromium）。
本说明面向自托管部署者；实现细节与完整接口约定见 [`docker/README.md`](../docker/README.md)、[`apps/server/src/recovery/README.md`](../apps/server/src/recovery/README.md) 与 [`packages/contracts/`](../packages/contracts/)。
本次干净环境复验记录见 [`apps/server/verification/delivery/RECORD.md`](../apps/server/verification/delivery/RECORD.md)。

> 能力边界先说结论：ProxyHub 只负责服务端筛选、发布和分发地址。客户端本地缓存何时刷新、已导入的模板/二维码副本、以及匿名网页检测能证明什么，都有明确边界，见第 7 节。

## 1. 部署形态与前置要求

> 2026-12-18 维护者部署体验调整：根据维护者自托管试用反馈（自签 CA/强制 HTTPS 门槛过高），默认部署改为**明文 HTTP 直接使用**，仅在指定使用 HTTPS 时要求/允许挂载证书路径或由反向代理终止 TLS。主工作区 `docs/designs/` 未修改，原设计中「必须可信 HTTPS 基址 + 外部反向代理」的前提已按此决定调整。

- 单个 Docker 容器同时运行：管理页面/API、订阅分发、调度、Mihomo（仅绑定容器内回环）、无头 Chromium（Playwright）。
- 应用只监听一个对外端口（默认容器内 `8080`，镜像仅 `EXPOSE 8080/tcp`）；**不要发布** Mihomo 控制端口或探测监听器（它们只在容器内 `127.0.0.1` 绑定）。
- **默认明文 HTTP 直接部署（无需证书或反向代理）**：直接发布应用端口（如 `8080:8080`），把 `PROXYHUB_PUBLIC_BASE_URL` 设为客户端实际访问的地址（例如 `http://192.168.1.10:8080` 或 `http://proxyhub.local:8080`，可带路径前缀）。配置后管理写入只接受该来源、订阅链接使用该基址生成；未配置时管理登录来源校验回退同源规则，但**不能签发/复制订阅链接**（返回 `503 BASE_URL_REQUIRED`）。
- **可选 HTTPS（按需启用，两种方式）**：
  1. **内置 TLS（挂载证书路径）**：同时设置 `PROXYHUB_TLS_CERT_PATH` 与 `PROXYHUB_TLS_KEY_PATH` 为容器内 PEM 证书链与私钥路径并只读挂载文件（例如 `/certs/fullchain.pem`、`/certs/privkey.pem`），应用直接以 HTTPS 监听；`PROXYHUB_PUBLIC_BASE_URL` 若配置必须为 `https://…`（配置为 `http://` 时启动报错）。仅设置其中一个、文件不存在/不可读、PEM 格式或证书/私钥配对非法时启动失败（fail-closed，不会静默回落 HTTP）。
  2. **外部 HTTPS 反向代理**：应用仍以 HTTP 监听，由部署者的反向代理终止 TLS（参考 [`docker/nginx-proxy.conf.example`](../docker/nginx-proxy.conf.example)），`PROXYHUB_PUBLIC_BASE_URL` 设为外部 `https://…` 访问基址。
- **HTTP 安全边界**：纯 HTTP 下管理密码、会话 Cookie 与订阅令牌均明文传输，**仅建议在受信任内网/私有网络/本机使用**；公网或不可信网络请启用上述任一 HTTPS 方式。会话 Cookie 的 `Secure` 属性随访问 scheme 自动设置：HTTPS（内置 TLS 或 `https://` 访问基址）带 `Secure`，纯 HTTP 部署不带 `Secure`（否则浏览器不会回传 Cookie），同时保持 `HttpOnly; SameSite=Strict`；管理写入来源校验、敏感响应禁缓存头与日志脱敏在有/无 HTTPS 时均保留。
- 持久化数据放在 `/data` 命名卷或绑定目录；容器以非 root 用户 `proxyhub`（uid/gid `10001`）运行，挂载目录需对该用户可写；内置 TLS 挂载的证书/私钥文件也需对该用户可读。
- 部署前准备：Docker（含 buildx）或已构建镜像；默认 HTTP 无需其他前提；仅在选择 HTTPS 时准备 PEM 证书链/私钥（内置 TLS）或反向代理（参考 nginx 示例）；没有默认管理密码。
- 本仓库当前处于**私有仓库测试期**（2026-12-18 维护者决定暂缓/不公开发布），**未公开发布镜像**（未打 tag、未发布公开镜像）；项目自身采用 Apache-2.0 许可（根 `LICENSE`/`NOTICE`），镜像已随 `/licenses/` 分发项目许可证副本、第三方许可证、第三方声明与 Mihomo 源码获取说明（详见第 8 节与 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)），正式公开发布前还需维护者确认源码要约渠道、保存源码归档并与上游沟通元数据问题（当前私有测试期不阻塞）。

## 2. 构建镜像

在仓库根目录执行（构建上下文为仓库根目录）：

```sh
# 以 arm64 为例；amd64 改 --platform linux/amd64
docker buildx build --load --platform linux/arm64 \
  -f docker/Dockerfile -t proxyhub/app:local .
```

需要无缓存复建时追加 `--no-cache`。已验证构建结果：`linux/arm64` 859.6 MiB（PH23/PH27/PH29 记录），`linux/amd64` 为 arm64 引擎模拟验证（842.1–859.6 MiB，非原生 amd64 硬件性能）。2026-12-17 项目许可 Apache-2.0 落地后的本地校验镜像（`proxyhub/app:license-land-check`，linux/arm64）为 901,755,564 字节（约 860.0 MiB）。

## 3. 启动容器、数据卷与访问基址（默认 HTTP，可选 HTTPS）

推荐使用 [`docker/compose.example.yml`](../docker/compose.example.yml)（默认 HTTP 直接部署；把 `PROXYHUB_PUBLIC_BASE_URL` 改为自己的实际访问地址，如 `http://192.168.1.10:8080`）：

```sh
# 编辑 compose 示例中的 PROXYHUB_PUBLIC_BASE_URL / 镜像/卷配置后：
docker compose -f docker/compose.example.yml up -d
```

等价的 `docker run` 命令（默认明文 HTTP，直接发布应用端口到宿主机）：

```sh
docker volume create proxyhub-data
docker run -d --name proxyhub \
  -p 8080:8080 \
  -e PROXYHUB_PUBLIC_BASE_URL=http://<主机或IP>:8080 \
  -v proxyhub-data:/data \
  --security-opt no-new-privileges:true \
  proxyhub/app:local
```

### 3.1 可选 HTTPS 方式 ①：内置 TLS（挂载证书路径）

准备 PEM 证书链与私钥（如 `./certs/fullchain.pem`、`./certs/privkey.pem`，需对容器内 `proxyhub` uid 10001 可读），只读挂载到容器并同时设置两个 TLS 环境变量；把 `PROXYHUB_PUBLIC_BASE_URL` 改为 `https://…`：

```sh
docker run -d --name proxyhub \
  -p 8080:8080 \
  -e PROXYHUB_PUBLIC_BASE_URL=https://<主机或域名>:8080 \
  -e PROXYHUB_TLS_CERT_PATH=/certs/fullchain.pem \
  -e PROXYHUB_TLS_KEY_PATH=/certs/privkey.pem \
  -v "$PWD/certs:/certs:ro" \
  -v proxyhub-data:/data \
  --security-opt no-new-privileges:true \
  proxyhub/app:local
```

- 两个变量必须同时设置；只设置一个、文件不存在/不可读、PEM 格式或证书/私钥不匹配时启动失败（明确报错，不会回落 HTTP）。
- 启用内置 TLS 时 `PROXYHUB_PUBLIC_BASE_URL` 必须为 `https://…`（若配置为 `http://…` 会启动报错；未配置时可启动，但签发/复制链接仍返回 `503 BASE_URL_REQUIRED`）。
- 启动日志会打印 `https://…` 监听地址但不打印证书或私钥内容；容器健康检查会在设置 TLS 变量时改用 `https` 探活 `/api/health`。

### 3.2 可选 HTTPS 方式 ②：外部反向代理终止 TLS

需要独立反向代理（例如 nginx）对外提供 HTTPS 时，应用保持默认 HTTP 监听，建议仅绑定回环或不直接对公网发布，并把 `PROXYHUB_PUBLIC_BASE_URL` 设为外部 `https://` 访问基址（参考 [`docker/nginx-proxy.conf.example`](../docker/nginx-proxy.conf.example)）：

```sh
docker run -d --name proxyhub \
  -p 127.0.0.1:8080:8080 \
  -e PROXYHUB_PUBLIC_BASE_URL=https://proxyhub.example.com \
  -v proxyhub-data:/data \
  --security-opt no-new-privileges:true \
  proxyhub/app:local
```

反向代理接入要点（参考 [`docker/nginx-proxy.conf.example`](../docker/nginx-proxy.conf.example)）：

- 反向代理的对外 HTTPS 基址必须与 `PROXYHUB_PUBLIC_BASE_URL` **完全一致**（scheme/host/port/路径前缀）；管理写入会拒绝跨站 Origin。
- 禁用代理缓存（`proxy_cache off`、`proxy_no_cache 1`、`proxy_cache_bypass 1`），不要把 `/sub/` 路径写入未脱敏访问日志；应用自身也返回 `Cache-Control: no-store`、`Pragma: no-cache`、`X-Content-Type-Options: nosniff`。
- 访问日志必须对 `/sub/<类型>/<令牌>` 与查询参数中的令牌脱敏，不记录 `Authorization`、`Cookie` 或请求体；应用日志同样以 `[REDACTED]` 脱敏。
- 生产部署不要设置 `PROXYHUB_ISOLATED_TEST_MODE`、`PROXYHUB_TEST_IGNORE_CERT_ERRORS`、`PROXYHUB_TEST_ALLOWED_ADDRESSES` 等测试开关（仅供隔离验证）。

资源与探测目标环境变量（完整表见 [`docker/README.md`](../docker/README.md)）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PROXYHUB_PUBLIC_BASE_URL` | 未设置 | 部署者指定的访问基址（`http://` 或 `https://`，可带路径前缀）；默认 HTTP 部署建议设为实际访问地址，未配置时不能签发/复制链接（`503 BASE_URL_REQUIRED`）；启用内置 HTTPS 时若配置必须为 `https://` |
| `PROXYHUB_TLS_CERT_PATH` / `PROXYHUB_TLS_KEY_PATH` | 未设置 | 可选内置 HTTPS：两者同时设置为 PEM 证书链与私钥路径时以 HTTPS 监听（只读挂载并确保 uid 10001 可读）；仅设置其一、文件缺失/不可读或格式非法时启动失败，不回落 HTTP |
| `PROXYHUB_SUBSCRIPTION_USER_AGENT` | `clash.meta/1.19.34` | 订阅源拉取请求专用 `User-Agent`（仅用于订阅拉取，不影响健康检查、探测等其它 HTTP 请求）。默认 Clash 兼容 UA：产品仅解析 Clash YAML，机场常按 UA 选择返回格式。未设置或仅空白用默认值；非空值 trim 后生效（如 `ClashX/1.4.48`）；禁止 CR/LF、控制字符与非 ASCII 字符，最长 256 字符，不要填含换行的值，非法值启动失败（fail-closed） |
| `PROXYHUB_DATA_DIR` | `/data`（镜像内） | 持久化目录，挂载数据卷 |
| `PROXYHUB_HOST` / `PROXYHUB_PORT` | `0.0.0.0` / `8080`（镜像内） | 容器内监听；默认直接发布 8080 或仅经反向代理 |
| `PROXYHUB_MIHOMO_BINARY` | `/usr/local/bin/mihomo` | 镜像内固定 Mihomo |
| `PROXYHUB_EGRESS_URL` | `https://api.ipify.org?format=json` | 经节点查询出口 IP 的 HTTPS 接口 |
| `PROXYHUB_LATENCY_URL` | `https://www.google.com/generate_204` | 统一延迟目标（Mihomo 延迟 API，毫秒用于排名） |
| `PROXYHUB_GEMINI_URL` | `https://gemini.google.com/` | 无头 Chromium 访问的 Gemini 提问界面 |
| `PROXYHUB_GEOIP_URL_TEMPLATE` | 未设置 | 出口 GeoIP 解析模板，需含 `{ip}` 并返回两位地区码或 JSON 地区字段 |
| `PROXYHUB_LIGHTWEIGHT_CONCURRENCY` / `PROXYHUB_BROWSER_CONCURRENCY` / `PROXYHUB_MAX_PAGES_PER_NODE` | `12` / `3` / `1` | 轻量并发与浏览器并发可调，同一节点仅允许 1 页 |
| `PROXYHUB_PAGE_TIMEOUT_MS` / `PROXYHUB_ITEM_TIMEOUT_MS` / `PROXYHUB_ROUND_TIMEOUT_MS` | `30000` / `60000` / `1800000` | 单页、单次有效探测与整轮截止，单位毫秒。排队只计入整轮 |
| `PROXYHUB_EGRESS_TIMEOUT_MS` / `PROXYHUB_LATENCY_TIMEOUT_MS` / `PROXYHUB_GEOIP_TIMEOUT_MS` | `8000` / `5000` / `3000` | 单次出口查询、Mihomo 延迟目标、GeoIP 查询超时，单位毫秒 |
| `PROXYHUB_PREFILTER_MAX_LATENCY_MS` | `1000` | Gemini 前先测节点延迟。仅有效延迟 ≤ 阈值的节点继续。预筛请求超时取阈值与延迟目标超时的较小值。设为 `0` 时恢复网页和出口复核之后测延迟。 |
| `PROXYHUB_UNKNOWN_RETRIES` | `1` | 暂时性未知最多复测一次，`0` 关闭，其他值启动报错 |
| `PROXYHUB_RECOVERY_ISOLATED` | 未设置 | 宿主机强制恢复隔离开关，仅恢复旧备份时临时使用（见第 5 节） |

单项超时设得过短时自动提高到“页面 + 2 × 出口 + 延迟 + GeoIP + 6000 毫秒”，其中延迟仅计一次，开启预筛时按预筛请求超时计，GeoIP 至少预留 100 毫秒。复测重新申请独立绑定，仍受整轮截止与取消约束。整轮中断时沿用既有发布回退规则。

建议先用 2 GiB 上限和浏览器并发 3，监测容器 `memory.peak`、`memory.events` 和探测排队。如果峰值接近上限，先将 `PROXYHUB_BROWSER_CONCURRENCY` 降至 2。1 GiB 环境建议从并发 1 起测。依据与限制见[本地测量](../apps/server/verification/pipeline/PERF.md)。

**升级前备份完整数据卷。** 本版启动时自动将 SQLite 升至 v7，保留历史记录并允许持久化新的超阈值发布结果。旧程序会拒绝打开 v7 数据库，回退旧镜像需配套恢复升级前备份，并按旧卷隔离恢复流程核对撤销和凭据状态。

建议在获准环境核验出口/延迟/Gemini/GeoIP 目标地址后再上线；默认目标仅作为首版起始值。

## 4. 管理员初始化、订阅导入与日常重启

### 4.1 首次初始化管理员密码

空数据卷启动后处于未初始化状态，不开放管理功能，也没有默认密码。在宿主机通过 Docker 交互入口设置（密码只在容器内终端输入，不回显、不经过宿主机参数或日志）：

```sh
PROXYHUB_CONTAINER=proxyhub docker/admin-password.sh init
```

初始化为不可重复执行；忘记密码时在宿主机重置（清除全部管理会话，但**不改动订阅链接、模板与缓存**）：

```sh
PROXYHUB_CONTAINER=proxyhub docker/admin-password.sh reset
```

服务停止时也可挂载同一数据卷启动一次性容器执行 `node /app/apps/server/dist/admin-cli.js init|reset`。本地开发等价命令：`pnpm admin init|reset`。

初始化后打开管理页面登录（默认 `http://<主机或IP>:8080/`；单个管理员，仅管理密码；可勾选「保持登录 30 天」）。登录失败有限流；退出登录只失效当前会话；修改密码（页面）或宿主机重置后全部旧管理会话失效，需要重新登录。

### 4.2 订阅导入与发布

1. 登录后打开「订阅源」→「添加订阅」，填写名称与完整 HTTPS 订阅链接。添加时立即拉取并保存完整原始节点清单，然后开始检测；之后每天 03:00（UTC+8）自动全量更新，也可在首页点「重新检测」或对单行点「立即更新」。
   - 订阅源拉取只使用 HTTPS，最多跟随 5 次 301、302、303、307 或 308 跳转，支持跨源。逐跳校验公网地址，拒绝携带凭据的跳转地址，全链共用一个超时预算。此规则独立于 ProxyHub 自身的 HTTP/HTTPS 访问方式。
   - 订阅拉取默认发送 Clash 兼容 `User-Agent: clash.meta/1.19.34`，因为 ProxyHub 仅解析 Clash YAML，而机场常按 UA 返回不同格式（自报其它 UA 可能返回 Base64 节点 URI 列表并报「订阅清单结构无效」）。如机场需要其它 Clash 兼容 UA，可在容器环境设置 `PROXYHUB_SUBSCRIPTION_USER_AGENT`（例如 `ClashX/1.4.48`）：该变量**仅用于订阅拉取**、不影响其它 HTTP 请求；未设置或仅空白时使用默认值，非空值 trim 后生效；不要填入含换行/控制字符的值，仅允许可打印 ASCII 字符与空格且最长 256 字符，非法值启动失败（fail-closed）。
2. 检测完成后首页展示排名、各地区的入选数与未入选原因；「已检测 … 个节点」可查看分项统计。每地区默认上限 5，可切换 1/3/5/10 或自定义正整数；首页与每份命名配置各自保存上限。
3. 分发入口：首页「复制 Clash Provider」/「复制 QX Server Remote」快捷节点地址；「配置订阅」创建固定完整配置链接（每份引用独立专属节点地址）；节点行「小火箭」生成 Shadowrocket 单节点订阅/二维码。所有地址均以 `PROXYHUB_PUBLIC_BASE_URL` 为前缀，令牌独立、可撤销，查询参数不能改变上限。
4. 订阅源链接失效、超时、返回空/不完整/超限清单时保留上次缓存并继续复测；「订阅源」中显示失败原因、上次成功拉取时间与「正在使用缓存」。首次拉取失败且无缓存时提示「暂无可用缓存」并跳过该源。

### 4.3 正常重启与使用原数据卷重建

**正常重启容器、停止后用原数据卷重建容器、日常改密、忘记密码重置，均不隔离、不换发订阅链接。**

```sh
docker restart proxyhub
# 或使用同一数据卷重建容器（先 docker rm -f proxyhub，再执行第 3 节 docker run）
```

重启/重建后保留：管理员密码、未过期管理会话、订阅源与原始节点缓存、模板、命名配置、已发布排名、已签发且仍有效的地址、撤销记录与首页偏好。验证记录：PH25 恢复矩阵与 PH29 干净容器 `restart.same_container`、`restart.recreate_same_volume`、`restart.not_isolated`。

## 5. 旧备份恢复（数据卷回滚）

> 直接覆盖原数据卷时，卷内密码、会话与撤销记录可能一起回滚，系统无法仅凭卷内数据识别。恢复历史备份必须先在宿主机隔离服务并停止对外端口，再挂载旧卷；恢复确认只能在宿主机完成，管理页面/旧会话/HTTP 接口没有恢复确认入口。

### 5.1 恢复前隔离

```sh
# 1) 停止原服务（确保端口不再对外）
docker stop proxyhub

# 2) 在宿主机导出/备份可信状态记录（仅健康实例可导出；文件 0600，含敏感摘要，不要与备份卷放在一起）
#    注意：应在较早的健康实例上提前执行并安全保存，供以后恢复核对
PROXYHUB_CONTAINER=proxyhub docker/recovery.sh export-trust /secure/host/proxyhub-trusted-state.json

# 3) 挂载历史备份卷后，先将其置为恢复隔离（可用一次性容器；随后正常启动服务）
docker run --rm -v proxyhub-data:/data --entrypoint node proxyhub/app:local \
  /app/apps/server/dist/recovery-cli.js isolate
docker start proxyhub    # 或按第 3 节重新创建容器并挂载该卷

# 或者跳过第 3 步，以环境变量强制隔离启动（移除变量并重启前始终隔离）：
# docker run -d ... -e PROXYHUB_RECOVERY_ISOLATED=1 ... proxyhub/app:local
```

隔离期间（无论在启动前写入卷内隔离，还是用 `PROXYHUB_RECOVERY_ISOLATED=1` 启动）**全部 HTTP 请求**（管理接口、静态页面、`/api/health`、登录、订阅地址、404 路径）统一返回：

```json
{ "requestId": "…", "error": { "code": "RECOVERY_ISOLATED", "message": "服务处于恢复隔离状态，暂不对外开放" } }
```

状态码 `503`，带 `Cache-Control: no-store`、`Pragma: no-cache`、`X-Content-Type-Options: nosniff`，不设置 Cookie、不返回业务内容或令牌、不启动 Mihomo。取消恢复、恢复失败或中途重启都保持隔离。

```sh
PROXYHUB_CONTAINER=proxyhub docker/recovery.sh status   # 查看隔离状态/最近恢复/影响范围
```

### 5.2 路径 A：按外部可信状态记录还原权限（可核实当前有效状态）

如果持有备份之外、且能覆盖备份中全部安全变更的可信状态记录，可先核对再还原（仍为宿主机交互入口）：

```sh
PROXYHUB_CONTAINER=proxyhub docker/recovery.sh recover \
  --trusted-record /secure/host/proxyhub-trusted-state.json
# 核对成功会显示摘要，按提示输入「确认」
```

核对成功并在同一写事务内恢复：管理密码按可信记录替换；旧备份中的管理会话按记录撤销/恢复；备份中原本有效但可信记录已撤销的地址保持失效（不会复活）；可信记录中仍有效（含备份之后新建且对应配置在旧卷存在）的地址继续有效；已删除配置保持删除。原始节点清单、模板、配置记录、首页偏好与发布结果保持不变。任何校验失败整体回滚并保持隔离；失败/记录不可核实会转入路径 B 的影响确认流程。

### 5.3 路径 B：无法核实时确认换发全部链接

没有可信记录或无法核实时，宿主机入口会列出影响范围（旧管理会话数、四类旧地址数量、配置订阅数等），要求输入 `确认` 并交互设置新的管理密码：

```sh
PROXYHUB_CONTAINER=proxyhub docker/recovery.sh recover
# 按提示输入「确认」，再输入两次新的管理密码（8–128 字符，不能与当前密码相同）
```

确认后在单个写事务内完成（任一步失败整体回滚并保持隔离）：

1. 重设管理密码并清除全部管理会话（旧密码/旧会话立即失效）。
2. 使全部旧快捷 Clash/QX、完整配置、配置专属节点、小火箭单节点地址失效（写入撤销记录，旧令牌永不复用）。
3. 为仍有资格的资源换发新地址：每份未删除配置换发新的完整配置链接 + 专属节点链接（完整配置内引用同步更新），原快捷客户端/上限组合各换发新快捷地址，仍合格的节点换发新的小火箭链接；已失去资格的节点不换发。**不触发重新检测**，原始节点清单/模板/配置记录/首页偏好/发布结果保留。
4. 校验新凭据、旧地址全部失效、新地址可解析后才解除隔离。

恢复完成后：

- 若使用卷内隔离，运行中的服务在下一次请求自动恢复对外；若使用 `PROXYHUB_RECOVERY_ISOLATED=1`，需移除该环境变量并重启容器。
- 用新密码登录，在「管理链接」和「配置订阅」领取新地址；所有设备需要重新导入，旧地址无法恢复。
- 退出码：`0` 完成并解除隔离，`1` 取消/业务失败（保持隔离），`2` 参数错误，`130` 交互中断。
- 宿主机 `docker/recovery.sh` 假定目标容器正在运行并挂载数据卷；容器停止时可用一次性容器执行 `node /app/apps/server/dist/recovery-cli.js isolate|recover|status|export-trust`。

### 5.4 本次干净环境容器复验结果（2026-12-17）

使用 `proxyhub/app:ph29-delivery`（ID `sha256:21c479e5…`，859.6 MiB，`--no-cache` 构建 24.1 秒，Node 24.24.0 / Mihomo v1.19.34 / Playwright 1.66.0 / Chrome Headless Shell 160.0.8195.19）在全新网络、命名卷与容器上执行 [`apps/server/verification/delivery/run.py`](../apps/server/verification/delivery/run.py)，**36/36 项检查通过**：

- 空数据卷启动健康检查 200，自动创建 `proxyhub.sqlite` 与 `sources/`；镜像仅声明 `8080/tcp`，容器无宿主机发布端口、非 root 用户运行。
- 经测试 CA 严格校验的可信 HTTPS 基址访问；跨站 `Origin` 写请求 403 `CSRF_REJECTED`；`docker/admin-password.sh init` 初始化成功且不泄露密码；登录 Cookie 带 `Secure; HttpOnly; SameSite=Strict`。
- 通过受控 HTTPS 导入两份订阅（3+2 节点），全量检测 5 检测 / 4 可访问 / 1 受限 / 3 排名出口，发布 JP `B 共享`、`A 大阪` 与 SG `B 新加坡`；快捷 Clash 上限 1 地址以可信基址开头，返回 2 节点且禁缓存。
- 同容器重启与原数据卷重建：会话仍有效、来源缓存 3/2、快照 `published`、既有快捷地址 200 且重复签发复用同一 URL/短编号，不隔离、不换发。
- 备份旧卷副本并在当前实例改密、撤销旧地址、新建地址后：
  - **可信记录路径**：离线 `recovery-cli isolate` → 首次请求 health/root/登录/旧会话/管理接口/旧地址全部 503 `RECOVERY_ISOLATED`、`no-store`、无 Cookie；`recover --trusted-record` 成功且输出不含密码/令牌/哈希；恢复后旧密码 401、可信密码 200、旧会话 401、旧地址 404、备份后新建地址 200（2 节点）、来源缓存与发布结果保留。
  - **确认换发路径**：同样隔离并验证首次请求全部 503；`recover` 输入确认与新密码后退出码 0；旧密码 401、新密码 200、旧会话 401、旧地址 404；换发后的快捷地址为新 URL/新短编号且 200（2 节点）；来源缓存 3/2、快照 `published`。
- 容器日志不包含管理员密码或订阅令牌，订阅路径以 `[REDACTED]` 脱敏。

> 注：该次 PH29 复验采用外部反向代理 + 测试 CA 的 HTTPS 路径；2026-12-18 调整为默认 HTTP / 可选内置 HTTPS 后，默认 HTTP 与内置 TLS 启动（含 Cookie `Secure` 差异）的本地验证记录见 [`release-readiness.md`](./release-readiness.md) §3.1。

## 6. 数据卷备份建议

- 数据卷包含 SQLite 数据库（`proxyhub.sqlite`）、来源原始清单（`sources/`）、模板（`templates/`）等；备份前先停止写入或停止容器（避免 SQLite 热拷贝不一致），保留卷的整体快照。
- 另在健康实例上通过 `docker/recovery.sh export-trust <宿主机文件>` 定期导出可信状态记录并保管在宿主机可信位置（权限 0600；含密码哈希、会话摘要、链接令牌与撤销状态；**不要**与备份卷放在一起，也不要提交到仓库）。
- 恢复历史备份时遵循第 5 节；不要直接覆盖正在运行的实例卷。

## 7. 能力边界（客户端缓存、二维码与匿名网页检测）

### 7.1 手动更新客户端缓存

- ProxyHub 只能确保服务端在排名/模板变化后返回新内容（以及空结果/撤销后的 404）；**无法强制客户端刷新本地缓存**，也无法远程清除客户端已保存的旧节点。
- Clash/Mihomo 会按 `interval` 与本地缓存文件新鲜度决定是否重新拉取 provider；缓存仍新鲜时重启客户端不一定会重新请求。需要时请在客户端手动更新 Provider/刷新配置或清理缓存。
- Clash 模板中的 `path` 原样保留（不检测、不提示冲突）：同一设备上若多个配置显式使用相同 `path`，客户端可能复用同一本地缓存文件，切换配置时看到另一份缓存内容；省略 `path` 时不同订阅 URL 通常使用独立缓存文件。2026-12-17 真机验证（ClashX Meta v1.4.48 / Mihomo Meta v1.19.34，受控 fixtures + 纯 HTTP 测试台）观察到：显式同 `path` 的两份配置共用 `~/.config/clash.meta/provider/shared-provider.yaml`，省略 `path` 的缓存位于 `~/.config/clash.meta/proxies/<md5(provider URL)>`；上限 1↔5 切换/刷新后 provider 文件立即更新为最新内容，未出现旧缓存卡住。空结果刷新失败时旧缓存不覆盖，因此显式同 `path` 的配置可能显示另一份配置最后一次成功写入的内容。详见 [`apps/server/verification/devices/REAL-CLIENT-RECORD.md`](../apps/server/verification/devices/REAL-CLIENT-RECORD.md)。
- 发布空结果后，客户端可能仍显示旧缓存节点（空结果不会自动清掉 Clash/Mihomo 旧缓存，真机 ClashX Meta 与 Quantumult X 刷新均报错并保留旧节点），需按客户端操作手动更新/重新导入；客户端缓存残留不作为 ProxyHub 通过或失败条件。
- 使用新版模板需要新建配置订阅并导入新链接；QX 的配置导入与资源添加是不同操作，更换模板时可能需要手动重新下载配置；导入前请备份设备配置。

### 7.2 二维码与已导入副本

- 小火箭二维码数据是生成当时的节点分享链接（`qrPayload` 与 `/sub/rocket/<token>` 返回体解码后的分享链接一致），包含节点连接凭据但不含订阅令牌。2026-12-17 真机 Shadowrocket 验证确认：二维码可正常添加，但导入后显示为本地单节点而非订阅（符合设计；订阅链接才是可撤销的单节点订阅）。
- 客户端扫码/导入后保存的是本地副本；服务端撤销链接、节点失去资格或服务端换发只停止/改变**服务端订阅地址**的提供，**无法远程撤回设备上已保存的二维码/配置副本**。需要撤回时应在客户端删除对应配置/节点，并重新导入新地址。真机中节点失去资格后旧订阅地址返回 404、客户端刷新报错，但已保存旧节点副本仍可能保留在本地列表（属客户端缓存残留，不作为 ProxyHub 通过或失败条件）。
- 节点失去资格后旧单节点链接永久失效（含去重胜者 A→B→A 后旧 A 链接）；再次入选需重新生成新地址；仅调整首页地区上限把节点暂时隐藏不会撤销单节点链接（真机 2026-12-17 已验证：首页上限调至 1 后东京 03 订阅仍可刷新/使用，主动撤销后失效且改回 5 不恢复，失去资格后旧地址 404 且恢复资格不自动复活，重新签发得到新地址可用而旧地址仍失效）。

### 7.3 匿名网页检测

- Gemini 判定只检查**未登录的独立无头 Chromium 会话能否正常打开 Gemini 提问界面**：输入框可见、可聚焦、可输入、可清空且页面无阻断提示；不登录账号、不提交问题、不测试模型回答。
- 仅凭 HTTP 200、标题或静态源码不能判为可访问；明确阻止使用服务（含 HTTP 200 但残留被遮挡输入框）判为访问受限；验证码、登录拦截、超时、空白页、加载失败或无法可靠识别归为暂时无法确认。
- Gemini 页面自身的地区字段、定位变化或内部功能标记不影响判定；节点分组始终取**实际出口 GeoIP**。出口前后两次观测一致只说明两次采样一致，不能证明 Gemini 实际看到相同 IP；手机与自托管实例的出口和延迟可能不同。
- 首版不使用 Google 天气搜索兜底，不做 IP 纯净度评分；网页通过只代表匿名提问界面可用，不保证登录后能正常对话。
- 当前验收证据中，访问判定与反例主要来自仓库脱敏模拟页面、受控出口与本地测试页；**真实 Gemini 受限页/验证码/登录拦截反例尚未在产品验收中实测**（见验收对照表第 02 组）。B-02 修复后复测（2026-12-17，分支 `Billin9/anytls-compat`）通过产品链路使用只读真实 provider（原始 39 条 AnyTLS → 端口规范化并同源保留最后一条去重为 36 条）与真实 `https://gemini.google.com/` 完成 36 次真实探测：32 可访问、0 受限、4 未知（2 `unrecognized_question_ui` + 2 超时），31 个合格节点/14 个地区以 `published_new` 发布；快捷 Clash/QX、命名配置与小火箭 anytls 导出抽样逐字段校验通过。**未遇到真实受限/验证码/登录拦截反例**；旁路组件 10 分钟低频补充观测与 DNS 处理详情见 `apps/server/verification/real-line/RECORD.md`。
- 探测并发、超时等参数由服务端统一管理，管理页面不暴露引擎/并发设置；整套地址与目标限制（仅 HTTPS、最多跟随 5 次订阅源重定向、逐跳校验 DNS 与双栈公网地址、失败关闭）在部署后按获准网络环境复测。

## 8. 许可证与第三方声明

镜像内固定位置：

- `/licenses/`：项目与第三方许可证全文、声明与索引。项目自身文件为 `ProxyHub-LICENSE.txt`（Apache-2.0 标准全文）与 `ProxyHub-NOTICE.txt`（项目 NOTICE），来源于仓库根目录 `LICENSE`、`NOTICE`；第三方文件来源于仓库根目录 [`licenses/`](../licenses/README.md)，内容包括：
  - `Mihomo-COPYING.txt`：GNU GPL v3 全文；`Mihomo-NOTICE.md`：Mihomo `v1.19.34`（上游 commit `0455d0d28c4526937380505153e65a843d8612e8`）的版权、对应源码获取方式、书面要约与发布前检查清单；
  - `Node.js-LICENSE.txt`（Node.js `24.24.0`，MIT，含内置第三方声明）；
  - `Playwright-LICENSE.txt`（Playwright `1.66.0`，Apache-2.0）；
  - `Python-LICENSE.txt`（Python `3.12.16`，PSF-2.0）与 `Python-and-Debian-NOTICE.md`（Python 相关包、Debian 运行库版权位置）；
  - `Chromium-Headless-Shell-NOTICE.md`（Chromium Headless Shell `160.0.8195.19` / 构建 `chromium_headless_shell-1259`）；
  - `JavaScript-Dependencies-NOTICE.md`（服务端 72 个生产第三方包与前端打包的 `react`/`react-dom`/`scheduler` 的许可清单及文本）。
- `/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux-<arch>/LICENSE.headless_shell` 与 `ABOUT`：Chromium Headless Shell 自带完整许可与第三方组件声明，容器构建时已校验存在，请勿删除。
- `/usr/local/lib/python3.12/LICENSE.txt`、`/usr/local/lib/python3.12/site-packages/*.dist-info/` 与 `/usr/share/doc/<包名>/copyright`：Python 及 Debian 运行库的原始许可与版权声明。
- 镜像标签如实标注：项目自身采用 **Apache-2.0**；`org.opencontainers.image.licenses` 为组合 SPDX 表达式 `Apache-2.0 AND GPL-3.0-only AND MIT AND PSF-2.0 AND BSD-3-Clause`（项目自身与 Playwright 为 `Apache-2.0`，Mihomo 为 `GPL-3.0-only`，另含 Node.js、Python、Debian/Chromium 等第三方许可）；`proxyhub.mihomo.license="GPL-3.0-only"`、`proxyhub.mihomo.version`、`proxyhub.mihomo.commit`、`proxyhub.project.license="Apache-2.0"`、`proxyhub.licenses.path="/licenses"`、`proxyhub.third-party-notices="/licenses/README.md"`。**整体镜像不是单一 MIT 或 Apache-2.0 许可**；`proxyhub.project.license` 表示项目自身许可，整体镜像受组合标签与第三方许可约束。

查看镜像内许可材料与标签：

```sh
docker image inspect proxyhub/app:local --format '{{json .Config.Labels}}'
docker run --rm --entrypoint ls proxyhub/app:local -la /licenses
docker run --rm --entrypoint cat proxyhub/app:local /licenses/Mihomo-NOTICE.md
docker run --rm --entrypoint sh proxyhub/app:local -c \
  'find /ms-playwright -name LICENSE.headless_shell -ls'
```

再分发与源码提供注意事项：

- 自托管部署者仅在自有环境运行镜像不构成对外分发；**若将镜像、发布物或修改后的版本提供给第三方**，须保留 `/licenses/` 与 Chromium `LICENSE.headless_shell`，遵守 GPL-3.0（提供对应源码或有效书面要约，不添加额外限制），并继续避免在项目/镜像名称中包含 `mihomo`。
- 当前分发的 Mihomo 是上游未修改二进制；`licenses/Mihomo-NOTICE.md` 第 3/4 节的中英文书面要约已填入上游 tag/commit 源码链接、官方源码归档 URL 与摘要，以及「通过项目仓库 Issue（<https://github.com/Billin9/ProxyHub>）联系维护者」的书面索取渠道；正式对外发布前由维护者确认该渠道长期可用并保存固定源码归档，保证对应源码在分发后至少三年可得。
- 上游官方 Mihomo 镜像的 `org.opencontainers.image.licenses=MIT` 标签与源码 LICENSE/README 的 GPL-3.0 不一致；ProxyHub 以 GPL-3.0 处理并修正自身标签，需要在发布前与上游沟通并保存记录。
- 项目自身已采用 Apache-2.0 许可（仓库根 [`LICENSE`](../LICENSE)、[`NOTICE`](../NOTICE)）；选型记录、落地清单与剩余事项见 [`delivery/license-options.md`](./license-options.md)。

## 9. 常见问题排查

| 现象 | 检查 |
| --- | --- |
| 镜像内许可证、第三方声明与 Mihomo 源码获取说明在哪里 | 见 `/licenses/README.md`、`/licenses/Mihomo-NOTICE.md`、`/licenses/ProxyHub-LICENSE.txt`（项目 Apache-2.0 全文）、`/licenses/ProxyHub-NOTICE.txt` 与 `/licenses/` 下其他声明文件（第 8 节）；Chromium 自带 `LICENSE.headless_shell` 在 `/ms-playwright/` 下。 |
| 打开页面只看到未初始化引导 | 尚未初始化管理员：执行 `docker/admin-password.sh init`。 |
| 无法复制/签发订阅地址（`503 BASE_URL_REQUIRED`） | 未设置或未正确设置 `PROXYHUB_PUBLIC_BASE_URL`；需填写实际访问基址（`http://host:port` 或 `https://host`，可带路径前缀，不能含凭据/查询参数/片段/空白）。 |
| 启用内置 HTTPS 后启动失败 | `PROXYHUB_TLS_CERT_PATH` 与 `PROXYHUB_TLS_KEY_PATH` 必须同时设置；确认容器内路径存在、`proxyhub` 用户（uid 10001）可读、文件为有效 PEM 且私钥与证书匹配；启用内置 HTTPS 时 `PROXYHUB_PUBLIC_BASE_URL` 若配置必须为 `https://`。 |
| 启动报 `PROXYHUB_SUBSCRIPTION_USER_AGENT` 无效 | 该变量仅用于覆盖订阅拉取 UA，只允许可打印 ASCII 字符与空格、最长 256 字符，不能含换行（CR/LF）或其它控制字符；删除该变量或改为 Clash 兼容 UA（如 `clash.meta/1.19.34`、`ClashX/1.4.48`）后重启。 |
| 添加订阅报「订阅清单结构无效」 | 确认使用默认 Clash 兼容 UA 或 `PROXYHUB_SUBSCRIPTION_USER_AGENT` 为机场接受的 Clash 兼容 UA；ProxyHub 仅解析 Clash YAML，不支持 Base64 节点 URI 列表。 |
| 纯 HTTP 下登录后仍提示未登录 / HTTPS 反代下 Cookie 未带 `Secure` | 核对浏览器访问地址的 scheme 与 `PROXYHUB_PUBLIC_BASE_URL` 一致；纯 HTTP 部署 Cookie 不带 `Secure`，`https://` 基址或内置 TLS 下带 `Secure`；未配置基址时按请求协议判断，仅直接 TLS 或本机回环可信代理转发的 `X-Forwarded-Proto` 会被信任。 |
| 管理写请求 403 `CSRF_REJECTED` | 浏览器地址与 `PROXYHUB_PUBLIC_BASE_URL` 的 origin 不一致，或反向代理未传 `Host`/协议；核对反向代理与基址完全一致。 |
| 所有请求 503 `RECOVERY_ISOLATED` | 数据卷处于恢复隔离或设置了 `PROXYHUB_RECOVERY_ISOLATED=1`；按第 5 节在宿主机完成 `recover`（环境变量方式还需移除变量并重启）。 |
| 重启后链接仍然失效 | 撤销记录与地址永久有效，重启/重建不会恢复已撤销地址；确认是否在另一个实例/旧卷上操作。 |
| 客户端仍显示旧节点 | 客户端本地缓存未刷新：按第 7.1 节手动更新 Provider/清理缓存或重新导入；空结果不会自动清除客户端旧缓存。 |
