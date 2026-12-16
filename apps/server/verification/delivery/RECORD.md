# PH29 干净环境 Docker 生命周期复验记录

- 验证入口：`uv run apps/server/verification/delivery/run.py --no-cache --image proxyhub/app:ph29-delivery --output record.json`
- 原始记录：`apps/server/verification/delivery/record.json`（36 项检查的 expected/actual、版本、输入摘要与恢复阶段可见状态；令牌已替换为 `[REDACTED]`）
- 验证时间：2026-12-16T22:56:15Z（2026-12-17 06:56 UTC+8），脚本耗时 34.5 秒（其中无缓存镜像构建 24.1 秒）
- 分支 / 生成时 HEAD：`Billin9/ph29-delivery` / `1d000c7073bfe60bfbd80c48081bdc58558f9196`（PH29 改动在工作树内，未包含在生成时的 HEAD 中；未改运行时代码）
- 镜像：`proxyhub/app:ph29-delivery`，ID `sha256:21c479e532a61d4e2cc255ba733fabdb9ec2ddfa092bd0beaabe65e33fc13154`，`linux/arm64`，未压缩 859.6 MiB，`EXPOSE 8080/tcp`，用户 `proxyhub`
- 结论：**干净环境受控模拟网络 36/36 项检查通过**；真实第三方线路、真实 Gemini 页面与真实设备客户端未验证（见第 6 节）。

## 1. 环境与证据分类

| 项 | 值 |
| --- | --- |
| 宿主机 | macOS 27.0.1（arm64），Docker 29.8.2（OrbStack Linux arm64 引擎），Python 3.13.10 |
| 镜像内容 | Node 24.24.0、Mihomo v1.19.34、Playwright 1.66.0、Chrome Headless Shell 160.0.8195.19（`chromium_headless_shell-1259`）、SQLite schema v5、非 root 用户 `proxyhub`（uid/gid 10001） |
| 干净环境 | 每条路径使用独立临时命名卷、临时容器与临时 Docker 网络；旧卷恢复使用由备份归档还原的新命名卷；结束后删除全部临时容器、卷、网络与临时目录 |
| 受控网络 | 复用 `apps/server/verification/e2e/mock-network.mjs`：受控 HTTPS 反向代理/订阅源、受控 Shadowsocks 出口（RFC 5737 文档 IP）、模拟 Gemini 页面（`fixtures/pages/accessible.html`、`restricted.html`）与模拟 GeoIP；测试 CA 由 `openssl` 临时生成 |
| 真实组件 | 单容器镜像内的 Node.js 应用、Mihomo v1.19.34、无头 Chromium、SQLite 数据卷、真实 HTTPS 反向代理链路、`docker/admin-password.sh` 与 `docker/recovery.sh`/`recovery-cli.js` |
| 真实线路 / 设备 | **未验证**：未使用真实第三方代理节点、真实 Gemini 页面或真实 Clash/Quantumult X/Shadowrocket 客户端 |

## 2. 执行命令与结果

```sh
uv run apps/server/verification/delivery/run.py --no-cache --image proxyhub/app:ph29-delivery --output record.json
# [ph29] 完成：检查 36/36 通过，耗时 34.5 秒
```

| 类别 | 检查数与结果 | 关键实测 |
| --- | --- | --- |
| 启动、数据卷与暴露面 | `startup.*` 4/4 | 全新命名卷首次启动健康检查 200（`service=proxyhub`、`status=ok`）；`/data` 为命名卷挂载且自动创建 `proxyhub.sqlite` 与 `sources/`；镜像仅 `8080/tcp`、应用容器无宿主机发布端口、用户 `proxyhub` |
| 可信 HTTPS 基址与来源校验 | `trusted_base.*` 2/2 | 经测试 CA 严格校验证书的 `https://hub.mock.test:<port>` 访问 `/api/session` 返回 `uninitialized`；跨站 `Origin` 登录写请求返回 403 `CSRF_REJECTED` |
| 管理员初始化与登录 | `admin.*` 3/3 | `docker/admin-password.sh init` 退出码 0、输出不含密码；初始化后匿名状态 `anonymous`；登录成功签发 `Secure; HttpOnly; SameSite=Strict` 会话 Cookie |
| 订阅导入与发布 | `import.*` 6/6 | 通过受控 HTTPS 添加「主线路」（3 节点）与「备用线路」（2 节点），同步任务全部完成；提交全量任务返回 202，发布 5 检测 / 4 可访问 / 1 受限 / 3 排名出口，JP `B 共享`→`A 大阪`、SG `B 新加坡`；快捷 Clash 上限 1 地址以 `PROXYHUB_PUBLIC_BASE_URL` 开头，返回 2 节点且带 `no-store`/`no-cache`/`nosniff` |
| 正常重启与重建容器 | `restart.*` 3/3 | 同容器重启与原数据卷重建后：会话仍 `authenticated`、来源缓存 3/2、快照 `published`、既有快捷地址 200（2 节点）、重复签发 `reused=true` 且同 URL/短编号；`docker/recovery.sh status` 正常，不隔离、不换发；随后成功创建旧卷备份归档 |
| 备份后当前实例变更 | `recovery.live_*`、`export_trust` 5/5 | 当前实例改密成功并撤销全部旧会话（旧密码 401）；撤销旧快捷地址后 404；重新签发得到新 URL/新短编号（200、2 节点）；`export-trust` 导出 0600 文件（`kind=proxyhub-trusted-state`、schema 1、3 个会话、2 条链接、1 个撤销令牌），输出不含密码/令牌 |
| 容器日志脱敏 | `logs.no_secrets` 1/1 | 主实例容器日志不含管理员密码或订阅令牌，并包含 `[REDACTED]` 订阅路径脱敏标记 |
| 旧卷隔离首次请求 | `recovery.trusted.isolated_first_request`、`recovery.reissue.isolated_first_request` 2/2 | 两条路径的旧备份卷均经一次性容器 `recovery-cli isolate` 后启动；健康检查、页面、登录、旧会话、管理接口、旧地址全部返回 503 `RECOVERY_ISOLATED`、`Cache-Control: no-store`、无 `Set-Cookie` |
| 可信记录还原路径 | `recovery.trusted.*` 5/5 | `docker/recovery.sh recover --trusted-record` 退出码 0，输出包含“按可信状态记录恢复权限”“隔离已解除”且无密码/令牌/哈希；`status` 正常并记录“按可信记录还原权限”；恢复后旧密码 401、可信密码 200、旧会话访问管理接口 401、可信会话 `authenticated`、旧快捷地址 404、备份后新建地址 200（2 节点）、来源缓存 3/2、快照 `published`（5 检测） |
| 确认换发路径 | `recovery.reissue.*` 5/5 | `docker/recovery.sh recover` 输入确认与新密码后退出码 0，输出包含“换发完成并已校验旧凭据与旧地址全部失效”“隔离已解除”且无密码/令牌/哈希；`status` 正常并记录“确认后换发全部链接”；恢复后旧密码 401、新密码 200、旧会话 401、旧快捷地址 404；同客户端/上限换发新快捷地址（新 URL、新短编号、200、2 节点）；来源缓存 3/2、快照 `published`（5 检测） |

## 3. 恢复阶段对外可见状态（record.json `recoveryVisibleStates`）

| 阶段 | 隔离 | 密码（旧 / 新或可信） | 会话 | 旧地址 | 新地址 | 来源 |
| --- | --- | --- | --- | --- | --- | --- |
| 原实例（备份后改密/撤销/新建） | 否 | 401 / 200（可信） | — | 404 | 200 | — |
| 旧卷隔离后首次请求（可信记录路径） | **是** | 503 / 503 | 503 | 503 | — | — |
| 按可信记录还原后 | 否 | 401 / 200（可信） | 旧 401 / 可信 authenticated | 404 | 200 | 主线路 3、备用线路 2 |
| 旧卷隔离后首次请求（确认换发路径） | **是** | 503 / 503 | 503 | 503 | — | — |
| 确认换发后 | 否 | 401 / 200（新） | 旧 401 | 404 | 200 | 主线路 3、备用线路 2 |

隔离阶段全部响应体为统一信封 `error.code=RECOVERY_ISOLATED`，带 `Cache-Control: no-store`、`Pragma: no-cache`、`X-Content-Type-Options: nosniff`，不设置 Cookie。

## 4. 关联复验记录（同批次）

- `uv run apps/server/verification/e2e/run.py --image proxyhub/app:ph29-e2e --output /tmp/ph29-e2e-record.json`：**49/49 通过**（20.4 秒，含构建 10.6 秒；另有完整页面流程、快捷/命名配置/小火箭、敏感响应与日志审计、仅暴露应用端口与恢复隔离守卫）。
- `node apps/server/verification/faults/run.ts --output /tmp/ph29-faults.json`：**103/103 通过**（6 个场景；含 PH28 D-01 修复后的删除最后来源断言更新）。
- `node apps/server/verification/pipeline/run.ts --out /tmp/ph29-pipeline.json`：通过（4 候选、3 探测、12 次请求、错配 0、迟到写入 0、活动绑定 0）。
- `node apps/server/verification/devices/run.ts --out /tmp/ph29-devices.json`：服务端/前置 **296/296 通过**，真实客户端 **0/3 blocked**。
- 日志/公开内容审计、许可核对与整体发布前结论见 `delivery/release-readiness.md` 与 `delivery/acceptance-matrix.md`。

## 5. 复跑与清理

```sh
# 无缓存重建镜像并完整复验（约 35 秒）
uv run apps/server/verification/delivery/run.py --no-cache

# 复用已构建镜像
uv run apps/server/verification/delivery/run.py --no-build --image proxyhub/app:ph29-delivery --output /tmp/ph29-delivery.json
```

脚本自动清理本次创建的容器、命名卷、网络与临时目录（含测试证书、备份归档与可信状态文件）；不触碰其他容器、镜像或真实数据卷。验证使用 `PROXYHUB_ISOLATED_TEST_MODE=1` 等测试专用开关，不得用于生产部署。

## 6. 未覆盖与边界

- 受控网络全部主机名为 `*.mock.test`，出口/页面/GeoIP 均为模拟；不代表真实第三方代理线路、真实 Gemini 页面（受限/验证码/登录拦截反例）或真实设备导入/缓存行为。
- 平台仅 `linux/arm64`（macOS arm64 OrbStack Linux 引擎）；`linux/amd64` 原生硬件运行未在本脚本验证（PH27 记录覆盖 arm64 引擎模拟 200 候选矩阵）。
- 未在真实宿主机掉电或磁盘写满条件下演练恢复（PH25 使用进程 SIGKILL、SQLite 触发器与 ENOSPC 注入）；旧卷恢复使用临时命名卷副本与临时目录，不涉及真实生产数据卷。
- 未验证真实客户端手动刷新缓存、二维码导入副本残留与匿名网页检测在真实 Gemini 上的表现；能力边界见 `delivery/deployment-and-recovery.md` 第 7 节。
