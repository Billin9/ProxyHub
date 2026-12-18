# 订阅源管理与整份缓存回退（PH12）

本目录实现订阅源的后端服务接口（`SourceService`）、逐源清单替换与缓存回退、停用/换链/删除影响预览，以及供 PH20 在同一短事务内处理已发布内容的结果与钩子。HTTP 路由、管理员鉴权、任务调度与探测/发布流程分别由 PH13、PH15、PH20 接续；本模块不实现这些部分。

## 入口

```ts
import { openStorage } from './storage/index.ts';
import { SourceService } from './sources/index.ts';

const storage = openStorage(dataDir);
const service = new SourceService({
  storage,
  // 可选：注入拉取实现；默认使用 PH05 的 fetchAndParseSubscription
  // fetchSubscription: async (url) => ...,
  // fetchOptions 透传 fetchAndParseSubscription（DNS/请求注入、上限与 userAgent 覆盖）
  fetchOptions: { limits: { timeoutMs: 30_000 } },
  now: () => new Date(),
  // PH20 在同一短事务内处理已发布内容；抛错会回滚本次来源变更
  transactionHook: (tx, context) => { /* 撤下/重算/切版 */ },
  // 将需要复测的来源提交给调度层（PH15/PH20）
  onDetectionRequest: (request) => { /* 提交单源任务 */ },
});
```

导出类型与函数见 `types.ts` / `convert.ts` / `impact.ts`；读取接口包括 `listSources()`、`getSource()`、`getCachedList()`、`getSourceListMetadata()` 与 `getDetectionSnapshot()`。

## 行为约定

| 操作 | 方法 | 行为 |
| --- | --- | --- |
| 添加 | `addSource({ id?, name, url })` | 先校验 HTTPS 链接，立即拉取并解析完整清单；保存成功后 `listVersion = 1` 并触发单源检测请求。首次拉取失败且无缓存时仍创建来源记录（`failed_no_cache`），返回明确含「暂无可用缓存」的提示并跳过，不触发检测。 |
| 仅改名 | `editSource({ sourceId, name, url: 原链接 })` | 只写名称与更新时间，不拉取、不改变清单版本、缓存、成功时间与已发链接。 |
| 换链 | `editSource({ sourceId, name, url: 新链接 })` | 先拉取并校验新清单，只有完整、有效、非空且保存成功后才在同一事务内切换链接、替换清单并递增版本；失败时记录拉取失败并保留原链接、缓存与成功时间，不触发检测。停用状态的来源需先启用再换链。 |
| 立即更新 | `refreshSource(sourceId)` | 只拉取该来源；成功后替换清单、版本 +1、撤销消失节点的单节点链接并触发检测。失败（过期/超时/空清单/解析不完整/写入失败）时保留全部缓存与成功时间，状态为 `failed_using_cache`，触发使用缓存清单的复测；首次无缓存为 `failed_no_cache` 并明确提示「暂无可用缓存」。 |
| 停用 | `disableSource(sourceId)` | 保留缓存与版本，停止检测和分发；撤销该来源全部有效单节点链接，输出撤下范围 `reason: 'source_disabled'`。重复停用幂等。 |
| 启用 | `enableSource(sourceId)` | 保留缓存与版本，撤销残留有效单节点链接，输出 `reason: 'source_reenabled'` 的旧发布内容撤下范围并触发复测（`requiresReprobe: true`）；复测通过前不得分发该来源。 |
| 删除 | `deleteSource(sourceId, { requestId? })` | 只清除该来源缓存与撤销其绑定的有效链接，其他来源不变；输出 `nextListVersion: null` 与 `reason: 'source_deleted'` 撤下范围。确认删除才调用，取消只需不调用。 |
| 影响预览 | `previewSourceImpact({ sourceId, action, nextNodeKeys? })` | 只读计算停用/删除/换链影响的已发单节点数、受影响链接 ID、消失节点与受影响已发布节点数，并要求重新生成提示。换链未提供 `nextNodeKeys` 时为保守估计（`exact: false`）。 |
| 换链验证预览 | `previewChangeLink({ sourceId, newUrl })` | 拉取并校验候选链接但不修改存储，返回精确影响预览；失败返回 `ok: false` 与「未切换」提示。链接未变化时提示仅保存名称。 |

## 原始清单与节点身份

`buildRawNodes(sourceId, parsedSubscription)` 把 PH05 的解析结果转换为存储层 `RawNode`：

- 保留全部节点（含协议不兼容项），空清单或存储校验失败整源拒收（保留旧缓存）。
- **同源重复连接身份确定性去重（不再整源拒收）**：同一来源清单中，若多条节点的连接参数完全相同（按 `computeNodeKey` 的连接身份规则，名称不参与身份），保留**最后一条**（丢弃更早的同身份条目）。部分真实 provider 会在清单前部放置流量/到期信息等占位节点（与真实节点仅显示名不同），最后一条才是实际带地区名的节点；因此按「后者覆盖前者」保留末项。保留项按最后出现位置排序；去重不改变单节点 `nodeKey` 语义。跨来源的同名/同连接节点因 `sourceId` 不同仍相互独立。
- `nodeKey = computeNodeKey(sourceId, { protocol, server, port, params })`，与 PH06 一致：显示名 `name` 不参与摘要，仅改名保持身份；协议、服务器、端口或任一连接参数变化即为新节点。字符串端口（如 `"443"`）在解析层已规范化为整数，同一连接身份不受端口书写形式影响。
- `RawNode.connection` 保存 `{ type, server, port, ...其余连接参数 }`（不含显示名），供后续转换与审计使用。
- 换链或刷新替换清单时，仅撤销 `nodeKey` 已不在新清单中的单节点链接；连接参数未变、仍存在于新清单的节点链接保持有效。

## 事务与 PH20 接续

- 每次写操作都在一个短事务内完成：校验来源快照（版本/链接/启用状态）→ 更新清单或状态 → 撤销受影响单节点链接 → 调用 `transactionHook` → 提交。探测/拉取等异步操作均在事务外完成；并发更新导致版本/链接/启用状态变化时抛出 `VERSION_CONFLICT` / `SOURCE_DISABLED`，旧任务不能写回。
- 操作结果包含 `versionChange`（`previousListVersion`、`nextListVersion`、`changed`、`removedNodeKeys`、`addedNodeKeys`）与 `withdrawal`（`reason`、`nodeKeys`、`allNodes`、旧版本 `nodeRefs`），供 PH20 在同一事务内撤下失效项、重选去重胜者并一次性切换排名。
- `transactionHook(tx, context)` 在事务内、提交前调用；可调用 `tx.publishing` / `tx.links` 等完成已发布内容处理。钩子抛错会回滚本次来源变更、链接撤销与文件写入。
- 检测请求（`detection`）在事务提交后交给 `onDetectionRequest`；处理器失败不会撤销已提交的来源变更，而是记录在 `detectionError`。
- 本模块不修改 `DistributionStatus`，不实现任务队列与探测归属；调度、发布、链接签发和 HTTP/鉴权由 PH15/PH20/PH13/PH14 接入。
