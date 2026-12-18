# 订阅源区域（PH16）

`SourcesRegion` 是登录后管理页中的订阅源弹窗：列表、添加/编辑表单、停用/启用/删除影响确认与单源更新进度。当前使用约定模拟响应开发，联调时以真实 HTTP 适配器替换 `createMockSourcesApi`，保持 `SourcesApi` 边界与状态语义不变。

## 界面与状态

- 标题旁（≤570px 在标题下）显示「每天 03:00 自动更新」；右上角「添加订阅」；桌面三列（订阅信息 / 同步状态 / 操作），≤660px 操作换行，≤370px 同步状态移到域名下方。
- 来源行展示名称、缓存节点数与域名、拉取结果、上次成功拉取时间（UTC+8）与操作（立即更新 / 编辑 / 停用或启用 / 删除）。
  - `syncState: 'ok'` →「已同步」；`'failed_using_cache'` → 失败原因 + 「正在使用缓存」（琥珀色）；`'failed_no_cache'` → 失败原因 +「暂无可用缓存」，节点数显示「暂无缓存」，上次成功显示「暂无同步记录」；`'never_fetched'` →「待同步」。
  - 停用来源保留缓存与拉取状态，显示「已停用」标签，禁用「立即更新」。
- 单源更新任务在行内显示进度：`queued`（等待）→ `running`（检测中）→ `completed`（完成）及结果说明；排队中被全量任务覆盖时 `mergedIntoFull` 为真，显示「已并入全量检测」与「按全量检测范围执行」。
  - 已完成的更新成功或拉取失败任务，若同步状态列已表达同一结果，则隐藏任务栏。等待、检测中、中断、并入全量检测、结果与同步状态不一致及其他结果仍显示原任务说明。
  - 更新期间按钮显示「更新中…」并禁用；同一来源重复提交由 `requestUpdate` 返回同一任务（去重）。
  - 弹窗关闭重新打开时由 `list()` 返回的 `updateTask` 恢复进度，进行中任务通过 `getUpdateTask()` 轮询（当前 80ms）直至完成。
- 编辑：仅改名保留来源身份、缓存、成功时间与链接；换链先调用 `previewChangeLink()`（只读），失败显示「未切换/保留原链接和缓存」，通过后进入影响确认。
- 停用、删除、换链确认前展示：影响范围、失效数量（受影响的已发单节点链接数及受影响已发布节点数）、重新生成要求；取消不调用写接口、不改变数据。

## 接口边界（`api.ts`）

| 方法 | 用途 |
| --- | --- |
| `list()` | 读取来源及各自最近一次 `updateTask` |
| `create(input)` / `update(id, input)` / `remove(id)` | 添加、保存（仅改名或换链）、删除；返回 `SourceActionResult`（`ok=false` 表示已受理但业务未生效，如换链失败） |
| `previewImpact(id, 'disable' \| 'delete')` | 只读影响预览 |
| `previewChangeLink(id, newUrl)` | 只读验证新链接；失败返回未切换提示，通过返回精确影响预览 |
| `setEnabled(id, enabled)` | 停用（保留缓存、清理任务）或启用（触发复测任务） |
| `requestUpdate(id)` / `getUpdateTask(id)` | 提交单源任务 / 查询最近一次任务 |

联调时后端可映射为 `/api/sources`、`/api/sources/:id`、`/api/sources/:id/preview`、`/api/tasks` 等路径；`SourceUpdateTask.status` 与 `@proxyhub/contracts` 的 `TaskStatus`、`TASK_STATUS_LABELS`、`MERGED_INTO_FULL_LABEL` 对齐。任务进度、来源拉取状态与发布状态分开记录。

## 模拟实现（`mock.ts`）

- 三条示例线路：常用线路（132，已同步）、备用线路（76，已同步）、旅行线路（38，拉取超时 · 正在使用缓存）。
- 链接命中特定关键字模拟拉取失败：`timeout` → 拉取超时、`empty` → 返回空列表、`invalid`/`broken` → 解析不完整、`fail` → 网络连接失败；`travel.example.com` 默认拉取超时。可用 `controls.setFetchFailure(sourceId, reason)` 覆盖。
- `controls` 供测试使用：`advanceTask(sourceId)`（`manualTasks: true` 时手动推进任务阶段）、`mergeIntoFull(sourceId)`、`setFetchFailure(...)`、`getUpdateRequests()`。
- 删除最后一个订阅源后，`createMockApi` 封装的模拟首页返回未发布空状态；`AppShell` 在订阅源数量变为 0 时重新挂载首页区域以刷新快照。
