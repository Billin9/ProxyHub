# PH11 探测隔离实测（Docker + 真实 Mihomo v1.19.34）

本目录包含可复现的隔离实测脚本与一次实际运行的记录（`record.json` / `RECORD.md`）。
实测验证：真实 Mihomo 内核内每节点独立回环监听器、控制接口独立鉴权、DNS 守卫与双栈限制、
两个受控出口的交错/串行 A→B→A 归属、CONNECT 长隧道与迟到响应、策略丢失/节点移除失败关闭、
控制与探测端口不对外暴露。

## 环境拓扑

```text
ph11lab（Docker bridge，IPv4 172.31.240.0/24 + IPv6 fd00:240::/64，无外网依赖）
├─ ph11-app        172.31.240.30 / fd00:240::30   node:24-bookworm-slim + /usr/local/bin/mihomo
│                  运行 harness.ts + Mihomo（回环控制接口 / 探测监听器 / DNS 守卫）；无发布端口
├─ ph11-exit-a     172.31.240.21 / fd00:240::21   受控出口 A，上游代理固定延迟 80ms
├─ ph11-exit-b     172.31.240.22 / fd00:240::22   受控出口 B，上游代理固定延迟 220ms
└─ ph11-target     172.31.240.10                  目标 stub：/stub/ip、/stub/gemini、/stub/delay
                                                  对出口 B 返回模拟受限页；写 JSONL 真值日志
```

- 受控出口为 `type: http` 代理节点；Mihomo 通过 DNS 守卫解析 `exit-a.lab` / `exit-b.lab` 等域名到实验地址。实验地址为私网/ULA，仅在本次实测的 `allowedAddresses` 精确放行；产品默认仍只允许公网（单测覆盖）。
- `target_server.py` 的 `/stub/gemini` 是本地合成页面（含 `SIMULATED_*` 标记），不是真实 Gemini；`harness.ts` 用经绑定监听器发出的 HTTP 请求读取该页面并判定 accessible/restricted，不是无头 Chromium。真实 Chromium 页面判定由 PH10 单测与后续 PH19 负责。
- DNS 解析表由 `harness.ts` 注入 `resolve` 函数并动态修改，用来验证解析变化、私网地址与公网 A + 私网 AAAA 的混合拒绝；Mihomo 每次拨号都向回环 DNS 守卫查询，守卫返回 TTL=0。

## 运行

前置：

```sh
pnpm install --frozen-lockfile        # 挂载进容器的仓库需要 apps/server/node_modules（yaml / playwright-core 类型加载）
docker pull node:24-bookworm-slim     # 如本机不存在
# 需要本地或可拉取 metacubex/mihomo:v1.19.34、python:3.12-alpine
bash apps/server/verification/probe-isolation/run.sh --output-dir /tmp/ph11-out
```

`run.sh` 的行为：

1. 用 `Dockerfile.runner` 构建 `ph11-node-mihomo:local`（`node:24-bookworm-slim` + 固定 `metacubex/mihomo:v1.19.34` 的 `/mihomo`）。
2. 创建隔离网络与 4 个容器；`ph11-app` 不发布任何端口（无 `-p`），运行 `harness.ts`。
3. `harness.ts` 持有活动绑定并把控制端口、DNS 守卫端口、探测监听器端口写入 `/out/live-ports.json`；`run.sh` 读取后用同网另一容器尝试 TCP 连接这三个端口，并执行 `docker port ph11-app`，把结果写入 `/out/isolation.json`。
4. `harness.ts` 读取隔离报告后继续执行全部场景并写入 `/out/record.json`；脚本默认结束时清理 `ph11-*` 容器与 `ph11lab` 网络（`KEEP=1` 保留）。

产物：

- `record.json`：本次实测的环境、隔离证据、各场景归属记录与真值日志核对、汇总。
- `RECORD.md`：人工可读的环境、实际观测、结论与未覆盖项。

## 实测场景

| 场景 | 验证点 |
| --- | --- |
| 隔离握手 | 控制接口无密钥 401、带密钥 200；`/proc/net/tcp{,6,udp}` 显示控制、DNS 守卫、监听器均绑定 `127.0.0.1`；`docker port` 为空；同网另一容器连接三个端口均被拒绝 |
| `interleaved_ab` | 同时启动 A、B 两节点完整探测（出口前→页面→出口后→Mihomo 延迟），核对各自独立监听器/代理名、出口 IP、页面判定、延迟与真值日志 |
| `serial_aba` | 串行 A→B→A，每次独立 `probe_id`；出口、页面、延迟均与节点一致 |
| `long_connection` | 通过 A 监听器建立 CONNECT 长隧道并保持连接；控制接口确认活动连接；释放 A 时关闭隧道（`closedConnections>=1`、客户端读到关闭、控制接口无残留匹配连接） |
| `late_response` | 对 A 注入 1000ms 延迟响应、客户端 250ms 超时归未知；迟到期间探测 B 仍归属 B，迟到 `probe_id` 不进入任何记录 |
| `dns_change` | 同一域名解析 A→B→私网→混合（公网 A + 非允许 AAAA）→A；核对实际出口、失败关闭无目标外连、无直连回退、DNS 守卫查询记录 |
| `dual_stack` | AAAA-only 域名在 `ipv6: true` 下经 IPv6 实际拨号（出口侧日志客户端地址为 `fd00:240::30`）；混合地址在绑定前拒绝；`ipv6: false` 内核下 AAAA-only 失败关闭 |
| `policy_loss` | 外部重载为 `MATCH,DIRECT` → `policy_lost`；重载移除节点/监听器 → `proxy_missing`，旧监听器请求被拒且无目标外连；页面探测期间外部重载 → 取消信号中止、连接关闭、归属未知；释放恢复我方配置后可继续探测；死节点失败关闭无直连 |

## `record.json` 摘要字段

- `summary.allPassed`、`checksPassed/checksTotal`、`attributionRecords`、`verifiedRecords`、`unknownRecords`、`groundTruthChecks/Matched`、`targetLogEntries`、`directLeakEntries`。
- `environment`：平台、内核版本、Node 版本、Mihomo 版本、uid/CapEff/NoNewPrivs/Seccomp、回环地址、控制无密钥状态、`/proc/net` 监听项、隔离报告。
- `scenarios`：各场景的完整 `IsolatedProbeResult` 摘要、归属记录、真值日志核对与绑定/释放结果；`checks` 为逐项断言明细。
