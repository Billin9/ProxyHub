import type { PublishBatch, SuspensionInfo } from '@proxyhub/contracts';
import type {
  ConfigSubscriptionRecord,
  DistributionSnapshot,
  IssuedLinkRecord,
  ProxyHubStorage,
  RawNode,
  SourceRecord,
} from '../storage/index.ts';
import type { PublishedNode } from '../storage/index.ts';

export interface SnapshotNode {
  published: PublishedNode;
  /** 该节点在完整排名地区内的名次（从 1 开始）；不按首页上限截断。 */
  rank: number;
  source: SourceRecord;
}

export interface DistributionView {
  distribution: DistributionSnapshot;
  activeBatch: PublishBatch | null;
  suspension: SuspensionInfo | null;
  sourceById: Map<string, SourceRecord>;
  configById: Map<string, ConfigSubscriptionRecord>;
  /** 当前活动批次中出现的全部来源 ID（含已停用/缺失来源），用于判断暂停分发范围。 */
  batchSourceIds: Set<string>;
  /** 当前仍有资格分发的完整排名节点（来源启用且仍在当前清单中，不按首页上限截断）。 */
  eligibleNodes: SnapshotNode[];
  nodeByKey: Map<string, SnapshotNode>;
  findRawNode(sourceId: string, nodeKey: string): RawNode | null;
}

export function nodeIdentityKey(sourceId: string, nodeKey: string): string {
  return `${sourceId}\u0000${nodeKey}`;
}

/**
 * 在现有读/写事务内一次性构建分发视图：
 * 批量读取来源、配置与活动批次，只在来源清单版本与已发布版本不一致时读取当前清单核对节点是否仍在清单中。
 * 不读取首页偏好，因此结果与首页显示数量无关。
 */
export function buildDistributionView(tx: ProxyHubStorage): DistributionView {
  const distribution = tx.publishing.getDistribution();
  const activeBatch = distribution.status.activeBatch;
  const suspension = distribution.status.suspension;

  const sourceById = new Map<string, SourceRecord>();
  for (const source of tx.sources.listSources()) sourceById.set(source.id, source);

  const configById = new Map<string, ConfigSubscriptionRecord>();
  for (const config of tx.configs.listConfigSubscriptions({ includeDeleted: true })) {
    configById.set(config.id, config);
  }

  const listCache = new Map<string, Map<string, RawNode> | null>();
  const loadRawMap = (sourceId: string): Map<string, RawNode> | null => {
    if (listCache.has(sourceId)) return listCache.get(sourceId) ?? null;
    let map: Map<string, RawNode> | null = null;
    try {
      const list = tx.sources.getSourceList(sourceId);
      if (list !== null) {
        map = new Map<string, RawNode>();
        for (const node of list.nodes) map.set(node.nodeKey, node);
      }
    } catch {
      // 清单文件缺失或损坏时按不可核实处理（停止分发该节点），不回显敏感内容。
      map = null;
    }
    listCache.set(sourceId, map);
    return map;
  };

  const batchSourceIds = new Set<string>();
  const eligibleNodes: SnapshotNode[] = [];
  const nodeByKey = new Map<string, SnapshotNode>();

  if (activeBatch !== null) {
    for (const region of activeBatch.regions) {
      region.nodes.forEach((published, index) => {
        batchSourceIds.add(published.node.sourceId);
        const source = sourceById.get(published.node.sourceId);
        if (!source || !source.enabled) return;

        if (published.node.listVersion !== source.listVersion) {
          const rawMap = loadRawMap(source.id);
          if (rawMap === null || !rawMap.has(published.node.nodeKey)) return;
        }

        const entry: SnapshotNode = { published, rank: index + 1, source };
        eligibleNodes.push(entry);
        const key = nodeIdentityKey(published.node.sourceId, published.node.nodeKey);
        if (!nodeByKey.has(key)) nodeByKey.set(key, entry);
      });
    }
  }

  return {
    distribution,
    activeBatch,
    suspension,
    sourceById,
    configById,
    batchSourceIds,
    eligibleNodes,
    nodeByKey,
    findRawNode(sourceId: string, nodeKey: string): RawNode | null {
      const map = loadRawMap(sourceId);
      return map?.get(nodeKey) ?? null;
    },
  };
}

/**
 * 判断暂停分发是否阻断该链接：
 * - `all`：阻断全部；
 * - `resources`：匹配链接自身 ID 或其所属配置订阅 ID；
 * - `sources`：小火箭链接匹配其来源；聚合类链接（快捷/完整配置/专属节点）在活动批次含受影响来源节点时阻断。
 */
export function suspensionBlocksLink(view: DistributionView, link: IssuedLinkRecord): boolean {
  const suspension = view.suspension;
  if (suspension === null) return false;
  const scope = suspension.scope;
  if (scope.kind === 'all') return true;
  if (scope.kind === 'resources') {
    if (scope.resourceIds.includes(link.id)) return true;
    if (link.configSubscriptionId !== null && scope.resourceIds.includes(link.configSubscriptionId)) {
      return true;
    }
    return false;
  }
  const suspendedSources = new Set(scope.sourceIds);
  if (link.kind === 'shadowrocket_node') {
    return link.sourceId !== null && suspendedSources.has(link.sourceId);
  }
  for (const sourceId of suspendedSources) {
    if (view.batchSourceIds.has(sourceId)) return true;
  }
  return false;
}
