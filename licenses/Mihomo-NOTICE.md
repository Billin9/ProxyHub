# Mihomo 许可与源码获取说明（GPL-3.0）

更新日期：2026-12-20

ProxyHub 仅公开源码和构建说明，不发布预构建镜像，也不随仓库分发 Mihomo 二进制。用户在本地构建镜像时，Dockerfile 从下列上游镜像复制 Mihomo。本文件说明其来源、许可和再分发注意事项，不构成法律意见。

## 1. 组件与分发事实

| 项目 | 值 |
| --- | --- |
| 组件 | Mihomo（MetaCubeX/mihomo） |
| 版本 | `v1.19.34`（SPDX 许可标识：`GPL-3.0-only`） |
| 上游仓库 | <https://github.com/MetaCubeX/mihomo> |
| 上游标签 | `v1.19.34` |
| 上游提交（commit） | `0455d0d28c4526937380505153e65a843d8612e8` |
| 上游许可证文本 | <https://github.com/MetaCubeX/mihomo/blob/v1.19.34/LICENSE>；674 行 GNU GPL v3 全文，SHA-256 `3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986`；随本目录提供于 `Mihomo-COPYING.txt`（镜像内 `/licenses/Mihomo-COPYING.txt`） |
| 上游许可声明 | `README.md`「License」节声明以 GPL-3.0 发布，并附加「任何与 MetaCubeX 无关联的下游项目名称不得包含 `mihomo` 一词」；ProxyHub 项目、镜像与分发物名称均不含 `mihomo` |
| 来源镜像 | `metacubex/mihomo:v1.19.34@sha256:4c2495d705f152897a58eac410350f243835fd01ce2fe44949a571faa824d532` |
| 镜像内路径 | `/usr/local/bin/mihomo`（从来源镜像复制静态二进制 `/mihomo`，未修改） |
| 二进制版本输出 | `Mihomo Meta v1.19.34 linux arm64 with go1.26.11 Wed Nov 11 06:48:46 UTC 2026`（linux/arm64 构建实测） |
| 来源镜像 revision 标签 | `org.opencontainers.image.revision=0455d0d28c4526937380505153e65a843d8612e8`，与上游 tag `v1.19.34` 解析出的 commit 一致 |
| 修改情况 | 未修改 Mihomo 源码或二进制；未设置额外限制 |

### 上游镜像元数据差异（已核对并记录）

2026-12-17 对来源镜像执行 `docker image inspect` 核实：

- 标签 `org.opencontainers.image.licenses` 写为 `MIT`；
- 标签 `org.opencontainers.image.description` 为无关文本（`A simple Python Pydantic model for Honkai: Star Rail parsed data from the Mihomo API.`）；
- 镜像内未附带 `LICENSE` 文本。

而上游 tag `v1.19.34` 的 `LICENSE` 为 GNU GPL v3 全文、`README.md` 声明 GPL-3.0。ProxyHub 以上游仓库的 `LICENSE` 与 `README` 为准，按 GPL-3.0 履行分发义务，不依赖来源镜像的错误 `MIT` 标签。可向上游反馈元数据差异。

## 2. 许可文本

GNU General Public License 第 3 版全文随本目录提供于 `Mihomo-COPYING.txt`，镜像内位于 `/licenses/Mihomo-COPYING.txt`，与上游 tag `v1.19.34` 的 `LICENSE` 逐字节一致（SHA-256 见上表）。上游未声明「or any later version」，ProxyHub 按 `GPL-3.0-only` 处理。

## 3. 对应源码获取方式

本地构建使用的二进制对应上游提交 `0455d0d28c4526937380505153e65a843d8612e8`（tag `v1.19.34`）。获取对应源码的方式：

- Git：`git clone https://github.com/MetaCubeX/mihomo.git && git -C mihomo checkout 0455d0d28c4526937380505153e65a843d8612e8`
- 上游提交页：<https://github.com/MetaCubeX/mihomo/tree/0455d0d28c4526937380505153e65a843d8612e8>
- 上游标签页：<https://github.com/MetaCubeX/mihomo/tree/v1.19.34>
- 源码归档（GitHub 官方按 commit 打包）：<https://github.com/MetaCubeX/mihomo/archive/0455d0d28c4526937380505153e65a843d8612e8.tar.gz>（2026-12-17 下载核对：1,299,392 字节，SHA-256 `db0cc4145fe4024e9c2386bd4768bf23a69c8789610d56d7243819e2f77c0cfe`；GitHub 按需生成的归档字节可能随时间变化，若再分发二进制，建议保留经核对的源码副本）
- 构建信息：来源镜像 `revision` 标签指向上述 commit；`mihomo -v` 输出 Go 版本 `go1.26.11` 与构建时间 `Wed Nov 11 06:48:46 UTC 2026`。上游仓库内的构建脚本与容器文件可用于复现构建环境。

## 4. 源码信息 / Source information

上述链接标明构建所用的上游版本。ProxyHub 仅提供源码，未向接收者提供 Mihomo 二进制，因此此次源码公开不涉及该二进制的 GPLv3 第 6 节对应源码提供义务。普通 Issue 用于项目反馈。

ProxyHub publishes source code only. The local image build copies the unmodified Mihomo v1.19.34 binary from the upstream image. Section 3 identifies its upstream source. Anyone redistributing the binary or an image containing it is responsible for providing the complete Corresponding Source under GPLv3.

## 5. 再分发镜像或二进制时

- 保留 GPLv3 全文、版权及许可声明（镜像内 `/licenses/Mihomo-COPYING.txt` 与 `/licenses/Mihomo-NOTICE.md`），不得对接收者增设限制。核对上游的项目命名说明。
- 按 [GPLv3 第 1、6 节](./Mihomo-COPYING.txt)核实完整对应源码，包括适用的构建、安装脚本及实际修改。仅凭上游版本号、归档或链接无法确认全部材料齐备。
- 网络下载可按第 6(d) 节在二进制下载处明确提供无需额外付费的等效源码访问。源码可放在另一服务器，分发者仍需确保在规定期间内持续可得。第 6(b) 节的书面要约适用条件与实物产品相关，不能以项目 Issues 替代网络分发所需的源码访问。
- 版本变更时同步核对 Dockerfile 的 `MIHOMO_VERSION`、`MIHOMO_COMMIT` 和 `MIHOMO_IMAGE` 摘要、许可全文、源码链接及本说明，运行 `pnpm check:public`。
