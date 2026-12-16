# ProxyHub

给有多个代理订阅的用户一个开源、自托管的筛选工具。本仓库已包含 **PH01 工程骨架** 与 **PH09 管理页面框架**：可启动的前后端骨架、接口与数据约定、响应式单页/登录/改密界面与三个业务区域的模拟接入位；其余业务功能由后续任务按任务卡实现。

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
pnpm start
```

启动后：

- 打开 <http://127.0.0.1:8787/>：ProxyHub 管理页面（当前使用模拟接口，演示密码与场景参数见 [`apps/web/README.md`](apps/web/README.md)）。
- 示例接口：<http://127.0.0.1:8787/api/sample>
- 健康检查：<http://127.0.0.1:8787/api/health>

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
| `PROXYHUB_HOST` | `0.0.0.0` | 对外监听地址。容器内默认监听所有接口，由反向代理提供 HTTPS。 |
| `PROXYHUB_PORT` | `8787` | 对外监听端口（管理页面、管理 API 与后续订阅地址共用）。 |
| `PROXYHUB_DATA_DIR` | `./data`（本地） | 持久化目录；容器约定为 `/data`。启动时自动创建并检查可读写。 |
| `PROXYHUB_WEB_DIR` | `apps/web/dist` | 前端构建产物目录；一般无需设置，仅在镜像布局不同时覆盖。 |
| `PROXYHUB_PUBLIC_BASE_URL` | 未设置 | 部署者指定的可信基址（HTTPS，可带路径前缀；仅回环地址允许 http 用于本地来源校验）。配置后管理写入只接受该来源；订阅地址生成使用其可信 HTTPS 形式，未配置 HTTPS 基址时不能签发/复制链接地址。 |
| `PROXYHUB_RECOVERY_ISOLATED` | 未设置 | 宿主机强制恢复隔离开关：`1`/`true`/`yes` 时无论卷内状态如何均拒绝全部外部请求（`503 RECOVERY_ISOLATED`），直到移除变量并重启；用于挂载旧备份卷前隔离服务。 |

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
pnpm check       # typecheck + test
```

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
- **监听范围**：应用对外监听 `0.0.0.0:8787`（`PROXYHUB_HOST` / `PROXYHUB_PORT` 可覆盖），同端口提供页面、`/api/*` 与后续订阅地址；HTTPS 由反向代理终止。Mihomo 控制端口与探测监听器仅绑定容器内 `127.0.0.1`，不得向宿主机发布。
- **持久化目录**：容器内约定 `PROXYHUB_DATA_DIR=/data` 并挂载数据卷；目录下约定 `proxyhub.sqlite`、`sources/`、`templates/`、`mihomo/`。

## 后续接续

- 数据与状态模型（来源与版本、任务范围、网页判定、排名资格、发布批次、上限、短编号、请求标识，以及未发布 / 已发布空结果 / 沿用旧版 / 暂停分发示例）：[`packages/contracts/README.md`](packages/contracts/README.md)
- HTTP 接口约定与示例接口：[`packages/contracts/http-api.md`](packages/contracts/http-api.md)
- 运行时与 PH03 约定：[`packages/contracts/runtime.md`](packages/contracts/runtime.md)

## 当前未实现（属于后续任务）

- 管理认证后端已实现（Argon2id 密码哈希、会话 Cookie、限流、跨站来源校验、宿主机 CLI 初始化/重置）；前端目前仍使用模拟认证接口，接入真实接口由后续任务完成。
- 订阅源管理、检测调度、Mihomo/浏览器探测、模板解析、配置订阅与链接签发等业务接口尚未实现；前端已交付框架与三个业务区域接入位（见 [`apps/web/README.md`](apps/web/README.md)）。
- 容器镜像内接入真实应用、多架构构建与 compose 示例由 PH23 实现；当前 `docker/` 只含 PH03 运行环境与 PH13 宿主机管理密码入口脚本。
- 数据库迁移、持久化建库与短事务接口已由 PH04 实现（当前 schema 版本 5）；旧备份隔离恢复与链接换发流程已由 PH24 实现（`apps/server/src/recovery/`，迁移 `5:recovery-isolation`），宿主机入口为 `pnpm recovery` 与 `docker/recovery.sh`。
