# 第三方组件与分发许可说明

更新日期：2026-12-17

本仓库自身尚未选定并添加项目级 `LICENSE`（维护者发布前决策；选项比较与建议见 [`delivery/license-options.md`](delivery/license-options.md)）。本文件记录 ProxyHub 首版单容器镜像与仓库中使用的第三方组件、版本固定方式、许可核对结果、随镜像/发布物分发的许可材料与发布前剩余事项；不构成法律意见。

## 1. 镜像内分发组件与随分发许可材料

所有许可证全文与声明文件位于仓库 [`licenses/`](licenses/README.md)，由 `docker/Dockerfile` 复制到镜像内 `/licenses/`；Chromium Headless Shell 自带的 `LICENSE.headless_shell` 保留在镜像 `/ms-playwright/` 目录。索引、上游核对记录与复测命令见 [`licenses/README.md`](licenses/README.md)。

| 组件 | 版本 / 固定方式 | 许可 | 随分发材料与核对证据 |
| --- | --- | --- | --- |
| Mihomo（MetaCubeX/mihomo） | `v1.19.34`（commit `0455d0d28c4526937380505153e65a843d8612e8`）；`metacubex/mihomo:v1.19.34@sha256:4c2495d705f152897a58eac410350f243835fd01ce2fe44949a571faa824d532`，仅复制静态二进制 `/mihomo` 到 `/usr/local/bin/mihomo` | **GPL-3.0-only**（上游源码 LICENSE 文本） | 已核对上游 tag `v1.19.34` 的 `LICENSE`（GNU GPL v3，674 行，SHA-256 `3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986`）与 README「License」节：声明释放于 GPL-3.0，并附加「非 MetaCubeX 关联下游项目名称不得包含 `mihomo` 一词」。随镜像分发 `licenses/Mihomo-COPYING.txt`（GPL-3.0 全文）与 `licenses/Mihomo-NOTICE.md`（版权、上游 commit、对应源码获取方式、书面要约模板、名称与元数据说明）到 `/licenses/`。来源镜像 `org.opencontainers.image.revision` 为 commit `0455d0d28c4526937380505153e65a843d8612e8`，`mihomo -v` 输出 `Mihomo Meta v1.19.34`（Go 1.26.11，构建时间 2026-11-11）。**上游元数据不一致**：该镜像标签 `org.opencontainers.image.licenses` 写为 `MIT`、`description` 为无关文本，且镜像内未附带 `LICENSE` 文本；ProxyHub 按上游 LICENSE/README 的 GPL-3.0 处理并在自身镜像中如实标注，维护者仍需与上游沟通修正元数据。ProxyHub 项目、镜像与分发物名称不含 `mihomo`。 |
| Node.js | `24.24.0`（自 `node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8` 复制 `/usr/local/bin/node`） | MIT（含内置第三方组件声明） | 上游 `nodejs/node` tag `v24.24.0`（commit `5ce7963b998f5e944b6f18def1dbe23e7e2e164d`）的 `LICENSE`（2,946 行，SHA-256 `0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b`）原文随镜像分发于 `licenses/Node.js-LICENSE.txt`（`/licenses/`）。镜像仅复制 Node 二进制，不再分发 npm。 |
| Python | `3.12.16`（基础镜像 `python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64`） | PSF-2.0（Python Software Foundation License Version 2） | 上游 `python/cpython` tag `v3.12.16`（commit `0faab99157caf193e238b566bb207aeda2b47afa`）的 `LICENSE`（279 行，SHA-256 `3b2f81fe21d181c499c59a256c8e1968455d6689d269aa85373bfb6af41da3bf`）原文随镜像分发于 `licenses/Python-LICENSE.txt`；镜像内 `/usr/local/lib/python3.12/LICENSE.txt` 与之一致。Playwright 依赖 greenlet 3.5.6（`MIT AND PSF-2.0`）与 pip 25.0.1（MIT）的元数据/许可文件保留在 `site-packages`，说明见 `licenses/Python-and-Debian-NOTICE.md`。 |
| Playwright（Python wheel 与 `playwright-core`） | `1.66.0` | Apache-2.0 | 镜像内 wheel 元数据 `License-Expression: Apache-2.0`；上游 `microsoft/playwright` tag `v1.66.0`（commit `3c14ce782706e0a5c474a7034e5eafbd4fe0b7a4`）的 `LICENSE`（202 行，SHA-256 `45873d00a0dd243596deb4aa23b2493b3d1f0671921bf2538ea431d7380220eb`）原文随镜像分发于 `licenses/Playwright-LICENSE.txt`；生产 JS 依赖 `playwright-core@1.66.0` 的 `LICENSE` 与 `NOTICE` 另见 `licenses/JavaScript-Dependencies-NOTICE.md`。 |
| Chromium Headless Shell | `chromium_headless_shell-1259`（Google Chrome for Testing `160.0.8195.19`） | Chromium BSD-3-Clause 风格主许可及内置第三方组件许可 | 镜像内 `/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux-*/LICENSE.headless_shell` 包含完整许可与第三方组件声明，`ABOUT` 文件一并保留；`docker/Dockerfile` 在 Playwright 安装后显式校验 `LICENSE.headless_shell` 存在且清理步骤不删除它。说明与主许可摘录见 `licenses/Chromium-Headless-Shell-NOTICE.md`。`linux/arm64` 构建实测 43,577 行、2,348,606 字节，SHA-256 `5d51f804011145f97f03c72def77906d39007700a87c62c0b9f265dd5fa322d7`。未包含完整 Chromium、Firefox、WebKit 或 ffmpeg。 |
| Debian 12（bookworm）运行库 | 构建时由 `bookworm` apt 仓库解析（未逐包锁定版本）：`ca-certificates`、GLib/GTK 基础、NSS/NSPR、X11 常用库、`libgbm1`、`libxkbcommon0`、`libasound2`、`libatspi2.0-0`、`fontconfig`、`fonts-liberation` 等 | 各软件包自身许可（在镜像 `/usr/share/doc/<包名>/copyright` 中） | 基础镜像与运行库随镜像分发；各包版权与许可声明保留在镜像内 `/usr/share/doc/<包名>/copyright`（已抽查核对主要运行库存在），说明见 `licenses/Python-and-Debian-NOTICE.md`。 |
| 生产 JavaScript 依赖 | `pnpm-lock.yaml` 冻结；服务端 72 个第三方包（含 `fastify@5.12.10`、`@fastify/static@11.0.0`、`playwright-core@1.66.0`、`yaml@2.9.1` 及传递依赖）；前端构建产物打包 `react@19.3.1`、`react-dom@19.3.1`、`scheduler@0.28.0` | MIT、ISC、BSD-3-Clause、Apache-2.0、BlueOak-1.0.0（逐包见声明） | `licenses/JavaScript-Dependencies-NOTICE.md` 列出全部生产包版本与许可，并附逐包许可文本，随镜像分发于 `/licenses/`。`abstract-logging@2.0.1` 的 npm 包未附带 LICENSE 文件，已按 `package.json` 的 MIT 声明与作者信息列出标准 MIT 文本并注明可向上游确认版权年份。 |

## 2. 应用打包的第三方 JavaScript / TypeScript 依赖

`pnpm-lock.yaml` 冻结全部前后端依赖。对本次安装的 `node_modules` 中全部包清单核对结果：许可字段无缺失，许可类型分布为 MIT、ISC、Apache-2.0、BSD-3-Clause、BSD-2-Clause、BlueOak-1.0.0、MPL-2.0。

- 生产运行时直接依赖：`fastify`、`@fastify/static`、`playwright-core`（Apache-2.0）、`yaml`（ISC）；前端打包 `react` / `react-dom` / `scheduler`（MIT）。
- 构建与测试依赖（不进入最终运行镜像的生产依赖目录）：TypeScript、Vite、Vitest、Testing Library、Playwright Test 等。
- 镜像只复制生产依赖 `/app/node_modules`；第三方许可声明现已随 `licenses/JavaScript-Dependencies-NOTICE.md` 分发到镜像 `/licenses/` 与仓库/发布物中。升级依赖版本时需同步更新该文件并运行 `pnpm check:public`。

## 3. 仓库中的脱敏样例与验证记录

- `fixtures/` 与 `apps/server/samples/nodes/` 全部为合成样例：域名使用 `.invalid`、`example.com` / `*.example`、`*.mock.test`，IP 使用 RFC 5737 / RFC 3849 文档地址或明确标注的实验私网地址，密码、令牌、UUID 均为虚构占位值。
- `apps/server/verification/` 下的记录、截图与日志均为受控模拟环境或本机隔离实例产生：订阅路径令牌替换为 `[REDACTED]`，不包含真实管理员密码、会话 Cookie、节点凭据或真实订阅地址。
- `docker/selfcheck.py`、`docker/test_page.html` 仅使用本地测试页，不包含真实节点或凭据。

## 4. 许可动作进度与剩余事项（维护者）

### 4.1 已完成的合规准备（2026-12-17）

1. **随镜像/发布物分发的许可材料**：新增 `licenses/`，包含 Mihomo GPL-3.0 全文与源码获取说明、Node.js MIT 全文、Playwright Apache-2.0 全文、Python PSF-2.0 全文、Chromium Headless Shell 许可说明、Python/Debian 运行库说明与生产 JS 依赖逐包许可文本；`docker/Dockerfile` 通过 `COPY --chown=proxyhub:proxyhub licenses/ /licenses/` 复制进镜像固定位置 `/licenses/`，并显式校验 Chromium `LICENSE.headless_shell` 存在且保留。
2. **镜像标签与说明**：`docker/Dockerfile` 的 `org.opencontainers.image.licenses` 使用组合 SPDX 表达式，包含 `GPL-3.0-only`、`MIT`、`Apache-2.0`、`PSF-2.0`、`BSD-3-Clause` 及待定的项目许可占位 `LicenseRef-ProxyHub-Project-License-Pending`；新增 `org.opencontainers.image.description`、`proxyhub.project.license`、`proxyhub.mihomo.license="GPL-3.0-only"`、`proxyhub.mihomo.commit`、`proxyhub.licenses.path="/licenses"`、`proxyhub.third-party-notices="/licenses/README.md"` 等标签，避免把整体镜像错标为 MIT 或单一宽松许可。
3. **持续检查**：`scripts/check-public-content.mjs`（`pnpm check:public`）现在核对：`licenses/` 必需文件存在、四份上游全文许可证 SHA-256 与文本标记、Mihomo/Node/Playwright/Python 版本与 commit/镜像摘要和 Dockerfile 一致、Chromium 与 JS 声明关键内容、Dockerfile 的 `/licenses/` 复制指令和 Chromium 许可校验、镜像许可标签包含 GPL-3.0-only 且不单独标 MIT、根 `LICENSE` 缺失时 `PROJECT_LICENSE` 必须标注待定。
4. **项目许可证选项建议**：新增 [`delivery/license-options.md`](delivery/license-options.md)，比较 MIT、Apache-2.0、GPL-3.0-only 及双许可在本项目结构下的适用性并给出推荐（Apache-2.0 首选，MIT / GPL-3.0-only 备选）。

### 4.2 对外发布前仍需维护者完成

1. **项目自身许可**：仓库尚无根 `LICENSE`；维护者按 [`delivery/license-options.md`](delivery/license-options.md) 拍板后添加 `LICENSE`、更新 `package.json` 的 `license`、README 与 `THIRD_PARTY_NOTICES.md`，并把 Dockerfile 的 `ARG PROJECT_LICENSE` / `proxyhub.project.license` 从待定占位替换为选定 SPDX 标识，重新构建并检查镜像标签。
2. **Mihomo 源码要约与上游沟通**：发布前填写 `licenses/Mihomo-NOTICE.md` 第 4 节占位符（源码归档链接与维护者联系渠道），确保对应源码在分发后至少三年可得或保留固定归档；与 MetaCubeX 沟通官方镜像 `org.opencontainers.image.licenses=MIT`、错误 `description` 与缺少 `LICENSE` 的问题并保存记录；继续遵守下游名称不含 `mihomo` 的要求。
3. **版本升级同步**：升级 Mihomo / Node.js / Playwright / Python、基础镜像 digest 或生产依赖时，同步更新 `docker/Dockerfile`、`licenses/` 文本与声明、`licenses/README.md` 和 `scripts/check-public-content.mjs` 中的版本/SHA-256 校验；升级 Debian 基础镜像后复核 `/usr/share/doc/*/copyright`。
4. **发布验证**：正式对外分发前执行 `pnpm check`、`pnpm check:public`，构建镜像核对 `/licenses/`、镜像标签、Chromium `LICENSE.headless_shell` 与 `mihomo -v`，并记录构建证据与分发日期。

## 5. 检查入口

- `pnpm check:public`：公开内容/敏感信息扫描 + 第三方声明与许可证文件/Dockerfile 一致性核对。
- 相关文档：[`licenses/README.md`](licenses/README.md)、[`delivery/license-options.md`](delivery/license-options.md)、[`delivery/release-readiness.md`](delivery/release-readiness.md)、[`delivery/deployment-and-recovery.md`](delivery/deployment-and-recovery.md)。
