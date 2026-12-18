import type {
  LatencyObservation,
  NonSelectedReason,
  ProbeDiagnostics,
  ProbeSummary,
  ProbeTiming,
  RankingEligibility,
  SourceId,
  SourceListVersion,
  TaskId,
  WebVerdict,
} from '@proxyhub/contracts';
import { normalizeEgressIp } from '../ranking/index.ts';

/**
 * 脱敏采样记录：用于压测、验收与真实线路观测时留档。
 * 不包含节点名、服务器、端口、凭据、订阅链接、原始出口 IP 或原始错误文本，
 * 出口 IP 只以任务内稳定标签（E1、E2…）出现。
 */
export type SampleAttribution = 'verified' | 'unknown' | 'not_probed';

export interface SanitizedTiming extends ProbeTiming {
  /** 仅保留最终一次测得的延迟，不累加。 */
  mihomoLatencyMs: number | null;
}

export interface SanitizedRequestCounts {
  egress: number;
  web: number;
  latency: number;
  total: number;
}

export type SanitizedEgressObservation =
  | {
      state: 'observed';
      beforeLabel: string;
      afterLabel: string;
      sameExit: boolean;
      regionCode: string | null;
    }
  | { state: 'unverifiable' }
  | { state: 'not_observed' };

export interface SanitizedWebObservation {
  kind: WebVerdict['kind'];
  reason: WebVerdict['reason'];
  observedAt: string;
}

export interface SanitizedProbeSample extends ProbeDiagnostics {
  schemaVersion: 1;
  taskId: TaskId | null;
  sourceId: SourceId;
  listVersion: SourceListVersion;
  /** 稳定节点标识（连接参数摘要，不含显示名与凭据原文）。 */
  nodeKey: string;
  /** 任务内脱敏节点标签（N1、N2…），不含节点名称。 */
  nodeLabel: string;
  observedAt: string;
  attribution: SampleAttribution;
  unknownReasons: string[];
  probeErrorCode: string | null;
  web: SanitizedWebObservation | null;
  egress: SanitizedEgressObservation;
  latency: LatencyObservation;
  eligibility: RankingEligibility;
  nonSelectedReason: NonSelectedReason | null;
  timing: SanitizedTiming | null;
  requestCounts: SanitizedRequestCounts;
}

export interface SampleSummary {
  probe: ProbeSummary;
  nodeCount: number;
  probedNodeCount: number;
  notProbedNodeCount: number;
  requestCount: number;
  webAccessibleCount: number;
  webRestrictedCount: number;
  webUnknownCount: number;
  webNotProbedCount: number;
  rankedEligibleCount: number;
  attributionUnknownCount: number;
  exitLabelCount: number;
  nonSelectedReasonCounts: Partial<Record<NonSelectedReason, number>>;
}

/** 单个采样批次内把原始出口 IP 映射为稳定标签；不向记录输出原始 IP。 */
export class ExitLabeler {
  private readonly labels = new Map<string, string>();

  label(ip: string): string {
    const key = normalizeEgressIp(ip) ?? ip.trim();
    const existing = this.labels.get(key);
    if (existing !== undefined) return existing;
    const label = `E${this.labels.size + 1}`;
    this.labels.set(key, label);
    return label;
  }

  get size(): number {
    return this.labels.size;
  }
}

/** 把内部原因/错误码规范为不含详情文本的安全代码，避免把内部代理名或错误消息带入采样记录。 */
export function sanitizeReasonCode(raw: string): string {
  if (typeof raw !== 'string') return 'unknown';
  const match = /^[a-z0-9_]+(?::[a-z0-9_]+)*/.exec(raw.trim().toLowerCase());
  return match === null ? 'unknown' : match[0];
}

export function sanitizeUnknownReasons(reasons: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const reason of reasons) {
    const code = sanitizeReasonCode(reason);
    if (!seen.has(code)) {
      seen.add(code);
      result.push(code);
    }
  }
  return result;
}

export function emptyRequestCounts(): SanitizedRequestCounts {
  return { egress: 0, web: 0, latency: 0, total: 0 };
}

function collectExitLabels(egress: SanitizedEgressObservation, labels: Set<string>): void {
  if (egress.state !== 'observed') return;
  labels.add(egress.beforeLabel);
  labels.add(egress.afterLabel);
}

const TIMING_KEYS = [
  'queueWaitMs', 'egressBeforeMs', 'webMs', 'egressAfterMs', 'latencyWallMs', 'cleanupMs', 'totalMs',
] as const;

/** 复测只合并成本，归属、结论和排名证据均以最后一次为准。 */
export function includeFirstAttempt(sample: SanitizedProbeSample, first: SanitizedProbeSample): void {
  sample.retryCount = 1;
  for (const key of ['egress', 'web', 'latency', 'total'] as const) {
    sample.requestCounts[key] += first.requestCounts[key];
  }
  if (!first.timing || !sample.timing) return;
  for (const key of TIMING_KEYS) {
    const ms = first.timing[key];
    if (ms !== null) sample.timing[key] = ms + (sample.timing[key] ?? 0);
  }
}

/** 已入库的脱敏样本和首页共用同一统计口径。 */
export function summarizeDiagnostics(
  probes: readonly { web: WebVerdict | null; diagnostics: ProbeDiagnostics }[],
): ProbeSummary {
  let retryCount = 0;
  let retryAccessibleCount = 0;
  let maxQueueWaitMs: number | null = null;
  const unknownReasonCounts: ProbeSummary['unknownReasonCounts'] = {};
  const averageMs: ProbeTiming = {
    queueWaitMs: null, egressBeforeMs: null, webMs: null, egressAfterMs: null,
    latencyWallMs: null, cleanupMs: null, totalMs: null,
  };
  const counts: Record<keyof ProbeTiming, number> = {
    queueWaitMs: 0, egressBeforeMs: 0, webMs: 0, egressAfterMs: 0,
    latencyWallMs: 0, cleanupMs: 0, totalMs: 0,
  };
  for (const { web, diagnostics } of probes) {
    retryCount += diagnostics.retryCount;
    if (web?.kind === 'accessible') retryAccessibleCount += diagnostics.retryCount;
    const { unknownReason, timing } = diagnostics;
    if (unknownReason !== null) {
      unknownReasonCounts[unknownReason] = (unknownReasonCounts[unknownReason] ?? 0) + 1;
    }
    if (timing === null) continue;
    if (timing.queueWaitMs !== null) maxQueueWaitMs = Math.max(maxQueueWaitMs ?? 0, timing.queueWaitMs);
    for (const key of TIMING_KEYS) {
      const ms = timing[key];
      if (ms === null) continue;
      averageMs[key] = (averageMs[key] ?? 0) + ms;
      counts[key] += 1;
    }
  }
  for (const key of TIMING_KEYS) {
    if (counts[key] > 0) averageMs[key] = Math.round(averageMs[key]! / counts[key]);
  }
  return { retryCount, retryAccessibleCount, unknownReasonCounts, averageMs, maxQueueWaitMs };
}

/** 汇总采样记录，供验证报告标明节点数、请求数与各项计数。 */
export function summarizeSamples(samples: readonly SanitizedProbeSample[]): SampleSummary {
  const exitLabels = new Set<string>();
  const nonSelectedReasonCounts: Partial<Record<NonSelectedReason, number>> = {};
  const summary: SampleSummary = {
    probe: summarizeDiagnostics(samples.map((sample) => ({ web: sample.web, diagnostics: sample }))),
    nodeCount: samples.length,
    probedNodeCount: 0,
    notProbedNodeCount: 0,
    requestCount: 0,
    webAccessibleCount: 0,
    webRestrictedCount: 0,
    webUnknownCount: 0,
    webNotProbedCount: 0,
    rankedEligibleCount: 0,
    attributionUnknownCount: 0,
    exitLabelCount: 0,
    nonSelectedReasonCounts,
  };

  for (const sample of samples) {
    if (sample.attribution === 'not_probed') summary.notProbedNodeCount += 1;
    else summary.probedNodeCount += 1;
    summary.requestCount += sample.requestCounts.total;
    if (sample.attribution === 'unknown') summary.attributionUnknownCount += 1;
    if (sample.eligibility.state === 'eligible') summary.rankedEligibleCount += 1;
    if (sample.web === null) {
      // 与排名侧 determineWebState 一致：转换器异常归为暂时无法确认，其余未执行网页检测归为未探测。
      if (
        sample.eligibility.state === 'unconfirmed' &&
        sample.eligibility.reason === 'conversion_error'
      ) {
        summary.webUnknownCount += 1;
      } else {
        summary.webNotProbedCount += 1;
      }
    } else if (sample.web.kind === 'accessible') summary.webAccessibleCount += 1;
    else if (sample.web.kind === 'restricted') summary.webRestrictedCount += 1;
    else summary.webUnknownCount += 1;
    if (sample.nonSelectedReason !== null) {
      nonSelectedReasonCounts[sample.nonSelectedReason] =
        (nonSelectedReasonCounts[sample.nonSelectedReason] ?? 0) + 1;
    }
    collectExitLabels(sample.egress, exitLabels);
  }
  summary.exitLabelCount = exitLabels.size;
  return summary;
}
