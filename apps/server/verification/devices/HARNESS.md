# ProxyHub 真机验证测试台（LAN 受控实例：HTTPS / 纯 HTTP 测试模式）

本测试台用于支撑验收第 12 组「设备可用性与缓存」的真机执行：在 macOS 本机启动一个**局域网可达的受控 ProxyHub 实例**，使用仓库内脱敏 fixtures 与受控执行器提供两轮排名，供协调者（小O）在 Mac 的 Clash（ClashX Meta / Clash Verge）与 iPhone 的 Quantumult X / Shadowrocket 上完成导入、刷新、缓存与撤销观察。

入口脚本：`apps/server/verification/devices/harness.ts`；本文件：`apps/server/verification/devices/HARNESS.md`。

测试台支持两种运行模式：

- **默认 HTTPS 模式**：内置测试 CA + HTTPS 反向代理，设备需临时安装并信任测试 CA（见 §3.1、§4.2、§5.1）。
- **纯 HTTP 测试模式（`--plain-http`）**：按主人要求新增，测试时不使用 HTTPS、不生成/不需要测试 CA、不装描述文件、不改钥匙串；全部测试入口经 HTTP 反向代理提供（见 §3.1.1）。**仅限临时局域网测试，不得用于正式部署。**

> 测试台**不修改产品行为**：不触碰真实数据卷、真实管理员密码、真实订阅、真实第三方线路、系统代理或系统钥匙串，也不操作任何客户端配置。`/__harness/*` 路径仅由测试台脚本层的反向代理拦截（用于测试 CA 下载或测试模式说明），其余请求原样转发真实 ProxyHub 应用，产品自身的登录、CSRF、缓存与订阅校验不放宽。

## 1. 证据分类与结论边界

| 分类 | 本测试台提供的内容 | 边界 |
| --- | --- | --- |
| 服务端 API（受控实例） | 真实 ProxyHub 服务端代码（Fastify + SQLite + 发布/链接服务）+ 测试台反向代理（默认 HTTPS 测试 CA；`--plain-http` 为纯 HTTP 测试模式）；六份配置、两轮排名、空结果、删除、小火箭链接与二维码数据 | 只证明 ProxyHub 响应、模板替换、链接生命周期与测试台辅助能力；纯 HTTP 模式仅为临时真机验证便利，不代表正式部署的传输安全要求 |
| 受控执行器 / 脱敏 fixtures | `apps/server/test/helpers/flow-test-helpers.ts` 的受控执行器 + `fixtures/datasets/sketch-round.json`、`sketch-round.round2.json`、`fixtures/sources/subscriptions/sketch-*.yaml` | **不验证真实线路**、不访问真实 Gemini 页面；两轮排名来自 fixtures |
| 真实线路 | **未使用** | 不访问任何真实第三方节点或真实凭据 |
| 真机客户端（Clash / QX / 小火箭） | 由协调者/主人按本文操作 | **真机结果只以设备上可见内容与脱敏截图为准**；不得用服务端响应、自测脚本或文件解析结果冒充真机通过 |

现有服务端核对记录见 `apps/server/verification/devices/RECORD.md`（PH26）与 `apps/server/verification/devices/record.json`；2026-12-17 真机执行结果见同目录 `REAL-CLIENT-RECORD.md`。本测试台启动后的服务端自测只作为测试台自身可用性证据，不能代替真机上可见结果与记录。

## 2. 前置条件

- 仓库根目录已安装依赖并完成构建（需要 `apps/web/dist/index.html` 与 `apps/server/dist/admin-cli.js`）：
  ```sh
  pnpm install --frozen-lockfile
  pnpm build
  ```
- Node.js 24+、`openssl`（仅默认 HTTPS 模式用于生成本次临时测试 CA 与服务器证书，本机为 OpenSSL 4.0.3；`--plain-http` 模式不生成 CA，不需要 `openssl`）。
- Mac 与 iPhone 连接同一局域网/Wi-Fi（关闭 AP 隔离）；iPhone 能访问 Mac 的 LAN IPv4。
- 本机已安装 ClashX Meta（记录版本，本机为 `v1.4.48`）或 Clash Verge（本机为 `2.5.8`）；iPhone 已安装 Quantumult X 与 Shadowrocket。
- 管理员测试密码由测试台每次启动随机生成，**仅存入临时状态目录**并通过 `admin-cli.js init` 写入临时数据目录，不是正式管理员密码。
- 测试台**不会**自动执行任何需要主人解锁/授权的系统操作（钥匙串信任、系统代理切换、安装描述文件等），这些步骤仅默认 HTTPS 模式需要，见后文，须由主人确认后执行；`--plain-http` 模式无这些步骤。

## 3. 启动、输出目录与停止

### 3.1 启动

```sh
# 默认 HTTPS 模式（默认临时状态目录，测完自动清理）
node apps/server/verification/devices/harness.ts

# 纯 HTTP 测试模式（主人要求：不装测试 CA、不改钥匙串、直接 HTTP）
node apps/server/verification/devices/harness.ts --plain-http

# 指定状态目录与端口（显式目录退出后保留，需按第 3.4 节手动清理）
node apps/server/verification/devices/harness.ts \
  --state-dir /tmp/proxyhub-device-harness-run1 \
  --port 8443 --http-port 8088

# 纯 HTTP 测试模式指定端口（仅 --http-port 监听；--plain-http 时默认 http://<LAN-IP>:8088/）
node apps/server/verification/devices/harness.ts --plain-http \
  --http-port 8088 --port 8443 \
  --state-dir /tmp/proxyhub-device-harness-http-run1
```

参数：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--state-dir <目录>` | 系统临时目录下新建 `proxyhub-device-harness-*` | 状态/输出目录；必须为空或不存在，避免覆盖旧测试数据 |
| `--plain-http` | 关闭 | **纯 HTTP 测试模式**：不生成/不需要测试 CA、不启动 HTTPS；仅用 HTTP 反向代理在 `--http-port` 提供全部入口（`/`、`/sub/*`、`/api/*`、`/__harness/*`），所有地址为 `http://<LAN-IP>:<http-port>/...`；仅限临时真机验证，不得用于正式部署（详见 §3.1.1） |
| `--port <端口>` | `8443` | 默认 HTTPS 模式：HTTPS 对外端口，反向代理监听 `0.0.0.0:<port>`，`0` 表示随机空闲端口；`--plain-http` 模式：**不监听此端口**，仅作为产品内部可信 HTTPS 基址端口用于响应体地址改写规则（默认 8443，0 按 8443 处理） |
| `--http-port <端口>` | `8088` | 默认 HTTPS 模式：仅用于 iPhone 首次下载测试 CA 的 HTTP 辅助端口（监听 `0.0.0.0`）；`--plain-http` 模式：完整 HTTP 反向代理端口（监听 `0.0.0.0`，提供全部测试入口）；`0` 表示随机端口 |
| `--lan-ip <IPv4>` | 运行时探测当前非回环 IPv4（优先 `en*`） | 指定首页基址与证书 SAN（HTTPS 模式）使用的 LAN IP；默认不写死 |
| `--keep-state` | 关闭 | 默认临时目录在退出时保留（显式 `--state-dir` 总是保留） |
| `--help` | — | 显示帮助 |

启动过程（两种模式共用数据与场景初始化）：

1. 默认 HTTPS 模式：运行时探测本机 LAN IPv4，用 `openssl` 生成临时测试 CA（有效期 2 天）与服务器证书，SAN 包含当前 LAN IP、其他检测到的非回环 IPv4、`127.0.0.1` 与 `DNS:localhost`，经 HTTPS 反向代理以 `https://<LAN-IP>:<port>/` 对外服务。纯 HTTP 模式：不生成 CA、不创建 `certs/`、不启动 HTTPS，仅启动 HTTP 反向代理以 `http://<LAN-IP>:<http-port>/` 提供全部测试入口。
2. 在状态目录内创建临时数据目录 `data/`，通过构建后的 `apps/server/dist/admin-cli.js init`（经管道输入随机测试密码）初始化管理员。
3. 启动真实 ProxyHub 应用（两种模式均只监听 `127.0.0.1` 随机端口），由测试台反向代理对外提供管理首页与订阅。
4. 添加三份脱敏 fixtures 来源，发布第 1 轮排名；创建六份配置（Clash 显式/省略 path × 上限 1/5，QX 上限 1/5）；首页上限设为 10；签发东京 03 与新加坡 03 的小火箭单节点链接与二维码 PNG；并执行一次「上限 5 签发 → 上限 1 仍有效 → 恢复 10」的隐藏场景自检。
5. 在终端打印管理地址、测试密码、连接/CA 信息（纯 HTTP 模式明确说明无需 CA）、六份完整配置地址、小火箭链接与二维码路径、控制命令速查、各场景预期客户端可见结果；同时写出 `state.json` 与 `OPERATIONS.md`。
6. 本地控制端口只监听 `127.0.0.1` 的随机端口，使用随机令牌（存入 `state.json` 的 `control`）。

### 3.1.1 纯 HTTP 测试模式（`--plain-http`，免装 CA）

主人要求真机测试时直接使用 HTTP，不安装测试 CA、不修改钥匙串/信任设置。使用 `--plain-http`：

```sh
# 默认监听 0.0.0.0:8088（可用 --http-port 指定）
node apps/server/verification/devices/harness.ts --plain-http

# 可选：指定 LAN IP、端口或状态目录
node apps/server/verification/devices/harness.ts --plain-http \
  --http-port 8088 --port 8443 \
  --lan-ip <IPv4> --state-dir <stateDir>
```

**模式行为**

1. **不生成/不需要测试 CA、不启动 HTTPS**：状态目录没有 `certs/`，`state.json` 中 `mode: "plain-http"`、`ca: null`、`httpsPort: 0`、`urlRewrite` 记录改写规则；`/__harness/ca.crt` 与 `/__harness/ca.mobileconfig` 返回 404（并说明无需 CA）。
2. **单一 HTTP 反向代理提供全部测试入口**：监听 `0.0.0.0:<http-port>`，提供 `/`、`/sub/*`、`/api/*`、`/__harness/*`（应用仍只监听 `127.0.0.1` 随机端口）。
3. **全部地址为 HTTP**：`state.json`、`OPERATIONS.md` 与启动输出中的管理首页、六份完整配置地址、专属节点地址、小火箭单节点订阅地址均为 `http://<LAN-IP>:<http-port>/...` 形式。小火箭二维码内容仍是 `ss://` 分享链接（不含 URL，保持不变）。
4. **完整配置内嵌专属节点 URL 改写（仅测试台代理层）**：
   - 产品仍以可信 HTTPS 基址 `https://<LAN-IP>:<https-port>`（由 `--port` 指定，默认 8443；纯 HTTP 模式不监听）在内部生成链接，产品代码与 HTTPS 基址校验**未修改、未放宽**；
   - 测试台 HTTP 代理层仅拦截 `GET /sub/config/<token>` 的 200 响应体，把其中精确的产品基址前缀 `https://<LAN-IP>:<https-port>` 改写为 `http://<LAN-IP>:<http-port>`（并重算 `Content-Length`）；其余字节（模板文本、BOM/CRLF、path 行、备用行等）保持不变；
   - **其他 `/sub/*` 路径**（`/sub/provider/*`、`/sub/rocket/*`、`/sub/clash/*`、`/sub/qx/*`）以及 `/`、`/__harness/*` 响应体**逐字节透传，不改写**；
   - 为让管理界面展示/复制的订阅地址同样可用，代理层还对 `/api/*` 的 2xx JSON 响应体做同一精确前缀替换（`https://<LAN-IP>:<https-port>` → `http://<LAN-IP>:<http-port>`）并重算 `Content-Length`；其他 API 字段与产品响应结构不变；
   - 改写规则同时记录在 `state.json` 顶层 `urlRewrite`、`/__harness/info`、`OPERATIONS.md` 与启动输出中。
5. **HTTP 管理入口适配（仅测试台代理层）**：
   - 当请求 `Origin` 或 `Referer` 精确等于外部 HTTP 基址 `http://<LAN-IP>:<http-port>` 时，代理将其映射为产品内部基址 origin 再转发；其他来源（含跨站 `Origin`）原样转发，仍由产品同源校验拒绝（跨站写入返回 403）；产品 CSRF/登录校验代码未修改；
   - 代理移除测试响应 `Set-Cookie` 中的 `Secure` 属性（仅纯 HTTP 测试模式），使 HTTP 管理首页/登录 Cookie 可用；产品代码仍按原逻辑生成 `Secure` Cookie；
   - 目的仅为让「全部测试入口」在纯 HTTP 测试下可操作，不改变产品安全校验边界。
6. **仅限临时测试**：纯 HTTP 无传输加密，仅限同一可信局域网内的临时真机验证；**不得用于正式部署或生产环境**。测试结束请停止测试台并删除测试配置/状态目录（见 §3.4）；本模式无需移除 CA 或关闭证书信任。

> 说明：`--plain-http` 模式下 `--port` 不监听任何端口；如有其他进程占用 8443 不影响纯 HTTP 模式。默认 `--http-port 8088`。

### 3.2 状态目录内容（默认临时目录，权限 0700）

```text
<stateDir>/
├── state.json          # 当前场景状态、入口、测试密码、六份配置地址、小火箭链接/二维码信息、控制端口（0600）
├── OPERATIONS.md        # 操作单：地址、步骤、控制命令速查、场景预期、最近命令记录（0600）
├── certs/              # 仅默认 HTTPS 模式生成；纯 HTTP 测试模式不存在此目录
│   ├── ca.crt / ca.key              # 临时测试 CA（测完必须删除）
│   ├── ca.mobileconfig              # iPhone 描述文件（可与 ca.crt 一起 AirDrop）
│   ├── server.crt / server.key      # 服务器证书（SAN 含当前 LAN IP 与 localhost）
│   └── server.ext.cnf / server.csr / ca.srl
├── qr/
│   └── <nodeKey>-<shortId>.png      # 小火箭二维码 PNG；内容为服务端返回的 qrPayload 分享链接
└── data/                            # 临时 ProxyHub 数据目录（SQLite、来源缓存、模板等）
```

> **敏感提示**：`state.json`、`OPERATIONS.md`、`qr/*.png` 与（HTTPS 模式的）`certs/` 含测试订阅地址令牌、测试管理员密码、测试 CA 私钥等，**仅用于本次临时验证**，请勿提交仓库、粘贴到公共渠道或写入正式验收记录/脱敏截图。默认临时目录退出时自动删除；显式 `--state-dir` 需按第 3.4 节清理。

### 3.3 停止

- 前台运行时按 `Ctrl-C` 触发停止；
- 或在另一终端执行控制命令：
  ```sh
  node apps/server/verification/devices/harness.ts control --state-dir <stateDir> stop
  ```
- 停止会关闭控制端口、对外反向代理（默认 HTTPS 模式含 HTTPS 反向代理与 HTTP CA 辅助端口；纯 HTTP 模式为单个 HTTP 反向代理）与 ProxyHub 应用，并释放端口。若使用默认临时目录且未指定 `--keep-state`，会**自动删除**整个临时状态目录（含临时数据；HTTPS 模式还含测试 CA）。

### 3.4 清理步骤（重要）

1. 停止测试台（见 3.3）。
2. 若使用显式 `--state-dir`，确认路径后删除（含临时数据库与二维码；HTTPS 模式还含 CA 私钥）：
   ```sh
   rm -rf <stateDir>
   ```
   默认临时目录若使用 `--keep-state`，启动输出会打印实际路径与 `rm -rf` 清理命令。
3. **iPhone**：
   - 默认 HTTPS 模式：设置 → 通用 → VPN 与设备管理 → 移除「ProxyHub 真机验证测试 CA」描述文件；设置 → 通用 → 关于本机 → 证书信任设置 → 关闭对测试 CA 的完全信任。
   - 纯 HTTP 测试模式：**无需移除/关闭任何 CA 信任**（未安装过测试 CA）；仍需退出 Quantumult X / Shadowrocket 中本次测试用配置（删除测试配置/引用与测试节点）。
4. **macOS Clash**：关闭/删除本次导入的四个测试配置（显式/省略 path × 上限 1/5）；恢复主人原有配置文件并切回原配置；确认系统代理状态与测试前一致；仅默认 HTTPS 模式下如曾在 macOS 钥匙串信任测试 CA，按第 4.2 节删除该 CA 信任记录（**删除后请重启 Clash 以清除其证书缓存**）；纯 HTTP 模式未修改钥匙串，无需此步。
5. 如测试期间对 Clash/QX/小火箭做过多余改动，按测试前备份恢复，并删除测试二维码截图/缓存中残留的测试订阅。
6. 可选只读确认：没有测试台进程/端口占用（例如 `lsof -nP -iTCP:<port> -sTCP:LISTEN` 无输出），仓库内无 `state.json`/CA/令牌等临时文件。

## 4. 本机 Mac Clash 侧步骤

> 以下操作由主人/协调者在真机上执行；测试台不会自动修改任何 Clash 配置或系统代理。**ClashX Meta 与 Clash Verge 任选其一即可**（建议使用 ClashX Meta v1.4.48 或 Clash Verge 2.5.8，以实际版本为准并记录版本号）。
>
> **纯 HTTP 测试模式（`--plain-http`）请跳过 §4.2 的 CA 信任步骤**：测试台未启动 HTTPS、未生成 CA，`OPERATIONS.md` 给出的完整配置与专属节点地址均为 `http://<LAN-IP>:<http-port>/...`；Clash 直接拉取 HTTP 地址即可，无需安装/信任任何证书、无需改钥匙串。其余步骤（备份、导入、两轮切换、path 专项、缓存观察、截图）相同。

### 4.1 先备份现有配置（必须）

1. 记录 macOS 版本、Clash 客户端名称与版本、核心版本（如 Mihomo Meta `v1.19.34`）。
2. 备份当前配置与配置目录（例如在 ClashX Meta 配置列表中导出/复制现有配置，或使用客户端“打开配置文件夹”复制整个配置目录到测试前备份位置）。记录备份路径与恢复方法。
3. 确认当前承载主人日常网络的配置名称；**不要覆盖、重命名或删除它**。建议新建独立的测试配置，测完切回原配置。
4. 记录测试前系统代理开关状态（Clash 设置中“设置为系统代理”等），测完恢复。测试台不改变系统代理。

### 4.2 让本机 Clash 信任测试 CA（仅默认 HTTPS 模式；纯 HTTP 模式跳过）

Clash/Mihomo 通过 HTTPS 拉取完整配置与内嵌 `proxy-providers` 时会校验服务器证书。测试台使用临时 CA 签发服务器证书（SAN 含当前 LAN IP），**未信任时拉取会报证书/x509 错误**。请勿关闭系统安全校验或长期保留该 CA。使用 `--plain-http` 时无需本步骤。

- 方案 A（系统钥匙串信任，推荐；需主人确认并输入管理员密码/解锁）：
  1. 取得 `<stateDir>/certs/ca.crt`（启动输出也给出 CA 名称/指纹）。
  2. 在“钥匙串访问”中双击 `ca.crt`，添加到**系统**钥匙串并设为“始终信任”；或在主人确认后执行系统命令（需管理员权限）：
     ```sh
     sudo security add-trusted-cert -d -r trustRoot \
       -k /Library/Keychains/System.keychain <stateDir>/certs/ca.crt
     ```
  3. 只添加到登录钥匙串可能不被部分 Go/Mihomo 进程采用，建议使用系统钥匙串；执行前请主人确认这是临时系统信任变更。
  4. 测试结束清理（需主人确认）：
     ```sh
     sudo security delete-certificate -c "<启动输出中的 CA 名称>" /Library/Keychains/System.keychain
     ```
     或在“钥匙串访问 → 系统”中删除该证书并移除信任设置；然后重启 Clash。
- 方案 B（客户端自带信任/校验开关，如版本提供）：
  - 若所用 Clash Verge / ClashX Meta 版本界面提供针对测试配置的“信任自签证书/允许无效证书/导入 CA”等设置，可在主人确认后**仅对测试配置临时启用**，记录具体选项名与版本；不要全局关闭校验。
  - 本机未验证 Clash Verge 2.5.8 是否提供对应开关；若界面没有可靠选项，请使用方案 A。无论采用哪种方案，都需在真机记录中写明信任方式与实际是否成功拉取。

### 4.3 导入四份 Clash 配置

1. 从测试台启动输出或 `OPERATIONS.md` 复制地址：
   - 显式 path 组：`Clash 显式上限 1`（`clashExplicit1`）、`Clash 显式上限 5`（`clashExplicit5`）；
   - 省略 path 组：`Clash 省略上限 1`（`clashOmitted1`）、`Clash 省略上限 5`（`clashOmitted5`）。
   - 默认 HTTPS 模式地址形如 `https://<LAN-IP>:<httpsPort>/sub/config/...`；纯 HTTP 模式地址形如 `http://<LAN-IP>:<httpPort>/sub/config/...`，完整配置响应内嵌的 provider 地址也已由测试台代理层改为 HTTP（见 §3.1.1）。
2. 在 Clash 客户端新建/导入这四个远程配置（粘贴各自的**完整配置地址**），分别启用/切换测试。确认没有覆盖原配置。
3. 确认首页上限为 10（测试台默认 10；如需重设执行 `control --state-dir <stateDir> limit 10`）。配置订阅仍按各自的上限 1/5 取值：上限 1 为 4 个节点，上限 5 为 18 个节点。
4. 首页管理地址：默认 HTTPS 模式为 `https://<LAN-IP>:<port>/`，纯 HTTP 模式为 `http://<LAN-IP>:<http-port>/`；管理员测试密码见 `OPERATIONS.md`。纯 HTTP 模式可直接用浏览器打开管理首页（无需 CA）；HTTPS 模式首页上限可由测试台默认值/`control ... limit 10` 核对，不必为测试单独在 Mac 浏览器改系统信任；若需在 Mac 浏览器访问 HTTPS 管理首页，请按 4.2 由主人确认临时信任测试 CA（或仅用 `curl --cacert <stateDir>/certs/ca.crt` 核对接口）。不要把密码写入截图。

### 4.4 两轮排名、上限与预期

- 第 1 轮（初始）预期节点（来自 `fixtures/datasets/sketch-round.json`）：
  - 上限 1：JP `东京 01`；SG `狮城 01`；US `西雅图 01`；DE `法兰克福 01`。
  - 上限 5：JP `东京 01、大阪 02、东京 03、东京 04、大阪 05`；SG `狮城 01、狮城 02、新加坡 03、狮城 04、新加坡 05`；US `西雅图 01、圣何塞 02、洛杉矶 03、达拉斯 04`；DE `法兰克福 01、柏林 02、柏林 03、慕尼黑 04`。
- 第 2 轮（`control ... round2`，前两名延迟互换）：
  - 上限 1：JP `大阪 02`；SG `狮城 02`；US `圣何塞 02`；DE `柏林 02`。
  - 上限 5：各地区前两名互换，其余不变（JP 以 `大阪 02、东京 01` 开头；SG 以 `狮城 02、狮城 01` 开头；US 以 `圣何塞 02、西雅图 01` 开头；DE 以 `柏林 02、法兰克福 01` 开头）。
- 两轮之间**完整配置响应字节不变**（纯 HTTP 模式下响应内嵌的 provider 地址已由代理层改写为 `http://`，两轮之间同样保持字节稳定）；客户端切换 `round1`/`round2` 后应分别验证：
  1. **整份配置重新下载**（刷新/重新导入远程配置，得到新的内嵌 provider 地址内容仍指向同一专属节点 URL）；
  2. **内嵌 Provider 手动更新**（Clash 的 providers 面板中更新 `main` / `provider/shared-provider.yaml`），节点按当轮排名变化。
- 切回 `control ... round1` 后节点应回到第 1 轮；首页上限 10 只是首页展示上限，不改变配置自身上限。

### 4.5 显式 path 与省略 path 专项（12-B）

- **显式 path 组**（`path: provider/shared-provider.yaml`，服务端原样保留，不做路径冲突检测/提示）：
  1. 导入上限 1 与上限 5 两份，记录配置路径、首次可见节点与时间；
  2. 在两者之间切换配置，记录节点列表/Provider 状态；
  3. 离线（断开网络）启动/切换，观察节点是否仍显示旧缓存；
  4. 恢复在线，手动更新 Provider / 重新下载配置，观察是否刷新为当前轮排名；
  5. 执行 `control ... empty` 后手动更新，观察空列表/旧缓存残留；再执行 `control ... round1` 恢复；
  6. 执行 `control ... delete clashExplicit5`，在客户端尝试刷新该配置与另一份上限 1 配置，记录服务端拒绝（404）与本地缓存残留；
  7. 记录客户端本地缓存文件位置/文件名（典型路径因版本而异，注意脱敏）与同 path 是否共享缓存文件的观察结果。
- **省略 path 组**（模板无 `path`，服务端不补写）：
  1. 同样导入上限 1 与上限 5 两份，记录生成的配置中无 `path` 行（可在客户端“编辑配置”或测试台 curl 核对）；
  2. 重复切换、离线/在线、手动更新、空结果、删除等步骤；
  3. 观察省略 path 时客户端是否按 URL 派生独立缓存文件、切换后是否残留旧节点；
  4. **以上客户端缓存行为只作观察记录**，无论客户端是否自动清理/隔离，都不作为 ProxyHub 失败条件；结论以设备可见内容与截图为准。
- 截图清单（脱敏后）建议：客户端版本；四份配置列表；显式/省略 path 上限 1、5 的节点列表（两轮各一次）；切换配置/离线/在线/手动更新后的节点状态；空结果与删除一份后的刷新结果与缓存文件位置；缓存残留观察。至少覆盖 12-B 的每个观察点。

### 4.6 Clash 脱敏截图要求

- 必须遮挡/裁掉：管理员密码、完整订阅 URL 中的路径令牌（保留域名/IP 与 `/sub/...` 可遮挡令牌部分）、节点密码/密码字段、CA 私钥与 `state.json` 内容、任何真实个人信息。
- 可保留：客户端与系统版本、节点显示名（脱敏 fixtures 的虚构名）、节点数量、排序、时间、错误码/状态提示（如 404/证书错误）、缓存文件名路径（确认不含令牌）。
- 建议截图文件名含时间与场景，例如 `2026-12-17_1430_clash-explicit5-round1.png`；原始截图与记录分开放置，不提交到仓库。

## 5. iPhone 端步骤

> **纯 HTTP 测试模式（`--plain-http`）无需安装/信任测试 CA**：没有描述文件可装，也无需修改「证书信任设置」。只需让 iPhone 与 Mac 连接同一 Wi-Fi，直接使用 `OPERATIONS.md` 中的 `http://<LAN-IP>:<http-port>/...` 地址（QX/小火箭直接导入该 HTTP 配置/订阅地址；小火箭二维码仍是 `ss://` 分享链接）。若某个客户端自身拦截明文 HTTP，请记录实际提示与处理方式（仅测试台临时模式）。其余操作步骤与默认 HTTPS 模式相同。以下 §5.1 仅默认 HTTPS 模式需要。

### 5.1 连接同一 Wi-Fi 与安装/信任测试 CA（仅默认 HTTPS 模式；纯 HTTP 模式跳过）

1. 确认 iPhone 与 Mac 连接同一 Wi-Fi；关闭蜂窝数据下测试（避免误判本地地址不可达）；若无法访问，检查 AP 隔离与 macOS 防火墙。
2. 用 iPhone Safari 打开启动输出中的描述文件 HTTP 地址：
   `http://<LAN-IP>:<httpPort>/__harness/ca.mobileconfig`
   （也可 AirDrop `<stateDir>/certs/ca.mobileconfig` 到 iPhone 后打开；HTTPS 地址为 `https://<LAN-IP>:<port>/__harness/ca.mobileconfig`）。
3. 允许下载描述文件。iOS 较新版本下载后需手动安装：打开 **设置 → 通用 → VPN 与设备管理**（部分系统版本在“已下载描述文件”），选择「ProxyHub 真机验证测试 CA（临时…）」并安装，按提示输入锁屏密码。
4. 打开 **设置 → 通用 → 关于本机 → 证书信任设置**，对「ProxyHub Device Harness Test CA …」开启**完全信任**（必须开启，否则 QX / Clash 类客户端会拒绝 HTTPS 订阅）。
5. 核对 CA 名称与指纹应与启动输出一致；本页专用测试台路径 `/__harness/*` 不参与产品认证。
6. 测完按第 3.4 节移除描述文件并关闭完全信任。

### 5.2 Quantumult X（12-E / 12-A / 12-C）

1. 记录 iOS 版本与 Quantumult X 版本；先备份/导出 QX 现有配置（或在测试后恢复原配置）。
2. 导入测试台的两份 QX 完整配置：
   - `QX 上限 1`（`qx1`）：完整配置地址来自启动输出/`OPERATIONS.md`；
   - `QX 上限 5`（`qx5`）：同上。
   QX 中通过配置/远程配置导入 URL（或按 QX 版本支持的方式新建配置并填入完整配置内容；若版本不支持直接远程导入整份配置，可用 curl 取得文本后粘贴到测试配置，并记录采用方式：默认 HTTPS 模式用 `curl --cacert <stateDir>/certs/ca.crt <完整配置地址>`，纯 HTTP 模式直接用 `curl <http://完整配置地址>` 无需 `--cacert`）；确认配置保留备用 `server_remote` 行（`tag=备用线路`），主 `server_remote`（`tag=主力线路`）指向该配置自身的专属节点地址（纯 HTTP 模式下完整配置中的该地址为 `http://`）。
3. 首页上限保持 10（`control ... limit 10`）。QX 的 `server_remote` 引用 `主力线路` 应分别拉到 **4 个节点（上限 1）**与 **18 个节点（上限 5）**；记录节点名与数量、时间。
4. 两轮刷新：
   - 执行 `control ... round2`，分别刷新整份 QX 配置与 `主力线路` 资源，核对上限 1 列表变为 `大阪 02 / 狮城 02 / 圣何塞 02 / 柏林 02`（按地区），上限 5 各地区前两名互换；
   - 执行 `control ... round1`，再次刷新确认回到第 1 轮。
5. 切换配置/开关测试配置、离线/在线、手动更新资源，记录节点可见变化与缓存残留。
6. 空结果与删除：
   - 执行 `control ... empty`：QX 刷新 `主力线路` 应得到空节点列表（服务端返回 200 空文本），完整配置仍为 200；记录 QX 是否保留旧缓存/旧节点（观察项）；
   - 执行 `control ... round1` 恢复；执行 `control ... delete qx5` 后，旧的 `qx5` 完整配置与专属节点地址服务端返回 404（禁止缓存），观察 QX 刷新失败提示与本地旧节点残留；`qx1` 仍可刷新为 4 个节点；
   - 如需恢复初始六份配置与链接，执行 `control ... reset`（会生成新地址与新令牌，设备需重新导入）。
7. QX 文件验证不能替代客户端实测；客户端是否自动清理/隔离缓存文件只记录，不作为 ProxyHub 通过条件。
8. 截图：QX 版本、两份配置导入、round1/round2 节点列表、切换/离线/在线/手动更新、空结果、删除后与缓存残留。脱敏要求同 4.6。

### 5.3 Shadowrocket

1. 记录 iOS 版本与 Shadowrocket 版本；备份/记录现有节点与订阅。
2. 单节点二维码内容是 `ss://` 分享链接，直接扫码导入不依赖 HTTPS 拉取，也不依赖测试 CA（纯 HTTP 模式下二维码内容与 HTTPS 模式完全相同，保持不变）；默认 HTTPS 模式若改用「单节点订阅地址」以订阅方式导入，需要按 5.1 信任测试 CA；纯 HTTP 模式的单节点订阅地址本身就是 `http://`，无需 CA。
3. 初始状态（`round1`，首页上限 10）：
   - `东京 03`：二维码 `qr/tokyo03-<shortId>.png`，对应的单节点订阅地址来自启动输出/`OPERATIONS.md`；
   - `新加坡 03`：二维码 `qr/singapore03-<shortId>.png`。
   可在 Mac 上打开 PNG 用 Shadowrocket 扫码，或 AirDrop PNG 到 iPhone / 导入单节点订阅地址；记录导入时间、节点名与短编号。
4. 仅因上限隐藏仍有效：
   - 执行 `control ... limit 1`（东京 03 被首页隐藏，但仍具有完整排名资格）：重新用已保存的东京 03 二维码/订阅地址验证仍可读取（服务端 200）且在设备上仍可见/可导入；
   - 执行 `control ... limit 10` 恢复首页上限。节点隐藏不导致链接失效。
5. 主动撤销：
   - 执行 `control ... revoke tokyo03`：旧地址立即 404，管理链接状态 `revoked`；记录设备上已保存节点副本是否仍存在（观察项）；
   - 执行 `control ... reissue tokyo03`：得到新短编号、新地址与新二维码 PNG；使用新二维码/地址导入，核对新短编号与节点名，旧地址仍 404。
6. 实际失去资格与恢复：
   - 执行 `control ... ineligible singapore03`：旧地址 404，管理链接 `revoked`/`revokedReason=eligibility_changed`；SG 排名由同出口下一候选 `新加坡 03 备用03` 接替；另一节点东京 03 的有效链接保持 200；
   - 记录设备上已导入的新加坡 03 副本残留（观察项）；
   - 执行 `control ... restore singapore03`：节点重新进入 SG 排名，但旧地址仍 404（不会自动恢复）；
   - 执行 `control ... reissue singapore03`：签发新地址/新二维码（新短编号），旧地址保持 404；导入新二维码并核对。
7. 空结果场景（`control ... empty`）：所有已签发链接返回 404 并标记 `eligibility_changed`；设备已保存节点可能残留，记录实际现象。
8. 截图：Shadowrocket 版本、单链接导入、二维码扫码导入、隐藏仍有效、撤销后旧地址失败/已保存副本、失去资格、恢复后重新签发新二维码等；脱敏要求同 4.6。

## 6. 控制命令速查（协调者用小O）

控制方式：本地控制 HTTP 端口（仅 `127.0.0.1` 随机端口 + 随机令牌）与封装好的 CLI 子命令。推荐 CLI；`state.json` 中 `control.url`/`control.token` 可用于 `curl` 调用。

```sh
# 查看当前状态（含完整配置地址、小火箭当前链接、状态；--json 输出完整控制响应）
node apps/server/verification/devices/harness.ts control --state-dir <stateDir> status
node apps/server/verification/devices/harness.ts control --state-dir <stateDir> --json status

# 刷新并导出 state.json / OPERATIONS.md；打印路径
node apps/server/verification/devices/harness.ts control --state-dir <stateDir> export
```

| 命令 | 效果 | 服务端/客户端预期 |
| --- | --- | --- |
| `round1` | 清除空结果与失去资格标记，切回第 1 轮并全量发布 | 首页 published，246 检测 / 58 可排名 / 4 地区；配置专属节点按第 1 轮；完整配置字节不变 |
| `round2` | 清除空结果与失去资格标记，切换第 2 轮并全量发布 | 各地区前两名互换；配置专属节点返回第 2 轮；完整配置字节不变 |
| `empty` | 全部候选明确受限，发布空结果 | 首页 `published_empty`，可排名 0；保留配置 provider 200 空列表（Clash `proxies: []\n`，QX 空文本），完整配置 200 且字节不变；所有小火箭链接 404 且 `eligibility_changed` |
| `limit <n>` | 修改首页个人上限（如 `limit 1`、`limit 5`、`limit 10`） | 仅首页展示变化；六份配置仍按各自 1/5 上限取值；小火箭节点资格按完整排名不受影响 |
| `delete clashExplicit5` / `delete qx5` | 删除指定配置（也可用 key、完整名称或短编号；`delete "Clash 显式上限 5"` 等） | 该配置完整配置与专属节点旧地址立即 404（no-store）；同模板另一份配置仍正常刷新（4 节点）；其余配置与首页上限不变 |
| `revoke tokyo03` | 主动撤销东京 03 当前小火箭链接 | 旧地址 404；管理链接 revoked（`harness_manual_revoke`）；改回上限不复活；设备已保存副本可能残留（观察） |
| `reissue tokyo03` | 为东京 03 签发新链接（当前无有效链接时）并生成新二维码 | 新短编号/新 URL/新 PNG（`reused=false`）；旧地址仍 404；二维码内容与 `/sub/rocket/<token>` 解码一致 |
| `ineligible singapore03` | 令新加坡 03 受限并重新发布（`ineligible` 不带参数默认新加坡 03） | 旧链接 404、revoked / `eligibility_changed`；SG 排名由 `新加坡 03 备用03` 接替；东京 03 链接保持有效 |
| `restore singapore03` | 恢复新加坡 03 资格并重新发布（不带参数默认新加坡 03） | 节点重新进入 SG 排名；旧地址仍 404，不自动恢复；需 `reissue` |
| `reissue singapore03` | 恢复后重新签发新加坡 03 新链接与新二维码 | 新短编号/新 URL/新 PNG；旧地址仍 404 |
| `restart` | 重启 ProxyHub 应用实例（同一临时数据目录、同一监听端口；HTTPS 模式证书不变） | 配置、发布状态、删除状态、小火箭链接与管理会话保持；期间短暂 503 |
| `reset` | 关闭应用、清空临时数据目录并重建初始场景（保留同一测试密码与端口；HTTPS 模式 CA 不变，纯 HTTP 模式无 CA） | 六份配置与小火箭链接全部重新签发（旧地址 404）；首页回 round1/上限 10；二维码目录重新生成；`appRestarts` 归零 |
| `stop` | 停止测试台 | 按 3.3/3.4 清理（默认自动删除临时目录） |
| `help` | 列出命令 | — |

直接调用控制端口示例（令牌从 `state.json` 的 `control.token` 读取，仅本机）：

```sh
TOKEN=$(node -e "console.log(require(process.argv[1]+'/state.json').control.token)" <stateDir>)
curl -sS -X POST http://127.0.0.1:<controlPort>/command \
  -H 'Content-Type: application/json' -H "X-Harness-Control-Token: $TOKEN" \
  -d '{"command":"round2"}'
```

说明：

- 所有命令串行执行；`round1`/`round2` 会**清除** `empty` 与 `ineligibleNodes` 标记并恢复完整排名（`reset` 则重建全部令牌）。若在空结果/失去资格后切轮，失效的小火箭链接不会自动复活，需要用 `reissue` 重新签发。
- 每次状态变化都会更新 `state.json` 与 `OPERATIONS.md`；`OPERATIONS.md` 始终反映最新地址、二维码路径、历史撤销记录与当前统计。

## 7. 场景与验收条目对照（12-A–E）

> 纯 HTTP 测试模式下 12-A–E 的控制行为与服务端响应与默认模式一致，区别仅是地址为 `http://<LAN-IP>:<http-port>/...`、无需安装/信任测试 CA，且 `/sub/config/*` 响应内嵌的专属节点 URL（以及 `/api/*` 2xx JSON 中的内部地址）由测试台代理层改写为 HTTP（其他 `/sub/*` 不变）。真机证据仍须按原要求以设备可见内容与脱敏截图为准。

| 条目 | 测试台支撑内容 | 真机需观察/记录 |
| --- | --- | --- |
| 12-A（两轮排名/上限） | `round1`/`round2` 切换；六份配置（Clash/QX × 上限 1/5）；首页 `limit 10`；完整配置字节稳定与内嵌 provider 刷新 | Clash 与 QX 分别导入上限 1/5，首页设 10；整份重新下载与内嵌 provider/`server_remote` 手动更新后节点清单（两轮）；版本、时间、截图 |
| 12-B（Clash path 与缓存） | 显式 `path: provider/shared-provider.yaml` 原样保留；省略 path 不补写；切换/离线/在线/更新/空结果/删除控制 | 同一时段 Clash 真机界面切换、离线启动、在线刷新、手动更新、空结果与删除后的节点/缓存残留；记录缓存路径与观察结果（不作通过条件） |
| 12-C（空结果与删除） | `empty` 后 provider 200 空列表、完整配置 200 不变、小火箭 404；`delete clashExplicit5`/`qx5` 后旧地址 404 no-store、幸存配置刷新 | 客户端刷新失败提示与旧缓存/本地副本残留观察；分别记录服务端拒绝与客户端残留 |
| 12-D（小火箭） | 单节点链接/二维码（文本=服务端 `qrPayload` 一致）；隐藏场景自检；`revoke`/`reissue`；`ineligible`/`restore`/`reissue`；空结果链接失效 | Shadowrocket 单链接/扫码导入、仅上限隐藏仍有效、主动撤销后已保存副本、失去资格与恢复后重新签发；版本、节点名、短编号、时间、截图 |
| 12-E（QX 与缓存） | QX 完整配置 BOM/CRLF/备用行保真；`server_remote` 指向专属节点；两轮、空结果、删除控制 | QX 两份配置导入与 `server_remote` 节点数（4/18）、两轮刷新、开关/离线/在线/手动更新、空结果/删除后缓存残留；QX 文件验证不能替代客户端实测 |

## 8. 常见问题

- **端口被占用**：启动报错会指出 `host:port`；默认 HTTPS 模式改用 `--port 8444 --http-port 8089` 等；纯 HTTP 模式只有 `--http-port` 监听，改用 `--http-port 8089` 等，并同步更新设备导入地址（以新启动输出/`OPERATIONS.md` 为准）。纯 HTTP 模式下 `--port` 不监听任何端口。
- **iPhone 打不开地址**：确认同一 Wi-Fi、LAN IP 为当前接口地址（启动输出与 `/__harness/info` 可核对）、AP 隔离关闭、macOS 防火墙允许入站连接；必要时用 `--lan-ip <IPv4>` 显式指定。LAN IP 变化后需重启测试台；默认 HTTPS 模式还需在 iPhone 重新安装新 CA（证书 SAN 与基址会变），纯 HTTP 模式无需 CA，直接用新 `http://<LAN-IP>:<http-port>/` 地址即可。
- **纯 HTTP 模式是否需要装 CA/改钥匙串？** 不需要。`--plain-http` 不生成/不需要测试 CA、不启动 HTTPS、不提供 `.mobileconfig`（访问 `/__harness/ca.mobileconfig` 返回 404）；iPhone/Mac 直接使用 `http://` 地址，请勿修改钥匙串或证书信任设置。
- **纯 HTTP 模式为什么完整配置里是 http 地址？** 产品内部仍以可信 HTTPS 基址 `https://<LAN-IP>:<https-port>` 生成链接（代码与校验未改），仅测试台 HTTP 代理层对 `/sub/config/*` 的 200 响应与 `/api/*` 的 2xx JSON 响应做精确前缀改写为 `http://<LAN-IP>:<http-port>`，其余 `/sub/*` 响应逐字节透传；规则见 §3.1.1 与 `state.json.urlRewrite`。
- **纯 HTTP 模式能用于正式部署吗？** 测试台本身只用于临时真机验证，不得用于正式部署。产品自 2026-12-18 起默认支持明文 HTTP 直接部署（可选内置 HTTPS 挂载证书路径）；纯 HTTP 无传输加密，仅建议在受信任内网/私有网络/本机使用，公网仍建议使用 HTTPS（内置 TLS 或反向代理）与可信证书。
- **iPhone 安装描述文件后仍报证书错误（仅默认 HTTPS 模式）**：必须完成「关于本机 → 证书信任设置」的完全信任；删除重装描述文件后需重新开启信任。
- **Clash 拉取报证书错误（仅默认 HTTPS 模式）**：确认已按 4.2 在系统钥匙串信任测试 CA（或客户端支持的测试信任方式），并在信任后重启客户端或重新拉取；仍失败时记录客户端/核心版本与错误信息，不要关闭系统校验。纯 HTTP 模式不使用证书，无需此步骤。
- **描述文件未出现（仅默认 HTTPS 模式）**：iOS 较新版本在“设置 → 通用 → VPN 与设备管理 → 已下载描述文件”中手动安装；尝试重新用 Safari 下载或通过 AirDrop 打开 `.mobileconfig`。
- **客户端显示旧节点/缓存残留**：服务端已返回空列表或 404，但客户端可能仍保留本地缓存；请按观察项记录，不作为 ProxyHub 失败条件；不要提交包含令牌/凭据的缓存或截图。
- **需要重新开始整套场景**：执行 `control ... reset`（新配置令牌与新链接，旧地址全部失效），或停止后用新状态目录重新启动。
- **测试台专属端点**：默认 HTTPS 模式下 `/__harness/`（HTTPS）与 HTTP 辅助端口的 `/__harness/*`、根路径重定向由脚本层处理，HTTP 辅助端口不转发产品 API；纯 HTTP 模式下单个 HTTP 反向代理同时处理 `/__harness/*` 与产品入口（`/`、`/sub/*`、`/api/*`）。无论哪种模式，都仅限临时测试，正式部署与生产环境不应使用本测试台、纯 HTTP 模式或临时测试 CA。
