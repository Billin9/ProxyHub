# ProxyHub 分发许可证与第三方声明

更新日期：2026-12-17

本目录存放随 ProxyHub 仓库、单容器镜像与发布物分发的第三方许可证全文和声明文件。`docker/Dockerfile` 将整个 `licenses/` 目录复制到镜像内 `/licenses/`；Chromium Headless Shell 自带的 `LICENSE.headless_shell` 保留在镜像内 `/ms-playwright/` 目录（见下文）。

> **项目自身许可证**：ProxyHub 项目采用 **Apache-2.0** 许可，根目录 [`LICENSE`](../LICENSE) 为 Apache License 2.0 标准全文、[`NOTICE`](../NOTICE) 为项目 NOTICE（选择记录见 [`../delivery/license-options.md`](../delivery/license-options.md)）。本目录存放随镜像分发的第三方许可证全文与声明；项目 `LICENSE` 与 `NOTICE` 由 `docker/Dockerfile` 复制为镜像内 `/licenses/ProxyHub-LICENSE.txt` 与 `/licenses/ProxyHub-NOTICE.txt`。

## 1. 文件索引

| 文件 | 组件 | 版本 / 标识 | 许可 | 上游核对记录 |
| --- | --- | --- | --- | --- |
| [`Mihomo-COPYING.txt`](./Mihomo-COPYING.txt) | Mihomo（MetaCubeX/mihomo） | `v1.19.34`，commit `0455d0d28c4526937380505153e65a843d8612e8` | `GPL-3.0-only` | 上游 tag `v1.19.34` 的 `LICENSE`（674 行，GNU GPL v3 全文），SHA-256 `3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986` |
| [`Mihomo-NOTICE.md`](./Mihomo-NOTICE.md) | Mihomo | 同上 | 同上 | 版权与源码获取说明、上游镜像元数据差异记录、书面要约模板、发布前检查清单 |
| [`Node.js-LICENSE.txt`](./Node.js-LICENSE.txt) | Node.js 运行时 | `v24.24.0`，commit `5ce7963b998f5e944b6f18def1dbe23e7e2e164d` | MIT（含内置第三方组件声明） | 上游 tag `v24.24.0` 的 `LICENSE`（2,946 行），SHA-256 `0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b` |
| [`Playwright-LICENSE.txt`](./Playwright-LICENSE.txt) | Playwright（Python wheel 与 `playwright-core`） | `v1.66.0`，commit `3c14ce782706e0a5c474a7034e5eafbd4fe0b7a4` | `Apache-2.0` | 上游 tag `v1.66.0` 的 `LICENSE`（202 行），SHA-256 `45873d00a0dd243596deb4aa23b2493b3d1f0671921bf2538ea431d7380220eb`；wheel 元数据 `License-Expression: Apache-2.0` |
| [`Chromium-Headless-Shell-NOTICE.md`](./Chromium-Headless-Shell-NOTICE.md) | Chromium Headless Shell | `chromium_headless_shell-1259`（Chrome Headless Shell `160.0.8195.19`） | Chromium BSD 风格主许可 + 内置第三方组件许可 | 完整许可文本随镜像保留于 `/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux-*/LICENSE.headless_shell`；说明文件记录路径、主许可摘录与核对摘要 |
| [`Python-LICENSE.txt`](./Python-LICENSE.txt) | Python 运行时 | `v3.12.16`，commit `0faab99157caf193e238b566bb207aeda2b47afa` | `PSF-2.0` | 上游 tag `v3.12.16` 的 `LICENSE`（279 行），SHA-256 `3b2f81fe21d181c499c59a256c8e1968455d6689d269aa85373bfb6af41da3bf`；与镜像内 `/usr/local/lib/python3.12/LICENSE.txt` 一致 |
| [`Python-and-Debian-NOTICE.md`](./Python-and-Debian-NOTICE.md) | Python、greenlet、pip 与 Debian 运行库 | Python 3.12.16；greenlet 3.5.6；pip 25.0.1；Debian 12 bookworm | PSF-2.0 / MIT / 各 Debian 包自身许可 | 镜像内 `site-packages` 元数据与 `/usr/share/doc/<包名>/copyright` 位置说明 |
| [`JavaScript-Dependencies-NOTICE.md`](./JavaScript-Dependencies-NOTICE.md) | 服务端与前端打包的生产 JavaScript 依赖 | 72 个服务端第三方包 + `react@19.3.1`、`react-dom@19.3.1`、`scheduler@0.28.0` | MIT / ISC / BSD-3-Clause / Apache-2.0 / BlueOak-1.0.0 | 依据 `pnpm-lock.yaml` 与镜像内 `/app/node_modules` 生产部署树整理，逐包列出许可文本；`playwright-core@1.66.0` 含 `LICENSE` 与 `NOTICE` |
| [`Flag-Icons-LICENSE.txt`](./Flag-Icons-LICENSE.txt) | [flag-icons](https://github.com/lipis/flag-icons) 前端静态 SVG | `7.5.0` | MIT | npm 包的 `LICENSE` 原文，随镜像分发于 `/licenses/Flag-Icons-LICENSE.txt` |

镜像内固定位置：

- `/licenses/`：本目录全部文件的副本（含本索引），以及项目自身 `LICENSE`、`NOTICE` 的副本 `/licenses/ProxyHub-LICENSE.txt`、`/licenses/ProxyHub-NOTICE.txt`（权限 `0644`，`proxyhub` 用户可读）；
- `/usr/local/bin/mihomo`：Mihomo 静态二进制（未修改）；
- `/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux-<arch>/LICENSE.headless_shell` 与 `ABOUT`：Chromium Headless Shell 自带许可文本与说明，构建时显式校验存在；
- `/usr/local/lib/python3.12/LICENSE.txt`：Python 许可文本；`/usr/local/lib/python3.12/site-packages/*.dist-info/` 保留 Playwright、greenlet、pip 等元数据与许可文件；
- `/usr/share/doc/<包名>/copyright`：Debian 运行库各包版权与许可声明。

## 2. 许可事实核对记录（2026-12-17）

- **ProxyHub 项目自身（Apache-2.0）**：根 `LICENSE` 取自 Apache 官方标准全文 `https://www.apache.org/licenses/LICENSE-2.0.txt`（202 行、11,358 字节，SHA-256 `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`，未改动条文）；根 `NOTICE` 声明项目名 ProxyHub、`Copyright 2026 ProxyHub maintainers`、仓库 `https://github.com/Billin9/ProxyHub` 与第三方组件指引（不含个人真实姓名或邮箱）；根与各 workspace `package.json` 均声明 `"license": "Apache-2.0"`。镜像 `org.opencontainers.image.licenses` 组合表达式为 `Apache-2.0 AND GPL-3.0-only AND MIT AND PSF-2.0 AND BSD-3-Clause`，`proxyhub.project.license="Apache-2.0"`，不把包含 Mihomo 的整体镜像标为单一 Apache-2.0。
- **Mihomo `v1.19.34`**：上游 tag `v1.19.34` 解析到 commit `0455d0d28c4526937380505153e65a843d8612e8`；该 commit 的 `LICENSE`（SHA-256 `3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986`）与 `README.md`「License」节均声明 GPL-3.0，README 另要求非 MetaCubeX 关联下游项目名称不得包含 `mihomo`。来源镜像 `metacubex/mihomo:v1.19.34@sha256:4c2495d705f152897a58eac410350f243835fd01ce2fe44949a571faa824d532` 的 `org.opencontainers.image.revision` 同样为 `0455d0d28c4526937380505153e65a843d8612e8`，`mihomo -v` 输出 `Mihomo Meta v1.19.34`（Go 1.26.11，构建时间 2026-11-11）。该镜像的 `org.opencontainers.image.licenses` 标签错误标为 `MIT`、`description` 为无关文本且镜像内未附带 `LICENSE`；ProxyHub 在自身镜像标签中如实标注 `GPL-3.0-only` 组件并随镜像分发许可证全文与源码获取说明，维护者仍需与上游沟通修正元数据。
- **Node.js `v24.24.0`**：上游 tag `v24.24.0` 指向 commit `5ce7963b998f5e944b6f18def1dbe23e7e2e164d`（annotated tag 对象 `e7b6cdd8fb6247ca395ced01144e34bc4072bb65`）；`LICENSE` 全文与来源镜像 `node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8` 内 `/usr/local/bin/node` 一致（`node -v` 输出 `v24.24.0`）。Node 的 `LICENSE` 含 MIT 主许可及内置第三方组件声明。
- **Playwright `v1.66.0`**：上游 tag 指向 commit `3c14ce782706e0a5c474a7034e5eafbd4fe0b7a4`；`LICENSE` 为 Apache License 2.0；镜像内 `playwright-1.66.0.dist-info/METADATA` 声明 `License-Expression: Apache-2.0`。
- **Python `3.12.16`**：上游 tag `v3.12.16` 指向 commit `0faab99157caf193e238b566bb207aeda2b47afa`；`LICENSE` 与镜像内 `/usr/local/lib/python3.12/LICENSE.txt` SHA-256 一致（`3b2f81fe…`）。
- **Chromium Headless Shell**：镜像内 `LICENSE.headless_shell` 含 Chromium BSD 风格主许可与第三方组件许可；`linux/arm64` 构建实测 43,577 行、2,348,606 字节，SHA-256 `5d51f804011145f97f03c72def77906d39007700a87c62c0b9f265dd5fa322d7`。
- **生产 JS 依赖**：基于镜像内 `/app/node_modules` 生产部署树（72 个第三方包，不含工作区包 `@proxyhub/contracts`）与前端打包的 `react@19.3.1`、`react-dom@19.3.1`、`scheduler@0.28.0` 整理；许可包含 MIT、ISC、BSD-3-Clause、Apache-2.0、BlueOak-1.0.0。
- **本地构建核对（2026-12-17）**：已通过 `docker buildx build --load --platform linux/arm64 -f docker/Dockerfile -t proxyhub/app:license-land-check .` 构建校验镜像，确认 `/licenses/` 下 9 个第三方文件与本目录逐字节一致、项目 `/licenses/ProxyHub-LICENSE.txt` 与根 `LICENSE` 一致、`/licenses/ProxyHub-NOTICE.txt` 与根 `NOTICE` 一致且非 root 用户 `proxyhub`（uid 10001）可读（权限 `0644`）；镜像组合标签 `org.opencontainers.image.licenses="Apache-2.0 AND GPL-3.0-only AND MIT AND PSF-2.0 AND BSD-3-Clause"`、`proxyhub.project.license="Apache-2.0"`；Chromium `LICENSE.headless_shell` 保留、`mihomo -v` 输出 `v1.19.34`；详细记录见 [`../delivery/release-readiness.md`](../delivery/release-readiness.md) §2.4。镜像未推送 registry、未公开发布。

## 3. 复测步骤

```sh
# 1) 仓库内全文许可证摘要（根 LICENSE 应匹配 Apache-2.0 官方标准全文）
shasum -a 256 LICENSE licenses/Mihomo-COPYING.txt licenses/Node.js-LICENSE.txt \
  licenses/Playwright-LICENSE.txt licenses/Python-LICENSE.txt

# 2) 上游标签与 commit
git ls-remote --tags https://github.com/MetaCubeX/mihomo.git v1.19.34
git ls-remote --tags https://github.com/nodejs/node.git 'v24.24.0*'
git ls-remote --tags https://github.com/microsoft/playwright.git v1.66.0
git ls-remote --tags https://github.com/python/cpython.git v3.12.16

# 3) 按 commit 重新获取 LICENSE 并比对（示例：Mihomo）
curl -fsSL https://raw.githubusercontent.com/MetaCubeX/mihomo/0455d0d28c4526937380505153e65a843d8612e8/LICENSE \
  | shasum -a 256

# 4) 来源镜像元数据与版本
docker image inspect metacubex/mihomo:v1.19.34 \
  --format '{{json .Config.Labels}}'
docker run --rm --entrypoint /mihomo metacubex/mihomo:v1.19.34 -v

# 5) 仓库与镜像一致性与内容检查
pnpm check:public
docker buildx build --load --platform linux/arm64 -f docker/Dockerfile -t proxyhub/app:license-land-check .
docker run --rm --entrypoint ls proxyhub/app:license-land-check -la /licenses
docker image inspect proxyhub/app:license-land-check --format '{{json .Config.Labels}}'
docker run --rm --entrypoint sh proxyhub/app:license-land-check -c \
  'find /ms-playwright -name LICENSE.headless_shell -ls; cat /usr/local/lib/python3.12/LICENSE.txt | sha256sum'
```

## 4. 升级与维护

1. 升级 Mihomo / Node.js / Playwright / Python 或基础镜像 digest 时，更新 `docker/Dockerfile` 对应 `ARG` 与标签，并同步更新 `THIRD_PARTY_NOTICES.md`、本目录声明和 `scripts/check-public-content.mjs` 中的版本/摘要校验。
2. 从上游对应 tag/commit 重新获取全文并核对 `https://` 官方来源与 SHA-256；替换对应 `*-LICENSE.txt` / `*-COPYING.txt`。
3. 若生产 JS 依赖变化，重新从生产部署树生成 `JavaScript-Dependencies-NOTICE.md`，核对直接依赖与前端打包依赖的版本。
4. 修改后运行 `pnpm check:public` 与 `pnpm check`，并重新构建镜像核对 `/licenses/`、镜像标签与 Chromium 许可文件。
