import type {
  EgressObservation,
  LatencyObservation,
  NodeRef,
  NonSelectedReason,
  RankingEligibility,
  RegionLimit,
  WebVerdict,
} from '@proxyhub/contracts';

/** 单个全量格式（Clash / QX）对节点的兼容性。 */
export type FormatCompatibility = 'compatible' | 'incompatible' | 'conversion_error';

/** 双格式兼容性：两种全量订阅都能正确表达的节点才进入排名。 */
export interface NodeCompatibility {
  readonly clash: FormatCompatibility;
  readonly qx: FormatCompatibility;
}

export const COMPATIBLE_BOTH: NodeCompatibility = Object.freeze({
  clash: 'compatible',
  qx: 'compatible',
});

export const INCOMPATIBLE_BOTH: NodeCompatibility = Object.freeze({
  clash: 'incompatible',
  qx: 'incompatible',
});

export const CONVERSION_ERROR_BOTH: NodeCompatibility = Object.freeze({
  clash: 'conversion_error',
  qx: 'conversion_error',
});

/**
 * 排名输入：同一轮检测中的一条候选记录。
 * 网页显示的地区、内部功能标记不参与排名；分组只取 egress（出口 GeoIP）。
 */
export interface RankingCandidateInput {
  /** 来源 + 清单版本 + 稳定节点标识。 */
  node: NodeRef;
  /** 节点显示名；同名时输出会补稳定短后缀。 */
  name: string;
  /** 网页判定；null 表示未执行网页检测（如静态不兼容）。 */
  web: WebVerdict | null;
  /** 出口观测：beforeIp / afterIp 为检测网页前后两次观测，regionCode 为出口 GeoIP。 */
  egress: EgressObservation;
  /** Mihomo 延迟观测；只有 measured 且有效的毫秒数参与排名。 */
  latency: LatencyObservation;
  /** 双格式兼容性；省略时视为 Clash 与 QX 均可表达。 */
  compatibility?: NodeCompatibility;
  /** 预筛未通过时记录原因，网页与出口均未执行。 */
  prefilterRejection?: 'latency_over_threshold' | 'latency_failed' | undefined;
}

/** 网页状态（未探测单独区分，不混入暂时无法确认）。 */
export type WebState = 'accessible' | 'restricted' | 'unknown' | 'not_probed';

/** 完整排名的最终结果（含 ranked）；over_limit 只在按上限选取的视图中出现。 */
export type FullOutcome = Exclude<NonSelectedReason, 'over_limit'> | 'ranked';

export type OutcomeCounts = Record<FullOutcome, number>;

/** 单条候选的评估结果；保留去重前记录与最终原因。 */
export interface CandidateEvaluation {
  node: NodeRef;
  /** 输入中的原始节点名。 */
  rawName: string;
  /** 输出显示名；同名节点已补稳定短后缀。 */
  name: string;
  web: WebVerdict | null;
  webState: WebState;
  compatibility: NodeCompatibility;
  egress: EgressObservation;
  latency: LatencyObservation;
  /** 排名资格；静态兼容性可判定或网页可访问时给出，网页受限/未知时为 null。 */
  eligibility: RankingEligibility | null;
  /** 出口 IP 展示值（前后一致时为观测值，变化时取后一次观测）；未观测或无法核实为 null。 */
  egressIp: string | null;
  /** 出口 GeoIP 地区代码（小写）；无法确定时为 null。 */
  regionCode: string | null;
  /** 有效延迟毫秒；无效为 null。 */
  latencyMs: number | null;
  /** 是否进入完整合格排名（资格通过且为出口去重胜者）。 */
  ranked: boolean;
  /** 所属地区完整排名中的名次（从 1 开始）；未进入排名为 null。 */
  rank: number | null;
  /** 最终未入选原因；进入完整排名为 null（按上限选取时超出上限记为 over_limit）。 */
  reason: Exclude<NonSelectedReason, 'over_limit'> | null;
  /** 出口重复时指向去重胜者；其他情况为 null。 */
  duplicateOf: NodeRef | null;
}

/** 完整排名中的一个合格出口。 */
export interface RankedNode {
  /** 所属地区内的名次（从 1 开始）。 */
  rank: number;
  node: NodeRef;
  name: string;
  egressIp: string;
  regionCode: string;
  latencyMs: number;
}

/** 一个地区的完整合格排名（未按上限截断）。 */
export interface RankedRegion {
  regionCode: string;
  nodes: RankedNode[];
}

/** 汇总中用于容纳无法确定出口地区的候选的特殊分组键。 */
export const UNKNOWN_REGION_BUCKET = 'UNKNOWN';

/** 可访问节点的后续结果分解；各项之和等于 webAccessibleCount。 */
export interface AccessibleBreakdown {
  egressUnverifiable: number;
  egressChanged: number;
  regionUnknown: number;
  latencyFailed: number;
  duplicateEgress: number;
  ranked: number;
}

export interface RegionSummary {
  candidateCount: number;
  webAccessibleCount: number;
  webRestrictedCount: number;
  webUnknownCount: number;
  webNotProbedCount: number;
  rankedCount: number;
  outcomes: OutcomeCounts;
}

export interface ZeroPassRegionSummary {
  candidateCount: number;
  outcomes: OutcomeCounts;
}

export interface RoundSummary {
  /** 本轮候选总数，等于各 outcomes 之和。 */
  candidateCount: number;
  webAccessibleCount: number;
  webRestrictedCount: number;
  webUnknownCount: number;
  webNotProbedCount: number;
  accessibleBreakdown: AccessibleBreakdown;
  /** 去重后的合格出口总数，等于各 rank 节点之和。 */
  rankedNodeCount: number;
  /** 有排名出口的地区数（不含 UNKNOWN 分组）。 */
  regionCount: number;
  /** 每条候选只计一个最终结果（ranked 或一个 NonSelectedReason）。 */
  outcomes: OutcomeCounts;
  /** 按出口地区（小写）汇总；无法确定地区者归入 UNKNOWN_REGION_BUCKET，只列入汇总。 */
  regions: Record<string, RegionSummary>;
  /** 有候选但零个排名出口的真实地区（不含 UNKNOWN 分组）。 */
  zeroPassRegions: Record<string, ZeroPassRegionSummary>;
}

/** 同一轮检测结果的完整排名、逐候选原因与汇总。 */
export interface RoundRanking {
  /** 完整合格排名：按地区代码升序，组内按延迟升序、同延迟按稳定节点标识升序。 */
  regions: RankedRegion[];
  /** 与输入同序的候选评估；保留去重前各来源记录。 */
  candidates: CandidateEvaluation[];
  summary: RoundSummary;
}

export interface RegionSelectionSummary {
  selectedCount: number;
  excessCount: number;
  selectedNodeRefs: NodeRef[];
  overLimitNodeRefs: NodeRef[];
}

export interface CandidateSelectionOutcome {
  node: NodeRef;
  /** 本次上限视图中的最终原因；已入选为 null。 */
  reason: NonSelectedReason | null;
}

/** 在固定完整排名上按每地区上限取前 N 个出口的结果；不修改入参，也不触发重新检测。 */
export interface RoundSelection {
  limit: RegionLimit;
  /** 各地区截取前 N 个后的节点；完整排名保持不变。 */
  regions: RankedRegion[];
  selectedCount: number;
  excessCount: number;
  perRegion: Record<string, RegionSelectionSummary>;
  /** 与 ranking.candidates 同序；每条候选 selectedCount 之外恰好计一个原因。 */
  candidates: CandidateSelectionOutcome[];
  /** 各最终原因计数（含 over_limit）；selectedCount + 各原因计数 = 候选总数。 */
  reasonCounts: Record<NonSelectedReason, number>;
}

export const REGION_LIMIT_ERROR_MESSAGE = '每地区上限必须为正整数且可被安全表示';

export interface RegionLimitErrorInfo {
  code: 'INVALID_LIMIT';
  message: string;
}

export type RegionLimitUpdateStatus = 'updated' | 'unchanged' | 'cancelled' | 'invalid';

/** 上限调整结果：无效输入与取消都保持原值且 changed=false。 */
export interface RegionLimitUpdateResult {
  status: RegionLimitUpdateStatus;
  /** 调整后应生效的上限；invalid / cancelled / unchanged 时为原值。 */
  limit: RegionLimit;
  changed: boolean;
  error: RegionLimitErrorInfo | null;
}
