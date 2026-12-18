import type {
  EgressObservation,
  LatencyObservation,
  NodeAssessment,
  NonSelectedReason,
  ProbeUnknownReason,
  RankingEligibility,
  TaskId,
  WebVerdict,
} from '@proxyhub/contracts';
import {
  DEFAULT_GEMINI_TARGET_URL,
  type GeminiBrowserProbeOptions,
  probeGeminiPrompt,
} from '../probe/gemini-browser-probe.ts';
import type {
  IsolatedProbeRequest,
  IsolatedProbeResult,
  WebProbeConfig,
  WebProbeResultLike,
} from '../probe/probe-attribution.ts';
import { evaluateNodeFormat } from '../nodes/evaluate.ts';
import type {
  CandidateNode,
  ClientCheckResult,
  FormatAdapters,
  NodeFormatEvaluation,
} from '../nodes/types.ts';
import { parseProxyList } from '../nodes/structure.ts';
import {
  evaluateRankingEligibility,
  normalizeEgressIp,
  type FormatCompatibility,
  type NodeCompatibility,
} from '../ranking/index.ts';
import type { RawNode } from '../storage/index.ts';
import {
  emptyRequestCounts,
  ExitLabeler,
  sanitizeReasonCode,
  sanitizeUnknownReasons,
  type SanitizedEgressObservation,
  type SanitizedProbeSample,
  type SanitizedTiming,
} from './sanitized-sample.ts';
import {
  DEFAULT_PAGE_TIMEOUT_MS,
  type DetectCandidateOptions,
  type PageProbeParams,
  type PipelineTargets,
  type ResolvedWebTarget,
} from './types.ts';

export interface DetectedCandidate {
  assessment: NodeAssessment;
  nonSelectedReason: NonSelectedReason | null;
  observedAt: string;
  sample: SanitizedProbeSample;
  probeResult: IsolatedProbeResult | null;
  staticSkipped: boolean;
}

export type RawNodeCandidateResult =
  | { ok: true; node: CandidateNode }
  | { ok: false; message: string };

/** 从来源缓存的原始节点还原候选节点；连接摘要不一致或无法解析时返回失败。 */
export function candidateFromRawNode(sourceId: string, raw: RawNode): RawNodeCandidateResult {
  const entry: Record<string, unknown> = { name: raw.name };
  for (const [key, value] of Object.entries(raw.connection)) {
    if (key === 'name') continue;
    entry[key] = value;
  }
  // 以存储中的规范化协议、服务器与端口为准，确保 nodeKey 与来源清单一致。
  entry['type'] = raw.protocol;
  entry['server'] = raw.server;
  entry['port'] = raw.port;
  const parsed = parseProxyList(sourceId, [entry]);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const node = parsed.nodes[0];
  if (node === undefined) return { ok: false, message: '节点还原失败' };
  if (node.nodeKey !== raw.nodeKey) return { ok: false, message: '节点连接摘要不一致' };
  return { ok: true, node };
}

function formatCompatibilityOf(result: ClientCheckResult): FormatCompatibility {
  if (result.status === 'ok') return 'compatible';
  if (result.status === 'incompatible') return 'incompatible';
  return 'conversion_error';
}

/** 把 PH06 的格式评估映射为排名模块使用的双格式兼容性。 */
export function compatibilityFromFormatEvaluation(
  evaluation: NodeFormatEvaluation,
): NodeCompatibility {
  return {
    clash: formatCompatibilityOf(evaluation.clients.clash),
    qx: formatCompatibilityOf(evaluation.clients.qx),
  };
}

/** 校验场景下统一解析页面目标（执行器与单节点流程共用）。 */
export function resolveWebTarget(
  targets: PipelineTargets,
  pageTimeoutMs?: number,
): ResolvedWebTarget {
  const web = targets.web;
  const timeoutMs = pageTimeoutMs ?? web?.timeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS;
  const resolved: ResolvedWebTarget = {
    targetUrl: web?.targetUrl ?? DEFAULT_GEMINI_TARGET_URL,
    timeoutMs,
  };
  if (web?.settleMs !== undefined) resolved.settleMs = web.settleMs;
  if (web?.probeText !== undefined) resolved.probeText = web.probeText;
  if (web?.executablePath !== undefined) resolved.executablePath = web.executablePath;
  if (web?.launchArgs !== undefined) resolved.launchArgs = web.launchArgs;
  return resolved;
}

/** 使用默认无头 Chromium 探测 Gemini 提问界面（不登录、不提交问题）。 */
export async function defaultPageProbe(params: PageProbeParams): Promise<WebProbeResultLike> {
  const options: GeminiBrowserProbeOptions = {
    proxyServer: params.proxyUrl,
    targetUrl: params.target.targetUrl,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    now: params.now,
  };
  if (params.target.settleMs !== undefined) options.settleMs = params.target.settleMs;
  if (params.target.probeText !== undefined) options.probeText = params.target.probeText;
  if (params.target.executablePath !== undefined) options.executablePath = params.target.executablePath;
  if (params.target.launchArgs !== undefined) options.launchArgs = params.target.launchArgs;
  return await probeGeminiPrompt(options);
}

function normalizeObservationEgress(egress: EgressObservation): EgressObservation {
  if (egress.state !== 'observed') return egress;
  const before = normalizeEgressIp(egress.beforeIp);
  const after = normalizeEgressIp(egress.afterIp);
  // 语义相同但文本写法不同的 IPv6 统一为后一次观测文本，避免存储层按原文比较误判。
  if (before !== null && before === after && egress.beforeIp !== egress.afterIp) {
    return { ...egress, beforeIp: egress.afterIp };
  }
  return egress;
}

const UNCONFIRMED_NON_SELECTED: Readonly<
  Record<Exclude<RankingEligibilityUnconfirmedReason, 'conversion_error'>, NonSelectedReason>
> = {
  egress_unverifiable: 'egress_unverifiable',
  egress_changed: 'egress_changed',
  region_unknown: 'region_unknown',
  latency_failed: 'latency_failed',
};

type RankingEligibilityUnconfirmedReason = Extract<
  RankingEligibility,
  { state: 'unconfirmed' }
>['reason'];

function determineAssessmentEligibility(
  web: WebVerdict | null,
  egress: EgressObservation,
  latency: LatencyObservation,
  compatibility: NodeCompatibility,
  prefilterRejection: IsolatedProbeResult['prefilterRejection'],
): RankingEligibility {
  const evaluated = evaluateRankingEligibility({ web, egress, latency, compatibility, prefilterRejection });
  if (evaluated !== null) return evaluated;
  // 网页未可访问（或未执行）时排名资格不参与判定；契约要求 NodeAssessment 携带一个值。
  // 网页最终结论仍由 WebVerdict 单独决定，排名与界面不会使用此占位原因。
  return { state: 'unconfirmed', reason: 'egress_unverifiable' };
}

function determineNonSelectedReason(
  web: WebVerdict | null,
  eligibility: RankingEligibility,
): NonSelectedReason | null {
  if (eligibility.state === 'ineligible') return eligibility.reason;
  if (web === null && eligibility.state === 'unconfirmed' && eligibility.reason === 'latency_failed') {
    return 'latency_failed';
  }
  if (web === null) return 'web_unknown';
  if (web.kind === 'restricted') return 'web_restricted';
  if (web.kind === 'unknown') return 'web_unknown';
  if (eligibility.state === 'eligible') return null;
  if (eligibility.state === 'unconfirmed') {
    if (eligibility.reason === 'conversion_error') return 'web_unknown';
    return UNCONFIRMED_NON_SELECTED[eligibility.reason];
  }
  return 'protocol_incompatible';
}

function emptyTiming(): SanitizedTiming {
  return {
    queueWaitMs: null,
    cleanupMs: null,
    egressBeforeMs: null,
    egressAfterMs: null,
    webMs: null,
    latencyWallMs: null,
    mihomoLatencyMs: null,
    totalMs: null,
  };
}

function sanitizedEgress(
  egress: EgressObservation,
  labeler: ExitLabeler,
): SanitizedEgressObservation {
  if (egress.state !== 'observed') return { state: egress.state };
  const beforeLabel = labeler.label(egress.beforeIp);
  const afterLabel = labeler.label(egress.afterIp);
  const beforeNormalized = normalizeEgressIp(egress.beforeIp);
  const afterNormalized = normalizeEgressIp(egress.afterIp);
  const sameExit =
    beforeNormalized !== null &&
    afterNormalized !== null &&
    beforeNormalized === afterNormalized;
  return {
    state: 'observed',
    beforeLabel,
    afterLabel,
    sameExit,
    regionCode: egress.regionCode,
  };
}

function cloneLatency(latency: LatencyObservation): LatencyObservation {
  return latency.state === 'measured'
    ? { state: 'measured', ms: latency.ms }
    : { state: latency.state };
}

function cloneWeb(web: WebVerdict | null): WebVerdict | null {
  return web === null ? null : { ...web };
}

interface StaticSkipInput {
  taskId: TaskId | null;
  sourceId: string;
  listVersion: number;
  nodeKey: string;
  nodeName: string;
  eligibility: RankingEligibility;
  nodeLabel: string;
  observedAt: string;
}

function buildStaticSkip(input: StaticSkipInput): DetectedCandidate {
  const nonSelectedReason: NonSelectedReason =
    input.eligibility.state === 'ineligible' ? 'protocol_incompatible' : 'web_unknown';
  const assessment: NodeAssessment = {
    node: {
      sourceId: input.sourceId,
      nodeKey: input.nodeKey,
      listVersion: input.listVersion,
    },
    nodeName: input.nodeName,
    web: null,
    egress: { state: 'not_observed' },
    latency: { state: 'not_observed' },
    eligibility: input.eligibility,
  };
  const sample: SanitizedProbeSample = {
    schemaVersion: 1,
    taskId: input.taskId,
    sourceId: input.sourceId,
    listVersion: input.listVersion,
    nodeKey: input.nodeKey,
    nodeLabel: input.nodeLabel,
    observedAt: input.observedAt,
    attribution: 'not_probed',
    retryCount: 0,
    unknownReason: input.eligibility.state === 'unconfirmed' ? 'conversion_error' : null,
    unknownReasons: [],
    probeErrorCode: null,
    web: null,
    egress: { state: 'not_observed' },
    latency: { state: 'not_observed' },
    eligibility: input.eligibility,
    nonSelectedReason,
    timing: null,
    requestCounts: emptyRequestCounts(),
  };
  return {
    assessment,
    nonSelectedReason,
    observedAt: input.observedAt,
    sample,
    probeResult: null,
    staticSkipped: true,
  };
}

function synthesizeProbeException(nodeKey: string, now: () => Date): IsolatedProbeResult {
  const observedAt = now().toISOString();
  return {
    nodeId: nodeKey,
    attribution: 'unknown',
    unknownReasons: ['probe_exception'],
    egress: { state: 'unverifiable' },
    latency: { state: 'failed' },
    web: { kind: 'unknown', reason: 'load_failed', observedAt },
    timing: {
      egressBeforeMs: null,
      egressAfterMs: null,
      webMs: null,
      latencyWallMs: null,
      mihomoLatencyMs: null,
      totalMs: 0,
    },
    egressIps: { before: null, after: null },
    records: [],
    binding: null,
    release: null,
    releaseError: null,
    error: { code: 'probe_exception', message: '探测执行异常', reason: null },
  };
}

function pageUnknownReason(web: WebVerdict, timeout: 'page_timeout' | 'item_timeout'): ProbeUnknownReason | null {
  if (web.kind !== 'unknown') return null;
  switch (web.reason) {
    case 'timeout': return timeout;
    case 'captcha':
    case 'login_intercept':
    case 'blank_page':
    case 'unrecognized_question_ui':
      return web.reason;
    default: return 'load_failed';
  }
}

/** 网页未知只计一个原因。只有明确的网络错误才从通用 load_failed 中区分出来。 */
function detailUnknownReason(result: IsolatedProbeResult): ProbeUnknownReason | null {
  if (!result.web) return null;
  const reason = pageUnknownReason(result.web, 'page_timeout');
  if (reason !== 'load_failed') return reason;
  const reasons = result.unknownReasons;
  if (reasons.includes('egress_before_unverified')) {
    if (reasons.includes('request_timeout')) return 'egress_timeout';
    if (reasons.some((code) => ['request_network', 'http_502', 'http_503', 'http_504'].includes(code))) {
      return 'egress_network';
    }
    return 'egress_unverified';
  }
  const page = result.records.find((record) => record.kind === 'web');
  if (page?.attribution === 'verified' && page.transientPageFailure) return 'page_network';
  if (result.attribution === 'unknown' && page?.attribution !== 'verified') return 'attribution_unverified';
  return 'load_failed';
}

function buildProbedSample(input: {
  taskId: TaskId | null;
  sourceId: string;
  listVersion: number;
  nodeKey: string;
  nodeLabel: string;
  observedAt: string;
  web: WebVerdict | null;
  egress: EgressObservation;
  latency: LatencyObservation;
  eligibility: RankingEligibility;
  nonSelectedReason: NonSelectedReason | null;
  result: IsolatedProbeResult;
  labeler: ExitLabeler;
}): SanitizedProbeSample {
  const counts = emptyRequestCounts();
  for (const record of input.result.records) {
    const attempts =
      Number.isInteger(record.attempts) && record.attempts >= 0 ? record.attempts : 1;
    counts[record.kind] += attempts;
    counts.total += attempts;
  }
  return {
    schemaVersion: 1,
    taskId: input.taskId,
    sourceId: input.sourceId,
    listVersion: input.listVersion,
    nodeKey: input.nodeKey,
    nodeLabel: input.nodeLabel,
    observedAt: input.observedAt,
    attribution: input.result.attribution,
    retryCount: 0,
    unknownReason: detailUnknownReason(input.result),
    unknownReasons: sanitizeUnknownReasons(input.result.unknownReasons),
    probeErrorCode:
      input.result.error === null ? null : sanitizeReasonCode(input.result.error.code),
    web:
      input.web === null
        ? null
        : { kind: input.web.kind, reason: input.web.reason, observedAt: input.web.observedAt },
    egress: sanitizedEgress(input.egress, input.labeler),
    latency: cloneLatency(input.latency),
    eligibility: input.eligibility,
    nonSelectedReason: input.nonSelectedReason,
    timing: { queueWaitMs: null, cleanupMs: null, ...input.result.timing },
    requestCounts: counts,
  };
}

const defaultNow = (): Date => new Date();

/**
 * 单节点检测流程：
 * 1. 静态格式评估：明确不兼容直接排除、转换器异常记未知，均不进入探测，出口/延迟为未观测；
 * 2. 兼容候选在同一绑定下先做 Mihomo 延迟预筛，再依次查询出口、检测页面、复核出口。
 *    关闭预筛时，Mihomo 延迟放在出口复核之后。
 * 3. 网页可访问时按「出口可核实 → 前后 IP 一致 → 地区已知 → 延迟有效」计算排名资格，
 *    保留网页通过结论；网页未通过时不以排名资格覆盖网页原因；
 * 4. 输出绑定来源/节点/版本的 NodeAssessment 与脱敏采样记录。
 */
export async function detectNodeCandidate(
  options: DetectCandidateOptions,
): Promise<DetectedCandidate> {
  const now = options.now ?? defaultNow;
  const observedAtNow = now().toISOString();
  const labeler = options.exitLabeler ?? new ExitLabeler();
  const nodeLabel = options.nodeLabel ?? 'N1';

  let candidate: CandidateNode;
  if (options.candidate !== undefined) {
    candidate = options.candidate;
  } else if (options.rawNode !== undefined) {
    const restored = candidateFromRawNode(options.sourceId, options.rawNode);
    if (!restored.ok) {
      // 无法从缓存节点还原时按转换异常处理：记未知、不进入探测、不误报访问受限。
      return buildStaticSkip({
        taskId: options.taskId ?? null,
        sourceId: options.sourceId,
        listVersion: options.listVersion,
        nodeKey: options.rawNode.nodeKey,
        nodeName: options.rawNode.name,
        eligibility: { state: 'unconfirmed', reason: 'conversion_error' },
        nodeLabel,
        observedAt: observedAtNow,
      });
    }
    candidate = restored.node;
  } else {
    throw new TypeError('单节点检测需要 candidate 或 rawNode');
  }

  const evaluation = evaluateNodeFormat(candidate, options.formatAdapters);
  if (evaluation.eligibility.state !== 'eligible') {
    return buildStaticSkip({
      taskId: options.taskId ?? null,
      sourceId: options.sourceId,
      listVersion: options.listVersion,
      nodeKey: candidate.nodeKey,
      nodeName: candidate.name,
      eligibility: evaluation.eligibility,
      nodeLabel,
      observedAt: observedAtNow,
    });
  }

  const compatibility = compatibilityFromFormatEvaluation(evaluation);
  const resolvedWeb = resolveWebTarget(options.targets, options.pageTimeoutMs);
  const webConfig: WebProbeConfig = {
    targetUrl: resolvedWeb.targetUrl,
    timeoutMs: resolvedWeb.timeoutMs,
  };
  if (resolvedWeb.settleMs !== undefined) webConfig.settleMs = resolvedWeb.settleMs;
  if (resolvedWeb.probeText !== undefined) webConfig.probeText = resolvedWeb.probeText;
  if (resolvedWeb.executablePath !== undefined) webConfig.executablePath = resolvedWeb.executablePath;
  if (resolvedWeb.launchArgs !== undefined) webConfig.launchArgs = resolvedWeb.launchArgs;
  if (options.webRun !== undefined) {
    const webRun = options.webRun;
    webConfig.run = (context) => webRun(context);
  }

  const request: IsolatedProbeRequest = {
    egress: options.targets.egress,
    latency: options.targets.latency,
    web: webConfig,
  };
  if (options.resolveRegion !== undefined) request.resolveRegion = options.resolveRegion;
  if (options.onRecord !== undefined) request.onRecord = options.onRecord;
  if (options.monitorIntervalMs !== undefined) request.monitorIntervalMs = options.monitorIntervalMs;
  if (options.signal !== undefined) request.signal = options.signal;
  if (options.now !== undefined) request.now = options.now;

  let result: IsolatedProbeResult;
  try {
    result = await options.prober.probe(candidate, request);
  } catch {
    result = synthesizeProbeException(candidate.nodeKey, now);
  }

  const egress = normalizeObservationEgress(result.egress);
  const latency = result.latency;
  const web = result.web;
  const eligibility = determineAssessmentEligibility(web, egress, latency, compatibility, result.prefilterRejection);
  const nonSelectedReason = determineNonSelectedReason(web, eligibility);
  const observedAt = web?.observedAt ?? now().toISOString();

  const assessment: NodeAssessment = {
    node: {
      sourceId: options.sourceId,
      nodeKey: candidate.nodeKey,
      listVersion: options.listVersion,
    },
    nodeName: candidate.name,
    web: cloneWeb(web),
    egress,
    latency: cloneLatency(latency),
    eligibility,
  };
  const sample = buildProbedSample({
    taskId: options.taskId ?? null,
    sourceId: options.sourceId,
    listVersion: options.listVersion,
    nodeKey: candidate.nodeKey,
    nodeLabel,
    observedAt,
    web,
    egress,
    latency,
    eligibility,
    nonSelectedReason,
    result,
    labeler,
  });

  return {
    assessment,
    nonSelectedReason,
    observedAt,
    sample,
    probeResult: result,
    staticSkipped: false,
  };
}

export interface TimedOutDetectionInput {
  taskId?: TaskId | null;
  sourceId: string;
  listVersion: number;
  rawNode: RawNode;
  nodeLabel: string;
  exitLabeler?: ExitLabeler;
  now?: () => Date;
  elapsedMs?: number | null;
  reason?: 'item_timeout' | 'page_timeout';
  verifiedWeb?: WebVerdict | null;
}

/** 只保留截止前已核实归属的网页结论。出口和延迟一律不采信，禁止凭迟到结果入选。 */
export function createTimedOutDetection(input: TimedOutDetectionInput): DetectedCandidate {
  const now = input.now ?? defaultNow;
  const web: WebVerdict = input.verifiedWeb ?? { kind: 'unknown', reason: 'timeout', observedAt: now().toISOString() };
  const observedAt = web.observedAt;
  const reason = input.reason ?? 'item_timeout';
  const eligibility: RankingEligibility = {
    state: 'unconfirmed',
    reason: 'egress_unverifiable',
  };
  const assessment: NodeAssessment = {
    node: {
      sourceId: input.sourceId,
      nodeKey: input.rawNode.nodeKey,
      listVersion: input.listVersion,
    },
    nodeName: input.rawNode.name,
    web: cloneWeb(web),
    egress: { state: 'unverifiable' },
    latency: { state: 'failed' },
    eligibility,
  };
  const nonSelectedReason = determineNonSelectedReason(web, eligibility);
  const timing = emptyTiming();
  if (typeof input.elapsedMs === 'number' && Number.isFinite(input.elapsedMs)) {
    timing.totalMs = Math.max(0, input.elapsedMs);
  }
  const sample: SanitizedProbeSample = {
    schemaVersion: 1,
    taskId: input.taskId ?? null,
    sourceId: input.sourceId,
    listVersion: input.listVersion,
    nodeKey: input.rawNode.nodeKey,
    nodeLabel: input.nodeLabel,
    observedAt,
    attribution: 'unknown',
    retryCount: 0,
    unknownReason: pageUnknownReason(web, reason),
    unknownReasons: [reason],
    probeErrorCode: null,
    web: cloneWeb(web),
    egress: { state: 'unverifiable' },
    latency: { state: 'failed' },
    eligibility,
    nonSelectedReason,
    timing,
    requestCounts: emptyRequestCounts(),
  };
  return {
    assessment,
    nonSelectedReason,
    observedAt,
    sample,
    probeResult: null,
    staticSkipped: false,
  };
}
