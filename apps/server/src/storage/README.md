# 存储层（PH04）

持久化实现位于 `apps/server/src/storage/`，使用 Node.js 内置 `node:sqlite`（WAL 模式 + `synchronous=FULL`）与数据卷内的原子文件写入。`buildApp()` 打开存储并挂到 `app.storage`，在 `app.close()` 时关闭连接。

## 数据卷布局

所有可恢复数据位于 `PROXYHUB_DATA_DIR`：

```text
proxyhub.sqlite           # 结构化数据（来源、探测记录、候选人、发布版本、会话、令牌、配置、偏好、幂等）
proxyhub.sqlite-wal/-shm  # SQLite WAL 文件（随整卷恢复）
sources/<sourceId>/       # 原始节点清单 JSON（当前版本；文件名校验摘要）
templates/<versionId>-*.bin # 模板版本原始字节（保留 BOM/换行）
mihomo/                   # 运行时目录（其他任务使用）
```

原始清单 JSON 保留 `nodeKey`、`name`、`protocol`、原始域名 `server`、`port` 与完整 `connection` 对象（协议、服务器、端口、凭据、TLS/传输等连接所需字段）；只在保存成功后切换版本，失败保留旧文件与旧版本。数据库记录相对路径，支持整卷迁移。

## 建库与升级入口

```ts
import { openStorage, migrateStorage, CURRENT_SCHEMA_VERSION } from './storage/index.ts';

const storage = openStorage(dataDir);       // 自动创建目录、应用迁移并初始化 instance_id
const result = migrateStorage(dataDir);     // 仅建库/升级并关闭，不启动服务
```

- 迁移定义在 `migrations.ts` 的 `MIGRATIONS` 数组；每次迁移在一个事务中执行并记录到 `schema_migrations` 与 `PRAGMA user_version`。当前版本为 6。`2:admin-session-remember` 为 `admin_sessions` 增加 `remember` 标记；`3:scheduling-task-requests` 为 PH15 调度器新增 `task_requests` 表；`4:publishing-records` 为 PH20 发布增加来源去重前合格记录、逐任务落选结果与任务发布处理记录三张表；`5:recovery-isolation` 为 PH24 旧备份恢复新增 `recovery_state` 单行表（隔离状态、最近恢复动作与摘要）。
- `6:probe-diagnostics` 在 `probe_records` 增加可空 `diagnostics_json`，与最终记录同事务写入复测次数、未知原因枚举和累计耗时。历史记录保持空值，排名、资格与发布表结构不变。升级前备份完整数据卷，旧版程序不能直接打开升级后的库。
- `7:latency-prefilter-outcome` 在同一事务中扩展 `publish_candidate_outcomes` 的允许值，保留记录并重建任务结果索引。
- 数据库版本高于 `CURRENT_SCHEMA_VERSION` 时抛出 `SCHEMA_TOO_NEW`，禁止降级启动。
- `storage.meta.getInstanceId()` 提供数据卷实例标识，可用于旧备份恢复核对（实际隔离/换发策略由认证任务实现）。

## 数据结构（主要表）

| 领域 | 表 | 写入范围 |
| --- | --- | --- |
| 来源身份/版本/拉取状态 | `sources` | `sources.createSource`、`updateSourceName`（只改 name）、`setSourceEnabled`（只改 enabled）、`recordFetchFailure` |
| 原始节点清单元数据 | `source_lists`（+ `sources/` 文件） | `sources.replaceSourceList`（校验 `expectedListVersion`/`expectedUrl` 后原子切换，可同事务换链） |
| 检测任务 | `detection_tasks` | `tasks.createTask`、`startTask`（可同事务写入启动时来源快照）、`finishTask`（仅允许一个 running 任务）、`addMergedRequestIds`、`cancelQueuedTask` |
| 任务请求（去重/合并/视图） | `task_requests`（迁移 v3） | `taskRequests.createRequest`、`attachRequestsToTask`、`finishRequest`、`listActiveRequests`、`listRequestsByTask` |
| 探测记录（观测） | `probe_records` | `tasks.recordProbeResults`（核对任务运行中、来源快照、清单版本、节点仍属于该清单且来源启用） |
| 去重前候选 | `task_candidates` | 与探测记录同一事务写入，只包含 `eligibility: eligible` 的节点（完整观测、出口一致、地区已知、延迟有效）；保留历史任务候选 |
| 发布版本 | `publish_batches` | `publishing.commitPublishBatch`（批次不可变，`seq` 单调） |
| 当前分发状态/发布时间/暂停 | `distribution_state`（单行，`generation` CAS） | `commitPublishBatch`、`setRunningTask`、`updateSuspension` |
| 来源去重前合格记录（保留池） | `source_eligible_records`（迁移 v4） | `publishRecords.replaceSourceEligibleRecords`、`listSourceEligibleRecords`（含同出口落选项，供来源变更重选胜者） |
| 逐任务候选最终结果（落选证据） | `publish_candidate_outcomes`（迁移 v4） | `publishRecords.replaceTaskCandidateOutcomes`、`listTaskCandidateOutcomes`、`updateProbeNonSelectedReasons` |
| 任务发布处理记录 | `task_publish_completions`（迁移 v4） | `publishRecords.recordTaskPublishCompletion`、`getTaskPublishCompletion`、`listTaskPublishCompletions` |
| 管理员凭据与会话 | `admin_credentials`、`admin_sessions` | `auth.setAdminCredential`（同事务撤销全部会话）、`createAdminSession`（含 `remember` 标记）、`findAdminSessionByTokenHash`（仅用于说明过期原因）、`revokeAdminSession`、`revokeAllAdminSessions` |
| 模板版本 | `template_versions`（+ `templates/` 文件） | `templates.createTemplateVersion`（只追加，不覆盖） |
| 命名配置订阅 | `config_subscriptions` | `configs.createConfigSubscription`、`renameConfigSubscription`（只改名称）、`deleteConfigSubscription`（软删除并撤销关联链接） |
| 令牌与撤销记录 | `issued_links`、`revoked_tokens`、`revocation_records` | `links.issueIssuedLink`、`revokeIssuedLink`、`sources.deleteSource`、`configs.deleteConfigSubscription` |
| 首页偏好 | `home_preferences`（单行） | `preferences.getHomePreferences` / `setHomeRegionLimit`（只写该表） |
| 幂等请求 | `idempotency_records` | `idempotency.saveIdempotencyRecord`（同标识同摘要返回首次结果，不同摘要冲突；撤销后保留） |
| 元数据 | `meta` | `meta.getMeta` / `setMeta`（`instance_id`） |
| 旧备份恢复隔离与可信快照 | `recovery_state`（迁移 v5）及既有权限/链接表 | `recovery.getRecoveryState`、`isIsolated`、`isolate`（幂等）、`release`（仅隔离中、与校验同事务）、`readTrustedPayload`、`applyTrustedPayload`（必须在写事务内；不改动来源清单、模板与发布结果） |

## 事务与并发约定

- 所有写操作使用短事务（`BEGIN IMMEDIATE`）；探测/拉取等网络异步操作在事务外执行，结果返回后再开启短事务写入。
- `storage.transaction((tx) => ...)` 的回调必须同步；返回 Promise/Thenable 会抛出 `STATE_CONFLICT` 并回滚，确保不会在探测等待期间持有写锁。
- 嵌套事务使用 `SAVEPOINT`；文件写入通过提交/回滚钩子与数据库事务对齐：提交后才清理旧清单文件，回滚时删除本次新文件。进程在 rename 后、事务提交前中断可能留下未引用的完整清单文件，由启动核对调用 `sources.pruneOrphanListFiles()` 清理（仅删除未被 `source_lists.file_path` 引用且内容和命名完整的文件，保留引用文件、临时文件与元数据不一致的文件）。
- 旧任务防护：
  - 清单替换校验 `expectedListVersion`（换链再校验 `expectedUrl`）；
  - 发布/运行任务/暂停更新校验 `distribution_state.generation`；
  - 探测结果要求任务处于 running、来源仍启用、清单版本未变且节点属于该版本；
  - 来源删除后清单文件、元数据与绑定该来源的单节点链接一并清理/撤销。
- 更新接口均为列级更新（如只改名称、只改偏好），不会用旧快照覆盖其他记录。
- 读操作使用短读事务获取一致快照；嵌套读复用当前读快照（与写事务内嵌套读一致）；并发读清单时若旧文件刚被清理会重试读取当前版本。

## 错误与敏感信息

- 统一抛出 `StorageError`，错误码见 `errors.ts`（`VALIDATION_ERROR`、`NOT_FOUND`、`VERSION_CONFLICT`、`STATE_CONFLICT`、`TASK_RUNNING`、`TASK_CLOSED`、`SOURCE_DISABLED`、`RESOURCE_REVOKED`、`ALREADY_EXISTS`、`REQUEST_ID_CONFLICT`、`STORAGE_WRITE_FAILED` 等）。
- 订阅链接、节点连接凭据、令牌、会话摘要与密码哈希按原样保存在数据卷（满足恢复原始域名/连接参数与继续分发），存储层不打印日志；校验与错误消息不回显任何敏感值。
- `createNodeStorageFs()` 可通过 `openStorage(dataDir, { fs })` 注入包装，用于模拟写入失败。

## 留给后续任务的边界

- 不包含 HTTP 路由、登录/CSRF/限流策略、模板解析、探测调度、去重排名算法与链接 URL 生成；管理认证 HTTP 接口、Argon2id、会话 Cookie、来源校验与限流位于 `src/auth/`，详见 `packages/contracts/http-api.md`。
- `commitPublishBatch` 只校验并持久化发布决定与批次、按 CAS 切换活动版本与发布时间；`PublishDecision` 的业务判定、沿用摘要、保留池与落选记录由 `src/publishing/`（PH20）计算并在同一短事务内写入。
- `revokeIssuedLink` 撤销完整配置链接时同步撤销同一配置的专属节点订阅链接，但不把配置订阅标记为删除；配置删除走 `deleteConfigSubscription`。
- `RecoveryRepository` 只提供隔离状态与可信状态快照的持久化；恢复入口、可信记录校验、确认换发与 HTTP 隔离守卫位于 `src/recovery/`（PH24，说明见其 README）。
