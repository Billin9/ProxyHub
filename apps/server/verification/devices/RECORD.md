# PH26 设备验收记录（服务端准备与客户端前置核对）

- 验证入口：`node apps/server/verification/devices/run.ts`（默认输出同目录 `record.json`）
- 原始记录：`apps/server/verification/devices/record.json`（脱敏；`/sub/*` 令牌、节点凭据与内部记录 ID 已替换为 `[REDACTED]` 或 `[id]`）
- 复跑生成时间：2026-12-17 04:21（Asia/Shanghai，UTC 2026-12-16T20:21Z）
- 分支 / HEAD：`Billin9/ph26-devices`（本次提交前基线 `db238a6`）
- 结论：**服务端/前置检查 296/296 通过；真实客户端 0/3（Clash / Quantumult X / Shadowrocket 全部 blocked/待验）**。
  本记录不能勾选第 12 组真机通过：没有操作任何真实客户端配置，也没有生成真机脱敏截图。

> **后续进展**：第 12 组真机客户端验证已于 2026-12-17 完成并全部符合预期，结果见同目录 [`REAL-CLIENT-RECORD.md`](./REAL-CLIENT-RECORD.md)（受控 fixtures + `harness.ts --plain-http` 纯 HTTP 测试台；主人口头确认，无脱敏截图；QX/Shadowrocket 版本未记录；真实第三方线路与真实 Gemini 页面仍未验证）。本文件与 `record.json` 保留 PH26 服务端准备/前置核对的原始记录，文中“真机 blocked/待验”为当时状态。

## 1. 证据分类（请勿混用）

| 分类 | 本次内容 | 结论边界 |
| --- | --- | --- |
| 服务端 API（隔离实例） | 临时目录中启动真实 ProxyHub 服务端代码与自签 HTTPS 反向代理；使用 `fixtures/datasets/sketch-round.json`、`sketch-round.round2.json` 与受控执行器提供两轮排名；核对完整配置、专属节点订阅、删除、空结果、小火箭链接与二维码数据 | 只能证明 ProxyHub 服务端响应、模板替换与链接生命周期 |
| 受控执行器 / 离线样例 | `apps/server/test/helpers/flow-test-helpers.ts` 的受控执行器 + `fixtures/sources/subscriptions/sketch-*.yaml` 脱敏订阅清单；不启动 Mihomo/Chromium | 非真实线路、非真实 Gemini 页面；两轮排名来自 fixtures |
| 真实线路 | **未使用** | 未访问真实第三方节点或真实 Gemini 页面 |
| 设备（真实客户端） | **全部 blocked / 待验**：Clash、Quantumult X、Shadowrocket 均未操作 | 文件解析或服务端结果不能作为真机通过依据 |

## 2. 环境、客户端版本与阻断原因

| 项 | 实际结果 |
| --- | --- |
| 宿主机 | macOS 27.0.1（26A434），Darwin arm64 |
| Node | v24.22.1（`node apps/server/verification/devices/run.ts` 直接运行） |
| 隔离 HTTPS 基址 | `https://127.0.0.1:<临时端口>`，自签测试 CA + 服务器证书（SAN `IP:127.0.0.1, DNS:localhost`）；CA 指纹见 `record.json.environment.caFingerprint256`；仅用于本轮服务端/测试客户端校验 |
| 数据目录 | 临时目录，结束时清理；未写入仓库或真实数据卷 |
| Clash 客户端（已安装） | ClashX Meta `v1.4.48`（build `803`，核心 `Mihomo Meta v1.19.34`），运行中；Clash Verge `2.5.8`，未运行 |
| Clash 阻断原因 | `CGSSessionScreenIsLocked=Yes`（屏幕锁定），无法 GUI 导入、切换、刷新与截图；ClashX Meta 正运行用户当前配置（非测试来源），未获授权修改，本次未操作、未修改其配置 |
| Quantumult X | 本机未安装；无连接的 iPhone/iPad；无 Xcode/simctl/libimobiledevice（`Quantumult X` 仅 iOS） |
| Shadowrocket | 本机未安装；无连接的 iPhone/iPad；无 Xcode/simctl/libimobiledevice（`Shadowrocket` 仅 iOS） |
| 备份测试配置 | 本次未修改任何真实客户端配置，因此未执行客户端备份；真机执行前须先备份测试设备上的现有配置 |
| 脱敏截图 | **0 张**。屏幕锁定且无 iOS 设备；未用模拟/文件结果冒充截图；待补截图清单见第 7 节 |

## 3. 配置与专属地址对应表（服务端签发记录）

六份配置由同一轮脱敏 fixtures 创建，地址令牌均在 `record.json` 中脱敏；短编号为本次运行的展示值，复跑会重新随机生成。

| 配置名称 | 客户端 | 模板 / 目标 | 每地区上限 | 短编号 | 完整配置地址（脱敏） | 专属节点地址（脱敏） | 状态 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Clash 显式上限 1 | Clash | `templates/clash/path-explicit.yaml` / `main` | 1 | `U9P6XL` | `/sub/config/[REDACTED]` | `/sub/provider/[REDACTED]` | 保留 |
| Clash 显式上限 5 | Clash | `templates/clash/path-explicit.yaml` / `main` | 5 | `2AJQWH` | `/sub/config/[REDACTED]` | `/sub/provider/[REDACTED]` | 删除用例中删除 |
| Clash 省略上限 1 | Clash | `templates/clash/path-omitted.yaml` / `main` | 1 | `7UXQK7` | `/sub/config/[REDACTED]` | `/sub/provider/[REDACTED]` | 保留 |
| Clash 省略上限 5 | Clash | `templates/clash/path-omitted.yaml` / `main` | 5 | `ADA7WQ` | `/sub/config/[REDACTED]` | `/sub/provider/[REDACTED]` | 保留 |
| QX 上限 1 | QX | `templates/qx/fidelity-bom-crlf.conf` / `line:7` | 1 | `FSRHMC` | `/sub/config/[REDACTED]` | `/sub/provider/[REDACTED]` | 保留 |
| QX 上限 5 | QX | `templates/qx/fidelity-bom-crlf.conf` / `line:7` | 5 | `9ZDE5P` | `/sub/config/[REDACTED]` | `/sub/provider/[REDACTED]` | 删除用例中删除 |

核对结果：

- 六份配置的配置标识、短编号、完整配置令牌、专属节点令牌均互相独立（6/6）；每份完整配置只包含自己的专属节点地址，不包含其他配置的专属地址。
- 完整配置按模板原始字节范围只替换选中 URL：Clash 显式 path 配置保留 `path: provider/shared-provider.yaml` 原样（不检测、不提示冲突）；Clash 省略 path 配置未补写 `path`；QX 配置保留 UTF-8 BOM、CRLF 与备用 `server_remote` 行（`tag=备用线路`）。完整配置响应均带 `Cache-Control: no-store`、`Pragma: no-cache`、`X-Content-Type-Options: nosniff`。
- 首页上限切至 10 后，六份配置的专属节点仍按各自上限取值（上限 1 → 4 个节点，上限 5 → 18 个节点），不随首页 10 改变；配置创建、上限修改与订阅读取未新增任务、拉取或探测（`probe.no_extra.round1_reads`）。
- 两份完整配置的字节哈希与差异记录见 `record.json.fullConfigAudits.round1/round2`；模板哈希、目标 `byteSpan` 与 path 行见 `record.json.templateChecks`。

### 删除一份配置后的影响

- 删除「Clash 显式上限 5」：完整配置与专属节点两个旧地址均返回 404；同模板的「Clash 显式上限 1」仍按上限 1 刷新第二轮节点；其他配置和首页上限不受影响。
- 删除「QX 上限 5」：完整配置与专属节点两个旧地址均返回 404；「QX 上限 1」仍按上限 1 刷新第二轮节点。
- 删除与幸存配置读取未新增任务或探测（`delete.*.no_extra_activity`）。

## 4. 两轮排名前后对照（服务端响应）

两轮使用同一模板/地址，仅重新发布排名：第一轮 `sketch-round`，第二轮 `sketch-round.round2` 交换各地区前两名延迟（8 条节点延迟变化）。完整配置响应字节在两轮之间完全一致；专属节点订阅按各自上限返回当轮排名。

### 每地区上限 1

| 地区 | 第一轮（完整配置 + 专属节点） | 第二轮（专属节点刷新） |
| --- | --- | --- |
| JP | 东京 01 | 大阪 02 |
| SG | 狮城 01 | 狮城 02 |
| US | 西雅图 01 | 圣何塞 02 |
| DE | 法兰克福 01 | 柏林 02 |

### 每地区上限 5（前 5 顺序）

| 地区 | 第一轮 | 第二轮 |
| --- | --- | --- |
| JP | 东京 01、大阪 02、东京 03、东京 04、大阪 05 | 大阪 02、东京 01、东京 03、东京 04、大阪 05 |
| SG | 狮城 01、狮城 02、新加坡 03、狮城 04、新加坡 05 | 狮城 02、狮城 01、新加坡 03、狮城 04、新加坡 05 |
| US | 西雅图 01、圣何塞 02、洛杉矶 03、达拉斯 04 | 圣何塞 02、西雅图 01、洛杉矶 03、达拉斯 04 |
| DE | 法兰克福 01、柏林 02、柏林 03、慕尼黑 04 | 柏林 02、法兰克福 01、柏林 03、慕尼黑 04 |

- 上限 1 的 Clash 显式、Clash 省略与 QX 三份配置返回一致；上限 5 的 Clash 与 QX 配置返回一致；两轮均与 `fixtures/datasets/sketch-round*.json` 的 `expected_round.ranking` / `at_limits` 逐项比对通过（`snapshot.*.ranking.*`、`providers.*.round*.nodes`）。
- 完整配置响应在两轮哈希一致（`round2.full_config_stable`）；刷新由内嵌专属节点订阅返回新排名体现。
- 检测统计：两轮均为 246 检测、59 受限、58 可排名、4 个地区；重复出口 85、出口变化 6、延迟失败 4、地区未知 1。

## 5. Clash path、空结果与小火箭（仅服务端结果）

### Clash 模板与 path

- 显式 `path: provider/shared-provider.yaml`：服务端生成的两份完整配置均原样保留该行，界面/接口预览无路径冲突检测或提示；只替换选中 `url` 的字节范围。
- 省略 `path`：生成配置不补写 `path`，只替换选中 `url` 的字节范围。
- **真机缓存行为未验证**：同 path 下设备共享本地缓存、省略 path 下不同 URL 的独立缓存文件、切换/离线/在线/手动更新及终端缓存残留均需在 Clash 客户端执行；本次未操作 ClashX Meta，也未用隔离核心结果冒充真机通过。既有 `.gstack/verification/multi-sub/report.md` 的隔离 Mihomo 观察仅作背景参考。

### 空结果（全部明确受限）

- 全量任务正常完成，首页状态 `published_empty`，246 检测候选、0 个可排名。
- 四份保留配置（删除用例之后）的专属节点订阅仍返回 200：Clash 返回 `proxies: []\n`，QX 返回空文本；完整配置仍返回 200 且字节不变，只引用自身专属节点地址。
- 已签发的小火箭链接均变为失效（`status: revoked`、`valid: false`，`revokedReason` 为资格变化），旧地址返回 404。
- **客户端空结果后的旧缓存残留未验证**，需真机刷新时单独记录；不作为 ProxyHub 通过或失败条件。

### 小火箭单节点链接与二维码（服务端）

| 场景 | 节点 | 短编号 | 服务端结果 |
| --- | --- | --- | --- |
| 仅在首页上限 1 下隐藏 | 东京 03 | `M4YF5V` | 先在上限 5 签发；首页改成 1 后链接仍返回 200，管理链接仍为有效，节点仍在完整排名中 |
| 主动撤销 | 东京 03 | `M4YF5V` | 撤销后旧地址立即 404；首页上限改回 5 仍 404；重新签发得到新地址与新短编号 `R3R6DR`（`reused=false`） |
| 实际失去资格 | 新加坡 03 | `3925U9` | 将节点改为明确受限并发布后，旧地址 404；管理链接标记 `revoked`、`valid=false`、`revokedReason=eligibility_changed`；同出口下一候选接替排名；另一节点（东京 03）链接保持 200 |
| 再次入选 | 新加坡 03 | `6H5C5N` | 节点恢复后重新进入 SG 排名，旧地址仍 404（不自动恢复）；重新签发得到新短编号，`reused=false` |

- 单节点订阅响应为 Base64 单条 `ss://` 分享链接；解码结果与签发响应中的 `qrPayload` 完全一致；二维码导入数据内容在记录中仅保留脱敏格式（`ss://[REDACTED]@host:port#name`）与 SHA-256。
- **真机导入、扫码与客户端已保存副本残留未验证**；需 Shadowrocket 真机执行。

## 6. 未执行 / 阻断项与观察项

### 阻塞（待验客户端）

1. **Clash（ClashX Meta / Clash）**：需解锁的桌面 GUI 会话与获授权测试环境；先在测试设备备份配置，再导入 `path-explicit` 与 `path-omitted` 各两份（上限 1、5），首页设 10，执行两轮互换后的整份下载/内嵌刷新、切换、离线/在线、手动更新、空结果、删除一份后刷新与缓存残留观察并截图。Mihomo/Clash 对未信任的本地自签 CA 会拒绝拉取（本轮仅用测试客户端信任自签 CA），真机导入需部署者可被设备信任的 HTTPS 基址或在测试设备明确信任测试 CA。
2. **Quantumult X**：需 iPhone/iPad 真机与客户端；导入 `fidelity-bom-crlf.conf` / `multi-remote-same-domain.conf` 生成的上限 1、5 两份配置，核对 `server_remote` 节点数、两轮刷新、切换、离线/在线、删除与空结果表现、缓存残留并截图。
3. **Shadowrocket**：需 iPhone/iPad 真机与客户端；导入单节点链接与二维码，核对仅上限隐藏仍有效、主动撤销、实际失去资格、客户端已保存副本残留并截图。
4. **脱敏截图**：本次 0 张；待补截图清单见 `record.json.pendingClientVerification.screenshots.expected`。

### 观察项（非 PH26 修改范围）

- 首页快照统计在草图样例上的实际值为：`webAccessibleCount=143`、`webRestrictedCount=59`、`webUnknownCount=44`，而验收结果对照表口径为「154 网页可访问 / 59 受限 / 33 未知」。原因是 `home/service.ts` 的 `statsFromOutcomes` 将 `egress_changed`（6）、`latency_failed`（4）、`region_unknown`（1）计入 `webUnknownCount`；其余计数（246 检测、58 可排名、4 地区、85 重复出口、6 出口变化、4 延迟失败、1 地区未知）与样例一致。属既有首页统计实现差异，建议由首页/排名对应任务确认口径；本次未修改该实现。

## 7. 复跑方式与真机接续前置

```sh
# 需先安装依赖并构建共享契约（仓库常规流程）
pnpm install --frozen-lockfile
pnpm --filter @proxyhub/contracts run build

# 运行本次服务端/前置核对，默认写出 apps/server/verification/devices/record.json
node apps/server/verification/devices/run.ts
```

- 脚本只监听 `127.0.0.1` 临时端口，使用临时目录、受控执行器与脱敏 fixtures；结束后关闭应用与反向代理并删除临时目录；不修改任何客户端配置、系统代理或用户数据卷。
- 脚本读取的客户端/设备前置信息：macOS 版本、屏幕锁定（`ioreg` 的 `CGSSessionScreenIsLocked`）、已安装 Clash 版本（`Info.plist`）、运行状态（`ps -o comm=`，避免命令行参数误判）、USB 设备（`system_profiler`）、Xcode/simctl/libimobiledevice 可用性；均为只读检查。
- 真机执行前需：
  1. 备份测试设备已有 Clash / Quantumult X / Shadowrocket 配置并记录客户端与系统版本；
  2. 准备测试设备可访问且信任的 HTTPS 基址（推荐公开可信证书的反向代理；若使用自签 CA，需在测试设备明确信任并记录步骤）；
  3. 在已解锁的桌面/真机上按第 6 节逐项执行并保存脱敏截图、节点可见清单与时间；
  4. 客户端缓存残留与服务端响应分开记录；不以客户端自动清缓存作为 ProxyHub 通过条件。
