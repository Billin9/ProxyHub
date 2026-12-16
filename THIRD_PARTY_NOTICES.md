# 第三方组件与分发许可说明

更新日期：2026-12-17

本仓库自身尚未选定并添加项目级 `LICENSE`（维护者发布前决策）。本文件记录 ProxyHub 首版单容器镜像与仓库中使用的第三方组件、版本固定方式、许可核对结果与发布前待办事项；不构成法律意见。

## 1. 镜像内分发组件

| 组件 | 版本 / 固定方式 | 许可 | 核对证据与分发备注 |
| --- | --- | --- | --- |
| Mihomo（MetaCubeX/mihomo） | `v1.19.34`；`metacubex/mihomo:v1.19.34@sha256:4c2495d705f152897a58eac410350f243835fd01ce2fe44949a571faa824d532`，仅复制静态二进制 `/mihomo` 到 `/usr/local/bin/mihomo` | **GPL-3.0**（上游源码 LICENSE 文本） | 已核对上游 tag `v1.19.34` 的 `LICENSE`（GNU GPL v3，674 行，SHA-256 `3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986`）与 README「License」节：声明释放于 GPL-3.0，并附加「非 MetaCubeX 关联下游项目名称不得包含 `mihomo` 一词」。**注意上游元数据不一致**：该 Docker 镜像标签 `org.opencontainers.image.licenses` 写为 `MIT`、描述为无关文本，且镜像内未附带 `LICENSE` 文本。发布镜像前必须按 GPL-3.0 处理并解决该元数据差异（见第 4 节）。ProxyHub 项目名称与镜像名称不含 `mihomo`。 |
| Node.js | `24.24.0`（自 `node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8` 复制 `/usr/local/bin/node`） | MIT | 上游 `nodejs/node` `v24.24.0` `LICENSE` 为 MIT 风格许可（含内置第三方组件声明）。镜像仅复制 Node 二进制，不再分发 npm。 |
| Python | `3.12.16`（基础镜像 `python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64`） | PSF-2.0（Python Software Foundation License） | 作为基础运行时随镜像分发。 |
| Playwright（Python wheel） | `1.66.0` | Apache-2.0 | 镜像内包元数据 `License-Expression: Apache-2.0`；上游 `microsoft/playwright` `v1.66.0` `LICENSE` 为 Apache License 2.0。 |
| Chromium Headless Shell | `chromium_headless_shell-1259`（Google Chrome for Testing `160.0.8195.19`） | BSD-3-Clause 及内置第三方组件许可 | 镜像内 `/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux-*/LICENSE.headless_shell` 包含 Chromium 主许可（BSD 风格）与随附第三方组件许可文本；镜像保留该文件及其它 Playwright 下载产物，未包含完整 Chromium、Firefox、WebKit 或 ffmpeg。 |
| Debian 12（bookworm）运行库 | 构建时由 `bookworm` apt 仓库解析（未逐包锁定版本）：`ca-certificates`、GLib/GTK 基础、NSS/NSPR、X11 常用库、`libgbm1`、`libxkbcommon0`、`libasound2`、`libatspi2.0-0`、`fontconfig`、`fonts-liberation` 等 | 各软件包自身许可（在镜像 `/usr/share/doc/<包>/copyright` 中） | 基础镜像与运行库随镜像分发；具体包版本与版权声明可在镜像内查阅。 |

## 2. 应用打包的第三方 JavaScript / TypeScript 依赖

`pnpm-lock.yaml` 冻结全部前后端依赖。对本次安装的 `node_modules` 中全部包清单核对结果：许可字段无缺失，许可类型分布为 MIT、ISC、Apache-2.0、BSD-3-Clause、BSD-2-Clause、BlueOak-1.0.0、MPL-2.0。

- 生产运行时直接依赖：`fastify`、`@fastify/static`、`playwright-core`（Apache-2.0）、`yaml`（ISC）、`react` / `react-dom`（MIT）。
- 构建与测试依赖（不进入最终运行镜像的生产依赖目录）：TypeScript、Vite、Vitest、Testing Library、Playwright Test 等。
- 当前镜像只复制生产依赖 `/app/node_modules`，未单独打包第三方许可文本集合；如对外分发镜像，建议在镜像或伴随文档中附带上述依赖的版权与许可声明（见第 4 节）。

## 3. 仓库中的脱敏样例与验证记录

- `fixtures/` 与 `apps/server/samples/nodes/` 全部为合成样例：域名使用 `.invalid`、`example.com` / `*.example`、`*.mock.test`，IP 使用 RFC 5737 / RFC 3849 文档地址或明确标注的实验私网地址，密码、令牌、UUID 均为虚构占位值。
- `apps/server/verification/` 下的记录、截图与日志均为受控模拟环境或本机隔离实例产生：订阅路径令牌替换为 `[REDACTED]`，不包含真实管理员密码、会话 Cookie、节点凭据或真实订阅地址。
- `docker/selfcheck.py`、`docker/test_page.html` 仅使用本地测试页，不包含真实节点或凭据。

## 4. 发布前必须完成的许可动作（维护者决策）

1. **项目自身许可**：仓库尚无 `LICENSE` 文件；开源发布前需选定并添加项目许可证，并在 README 与镜像标签中保持一致。
2. **Mihomo 许可合规**：上游 LICENSE 与 README 均声明 GPL-3.0，但官方 Docker 镜像标签写为 MIT 且未随镜像提供许可证文本。若对外分发包含 Mihomo 二进制的镜像，需：
   - 与上游确认许可元数据差异并按 GPL-3.0 履行义务（随分发提供 GPL-3.0 许可证文本、清晰的版权声明与对应源码获取方式/书面要约，覆盖所分发二进制对应的精确版本）；
   - 保留上游不关联项目名称不含 `mihomo` 的约束（当前 `ProxyHub` 名称符合）；
   - 修正本仓库 `docker/Dockerfile` 标签或镜像元数据中可能引起误解的许可说明，并在镜像内附带 Mihomo 许可证文本与来源说明。
3. **第三方声明打包**：为镜像内的 Playwright、Chromium Headless Shell（保留其 `LICENSE.headless_shell`）、Node.js、Python、Debian 运行库以及打包的 JS 生产依赖生成可随镜像/发布物分发的第三方声明文件，并在升级版本或基础镜像 digest 时同步更新本文件。
4. **持续检查**：`pnpm check:public` 会核对本文件存在且其中的 Mihomo / Playwright / Node 版本与 `docker/Dockerfile` 一致；发布前由维护者复核许可结论后更新本文件。
