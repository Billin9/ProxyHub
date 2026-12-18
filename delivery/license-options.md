# ProxyHub 项目许可证选项与建议

更新日期：2026-12-17
状态：**已决策：项目自身采用 `Apache-2.0`**（2026-12-17 维护者拍板）。仓库已添加根 `LICENSE`（Apache-2.0 官方标准全文）与 `NOTICE`，根与各 workspace `package.json` 均声明 `"license": "Apache-2.0"`，Dockerfile 与文档同步更新；本文件保留选型分析并记录落地状态。2026-12-18 维护者决定暂缓/不公开发布，进入私有仓库（`Billin9/ProxyHub`）部署测试期；本文件第 6 节剩余许可收尾事项为正式公开发布前待维护者完成事项，当前私有测试期不阻塞。本文件不构成法律意见，正式对外发布前如需更高确定性请咨询专业律师。

## 1. 结论与决策

**已决策：项目自身采用 `Apache-2.0`。** 该选择兼顾采用面与专利确定性，并与镜像内 GPL-3.0-only 的 Mihomo 及全部生产依赖相容（仍须独立履行 Mihomo 的 GPL-3.0 义务）。当时比较的备选方案中，若更看重极简与社区熟悉度，`MIT` 是可接受备选；若希望以强 copyleft 与 Mihomo 生态保持一致、要求分发衍生版本时公开源码，则选 `GPL-3.0-only`。

选择 `Apache-2.0` 的理由：

1. **明确的专利许可与专利报复条款**：相比 MIT 的专利沉默，Apache-2.0 对使用者更清晰，也更适合企业自托管与后续集成场景。
2. **与 GPLv3 兼容**：所有生产依赖许可（MIT、ISC、BSD-3-Clause、Apache-2.0、BlueOak-1.0.0、PSF-2.0）也都与 Apache-2.0 / GPLv3 相容；即使未来有人主张 ProxyHub 与镜像内 GPL-3.0 的 Mihomo 构成组合作品，Apache-2.0 代码并入 GPLv3 组合作品是被广泛认可的兼容方向，不会产生许可证冲突（仍须履行 Mihomo 的 GPL-3.0 义务）。
3. **保持宽松、便于采用**：自托管用户、内部修改者和集成方不必把 ProxyHub 自身修改强制开源；需要 copyleft 约束的是 Mihomo 组件本身，而不是 ProxyHub 全部代码。

无论选哪一种项目许可证，**都不会改变镜像内 Mihomo 二进制自身的 GPL-3.0 义务**，也不能把包含 Mihomo 的整体镜像标成单一 MIT / Apache 许可；镜像标签应继续使用组合 SPDX 表达式。项目许可占位已替换为 `Apache-2.0`，当前 `org.opencontainers.image.licenses` 为 `Apache-2.0 AND GPL-3.0-only AND MIT AND PSF-2.0 AND BSD-3-Clause`（项目自身与 Playwright 同为 `Apache-2.0`，另含 Mihomo `GPL-3.0-only`、Node.js `MIT`、Python `PSF-2.0`、Debian/Chromium `BSD-3-Clause`），不能写成单一 Apache-2.0 或 MIT。

## 2. 项目结构与分发事实（许可证分析的输入）

- **单容器镜像内容**：Node.js 应用（`/app`）、构建后的前端静态文件（`/app/apps/web/dist`，打包了 React 19.3.1 / React DOM 19.3.1 / scheduler 0.28.0）、未修改的 Mihomo `v1.19.34` 静态二进制（`/usr/local/bin/mihomo`）、Python 3.12.16 + Playwright 1.66.0 + Chromium Headless Shell（`/ms-playwright`）、Debian 12 运行库，以及服务端生产 `node_modules`（72 个第三方包）。
- **Mihomo 的调用方式**：
  - 应用以独立子进程方式启动 Mihomo：`spawn(binaryPath, ['-d', workDir, '-f', configPath])`（`apps/server/src/probe/mihomo-kernel.ts:253`），可执行文件路径由 `PROXYHUB_MIHOMO_BINARY` 配置（默认 `/usr/local/bin/mihomo`，`apps/server/src/runtime/config.ts:93`）。
  - 应用生成 Mihomo 配置 YAML（`apps/server/src/probe/mihomo-config.ts`），通过回环 HTTP 控制接口（`127.0.0.1` + 独立密钥，`apps/server/src/probe/mihomo-controller.ts`）读取版本/规则/代理、测量延迟、重载配置与关闭连接；不加载 Mihomo 源码、不链接其库、不共享内存或内部数据结构。
  - 仓库不包含 Mihomo 源码，也未对二进制打补丁；`docker/Dockerfile` 仅从官方镜像复制静态二进制 `/mihomo`，不引入其基础层。
- **GPL-3.0 组件**：Mihomo 上游 tag `v1.19.34`（commit `0455d0d28c4526937380505153e65a843d8612e8`）的 `LICENSE` 为 GPLv3 全文、`README.md` 声明 GPL-3.0（未声明 "or later"，按 `GPL-3.0-only` 处理），并要求非 MetaCubeX 关联下游项目名称不得包含 `mihomo`。
- **上游元数据冲突**：官方镜像 `metacubex/mihomo:v1.19.34` 的 `org.opencontainers.image.licenses` 标签错误写为 `MIT`，`description` 为无关文本，镜像内未附 `LICENSE`。ProxyHub 以源码仓库的 `LICENSE` / `README` 为准，不依赖该错误标签；需与上游沟通修正。
- **已准备的合规材料**：`licenses/`（Mihomo GPL-3.0 全文与源码获取说明/书面要约模板、Node.js MIT 全文、Playwright Apache-2.0 全文、Python PSF-2.0 全文、Chromium Headless Shell 许可说明、Debian 运行库说明、生产 JS 依赖逐包许可文本）已复制进镜像 `/licenses/`，Chromium 自带 `LICENSE.headless_shell` 保留在 `/ms-playwright/`。

## 3. 许可证选项对比

| 选项（SPDX） | 主要义务 | 专利条款 | 与镜像内 GPL-3.0 Mihomo 共存 | 对采用方的影响 | 本项目适用性 |
| --- | --- | --- | --- | --- | --- |
| `MIT` | 保留版权声明与许可文本；无附加限制 | 无明示专利授权 | MIT 代码可与 GPLv3 组合（GPLv3 兼容）；若被认定为组合作品，整体分发仍须满足 GPLv3 | 最宽松、最易理解，企业/个人采用门槛最低 | 适合作为极简备选；专利风险保护较弱 |
| `Apache-2.0` | 保留版权/许可/NOTICE（如有）、标明修改；若被诉专利侵权可终止授权 | 明示专利授权与专利报复 | 与 GPLv3 兼容（FSF 认可的可兼容许可）；即使构成组合作品也不冲突 | 宽松且对法务审查友好；需保留少量声明与通知 | **推荐**：兼顾采用面与专利确定性 |
| `GPL-3.0-only` | 分发时提供源码与许可文本、保留声明、不得增加额外限制；随 User Product 分发时涉及 Installation Information；网络托管本身不触发 | GPLv3 含专利授权条款 | 与 Mihomo 同向；整体 GPLv3 化，无 copyleft 边界争议 | 下游分发衍生版本须开源；部分企业/商业集成会回避 | 适合希望强制衍生开源、与 Mihomo 生态一致的选择；后期改回宽松/闭源几乎不可行（需全体版权人同意） |
| `MIT OR Apache-2.0`（双许可） | 接收方可任选其一履行 | Apache 分支提供专利条款 | 两者都与 GPLv3 兼容 | 给采用方选择权；需同时提供两份许可文本 | 可选折中方案；文档成本略高，不如直接选 `Apache-2.0` 简洁 |
| `GPL-3.0-only OR 商业许可`（双许可） | 需先确保维护者拥有全部版权或已有 CLA | 视条款而定 | 可 | 可保留商业化空间 | 当前不建议：需先梳理贡献者版权/CLA，且会增加流程复杂度 |
| `AGPL-3.0` | GPLv3 义务 + 通过网络向用户提供服务时也须提供源码 | 有 | 与 GPLv3 组件兼容但更严格 | 网络部署/修改也必须开源，采用阻力最大 | 不建议：ProxyHub 为自托管工具、目标并非网络 copyleft；无必要叠加更严格义务 |

说明：

- MIT、Apache-2.0、GPL-3.0 的兼容性结论针对本项目已核对的生产依赖（MIT/ISC/BSD-3-Clause/Apache-2.0/BlueOak-1.0.0/PSF-2.0）；构建与测试依赖不进入镜像，且不在分发范围内。
- Debian 运行库、Chromium Headless Shell、Node.js、Playwright、Python 等组件随镜像分发时始终保留各自许可与声明，不因项目许可证选择而改变；`/licenses/` 与 `/usr/share/doc/*/copyright`、`/ms-playwright/.../LICENSE.headless_shell` 已覆盖这些文本。
- 该对比是工程合规视角的要点整理，不替代法律意见；GPLv3 的“组合作品/衍生作品”判断最终取决于版权法与具体事实。

## 4. 独立进程调用 + 同镜像分发 GPL-3.0 组件的分析

### 4.1 Mihomo 的 GPL-3.0 义务独立存在

无论 ProxyHub 自身选什么许可，只要对外分发包含未修改 Mihomo 二进制的镜像或发布物，就需要按 GPL-3.0 履行：

1. 随分发提供 GPLv3 许可证全文与版权声明（`licenses/Mihomo-COPYING.txt`、`licenses/Mihomo-NOTICE.md`，镜像内 `/licenses/`）。
2. 提供对应源码或有效书面要约（上游 commit `0455d0d2…`；模板见 `licenses/Mihomo-NOTICE.md` 第 4 节，发布前必须填写联系渠道并保持源码可得）。
3. 不对接收方施加 GPLv3 之外的额外限制；未修改二进制，如未来修改须标明并发布修改后的对应源码与构建脚本。
4. 遵守上游 README 的名称要求：ProxyHub 项目、镜像与分发物名称不含 `mihomo`（当前符合）。该名称限制是否构成 GPLv3 第 7 条允许的附加条款存在解释空间，维护者可向 MetaCubeX 一并确认。
5. 记录并推动修正上游镜像的 `MIT` 标签与错误 `description`；保留核对证据，不因上游元数据错误而降低自身合规标准。

### 4.2 ProxyHub 代码是否会被 GPL-3.0 “传染”

- **支持“独立程序/聚合分发”（mere aggregation）的因素**：ProxyHub 与 Mihomo 是独立进程，不链接、不共享地址空间或内部数据结构；交互限于生成的 YAML 配置文件和 Mihomo 公开的回环 HTTP 控制 API；Mihomo 二进制来自上游官方镜像且未修改；二进制路径可由 `PROXYHUB_MIHOMO_BINARY` 替换；仓库不含 Mihomo 源码。
- **可能增加“组合作品/衍生作品”主张的因素**：ProxyHub 的核心探测功能专为驱动 Mihomo 而设计，并生成 Mihomo 特定配置、依赖其控制接口；若未来改为进程内库调用、嵌入 Mihomo 源码、修改其二进制或与其共享复杂内部结构，单一组合作品的认定风险会上升。
- **工程与许可策略**：
  - 保持当前边界：独立进程、未修改二进制、通过公开配置/API 交互、不链接；在文档中记录这一架构事实（本文件与 `licenses/Mihomo-NOTICE.md`）。
  - 即便被认定构成组合作品，也应选择与 GPLv3 兼容的项目许可证（`Apache-2.0`、`MIT`、`GPL-3.0-only` 均兼容），避免使用 GPLv2-only、专有许可或其他不兼容许可；这样不会产生许可证冲突，只需按 GPLv3 对整体分发履行源码与许可义务（`licenses/` 已为此准备）。
  - 不要把 `GPL-3.0` 义务理解成“ProxyHub 代码不能自选许可证”：在当前架构下 ProxyHub 可采用宽松许可；但也不能把镜像整体标成 MIT/Apache 而忽略 Mihomo 的 GPL 义务。

### 4.3 上游镜像元数据冲突的处理建议

1. 在发布前通过上游仓库 issue/讨论渠道反馈：`metacubex/mihomo:v1.19.34` 镜像的 `org.opencontainers.image.licenses=MIT` 与源码 `LICENSE`/`README` 的 GPL-3.0 不一致，`description` 文本错误，且镜像内缺少 `LICENSE`；建议上游修正标签并随镜像附带许可证。
2. ProxyHub 自身已做正确标注：`org.opencontainers.image.licenses` 包含 `GPL-3.0-only`，`proxyhub.mihomo.license="GPL-3.0-only"`，`proxyhub.mihomo.commit` 固定为上游 commit，镜像内 `/licenses/` 附全文与源码获取说明。
3. 另需注意：Mihomo 官方镜像可能还有未公开的构建细节；当前来源镜像 `org.opencontainers.image.revision` 与 tag commit 一致，`mihomo -v` 输出版本一致，基本可确认对应关系；对外分发前可保存官方源码归档（tag 压缩包）作为对应源码副本，以降低上游 tag 变更/删除风险。

## 5. 双许可与说明

- **`MIT OR Apache-2.0`**：适合希望同时提供 MIT 简洁性和 Apache 专利保护的场景，常见做法是仓库放 `LICENSE-MIT`、`LICENSE-APACHE`，`package.json` 写 `"license": "(MIT OR Apache-2.0)"`。代价是两份许可证与说明需要维护，且用户/工具对表达式的理解可能不一致；对本项目而言直接选 `Apache-2.0` 更简单。
- **`GPL-3.0-only OR 商业许可`**：只有维护者拥有全部代码版权（或与贡献者签订 CLA/授权协议）时才能提供商业双许可；当前项目未建立 CLA，且历史贡献者权利未梳理，不建议以此作为首版方案。
- **镜像组合许可表达式与项目许可证是两个层面**：项目许可证（根 `LICENSE`、`package.json` 的 `license`）只约束 ProxyHub 自身代码；镜像 `org.opencontainers.image.licenses` 表达镜像内各组件的许可组合，始终需要包含 Mihomo 的 `GPL-3.0-only`，不能只写项目许可证或写成单一 MIT。项目许可证已选定为 `Apache-2.0`：根 `LICENSE`/`NOTICE` 与各 `package.json` 已声明；Dockerfile 中 `ARG PROJECT_LICENSE` 与 `proxyhub.project.license` 已设为 `Apache-2.0`；镜像组合标签保留 `GPL-3.0-only` 与第三方许可说明。

## 6. 落地清单与完成状态（2026-12-17）

1. [x] **添加根 `LICENSE` 与 `NOTICE`**：`LICENSE` 为 Apache License 2.0 官方标准全文（202 行、11,358 字节，SHA-256 `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`，未改动条文）；`NOTICE` 声明项目名 ProxyHub、`Copyright 2026 ProxyHub maintainers`、仓库 `https://github.com/Billin9/ProxyHub` 与第三方组件指引（未写入个人真实姓名或邮箱）。
2. [x] **同步项目字段与文档**：根与 `packages/contracts`、`apps/server`、`apps/web` 的 `package.json` 均已声明 `"license": "Apache-2.0"`；已更新 `README.md`、`THIRD_PARTY_NOTICES.md` §1/§4、`licenses/README.md`、`licenses/JavaScript-Dependencies-NOTICE.md`、`delivery/release-readiness.md`（B-03、§5 等）、`delivery/README.md`、`docker/README.md`、`delivery/deployment-and-recovery.md` 与本文件。
3. [x] **更新镜像标签与打包**：`docker/Dockerfile` 的 `ARG PROJECT_LICENSE=Apache-2.0`，`proxyhub.project.license="${PROJECT_LICENSE}"`，`org.opencontainers.image.licenses="Apache-2.0 AND GPL-3.0-only AND MIT AND PSF-2.0 AND BSD-3-Clause"`；根 `LICENSE`/`NOTICE` 复制为镜像内 `/licenses/ProxyHub-LICENSE.txt`、`/licenses/ProxyHub-NOTICE.txt` 并 `chmod 0644`。
4. [~] **Mihomo 源码要约**：`licenses/Mihomo-NOTICE.md` 第 3/4 节已填入上游 tag/commit 链接、官方源码归档 URL 与摘要（2026-12-17 下载核对，归档 SHA-256 见该文件）以及「通过项目仓库 Issue 联系维护者（`https://github.com/Billin9/ProxyHub`）」；**正式公开发布前仍需维护者确认该 Issue 渠道可用并会持续响应，并保存固定源码归档（至少三年，不提交大体积归档进仓库）；当前私有仓库测试期不阻塞**。
5. [ ] **与上游沟通**：向 MetaCubeX 反馈官方镜像 `org.opencontainers.image.licenses=MIT`、错误 `description` 与缺少 `LICENSE` 的元数据问题并保存沟通记录，确认名称限制的理解。**仍待维护者完成（正式公开发布前；当前私有仓库测试期不阻塞）**。
6. [x] **更新检查与验证**：`scripts/check-public-content.mjs` 已更新为校验根 `LICENSE`/`NOTICE` 存在与 Apache-2.0 指纹、各 `package.json` 的 `license`、Dockerfile `PROJECT_LICENSE`/`proxyhub.project.license`/镜像描述为 Apache-2.0、组合标签保留 `GPL-3.0-only` 与第三方许可、镜像内项目 LICENSE/NOTICE 复制；已运行 `pnpm check`、`pnpm check:public` 并完成本地 `linux/arm64` 镜像构建核对（见 `delivery/release-readiness.md` §2.4）。

## 7. 风险与未决事项

- 本文件是工程合规建议而非法律意见；正式商业发布或涉及大额责任/专利/品牌场景时，建议由律师复核。
- 项目许可已定为 Apache-2.0；**正式公开发布前**待维护者确认的事项：Mihomo 书面要约中的项目仓库 Issue 联系渠道与源码归档保存、与 MetaCubeX 沟通镜像元数据问题（2026-12-18 维护者决定当前处于私有仓库部署测试期，暂缓/不公开发布，上述事项不阻塞私有测试）。
- Mihomo 上游镜像的 `MIT` 元数据与错误 `description` 仍待上游修正；在修正前不得把来源镜像的标签当作许可依据。
- Mihomo README 的名称限制条款与 GPLv3 的相互关系尚未获得上游解释；ProxyHub 当前名称符合要求，后续命名（含镜像仓库名、发行版名）应继续避免包含 `mihomo`。
- ProxyHub 与 Mihomo 的独立程序关系依赖当前架构；若未来将 Mihomo 作为库链接、修改其二进制或大幅耦合内部结构，须重新评估许可证与分发义务。
- 生产 JS 依赖中 `abstract-logging@2.0.1` 的 npm 包未附带 `LICENSE` 文件，已按 `package.json` 的 MIT 声明与作者信息整理标准 MIT 文本；发布前可再向上游确认版权年份。
- Debian 运行库版本未逐包锁定，`/usr/share/doc/<包名>/copyright` 的具体内容随 apt 仓库解析版本变化；升级基础镜像后应复核。

## 8. 参考来源（2026-12-17 核对）

- Apache License 2.0 标准全文：<https://www.apache.org/licenses/LICENSE-2.0.txt>（根 `LICENSE` 原文来源，SHA-256 `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`）
- Mihomo 仓库与 tag：<https://github.com/MetaCubeX/mihomo> / <https://github.com/MetaCubeX/mihomo/tree/v1.19.34>
- Mihomo LICENSE：<https://github.com/MetaCubeX/mihomo/blob/v1.19.34/LICENSE>（commit `0455d0d28c4526937380505153e65a843d8612e8`，SHA-256 `3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986`）
- Mihomo README License 节：<https://github.com/MetaCubeX/mihomo/blob/v1.19.34/README.md>（GPL-3.0 声明 + 下游名称约束）
- Node.js v24.24.0 LICENSE：<https://github.com/nodejs/node/blob/v24.24.0/LICENSE>（commit `5ce7963b998f5e944b6f18def1dbe23e7e2e164d`，SHA-256 `0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b`）
- Playwright v1.66.0 LICENSE：<https://github.com/microsoft/playwright/blob/v1.66.0/LICENSE>（commit `3c14ce782706e0a5c474a7034e5eafbd4fe0b7a4`，SHA-256 `45873d00a0dd243596deb4aa23b2493b3d1f0671921bf2538ea431d7380220eb`）
- Python v3.12.16 LICENSE：<https://github.com/python/cpython/blob/v3.12.16/LICENSE>（commit `0faab99157caf193e238b566bb207aeda2b47afa`，SHA-256 `3b2f81fe21d181c499c59a256c8e1968455d6689d269aa85373bfb6af41da3bf`）
- FSF 许可证兼容性列表：<https://www.gnu.org/licenses/license-list.html>（Apache-2.0 与 GPLv3 兼容说明）
- 仓库内许可材料与说明：[`../licenses/README.md`](../licenses/README.md)、[`../licenses/Mihomo-NOTICE.md`](../licenses/Mihomo-NOTICE.md)、[`../THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)
