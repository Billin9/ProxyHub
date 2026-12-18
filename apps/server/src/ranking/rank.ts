import {
  isValidRegionLimit,
  type EgressObservation,
  type LatencyObservation,
  type NodeRef,
  type NonSelectedReason,
  type RankingEligibility,
  type RegionLimit,
  type RoundStats,
  type WebVerdict,
} from '@proxyhub/contracts';
import {
  checkCompatibility,
  determineWebState,
  effectiveLatencyMs,
  evaluateRankingEligibility,
  normalizeEgressIp,
  observedEgressIp,
  observedRegionCode,
  type CompatibilityCheck,
} from './eligibility.ts';
import {
  COMPATIBLE_BOTH,
  REGION_LIMIT_ERROR_MESSAGE,
  UNKNOWN_REGION_BUCKET,
  type AccessibleBreakdown,
  type CandidateEvaluation,
  type CandidateSelectionOutcome,
  type FullOutcome,
  type NodeCompatibility,
  type OutcomeCounts,
  type RankedNode,
  type RankedRegion,
  type RankingCandidateInput,
  type RegionSelectionSummary,
  type RegionSummary,
  type RoundRanking,
  type RoundSelection,
  type RoundSummary,
  type WebState,
  type ZeroPassRegionSummary,
} from './types.ts';

const FULL_OUTCOMES: readonly FullOutcome[] = [
  'ranked',
  'web_restricted',
  'web_unknown',
  'protocol_incompatible',
  'egress_unverifiable',
  'egress_changed',
  'region_unknown',
  'latency_failed',
  'latency_over_threshold',
  'duplicate_egress',
];

const NON_SELECTED_REASONS: readonly NonSelectedReason[] = [
  'web_restricted',
  'web_unknown',
  'protocol_incompatible',
  'egress_unverifiable',
  'egress_changed',
  'region_unknown',
  'latency_failed',
  'latency_over_threshold',
  'duplicate_egress',
  'over_limit',
];

const WEB_KINDS: ReadonlySet<string> = new Set(['accessible', 'restricted', 'unknown']);
const EGRESS_STATES: ReadonlySet<string> = new Set(['observed', 'unverifiable', 'not_observed']);
const LATENCY_STATES: ReadonlySet<string> = new Set(['measured', 'failed', 'not_observed']);

/** 同一节点引用在本次运行内的稳定键（仅用于查找，不用于鉴权）。 */
export function nodeRefKey(node: NodeRef): string {
  return `${node.sourceId}\u0000${node.listVersion}\u0000${node.nodeKey}`;
}

function emptyOutcomeCounts(): OutcomeCounts {
  return {
    ranked: 0,
    web_restricted: 0,
    web_unknown: 0,
    protocol_incompatible: 0,
    egress_unverifiable: 0,
    egress_changed: 0,
    region_unknown: 0,
    latency_failed: 0,
    latency_over_threshold: 0,
    duplicate_egress: 0,
  };
}

function emptyNonSelectedCounts(): Record<NonSelectedReason, number> {
  return {
    web_restricted: 0,
    web_unknown: 0,
    protocol_incompatible: 0,
    egress_unverifiable: 0,
    egress_changed: 0,
    region_unknown: 0,
    latency_failed: 0,
    latency_over_threshold: 0,
    duplicate_egress: 0,
    over_limit: 0,
  };
}

function cloneNodeRef(node: NodeRef): NodeRef {
  return {
    sourceId: node.sourceId,
    nodeKey: node.nodeKey,
    listVersion: node.listVersion,
  };
}

function cloneWebVerdict(web: WebVerdict | null): WebVerdict | null {
  return web === null ? null : { ...web };
}

function cloneEgress(egress: EgressObservation): EgressObservation {
  if (egress.state === 'observed') {
    return {
      state: 'observed',
      beforeIp: typeof egress.beforeIp === 'string' ? egress.beforeIp : '',
      afterIp: typeof egress.afterIp === 'string' ? egress.afterIp : '',
      regionCode: typeof egress.regionCode === 'string' ? egress.regionCode : null,
    };
  }
  return { state: egress.state };
}

function cloneLatency(latency: LatencyObservation): LatencyObservation {
  if (latency.state === 'measured') {
    return { state: 'measured', ms: latency.ms };
  }
  return { state: latency.state };
}

function cloneCompatibility(compatibility?: NodeCompatibility): NodeCompatibility {
  const source = compatibility ?? COMPATIBLE_BOTH;
  return { clash: source.clash, qx: source.qx };
}

function validateCandidate(candidate: RankingCandidateInput, index: number): void {
  if (typeof candidate !== 'object' || candidate === null) {
    throw new TypeError(`第 ${index + 1} 条候选格式无效`);
  }
  const { node, name, web, egress, latency } = candidate;
  if (
    typeof node !== 'object' ||
    node === null ||
    typeof node.sourceId !== 'string' ||
    node.sourceId.length === 0 ||
    typeof node.nodeKey !== 'string' ||
    node.nodeKey.length === 0 ||
    !Number.isSafeInteger(node.listVersion) ||
    node.listVersion <= 0
  ) {
    throw new TypeError(`第 ${index + 1} 条候选的节点引用无效`);
  }
  if (typeof name !== 'string') {
    throw new TypeError(`第 ${index + 1} 条候选缺少节点名`);
  }
  if (web !== null) {
    if (
      typeof web !== 'object' ||
      web === null ||
      typeof web.kind !== 'string' ||
      !WEB_KINDS.has(web.kind)
    ) {
      throw new TypeError(`第 ${index + 1} 条候选的网页判定无效`);
    }
  }
  if (
    typeof egress !== 'object' ||
    egress === null ||
    typeof egress.state !== 'string' ||
    !EGRESS_STATES.has(egress.state)
  ) {
    throw new TypeError(`第 ${index + 1} 条候选的出口观测无效`);
  }
  if (
    typeof latency !== 'object' ||
    latency === null ||
    typeof latency.state !== 'string' ||
    !LATENCY_STATES.has(latency.state)
  ) {
    throw new TypeError(`第 ${index + 1} 条候选的延迟观测无效`);
  }
}

const NAME_SUFFIX_SEPARATOR = ' · ';
const MIN_SUFFIX_LENGTH = 4;

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compactNodeIdentity(node: NodeRef): string {
  const nodeKey = node.nodeKey.replace(/\s+/g, '');
  if (nodeKey.length > 0) return nodeKey;
  return node.sourceId.replace(/\s+/g, '');
}

/**
 * 同名节点补稳定短后缀：后缀取稳定节点标识末尾 4 位起，冲突时逐步加长；
 * 仅依赖节点本身（及同组内稳定排序），与输入顺序、排名先后无关。
 */
function resolveDisplayNames(candidates: readonly RankingCandidateInput[]): string[] {
  const names = candidates.map((candidate) => candidate.name);
  const groups = new Map<string, number[]>();
  for (let index = 0; index < candidates.length; index += 1) {
    const name = candidates[index]!.name;
    const existing = groups.get(name);
    if (existing) existing.push(index);
    else groups.set(name, [index]);
  }

  const usedNames = new Set(names);
  const collidingGroups = [...groups.entries()]
    .filter(([, indexes]) => indexes.length > 1)
    .sort(([a], [b]) => compareStrings(a, b));

  for (const [rawName, indexes] of collidingGroups) {
    const sorted = [...indexes].sort((a, b) => {
      const nodeA = candidates[a]!.node;
      const nodeB = candidates[b]!.node;
      return (
        compareStrings(nodeA.nodeKey, nodeB.nodeKey) ||
        compareStrings(nodeA.sourceId, nodeB.sourceId) ||
        nodeA.listVersion - nodeB.listVersion ||
        a - b
      );
    });
    const identities = sorted.map((index) => compactNodeIdentity(candidates[index]!.node));
    const maxLength = Math.max(MIN_SUFFIX_LENGTH, ...identities.map((value) => value.length));

    let suffixLength = Math.min(MIN_SUFFIX_LENGTH, maxLength);
    let suffixes = identities.map((identity) => identity.slice(-suffixLength));
    while (new Set(suffixes).size < sorted.length && suffixLength < maxLength) {
      suffixLength += 1;
      suffixes = identities.map((identity) => identity.slice(-suffixLength));
    }

    for (let i = 0; i < sorted.length; i += 1) {
      const index = sorted[i]!;
      const baseSuffix = suffixes[i]!;
      let suffix = baseSuffix;
      let candidateName = `${rawName}${NAME_SUFFIX_SEPARATOR}${suffix}`;
      let attempt = 1;
      while (usedNames.has(candidateName)) {
        attempt += 1;
        suffix = `${baseSuffix}-${attempt}`;
        candidateName = `${rawName}${NAME_SUFFIX_SEPARATOR}${suffix}`;
      }
      usedNames.add(candidateName);
      names[index] = candidateName;
    }
  }

  return names;
}

interface WorkingCandidate {
  index: number;
  node: NodeRef;
  rawName: string;
  name: string;
  web: WebVerdict | null;
  webState: WebState;
  compatibility: NodeCompatibility;
  compatibilityCheck: CompatibilityCheck;
  egress: EgressObservation;
  latency: LatencyObservation;
  eligibility: RankingEligibility | null;
  egressIp: string | null;
  egressKey: string | null;
  regionCode: string | null;
  latencyMs: number | null;
  outcome: FullOutcome | null;
  ranked: boolean;
  rank: number | null;
  duplicateOf: NodeRef | null;
}

function compareRankableNodes(a: WorkingCandidate, b: WorkingCandidate): number {
  const latencyA = a.latencyMs ?? Number.POSITIVE_INFINITY;
  const latencyB = b.latencyMs ?? Number.POSITIVE_INFINITY;
  if (latencyA !== latencyB) return latencyA - latencyB;
  return (
    compareStrings(a.node.nodeKey, b.node.nodeKey) ||
    compareStrings(a.node.sourceId, b.node.sourceId) ||
    a.node.listVersion - b.node.listVersion ||
    a.index - b.index
  );
}

function outcomeFromEligibility(eligibility: RankingEligibility): FullOutcome | null {
  if (eligibility.state === 'eligible') return null;
  if (eligibility.state === 'ineligible') return eligibility.reason;
  switch (eligibility.reason) {
    case 'egress_unverifiable':
      return 'egress_unverifiable';
    case 'egress_changed':
      return 'egress_changed';
    case 'region_unknown':
      return 'region_unknown';
    case 'latency_failed':
      return 'latency_failed';
    case 'conversion_error':
      // 契约的 NonSelectedReason 未单列转换异常；按设计方案「转换异常归为无法确认」计入 web_unknown。
      return 'web_unknown';
  }
}

function determineFullOutcome(
  input: RankingCandidateInput,
  web: WebVerdict | null,
  compatibilityCheck: CompatibilityCheck,
  eligibility: RankingEligibility | null,
): FullOutcome | null {
  if (compatibilityCheck.state === 'incompatible') return 'protocol_incompatible';
  if (compatibilityCheck.state === 'conversion_error') return 'web_unknown';
  if (web === null) return input.prefilterRejection ?? 'web_unknown';
  if (web.kind === 'restricted') return 'web_restricted';
  if (web.kind === 'unknown') return 'web_unknown';
  if (eligibility === null) {
    throw new Error(`节点 ${input.node.nodeKey} 网页可访问但未得到排名资格评估`);
  }
  return outcomeFromEligibility(eligibility);
}

/**
 * 对同一轮检测结果计算资格、全局按实际出口 IP 去重、按地区分组并保留完整排名。
 * 纯函数：不修改入参、不触发重新探测。
 */
export function rankRound(candidates: readonly RankingCandidateInput[]): RoundRanking {
  if (!Array.isArray(candidates)) {
    throw new TypeError('排名输入必须为候选数组');
  }
  candidates.forEach((input, index) => validateCandidate(input, index));
  const displayNames = resolveDisplayNames(candidates);
  const working: WorkingCandidate[] = candidates.map((input, index) => {
    const node = cloneNodeRef(input.node);
    const web = cloneWebVerdict(input.web);
    const egress = cloneEgress(input.egress);
    const latency = cloneLatency(input.latency);
    const compatibilityCheck = checkCompatibility(input.compatibility);
    const compatibility = cloneCompatibility(input.compatibility);
    const webState = determineWebState({ web, compatibility });
    const eligibility = evaluateRankingEligibility({
      web, egress, latency, compatibility, prefilterRejection: input.prefilterRejection,
    });
    const egressIp = observedEgressIp(egress);
    const outcome = determineFullOutcome(input, web, compatibilityCheck, eligibility);
    return {
      index,
      node,
      rawName: input.name,
      name: displayNames[index]!,
      web,
      webState,
      compatibility,
      compatibilityCheck,
      egress,
      latency,
      eligibility,
      egressIp,
      egressKey: egressIp === null ? null : normalizeEgressIp(egressIp),
      regionCode: observedRegionCode(egress),
      latencyMs: effectiveLatencyMs(latency),
      outcome,
      ranked: false,
      rank: null,
      duplicateOf: null,
    };
  });

  // 先按实际出口 IP 全局去重：只看资格通过的候选；同出口取延迟最低，同延迟按稳定标识。
  const eligible = working.filter((candidate) => candidate.outcome === null).sort(compareRankableNodes);
  const winnersByEgress = new Map<string, WorkingCandidate>();
  for (const candidate of eligible) {
    const key = candidate.egressKey;
    if (key === null || candidate.regionCode === null || candidate.latencyMs === null) {
      throw new Error(`节点 ${candidate.node.nodeKey} 资格通过但缺少去重所需数据`);
    }
    const winner = winnersByEgress.get(key);
    if (winner === undefined) {
      winnersByEgress.set(key, candidate);
      candidate.outcome = 'ranked';
      candidate.ranked = true;
    } else {
      candidate.outcome = 'duplicate_egress';
      candidate.ranked = false;
      candidate.duplicateOf = cloneNodeRef(winner.node);
    }
  }

  // 按出口 GeoIP 地区分组；组内延迟升序，同延迟按稳定标识。
  const rankedByRegion = new Map<string, WorkingCandidate[]>();
  for (const winner of winnersByEgress.values()) {
    const regionCode = winner.regionCode!;
    const list = rankedByRegion.get(regionCode);
    if (list) list.push(winner);
    else rankedByRegion.set(regionCode, [winner]);
  }

  const regionCodes = [...rankedByRegion.keys()].sort(compareStrings);
  const regions: RankedRegion[] = regionCodes.map((regionCode) => {
    const regionWinners = rankedByRegion.get(regionCode)!.sort(compareRankableNodes);
    const nodes: RankedNode[] = regionWinners.map((winner, position) => {
      winner.rank = position + 1;
      return {
        rank: position + 1,
        node: cloneNodeRef(winner.node),
        name: winner.name,
        egressIp: winner.egressIp!,
        regionCode,
        latencyMs: winner.latencyMs!,
      };
    });
    return { regionCode, nodes };
  });

  const evaluations: CandidateEvaluation[] = working.map((candidate) => ({
    node: cloneNodeRef(candidate.node),
    rawName: candidate.rawName,
    name: candidate.name,
    web: candidate.web,
    webState: candidate.webState,
    compatibility: candidate.compatibility,
    egress: candidate.egress,
    latency: candidate.latency,
    eligibility: candidate.eligibility,
    egressIp: candidate.egressIp,
    regionCode: candidate.regionCode,
    latencyMs: candidate.latencyMs,
    ranked: candidate.ranked,
    rank: candidate.rank,
    reason: candidate.outcome === 'ranked' ? null : candidate.outcome,
    duplicateOf: candidate.duplicateOf,
  }));

  return {
    regions,
    candidates: evaluations,
    summary: buildRoundSummary(working, regions.length),
  };
}

function buildRoundSummary(
  working: readonly WorkingCandidate[],
  rankedRegionCount: number,
): RoundSummary {
  const outcomes = emptyOutcomeCounts();
  const accessibleBreakdown: AccessibleBreakdown = {
    egressUnverifiable: 0,
    egressChanged: 0,
    regionUnknown: 0,
    latencyFailed: 0,
    duplicateEgress: 0,
    ranked: 0,
  };
  let webAccessibleCount = 0;
  let webRestrictedCount = 0;
  let webUnknownCount = 0;
  let webNotProbedCount = 0;
  let rankedNodeCount = 0;

  const regionBuckets = new Map<string, RegionSummary>();
  const ensureRegion = (key: string): RegionSummary => {
    let summary = regionBuckets.get(key);
    if (!summary) {
      summary = {
        candidateCount: 0,
        webAccessibleCount: 0,
        webRestrictedCount: 0,
        webUnknownCount: 0,
        webNotProbedCount: 0,
        rankedCount: 0,
        outcomes: emptyOutcomeCounts(),
      };
      regionBuckets.set(key, summary);
    }
    return summary;
  };

  for (const candidate of working) {
    const outcome: FullOutcome = candidate.ranked ? 'ranked' : candidate.outcome!;
    outcomes[outcome] += 1;
    if (candidate.webState === 'accessible') {
      webAccessibleCount += 1;
      switch (outcome) {
        case 'egress_unverifiable':
          accessibleBreakdown.egressUnverifiable += 1;
          break;
        case 'egress_changed':
          accessibleBreakdown.egressChanged += 1;
          break;
        case 'region_unknown':
          accessibleBreakdown.regionUnknown += 1;
          break;
        case 'latency_failed':
          accessibleBreakdown.latencyFailed += 1;
          break;
        case 'duplicate_egress':
          accessibleBreakdown.duplicateEgress += 1;
          break;
        case 'ranked':
          accessibleBreakdown.ranked += 1;
          break;
        default:
          throw new Error(`内部错误：可访问节点出现非预期结果 ${outcome}`);
      }
    } else if (candidate.webState === 'restricted') {
      webRestrictedCount += 1;
    } else if (candidate.webState === 'unknown') {
      webUnknownCount += 1;
    } else {
      webNotProbedCount += 1;
    }
    if (candidate.ranked) rankedNodeCount += 1;

    const bucketKey = candidate.regionCode ?? UNKNOWN_REGION_BUCKET;
    const region = ensureRegion(bucketKey);
    region.candidateCount += 1;
    region.outcomes[outcome] += 1;
    if (candidate.webState === 'accessible') region.webAccessibleCount += 1;
    else if (candidate.webState === 'restricted') region.webRestrictedCount += 1;
    else if (candidate.webState === 'unknown') region.webUnknownCount += 1;
    else region.webNotProbedCount += 1;
    if (candidate.ranked) region.rankedCount += 1;
  }

  const realRegionKeys = [...regionBuckets.keys()]
    .filter((key) => key !== UNKNOWN_REGION_BUCKET)
    .sort(compareStrings);
  const orderedRegionKeys = regionBuckets.has(UNKNOWN_REGION_BUCKET)
    ? [...realRegionKeys, UNKNOWN_REGION_BUCKET]
    : realRegionKeys;

  const regions: Record<string, RegionSummary> = {};
  for (const key of orderedRegionKeys) regions[key] = regionBuckets.get(key)!;

  const zeroPassRegions: Record<string, ZeroPassRegionSummary> = {};
  for (const key of realRegionKeys) {
    const region = regionBuckets.get(key)!;
    if (region.rankedCount === 0) {
      zeroPassRegions[key] = {
        candidateCount: region.candidateCount,
        outcomes: { ...region.outcomes },
      };
    }
  }

  return {
    candidateCount: working.length,
    webAccessibleCount,
    webRestrictedCount,
    webUnknownCount,
    webNotProbedCount,
    accessibleBreakdown,
    rankedNodeCount,
    regionCount: rankedRegionCount,
    outcomes,
    regions,
    zeroPassRegions,
  };
}

/**
 * 在固定完整排名上按每地区上限取前 N 个不同出口；不重新探测、不修改入参。
 * 合格出口少于 N 时全部返回，零个不补位；无效上限抛出 RangeError。
 */
export function selectRoundForLimit(ranking: RoundRanking, limit: RegionLimit): RoundSelection {
  if (!isValidRegionLimit(limit)) {
    throw new RangeError(REGION_LIMIT_ERROR_MESSAGE);
  }

  const overLimitKeys = new Set<string>();
  const regions: RankedRegion[] = [];
  const perRegion: Record<string, RegionSelectionSummary> = {};
  let selectedCount = 0;
  let excessCount = 0;

  for (const region of ranking.regions) {
    const selectedNodes = region.nodes
      .slice(0, limit)
      .map((node) => ({ ...node, node: cloneNodeRef(node.node) }));
    const overLimitNodes = region.nodes.slice(limit);
    selectedCount += selectedNodes.length;
    excessCount += overLimitNodes.length;
    for (const node of overLimitNodes) overLimitKeys.add(nodeRefKey(node.node));
    regions.push({ regionCode: region.regionCode, nodes: selectedNodes });
    perRegion[region.regionCode] = {
      selectedCount: selectedNodes.length,
      excessCount: overLimitNodes.length,
      selectedNodeRefs: selectedNodes.map((node) => cloneNodeRef(node.node)),
      overLimitNodeRefs: overLimitNodes.map((node) => cloneNodeRef(node.node)),
    };
  }

  const reasonCounts = emptyNonSelectedCounts();
  const candidates: CandidateSelectionOutcome[] = ranking.candidates.map((candidate) => {
    let reason: NonSelectedReason | null;
    if (candidate.ranked) {
      reason = overLimitKeys.has(nodeRefKey(candidate.node)) ? 'over_limit' : null;
    } else {
      if (candidate.reason === null) {
        throw new Error(`内部错误：未入选候选 ${candidate.node.nodeKey} 缺少最终原因`);
      }
      reason = candidate.reason;
    }
    if (reason !== null) reasonCounts[reason] += 1;
    return { node: cloneNodeRef(candidate.node), reason };
  });

  return {
    limit,
    regions,
    selectedCount,
    excessCount,
    perRegion,
    candidates,
    reasonCounts,
  };
}

/** 将完整排名汇总映射到发布批次使用的 RoundStats。 */
export function toRoundStats(ranking: RoundRanking): RoundStats {
  return {
    checkedCount: ranking.summary.candidateCount,
    webAccessibleCount: ranking.summary.webAccessibleCount,
    webRestrictedCount: ranking.summary.webRestrictedCount,
    webUnknownCount: ranking.summary.webUnknownCount,
    rankedNodeCount: ranking.summary.rankedNodeCount,
    regionCount: ranking.summary.regionCount,
  };
}

export { NON_SELECTED_REASONS, FULL_OUTCOMES };
