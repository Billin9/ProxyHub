# Python 与 Debian 基础运行库许可说明

更新日期：2026-12-17

## 1. Python 3.12.16

| 项目 | 值 |
| --- | --- |
| 来源镜像 | `python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64` |
| 版本 | Python 3.12.16（`python3 --version` 实测） |
| 许可 | Python Software Foundation License Version 2（SPDX：`PSF-2.0`）及历史许可条款 |
| 上游核对 | 上游 `python/cpython` tag `v3.12.16`（commit `0faab99157caf193e238b566bb207aeda2b47afa`）的 `LICENSE`，279 行，SHA-256 `3b2f81fe21d181c499c59a256c8e1968455d6689d269aa85373bfb6af41da3bf` |
| 仓库内文本 | [`Python-LICENSE.txt`](./Python-LICENSE.txt)（与上游 `LICENSE` 及镜像内 `/usr/local/lib/python3.12/LICENSE.txt` 逐字节一致） |
| 镜像内路径 | `/usr/local/lib/python3.12/LICENSE.txt` |

镜像内同时还包含 Python 运行环境相关的包，其元数据与许可文件保留在 `/usr/local/lib/python3.12/site-packages/`：

- **Playwright 1.66.0**：Python wheel，`License-Expression: Apache-2.0`；许可文本见 [`Playwright-LICENSE.txt`](./Playwright-LICENSE.txt) 与镜像内 `playwright-1.66.0.dist-info/licenses/LICENSE`；对应 `playwright-core@1.66.0` 生产 JS 依赖的许可文本另见 [`JavaScript-Dependencies-NOTICE.md`](./JavaScript-Dependencies-NOTICE.md)。
- **greenlet 3.5.6**：`License-Expression: MIT AND PSF-2.0`；许可文件保留于 `/usr/local/lib/python3.12/site-packages/greenlet-3.5.6.dist-info/licenses/LICENSE` 与 `LICENSE.PSF`。
- **pip 25.0.1**：MIT；许可文件保留于 `/usr/local/lib/python3.12/site-packages/pip-25.0.1.dist-info/LICENSE.txt`（含 `AUTHORS.txt`）。

## 2. Debian 12（bookworm）运行库

- Dockerfile 通过 `apt-get install --no-install-recommends` 安装无头 shell 启动与字体渲染所需的最小运行库集合：`ca-certificates`、`libatomic1`、`libglib2.0-0`、`libnspr4`、`libnss3`、`libatk1.0-0`、`libatk-bridge2.0-0`、`libdbus-1-3`、`libx11-6`、`libxcomposite1`、`libxdamage1`、`libxext6`、`libxfixes3`、`libxrandr2`、`libxcb1`、`libgbm1`、`libxkbcommon0`、`libasound2`、`libatspi2.0-0`、`libexpat1`、`fontconfig`、`fonts-liberation`。
- 这些软件包随镜像分发，各自保留自身许可；每包的版权与许可声明位于镜像内 `/usr/share/doc/<包名>/copyright`。2026-12-17 已抽查核对 `ca-certificates`、`libglib2.0-0`、`libnss3`、`libgbm1`、`libxkbcommon0`、`libasound2`、`libatspi2.0-0`、`fontconfig`、`fonts-liberation`、`libatomic1`、`libnspr4` 的 `copyright` 文件均存在。
- 这些包的具体版本与依赖由 `bookworm` apt 仓库在构建镜像时解析，未逐包锁定版本；查看或导出某个包的声明可执行：

```sh
docker run --rm --entrypoint sh <镜像> -c 'cat /usr/share/doc/<包名>/copyright'
```
