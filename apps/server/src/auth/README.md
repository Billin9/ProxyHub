# 管理认证与权限（PH13）

本目录实现单管理员密码认证、会话管理与管理接口守卫。HTTP 契约见 `packages/contracts/http-api.md`，环境变量与宿主机入口见 `packages/contracts/runtime.md`。

## 文件

| 文件 | 作用 |
| --- | --- |
| `password.ts` | Node.js 内置 `crypto.argon2` 的 Argon2id 加盐哈希（默认 m=19 MiB、t=2、p=1，PHC 格式）与校验、密码长度策略 |
| `session.ts` | 32 字节随机会话令牌、SHA-256 摘要、Cookie 构造（`HttpOnly; SameSite=Strict`，`Secure` 随访问 scheme 设置，保持登录 30 天 `Max-Age=2592000`）与清除 |
| `rate-limit.ts` | 按客户端地址的登录失败限流（默认连续 3 次失败锁定 30 秒） |
| `origin.ts` | 管理写入来源校验（访问基址或同源 Host/代理头；拒绝缺失、`null`、跨站与 `Sec-Fetch-Site: cross-site`） |
| `service.ts` | `AuthService`：会话状态、登录、退出、改密；改密与登录创建在短事务内核对凭据/会话 |
| `guard.ts` | `registerAuthGuard`：统一保护已匹配的 `/api/*` 路由（`config.public` 标记公开接口）并校验写请求来源 |
| `routes.ts` | `/api/session`、`/api/sessions`、`/api/sessions/current`、`/api/password` 路由 |
| `admin-cli.ts` | 宿主机 `init` / `reset` 命令核心逻辑（交互式不回显；非交互可管道输入） |

## 接入约定（供后续管理接口任务）

- 新增管理路由直接注册在 `/api/*` 下即可自动受 `registerAuthGuard` 保护；处理函数中可通过 `request.adminSession` 读取当前会话记录（仅在守卫通过后非空）。
- 只有健康检查、示例、会话状态与登录接口使用 `{ config: { public: true } }`；不要把管理数据接口标记为公开。
- 订阅地址及其令牌不得注册在 `/api/*` 下，也不要读取 `proxyhub_session` Cookie；管理守卫只接受该 Cookie 中的会话令牌。
- 管理写请求必须带 `Origin`（或 `Referer`）且与 `PROXYHUB_PUBLIC_BASE_URL` 或请求同源一致；`app.inject` 测试需显式设置 `origin` 头。
- 会话 Cookie 的 `Secure` 属性：内置 TLS 或 `https://` 访问基址时带 `Secure`；纯 HTTP 访问基址不带（纯 HTTP 下 Cookie 与订阅令牌明文传输，仅建议受信任内网/本机使用）；未配置基址时按请求协议判断，Fastify `trustProxy: 'loopback'` 仅信任本机回环代理转发的 `X-Forwarded-Proto`，不信任远端客户端伪造头。`app.inject` 可模拟直连 HTTP 与回环/非回环代理场景。
- 不要在日志或错误消息中输出请求体、Cookie、Authorization 头或密码/令牌；`buildApp({ logger: true })` 已对相关头做脱敏。
- `AuthService` 的构造参数 `now`（虚拟时钟）与 `maxLoginFailures`/`lockoutSeconds`/`sessionTtlMs`/`rememberTtlMs` 仅供测试注入，生产使用契约默认值，且保持登录上限固定为 30 天。
- 当前运行环境为 Node.js >= 24（内置 `crypto.argon2`），无需新增第三方密码哈希依赖。
- 旧备份恢复的宿主机隔离、可信状态记录还原与确认换发位于 `src/recovery/`（PH24）：隔离期间由恢复守卫在所有管理鉴权之前返回 `503 RECOVERY_ISOLATED`；宿主机 `recovery-cli.js` 与 `docker/recovery.sh` 可重设密码并清除会话/换发链接，见 `src/recovery/README.md`。
