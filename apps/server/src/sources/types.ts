import type {
  DetectionTrigger,
  IssuedLinkId,
  NodeKey,
  NodeRef,
  RequestId,
  SourceId,
  SourceListVersion,
  SourceSnapshot,
  TaskScope,
} from '@proxyhub/contracts';
import type {
  ProxyHubStorage,
  RawNode,
  SourceRecord,
  StoredSourceList,
} from '../storage/index.ts';
import type {
  FetchAndParseSubscriptionOptions,
  ParsedSubscription,
  SubscriptionError,
} from '../subscription/index.ts';

/** 面向用户的失败信息；不包含完整订阅链接、令牌或节点凭据。 */
export interface SourceFailureInfo {
  code: string;
  message: string;
}

/**
 * 来源操作完成后需要提交/复测的检测请求。
 * 调度层（PH15/PH20）据此创建单源任务；本模块不创建任务。
 */
export interface SourceDetectionRequest {
  sourceId: SourceId;
  trigger: DetectionTrigger;
  scope: TaskScope;
  reason:
    | 'source_added'
    | 'source_refreshed'
    | 'source_refresh_failed'
    | 'source_link_changed'
    | 'source_enabled';
  /** 本次复测应使用的清单版本。 */
  listVersion: SourceListVersion;
  /** 该版本完整清单的节点数（含静态不兼容项）。 */
  nodeCount: number;
  /**
   * true：清单已在本次操作中拉取或保留缓存，任务可直接按该版本复测，无需再次拉取；
   * false：按常规任务流程先尝试刷新来源，失败时再按缓存回退。
   */
  useCachedListAsIs: boolean;
  requestedAt: string;
}

export type SourceWithdrawalReason =
  | 'list_replaced'
  | 'source_disabled'
  | 'source_deleted'
  | 'source_reenabled';

/** 本次来源变更需要从已发布内容中撤下的范围，供 PH20 在同一事务内使用。 */
export interface SourceWithdrawalScope {
  sourceId: SourceId;
  reason: SourceWithdrawalReason;
  /** 旧清单版本；从未缓存过为 0。 */
  previousListVersion: SourceListVersion;
  /** 需要撤下的节点标识。 */
  nodeKeys: NodeKey[];
  /** true 表示针对该来源旧版本的全部节点（停用/删除/重新启用）；false 为换链/刷新中消失的节点。 */
  allNodes: boolean;
  /** 对应的旧版本节点引用，便于 PH20 直接核对已发布内容。 */
  nodeRefs: NodeRef[];
}

/** 清单版本变更及撤下范围。 */
export interface SourceListVersionChange {
  sourceId: SourceId;
  previousListVersion: SourceListVersion;
  /** 变更后的清单版本；来源被删除时为 null；未替换清单时为原版本号。 */
  nextListVersion: SourceListVersion | null;
  /** 清单版本或来源清单生命周期是否发生变化（删除为 true）。 */
  changed: boolean;
  /** 变更后不再属于该来源的节点标识（刷新/换链为消失节点，删除为旧清单全部节点）。 */
  removedNodeKeys: NodeKey[];
  /** 新清单新增的节点标识（仅清单替换成功时非空）。 */
  addedNodeKeys: NodeKey[];
  /** 需要撤下的范围；无撤下时为 null。 */
  withdrawal: SourceWithdrawalScope | null;
}

export type SourceOperationKind =
  | 'add'
  | 'rename'
  | 'change_link'
  | 'refresh'
  | 'disable'
  | 'enable'
  | 'delete';

/** 订阅源写操作结果。预览与读取操作不返回该结构。 */
export interface SourceOperationResult {
  operation: SourceOperationKind;
  sourceId: SourceId;
  /** 操作后的来源记录；删除后为 null。 */
  source: SourceRecord | null;
  /** 操作前的来源记录；新增前为 null。 */
  previousSource: SourceRecord | null;
  versionChange: SourceListVersionChange;
  /** 本次确认操作中受影响/已撤销的已发单节点链接数量与 ID。 */
  affectedSingleNodeCount: number;
  revokedSingleNodeLinkIds: IssuedLinkId[];
  /** 是否需要重新生成受影响的小火箭单节点链接。 */
  requiresRegeneration: boolean;
  /** 是否需要等待复测结果后才可重新分发该来源。 */
  requiresReprobe: boolean;
  /** 操作后是否存在可用原始节点缓存。 */
  cacheAvailable: boolean;
  cachedNodeCount: number;
  /** 是否处于/进入“正在使用缓存”状态（与操作后来源的 fetchStatus.usingCache 一致）。 */
  usingCache: boolean;
  /** 本次操作是否成功拉取并保存了完整新清单。 */
  fetched: boolean;
  /** 拉取、解析或写入失败信息；成功为 null。 */
  failure: SourceFailureInfo | null;
  /** 需要调度层执行的检测请求；不触发时为 null。 */
  detection: SourceDetectionRequest | null;
  /** 触发检测请求时的调度错误（不撤销已提交的来源变更）；无错误为 null。 */
  detectionError: string | null;
  /** 面向用户的结果提示。 */
  message: string;
}

/** 事务内交给 PH20/发布层的上下文；回调抛错会回滚整个来源变更。 */
export interface SourceTransactionContext {
  result: SourceOperationResult;
  previousSource: SourceRecord | null;
  source: SourceRecord | null;
  versionChange: SourceListVersionChange;
  revokedSingleNodeLinkIds: IssuedLinkId[];
}

export type SourceTransactionHook = (
  tx: ProxyHubStorage,
  context: SourceTransactionContext,
) => void;

export type SourcePreviewAction = 'disable' | 'delete' | 'change_link';

/** 停用、删除、换链前的影响预览（只读，不修改任何数据）。 */
export interface SourceImpactPreview {
  sourceId: SourceId;
  sourceName: string;
  action: SourcePreviewAction;
  /** true 表示影响数量按已知目标清单精确计算；false 表示换链尚未验证新清单时的保守估计。 */
  exact: boolean;
  currentListVersion: SourceListVersion;
  currentNodeCount: number;
  /** 预期的新清单版本：换链为 current+1（链接未变化时为 current）；停用为 current；删除为 null。 */
  nextListVersion: SourceListVersion | null;
  /** 预计从旧清单消失的节点；保守估计时为 []。 */
  removedNodeKeys: NodeKey[];
  addedNodeKeys: NodeKey[];
  /** 受影响的已发（有效未撤销）小火箭单节点链接数量与 ID。 */
  affectedSingleNodeCount: number;
  affectedSingleNodeLinkIds: IssuedLinkId[];
  /** 当前已发布内容中属于该来源的节点数，以及预计受影响数。 */
  publishedNodeCount: number;
  affectedPublishedNodeCount: number;
  /** 是否需要重新生成受影响的小火箭单节点链接。 */
  requiresRegeneration: boolean;
  /** 面向用户的确认提示，包含影响范围、受影响单节点数与重新生成要求。 */
  message: string;
}

export interface PreviewSourceImpactInput {
  sourceId: SourceId;
  action: SourcePreviewAction;
  /**
   * action=change_link 时的目标清单节点标识。
   * 提供时精确计算受影响链接与消失节点；省略时返回保守估计（exact=false）。
   */
  nextNodeKeys?: Iterable<NodeKey>;
}

export interface PreviewChangeLinkInput {
  sourceId: SourceId;
  newUrl: string;
}

export interface ChangeLinkPreviewResult {
  /** 新链接是否验证通过（未修改存储）。 */
  ok: boolean;
  sourceId: SourceId;
  preview: SourceImpactPreview | null;
  /** 验证通过时新清单的节点数。 */
  nextNodeCount: number;
  failure: SourceFailureInfo | null;
  message: string;
}

export interface AddSourceInput {
  /** 可选固定标识（测试或导入使用）；省略时生成 UUID。 */
  id?: SourceId;
  name: string;
  url: string;
}

export interface EditSourceInput {
  sourceId: SourceId;
  name: string;
  url: string;
}

export interface SourceCallOptions {
  /** 覆盖服务级 transactionHook；在来源变更的同一短事务内执行。 */
  transactionHook?: SourceTransactionHook;
}

export interface DeleteSourceOptions extends SourceCallOptions {
  requestId?: RequestId | null;
}

/** 注入的订阅拉取/解析实现；默认使用 PH05 的 fetchAndParseSubscription。 */
export type SubscriptionFetcher = (
  url: string,
) => Promise<
  | { ok: true; value: ParsedSubscription }
  | {
      ok: false;
      error: SubscriptionError;
    }
>;

export interface SourceServiceOptions {
  storage: ProxyHubStorage;
  fetchSubscription?: SubscriptionFetcher;
  /** 默认 fetcher 透传给 fetchAndParseSubscription 的选项（DNS/请求注入、上限与订阅拉取 User-Agent 覆盖）。 */
  fetchOptions?: FetchAndParseSubscriptionOptions;
  /** 虚拟时钟；返回 ISO 字符串或 Date。 */
  now?: () => string | Date;
  /** 新增来源时生成 ID；默认 randomUUID。 */
  generateId?: () => string;
  /** 来源变更同一事务内处理已发布内容的默认钩子。 */
  transactionHook?: SourceTransactionHook;
  /** 检测请求处理器（由调度层注入）；失败不会撤销已提交的来源变更。 */
  onDetectionRequest?: (request: SourceDetectionRequest) => void | Promise<void>;
}

export interface SourceListSnapshot {
  source: SourceRecord;
  list: StoredSourceList | null;
  nodes: readonly RawNode[];
  /** 调度或发布核对时使用的来源快照。 */
  snapshot: SourceSnapshot;
}
