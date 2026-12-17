# Chromium Headless Shell 许可说明

更新日期：2026-12-17

| 项目 | 值 |
| --- | --- |
| 组件 | Chromium Headless Shell（Google Chrome for Testing / Chrome Headless Shell `160.0.8195.19`） |
| Playwright 构建号 | `chromium_headless_shell-1259` |
| 安装方式 | 镜像构建时由 Playwright `1.66.0` 执行 `playwright install --only-shell chromium` 下载；`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright` |
| 镜像内位置 | `/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux-<arch>/chrome-headless-shell` |
| 许可 | Chromium 主许可为 BSD-3-Clause 风格许可；二进制包含 Chromium 及多个第三方开源组件，完整许可文本与组件声明见镜像内 `LICENSE.headless_shell` |
| 镜像内许可文件 | `/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux-<arch>/LICENSE.headless_shell`（约 2.3 MB / 4.3 万行，含 Chromium 主许可与随附第三方组件许可）；同目录保留 `ABOUT` 文件 |
| 未包含内容 | 完整 Chromium、Firefox、WebKit 与 Playwright 附带的 ffmpeg 均未包含（ffmpeg 在构建阶段删除） |

## 许可文件保留与核对

- `docker/Dockerfile` 在 `playwright install --only-shell chromium` 之后显式校验 `LICENSE.headless_shell` 存在，且后续清理命令只删除 `/ms-playwright/ffmpeg-*`、缓存与 `__pycache__`，不会删除 `LICENSE.headless_shell` 或 `ABOUT`。
- 2026-12-17 在 `linux/arm64` 镜像（`proxyhub/app:ph29-delivery`）内核对：`LICENSE.headless_shell` 为 43,577 行、2,348,606 字节，SHA-256 `5d51f804011145f97f03c72def77906d39007700a87c62c0b9f265dd5fa322d7`。该文件由 Playwright 按平台/构建版本生成，其他架构或版本的摘要可能不同，以镜像内实际文件为准。
- 未在仓库中复制完整 `LICENSE.headless_shell`（体积较大且随架构变化）；其完整文本随镜像内的无头浏览器二进制一同分发。如对外单独分发浏览器二进制或发布物，请一并附带该文件。

## Chromium 主许可（摘自镜像内 `LICENSE.headless_shell` 开头）

```text
--------------------
The Chromium Project
--------------------
// Copyright 2015 The Chromium Authors
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are
// met:
//
//    * Redistributions of source code must retain the above copyright
// notice, this list of conditions and the following disclaimer.
//    * Redistributions in binary form must reproduce the above
// copyright notice, this list of conditions and the following disclaimer
// in the documentation and/or other materials provided with the
// distribution.
//    * Neither the name of Google LLC nor the names of its
// contributors may be used to endorse or promote products derived from
// this software without specific prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
// "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
// LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
// A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
// OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
// SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
// LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
// DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
// THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
// (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
// OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

完整第三方组件许可列表见镜像内 `LICENSE.headless_shell`；升级 Playwright 版本时请重新核对构建号、许可文件与 `ABOUT` 内容。
