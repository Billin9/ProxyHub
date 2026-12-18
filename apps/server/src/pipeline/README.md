# 单节点检测流程与受控并发执行器（PH19）

本目录把 PH06（节点格式与兼容性）、PH10（Gemini 提问界面探测）、PH11（Mihomo 节点隔离与归属）串联成单节点检测流程与可注入调度器的受控并发执行器，输出有归属的 `NodeAssessment` 与脱敏采样记录，供 PH20/PH21/PH23 接续。

## 文件

| 文件 | 职责 |
| --- | --- |
| `types.ts` | 默认参数（轻量并发 12、浏览器并发 3、同节点 1 页、单页 30 秒、最多复测 1 次）、统一目标配置、探测后端与页面探测接口。 |
| `single-node.ts` | 单节点检测流程 `detectNodeCandidate`：静态兼容性预检 → 隔离绑定探测（Mihomo 延迟预筛 → 出口前 → 匿名页面 → 出口后）→ 排名资格与未入选原因 → 脱敏采样记录；另含单项超时结果与原始节点还原。 |
| `concurrency.ts` | `BrowserPageGate` 限制全局页面并发与同一节点互斥，`ItemBudget` 从单项有效时间中扣除排队等待。 |
| `executor.ts` | `DetectionPipelineExecutor`：实现 PH15 `TaskExecutor`，读取任务快照中的来源清单、按受控并发探测、即时写入存储、上报内核失败、拒绝迟到/过期结果；`createIsolatorProber` / `createManagerProber` 适配探测后端。 |
| `sanitized-sample.ts` | 脱敏采样记录结构、出口 IP 稳定标签 `ExitLabeler`、原因代码净化与 `summarizeSamples` 汇总。 |

## 单节点检测语义

1. **静态评估（不探测）**
   - Clash Provider 与 QX Server Remote 任一明确不兼容 → `eligibility = { state: 'ineligible', reason: 'protocol_incompatible' }`，`nonSelectedReason = 'protocol_incompatible'`，`web = null`，出口/延迟为 `not_observed`（界面显示「未观测」），不产生任何探测请求。
   - 转换器异常（预检通过后转换抛出其他错误）或缓存节点无法还原 → `eligibility = { state: 'unconfirmed', reason: 'conversion_error' }`，`web = null`，出口/延迟为 `not_observed`，`nonSelectedReason = 'web_unknown'`（契约的 `NonSelectedReason` 未单列转换异常，排名侧同样计入 `web_unknown`），不得误报访问受限。
2. **隔离探测**：兼容候选经 `probeNodeIsolated` 绑定同一节点，在出口前执行 Mihomo 延迟预筛。`PROXYHUB_PREFILTER_MAX_LATENCY_MS` 默认 `1000`，仅延迟有效且 ≤ 阈值时继续执行「出口前 → 匿名页面 → 出口后」，排名复用这次延迟。已核实的超阈值结果记 `latency_over_threshold`，超时、缺少有效值或归属不明记 `latency_failed`。这两类候选均跳过出口和浏览器，保留 `web = null`，计入检测总数并按各自原因汇总。设为 `0` 时按「出口前 → 匿名页面 → 出口后 → Mihomo 延迟」执行。排名使用 `Mihomo /proxies/{name}/delay` 返回的毫秒数，墙钟耗时记录在 `timing`。
3. **排名资格**：网页 `accessible` 时按 `ranking/eligibility.ts` 顺序检查：出口可核实 → 前后出口 IP 相同（规范化后比较）→ 出口 GeoIP 地区已知（只取出口 GeoIP，不读页面地区）→ Mihomo 延迟有效；首个未通过项即 `nonSelectedReason`。网页 `restricted` / `unknown` 时分别记 `web_restricted` / `web_unknown`。
4. **保留网页结论**：`probeNodeIsolated` 在网页步骤归属已核实的情况下保留页面结论；之后的出口后查询、延迟或归属无法确认只影响排名资格（如 `egress_unverifiable`），不改写为访问受限。归属不明的网页步骤仍统一记为 `unknown / load_failed`。
5. **采样记录**：每条成功入库结果对应一条 `SanitizedProbeSample`，包含任务、来源、清单版本、`nodeKey`、任务内节点标签 `N1…`、出口标签 `E1…`、地区代码、延迟、归属与安全原因代码、计时与请求次数；**不包含**节点名称、服务器、端口、凭据、订阅链接、原始出口 IP、`probe_id` 或原始错误文本。`summarizeSamples` 可汇总节点数与请求数等指标。

> 契约 `NodeAssessment.eligibility` 不可为空；网页未通过（`restricted` / `unknown` / `null`）时排名评估不参与，按既有存储测试约定填入 `{ state: 'unconfirmed', reason: 'egress_unverifiable' }` 占位（转换异常在静态跳过时直接填 `{ state: 'unconfirmed', reason: 'conversion_error' }`）。排名与界面以 `NodeAssessment.web` 和未入选原因为准，不使用该占位值。

## 受控并发执行器

```ts
import { MihomoProbeIsolator } from './probe/isolation.ts';
import {
  DetectionPipelineExecutor,
  createIsolatorProber,
} from './pipeline/index.ts';

const isolator = new MihomoProbeIsolator({
  binaryPath: '/usr/local/bin/mihomo',
  workDir: path.join(dataDir, 'mihomo', 'runtime'),
});
await isolator.start();

const executor = new DetectionPipelineExecutor({
  storage,
  prober: createIsolatorProber(isolator),
  targets: {
    egress: { url: 'https://<出口查询接口>', timeoutMs: 8_000, requireProbeIdEcho: true },
    latency: { url: 'https://<统一延迟目标>', timeoutMs: 5_000 },
    web: { targetUrl: 'https://gemini.google.com/', timeoutMs: 30_000 },
  },
  resolveRegion: async (exitIp) => geoipLookup(exitIp),
  // 默认 lightweightConcurrency 12、browserConcurrency 3、
  // maxPagesPerNode 1、pageTimeoutMs 30_000、unknownRetries 1
  onSample: (sample) => { /* 脱敏采样记录（可选） */ },
  onRunSamples: (taskId, samples, summary, stats) => { /* 本轮汇总与并发/排队/超时统计（可选） */ },
});

// PH23 将其注入调度器 / buildApp({ scheduler: { executor } })
```

- **轻量并发 12**：执行器以 `lightweightConcurrency` 个 worker 处理候选探测流水线（同一候选内出口观测、页面与延迟串行执行），因此出口/延迟步骤的并发不超过 12；默认首版起始值，可构造时覆盖但不在管理界面暴露。
- **浏览器并发 3 / 同节点最多 1 页**：页面步骤经 `BrowserPageGate` 排队，全局并发不超过 `browserConcurrency`，同一 `nodeKey` 同时最多 `maxPagesPerNode` 页；等待期间任务取消立即退出队列。
- **超时**。每次独立探测有 60 秒有效预算，包含绑定、两次出口查询、页面、延迟、清理和 GeoIP。只有等待浏览器槽位暂停计时，多次排队均按剩余预算恢复。页面取得槽位后限时 30 秒。没有明确网页结论时，单项及页面超时记为 `unknown / timeout`，细分原因为 `item_timeout` 和 `page_timeout`。网页步骤在截止前已核实归属且已有明确结论时，后续超时保留该网页判定，出口记为无法核实、延迟记为失败，不复测、不凭迟到证据入选。此时执行日志的单项超时次数会增加，最终网页未知不重复计数。整轮 30 分钟的时钟始终运行，排队中断不会伪造节点超时结果。
- **复测**。默认 `PROXYHUB_UNKNOWN_RETRIES=1`，设为 `0` 关闭。首测结束、确认清理后把符合条件的候选放到队尾，所有首测均已派发才启动复测。重新检查任务、内核、来源和清单版本，走完整的独立绑定和新 `probe_id` 流程。PH11 针对配置重载的步骤重试与整项复测分开统计。
- **白名单**。单项超时、网页超时、已核实归属的页面网络故障、出口前查询超时或网络故障可进入复测白名单。单项超时后先停止本次探测并确认清理，再按白名单使用新绑定复测。预筛延迟请求超时则记为 `latency_failed`，结束该候选的检测。页面 `load_failed` 需要 Chromium 明确报告连接中断、代理或隧道连接失败、网络变更、空响应，或 HTTP 502/503/504。出口前 `egress_before_unverified` 需同时有 `request_timeout`、`request_network` 或 HTTP 502/503/504，且没有其他异常。受限、验证码、登录拦截、空白、无法识别、普通加载失败、格式不兼容、转换异常、回显异常、归属或清理无法核实均不复测。网页已通过但出口后、地区或延迟失败仍按原资格规则处理。
- **记录口径**。每个候选仅写一条最终记录。脱敏样本的 `unknownReasons` 保留归属排查线索，`unknownReason` 与首页 `stats.probe.unknownReasonCounts` 只计最终未知原因。首测与复测的请求数、各阶段耗时按候选累加，Mihomo 延迟只取最后一次观测。主页的平均值按实际参与该步骤的候选数计算，页面含启动和关闭、不含排队，清理指释放绑定。总耗时包含排队与其他开销，不含等待重新派发。
- **执行统计**：`onRunSamples` 第四个参数提供本轮 `jobCount/completedJobs/itemTimeouts/pageTimeouts/droppedStaleResults/maxActiveJobsObserved` 与浏览器闸门统计（含 `maxActivePagesObserved`、`maxActivePerNodeObserved`、`maxQueuedWaitersObserved`、`totalAcquired`），仅含脱敏数值，供压测与日志观测；`index.ts` 在 `[probe]` 汇总行输出。
- **回收与迟到结果**：任务取消/整轮截止/内核失败时，外部取消信号会中止当前出口请求、关闭页面、立即释放绑定并关闭该监听器连接（`probe-attribution.ts` 新增 `IsolatedProbeRequest.signal` 支持）；`whenIdle()` 等待连接与页面槽位回收完成。结果写入前核对任务仍为当前运行轮次；任务已结束、来源已停用或清单版本已被替换时，存储拒绝的结果与迟到结果不入库也不输出采样记录。
- **内核异常退出**：每次探测前后读取后端失败状态；一旦失败关闭，停止派发剩余候选、不写入当前结果并返回 `{ endReason: 'engine_exit' }`，由 PH15 调度器按整轮中断处理。
- **目标配置**：`types.ts` 提供默认目标常量用于本地开发约定；真实部署必须在获准环境核对出口查询、延迟目标与 Gemini 地址的可用性、TLS 与网络限制后再启用。

## 测试与验证

```sh
pnpm --filter @proxyhub/server run typecheck
node --test apps/server/test/pipeline-single-node.test.ts apps/server/test/pipeline-executor.test.ts
```

- `pipeline-single-node.test.ts`：静态不兼容/转换异常、NodeRef 绑定、排名资格顺序与网页结论保留、地区无关性、归属不明归未知、脱敏输出、单项超时结果。
- `pipeline-executor.test.ts`：经 PH15 调度器与真实存储的事务链路、受控并发上限 12/3/1、排队预算、白名单复测与重启汇总、页面与单项超时、任务取消与整轮截止清理、来源版本替换拒绝旧结果、内核失败、交错回包与迟到响应不污染、出口后观测失败仍保留网页可访问结论。
- 本地排队、Chromium 并发和内存对照见 [PERF.md](../../verification/pipeline/PERF.md)。原受控环境采样记录位于 `apps/server/verification/pipeline/`（本地 FakeProbeKernel + stub 出口 + stub 页面；**不是**真实 Mihomo/真实线路/真实 Gemini）。

## 边界与未覆盖

- 真实第三方线路与真实 Gemini 页面未在本任务中验证（无授权环境/凭据）；仅在本地受控环境中用假内核、stub 出口与 stub 页面测试。真实线路验证需在获准环境中另行记录节点数、请求数、反例与未覆盖项。
- 默认目标 URL 未在真实网络验证；`resolveRegion` 需由部署环境注入真实出口 GeoIP 解析，未注入时只使用出口查询响应中的地区字段。
- 浏览器并发 1/2/4、2,000 候选、订阅数与并发矩阵、单项超时与中断回退已在 PH27 受控环境压测（见 `apps/server/verification/load/RECORD.md`）；真实第三方线路与长期负载仍待在获准环境验证。
- 目标校验、DNS 守卫、Mihomo 配置回滚等仍由 PH11 `probe/` 模块负责，本目录只消费其归属结果。
