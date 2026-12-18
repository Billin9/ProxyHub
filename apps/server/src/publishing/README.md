# 原子发布、失败回退与资格变更事务（PH20）

`apps/server/src/publishing/` 负责按设计方案「发布与回退」把一轮检测结果转换为可分发排名，并在来源清单替换、停用、启用、删除时于同一短事务内撤下失效项、重选去重胜者与撤销失去资格的单节点链接。

## 模块

| 文件 | 作用 |
| --- | --- |
| `decision.ts` | 探测记录归类（通过/明确落选/无法确认）、发布统计、复用 PH07 排名模块做全局出口去重与分组、稳定显示名。 |
| `service.ts` | `PublishingService`：`publishTaskResult`、`handleSourceChange` / `createSourceTransactionHook`、`reconcileStartup`；发布计划计算与短事务提交。 |
| `types.ts` | 服务选项与结果类型。 |

持久化证据位于迁移 v4 的三张新表（`storage/publish-records.ts`）：

- `source_eligible_records`：每个来源去重前的全部合格记录（含同出口落选重复项），用于来源变更时重选胜者；不按首页上限截断。
- `publish_candidate_outcomes`：逐任务逐候选的最终结果（published / duplicate_egress / web_restricted / web_unknown / protocol_incompatible / egress_* / region_unknown / latency_failed / latency_over_threshold / conversion_error / not_probed / interrupted / carried_over / withdrawn），每条候选只记一个。
- `task_publish_completions`：任务发布处理记录，保证幂等与重启核对。

`publishTaskResult` 同时把最终未入选原因写回本轮 `probe_records.non_selected_reason`（含 `duplicate_egress`）。

## 发布决定（决策表）

对每个已完成任务（`status=completed`、`endReason` 已记录）：

1. **整轮中断**（`endReason !== 'normal'`）：`interrupted`。不发布本轮任何部分新通过项；撤下本轮明确落选（`web_restricted` / `protocol_incompatible` / `latency_over_threshold`）或来源已失效的旧项，其余仍有资格的旧项沿用原确认时间。首次无旧结果时不生成批次，保持 `unpublished`。
2. **正常完成且范围内至少一条通过**：`published_new`。`publishedAt` 更新为本轮发布时间。
   - `full` 范围只发布本轮全部启用来源范围内的通过项（去重后完整排名）；范围内全未知来源的旧结果不沿用（A 全未知、B 通过时全量只发 B，A 旧单节点链接撤销）。
   - `sources` 范围先逐源判定：通过来源发布新记录；全未知/拒绝与未知混合来源沿用剩余旧项；全部明确拒绝来源清空旧项；范围外来源沿用旧记录（`out_of_scope`）。随后与旧记录一起全局按出口去重、分组排序。
3. **正常完成、无通过项且范围内全部明确落选**：`all_rejected`。发布空结果（批次 `regions: []`、`publishedAt` 更新），保留原始清单与缓存。
4. **正常完成、无通过项、拒绝与未知混合**：`pruned_and_carried`。从旧版剔除明确落选项，其余仍有资格项沿用原时间，`publishedAt` 保持旧值。
5. **正常完成、范围内全部无法确认**：`all_unknown`。沿用仍有资格的旧结果与原时间（`carried_over`），`publishedAt` 保持旧值；首次无旧结果时不生成批次。

其他规则：

- 发布或回退前逐个核对节点所属来源仍启用、且节点仍在该来源当前清单中；来源缺失、停用、节点消失或清单无法读取时不恢复旧节点。
- 只有 `current_round` 节点带本轮确认时间；沿用旧项使用原 `confirmedAt`，`carryOver` 汇总数量、来源、最早确认时间与原因（`all_unknown` / `interrupted` / `pruned_mixed` / `out_of_scope`）。
- 批次写入、保留池更新、落选证据、任务处理记录与单节点链接同步撤销在同一短事务内完成；写锁不覆盖探测阶段。
- 写入或撤销失败时保留原批次与原 `publishedAt`，并尝试以 `suspension.reason = 'revocation_unverified'`、范围 `sources` 暂停应被撤下的受影响来源，再抛出错误。
- 使用缓存完成复测并成功发布时只更新 `distribution_state.published_at`，不修改来源 `fetchStatus.lastSuccessAt` / 失败提示。

## 来源变更资格事务

`SourceService` 的 `transactionHook` 传入 `publishing.createSourceTransactionHook()`（或 `createSourceTransactionHook(publishing)`）：

```ts
const publishing = new PublishingService({ storage });
const sources = new SourceService({
  storage,
  transactionHook: publishing.createSourceTransactionHook(),
  onDetectionRequest: createSourceDetectionHandler(scheduler),
});
```

钩子在来源变更的同一写事务内、提交前同步执行：

- **换链 / 刷新替换清单**：按当前清单过滤保留池并更新 `listVersion`；新增但尚未探测的节点不直接发布；旧已发布节点若连接参数未变且仍在新清单中保留。
- **停用 / 重新启用**：清除该来源保留池并撤下其发布内容；重新启用后须先复测通过，不恢复旧结果或旧链接。
- **删除**：清除保留池（来源删除时外键级联）；删除最后一源时提交空结果批次（`all_rejected`，`publishedAt` 更新）使分发状态归零。
- 每次变更后从保留池重选全局去重胜者：原胜者被移除时，原同出口落选记录可被提升为胜者，沿用其旧确认时间。内容变化时提交新批次（`pruned_and_carried`，`publishedAt` 保持）并同步撤销不再具有资格的单节点链接；无变化时不新增批次。
- 任何步骤抛错都会使来源变更、链接撤销、保留池与发布批次一并回滚。
- 已撤销令牌永久失效（A→B→A 不复活）；重新入选需重新签发。

## 重启核对

`buildApp()` 启动时先调用 `publishing.reconcileStartup()`，随后启动调度器；调度器通过 `onTaskFinished` 在任务收尾后同步调用 `publishing.publishTaskResult(taskId)`（异常不影响任务状态与后续队列）。

`reconcileStartup()`：

0. 尽力清理断电遗留的完整孤儿清单文件（`SourceRepository.pruneOrphanListFiles`）：仅删除来源元数据一致、文件名符合写入规则、未被 `source_lists.file_path` 引用且内容完整匹配的 `sources/<sourceId>/vN-*.json`；被引用文件、临时文件、元数据不一致目录及无法解析的文件一律保留，清理失败不阻断启动。
1. 将上次进程遗留的 `running` 任务记为 `engine_exit` 并按其范围执行中断回退发布（不发布部分新结果）。
2. 补处理已完成但没有 `task_publish_completions` 记录的任务（例如发布提交前断电），按其 `endReason` 重新计算并提交。
3. 核对活动批次与保留池：根据来源启用状态、当前清单成员与可读性移除可确定失效的节点并撤销链接；无法读取来源清单时保留其保留池与单节点链接（不撤销），将其节点从可分发批次移除并以 `revocation_unverified` 暂停该来源分发，恢复后再次核对可重新纳入并解除暂停。
4. 处理成功且无无法核实项时解除 `revocation_unverified` 暂停；`state_unverified`（旧卷恢复等）不在此自动解除。

## 测试

- `apps/server/test/publishing.test.ts`：决策表（全量只发本轮通过、单源/多局部逐源判定合并去重、A 全未知 B 通过、全未知/混合/全拒/中断）、落选记录与保留池持久化、缓存复测只更新发布时间、来源换链重选落选胜者/停用/启用/删除最后一源、A→B→A 链接不复活、来源变更事务回滚、重启核对与暂停恢复、启动核对清理未引用完整孤儿清单并保留引用/无法确认文件、调度器任务结束回调接入。

```sh
pnpm --filter @proxyhub/server run build
node --test apps/server/test/publishing.test.ts
```
