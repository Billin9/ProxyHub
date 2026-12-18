# 探测隔离与请求归属（PH11）

本目录在既有 `gemini-browser-probe.ts` 基础上新增 Mihomo 节点隔离、实际连接目标校验与归属记录。
目标：同一候选的出口查询、页面流量和延迟测量都绑定到指定节点的独立回环监听器；绑定失效、策略丢失或归属无法核实时立即停止本次外连并记为未知，禁止直连或改走其他节点。

## 文件

| 文件 | 职责 |
| --- | --- |
| `target-guard.ts` | 绑定前节点地址校验 + 回环 DNS 守卫（UDP/TCP）。每次 Mihomo 解析节点域名都重新校验全部 A/AAAA 公网地址；任一非公网即整体拒绝；默认 TTL=0 不缓存。复用 `../outbound/index.ts` 分类规则。 |
| `mihomo-controller.ts` | 只回环 + 独立密钥（`Authorization: Bearer`）的 Mihomo 控制客户端：版本、配置/规则/代理读取、显式节点延迟接口、配置重载、连接列表与关闭连接。不提供任何 selector/策略组切换方法。 |
| `mihomo-config.ts` | 探测配置生成与校验：每节点独立 `listeners[].proxy`（`listen: 127.0.0.1`）、`MATCH,REJECT` 唯一兜底、无 `proxy-groups`、控制接口回环 + 密钥、DNS 守卫、节点字段白名单与危险字段拒绝；运行时策略校验。 |
| `loopback-port.ts` | 回环端口分配器（释放前不复用；旧连接未确认关闭的端口进入隔离集合永不复用）与监听器探活。 |
| `mihomo-kernel.ts` | 内核适配器：原子写入 0600 配置（工作目录 0700）、启动/停止 Mihomo 子进程、启动 DNS 守卫、独立密钥生成、重载配置、验证控制接口鉴权（无密钥 401、正确密钥 200）、日志脱敏。 |
| `node-binding-manager.ts` | 节点绑定与释放：串行化配置变更；获取前校验目标；重载后校验运行时策略与监听器就绪，失败回滚/失败关闭；释放时按监听器端口/名称/代理链关闭旧连接（含 CONNECT 隧道），确认监听器关闭后才归还端口。 |
| `probe-attribution.ts` | 单候选探测执行与归属记录：出口查询（前/后）、页面探测、Mihomo 延迟；每步前后校验绑定并生成 `AttributionRecord`；归属不明统一映射为未知；`requestViaHttpProxy` 支持 HTTP 与 CONNECT+TLS 目标、超时/取消后销毁连接。 |
| `isolation.ts` | 组合入口 `MihomoProbeIsolator`、`createProbeNodeFromCandidate` 与统一导出。 |

## 主要接口

```ts
import {
  MihomoProbeIsolator,
  createProbeNodeFromCandidate,
  probeNodeIsolated,
} from './probe/isolation.ts';

const isolator = new MihomoProbeIsolator({
  binaryPath: '/usr/local/bin/mihomo', // 容器内路径
  workDir: path.join(dataDir, 'mihomo', 'runtime'),
  ipv6: true,
  // 默认严格只允许公网；resolve / blockedAddresses 可注入。
});
await isolator.start();

const result = await isolator.probeNode(createProbeNodeFromCandidate(candidate), {
  egress: { url: 'https://<出口查询接口>', timeoutMs: 8000, requireProbeIdEcho: false },
  latency: { url: 'https://<统一延迟目标>', timeoutMs: 5000, prefilterMaxMs: 1000 },
  web: { targetUrl: 'https://gemini.google.com/', timeoutMs: 30000 },
  resolveRegion: async (ip) => geoipLookup(ip),
});
await isolator.stop();
```

`IsolatedProbeResult` 的 `egress`、`latency`、`web` 直接使用 `@proxyhub/contracts` 的状态类型；`records` 为每一步的归属记录（`kind`、`phase`、`probeId`、`proxyName`、`listenerPort`、`configVersion`、`attribution`、`unknownReasons`、耗时、出口 IP、`probeIdEchoed`、`measuredDelayMs`、`attempts`、`previousProbeIds`）。

后续任务也可只使用 `NodeBindingManager`（`acquireNode` / `verifyBinding` / `closeBindingConnections` / `releaseBinding` / `waitForIdle`）自行编排探测；`MihomoProbeIsolator.controller` 暴露控制客户端，`MihomoProbeIsolator.manager` 暴露绑定管理器。

## 关键语义

- **节点绑定**：每个活动节点获得唯一 `leaseId`、内部代理名 `phprobe_node_N`、独立监听器 `phprobe_in_N`（`127.0.0.1:<port>`）。`acquireNode` 前校验节点字段白名单（禁止 `dialer-proxy`、`interface-name`、`routing-mark` 与未知字段）以及服务器地址公网校验；重载后校验运行时无 `DIRECT`、规则仅为 `MATCH,REJECT`、无自定义策略组、代理存在且监听器可连接。校验失败会移除新绑定、回滚配置，仍失败则失败关闭（管理员再次获取/校验均拒绝）。
- **延迟测量**：只调用 `GET /proxies/{proxyName}/delay` 显式节点接口；配置中没有自定义 selector，客户端也不暴露切换方法。
- **延迟预筛**。运行时 `PROXYHUB_PREFILTER_MAX_LATENCY_MS` 默认 `1000`。初次延迟请求前后校验同一绑定，目标请求超时取阈值和 `PROXYHUB_LATENCY_TIMEOUT_MS` 的较小值，本地回传最多额外预留 50 毫秒。已核实的延迟超过阈值时记 `latency_over_threshold`。超时、无有效延迟或归属不明时记 `latency_failed`。两类结果都跳过出口和页面，通过者复用测得的延迟。设为 `0` 时在网页后出口复核之后测量。
- **释放与复用**：`releaseBinding` 先通过 `/connections` 按 `inboundPort` / `inboundName` / `chains` 找到该监听器连接并 `DELETE /connections/{id}`，轮询确认清空；再重载移除监听器与节点并确认端口已关闭。仍有连接或监听器未确认关闭时端口进入隔离集合，后续永不复用。
- **归属不明即未知**。延迟预筛阶段的归属失败保留 `web = null`。进入出口、网页阶段后，出口请求使用唯一 `probe_id`（请求头与响应回显可选核对），超时/取消会销毁连接并丢弃迟到响应。绑定失效、策略丢失、节点被移除、目标校验失败、`probe_id` 不匹配、解析失败或请求失败时：`attribution = 'unknown'`，`egress = { state: 'unverifiable' }`，`latency = { state: 'failed' }`，网页判定统一记为 `{ kind: 'unknown', reason: 'load_failed' }`（不新增契约枚举，避免误报为受限）；并停止后续步骤。页面已可访问但前后出口 IP 漂移、地区未知或延迟失败时归属仍为已验证，保留网页结论，由 `ranking/eligibility.ts` 产出 `egress_changed` / `region_unknown` / `latency_failed`。网页步骤自身归属已验证时（即使之后的出口后查询或延迟步骤归属不明），仍保留该页面结论，后续步骤失败只体现为出口/延迟无法核实（由 PH19 流水线产出 `egress_unverifiable` 等）。
- **外部取消**：`IsolatedProbeRequest.signal`（PH19 单项超时/任务取消注入）中止时立即停止后续步骤、取消进行中的请求/延迟等待、关闭该绑定连接并尽快释放绑定；已取消的探测不会发起新外连。
- **配置重载竞态**：其他节点绑定/释放会触发 Mihomo 配置重载。探测步骤发起前调用 `waitForIdle()` 等待排队的变更完成；出口观测若在重载窗口内出现瞬时 `request_network` 或 502/503/504，且未取消、绑定仍有效，则等待配置队列稳定、确认配置版本已变化后重试（最多 10 次尝试，每次使用新 `probe_id`，旧 `probe_id` 记入 `previousProbeIds`）；页面步骤若返回 `unknown/load_failed` 且有明确的导航网络错误或 HTTP 502/503/504、延迟步骤若非超时失败，也会在等待配置队列稳定并确认发生过重载后重试（最多 4 次尝试，新 `probe_id`）；验证码、空白页等确定性未知结论与真实超时（如慢页面、延迟失败节点）不重试。`verifyBinding` 对校验期间其他绑定并发释放造成的过期缺失代理不判为策略丢失。PH27 压测确认上述处理可消除 2,000 候选与高并发切换下的瞬时归属失败（`apps/server/verification/load/RECORD.md`）。策略丢失、节点移除、取消、`probe_id` 异常绝不重试。
- **浏览器探测**。每次独立启动 Chromium，通过 `signal` 在取消或绑定失效时关闭。可用输入框须连续稳定 180 毫秒，真实聚焦、输入、清空后再核实仍可用且未发送。显式阻断始终优先。没有可用输入框时，动态页面保留 2 秒窗口，已完成且网络空闲的无脚本静态页缩短至 400 毫秒。
- 整项复测由 [流水线执行器](../pipeline/README.md) 在释放原绑定后重新调度。步骤记录与网页判定仅作为证据，归属检查失败时仍拒绝后续外连。
- **默认严格策略**：`outbound/index.ts` 的 `OutboundValidationOptions` 新增可选 `allowedAddresses`，仅用于隔离验证环境放行精确的实验出口地址；生产不设置，仍只允许公网地址，`blockedAddresses` 优先。

## 测试

```sh
node --test apps/server/test/target-guard.test.ts \
  apps/server/test/mihomo-config.test.ts \
  apps/server/test/mihomo-controller.test.ts \
  apps/server/test/node-binding-manager.test.ts \
  apps/server/test/probe-attribution.test.ts \
  apps/server/test/gemini-browser-probe.test.ts
```

真实 Mihomo 隔离实测（Docker + 双受控出口 + 目标 stub）见 `apps/server/verification/probe-isolation/`。

## 边界与未覆盖

- 实测出口使用 `type: http` 受控代理节点与本地 stub 页面，不代表真实第三方线路与真实 Gemini；真实 Chromium 需要接入 PH19/容器浏览器环境另行验证。
- 目标校验实测使用注入解析器与 TTL=0 DNS 守卫；生产默认解析器基于系统 DNS，不同宿主系统缓存策略（如 macOS mDNSResponder）仍需在部署环境验证。
- `requestViaHttpProxy` 的 HTTPS（CONNECT + TLS）分支未在自动化测试中真实握手；Mihomo 自身的 HTTPS 连接由真实内核处理。
- 200/2,000 候选、并发/订阅数矩阵、超时与内存上限已由 PH27 在受控环境压测（`apps/server/verification/load/RECORD.md`）；真实第三方线路与长期负载仍待获准环境验证。
