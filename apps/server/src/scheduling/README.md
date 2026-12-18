# 检测调度（PH15）

`apps/server/src/scheduling/` 协调每日 03:00（UTC+8）自动全量、首页「重新检测」与订阅源「立即更新」，保证同一时刻仅执行一轮。实现不包含真实拉取/探测/发布链路，PH23 通过 `TaskExecutor` 接入。

## 模块

| 文件 | 作用 |
| --- | --- |
| `clock.ts` | `SchedulerClock` 接口、`RealClock` 与测试用 `ManualClock`（虚拟时间、定时器按到期顺序触发）。 |
| `schedule.ts` | `nextDailyRunAt`（默认 UTC+8 03:00，固定偏移）、默认整轮截止 `DEFAULT_ROUND_TIMEOUT_MS`（30 分钟，PH27 压测复核）与单项超时 `DEFAULT_ITEM_TIMEOUT_MS`（60 秒）。 |
| `scheduler.ts` | `DetectionScheduler`：请求去重/并集/全量覆盖、派发、整轮截止、取消、启动恢复与状态视图。 |
| `routes.ts` | `/api/tasks` 任务状态与提交接口（注册在 `app.ts`，挂到 `app.scheduler`；受 PH13 管理会话与写入来源校验保护）。 |
| `source-hook.ts` | `createSourceDetectionHandler`：适配 PH12 `SourceService.onDetectionRequest`，把来源操作的 `SourceDetectionRequest` 提交为单源任务。 |

## 调度规则

- 每日 03:00（UTC+8）触发 `scheduled_full`；手动全量与单源立即更新不改变下一次自动计划时间。
- 全量任务在**启动时**读取最新启用来源与 `listVersion` 写入 `DetectionTask.sourceSnapshots`；列表刷新、停用/删除来源在启动时生效。
- 单源请求只处理该来源；同一来源同一 `listVersion` 且仍在等待/运行中的请求去重；多个待执行单源请求按来源取并集，执行为一轮 `sources` 任务。
- 待执行全量请求覆盖排队中的单源请求：被覆盖请求的 `TaskRequest.mergedIntoTaskId` 指向全量任务，`TaskRequestStatusView.mergedIntoFull=true`，全量任务仍等待时 `displayLabel` 为「已并入全量检测」。排队中的全量请求再次触发时合并到同一排队任务。
- 运行/排队任务被取消或整轮截止后，后续队列继续派发；已中断任务的迟到回包与结果写入被忽略或拒绝（`TASK_CLOSED`）。
- 启动时先核对未完成任务：上次进程遗留的 `running` 任务记为 `engine_exit`（整轮中断），再派发已持久化的排队任务与等待请求。
- 可选 `onTaskFinished(taskId)` 在任务正常完成、中断或启动恢复收尾后同步调用（回调异常不影响任务状态与后续派发）；`buildApp()` 用它将任务结果交给 PH20 `PublishingService.publishTaskResult` 执行发布/回退，并在启动调度器前先运行 `publishing.reconcileStartup()`。

## 单项超时与整轮截止

- `TaskExecutorContext.itemTimeoutMs` 限制每次独立探测的有效时间，等待浏览器槽位时暂停，恢复时扣除前面已消耗的时间。单项超时只影响该候选，暂时性未知默认最多复测一次，没有已核实网页事实时，最终超时记为暂时无法确认。后续清理或 GeoIP 超时仍保留截止前已核实的明确网页结论，排名资格按出口无法核实处理。复测和排队均受取消与整轮截止约束。
- 服务入口将 `PROXYHUB_ITEM_TIMEOUT_MS`（默认 60000）抬高至至少 `页面 + 2 × 出口 + 延迟 + GeoIP + 6000` 毫秒，GeoIP 至少预留 100 毫秒。直接注入调度器的测试可用短预算复现超时。
- 调度器用 `roundTimeoutMs` 定时器控制整轮截止：到期把任务记为 `endReason: 'timeout'` 并中止 `signal`；整轮中断不发布本轮部分结果（发布判定归 PH23/发布任务）。
- `TaskExecutorContext.recordProbeResults` 在写入前核对任务仍为当前运行轮次，并复用存储层对来源启用、清单版本与节点归属的校验，拒绝过期版本与迟到回包。

## PH23 接入点

```ts
const scheduler = new DetectionScheduler({
  storage,
  executor: {
    async run(context) {
      // context.task.scope / context.task.sourceSnapshots / context.signal / context.itemTimeoutMs
      // 逐来源刷新与探测；结果通过 context.recordProbeResults(...) 写入
      // 正常完成返回 { endReason: 'normal' }；探测内核异常退出返回 { endReason: 'engine_exit' } 或抛错
    },
  },
  // 可选：clock / roundTimeoutMs / itemTimeoutMs / schedule
});
```

`buildApp({ config, scheduler: { executor, ... } })` 可注入执行器与时钟；未注入时使用占位执行器（返回 `engine_exit`），仅用于 PH23 接入前的骨架运行。`app.scheduler` 供来源任务（添加来源、换链、重新启用后）调用 `requestSourceAdded(sourceId)` / `requestSingleSource(sourceId)`，PH12 `SourceService` 的 `onDetectionRequest` 可直接使用 `createSourceDetectionHandler(app.scheduler)`。

## 任务接口

见 `packages/contracts/http-api.md` 的「任务接口」一节。任务路由注册在 `/api/*` 下，由 PH13 `registerAuthGuard` 自动保护：需要有效管理会话 Cookie，写请求（提交与取消）还需通过同源来源校验（`Origin`/`Referer`）。
