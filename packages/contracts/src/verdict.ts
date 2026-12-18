import type { NodeRef } from './source.ts';

export type WebVerdictKind = 'accessible' | 'restricted' | 'unknown';

export type RestrictedReason = 'region_unsupported' | 'service_unavailable';

export type UnknownReason =
  | 'timeout'
  | 'captcha'
  | 'login_intercept'
  | 'blank_page'
  | 'load_failed'
  | 'unrecognized_question_ui';

/** 仅细分最终「暂时无法确认」，不参与网页判定与排名。 */
export const PROBE_UNKNOWN_LABELS = {
  item_timeout: '单项探测超时',
  page_timeout: '页面超时',
  egress_timeout: '出口查询超时',
  egress_network: '出口请求网络错误',
  egress_unverified: '探测前出口无法确认',
  attribution_unverified: '探测归属无法核实',
  page_network: '页面请求网络错误',
  load_failed: '页面加载失败',
  captcha: '验证码',
  login_intercept: '需要登录',
  blank_page: '空白页',
  unrecognized_question_ui: '无法识别提问界面',
  conversion_error: '转换异常',
} as const;

export type ProbeUnknownReason = keyof typeof PROBE_UNKNOWN_LABELS;

/** 毫秒，未执行的步骤为 null。页面不含排队，清理指释放绑定。 */
export interface ProbeTiming {
  queueWaitMs: number | null;
  egressBeforeMs: number | null;
  webMs: number | null;
  egressAfterMs: number | null;
  latencyWallMs: number | null;
  cleanupMs: number | null;
  totalMs: number | null;
}

export interface ProbeDiagnostics {
  retryCount: 0 | 1;
  unknownReason: ProbeUnknownReason | null;
  /** 首测和复测的累计耗时，静态跳过为 null。 */
  timing: ProbeTiming | null;
}

export interface ProbeSummary {
  retryCount: number;
  retryAccessibleCount: number;
  unknownReasonCounts: Partial<Record<ProbeUnknownReason, number>>;
  /** 按参与该步骤的候选数求平均，含复测。 */
  averageMs: ProbeTiming;
  maxQueueWaitMs: number | null;
}

/** 网页判定：只判断能否通过当前节点打开 Gemini 提问界面。 */
export interface WebVerdict {
  kind: WebVerdictKind;
  /** accessible 为 null；restricted 取 RestrictedReason；unknown 取 UnknownReason。 */
  reason: RestrictedReason | UnknownReason | null;
  /** 观测时间，ISO 8601 UTC。 */
  observedAt: string;
}

export const WEB_VERDICT_LABELS: Readonly<Record<WebVerdictKind, string>> = {
  accessible: 'Gemini 可访问',
  restricted: 'Gemini 访问受限',
  unknown: '暂时无法确认',
};

/** 明确失去排名资格的原因（静态不兼容等）。 */
export type IneligibleReason = 'protocol_incompatible' | 'latency_over_threshold';

/** 排名资格无法确认的原因；首个未通过项即最终原因。 */
export type UnconfirmedReason =
  | 'egress_unverifiable'
  | 'egress_changed'
  | 'region_unknown'
  | 'latency_failed'
  | 'conversion_error';

/**
 * 排名资格与网页判定分开记录。
 * 已确认网页可访问后，依次检查：出口可核实 → 前后出口 IP 相同 → 能确定出口地区 → 延迟有效。
 * 出口重复属于后续去重阶段，不影响排名资格。
 */
export type RankingEligibility =
  | { state: 'eligible' }
  | { state: 'ineligible'; reason: IneligibleReason }
  | { state: 'unconfirmed'; reason: UnconfirmedReason };

export const UNCONFIRMED_REASON_LABELS: Readonly<Record<UnconfirmedReason, string>> = {
  egress_unverifiable: '出口 IP 无法确认',
  egress_changed: '出口 IP 发生变化',
  region_unknown: '出口地区未知',
  latency_failed: '延迟检测失败',
  conversion_error: '转换异常',
};

/** 出口观测；未实际探测时使用 not_observed，界面显示「未观测」。 */
export type EgressObservation =
  | { state: 'observed'; beforeIp: string; afterIp: string; regionCode: string | null }
  | { state: 'unverifiable' }
  | { state: 'not_observed' };

/** 延迟观测，单位为毫秒；只有 measured 的有效值参与排名。 */
export type LatencyObservation =
  | { state: 'measured'; ms: number }
  | { state: 'failed' }
  | { state: 'not_observed' };

/** 单个候选的检测结果；web 为 null 表示未执行网页检测（例如静态不兼容或延迟预筛未通过）。 */
export interface NodeAssessment {
  node: NodeRef;
  nodeName: string;
  web: WebVerdict | null;
  egress: EgressObservation;
  latency: LatencyObservation;
  eligibility: RankingEligibility;
}

/** 检测结果明细中每条候选的最终未入选原因；每条候选只计一个。 */
export type NonSelectedReason =
  | 'web_restricted'
  | 'web_unknown'
  | 'protocol_incompatible'
  | 'egress_unverifiable'
  | 'egress_changed'
  | 'region_unknown'
  | 'latency_failed'
  | 'latency_over_threshold'
  | 'duplicate_egress'
  | 'over_limit';

export const NON_SELECTED_REASON_LABELS: Readonly<Record<NonSelectedReason, string>> = {
  web_restricted: 'Gemini 访问受限',
  web_unknown: '暂时无法确认',
  protocol_incompatible: '格式不兼容',
  egress_unverifiable: '出口 IP 无法确认',
  egress_changed: '出口 IP 发生变化',
  region_unknown: '出口地区未知',
  latency_failed: '延迟检测失败',
  latency_over_threshold: '延迟超过阈值',
  duplicate_egress: '出口重复',
  over_limit: '超出地区上限',
};
