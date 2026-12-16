import type {
  IssuedLinkId,
  NodeKey,
  NodeRef,
  PublishedNode,
  SourceId,
  SourceListVersion,
} from '@proxyhub/contracts';
import type { IssuedLinkRecord, RawNode, SourceRecord } from '../storage/index.ts';
import { diffNodeKeys } from './convert.ts';
import type {
  SourceImpactPreview,
  SourceListVersionChange,
  SourcePreviewAction,
  SourceWithdrawalReason,
  SourceWithdrawalScope,
} from './types.ts';

export interface BuildWithdrawalInput {
  sourceId: SourceId;
  reason: SourceWithdrawalReason;
  previousListVersion: SourceListVersion;
  nodeKeys: readonly NodeKey[];
  allNodes: boolean;
}

export function buildWithdrawal(input: BuildWithdrawalInput): SourceWithdrawalScope {
  const nodeRefs: NodeRef[] = input.nodeKeys.map((nodeKey) => ({
    sourceId: input.sourceId,
    nodeKey,
    listVersion: input.previousListVersion,
  }));
  return {
    sourceId: input.sourceId,
    reason: input.reason,
    previousListVersion: input.previousListVersion,
    nodeKeys: [...input.nodeKeys],
    allNodes: input.allNodes,
    nodeRefs,
  };
}

export function buildVersionChange(input: {
  sourceId: SourceId;
  previousListVersion: SourceListVersion;
  nextListVersion: SourceListVersion | null;
  removedNodeKeys: readonly NodeKey[];
  addedNodeKeys: readonly NodeKey[];
  withdrawal: SourceWithdrawalScope | null;
}): SourceListVersionChange {
  return {
    sourceId: input.sourceId,
    previousListVersion: input.previousListVersion,
    nextListVersion: input.nextListVersion,
    changed: input.nextListVersion !== input.previousListVersion,
    removedNodeKeys: [...input.removedNodeKeys],
    addedNodeKeys: [...input.addedNodeKeys],
    withdrawal: input.withdrawal,
  };
}

interface ImpactInputs {
  source: SourceRecord;
  currentNodes: readonly RawNode[];
  activeLinks: readonly IssuedLinkRecord[];
  publishedNodes: readonly PublishedNode[];
  action: SourcePreviewAction;
  /** 仅 action=change_link 使用；提供时精确计算，省略时保守估计。 */
  nextNodeKeys?: readonly NodeKey[];
  /** 仅用于“链接未变化”等特殊预览覆盖目标版本。 */
  nextListVersionOverride?: SourceListVersion | null;
}

function activeLinkIds(links: readonly IssuedLinkRecord[]): IssuedLinkId[] {
  return links.map((link) => link.id);
}

function disableMessage(
  name: string,
  nodeCount: number,
  linkCount: number,
  publishedCount: number,
): string {
  const linkPart =
    linkCount > 0
      ? `影响 ${linkCount} 个已发单节点链接，链接将失效，重新启用并复测通过后需要重新生成。`
      : '当前没有已发单节点链接。';
  return `停用「${name}」将停止检测和分发，撤下相关发布内容（当前已发布该来源 ${publishedCount} 个节点），保留 ${nodeCount} 个缓存节点；${linkPart}`;
}

function deleteMessage(
  name: string,
  nodeCount: number,
  linkCount: number,
  publishedCount: number,
): string {
  const linkPart =
    linkCount > 0
      ? `影响 ${linkCount} 个已发单节点链接，链接将失效并需要重新生成；`
      : '当前没有已发单节点链接；';
  return `删除「${name}」将清除该来源的 ${nodeCount} 个本地缓存节点并撤下相关发布内容（当前已发布 ${publishedCount} 个节点），${linkPart}其他来源不受影响。`;
}

function changeLinkExactMessage(
  name: string,
  currentVersion: SourceListVersion,
  nextVersion: SourceListVersion,
  removed: number,
  added: number,
  linkCount: number,
  affectedPublished: number,
): string {
  const linkPart =
    linkCount > 0
      ? `影响 ${linkCount} 个已发单节点链接，链接将失效并需要重新生成。`
      : '不影响当前已发单节点链接。';
  return `切换「${name}」的订阅链接将保存新清单（版本 ${currentVersion} → ${nextVersion}），移除 ${removed} 个节点、新增 ${added} 个节点，撤下已发布内容中受影响的 ${affectedPublished} 个节点；${linkPart}新清单验证失败时保留原链接与缓存。`;
}

function changeLinkConservativeMessage(
  name: string,
  linkCount: number,
  publishedCount: number,
): string {
  const linkPart =
    linkCount > 0
      ? `当前 ${linkCount} 个已发单节点链接中，仅连接参数仍在新清单的链接可继续使用，其余需要重新生成。`
      : '当前没有已发单节点链接。';
  return `切换「${name}」的订阅链接会先拉取并校验新清单，失败时保留原链接与缓存；${linkPart}当前已发布该来源 ${publishedCount} 个节点，新清单生效后撤下其中消失的节点。`;
}

/** 计算停用/删除/换链的影响预览；只读纯函数，供服务层与测试使用。 */
export function computeSourceImpactPreview(inputs: ImpactInputs): SourceImpactPreview {
  const { source, currentNodes, activeLinks, publishedNodes, action } = inputs;
  const currentKeys = currentNodes.map((node) => node.nodeKey);
  const currentListVersion = source.listVersion;
  const currentNodeCount = currentNodes.length;
  const publishedNodeCount = publishedNodes.length;

  if (action === 'disable') {
    const affectedLinks = [...activeLinks];
    if (!source.enabled) {
      return {
        sourceId: source.id,
        sourceName: source.name,
        action,
        exact: true,
        currentListVersion,
        currentNodeCount,
        nextListVersion: currentListVersion,
        removedNodeKeys: [],
        addedNodeKeys: [],
        affectedSingleNodeCount: 0,
        affectedSingleNodeLinkIds: [],
        publishedNodeCount,
        affectedPublishedNodeCount: 0,
        requiresRegeneration: false,
        message: `订阅源「${source.name}」已处于停用状态，缓存保留 ${currentNodeCount} 个节点。`,
      };
    }
    return {
      sourceId: source.id,
      sourceName: source.name,
      action,
      exact: true,
      currentListVersion,
      currentNodeCount,
      nextListVersion: currentListVersion,
      removedNodeKeys: currentKeys,
      addedNodeKeys: [],
      affectedSingleNodeCount: affectedLinks.length,
      affectedSingleNodeLinkIds: activeLinkIds(affectedLinks),
      publishedNodeCount,
      affectedPublishedNodeCount: publishedNodeCount,
      requiresRegeneration: affectedLinks.length > 0,
      message: disableMessage(source.name, currentNodeCount, affectedLinks.length, publishedNodeCount),
    };
  }

  if (action === 'delete') {
    const affectedLinks = [...activeLinks];
    return {
      sourceId: source.id,
      sourceName: source.name,
      action,
      exact: true,
      currentListVersion,
      currentNodeCount,
      nextListVersion: null,
      removedNodeKeys: currentKeys,
      addedNodeKeys: [],
      affectedSingleNodeCount: affectedLinks.length,
      affectedSingleNodeLinkIds: activeLinkIds(affectedLinks),
      publishedNodeCount,
      affectedPublishedNodeCount: publishedNodeCount,
      requiresRegeneration: affectedLinks.length > 0,
      message: deleteMessage(source.name, currentNodeCount, affectedLinks.length, publishedNodeCount),
    };
  }

  // action === 'change_link'
  if (inputs.nextNodeKeys !== undefined) {
    const nextKeys = [...inputs.nextNodeKeys];
    const nextKeySet = new Set(nextKeys);
    const { removed, added } = diffNodeKeys(currentKeys, nextKeys);
    const nextListVersion =
      inputs.nextListVersionOverride === undefined
        ? currentListVersion + 1
        : inputs.nextListVersionOverride;
    const affectedLinks = activeLinks.filter((link) => {
      if (link.nodeKey === null) return true;
      return !nextKeySet.has(link.nodeKey);
    });
    const affectedPublished = publishedNodes.filter((node) => !nextKeySet.has(node.node.nodeKey));
    return {
      sourceId: source.id,
      sourceName: source.name,
      action,
      exact: true,
      currentListVersion,
      currentNodeCount,
      nextListVersion,
      removedNodeKeys: removed,
      addedNodeKeys: added,
      affectedSingleNodeCount: affectedLinks.length,
      affectedSingleNodeLinkIds: activeLinkIds(affectedLinks),
      publishedNodeCount,
      affectedPublishedNodeCount: affectedPublished.length,
      requiresRegeneration: affectedLinks.length > 0,
      message: changeLinkExactMessage(
        source.name,
        currentListVersion,
        nextListVersion ?? currentListVersion + 1,
        removed.length,
        added.length,
        affectedLinks.length,
        affectedPublished.length,
      ),
    };
  }

  // 尚未取得新清单：保守估计所有已发单节点链接与已发布节点均可能受影响。
  const affectedLinks = [...activeLinks];
  return {
    sourceId: source.id,
    sourceName: source.name,
    action,
    exact: false,
    currentListVersion,
    currentNodeCount,
    nextListVersion: currentListVersion + 1,
    removedNodeKeys: [],
    addedNodeKeys: [],
    affectedSingleNodeCount: affectedLinks.length,
    affectedSingleNodeLinkIds: activeLinkIds(affectedLinks),
    publishedNodeCount,
    affectedPublishedNodeCount: publishedNodeCount,
    requiresRegeneration: affectedLinks.length > 0,
    message: changeLinkConservativeMessage(source.name, affectedLinks.length, publishedNodeCount),
  };
}
