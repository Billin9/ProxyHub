import type {
  CarryOverReason,
  NodeKey,
  NodeRef,
  NonSelectedReason,
  PublishedNode,
  PublishedNodeOrigin,
  PublishedRegion,
  RankingEligibility,
  SourceId,
} from '@proxyhub/contracts';
import {
  determineWebState,
  effectiveLatencyMs,
  observedEgressIp,
  observedRegionCode,
  rankRound,
  type NodeCompatibility,
  type RankingCandidateInput,
  type WebState,
} from '../ranking/index.ts';
import type {
  PublishCandidateOutcome,
  StoredProbeRecord,
} from '../storage/index.ts';

/** 单条探测记录在发布判定中的归类与最终原因。 */
export interface ProbeClassification {
  kind: 'passed' | 'rejected' | 'unknown';
  outcome: PublishCandidateOutcome;
  /** 写回 probe_records 的最终原因；undefined 表示不修改。 */
  nonSelectedReason: NonSelectedReason | null | undefined;
}

export function compatibilityFromEligibility(
  eligibility: RankingEligibility,
): NodeCompatibility {
  if (eligibility.state === 'ineligible' && eligibility.reason === 'protocol_incompatible') {
    return { clash: 'incompatible', qx: 'incompatible' };
  }
  if (eligibility.state === 'unconfirmed' && eligibility.reason === 'conversion_error') {
    return { clash: 'conversion_error', qx: 'conversion_error' };
  }
  return { clash: 'compatible', qx: 'compatible' };
}

/**
 * 按设计方案与发布回退规则归类单个探测记录：
 * - passed：排名资格通过（网页可访问、出口一致可核实、地区已知、延迟有效且双格式兼容）；
 * - rejected：明确落选（静态协议不兼容、延迟超过阈值或网页明确访问受限）；
 * - unknown：暂时无法确认（网页未知、出口/地区/延迟无法确认、转换异常或未探测）。
 * 静态不兼容的判定顺序与排名模块一致，优先于网页判定。
 */
export function classifyProbe(probe: StoredProbeRecord): ProbeClassification {
  const { eligibility, web } = probe;
  if (eligibility.state === 'ineligible') {
    return {
      kind: 'rejected',
      outcome: eligibility.reason,
      nonSelectedReason: eligibility.reason,
    };
  }
  if (eligibility.state === 'unconfirmed' && eligibility.reason === 'conversion_error') {
    return {
      kind: 'unknown',
      outcome: 'conversion_error',
      nonSelectedReason: 'web_unknown',
    };
  }
  if (web !== null && web.kind === 'restricted') {
    return {
      kind: 'rejected',
      outcome: 'web_restricted',
      nonSelectedReason: 'web_restricted',
    };
  }
  if (eligibility.state === 'eligible') {
    return { kind: 'passed', outcome: 'published', nonSelectedReason: null };
  }
  if (web === null) {
    if (eligibility.reason === 'latency_failed') {
      return { kind: 'unknown', outcome: 'latency_failed', nonSelectedReason: 'latency_failed' };
    }
    // 与排名模块一致：兼容节点未完成网页探测时归为暂时无法确认。
    return { kind: 'unknown', outcome: 'web_unknown', nonSelectedReason: 'web_unknown' };
  }
  if (web.kind === 'unknown') {
    return { kind: 'unknown', outcome: 'web_unknown', nonSelectedReason: 'web_unknown' };
  }
  // web.kind === 'accessible' 且排名资格无法确认。
  if (eligibility.state === 'unconfirmed') {
    switch (eligibility.reason) {
      case 'egress_unverifiable':
        return {
          kind: 'unknown',
          outcome: 'egress_unverifiable',
          nonSelectedReason: 'egress_unverifiable',
        };
      case 'egress_changed':
        return {
          kind: 'unknown',
          outcome: 'egress_changed',
          nonSelectedReason: 'egress_changed',
        };
      case 'region_unknown':
        return {
          kind: 'unknown',
          outcome: 'region_unknown',
          nonSelectedReason: 'region_unknown',
        };
      case 'latency_failed':
        return {
          kind: 'unknown',
          outcome: 'latency_failed',
          nonSelectedReason: 'latency_failed',
        };
      default:
        break;
    }
  }
  return { kind: 'unknown', outcome: 'web_unknown', nonSelectedReason: 'web_unknown' };
}

export function probeWebState(probe: StoredProbeRecord): WebState {
  return determineWebState({
    web: probe.web,
    compatibility: compatibilityFromEligibility(probe.eligibility),
  });
}

/** 发布判定中参与全局去重与排名的合格记录（本轮通过或沿用旧结果）。 */
export interface EligibleCandidateRecord {
  node: NodeRef;
  /** 原始节点名（未补同名后缀）。 */
  rawName: string;
  egressIp: string;
  regionCode: string;
  latencyMs: number;
  confirmedAt: string;
  origin: PublishedNodeOrigin;
  /** 沿用旧结果的原因；current_round 为 null。 */
  carryReason: CarryOverReason | null;
}

export interface RankedCandidateEvaluation {
  candidate: EligibleCandidateRecord;
  ranked: boolean;
  rank: number | null;
  /** 未进入完整排名的原因；进入排名为 null。 */
  reason: string | null;
}

export interface RankedCandidates {
  regions: PublishedRegion[];
  evaluations: RankedCandidateEvaluation[];
}

export function nodeIdentityKey(sourceId: SourceId, nodeKey: NodeKey): string {
  return `${sourceId}\u0000${nodeKey}`;
}

/**
 * 使用 PH07 排名模块对候选执行全局出口去重、按出口地区分组与稳定排序。
 * 仅传入已合格记录，因此去重后未胜出的合格记录原因为 duplicate_egress。
 */
export function rankCandidates(records: readonly EligibleCandidateRecord[]): RankedCandidates {
  const byNodeRef = new Map<string, EligibleCandidateRecord>();
  const inputs: RankingCandidateInput[] = [];
  for (const record of records) {
    const key = `${record.node.sourceId}\u0000${record.node.listVersion}\u0000${record.node.nodeKey}`;
    if (byNodeRef.has(key)) continue;
    byNodeRef.set(key, record);
    const observedAt = record.confirmedAt;
    inputs.push({
      node: record.node,
      name: record.rawName,
      web: { kind: 'accessible', reason: null, observedAt },
      egress: {
        state: 'observed',
        beforeIp: record.egressIp,
        afterIp: record.egressIp,
        regionCode: record.regionCode,
      },
      latency: { state: 'measured', ms: record.latencyMs },
    });
  }
  const ranking = rankRound(inputs);
  const regions: PublishedRegion[] = [];
  for (const region of ranking.regions) {
    const nodes: PublishedNode[] = [];
    for (const rankedNode of region.nodes) {
      const key = `${rankedNode.node.sourceId}\u0000${rankedNode.node.listVersion}\u0000${rankedNode.node.nodeKey}`;
      const record = byNodeRef.get(key);
      if (record === undefined) {
        throw new Error('内部错误：排名节点缺少来源合格记录');
      }
      nodes.push({
        node: { ...rankedNode.node },
        name: rankedNode.name,
        egressIp: rankedNode.egressIp,
        regionCode: rankedNode.regionCode,
        latencyMs: rankedNode.latencyMs,
        origin: record.origin,
        confirmedAt: record.confirmedAt,
      });
    }
    if (nodes.length > 0) regions.push({ regionCode: region.regionCode, nodes });
  }
  const evaluations: RankedCandidateEvaluation[] = ranking.candidates.map((evaluation, index) => {
    const key = `${evaluation.node.sourceId}\u0000${evaluation.node.listVersion}\u0000${evaluation.node.nodeKey}`;
    const candidate = byNodeRef.get(key);
    if (candidate === undefined) {
      throw new Error(`内部错误：排名候选 ${index} 缺少来源记录`);
    }
    return {
      candidate,
      ranked: evaluation.ranked,
      rank: evaluation.rank,
      reason: evaluation.reason,
    };
  });
  return { regions, evaluations };
}

export interface ProbeStatsCounts {
  checkedCount: number;
  webAccessibleCount: number;
  webRestrictedCount: number;
  webUnknownCount: number;
}

/** 本轮实际探测统计；按排名模块的网页状态口径归类（静态不兼容不混入受限/未知）。 */
export function computeProbeStats(probes: readonly StoredProbeRecord[]): ProbeStatsCounts {
  let webAccessibleCount = 0;
  let webRestrictedCount = 0;
  let webUnknownCount = 0;
  for (const probe of probes) {
    const state = probeWebState(probe);
    if (state === 'accessible') webAccessibleCount += 1;
    else if (state === 'restricted') webRestrictedCount += 1;
    else if (state === 'unknown') webUnknownCount += 1;
  }
  return {
    checkedCount: probes.length,
    webAccessibleCount,
    webRestrictedCount,
    webUnknownCount,
  };
}

/** 从本轮探测记录提取发布候选的合格字段；仅用于 eligibility === eligible 的记录。 */
export function eligibleCandidateFromProbe(
  probe: StoredProbeRecord,
  origin: PublishedNodeOrigin,
): EligibleCandidateRecord {
  const egressIp = observedEgressIp(probe.egress);
  const regionCode = observedRegionCode(probe.egress);
  const latencyMs = effectiveLatencyMs(probe.latency);
  if (probe.eligibility.state !== 'eligible' || egressIp === null || regionCode === null || latencyMs === null) {
    throw new Error('内部错误：非合格探测记录不能作为发布候选');
  }
  return {
    node: { sourceId: probe.sourceId, nodeKey: probe.nodeKey, listVersion: probe.listVersion },
    rawName: probe.nodeName,
    egressIp,
    regionCode,
    latencyMs,
    confirmedAt: probeConfirmedAt(probe),
    origin,
    carryReason: null,
  };
}

export function probeConfirmedAt(probe: StoredProbeRecord): string {
  return probe.web?.observedAt ?? probe.observedAt;
}
