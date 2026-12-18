# 契约与数据约定（Contract v1）

本文件是前后端与后续 PH 任务共享的数据、状态与行为约定；机器可读的类型、常量、校验函数与示例位于 `src/`，所有导出经 `@proxyhub/contracts` 提供给 server 与 web。

约定版本：`CONTRACT_VERSION = '1'`（破坏性变更需递增版本并同步更新本文件、测试和示例接口）。

约定原则：

- 时间字段一律使用 ISO 8601 UTC 字符串（如 `2026-12-16T19:04:00.000Z`），界面按 UTC+8 展示。
- 地区代码使用 ISO 3166-1 alpha-2 小写（如 `jp`、`us`），只用于分组。
- 网页判定、排名资格、发布结果分开记录；不要把三者混成一个状态。
- 每条候选在结果明细中只计一个最终未入选原因。
- 内部记录使用 UUID；短编号仅供展示；订阅链接令牌是独立的高熵秘密，不复用短编号。

---

## 1. 来源与版本

### 来源身份

- `SourceId`：来源的内部 UUID，重命名不改变身份；更换订阅链接时来源身份保持不变，但只有新清单完整、有效、非空且保存成功后才切换链接并重新检测，失败则保留原链接与缓存。
- 停用保留缓存与版本，不再拉取、检测和分发；确认删除才清除该源缓存并立即撤下其发布内容。

### 清单版本（`SourceListVersion`）

- 首次成功拉取并校验保存后 `listVersion = 1`。
- 每次完整、有效、非空的清单**原子替换**成功后 `listVersion += 1`。
- 拉取失败、空列表、解析不完整、写入失败、仅改名、停用/重新启用均**不改变** `listVersion`；失败时保留旧缓存继续检测。
- `SourceSnapshot = { sourceId, listVersion, enabled }`：任务启动时读取最新启用清单与版本；发布或回退前再次核对，因清单替换、停用或删除而撤下的节点不能通过旧结果恢复。

### 拉取状态（`SourceFetchStatus`）

`state` 取值：

| state | 含义 | `usingCache` |
| --- | --- | --- |
| `never_fetched` | 尚未尝试拉取或尚无任何拉取结果、也无缓存（界面「待同步」） | `false` |
| `ok` | 最近一次拉取成功，清单版本已更新 | `false` |
| `failed_using_cache` | 最近一次拉取失败，保留缓存继续复测，界面标明失败原因与「正在使用缓存」 | `true` |
| `failed_no_cache` | 首次拉取失败且没有缓存，跳过该源，提示「暂无可用缓存」 | `false` |

- `lastAttemptAt`：最近一次拉取尝试时间。
- `lastSuccessAt`：上次成功拉取并保存清单的时间；来源行展示它，失败时保持不变。
- `error`：`{ code, message }`，中文 message 面向用户。
- **来源拉取成功时间（`lastSuccessAt`）与优选结果发布时间（`DistributionStatus.publishedAt`）分别记录**：使用缓存完成新检测并发布时只更新 `publishedAt`。

### 节点引用（`NodeRef`）

```ts
interface NodeRef {
  sourceId: SourceId;
  nodeKey: NodeKey;          // 连接参数（协议、服务器、端口、凭据及其他必需参数）的稳定摘要
  listVersion: SourceListVersion;
}
```

- `nodeKey` 与显示名无关：仅改名不变；任一连接参数变化即视为新节点（与 Shadowrocket 单节点链接绑定规则一致）。
- 节点接受/拒收边界：结构损坏、必填字段缺失、清单截断 → 整源拒收并保留缓存；清单完整但某项明确不兼容 → 仅该项记为 `protocol_incompatible`（明确落选）；转换器异常 → 归为无法确认（`conversion_error`）。

---

## 2. 任务范围

```ts
type TaskScope =
  | { kind: 'full' }                                  // 全部启用来源
  | { kind: 'sources'; sourceIds: SourceId[] };       // 指定来源集合
```

- `full`：每天 03:00（UTC+8）定时任务与首页「重新检测」；范围取任务启动时全部启用来源。
- `sources`：订阅源行「立即更新」为单元素集合；多个排队中的单源请求取并集，合并执行、按来源分别判定后统一发布。
- 合并与覆盖规则：
  1. 同一来源同一版本的重复请求去重。
  2. 不同来源的待执行局部请求取并集（仍为 `sources`）。
  3. 待执行全量请求覆盖局部请求：被覆盖的排队请求 `TaskRequest.mergedIntoTaskId` 指向全量任务，界面显示「已并入全量检测」（常量 `MERGED_INTO_FULL_LABEL`），按全量实际范围执行。
  4. 每次只运行一轮。关闭并重新打开进度看到同一任务。

状态与结束方式：

- `TaskStatus`：`queued`（等待）/ `running`（检测中）/ `completed`（完成）。
- `TaskEndReason`：`normal` / `timeout` / `cancelled` / `engine_exit`；除 `normal` 外均视为**整轮中断**，不单独发布本轮部分新结果。
- `DetectionTask.sourceSnapshots` 保存启动时来源启用状态与版本；`mergedRequestIds` 记录被并入的请求。

### 任务状态视图与调度约定（PH15）

- 每日 03:00（UTC+8）自动全量与首页「重新检测」覆盖任务启动时的全部启用来源；手动操作不改变自动计划。添加来源后触发该来源首轮检测（单源任务）。
- 同一来源同一 `listVersion` 的等待/运行请求去重；多个待执行单源请求取并集；待执行全量请求覆盖排队单源请求（`TaskRequest.mergedIntoTaskId` 指向全量任务，界面显示 `MERGED_INTO_FULL_LABEL`）。
- 状态视图（`TaskStatusView`、`TaskRequestStatusView`，定义见 `src/task.ts`）可反复读取：`status` 取等待/检测中/完成；`completed` 且 `endReason !== 'normal'` 为整轮中断；`TASK_END_REASON_LABELS` 提供结束原因标签。
- 调度器整轮截止 30 分钟，记为 `endReason: 'timeout'` 并中止执行。单项有效预算默认 60 秒，浏览器排队不计入。仅暂时性未知可整项复测一次，超时且没有已核实网页结论的节点记为「暂时无法确认」。后续步骤超时保留截止前已核实的明确网页结论，拒收迟到的排名证据，整轮可正常结束（`normal`）。过期清单版本结果与任务结束后的迟到回包均被拒收。
- `ProbeDiagnostics` 保存每个候选的最终未知原因、复测次数与耗时。首页可选字段 `ApiHomeRoundStats.probe` 使用 `ProbeSummary`，详见 [首页接口](./http-api.md#首页快照与偏好接口)。
- HTTP 接口见 [`http-api.md`](./http-api.md)「任务接口（PH15）」。

---

## 3. 网页判定（`WebVerdict`）

只判断能否通过当前节点正常打开 Gemini 提问界面；与出口地区、HTTP 200、页面内部功能标记无关。

| kind | 界面标签 | 依据 |
| --- | --- | --- |
| `accessible` | `Gemini 可访问` | 进入真实提问界面，输入框可见、可聚焦、可编辑、可交互且没有阻断提示。正常页面上的登录入口不算登录拦截。 |
| `restricted` | `Gemini 访问受限` | 页面明确提示当前无法使用服务或该地区不受支持并阻止进入提问界面（即使 HTTP 200 或含被遮挡输入框）。`reason`: `region_unsupported` \| `service_unavailable`。 |
| `unknown` | `暂时无法确认` | 超时、验证码、登录拦截、空白页、加载失败、无法可靠识别提问界面。`reason`: `timeout` \| `captcha` \| `login_intercept` \| `blank_page` \| `load_failed` \| `unrecognized_question_ui`。 |

- `NodeAssessment.web` 为 `null` 表示未执行网页检测（例如静态不兼容）。
- 只作单次独立观测，`observedAt` 为该次观测时间；每次使用全新未登录环境。

---

## 4. 排名资格（`RankingEligibility`）

与网页判定分开记录。已确认网页可访问后，按顺序检查，**首个未通过项**作为原因：

| 顺序 | 检查 | 未通过时的状态与原因 | 界面标签 |
| --- | --- | --- | --- |
| 0 | 静态兼容性 | `ineligible` / `protocol_incompatible` | 格式不兼容 |
| 1 | 出口是否可核实 | `unconfirmed` / `egress_unverifiable` | 出口 IP 无法确认 |
| 2 | 网页前后两次出口 IP 是否相同（同地区换 IP 也算变化） | `unconfirmed` / `egress_changed` | 出口 IP 发生变化 |
| 3 | 能否由出口 GeoIP 确定地区 | `unconfirmed` / `region_unknown` | 出口地区未知 |
| 4 | Mihomo 延迟是否有效 | `unconfirmed` / `latency_failed` | 延迟检测失败 |
| — | 转换器异常 | `unconfirmed` / `conversion_error` | 转换异常 |

- `eligible`：网页可访问、出口可核实、前后 IP 一致、地区可确定、延迟有效，且 Clash/QX 两种全量格式都能正确表达。
- 无法确认的排名资格**不改变网页通过结论**，按第 5 节回退规则决定旧结果能否沿用。
- `PROXYHUB_PREFILTER_MAX_LATENCY_MS` 默认 `1000`。静态兼容候选在查询出口前测一次延迟，只有可核实且 ≤ 阈值的节点继续，排名沿用该延迟。设为 `0` 时恢复尾部测量。
- 已核实的超阈值节点记 `ineligible / latency_over_threshold`，是发布决定中的明确落选。延迟检测失败记 `unconfirmed / latency_failed`，沿用发布回退规则。两种预筛结果都保留 `web = null` 与 `egress.state = not_observed`。
- 未实际探测的出口/地区为 `not_observed`，界面显示「未观测」。
- **去重不属于排名资格**：全局按实际出口 IP 去重，同出口取延迟最低者；非胜者记为 `duplicate_egress`（出口重复），仍保留去重前的合格记录。并列时按稳定节点标识（`nodeKey`）排序；同名节点补稳定短后缀。
- 地区只由出口 GeoIP 决定；Gemini 页面地区差异、缺少地区字段或内部标记为假都不影响资格。
- 排名顺序：按地区分组，组内 `latencyMs` 升序，同延迟按 `node.nodeKey` 升序，保存**完整合格排名**（不提前按上限截断）。
- `NonSelectedReason` 为每条候选的最终未入选原因（单值）：`web_restricted`、`web_unknown`、`protocol_incompatible`、`egress_unverifiable`、`egress_changed`、`region_unknown`、`latency_failed`、`latency_over_threshold`、`duplicate_egress`、`over_limit`。无法确定地区的记录只列入汇总。

---

## 5. 发布批次与回退

### 发布决定（`PublishDecision`）

对应设计方案「发布与回退」表：

| 情况 | decision | 分发结果 |
| --- | --- | --- |
| 正在检测 | `in_progress` | 不生成新批次；继续分发仍有效的上一版。 |
| 整轮超时、取消、内核异常退出 | `interrupted` | 不发布本轮部分新结果；撤下明确落选或已失去来源资格的旧项，其余仍有资格的旧项沿用原时间。 |
| 本次范围内全部无法确认 | `all_unknown` | 保留本次范围内仍有资格的旧结果，显示旧时间和原因；从未有旧结果时说明暂无结果。 |
| 至少一条通过且任务正常结束 | `published_new` | 本次范围内只发布新通过的完整排名；局部任务合并范围外来源的原记录，全量任务以全部启用来源为范围。 |
| 全部明确落选 | `all_rejected` | 清空本次范围的分发结果（发布空结果），保留原始清单。 |
| 没有通过项，只有明确落选和无法确认 | `pruned_and_carried` | 从旧版剔除明确落选项，其余仍有资格者沿用旧时间。 |

发布或回退前逐个核对节点所属来源是否启用、节点是否仍在当前清单版本中；因清单替换、停用或删除而撤下的节点不能通过旧结果恢复。回退同样遵守各自上限，不恢复已撤销的链接。

### 发布批次（`PublishBatch`）

```ts
interface PublishBatch {
  id: PublishBatchId;
  taskId: TaskId;
  scope: TaskScope;
  decision: PublishBatchDecision;   // 不含 in_progress
  generatedAt: string;              // 本轮结果生成时间
  publishedAt: string | null;       // 仅 published_new / all_rejected 为本轮时间；沿用旧版或中断为 null
  stats: RoundStats;                // checkedCount / webAccessibleCount / webRestrictedCount / webUnknownCount / rankedNodeCount / regionCount
  regions: PublishedRegion[];       // 各地区完整合格排名（未按上限截断）
  carryOver: CarryOverSummary | null;
}
```

- `stats.checkedCount` 只统计本轮实际检测节点数（单源任务只算该源），含只完成延迟预筛的候选。预筛未通过者不进入 Gemini 三类统计，超阈值节点在首页明细中单列 `latencyOverThresholdCount`。检测数与当前分发数分别展示。
- 每个 `PublishedNode` 带 `origin` 与 `confirmedAt`：
  - `origin: 'current_round'`：本轮确认通过，显示「Gemini 可访问」与确认时间。
  - `origin: 'carried_over'`：上次通过，显示「上次通过」及原确认时间，**不显示当前通过标记**。
- `CarryOverSummary = { count, sourceIds, earliestConfirmedAt, reasons }`，`reasons` 取 `all_unknown` / `interrupted` / `pruned_mixed` / `out_of_scope`（局部任务未覆盖来源沿用原记录）。复制区上方据此标出沿用数量、来源、最早确认时间和原因。

### 分发状态（`DistributionStatus`）

```ts
interface DistributionStatus {
  state: DistributionState;
  activeBatch: PublishBatch | null;
  publishedAt: string | null;       // 最近一次成功发布（含空结果）时间；沿用旧版/中断时保持旧值
  suspension: SuspensionInfo | null;
  runningTaskId: TaskId | null;     // 正在检测时仍分发 activeBatch
}
```

状态由 `deriveDistributionState({ activeBatch, suspension })` 推导，优先级：**暂停分发 > 未发布 > 空结果 > 本轮通过 > 沿用旧版**：

| state | 界面名称 | 示例要点（完整见 `src/examples.ts` 与 `GET /api/sample`） | 界面行为 |
| --- | --- | --- | --- |
| `unpublished` | 未发布 | `activeBatch: null`、`publishedAt: null`；从未成功发布过结果。 | 不显示可用订阅复制提示；按来源状态引导添加、启用或更换来源重试。 |
| `published_empty` | 已发布空结果 | 批次存在、`regions: []`（`rankedNodeCount: 0`）、`decision: 'all_rejected'`、`publishedAt` 为本次发布时间。 | 显示 0 个入选、原因入口与重新检测；说明已导入节点可能仍在设备上；删除最后一个来源后立即重算并引导添加。 |
| `carried_over` | 沿用旧版 | 批次存在且节点全部为 `origin: 'carried_over'`、`batch.publishedAt: null`、`carryOver` 摘要非空；`status.publishedAt` 保持旧值。 | 标出沿用数量、来源、最早确认时间和原因；节点显示「上次通过」与时间。 |
| `suspended` | 暂停分发 | `suspension` 非空（`scope` + `reason` + 中文 `message` + `since`）。 | 优先显示暂停分发的范围和原因，不推荐复制受影响链接；保留原始缓存，待状态核对后恢复。 |
| `published` | 已发布 | 批次存在且有至少一个 `origin: 'current_round'` 节点（可同时含范围外沿用节点，此时 `carryOver` 仍非空）。 | 正常展示地区与节点；若含沿用节点同样显示沿用提示。 |

补充说明：

- `suspended` 优先级最高，覆盖其他状态；`SuspensionInfo.scope` 可为 `{ kind: 'all' }`、`{ kind: 'sources', sourceIds }` 或 `{ kind: 'resources', resourceIds }`（受影响已签发资源记录 ID，如快捷链接、配置订阅、小火箭链接）。
- `suspension.reason`：`revocation_unverified`（写满或中断后无法确认失效项已撤下）或 `state_unverified`（旧卷恢复等状态待核对）。
- 发布/回退失败时保留原 `publishedAt`；使用缓存完成新一轮检测并发布时更新 `publishedAt`。

---

## 6. 每地区上限（`RegionLimit`）

- 类型：正整数，且 `Number.isSafeInteger` 为真。
- 预设：`REGION_LIMIT_PRESETS = [1, 3, 5, 10]`；首次默认 `DEFAULT_REGION_LIMIT = 5`，之后记住用户上次选择。
- 自定义输入：`parseRegionLimitInput(raw)` 只接受十进制正整数文本（去首尾空格、无前导 0），空、`0`、负数、小数、`+`/科学计数法、溢出或非数字返回 `null`。无效输入与取消操作均保留原值。
- 上限独立保存、互不同步：
  - 首页偏好（个人偏好，不能把整份配置列表写回）；
  - 每份配置订阅（默认带入首页当前值，表单内可单独改；表单调整不改变首页与其他订阅）；
  - 每条已签发快捷地址（绑定客户端 + 上限；1→5→1 再次复制时复用最初的地址）；
  - 配置专属节点订阅地址自身上限、Shadowrocket 单节点链接不受首页上限影响。
- 客户端不能通过修改链接参数改变上限；服务端按令牌绑定的上限取值。
- 取值语义（`selectRegionsForLimit(regions, limit)`）：
  - 从同一版完整排名取各地区前 N 个不同出口；
  - 合格出口少于 N 时全部返回，零个时不补位；
  - 增加订阅、调整上限或客户端刷新都**不重新检测**；
  - 调整上限只影响当前视图/该地址的选取数量与「超出地区上限」（`over_limit`）计数，不改变完整排名与「检测总数」。

---

## 7. 短编号（`ShortId`）

- 格式：6 位，字符集 `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`（32 字符，去掉易混淆的 `0`、`1`、`I`、`O`）；正则 `/^[2-9A-HJ-NP-Z]{6}$/`；示例：`K7M2QX`。
- 生成：记录创建时密码学随机生成，在同一类资源内唯一；冲突时重新生成。
- 用途：在界面、「管理链接」列表与确认提示中区分同名记录（客户端 + 上限、来源 + 节点名、名称 + 客户端 + 替换项等），界面可显示为 `#K7M2QX`。
- 约束：
  - **与令牌无关**：不由令牌推导，也不得用于鉴权、查找资源或撤销；服务端按记录 UUID 管理。
  - 同一名称的不同记录必有不同短编号；同名同模板不会覆盖旧记录。
  - 确认撤销、删除等操作按记录编号检查当前资格，不能根据排名位置撤销；短编号在记录生命周期内稳定不变。
  - 配置订阅重名或重建不会复用已撤销记录的短编号与地址。

---

## 8. 请求标识（`RequestId`）

- 格式：客户端生成的 UUID（v4），常量 `REQUEST_ID_HEADER = 'Idempotency-Key'`。
- 传输：客户端在请求头 `Idempotency-Key` 携带；响应 JSON 回显 `requestId`，响应头 `X-Request-Id` 同值。读请求可省略，省略时服务端生成 UUID；若提供但非 UUID，返回 `400 INVALID_REQUEST_ID`。
- 幂等语义（写操作，尤其是创建配置订阅等会签发令牌/链接的操作）：
  1. 服务端按 `(requestId, method, path)` 持久化首次请求摘要与结果，且记录保留到资源撤销之后。
  2. 同一 `requestId` + 同一请求内容重试：返回首次结果（同一记录、同一短编号、同一令牌），不新增第二条。
  3. 同一 `requestId` + 不同请求内容：`409 REQUEST_ID_CONFLICT`。
  4. 记录被撤销/删除后迟到的重试：返回原结论并标记已撤销（不得重建记录、令牌或链接）；撤销后再次提交需使用新的请求标识。
  5. 提交后丢响应时，界面保留输入并用同一请求标识核对结果（「正在确认保存结果」），确认已保存后定位对应短编号。
- 请求标识与短编号、令牌三者互不替代：请求标识只用于幂等与日志关联；日志不得输出令牌或完整订阅链接。

---

## 9. 示例接口

`GET /api/sample` 返回当前 `CONTRACT_VERSION`、上限预设/默认值、短编号示例，以及 `PUBLISH_STATE_EXAMPLES` 的全部五组样例（`unpublished`、`published_empty`、`carried_over`、`suspended`、`published`）。样例同时用于契约测试，断言 `deriveDistributionState`、`selectRegionsForLimit` 与表格一致。

本地校验：

```sh
pnpm test
```
