import { isIP } from 'node:net';
import type {
  EgressObservation,
  LatencyObservation,
  RankingEligibility,
  WebVerdict,
} from '@proxyhub/contracts';
import type {
  FormatCompatibility,
  NodeCompatibility,
  RankingCandidateInput,
  WebState,
} from './types.ts';

const REGION_CODE_PATTERN = /^[a-z]{2}$/;

const FORMAT_COMPATIBILITY_VALUES: ReadonlySet<FormatCompatibility> = new Set([
  'compatible',
  'incompatible',
  'conversion_error',
]);

/** 将出口 GeoIP 地区代码规范为小写两位字母；缺失或非法返回 null。 */
export function normalizeRegionCode(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return REGION_CODE_PATTERN.test(value) ? value : null;
}

/**
 * 校验收出口 IP，并返回用于去重/一致性比较的规范形式。
 * 展示时仍保留原始观测文本（例如长 IPv6 的写法）。
 */
export function normalizeEgressIp(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  const version = isIP(value);
  if (version === 4) return value;
  if (version === 6) {
    try {
      const hostname = new URL(`http://[${value}]/`).hostname;
      if (hostname.startsWith('[') && hostname.endsWith(']')) {
        return hostname.slice(1, -1);
      }
      return hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  return null;
}

/** 有效延迟毫秒；未测量、非有限数或负数均视为无效。 */
export function effectiveLatencyMs(latency: LatencyObservation): number | null {
  if (latency.state !== 'measured') return null;
  const ms = latency.ms;
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** 出口 IP 展示值：取后一次观测文本；未观测或任一观测无法核实为 null。 */
export function observedEgressIp(egress: EgressObservation): string | null {
  if (egress.state !== 'observed') return null;
  const after = typeof egress.afterIp === 'string' ? egress.afterIp.trim() : '';
  return normalizeEgressIp(after) === null ? null : after;
}

/** 出口 GeoIP 地区代码；仅从出口观测获取，网页显示的地区不参与。 */
export function observedRegionCode(egress: EgressObservation): string | null {
  return egress.state === 'observed' ? normalizeRegionCode(egress.regionCode) : null;
}

export type CompatibilityCheck =
  | { state: 'compatible' }
  | { state: 'incompatible' }
  | { state: 'conversion_error' };

/** 归并双格式兼容性：任一格式明确不兼容即明确落选，其次任一格式转换异常即无法确认。 */
export function checkCompatibility(compatibility?: NodeCompatibility): CompatibilityCheck {
  if (compatibility === undefined) return { state: 'compatible' };
  if (
    typeof compatibility !== 'object' ||
    compatibility === null ||
    !FORMAT_COMPATIBILITY_VALUES.has(compatibility.clash) ||
    !FORMAT_COMPATIBILITY_VALUES.has(compatibility.qx)
  ) {
    throw new TypeError('节点兼容性取值无效：需为 compatible、incompatible 或 conversion_error');
  }
  if (compatibility.clash === 'incompatible' || compatibility.qx === 'incompatible') {
    return { state: 'incompatible' };
  }
  if (compatibility.clash === 'conversion_error' || compatibility.qx === 'conversion_error') {
    return { state: 'conversion_error' };
  }
  return { state: 'compatible' };
}

export interface EligibilityInput {
  web: WebVerdict | null;
  egress: EgressObservation;
  latency: LatencyObservation;
  compatibility?: NodeCompatibility;
  prefilterRejection?: RankingCandidateInput['prefilterRejection'];
}

/**
 * 按设计方案与契约确定排名资格：
 * 静态双格式兼容性（顺序 0）→ 网页可访问 → 出口可核实 → 网页前后出口一致 →
 * 出口地区可确定 → 有效延迟。首个未通过项作为原因。
 *
 * 网页判定不是 accessible 且无静态兼容性结论时返回 null（不做排名资格评估，
 * 最终原因由网页判定给出）。static 不兼容与转换异常不依赖网页判定。
 */
export function evaluateRankingEligibility(input: EligibilityInput): RankingEligibility | null {
  const compatibility = checkCompatibility(input.compatibility);
  if (compatibility.state === 'incompatible') {
    return { state: 'ineligible', reason: 'protocol_incompatible' };
  }
  if (compatibility.state === 'conversion_error') {
    return { state: 'unconfirmed', reason: 'conversion_error' };
  }
  if (input.web === null) {
    if (input.prefilterRejection === 'latency_over_threshold') {
      return { state: 'ineligible', reason: input.prefilterRejection };
    }
    if (input.prefilterRejection === 'latency_failed') {
      return { state: 'unconfirmed', reason: input.prefilterRejection };
    }
  }
  if (input.web === null || input.web.kind !== 'accessible') return null;

  const { egress } = input;
  if (egress.state !== 'observed') {
    return { state: 'unconfirmed', reason: 'egress_unverifiable' };
  }
  const before = normalizeEgressIp(egress.beforeIp);
  const after = normalizeEgressIp(egress.afterIp);
  if (before === null || after === null) {
    return { state: 'unconfirmed', reason: 'egress_unverifiable' };
  }
  if (before !== after) {
    return { state: 'unconfirmed', reason: 'egress_changed' };
  }
  if (normalizeRegionCode(egress.regionCode) === null) {
    return { state: 'unconfirmed', reason: 'region_unknown' };
  }
  if (effectiveLatencyMs(input.latency) === null) {
    return { state: 'unconfirmed', reason: 'latency_failed' };
  }
  return { state: 'eligible' };
}

/**
 * 汇总用的网页状态：静态不兼容归为未探测，转换异常归为暂时无法确认，
 * 其余按网页判定；与最终原因分类保持一致。
 */
export function determineWebState(
  input: Pick<RankingCandidateInput, 'web' | 'compatibility'>,
): WebState {
  const compatibility = checkCompatibility(input.compatibility);
  if (compatibility.state === 'incompatible') return 'not_probed';
  if (compatibility.state === 'conversion_error') return 'unknown';
  if (input.web === null) return 'not_probed';
  return input.web.kind;
}
