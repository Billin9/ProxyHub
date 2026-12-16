import type { NodeAssessment, RankingEligibility, SourceListVersion } from '@proxyhub/contracts';
import { toClashProxy } from './clash.ts';
import { describeError } from './helpers.ts';
import { toQxServerLine } from './qx.ts';
import { buildShadowrocketSingleNodeExport } from './shadowrocket.ts';
import {
  NodeCompatibilityError,
  type CandidateNode,
  type ClientCheckResult,
  type ConversionOptions,
  type FormatAdapters,
  type NodeFormatEvaluation,
  type ShadowrocketDisabledExport,
  type ShadowrocketSingleNodeExport,
} from './types.ts';

/** 未实际探测的出口与地区在界面显示的文字。 */
export const NOT_OBSERVED_LABEL = '未观测';

function incompatibleFromFailure(error: NodeCompatibilityError): ClientCheckResult {
  const failure = error.failure;
  return failure.parameter === undefined
    ? { status: 'incompatible', code: failure.code, message: failure.message }
    : {
        status: 'incompatible',
        code: failure.code,
        message: failure.message,
        parameter: failure.parameter,
      };
}

function runClientCheck(run: () => unknown): ClientCheckResult {
  try {
    run();
    return { status: 'ok' };
  } catch (error) {
    if (error instanceof NodeCompatibilityError) return incompatibleFromFailure(error);
    return { status: 'conversion_failed', message: describeError(error) };
  }
}

function disabledExportFromError(node: CandidateNode, error: unknown): ShadowrocketDisabledExport {
  if (error instanceof NodeCompatibilityError) {
    const failure = error.failure;
    return {
      enabled: false,
      disabledReason:
        failure.parameter === undefined
          ? { code: failure.code, message: failure.message, protocol: failure.protocol }
          : {
              code: failure.code,
              message: failure.message,
              protocol: failure.protocol,
              parameter: failure.parameter,
            },
    };
  }
  return {
    enabled: false,
    disabledReason: {
      code: 'conversion_failed',
      message: `Shadowrocket 转换异常：${describeError(error)}`,
      protocol: node.protocol,
    },
  };
}

function checkShadowrocketExport(exported: ShadowrocketSingleNodeExport): ClientCheckResult {
  if (exported.enabled) return { status: 'ok' };
  const reason = exported.disabledReason;
  if (reason.code === 'conversion_failed') {
    return { status: 'conversion_failed', message: reason.message };
  }
  return reason.parameter === undefined
    ? { status: 'incompatible', code: reason.code, message: reason.message }
    : {
        status: 'incompatible',
        code: reason.code,
        message: reason.message,
        parameter: reason.parameter,
      };
}

/**
 * 排名资格：Clash Provider 与 QX Server Remote 都能无损表达才 eligible。
 * 任一明确不兼容 → ineligible/protocol_incompatible（明确落选）；
 * 两者均无明确不兼容但转换器异常 → unconfirmed/conversion_error（无法确认，不得判为受限）。
 */
export function deriveFormatRankingEligibility(
  clash: ClientCheckResult,
  qx: ClientCheckResult,
): RankingEligibility {
  if (clash.status === 'incompatible' || qx.status === 'incompatible') {
    return { state: 'ineligible', reason: 'protocol_incompatible' };
  }
  if (clash.status === 'conversion_failed' || qx.status === 'conversion_failed') {
    return { state: 'unconfirmed', reason: 'conversion_error' };
  }
  return { state: 'eligible' };
}

/**
 * 评估节点格式：三种客户端转换结果、排名资格与小火箭导出可用性。
 * 静态跳过项不进入探测，观测保持 web=null、出口/延迟=not_observed（界面显示「未观测」）。
 */
export function evaluateNodeFormat(
  node: CandidateNode,
  adapters: FormatAdapters = {},
  options: ConversionOptions = {},
): NodeFormatEvaluation {
  const clashRunner =
    adapters.clash ?? ((target: CandidateNode, opts?: ConversionOptions) => toClashProxy(target, opts));
  const qxRunner =
    adapters.qx ?? ((target: CandidateNode, opts?: ConversionOptions) => toQxServerLine(target, opts));

  const clash = runClientCheck(() => clashRunner(node, options));
  const qx = runClientCheck(() => qxRunner(node, options));

  let shadowrocketExport: ShadowrocketSingleNodeExport;
  try {
    const runner =
      adapters.shadowrocket ??
      ((target: CandidateNode, opts?: ConversionOptions) => buildShadowrocketSingleNodeExport(target, opts));
    shadowrocketExport = runner(node, options);
  } catch (error) {
    shadowrocketExport = disabledExportFromError(node, error);
  }
  const shadowrocket = checkShadowrocketExport(shadowrocketExport);

  return {
    nodeKey: node.nodeKey,
    name: node.name,
    protocol: node.protocol,
    eligibility: deriveFormatRankingEligibility(clash, qx),
    clients: { clash, qx, shadowrocket },
    shadowrocketExport,
    observations: {
      web: null,
      egress: { state: 'not_observed' },
      latency: { state: 'not_observed' },
    },
  };
}

/** 仅返回排名资格，供筛选流程调用。 */
export function classifyNodeFormat(
  node: CandidateNode,
  adapters: FormatAdapters = {},
  options: ConversionOptions = {},
): RankingEligibility {
  const clashRunner =
    adapters.clash ?? ((target: CandidateNode, opts?: ConversionOptions) => toClashProxy(target, opts));
  const qxRunner =
    adapters.qx ?? ((target: CandidateNode, opts?: ConversionOptions) => toQxServerLine(target, opts));
  const clash = runClientCheck(() => clashRunner(node, options));
  const qx = runClientCheck(() => qxRunner(node, options));
  return deriveFormatRankingEligibility(clash, qx);
}

/**
 * 生成尚未探测的候选评估（NodeAssessment）：
 * 静态不兼容或转换异常的节点 web=null，出口与延迟为 not_observed（未观测）。
 */
export function buildUnprobedNodeAssessment(
  node: CandidateNode,
  listVersion: SourceListVersion,
  adapters: FormatAdapters = {},
  options: ConversionOptions = {},
): NodeAssessment {
  const eligibility = classifyNodeFormat(node, adapters, options);
  return {
    node: {
      sourceId: node.sourceId,
      nodeKey: node.nodeKey,
      listVersion,
    },
    nodeName: options.displayName ?? node.name,
    web: null,
    egress: { state: 'not_observed' },
    latency: { state: 'not_observed' },
    eligibility,
  };
}
