# ProxyHub

给有多个代理订阅的用户一个开源、自托管的筛选工具。仓库现包含完整后端（订阅源缓存、安全拉取、节点转换、模板解析、调度、Mihomo 隔离探测、无头 Chromium Gemini 判定、去重排名、原子发布与回退、链接分发、配置订阅、管理员认证）与响应式管理页面（默认同源真实 HTTP 接口，`?mock=` 可切换演示模拟接口），并提供单容器 Docker 镜像（Node 应用 + Mihomo + 无头 Chromium）。

完整设计方案、交互草图与验收清单位于主工作区的 `docs/designs/`（未纳入本仓库提交）；与实现直接相关的约定已沉淀在 `packages/contracts/`。

## 选型与理由

当前仓库没有既有代码或依赖约定，按「单个 Docker 容器、个人自托管、最简单可靠且可测试」选择：

| 领域 | 选型 | 理由 |
| --- | --- | --- |
| 语言与运行时 | Node.js >= 24、TypeScript（ESM、严格模式） | 前后端同语言，后续无头 Chromium 探测可直接使用 Playwright 的 Node 生态；Node 24 内置 `node:test`、`fetch` 与 `node:sqlite`，减少工具链数量。 |
| 包管理 | pnpm workspace（`pnpm@10.32.1`） | 单一仓库内拆分共享契约、后端、前端；锁文件固定版本，便于镜像构建复现。 |
| 后端 | Fastify 5 + `@fastify/static` | 轻量、类型完善；适合单进程提供管理 API、订阅响应与前端静态文件；内置 JSON Schema 校验与钩子，方便后续加鉴权、限流和幂等。 |
| 前端 | React 19 + Vite 8 | 管理页面交互复杂（多弹窗、键盘可达性、多标签独立性），组件化更稳；Vite 构建产物由后端同源托管。 |
| 持久化 | 数据卷目录 + SQLite 文件（约定 `proxyhub.sqlite`） | 单容器无需外部数据库；后续存储任务在约定目录内落地。骨架只创建目录，不建库。 |
| 测试 | `node --test` + TypeScript 原生类型剥离 | 无需额外测试框架；契约与 HTTP 接口测试直接运行 TS。 |
| 构建 | `tsc` 编译 contracts/server，Vite 构建 web | 产物直接由 Node 运行，容器内不需要 dev 依赖或 tsx。 |

## 快速开始（干净环境）

要求：Node.js >= 24、pnpm 10（`corepack enable` 或已安装 pnpm）。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm admin init      # 首次初始化管理员密码（交互输入两次，不回显）
PROXYHUB_PUBLIC_BASE_URL=http://127.0.0.1:8787 pnpm start
```

启动后（默认明文 HTTP，无需证书或反向代理；`PROXYHUB_PUBLIC_BASE_URL` 设为客户端实际访问地址才能签发/复制订阅链接，可带路径前缀；未设置时服务仍可启动与读取已有订阅，但签发/复制返回 `503 BASE_URL_REQUIRED`）：

- 打开 <http://127.0.0.1:8787/>：ProxyHub 管理页面（默认访问同源真实 HTTP 接口；使用 `?mock=` 可进入离线演示场景，详见 [`apps/web/README.md`](apps/web/README.md)）。
- 示例接口：<http://127.0.0.1:8787/api/sample>
- 健康检查：<http://127.0.0.1:8787/api/health>
- 可选 HTTPS（挂载证书路径）：同时设置 `PROXYHUB_TLS_CERT_PATH` 与 `PROXYHUB_TLS_KEY_PATH` 为 PEM 证书链/私钥路径，并把 `PROXYHUB_PUBLIC_BASE_URL` 改为 `https://…`，应用即直接以 HTTPS 监听；仅设置其一、文件缺失/不可读或格式非法时启动失败（不会回落 HTTP）。外部 HTTPS 反向代理（应用仍为 HTTP，访问基址 `https://…`）同样支持。
- 安全提示：纯 HTTP 下管理密码、会话 Cookie 与订阅令牌明文传输，仅建议在受信任内网/私有网络/本机使用；公网或不可信网络请使用内置 HTTPS 或反向代理。

停止：在终端按 `Ctrl+C`（服务会优雅关闭）。

首次部署需要先设置管理密码（没有默认密码；未初始化时管理功能不开放）：

```sh
pnpm admin init    # 交互输入两次管理密码；忘记密码时用 pnpm admin reset
```

初始化与重置也提供宿主机 Docker 交互入口 `docker/admin-password.sh init|reset`（见 [`docker/README.md`](docker/README.md)）。管理认证接口（`GET /api/session`、`POST /api/sessions`、`DELETE /api/sessions/current`、`PUT /api/password`）、会话 Cookie 与跨站写入校验见 [`packages/contracts/http-api.md`](packages/contracts/http-api.md)。

恢复历史备份卷前须先在宿主机隔离服务并停止对外端口，再使用宿主机交互入口 `pnpm recovery`（`node apps/server/dist/recovery-cli.js`）或 `docker/recovery.sh` 完成隔离、核对可信状态记录与确认换发；隔离期间全部 HTTP 请求返回 `503 RECOVERY_ISOLATED`。操作说明、影响范围与校验规则见 [`apps/server/src/recovery/README.md`](apps/server/src/recovery/README.md)。正常原卷重启、日常改密与忘记密码重置不触发隔离或换发。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PROXYHUB_HOST` | `0.0.0.0` | 对外监听地址。默认明文 HTTP，可选内置 HTTPS（证书路径）或由反向代理提供 HTTPS。 |
| `PROXYHUB_PORT` | `8787` | 对外监听端口（管理页面、管理 API 与后续订阅地址共用）。 |
| `PROXYHUB_DATA_DIR` | `./data`（本地） | 持久化目录；容器约定为 `/data`。启动时自动创建并检查可读写。 |
| `PROXYHUB_WEB_DIR` | `apps/web/dist` | 前端构建产物目录；一般无需设置，仅在镜像布局不同时覆盖。 |
| `PROXYHUB_PUBLIC_BASE_URL` | 未设置 | 部署者指定的访问基址（`http://` 或 `https://`，可带路径前缀）。配置后管理写入只接受该来源，订阅地址使用该基址生成；默认 HTTP 部署建议设为实际访问地址（如 `http://192.168.1.10:8080`）。启用内置 HTTPS 时若配置则必须为 `https://`；未配置时不能签发/复制链接地址（`503 BASE_URL_REQUIRED`）。 |
| `PROXYHUB_TLS_CERT_PATH` / `PROXYHUB_TLS_KEY_PATH` | 未设置 | 可选内置 HTTPS：两者同时设置为 PEM 证书链与私钥路径时以 HTTPS 监听（仅设置其一、文件缺失/不可读或格式非法启动失败，不回落 HTTP）；两者均未设置时默认明文 HTTP。 |
| `PROXYHUB_SUBSCRIPTION_USER_AGENT` | `clash.meta/1.19.34` | 订阅源拉取请求专用 `User-Agent`（仅用于订阅拉取，不影响健康检查、探测等其它 HTTP 请求）。默认 Clash 兼容 UA：产品仅解析 Clash YAML，机场常按请求 UA 选择格式（自报其它 UA 可能返回 Base64 节点 URI 列表）。未设置或仅空白用默认值；非空值 trim 后生效（如 `ClashX/1.4.48`）；仅允许可打印 ASCII 字符与空格，禁止 CR/LF 与控制字符，最长 256 字符，不要填含换行的值，非法值启动失败（fail-closed）。 |
| `PROXYHUB_RECOVERY_ISOLATED` | 未设置 | 宿主机强制恢复隔离开关：`1`/`true`/`yes` 时无论卷内状态如何均拒绝全部外部请求（`503 RECOVERY_ISOLATED`），直到移除变量并重启；用于挂载旧备份卷前隔离服务。 |
| `PROXYHUB_MIHOMO_BINARY` / `PROXYHUB_EGRESS_URL` / `PROXYHUB_LATENCY_URL` / `PROXYHUB_GEMINI_URL` / `PROXYHUB_GEOIP_URL_TEMPLATE` | `/usr/local/bin/mihomo` / 见 `docker/README.md` | 真实探测运行时配置（Mihomo 路径、出口/延迟/Gemini/GeoIP 目标）；仅 `pnpm start`（`index.ts`）启用真实探测执行器，单元测试默认使用注入执行器。 |

开发时可只启动后端并另开 Vite 开发服务器：

```sh
pnpm --filter @proxyhub/server run build && pnpm start
# 另一个终端（Vite 已配置 /api 代理到 127.0.0.1:8787）
pnpm --filter @proxyhub/web run dev
```

## 最小验证命令

```sh
pnpm typecheck   # 契约、后端（含测试）、前端类型检查
pnpm test        # 先构建，再运行契约测试、后端 HTTP 测试（node --test）与前端界面测试（Vitest）
pnpm test:core   # 筛选、模板与导入核心测试（CI 同步执行）
pnpm check       # typecheck + test
pnpm check:public # 公开内容/敏感信息与第三方声明检查
uv run fixtures/tools/validate_fixtures.py # 脱敏 fixtures 校验

# PH25 故障验收（临时数据卷 + 受控执行器 + 虚拟时钟，约 6 秒；需先 pnpm build）
node apps/server/verification/faults/run.ts

# PH29 干净环境 Docker 生命周期复验（启动/访问基址（复验使用测试 CA 的 HTTPS 反向代理）/数据卷/管理员初始化/
# 订阅导入/重启与重建/旧备份两条恢复路径；审计约 10 秒 + 镜像构建）
uv run apps/server/verification/delivery/run.py
```

持续集成（GitHub Actions）见 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)：构建后依次执行筛选/模板/导入核心测试、全量 `pnpm check`、脱敏 fixtures 校验、`pnpm check:public` 与浏览器 e2e。

## 交付与自托管文档

当前阶段（2026-12-18 维护者决定）：暂缓/不公开发布，处于私有仓库（`Billin9/ProxyHub`）部署测试期；全部改动已合并 `master` 并推送至私有仓库，未公开仓库、未打 tag、未发布公开镜像。剩余真实验证由维护者私有部署体验中自行验证（保留未验证标注）；正式公开发布前须完成许可收尾（B-03）并由维护者决定是否及何时发布，详见 [`delivery/release-readiness.md`](delivery/release-readiness.md)。

- 13 组验收对照表（含未验证项与复测方法）：[`delivery/acceptance-matrix.md`](delivery/acceptance-matrix.md)
- Docker 部署、重启与旧备份恢复（可公开自托管说明及能力边界）：[`delivery/deployment-and-recovery.md`](delivery/deployment-and-recovery.md)
- 脱敏示例索引：[`delivery/sanitized-examples.md`](delivery/sanitized-examples.md)
- 维护者发布前检查结果与待解决问题：[`delivery/release-readiness.md`](delivery/release-readiness.md)
- 许可证与第三方声明：ProxyHub 项目自身采用 **Apache-2.0** 许可（根 [`LICENSE`](LICENSE)、[`NOTICE`](NOTICE)；选型记录见 [`delivery/license-options.md`](delivery/license-options.md)）。第三方组件与分发许可核对见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)；随镜像分发的许可证全文与声明见 [`licenses/README.md`](licenses/README.md)（镜像内 `/licenses/`，项目 `LICENSE`/`NOTICE` 为 `/licenses/ProxyHub-LICENSE.txt`、`/licenses/ProxyHub-NOTICE.txt`）。镜像包含 GPL-3.0-only 的 Mihomo，整体镜像不是单一 Apache-2.0 许可，已随镜像分发 GPL 全文、源码获取说明与第三方声明（官方镜像标签写 MIT 且未附带许可证文本，仍需与上游沟通）。
- PH29 干净环境复验记录：[`apps/server/verification/delivery/RECORD.md`](apps/server/verification/delivery/RECORD.md)

手工冒烟（服务已启动时）：

```sh
curl -sS http://127.0.0.1:8787/api/health
curl -sS http://127.0.0.1:8787/api/sample
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/
```

## 目录结构与模块独立改动范围

```text
.
├── packages/contracts/          # @proxyhub/contracts：跨端类型、常量、校验、示例与约定文档
│   ├── src/                     # 唯一事实来源（ids/limits/source/verdict/task/publish/runtime/api/examples）
│   ├── test/                    # 契约测试
│   ├── README.md                # 数据与状态约定（务必先读）
│   ├── http-api.md              # HTTP 接口约定
│   └── runtime.md               # 启动入口、监听范围、持久化目录（与 PH03 的约定）
├── apps/server/                 # 后端：HTTP、静态托管；后续扩展调度、存储、探测、认证
│   ├── src/                     # index.ts 启动入口、app.ts 路由注册、config.ts、data-dir.ts
│   └── test/
├── apps/web/                    # 前端：React + Vite；PH09 单页框架、登录/改密与三个业务区域接入位（说明见 apps/web/README.md）
│   └── src/
├── package.json                 # 根脚本（build/start/typecheck/test/check）
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

各模块的独立改动范围：

| 模块 | 归属 | 独立改动范围 |
| --- | --- | --- |
| `packages/contracts/` | 前后端共享 | 公共类型、常量、纯校验函数、示例与契约文档。修改会影响 server、web 与后续任务，尽量只做向后兼容的新增；破坏性改名需同步更新测试与文档。 |
| `apps/server/` | 后端 | 只改后端目录。后续建议按业务拆分 `src/routes/`、`src/storage/`、`src/scheduling/`、`src/probe/`、`src/auth/`，各任务只碰自己的目录。 |
| `apps/web/` | 前端 | 只改前端目录。通过 `@proxyhub/contracts` 与 `/api/*` 编程，不依赖后端内部文件。 |
| 共享入口 | 尽量少动 | 根 `package.json`、`pnpm-workspace.yaml`、`apps/server/src/app.ts`（路由注册）、`packages/contracts/src/index.ts`（导出）。需要新增时集中在末尾少量追加，避免重排与大范围格式化，降低并行工作树合并冲突。 |

并行任务注意：主工作区的方案、草图和验收清单在 `docs/designs/` 下，尚未提交，不在各 child worktree 中；分派前已核对可直接读取主工作区绝对路径，不要把这批 `docs/` 复制进仓库提交。

## 与 PH03 的约定（摘要）

详见 [`packages/contracts/runtime.md`](packages/contracts/runtime.md)：

- **启动入口**：构建后执行 `node apps/server/dist/index.js`（根脚本 `pnpm start`）。
- **监听范围**：应用对外监听 `0.0.0.0:8787`（`PROXYHUB_HOST` / `PROXYHUB_PORT` 可覆盖），同端口提供页面、`/api/*` 与订阅地址；默认明文 HTTP，可选内置 HTTPS（`PROXYHUB_TLS_CERT_PATH`/`PROXYHUB_TLS_KEY_PATH`）或外部反向代理终止 TLS。Mihomo 控制端口与探测监听器仅绑定容器内 `127.0.0.1`，不得向宿主机发布。
- **持久化目录**：容器内约定 `PROXYHUB_DATA_DIR=/data` 并挂载数据卷；目录下约定 `proxyhub.sqlite`、`sources/`、`templates/`、`mihomo/`。

## 检测用时与复测

默认轻量并发 12、浏览器并发 3、同节点 1 页，示例容器内存上限 2 GiB。单页 30 秒，单项有效执行时间默认 60 秒，浏览器排队只计入 30 分钟整轮时限。暂时性未知默认最多复测一次，设置 `PROXYHUB_UNKNOWN_RETRIES=0` 可关闭。“本轮检测结果”展示最终未知原因、复测恢复数及平均耗时。参数与升级注意事项见[部署说明](delivery/deployment-and-recovery.md)，本地对照数据见[检测性能验证](apps/server/verification/pipeline/PERF.md)。

## 后续接续

- 数据与状态模型（来源与版本、任务范围、网页判定、排名资格、发布批次、上限、短编号、请求标识，以及未发布 / 已发布空结果 / 沿用旧版 / 暂停分发示例）：[`packages/contracts/README.md`](packages/contracts/README.md)
- HTTP 接口约定与示例接口：[`packages/contracts/http-api.md`](packages/contracts/http-api.md)
- 运行时与 PH03 约定：[`packages/contracts/runtime.md`](packages/contracts/runtime.md)

## 当前未实现（属于后续任务）

- 前端已接入真实 HTTP 接口（`apps/web/src/api/http.ts`），覆盖认证、订阅源管理、首页快照/偏好/快捷地址/小火箭/管理链接与配置订阅；`?mock=` 仅用于离线演示场景。
- 单容器应用镜像位于 `docker/Dockerfile`（Node 24 运行时 + 应用 + Mihomo v1.19.34 + Playwright 1.66.0 无头 Chromium），入口默认启动应用；镜像保留 `admin-cli.js` 与 `recovery-cli.js` 构建产物，部署、环境变量、反向代理参考配置与自检见 [`docker/README.md`](docker/README.md)，受控网络端到端验证见 [`apps/server/verification/e2e/RECORD.md`](apps/server/verification/e2e/RECORD.md)。
- 数据库迁移、持久化建库与短事务接口已由 PH04 实现（当前 schema 版本 6，新增可空探测诊断列，升级前请备份完整数据卷）；旧备份隔离恢复与链接换发流程已由 PH24 实现（`apps/server/src/recovery/`，迁移 `5:recovery-isolation`），宿主机入口为 `pnpm recovery` 与 `docker/recovery.sh`，隔离期间全部 HTTP 请求返回 `503 RECOVERY_ISOLATED`。
- PH25 故障验收脚本、发布版本与令牌对照表、脱敏日志与复现矩阵位于 `apps/server/verification/faults/`（入口 `run.ts`，报告 `RECORD.md`，原始记录 `record.json`），覆盖缓存回退、发布一致性、断电与旧卷恢复、撤销与分发权限及 13-B 早到通过/中断；运行前需 `pnpm build`。
- PH27 受控环境下的单容器压测（200/2,000 候选、1/10/100 份订阅、浏览器并发 1/2/4、慢源/超限/异常压缩、10,000 行渲染、早到通过与整轮中断）已完成，脚本与 arm64/amd64 记录见 [`apps/server/verification/load/`](apps/server/verification/load/RECORD.md)。
- 真实第三方线路：B-02 修复后复测（2026-12-17，分支 `Billin9/anytls-compat`）已支持 Clash/QX/Shadowrocket 的 AnyTLS 协议、字符串端口规范化与同源重复连接身份保留最后一条去重；使用只读真实 provider（39 条 AnyTLS 去重为 36）经产品链路完成真实 Gemini 判定/排名/发布与四种导出逐字段校验（32 可访问、0 受限、4 未知，31 节点/14 地区，`published_new`；真实受限/验证码/登录拦截反例**未遇到/未验证**）。第 12 组真机客户端已验证（受控 fixtures），真实设备真实线路缓存、真实长时间高负载、真实第三方订阅服务端过期/403、真实 amd64 原生硬件（R-01）、真实屏幕阅读器/字体放大（R-02）与真实宿主机断电/写满仍未验证；按 2026-12-18 维护者决定，上述剩余真实验证由维护者私有部署体验中自行验证（保留未验证标注），详见 [`delivery/acceptance-matrix.md`](delivery/acceptance-matrix.md)、[`delivery/release-readiness.md`](delivery/release-readiness.md) 与 [`apps/server/verification/real-line/RECORD.md`](apps/server/verification/real-line/RECORD.md)。
- 项目自身采用 Apache-2.0 许可（根 [`LICENSE`](LICENSE) 与 [`NOTICE`](NOTICE)）；Mihomo GPL-3.0 分发合规材料与第三方声明已随镜像 `/licenses/` 准备，`licenses/Mihomo-NOTICE.md` 已填入上游源码链接与项目仓库 Issue 联系渠道，正式公开发布前仍需维护者确认该渠道并保存源码归档、与上游沟通元数据冲突（当前私有测试期不阻塞），详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
