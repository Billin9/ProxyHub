# Mihomo 许可与源码获取说明（GPL-3.0）

更新日期：2026-12-17

本文件随 ProxyHub 镜像与发布物分发，说明镜像内 Mihomo 组件的许可、来源、版权与对应源码获取方式。本文件不构成法律意见；正式对外发布前请维护者按第 5 节完成检查。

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

而上游 tag `v1.19.34` 的 `LICENSE` 为 GNU GPL v3 全文、`README.md` 声明 GPL-3.0。ProxyHub 以上游仓库的 `LICENSE` 与 `README` 为准，按 GPL-3.0 履行分发义务，不依赖来源镜像的错误 `MIT` 标签。维护者应与上游沟通修正元数据并保存沟通记录。

## 2. 许可文本

GNU General Public License 第 3 版全文随本目录提供于 `Mihomo-COPYING.txt`，镜像内位于 `/licenses/Mihomo-COPYING.txt`，与上游 tag `v1.19.34` 的 `LICENSE` 逐字节一致（SHA-256 见上表）。上游未声明「or any later version」，ProxyHub 按 `GPL-3.0-only` 处理。

## 3. 对应源码获取方式

所分发二进制对应上游提交 `0455d0d28c4526937380505153e65a843d8612e8`（tag `v1.19.34`）。获取对应源码的方式：

- Git：`git clone https://github.com/MetaCubeX/mihomo.git && git checkout 0455d0d28c4526937380505153e65a843d8612e8`
- 上游提交页：<https://github.com/MetaCubeX/mihomo/tree/0455d0d28c4526937380505153e65a843d8612e8>
- 上游标签页：<https://github.com/MetaCubeX/mihomo/tree/v1.19.34>
- 源码归档（GitHub 官方按 commit 打包）：<https://github.com/MetaCubeX/mihomo/archive/0455d0d28c4526937380505153e65a843d8612e8.tar.gz>（2026-12-17 下载核对：1,299,392 字节，SHA-256 `db0cc4145fe4024e9c2386bd4768bf23a69c8789610d56d7243819e2f77c0cfe`；GitHub 按需生成的归档字节可能随时间变化，维护者发布前应保存一份固定源码归档）
- 构建信息：来源镜像 `revision` 标签指向上述 commit；`mihomo -v` 输出 Go 版本 `go1.26.11` 与构建时间 `Wed Nov 11 06:48:46 UTC 2026`。上游仓库内的构建脚本与容器文件可用于复现构建环境。

ProxyHub 未修改该二进制，上述源码即所分发二进制对应的上游源码。若未来 ProxyHub 对 Mihomo 打补丁、重新编译或改变构建参数，必须在分发时提供修改后的完整对应源码与构建脚本，并重新核对本说明。

## 4. 书面要约（已填入源码链接与联系渠道）

> 说明：GPLv3 第 6 节允许以书面要约（有效期至少三年）或指定网络位置提供对应源码。Docker 镜像通常通过网络分发；发布者应至少提供可访问的对应源码归档链接，并保留书面索取渠道。以下中英文书面要约已于 2026-12-17 填入上游 tag/commit 源码链接与项目仓库 Issue 联系渠道，**正式对外发布前仍需维护者确认该 Issue 渠道可用并会持续响应，并保存固定源码归档（至少保留三年）**；不要提交大体积源码归档进仓库，可保存至长期可用的发布页或发布物。

中文书面要约：

```text
ProxyHub 镜像包含未修改的 Mihomo v1.19.34（上游提交 0455d0d28c4526937380505153e65a843d8612e8），
该组件依据 GNU General Public License 第 3 版（GPL-3.0-only）分发。
对应源码可从以下位置获取：
  https://github.com/MetaCubeX/mihomo/tree/0455d0d28c4526937380505153e65a843d8612e8
  （标签页 https://github.com/MetaCubeX/mihomo/tree/v1.19.34；
    源码归档 https://github.com/MetaCubeX/mihomo/archive/0455d0d28c4526937380505153e65a843d8612e8.tar.gz）。
如需要，可自本声明发布之日起至少三年内通过项目仓库 Issue
（https://github.com/Billin9/ProxyHub）联系维护者书面索取对应源码；
如适用，将仅收取不高于物理分发成本的费用。
```

English notice:

```text
This ProxyHub image includes the unmodified Mihomo v1.19.34 binary
(upstream commit 0455d0d28c4526937380505153e65a843d8612e8), licensed under the
GNU General Public License version 3 (GPL-3.0-only). Corresponding source is
available at:
  https://github.com/MetaCubeX/mihomo/tree/0455d0d28c4526937380505153e65a843d8612e8
  (tag https://github.com/MetaCubeX/mihomo/tree/v1.19.34;
   archive https://github.com/MetaCubeX/mihomo/archive/0455d0d28c4526937380505153e65a843d8612e8.tar.gz).
You may also request a copy in writing for at least three years from the date
of distribution by opening an issue on the project repository
(https://github.com/Billin9/ProxyHub). If applicable, a charge no greater than
the cost of physically performing source distribution may apply.
```

建议维护者发布前确认项目仓库 `https://github.com/Billin9/ProxyHub` 的 Issue 渠道正常可用，并保留一份固定源码归档（例如随发布物保存的源码压缩包或长期可用的发布页；2026-12-17 下载的官方归档 SHA-256 见第 3 节），避免上游 tag 变更或删除导致源码不可得；书面要约与源码链接的有效期应覆盖分发后的法定期限（至少三年）。

## 5. 对外分发前检查清单

- [x] 维护者已选定 ProxyHub 项目自身许可证为 Apache-2.0 并添加根 `LICENSE`/`NOTICE`（见 [`../delivery/license-options.md`](../delivery/license-options.md)），已同步更新 README、`package.json`、`THIRD_PARTY_NOTICES.md` 与 Dockerfile 的 `PROJECT_LICENSE` / 镜像标签（2026-12-17）。
- [ ] 维护者确认第 4 节项目仓库 Issue 联系渠道长期可用并会持续响应，并保存固定源码归档至少三年。
- [x] `/licenses/Mihomo-COPYING.txt` 与 `/licenses/Mihomo-NOTICE.md` 随镜像及发布物分发，构建后镜像内可见（本地镜像已核对）。
- [x] 当前分发的 Mihomo 为上游未修改二进制；如未来修改，必须发布修改后的对应源码与构建脚本。
- [x] ProxyHub 项目、镜像、仓库与分发物名称不包含 `mihomo`。
- [ ] 与上游沟通 `org.opencontainers.image.licenses=MIT` 与错误 `description` 的元数据差异，并保存记录。
- [ ] 升级 Mihomo 版本时同步更新 `Dockerfile` 的 `MIHOMO_VERSION` / `MIHOMO_COMMIT` / `MIHOMO_IMAGE` 摘要、`Mihomo-COPYING.txt`、本文件与 `scripts/check-public-content.mjs` 中的版本/摘要校验，并运行 `pnpm check:public`。
