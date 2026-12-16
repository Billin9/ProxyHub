import { randomUUID } from 'node:crypto';
import type {
  IssuedLinkId,
  NodeKey,
  PublishedNode,
  RequestId,
  SourceId,
  SourceListVersion,
} from '@proxyhub/contracts';
import {
  StorageError,
  type ProxyHubStorage,
  type RawNode,
  type SourceListMetadata,
  type SourceRecord,
  type StoredSourceList,
} from '../storage/index.ts';
import {
  fetchAndParseSubscription,
  type FetchAndParseSubscriptionOptions,
  type ParsedSubscription,
} from '../subscription/index.ts';
import {
  buildRawNodes,
  diffNodeKeys,
  failureFromListBuild,
  isStorageWriteFailure,
  mapSubscriptionFailure,
} from './convert.ts';
import { buildVersionChange, buildWithdrawal, computeSourceImpactPreview } from './impact.ts';
import type {
  AddSourceInput,
  ChangeLinkPreviewResult,
  DeleteSourceOptions,
  EditSourceInput,
  PreviewChangeLinkInput,
  PreviewSourceImpactInput,
  SourceCallOptions,
  SourceDetectionRequest,
  SourceFailureInfo,
  SourceImpactPreview,
  SourceListSnapshot,
  SourceOperationResult,
  SourceServiceOptions,
  SourceTransactionContext,
  SourceTransactionHook,
  SubscriptionFetcher,
} from './types.ts';
import { normalizeSourceName, normalizeSubscriptionUrl } from './validation.ts';

type FetchNodesOutcome =
  | { ok: true; nodes: RawNode[] }
  | { ok: false; failure: SourceFailureInfo };

const WRITE_FAILURE_MESSAGE = '写入原始节点清单失败，已保留原缓存';

function createDefaultFetcher(options?: FetchAndParseSubscriptionOptions): SubscriptionFetcher {
  return async (url: string) => {
    const result = await fetchAndParseSubscription(url, options);
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, value: result.value.subscription };
  };
}

function normalizeClockValue(value: string | Date): string {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) throw new RangeError('时钟时间无效');
  return new Date(ms).toISOString();
}

function collectPublishedNodes(storage: ProxyHubStorage, sourceId: SourceId): PublishedNode[] {
  const distribution = storage.publishing.getDistribution();
  const batch = distribution.status.activeBatch;
  if (!batch) return [];
  const result: PublishedNode[] = [];
  for (const region of batch.regions) {
    for (const node of region.nodes) {
      if (node.node.sourceId === sourceId) result.push(node);
    }
  }
  return result;
}

function makeDetectionRequest(input: {
  sourceId: SourceId;
  reason: SourceDetectionRequest['reason'];
  listVersion: SourceListVersion;
  nodeCount: number;
  useCachedListAsIs: boolean;
  requestedAt: string;
}): SourceDetectionRequest {
  return {
    sourceId: input.sourceId,
    trigger: 'manual_single',
    scope: { kind: 'sources', sourceIds: [input.sourceId] },
    reason: input.reason,
    listVersion: input.listVersion,
    nodeCount: input.nodeCount,
    useCachedListAsIs: input.useCachedListAsIs,
    requestedAt: input.requestedAt,
  };
}

function revokeSourceSingleNodeLinks(
  tx: ProxyHubStorage,
  sourceId: SourceId,
  keepNodeKeys: ReadonlySet<NodeKey> | null,
  revokedAt: string,
  reason: string,
): IssuedLinkId[] {
  const links = tx.links.listIssuedLinks({ kind: 'shadowrocket_node', sourceId });
  const revokedIds: IssuedLinkId[] = [];
  for (const link of links) {
    if (keepNodeKeys !== null && link.nodeKey !== null && keepNodeKeys.has(link.nodeKey)) {
      continue;
    }
    const revoked = tx.links.revokeIssuedLink({ id: link.id, revokedAt, reason });
    revokedIds.push(revoked.link.id);
  }
  return revokedIds;
}

function requireSourceIn(storage: ProxyHubStorage, sourceId: SourceId): SourceRecord {
  const source = storage.sources.getSource(sourceId);
  if (!source) throw new StorageError('NOT_FOUND', '订阅源不存在');
  return source;
}

/** 订阅源管理服务：添加即拉取、逐源缓存替换与回退、影响预览与来源变更范围输出。 */
export class SourceService {
  private readonly storage: ProxyHubStorage;
  private readonly fetcher: SubscriptionFetcher;
  private readonly clock: () => string | Date;
  private readonly generateId: () => string;
  private readonly defaultHook: SourceTransactionHook | undefined;
  private readonly detectionHandler:
    | ((request: SourceDetectionRequest) => void | Promise<void>)
    | undefined;

  constructor(options: SourceServiceOptions) {
    this.storage = options.storage;
    this.fetcher = options.fetchSubscription ?? createDefaultFetcher(options.fetchOptions);
    this.clock = options.now ?? (() => new Date());
    this.generateId = options.generateId ?? randomUUID;
    this.defaultHook = options.transactionHook;
    this.detectionHandler = options.onDetectionRequest;
  }

  listSources(): SourceRecord[] {
    return this.storage.sources.listSources();
  }

  getSource(sourceId: SourceId): SourceRecord | null {
    return this.storage.sources.getSource(sourceId);
  }

  getCachedList(sourceId: SourceId): StoredSourceList | null {
    return this.storage.sources.getSourceList(sourceId);
  }

  getSourceListMetadata(sourceId: SourceId): SourceListMetadata | null {
    return this.storage.sources.getSourceListMetadata(sourceId);
  }

  /**
   * 读取调度/发布核对用的来源与当前缓存快照；重启后可直接恢复完整清单。
   * 来源不存在返回 null；来源存在但尚未缓存时 list 为 null、nodes 为空。
   */
  getDetectionSnapshot(sourceId: SourceId): SourceListSnapshot | null {
    const source = this.storage.sources.getSource(sourceId);
    if (!source) return null;
    const list =
      source.listVersion > 0
        ? this.storage.sources.getSourceListVersion(sourceId, source.listVersion)
        : null;
    return {
      source,
      list,
      nodes: list?.nodes ?? [],
      snapshot: {
        sourceId: source.id,
        listVersion: source.listVersion,
        enabled: source.enabled,
      },
    };
  }

  /**
   * 添加订阅源：立即拉取并校验完整清单，保存成功后触发单源检测。
   * 首次拉取失败且无缓存时仍保留来源记录为 failed_no_cache，明确提示「暂无可用缓存」并跳过。
   */
  async addSource(
    input: AddSourceInput,
    callOptions: SourceCallOptions = {},
  ): Promise<SourceOperationResult> {
    const name = normalizeSourceName(input.name);
    const url = normalizeSubscriptionUrl(input.url);
    const sourceId = input.id ?? this.generateId();
    if (this.storage.sources.getSource(sourceId)) {
      throw new StorageError('ALREADY_EXISTS', '来源标识已存在');
    }
    const hook = callOptions.transactionHook ?? this.defaultHook;
    const startedAt = this.nowIso();
    const fetched = await this.fetchNodes(sourceId, url);

    if (!fetched.ok) {
      const attemptAt = this.nowIso();
      return this.storage.transaction((tx) => {
        if (tx.sources.getSource(sourceId)) {
          throw new StorageError('ALREADY_EXISTS', '来源标识已存在');
        }
        tx.sources.createSource({ id: sourceId, name, url, createdAt: startedAt });
        tx.sources.recordFetchFailure({
          sourceId,
          expectedListVersion: 0,
          attemptAt,
          error: fetched.failure,
        });
        const source = requireSourceIn(tx, sourceId);
        const result: SourceOperationResult = {
          operation: 'add',
          sourceId,
          source,
          previousSource: null,
          versionChange: buildVersionChange({
            sourceId,
            previousListVersion: 0,
            nextListVersion: 0,
            removedNodeKeys: [],
            addedNodeKeys: [],
            withdrawal: null,
          }),
          affectedSingleNodeCount: 0,
          revokedSingleNodeLinkIds: [],
          requiresRegeneration: false,
          requiresReprobe: false,
          cacheAvailable: false,
          cachedNodeCount: 0,
          usingCache: source.fetchStatus.usingCache,
          fetched: false,
          failure: fetched.failure,
          detection: null,
          detectionError: null,
          message: `已添加订阅源「${name}」，但首次拉取失败，暂无可用缓存，已跳过检测：${fetched.failure.message}`,
        };
        if (hook) hook(tx, this.contextOf(result));
        return result;
      });
    }

    const fetchedAt = this.nowIso();
    const result = this.storage.transaction((tx) => {
      if (tx.sources.getSource(sourceId)) {
        throw new StorageError('ALREADY_EXISTS', '来源标识已存在');
      }
      tx.sources.createSource({ id: sourceId, name, url, createdAt: startedAt });
      const replaced = tx.sources.replaceSourceList({
        sourceId,
        expectedListVersion: 0,
        fetchedAt,
        storedAt: fetchedAt,
        nodes: fetched.nodes,
      });
      const nodeKeys = fetched.nodes.map((node) => node.nodeKey);
      const detection = makeDetectionRequest({
        sourceId,
        reason: 'source_added',
        listVersion: replaced.list.listVersion,
        nodeCount: fetched.nodes.length,
        useCachedListAsIs: true,
        requestedAt: fetchedAt,
      });
      const built: SourceOperationResult = {
        operation: 'add',
        sourceId,
        source: replaced.source,
        previousSource: null,
        versionChange: buildVersionChange({
          sourceId,
          previousListVersion: 0,
          nextListVersion: replaced.list.listVersion,
          removedNodeKeys: [],
          addedNodeKeys: nodeKeys,
          withdrawal: null,
        }),
        affectedSingleNodeCount: 0,
        revokedSingleNodeLinkIds: [],
        requiresRegeneration: false,
        requiresReprobe: true,
        cacheAvailable: true,
        cachedNodeCount: fetched.nodes.length,
        usingCache: false,
        fetched: true,
        failure: null,
        detection,
        detectionError: null,
        message: `已添加订阅源「${name}」，保存 ${fetched.nodes.length} 个节点并触发检测。`,
      };
      if (hook) hook(tx, this.contextOf(built));
      return built;
    });
    await this.dispatchDetection(result);
    return result;
  }

  /**
   * 编辑订阅源：名称变化且链接不变时仅改名，保留来源身份、版本、缓存与成功时间；
   * 更换链接时先拉取并校验新清单，保存成功后才切换链接并触发检测，失败保留原链接、缓存与成功时间。
   */
  async editSource(
    input: EditSourceInput,
    callOptions: SourceCallOptions = {},
  ): Promise<SourceOperationResult> {
    const current = this.requireSource(input.sourceId);
    const name = normalizeSourceName(input.name);
    const url = normalizeSubscriptionUrl(input.url);
    const hook = callOptions.transactionHook ?? this.defaultHook;

    if (url === current.url) {
      const updatedAt = this.nowIso();
      return this.storage.transaction((tx) => {
        const fresh = requireSourceIn(tx, input.sourceId);
        if (fresh.url !== current.url) {
          throw new StorageError('VERSION_CONFLICT', '订阅源已变化，拒绝旧任务写入');
        }
        const updated = tx.sources.updateSourceName({
          sourceId: input.sourceId,
          name,
          updatedAt,
        });
        const metadata = tx.sources.getSourceListMetadata(input.sourceId);
        const result: SourceOperationResult = {
          operation: 'rename',
          sourceId: input.sourceId,
          source: updated,
          previousSource: fresh,
          versionChange: buildVersionChange({
            sourceId: input.sourceId,
            previousListVersion: fresh.listVersion,
            nextListVersion: fresh.listVersion,
            removedNodeKeys: [],
            addedNodeKeys: [],
            withdrawal: null,
          }),
          affectedSingleNodeCount: 0,
          revokedSingleNodeLinkIds: [],
          requiresRegeneration: false,
          requiresReprobe: false,
          cacheAvailable: metadata !== null,
          cachedNodeCount: metadata?.nodeCount ?? 0,
          usingCache: updated.fetchStatus.usingCache,
          fetched: false,
          failure: null,
          detection: null,
          detectionError: null,
          message: `已保存订阅源「${name}」的名称，来源身份、清单版本与缓存保持不变。`,
        };
        if (hook) hook(tx, this.contextOf(result));
        return result;
      });
    }

    if (!current.enabled) {
      throw new StorageError('SOURCE_DISABLED', '订阅源已停用，请先启用后再更换链接');
    }

    const fetched = await this.fetchNodes(input.sourceId, url);
    if (!fetched.ok) {
      const attemptAt = this.nowIso();
      return this.handleChangeLinkFailure({
        current,
        failure: fetched.failure,
        attemptAt,
        hook,
      });
    }

    const fetchedAt = this.nowIso();
    const result = this.storage.transaction((tx) => {
      const fresh = requireSourceIn(tx, input.sourceId);
      if (!fresh.enabled) {
        throw new StorageError('SOURCE_DISABLED', '订阅源已停用，拒收拉取结果');
      }
      if (fresh.listVersion !== current.listVersion || fresh.url !== current.url) {
        throw new StorageError('VERSION_CONFLICT', '订阅源已变化，拒绝旧任务写入');
      }
      const oldList =
        fresh.listVersion > 0
          ? tx.sources.getSourceListVersion(input.sourceId, fresh.listVersion)
          : null;

      let replaced: ReturnType<ProxyHubStorage['sources']['replaceSourceList']> | null = null;
      let writeFailure: StorageError | null = null;
      try {
        replaced = tx.sources.replaceSourceList({
          sourceId: input.sourceId,
          expectedListVersion: fresh.listVersion,
          expectedUrl: fresh.url,
          newUrl: url,
          fetchedAt,
          storedAt: fetchedAt,
          nodes: fetched.nodes,
        });
      } catch (error) {
        if (isStorageWriteFailure(error)) {
          writeFailure = error;
        } else {
          throw error;
        }
      }

      if (writeFailure !== null) {
        const failure: SourceFailureInfo = {
          code: 'storage_write_failed',
          message: writeFailure.message || WRITE_FAILURE_MESSAGE,
        };
        try {
          tx.sources.recordFetchFailure({
            sourceId: input.sourceId,
            expectedListVersion: fresh.listVersion,
            attemptAt: fetchedAt,
            error: failure,
          });
        } catch (error) {
          if (!isStorageWriteFailure(error)) throw error;
        }
        const sourceAfter = tx.sources.getSource(input.sourceId) ?? fresh;
        const cacheAvailable = oldList !== null;
        const cachedNodeCount = oldList?.nodes.length ?? 0;
        const built: SourceOperationResult = {
          operation: 'change_link',
          sourceId: input.sourceId,
          source: sourceAfter,
          previousSource: fresh,
          versionChange: buildVersionChange({
            sourceId: input.sourceId,
            previousListVersion: fresh.listVersion,
            nextListVersion: fresh.listVersion,
            removedNodeKeys: [],
            addedNodeKeys: [],
            withdrawal: null,
          }),
          affectedSingleNodeCount: 0,
          revokedSingleNodeLinkIds: [],
          requiresRegeneration: false,
          requiresReprobe: false,
          cacheAvailable,
          cachedNodeCount,
          usingCache: sourceAfter.fetchStatus.usingCache,
          fetched: false,
          failure,
          detection: null,
          detectionError: null,
          message: `换链失败，未切换，${cacheAvailable ? '已保留原链接和缓存' : '已保留原链接'}：${failure.message}`,
        };
        if (hook) hook(tx, this.contextOf(built));
        return built;
      }

      if (replaced === null) {
        throw new StorageError('STORAGE_CORRUPT', '节点清单替换结果缺失');
      }

      const sourceAfterChange =
        name !== fresh.name
          ? tx.sources.updateSourceName({ sourceId: input.sourceId, name, updatedAt: fetchedAt })
          : replaced.source;
      const oldKeys = oldList?.nodes.map((node) => node.nodeKey) ?? [];
      const newKeys = fetched.nodes.map((node) => node.nodeKey);
      const { removed, added } = diffNodeKeys(oldKeys, newKeys);
      const revokedIds = revokeSourceSingleNodeLinks(
        tx,
        input.sourceId,
        new Set(newKeys),
        fetchedAt,
        'source_node_removed',
      );
      const withdrawal =
        removed.length > 0
          ? buildWithdrawal({
              sourceId: input.sourceId,
              reason: 'list_replaced',
              previousListVersion: fresh.listVersion,
              nodeKeys: removed,
              allNodes: false,
            })
          : null;
      const detection = makeDetectionRequest({
        sourceId: input.sourceId,
        reason: 'source_link_changed',
        listVersion: replaced.list.listVersion,
        nodeCount: fetched.nodes.length,
        useCachedListAsIs: true,
        requestedAt: fetchedAt,
      });
      const built: SourceOperationResult = {
        operation: 'change_link',
        sourceId: input.sourceId,
        source: sourceAfterChange,
        previousSource: fresh,
        versionChange: buildVersionChange({
          sourceId: input.sourceId,
          previousListVersion: fresh.listVersion,
          nextListVersion: replaced.list.listVersion,
          removedNodeKeys: removed,
          addedNodeKeys: added,
          withdrawal,
        }),
        affectedSingleNodeCount: revokedIds.length,
        revokedSingleNodeLinkIds: revokedIds,
        requiresRegeneration: revokedIds.length > 0,
        requiresReprobe: true,
        cacheAvailable: true,
        cachedNodeCount: fetched.nodes.length,
        usingCache: false,
        fetched: true,
        failure: null,
        detection,
        detectionError: null,
        message: `已更换「${name}」的订阅链接并保存新清单（版本 ${fresh.listVersion} → ${replaced.list.listVersion}，${fetched.nodes.length} 个节点）${revokedIds.length > 0 ? `，已撤销 ${revokedIds.length} 个受影响的单节点链接` : ''}。`,
      };
      if (hook) hook(tx, this.contextOf(built));
      return built;
    });
    await this.dispatchDetection(result);
    return result;
  }

  /** 单源立即更新：只拉取该来源；失败时保留缓存并用缓存触发复测，首次无缓存则明确提示并跳过。 */
  async refreshSource(
    sourceId: SourceId,
    callOptions: SourceCallOptions = {},
  ): Promise<SourceOperationResult> {
    const current = this.requireSource(sourceId);
    if (!current.enabled) {
      throw new StorageError('SOURCE_DISABLED', '订阅源已停用，无法立即更新');
    }
    const hook = callOptions.transactionHook ?? this.defaultHook;
    const fetched = await this.fetchNodes(sourceId, current.url);

    if (!fetched.ok) {
      const attemptAt = this.nowIso();
      const result = this.handleRefreshFailure({
        current,
        failure: fetched.failure,
        attemptAt,
        hook,
      });
      await this.dispatchDetection(result);
      return result;
    }

    const fetchedAt = this.nowIso();
    const result = this.storage.transaction((tx) => {
      const fresh = requireSourceIn(tx, sourceId);
      if (!fresh.enabled) {
        throw new StorageError('SOURCE_DISABLED', '订阅源已停用，拒收拉取结果');
      }
      if (fresh.listVersion !== current.listVersion || fresh.url !== current.url) {
        throw new StorageError('VERSION_CONFLICT', '订阅源已变化，拒绝旧任务写入');
      }
      const oldList =
        fresh.listVersion > 0
          ? tx.sources.getSourceListVersion(sourceId, fresh.listVersion)
          : null;

      let replaced: ReturnType<ProxyHubStorage['sources']['replaceSourceList']> | null = null;
      let writeFailure: StorageError | null = null;
      try {
        replaced = tx.sources.replaceSourceList({
          sourceId,
          expectedListVersion: fresh.listVersion,
          expectedUrl: fresh.url,
          fetchedAt,
          storedAt: fetchedAt,
          nodes: fetched.nodes,
        });
      } catch (error) {
        if (isStorageWriteFailure(error)) {
          writeFailure = error;
        } else {
          throw error;
        }
      }

      if (writeFailure !== null) {
        const failure: SourceFailureInfo = {
          code: 'storage_write_failed',
          message: writeFailure.message || WRITE_FAILURE_MESSAGE,
        };
        try {
          tx.sources.recordFetchFailure({
            sourceId,
            expectedListVersion: fresh.listVersion,
            attemptAt: fetchedAt,
            error: failure,
          });
        } catch (error) {
          if (!isStorageWriteFailure(error)) throw error;
        }
        const sourceAfter = tx.sources.getSource(sourceId) ?? fresh;
        const built = this.buildRefreshFailureResult({
          current: fresh,
          sourceAfter,
          cachedList: oldList,
          failure,
          requestedAt: fetchedAt,
        });
        if (hook) hook(tx, this.contextOf(built));
        return built;
      }

      if (replaced === null) {
        throw new StorageError('STORAGE_CORRUPT', '节点清单替换结果缺失');
      }

      const oldKeys = oldList?.nodes.map((node) => node.nodeKey) ?? [];
      const newKeys = fetched.nodes.map((node) => node.nodeKey);
      const { removed, added } = diffNodeKeys(oldKeys, newKeys);
      const revokedIds = revokeSourceSingleNodeLinks(
        tx,
        sourceId,
        new Set(newKeys),
        fetchedAt,
        'source_node_removed',
      );
      const withdrawal =
        removed.length > 0
          ? buildWithdrawal({
              sourceId,
              reason: 'list_replaced',
              previousListVersion: fresh.listVersion,
              nodeKeys: removed,
              allNodes: false,
            })
          : null;
      const detection = makeDetectionRequest({
        sourceId,
        reason: 'source_refreshed',
        listVersion: replaced.list.listVersion,
        nodeCount: fetched.nodes.length,
        useCachedListAsIs: true,
        requestedAt: fetchedAt,
      });
      const built: SourceOperationResult = {
        operation: 'refresh',
        sourceId,
        source: replaced.source,
        previousSource: fresh,
        versionChange: buildVersionChange({
          sourceId,
          previousListVersion: fresh.listVersion,
          nextListVersion: replaced.list.listVersion,
          removedNodeKeys: removed,
          addedNodeKeys: added,
          withdrawal,
        }),
        affectedSingleNodeCount: revokedIds.length,
        revokedSingleNodeLinkIds: revokedIds,
        requiresRegeneration: revokedIds.length > 0,
        requiresReprobe: true,
        cacheAvailable: true,
        cachedNodeCount: fetched.nodes.length,
        usingCache: false,
        fetched: true,
        failure: null,
        detection,
        detectionError: null,
        message: `已更新订阅源「${fresh.name}」并保存新清单（版本 ${fresh.listVersion} → ${replaced.list.listVersion}，${fetched.nodes.length} 个节点）${revokedIds.length > 0 ? `，已撤销 ${revokedIds.length} 个受影响的单节点链接` : ''}。`,
      };
      if (hook) hook(tx, this.contextOf(built));
      return built;
    });
    await this.dispatchDetection(result);
    return result;
  }

  /** 停用来源：保留缓存与版本，撤销该来源全部有效单节点链接，并输出撤下范围供 PH20 处理发布内容。 */
  disableSource(
    sourceId: SourceId,
    callOptions: SourceCallOptions = {},
  ): SourceOperationResult {
    const hook = callOptions.transactionHook ?? this.defaultHook;
    const updatedAt = this.nowIso();
    return this.storage.transaction((tx) => {
      const fresh = requireSourceIn(tx, sourceId);
      if (!fresh.enabled) {
        const metadata = tx.sources.getSourceListMetadata(sourceId);
        const result: SourceOperationResult = {
          operation: 'disable',
          sourceId,
          source: fresh,
          previousSource: fresh,
          versionChange: buildVersionChange({
            sourceId,
            previousListVersion: fresh.listVersion,
            nextListVersion: fresh.listVersion,
            removedNodeKeys: [],
            addedNodeKeys: [],
            withdrawal: null,
          }),
          affectedSingleNodeCount: 0,
          revokedSingleNodeLinkIds: [],
          requiresRegeneration: false,
          requiresReprobe: false,
          cacheAvailable: metadata !== null,
          cachedNodeCount: metadata?.nodeCount ?? 0,
          usingCache: fresh.fetchStatus.usingCache,
          fetched: false,
          failure: null,
          detection: null,
          detectionError: null,
          message: `订阅源「${fresh.name}」已处于停用状态，缓存保留 ${metadata?.nodeCount ?? 0} 个节点。`,
        };
        return result;
      }

      const oldList =
        fresh.listVersion > 0
          ? tx.sources.getSourceListVersion(sourceId, fresh.listVersion)
          : null;
      const oldKeys = oldList?.nodes.map((node) => node.nodeKey) ?? [];
      const updated = tx.sources.setSourceEnabled({ sourceId, enabled: false, updatedAt });
      const revokedIds = revokeSourceSingleNodeLinks(
        tx,
        sourceId,
        null,
        updatedAt,
        'source_disabled',
      );
      const withdrawal = buildWithdrawal({
        sourceId,
        reason: 'source_disabled',
        previousListVersion: fresh.listVersion,
        nodeKeys: oldKeys,
        allNodes: true,
      });
      const versionChange = buildVersionChange({
        sourceId,
        previousListVersion: fresh.listVersion,
        nextListVersion: fresh.listVersion,
        removedNodeKeys: [],
        addedNodeKeys: [],
        withdrawal,
      });
      const metadata = tx.sources.getSourceListMetadata(sourceId);
      const result: SourceOperationResult = {
        operation: 'disable',
        sourceId,
        source: updated,
        previousSource: fresh,
        versionChange,
        affectedSingleNodeCount: revokedIds.length,
        revokedSingleNodeLinkIds: revokedIds,
        requiresRegeneration: revokedIds.length > 0,
        requiresReprobe: false,
        cacheAvailable: metadata !== null,
        cachedNodeCount: metadata?.nodeCount ?? 0,
        usingCache: updated.fetchStatus.usingCache,
        fetched: false,
        failure: null,
        detection: null,
        detectionError: null,
        message: `已停用订阅源「${fresh.name}」，保留 ${oldKeys.length} 个缓存节点；${revokedIds.length > 0 ? `${revokedIds.length} 个已发单节点链接已失效，需要重新生成。` : '当前没有已发单节点链接。'}`,
      };
      if (hook) hook(tx, this.contextOf(result));
      return result;
    });
  }

  /**
   * 重新启用来源：保留缓存与版本，撤销任何残留的有效单节点链接，
   * 输出旧发布内容的撤下范围并触发复测；复测通过前不得分发该来源。
   */
  async enableSource(
    sourceId: SourceId,
    callOptions: SourceCallOptions = {},
  ): Promise<SourceOperationResult> {
    const hook = callOptions.transactionHook ?? this.defaultHook;
    const updatedAt = this.nowIso();
    const result = this.storage.transaction((tx) => {
      const fresh = requireSourceIn(tx, sourceId);
      const oldList =
        fresh.listVersion > 0
          ? tx.sources.getSourceListVersion(sourceId, fresh.listVersion)
          : null;
      const cacheAvailable = oldList !== null;
      const cachedNodeCount = oldList?.nodes.length ?? 0;
      if (fresh.enabled) {
        const built: SourceOperationResult = {
          operation: 'enable',
          sourceId,
          source: fresh,
          previousSource: fresh,
          versionChange: buildVersionChange({
            sourceId,
            previousListVersion: fresh.listVersion,
            nextListVersion: fresh.listVersion,
            removedNodeKeys: [],
            addedNodeKeys: [],
            withdrawal: null,
          }),
          affectedSingleNodeCount: 0,
          revokedSingleNodeLinkIds: [],
          requiresRegeneration: false,
          requiresReprobe: false,
          cacheAvailable,
          cachedNodeCount,
          usingCache: fresh.fetchStatus.usingCache,
          fetched: false,
          failure: null,
          detection: null,
          detectionError: null,
          message: `订阅源「${fresh.name}」已启用。`,
        };
        return built;
      }

      const oldKeys = oldList?.nodes.map((node) => node.nodeKey) ?? [];
      const updated = tx.sources.setSourceEnabled({ sourceId, enabled: true, updatedAt });
      const revokedIds = revokeSourceSingleNodeLinks(
        tx,
        sourceId,
        null,
        updatedAt,
        'source_reenabled',
      );
      const withdrawal = buildWithdrawal({
        sourceId,
        reason: 'source_reenabled',
        previousListVersion: fresh.listVersion,
        nodeKeys: oldKeys,
        allNodes: true,
      });
      const versionChange = buildVersionChange({
        sourceId,
        previousListVersion: fresh.listVersion,
        nextListVersion: fresh.listVersion,
        removedNodeKeys: [],
        addedNodeKeys: [],
        withdrawal,
      });
      const detection = makeDetectionRequest({
        sourceId,
        reason: 'source_enabled',
        listVersion: fresh.listVersion,
        nodeCount: cachedNodeCount,
        useCachedListAsIs: false,
        requestedAt: updatedAt,
      });
      const built: SourceOperationResult = {
        operation: 'enable',
        sourceId,
        source: updated,
        previousSource: fresh,
        versionChange,
        affectedSingleNodeCount: revokedIds.length,
        revokedSingleNodeLinkIds: revokedIds,
        requiresRegeneration: revokedIds.length > 0,
        requiresReprobe: true,
        cacheAvailable,
        cachedNodeCount,
        usingCache: updated.fetchStatus.usingCache,
        fetched: false,
        failure: null,
        detection,
        detectionError: null,
        message: `已启用订阅源「${fresh.name}」，将先复测，通过后再分发；${cacheAvailable ? `缓存保留 ${cachedNodeCount} 个节点。` : '当前暂无可用缓存。'}`,
      };
      if (hook) hook(tx, this.contextOf(built));
      return built;
    });
    await this.dispatchDetection(result);
    return result;
  }

  /** 确认删除来源：只清除该源缓存与撤销其单节点链接，输出撤下范围供 PH20 在同一事务处理发布内容。 */
  deleteSource(
    sourceId: SourceId,
    options: DeleteSourceOptions = {},
  ): SourceOperationResult {
    const hook = options.transactionHook ?? this.defaultHook;
    const revokedAt = this.nowIso();
    const requestId: RequestId | null = options.requestId ?? null;
    return this.storage.transaction((tx) => {
      const fresh = requireSourceIn(tx, sourceId);
      const oldList =
        fresh.listVersion > 0
          ? tx.sources.getSourceListVersion(sourceId, fresh.listVersion)
          : null;
      const oldKeys = oldList?.nodes.map((node) => node.nodeKey) ?? [];
      const activeLinks = tx.links.listIssuedLinks({ kind: 'shadowrocket_node', sourceId });
      const activeLinkIds = new Set(activeLinks.map((link) => link.id));
      const deleted = tx.sources.deleteSource({
        sourceId,
        revokedAt,
        reason: 'source_deleted',
        requestId,
      });
      const revokedIds = deleted.revokedLinkIds.filter((id) => activeLinkIds.has(id));
      const withdrawal = buildWithdrawal({
        sourceId,
        reason: 'source_deleted',
        previousListVersion: fresh.listVersion,
        nodeKeys: oldKeys,
        allNodes: true,
      });
      const versionChange = buildVersionChange({
        sourceId,
        previousListVersion: fresh.listVersion,
        nextListVersion: null,
        removedNodeKeys: oldKeys,
        addedNodeKeys: [],
        withdrawal,
      });
      const result: SourceOperationResult = {
        operation: 'delete',
        sourceId,
        source: null,
        previousSource: fresh,
        versionChange,
        affectedSingleNodeCount: revokedIds.length,
        revokedSingleNodeLinkIds: revokedIds,
        requiresRegeneration: revokedIds.length > 0,
        requiresReprobe: false,
        cacheAvailable: false,
        cachedNodeCount: 0,
        usingCache: false,
        fetched: false,
        failure: null,
        detection: null,
        detectionError: null,
        message: `已删除订阅源「${fresh.name}」，清除 ${oldKeys.length} 个本地缓存节点；${revokedIds.length > 0 ? `${revokedIds.length} 个已发单节点链接已失效，需要重新生成；` : '当前没有已发单节点链接；'}其他来源不受影响。`,
      };
      if (hook) hook(tx, this.contextOf(result));
      return result;
    });
  }

  /** 预览停用、换链或删除影响；只读，不修改任何数据。 */
  previewSourceImpact(input: PreviewSourceImpactInput): SourceImpactPreview {
    const source = this.requireSource(input.sourceId);
    const currentList =
      source.listVersion > 0
        ? this.storage.sources.getSourceListVersion(source.id, source.listVersion)
        : null;
    const activeLinks = this.storage.links.listIssuedLinks({
      kind: 'shadowrocket_node',
      sourceId: source.id,
    });
    const publishedNodes = collectPublishedNodes(this.storage, source.id);
    const nextNodeKeys =
      input.nextNodeKeys === undefined ? undefined : Array.from(input.nextNodeKeys);
    return computeSourceImpactPreview({
      source,
      currentNodes: currentList?.nodes ?? [],
      activeLinks,
      publishedNodes,
      action: input.action,
      nextNodeKeys,
    });
  }

  /**
   * 拉取并校验候选新链接，返回换链的精确影响预览；不修改存储。
   * 验证失败时返回 ok=false 与失败信息（提示未切换）。
   */
  async previewChangeLink(input: PreviewChangeLinkInput): Promise<ChangeLinkPreviewResult> {
    const source = this.requireSource(input.sourceId);
    const newUrl = normalizeSubscriptionUrl(input.newUrl);
    const currentList =
      source.listVersion > 0
        ? this.storage.sources.getSourceListVersion(source.id, source.listVersion)
        : null;
    const currentNodes = currentList?.nodes ?? [];
    const activeLinks = this.storage.links.listIssuedLinks({
      kind: 'shadowrocket_node',
      sourceId: source.id,
    });
    const publishedNodes = collectPublishedNodes(this.storage, source.id);

    if (newUrl === source.url) {
      const base = computeSourceImpactPreview({
        source,
        currentNodes,
        activeLinks,
        publishedNodes,
        action: 'change_link',
        nextNodeKeys: currentNodes.map((node) => node.nodeKey),
        nextListVersionOverride: source.listVersion,
      });
      const message = '订阅链接未变化，仅保存名称不会更换或重新检测清单。';
      const preview: SourceImpactPreview = {
        ...base,
        exact: true,
        nextListVersion: source.listVersion,
        removedNodeKeys: [],
        addedNodeKeys: [],
        affectedSingleNodeCount: 0,
        affectedSingleNodeLinkIds: [],
        affectedPublishedNodeCount: 0,
        requiresRegeneration: false,
        message,
      };
      return {
        ok: true,
        sourceId: source.id,
        preview,
        nextNodeCount: currentNodes.length,
        failure: null,
        message,
      };
    }

    const fetched = await this.fetchNodes(source.id, newUrl);
    if (!fetched.ok) {
      return {
        ok: false,
        sourceId: source.id,
        preview: null,
        nextNodeCount: 0,
        failure: fetched.failure,
        message: `新链接验证失败，未切换：${fetched.failure.message}`,
      };
    }
    const preview = computeSourceImpactPreview({
      source,
      currentNodes,
      activeLinks,
      publishedNodes,
      action: 'change_link',
      nextNodeKeys: fetched.nodes.map((node) => node.nodeKey),
    });
    return {
      ok: true,
      sourceId: source.id,
      preview,
      nextNodeCount: fetched.nodes.length,
      failure: null,
      message: preview.message,
    };
  }

  private handleChangeLinkFailure(input: {
    current: SourceRecord;
    failure: SourceFailureInfo;
    attemptAt: string;
    hook: SourceTransactionHook | undefined;
  }): SourceOperationResult {
    const { current, failure, attemptAt, hook } = input;
    return this.storage.transaction((tx) => {
      const fresh = requireSourceIn(tx, current.id);
      if (!fresh.enabled) {
        throw new StorageError('SOURCE_DISABLED', '订阅源已停用，拒收拉取结果');
      }
      if (fresh.listVersion !== current.listVersion || fresh.url !== current.url) {
        throw new StorageError('VERSION_CONFLICT', '订阅源已变化，拒绝旧任务写入');
      }
      const oldList =
        fresh.listVersion > 0
          ? tx.sources.getSourceListVersion(current.id, fresh.listVersion)
          : null;
      try {
        tx.sources.recordFetchFailure({
          sourceId: current.id,
          expectedListVersion: fresh.listVersion,
          attemptAt,
          error: failure,
        });
      } catch (error) {
        if (!isStorageWriteFailure(error)) throw error;
      }
      const sourceAfter = tx.sources.getSource(current.id) ?? fresh;
      const cacheAvailable = oldList !== null;
      const cachedNodeCount = oldList?.nodes.length ?? 0;
      const result: SourceOperationResult = {
        operation: 'change_link',
        sourceId: current.id,
        source: sourceAfter,
        previousSource: fresh,
        versionChange: buildVersionChange({
          sourceId: current.id,
          previousListVersion: fresh.listVersion,
          nextListVersion: fresh.listVersion,
          removedNodeKeys: [],
          addedNodeKeys: [],
          withdrawal: null,
        }),
        affectedSingleNodeCount: 0,
        revokedSingleNodeLinkIds: [],
        requiresRegeneration: false,
        requiresReprobe: false,
        cacheAvailable,
        cachedNodeCount,
        usingCache: sourceAfter.fetchStatus.usingCache,
        fetched: false,
        failure,
        detection: null,
        detectionError: null,
        message: `换链失败，未切换，${cacheAvailable ? '已保留原链接和缓存' : '已保留原链接'}：${failure.message}`,
      };
      if (hook) hook(tx, this.contextOf(result));
      return result;
    });
  }

  private handleRefreshFailure(input: {
    current: SourceRecord;
    failure: SourceFailureInfo;
    attemptAt: string;
    hook: SourceTransactionHook | undefined;
  }): SourceOperationResult {
    const { current, failure, attemptAt, hook } = input;
    return this.storage.transaction((tx) => {
      const fresh = requireSourceIn(tx, current.id);
      if (!fresh.enabled) {
        throw new StorageError('SOURCE_DISABLED', '订阅源已停用，拒收拉取结果');
      }
      if (fresh.listVersion !== current.listVersion || fresh.url !== current.url) {
        throw new StorageError('VERSION_CONFLICT', '订阅源已变化，拒绝旧任务写入');
      }
      try {
        tx.sources.recordFetchFailure({
          sourceId: current.id,
          expectedListVersion: fresh.listVersion,
          attemptAt,
          error: failure,
        });
      } catch (error) {
        if (!isStorageWriteFailure(error)) throw error;
      }
      const cachedList =
        fresh.listVersion > 0
          ? tx.sources.getSourceListVersion(current.id, fresh.listVersion)
          : null;
      const sourceAfter = tx.sources.getSource(current.id) ?? fresh;
      const result = this.buildRefreshFailureResult({
        current: fresh,
        sourceAfter,
        cachedList,
        failure,
        requestedAt: attemptAt,
      });
      if (hook) hook(tx, this.contextOf(result));
      return result;
    });
  }

  private buildRefreshFailureResult(input: {
    current: SourceRecord;
    sourceAfter: SourceRecord;
    cachedList: StoredSourceList | null;
    failure: SourceFailureInfo;
    requestedAt: string;
  }): SourceOperationResult {
    const { current, sourceAfter, cachedList, failure, requestedAt } = input;
    const cacheAvailable = cachedList !== null;
    const cachedNodeCount = cachedList?.nodes.length ?? 0;
    const detection = cacheAvailable
      ? makeDetectionRequest({
          sourceId: current.id,
          reason: 'source_refresh_failed',
          listVersion: current.listVersion,
          nodeCount: cachedNodeCount,
          useCachedListAsIs: true,
          requestedAt,
        })
      : null;
    const message = cacheAvailable
      ? `拉取失败，正在使用缓存复测（${cachedNodeCount} 个节点）：${failure.message}`
      : `拉取失败，暂无可用缓存，已跳过该来源：${failure.message}`;
    return {
      operation: 'refresh',
      sourceId: current.id,
      source: sourceAfter,
      previousSource: current,
      versionChange: buildVersionChange({
        sourceId: current.id,
        previousListVersion: current.listVersion,
        nextListVersion: current.listVersion,
        removedNodeKeys: [],
        addedNodeKeys: [],
        withdrawal: null,
      }),
      affectedSingleNodeCount: 0,
      revokedSingleNodeLinkIds: [],
      requiresRegeneration: false,
      requiresReprobe: cacheAvailable,
      cacheAvailable,
      cachedNodeCount,
      usingCache: sourceAfter.fetchStatus.usingCache,
      fetched: false,
      failure,
      detection,
      detectionError: null,
      message,
    };
  }

  private requireSource(sourceId: SourceId): SourceRecord {
    return requireSourceIn(this.storage, sourceId);
  }

  private async fetchNodes(sourceId: SourceId, url: string): Promise<FetchNodesOutcome> {
    let result;
    try {
      result = await this.fetcher(url);
    } catch {
      return {
        ok: false,
        failure: { code: 'network_error', message: '拉取订阅时网络连接失败' },
      };
    }
    if (!result.ok) {
      return { ok: false, failure: mapSubscriptionFailure(result.error) };
    }
    try {
      return { ok: true, nodes: buildRawNodes(sourceId, result.value as ParsedSubscription) };
    } catch (error) {
      return { ok: false, failure: failureFromListBuild(error) };
    }
  }

  private nowIso(): string {
    return normalizeClockValue(this.clock());
  }

  private contextOf(result: SourceOperationResult): SourceTransactionContext {
    return {
      result,
      previousSource: result.previousSource,
      source: result.source,
      versionChange: result.versionChange,
      revokedSingleNodeLinkIds: result.revokedSingleNodeLinkIds,
    };
  }

  private async dispatchDetection(result: SourceOperationResult): Promise<void> {
    if (result.detection === null || !this.detectionHandler) return;
    try {
      await this.detectionHandler(result.detection);
    } catch {
      result.detectionError = '触发检测任务失败';
    }
  }
}
