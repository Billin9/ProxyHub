import type { PublishBatchId, SourceId, TaskId } from './ids.ts';
import { isValidRegionLimit, type RegionLimit } from './limits.ts';
import type { NodeRef } from './source.ts';
import type { TaskScope } from './task.ts';

/**
 * 一轮检测结束后的发布决定，对应设计方案「发布与回退」表：
 * - in_progress：正在检测，继续使用仍有效的上一版，不生成新批次。
 * - interrupted：整轮超时、取消或内核异常退出，不发布本轮部分新结果。
 * - all_unknown：本次范围内全部无法确认，保留仍有资格的旧结果并显示旧时间和原因。
 * - published_new：至少一条通过且任务正常结束，本次范围内只发布新通过完整排名。
 * - all_rejected：全部明确落选，清空本次范围分发结果并保留原始清单。
 * - pruned_and_carried：没有通过项，只有明确落选和无法确认，剔除明确落选项、其余沿用旧时间。
 */
export type PublishDecision =
  | 'in_progress'
  | 'interrupted'
  | 'all_unknown'
  | 'published_new'
  | 'all_rejected'
  | 'pruned_and_carried';

export type PublishBatchDecision = Exclude<PublishDecision, 'in_progress'>;

/** current_round=本轮确认通过；carried_over=上次通过（沿用旧结果）。 */
export type PublishedNodeOrigin = 'current_round' | 'carried_over';

/** 沿用旧版的原因。 */
export type CarryOverReason = 'all_unknown' | 'interrupted' | 'pruned_mixed' | 'out_of_scope';

export interface PublishedNode {
  node: NodeRef;
  name: string;
  egressIp: string;
  /** 出口 GeoIP 地区代码（ISO 3166-1 alpha-2 小写，如 jp），只用于分组。 */
  regionCode: string;
  /** Mihomo 延迟，单位毫秒；排名按此升序，同延迟按 node.nodeKey 稳定排序。 */
  latencyMs: number;
  origin: PublishedNodeOrigin;
  /** ISO 8601 UTC：current_round 为本轮确认时间，carried_over 为原确认时间（界面显示「上次通过」）。 */
  confirmedAt: string;
}

/** 一个地区的完整合格排名，未按上限截断。 */
export interface PublishedRegion {
  regionCode: string;
  nodes: PublishedNode[];
}

export interface CarryOverSummary {
  count: number;
  sourceIds: SourceId[];
  earliestConfirmedAt: string;
  reasons: CarryOverReason[];
}

export interface RoundStats {
  /** 本轮实际检测的节点数；单源任务只统计该源，不与分发总数混算。 */
  checkedCount: number;
  webAccessibleCount: number;
  webRestrictedCount: number;
  webUnknownCount: number;
  /** 全局出口去重后的合格出口总数（完整排名节点数）。 */
  rankedNodeCount: number;
  regionCount: number;
}

/** 发布批次：一次任务结束后形成的分发快照。 */
export interface PublishBatch {
  id: PublishBatchId;
  taskId: TaskId;
  /** 本次实际执行范围。 */
  scope: TaskScope;
  decision: PublishBatchDecision;
  /** 本轮结果生成时间，ISO 8601 UTC。 */
  generatedAt: string;
  /**
   * 本轮产生新的成功发布（published_new / all_rejected）的时间；
   * 沿用旧版或中断时为 null，保留原发布时间。
   */
  publishedAt: string | null;
  stats: RoundStats;
  regions: PublishedRegion[];
  carryOver: CarryOverSummary | null;
}

/**
 * 分发状态（界面状态模型）：
 * - unpublished：从未成功发布过结果；不显示可用订阅复制提示。
 * - published：已发布，至少一个节点为本轮确认通过（可能同时含范围外沿用节点）。
 * - published_empty：已发布空结果，批次存在但没有任何合格出口。
 * - carried_over：沿用旧版，有节点但全部为上次通过，无本轮确认节点。
 * - suspended：暂停分发，无法确保失效项已撤下；优先显示范围和原因，不推荐复制受影响链接。
 */
export type DistributionState =
  | 'unpublished'
  | 'published'
  | 'published_empty'
  | 'carried_over'
  | 'suspended';

export type SuspensionScope =
  | { kind: 'all' }
  | { kind: 'sources'; sourceIds: SourceId[] }
  | { kind: 'resources'; resourceIds: string[] };

export type SuspensionReason = 'revocation_unverified' | 'state_unverified';

export interface SuspensionInfo {
  scope: SuspensionScope;
  reason: SuspensionReason;
  /** 面向用户的中文原因说明。 */
  message: string;
  since: string;
}

export interface DistributionStatus {
  state: DistributionState;
  activeBatch: PublishBatch | null;
  /** 最近一次成功发布（含空结果）时间；未发布为 null；沿用旧版或中断时保持旧值。 */
  publishedAt: string | null;
  suspension: SuspensionInfo | null;
  /** 正在检测的任务；检测期间仍分发 activeBatch（若存在）。 */
  runningTaskId: TaskId | null;
}

export function countRankedNodes(regions: readonly PublishedRegion[]): number {
  return regions.reduce((total, region) => total + region.nodes.length, 0);
}

export function hasCurrentRoundNodes(batch: PublishBatch): boolean {
  return batch.regions.some((region) =>
    region.nodes.some((node) => node.origin === 'current_round'),
  );
}

/** 由批次与暂停信息推导分发状态；暂停分发优先级最高。 */
export function deriveDistributionState(
  input: Pick<DistributionStatus, 'activeBatch' | 'suspension'>,
): DistributionState {
  if (input.suspension !== null) return 'suspended';
  if (input.activeBatch === null) return 'unpublished';
  if (countRankedNodes(input.activeBatch.regions) === 0) return 'published_empty';
  return hasCurrentRoundNodes(input.activeBatch) ? 'published' : 'carried_over';
}

/**
 * 从同一版完整排名按上限取各地区前 N 个不同出口：
 * 合格出口少于 N 时全部返回，零个时不补位；不修改入参。
 */
export function selectRegionsForLimit(
  regions: readonly PublishedRegion[],
  limit: RegionLimit,
): PublishedRegion[] {
  if (!isValidRegionLimit(limit)) {
    throw new RangeError('每地区上限必须为正整数且可被安全表示');
  }
  return regions.map((region) => ({
    regionCode: region.regionCode,
    nodes: region.nodes.slice(0, limit),
  }));
}
