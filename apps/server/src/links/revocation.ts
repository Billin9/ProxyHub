import type { NodeKey, NodeRef, PublishBatch, RequestId, SourceId } from '@proxyhub/contracts';
import type { IssuedLinkRecord, ProxyHubStorage } from '../storage/index.ts';
import { LinkError, rethrowAsLinkError } from './errors.ts';
import { nodeIdentityKey } from './snapshot.ts';

export interface RevocationBaseInput {
  reason?: string;
  revokedAt?: string;
  requestId?: RequestId | null;
}

export interface RevokeShadowrocketNodesInput extends RevocationBaseInput {
  /** 失去资格的节点（来源 + 连接参数摘要）。 */
  nodes: readonly Pick<NodeRef, 'sourceId' | 'nodeKey'>[];
}

export interface RevokeShadowrocketSourceInput extends RevocationBaseInput {
  sourceId: SourceId;
}

export interface ReconcileShadowrocketLinksInput extends RevocationBaseInput {
  /** 本次资格变更后仍有资格的全部节点（完整排名，含沿用项；不按首页上限截断）。 */
  eligibleNodes: readonly Pick<NodeRef, 'sourceId' | 'nodeKey'>[];
}

function assertInWriteTransaction(tx: ProxyHubStorage): void {
  if (!tx.isInTransaction()) {
    throw new LinkError(
      'STATE_CONFLICT',
      '链接联动撤销必须在 storage.transaction 的写事务内执行',
    );
  }
}

function normalizeRevocationInput(input: RevocationBaseInput): {
  reason: string;
  revokedAt: string | undefined;
  requestId: RequestId | null;
} {
  const reason = input.reason ?? 'eligibility_changed';
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    throw new LinkError('INVALID_REQUEST', '撤销原因不能为空');
  }
  const requestId = input.requestId ?? null;
  if (requestId !== null && (typeof requestId !== 'string' || requestId.trim().length === 0)) {
    throw new LinkError('INVALID_REQUEST', '请求标识无效');
  }
  return { reason, revokedAt: input.revokedAt, requestId };
}

function normalizeNodeList(
  nodes: readonly Pick<NodeRef, 'sourceId' | 'nodeKey'>[],
): Array<{ sourceId: SourceId; nodeKey: NodeKey }> {
  if (!Array.isArray(nodes)) {
    throw new LinkError('INVALID_REQUEST', '节点列表格式无效');
  }
  const result: Array<{ sourceId: SourceId; nodeKey: NodeKey }> = [];
  for (const item of nodes) {
    if (
      item === null ||
      typeof item !== 'object' ||
      typeof item.sourceId !== 'string' ||
      item.sourceId.length === 0 ||
      typeof item.nodeKey !== 'string' ||
      item.nodeKey.length === 0
    ) {
      throw new LinkError('INVALID_REQUEST', '节点引用格式无效');
    }
    result.push({ sourceId: item.sourceId, nodeKey: item.nodeKey });
  }
  return result;
}

function revokeLinks(tx: ProxyHubStorage, links: readonly IssuedLinkRecord[], base: RevocationBaseInput): IssuedLinkRecord[] {
  const normalized = normalizeRevocationInput(base);
  const revoked: IssuedLinkRecord[] = [];
  for (const link of links) {
    const result = tx.links.revokeIssuedLink({
      id: link.id,
      revokedAt: normalized.revokedAt,
      reason: normalized.reason,
      requestId: normalized.requestId,
    });
    if (result.link.revokedAt !== null && !revoked.some((item) => item.id === result.link.id)) {
      revoked.push(result.link);
    }
  }
  return revoked;
}

/**
 * 在调用方写事务内撤销指定节点的 Shadowrocket 单节点链接。
 * 仅匹配 `shadowrocket_node` 记录，不影响快捷地址、完整配置与专属节点地址；其他节点的链接保持不变。
 */
export function revokeShadowrocketLinksForNodes(
  tx: ProxyHubStorage,
  input: RevokeShadowrocketNodesInput,
): IssuedLinkRecord[] {
  assertInWriteTransaction(tx);
  const targets = normalizeNodeList(input.nodes);
  const targetSet = new Set(targets.map((node) => nodeIdentityKey(node.sourceId, node.nodeKey)));
  try {
    const active = tx.links.listIssuedLinks({ kind: 'shadowrocket_node' });
    const matched = active.filter(
      (link) =>
        link.sourceId !== null &&
        link.nodeKey !== null &&
        targetSet.has(nodeIdentityKey(link.sourceId, link.nodeKey)),
    );
    return revokeLinks(tx, matched, input);
  } catch (error) {
    rethrowAsLinkError(error);
  }
}

/** 在调用方写事务内撤销指定来源绑定的全部 Shadowrocket 单节点链接（停用、换链、删除来源时使用）。 */
export function revokeShadowrocketLinksForSource(
  tx: ProxyHubStorage,
  input: RevokeShadowrocketSourceInput,
): IssuedLinkRecord[] {
  assertInWriteTransaction(tx);
  if (typeof input.sourceId !== 'string' || input.sourceId.length === 0) {
    throw new LinkError('INVALID_REQUEST', '来源标识无效');
  }
  try {
    const active = tx.links.listIssuedLinks({
      kind: 'shadowrocket_node',
      sourceId: input.sourceId,
    });
    return revokeLinks(tx, active, input);
  } catch (error) {
    rethrowAsLinkError(error);
  }
}

/**
 * 与资格变更同步撤销：调用方在同一写事务内提交发布/来源变更后，传入变更后仍有资格的完整节点集合；
 * 所有不再具有资格的 Shadowrocket 单节点链接被同步撤销（保留失效记录与令牌撤销记录），
 * 再次入选时必须重新生成新地址，旧地址不会复活。被撤销的链接不会因重复调用恢复。
 */
export function reconcileShadowrocketLinksWithEligibility(
  tx: ProxyHubStorage,
  input: ReconcileShadowrocketLinksInput,
): IssuedLinkRecord[] {
  assertInWriteTransaction(tx);
  const eligible = normalizeNodeList(input.eligibleNodes);
  const eligibleSet = new Set(eligible.map((node) => nodeIdentityKey(node.sourceId, node.nodeKey)));
  try {
    const active = tx.links.listIssuedLinks({ kind: 'shadowrocket_node' });
    const losing = active.filter(
      (link) =>
        link.sourceId === null ||
        link.nodeKey === null ||
        !eligibleSet.has(nodeIdentityKey(link.sourceId, link.nodeKey)),
    );
    return revokeLinks(tx, losing, input);
  } catch (error) {
    rethrowAsLinkError(error);
  }
}

/** 从发布批次提取仍有资格的完整节点引用集合（供 PH20 发布事务传入 reconcile 接口）。 */
export function collectEligibleNodesFromBatch(
  activeBatch: PublishBatch | null,
): Array<{ sourceId: SourceId; nodeKey: NodeKey }> {
  if (activeBatch === null) return [];
  const nodes: Array<{ sourceId: SourceId; nodeKey: NodeKey }> = [];
  for (const region of activeBatch.regions) {
    for (const node of region.nodes) {
      nodes.push({ sourceId: node.node.sourceId, nodeKey: node.node.nodeKey });
    }
  }
  return nodes;
}
