# PH11 隔离与探测归属实测记录

- 验证时间：2026-12-17 02:26–02:27（Asia/Shanghai；UTC 2026-12-16T18:26:40Z 前后）
- 分支 / 提交：`Billin9/ph11-isolation`（本次改动提交见 git 历史）
- 验证入口：`bash apps/server/verification/probe-isolation/run.sh --output-dir /tmp/ph11-final`
- 原始记录：`record.json`（同目录）
- 结论：**59/59 项检查通过；31 条归属记录（29 已验证、2 按预期归未知）；31/31 真值日志核对一致；目标日志 36 条；来自应用容器自身 IP 的直连请求 0 条。**

> 说明：出口为目标 stub 与本地合成页面，不是真实 Gemini 或真实第三方线路；页面判定通过经节点监听器的 HTTP 请求读取 stub 页面得到，不是无头 Chromium 实测（见「未覆盖项」）。出口查询、页面请求、延迟测量均来自真实 Mihomo v1.19.34 内核的独立监听器与受控出口容器。

## 1. 环境与版本

| 项目 | 值 |
| --- | --- |
| 宿主 | macOS 27.0.1（26A434），Darwin 27.0.0 arm64；OrbStack 2.2.5；Docker 29.8.2（Engine 29.8.2） |
| 应用容器 | `node:24-bookworm-slim`（image `sha256:d16a5d24…`），Debian GNU/Linux 12 bookworm，Node `v24.24.0` |
| Mihomo | `metacubex/mihomo:v1.19.34`（image `sha256:09143e34…`，二进制复制自镜像 `/mihomo`）；`v1.19.34 linux arm64` |
| 内核 / 平台（容器内） | `linux / arm64`，`os.version()`：`#1 SMP PREEMPT Thu Oct 22 22:17:17 UTC 2026` |
| 容器权限 | `uid=0`、`gid=0`；`CapEff=00000000a80425fb`；`NoNewPrivs=0`；`Seccomp=2` |
| 隔离网络 | bridge `ph11lab`：`172.31.240.0/24` + `fd00:240::/64` |
| 应用容器地址 | `172.31.240.30` / `fd00:240::30`（无任何发布端口，`docker port` 为空） |
| 目标 stub | `172.31.240.10:8080`（`target_server.py`，/stub/ip、/stub/gemini、/stub/delay） |
| 受控出口 | A=`172.31.240.21` / `fd00:240::21`（固定延迟 80ms）；B=`172.31.240.22` / `fd00:240::22`（固定延迟 220ms） |
| 控制接口 / DNS 守卫 | 本次：`127.0.0.1:39513` / `udp://127.0.0.1:39450`（均回环） |

## 2. 控制面与端口隔离

- `GET /version` 无密钥返回 **401**；携带内核内随机 256-bit 密钥（`Authorization: Bearer`）返回 `{"meta":true,"version":"v1.19.34"}`。
- 活动绑定期间 `/proc/net/tcp`、`/proc/net/tcp6`、`/proc/net/udp` 中相关监听项全部绑定 `0100007F`（127.0.0.1）：控制 TCP `39513`、DNS 守卫 TCP/UDP `39450`、探测监听器 TCP `39489`；无 `0.0.0.0` 监听。
- `docker port ph11-app` 输出为空（未发布任何端口）。
- 同网另一容器（`node:24-bookworm-slim`）连接 `172.31.240.30` 的 `39513`（控制）、`39450`（DNS 守卫）、`39489`（探测监听器）结果均为 `refused`。

## 3. 各场景实际观测

### 3.1 交错 A/B（`interleaved_ab`）

| 候选 | 绑定（代理 / 监听器 / 端口） | 出口前/后 IP | 页面 | Mihomo 延迟 | 计时（出口前 / 页面 / 延迟墙钟 / 总计） | 记录 |
| --- | --- | --- | --- | --- | --- | --- |
| A | `phprobe_node_2` / `phprobe_in_2` / `39445` | `172.31.240.21` / `172.31.240.21`（region `jp`，模拟） | accessible | 86 ms | 109 / 87 / 87 / 404 ms | 4 条全部 verified |
| B | `phprobe_node_3` / `phprobe_in_3` / `37987` | `172.31.240.22` / `172.31.240.22`（region `us`，模拟） | restricted（`region_unsupported`） | 223 ms | 238 / 225 / 224 / 947 ms | 4 条全部 verified |

- 两者监听器与代理名不同；每条记录的 `probe_id` 与目标真值日志对端 IP 一致；出口 A/B 基础延迟 80/220ms 均体现在 Mihomo 延迟中。

### 3.2 串行 A→B→A（`serial_aba`）

| 步骤 | 监听端口 | 出口前/后 IP | 页面 | Mihomo 延迟 | 绑定 |
| --- | --- | --- | --- | --- | --- |
| A1 | `38541` | `172.31.240.21` ×2 | accessible | 90 ms | `phprobe_node_4` |
| B | `44041` | `172.31.240.22` ×2 | restricted | 232 ms | `phprobe_node_5` |
| A2 | `34061` | `172.31.240.21` ×2 | accessible | 92 ms | `phprobe_node_6` |

- 9 个 `probe_id` 全部唯一；三组 12 条归属记录均 verified；真值日志逐条匹配。

### 3.3 长连接与释放前关闭旧隧道（`long_connection`）

- 对 A 绑定 `203c556b…`（监听 `45321`）建立 CONNECT 长隧道，隧道内请求返回 `exit_ip=172.31.240.21`、`probe_id` 回显一致，连接保持（目标日志 `keep_alive=true`）。
- 释放前控制接口可见 1 条匹配该监听器的活动连接；`releaseBinding` 返回 `closedConnections=1`、`staleConnections=0`、`portQuarantined=false`；客户端隧道在 1.5s 内读到关闭，释放后控制接口匹配连接为 0。

### 3.4 迟到响应（`late_response`）

- 对 A 请求 `__sim_reply_delay_ms=1000`，客户端 250ms 超时：`kind=timeout`，实际 260ms 返回；目标真值日志记录该 `probe_id` 对端为 `172.31.240.21`。
- 迟到响应挂起期间探测 B：4 条记录全部 verified，出口 `172.31.240.22`，延迟 233ms，页面 restricted；B 的记录不含迟到 `probe_id`。
- 之后释放迟到绑定：`closedConnections=0`、`staleConnections=0`（连接在目标响应后已自然结束）。

### 3.5 DNS 变化与解析缓存（`dns_change`）

同一域名 `dyn.lab` 在绑定存活期间依次修改解析表，每次新连接都重新经 DNS 守卫解析（TTL=0，共 15 次解析调用）：

| 步骤 | `dyn.lab` 解析结果 | 实际结果 |
| --- | --- | --- |
| a | `172.31.240.21` | 请求返回 `exit_ip=172.31.240.21` |
| b | `172.31.240.22` | 新连接返回 `exit_ip=172.31.240.22`（未复用旧地址） |
| private | `10.0.0.5`（不在允许列表） | 返回 HTTP 502；目标真值日志 0 条；无直连 |
| mixed | `172.31.240.21` + `fd00:240::99` | 返回 HTTP 502；目标真值日志 0 条（未回退到允许的 IPv4） |
| recover | `172.31.240.21` | 新连接重新返回 `172.31.240.21` |

### 3.6 双栈目标（`dual_stack` / `dual_stack_ipv6_off`）

- AAAA-only 域名 `aaaa-only.lab`（`ipv6: true`）：请求成功，目标返回 `exit_ip=172.31.240.21`；出口 A 日志显示该 `probe_id` 的客户端地址为 `fd00:240::30`（IPv6），证明 Mihomo 实际经 IPv6 拨号到出口。
- 混合地址 `mixed-private.lab`（`172.31.240.21` + `fd00:240::99`）：绑定前即被拒绝，`target_blocked` / `reason=private`，未建立监听器。
- 另起 `ipv6: false` 内核（同镜像 v1.19.34）探测 AAAA-only 节点：请求返回 HTTP 502，目标真值日志 0 条（失败关闭，无直连/回退）。
- 默认严格策略（未放行实验地址）校验 `10.0.0.5`：`blocked:private`。

### 3.7 策略丢失 / 节点移除 / 页面探测中重载 / 死节点（`policy_loss`）

- 读取当前探测配置生成外部配置并重载为 `MATCH,DIRECT`：`verifyBinding` 返回 `{ ok: false, reason: 'policy_lost' }`，明细为兜底规则不是 `MATCH,REJECT` 且存在 `DIRECT` 规则；释放后我方配置恢复（`error=null`）。
- 外部重载移除节点与监听器（`proxies=[]`、`listeners=[]`、`MATCH,DIRECT`）：`verifyBinding` 返回 `proxy_missing`；向旧监听端口发请求得到 `ECONNREFUSED`，目标真值日志 0 条、无直连；释放恢复成功。
- 页面探测进行中（页面响应注入 800ms 延迟）由外部重载移除节点/监听器：
  - 归属失效触发取消信号（`webSignalAborted=true`、`webAbortedObserved=true`），主动关闭该监听器连接（释放时 `closedConnections=1`）；
  - 结果 `attribution=unknown`，`unknownReasons=['proxy_missing: 节点代理 phprobe_node_14 不存在', 'after:binding_lost']`；`egress` 归 `unverifiable`、`latency` 归 `failed`、`web` 归 `unknown/load_failed`（未误报受限）；
  - 只产生出口前（verified）与页面（unknown）两条记录，之后不再发起出口后查询与延迟测量；释放恢复我方配置后再次探测 A 成功（verified，出口 `172.31.240.21`，延迟 103ms）。
- 死节点（出口 A 的 9 端口未监听）：出口前请求 3451ms 后返回 HTTP 502，归未知；仅 1 条归属记录，未启动页面探测，目标真值日志 0 条，无直连。

## 4. 归属与真值核对汇总

| 指标 | 数值 |
| --- | --- |
| 检查项 | 59 / 59 通过 |
| 归属记录（`AttributionRecord`） | 31（29 verified、2 按预期 unknown） |
| 真值核对项（每条记录的 `probe_id` 对应对端 IP） | 31 / 31 一致（2 条 unknown 记录目标无外连条目，无错配） |
| 目标真值日志条目 | 36 |
| 出口 A / B 上游日志条目 | 46 / 26 |
| 本容器自身 IP 出现在目标日志（直连泄漏） | 0 |

说明：2 条 unknown 记录为「页面探测中外部重载」的页面记录（目标已收到请求、对端为 A，但归属失效归未知）与「死节点」出口记录（目标无条目）；真值核对只判定已有条目的对端 IP 是否匹配。

## 5. 实现与验证过程中发现的问题

- 首次实测时，交错场景 A 的首次出口请求在另一节点绑定触发 `PUT /configs?force=true` 的瞬间返回 HTTP 502（约 2ms，未到达出口）。真实内核的配置重载会短暂影响重载窗口内新建的连接。
- 处理：`NodeBindingManager` 提供 `waitForIdle()` 等待排队变更完成，探测步骤发起前等待配置稳定；若请求恰逢我方配置重载窗口出现瞬时 502/503/网络错误且配置版本变化、绑定仍通过校验且未取消，则重试一次（新 `probe_id`，旧 `probe_id` 记入 `previousProbeIds`）；策略丢失、节点移除、取消、`probe_id` 异常不重试。单测覆盖该重试路径，重跑实测 59/59 通过（本次最终记录中未触发重试）。
- 另验证 file 类型 `proxy-provider` 无法被 `listeners[].proxy` 按名引用（Mihomo 日志 `proxy slot1node not found`），因此未采用 provider 热更新方案。

## 6. 未覆盖项与边界

- **真实 Gemini / 无头 Chromium**：本次页面为本地合成 stub，经节点绑定监听器用 HTTP 请求读取并判定；未在容器内启动 Chromium。PH10 的浏览器探测单测已覆盖页面判定逻辑与 `proxyServer` 使用，`probeGeminiPrompt` 已支持 `signal` 在归属失效时中止；真实浏览器 + 隔离出口的端到端验证留给 PH19 / 第 02 组。
- **真实第三方节点协议**：实测出口为 `type: http` 受控代理；ss / vmess / trojan / vless / hysteria2 / wireguard 经真实内核拨号与目标校验需在真实线路或后续环境补测。
- **实验地址放行**：出口容器使用 `172.31.240.21/22` 与 ULA 地址，实测通过 `allowedAddresses` 精确放行；默认严格策略只允许公网，已由单元测试与本次 `blocked:private` 检查覆盖。
- **真实 GeoIP**：`resolveRegion` 在实测中为模拟映射（A→jp、B→us），不访问外部 GeoIP 服务。
- **HTTPS 出口查询**：`requestViaHttpProxy` 的 CONNECT+TLS 分支未做真实 TLS 握手测试；实测目标均为 HTTP，真实 Gemini 的 HTTPS 由 Mihomo 内核处理。
- **系统 DNS 缓存**：实测用注入解析器 + TTL=0 验证解析变化；生产默认解析器走系统 DNS，宿主级缓存（如 macOS mDNSResponder）未在本次覆盖。
- **规模与长时间负载**：未测 200/2,000 候选、并发 12/浏览器 2、100 份订阅与长时间运行，属于第 13 组 / PH13。
