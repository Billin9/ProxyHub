import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  EgressObservation,
  LatencyObservation,
  NonSelectedReason,
  WebVerdict,
} from '@proxyhub/contracts';
import type { AttributionRecord, IsolatedProbeResult } from '../src/probe/probe-attribution.ts';
import type { CandidateNode, FormatAdapters } from '../src/nodes/index.ts';
import { rankRound } from '../src/ranking/index.ts';
import {
  candidateFromRawNode,
  compatibilityFromFormatEvaluation,
  createTimedOutDetection,
  detectNodeCandidate,
  type DetectedCandidate,
} from '../src/pipeline/single-node.ts';
import { evaluateNodeFormat } from '../src/nodes/evaluate.ts';
import { ExitLabeler, summarizeSamples } from '../src/pipeline/sanitized-sample.ts';
import {
  DEFAULT_BROWSER_CONCURRENCY,
  DEFAULT_LIGHTWEIGHT_CONCURRENCY,
  DEFAULT_MAX_PAGES_PER_NODE,
  DEFAULT_PAGE_TIMEOUT_MS,
  type NodeCandidateProber,
  type PipelineTargets,
} from '../src/pipeline/types.ts';
import {
  makeCandidate,
  rawNodeOf,
  PIPELINE_T0,
} from './helpers/pipeline-test-helpers.ts';

const TARGETS: PipelineTargets = {
  egress: { url: 'http://stub.invalid/stub/ip', timeoutMs: 2_000 },
  latency: { url: 'http://stub.invalid/stub/delay', timeoutMs: 1_000 },
};

const OBSERVED_AT = '2026-12-17T00:00:01.000Z';

function attributionRecord(
  kind: AttributionRecord['kind'],
  phase: AttributionRecord['phase'],
  nodeId: string,
  detail: { exitIp?: string | null; measuredDelayMs?: number | null; attribution?: AttributionRecord['attribution'] } = {},
): AttributionRecord {
  return {
    kind,
    phase,
    nodeId,
    leaseId: 'lease-1',
    probeId: `probe-${kind}-${phase ?? 'single'}`,
    proxyName: 'phprobe_node_1',
    listenerPort: 18001,
    configVersion: 1,
    startedAt: OBSERVED_AT,
    finishedAt: OBSERVED_AT,
    durationMs: 10,
    attribution: detail.attribution ?? 'verified',
    unknownReasons: [],
    httpStatus: 200,
    exitIp: detail.exitIp ?? null,
    probeIdEchoed: kind === 'egress' ? true : null,
    measuredDelayMs: detail.measuredDelayMs ?? null,
    error: null,
    attempts: 1,
    previousProbeIds: [],
  };
}

function makeIsolatedResult(
  nodeId: string,
  overrides: {
    web?: WebVerdict | null;
    egress?: EgressObservation;
    latency?: LatencyObservation;
    attribution?: IsolatedProbeResult['attribution'];
    unknownReasons?: string[];
    records?: AttributionRecord[];
    error?: IsolatedProbeResult['error'];
    timing?: Partial<IsolatedProbeResult['timing']>;
  } = {},
): IsolatedProbeResult {
  const egress: EgressObservation =
    overrides.egress ?? {
      state: 'observed',
      beforeIp: '203.0.113.210',
      afterIp: '203.0.113.210',
      regionCode: 'jp',
    };
  const latency: LatencyObservation = overrides.latency ?? { state: 'measured', ms: 42 };
  const web: WebVerdict =
    overrides.web === undefined
      ? { kind: 'accessible', reason: null, observedAt: OBSERVED_AT }
      : (overrides.web as WebVerdict);
  const beforeIp = egress.state === 'observed' ? egress.beforeIp : null;
  const afterIp = egress.state === 'observed' ? egress.afterIp : null;
  const records =
    overrides.records ??
    [
      attributionRecord('egress', 'before', nodeId, { exitIp: beforeIp }),
      attributionRecord('web', null, nodeId),
      attributionRecord('egress', 'after', nodeId, { exitIp: afterIp }),
      attributionRecord('latency', null, nodeId, {
        measuredDelayMs: latency.state === 'measured' ? latency.ms : null,
      }),
    ];
  return {
    nodeId,
    attribution: overrides.attribution ?? 'verified',
    unknownReasons: overrides.unknownReasons ?? [],
    egress,
    latency,
    web: overrides.web === null ? null : web,
    timing: {
      egressBeforeMs: 11,
      egressAfterMs: 13,
      webMs: 321,
      latencyWallMs: 47,
      mihomoLatencyMs: latency.state === 'measured' ? latency.ms : null,
      totalMs: 400,
      ...overrides.timing,
    },
    egressIps: { before: beforeIp, after: afterIp },
    records,
    binding: {
      leaseId: 'lease-1',
      proxyName: 'phprobe_node_1',
      listenerName: 'phprobe_in_1',
      listenerPort: 18001,
      configVersion: 1,
    },
    release: null,
    releaseError: null,
    error: overrides.error ?? null,
  };
}

function makeFakeProber(
  run: (candidate: CandidateNode) => IsolatedProbeResult | Promise<IsolatedProbeResult>,
): NodeCandidateProber & { calls: CandidateNode[] } {
  const calls: CandidateNode[] = [];
  return {
    calls,
    async probe(candidate) {
      calls.push(candidate);
      return await run(candidate);
    },
  };
}

async function detectWithResult(
  candidate: CandidateNode,
  result: IsolatedProbeResult | ((candidate: CandidateNode) => IsolatedProbeResult),
  overrides: { formatAdapters?: FormatAdapters; nodeLabel?: string; exitLabeler?: ExitLabeler } = {},
): Promise<{ detection: DetectedCandidate; calls: CandidateNode[] }> {
  const prober = makeFakeProber((input) =>
    typeof result === 'function' ? result(input) : result,
  );
  const detection = await detectNodeCandidate({
    taskId: 'task-1',
    sourceId: candidate.sourceId,
    listVersion: 3,
    candidate,
    targets: TARGETS,
    prober,
    nodeLabel: overrides.nodeLabel ?? 'N1',
    ...(overrides.formatAdapters !== undefined ? { formatAdapters: overrides.formatAdapters } : {}),
    ...(overrides.exitLabeler !== undefined ? { exitLabeler: overrides.exitLabeler } : {}),
  });
  return { detection, calls: prober.calls };
}

test('首版默认参数：轻量并发 12、浏览器并发 2、同节点 1 页、单页 30 秒', () => {
  assert.equal(DEFAULT_LIGHTWEIGHT_CONCURRENCY, 12);
  assert.equal(DEFAULT_BROWSER_CONCURRENCY, 2);
  assert.equal(DEFAULT_MAX_PAGES_PER_NODE, 1);
  assert.equal(DEFAULT_PAGE_TIMEOUT_MS, 30_000);
});

test('明确不兼容候选直接排除，不进入探测且出口/地区为未观测', async () => {
  const candidate = makeCandidate('src-a', { index: 0, protocol: 'hysteria2' });
  const prober = makeFakeProber(() => {
    throw new Error('不应进入探测');
  });
  const detection = await detectNodeCandidate({
    taskId: 'task-static',
    sourceId: 'src-a',
    listVersion: 2,
    candidate,
    targets: TARGETS,
    prober,
  });
  assert.equal(prober.calls.length, 0);
  assert.equal(detection.staticSkipped, true);
  assert.equal(detection.probeResult, null);
  assert.equal(detection.assessment.web, null);
  assert.deepEqual(detection.assessment.egress, { state: 'not_observed' });
  assert.deepEqual(detection.assessment.latency, { state: 'not_observed' });
  assert.deepEqual(detection.assessment.eligibility, {
    state: 'ineligible',
    reason: 'protocol_incompatible',
  });
  assert.equal(detection.nonSelectedReason, 'protocol_incompatible');
  assert.deepEqual(detection.assessment.node, {
    sourceId: 'src-a',
    nodeKey: candidate.nodeKey,
    listVersion: 2,
  });
  assert.equal(detection.sample.attribution, 'not_probed');
  assert.deepEqual(detection.sample.egress, { state: 'not_observed' });
  assert.deepEqual(detection.sample.latency, { state: 'not_observed' });
  assert.deepEqual(detection.sample.requestCounts, { egress: 0, web: 0, latency: 0, total: 0 });
  assert.equal(detection.sample.timing, null);
  assert.equal(detection.sample.nonSelectedReason, 'protocol_incompatible');
});

test('转换器异常记为未知而非访问受限，静态跳过且不探测', async () => {
  const candidate = makeCandidate('src-a', { index: 0 });
  const prober = makeFakeProber(() => {
    throw new Error('不应进入探测');
  });
  const adapters: FormatAdapters = {
    clash: () => {
      throw new Error('转换器内部异常');
    },
  };
  const detection = await detectNodeCandidate({
    taskId: 'task-conv',
    sourceId: 'src-a',
    listVersion: 1,
    candidate,
    targets: TARGETS,
    prober,
    formatAdapters: adapters,
  });
  assert.equal(prober.calls.length, 0);
  assert.equal(detection.staticSkipped, true);
  assert.equal(detection.assessment.web, null);
  assert.deepEqual(detection.assessment.egress, { state: 'not_observed' });
  assert.deepEqual(detection.assessment.latency, { state: 'not_observed' });
  assert.deepEqual(detection.assessment.eligibility, {
    state: 'unconfirmed',
    reason: 'conversion_error',
  });
  assert.equal(detection.nonSelectedReason, 'web_unknown');
  assert.equal(detection.sample.attribution, 'not_probed');
  assert.equal(detection.sample.web, null);

  // 排名侧把它计为暂时无法确认，不能误报为访问受限。
  const ranking = rankRound([
    {
      node: detection.assessment.node,
      name: detection.assessment.nodeName,
      web: detection.assessment.web,
      egress: detection.assessment.egress,
      latency: detection.assessment.latency,
      compatibility: { clash: 'conversion_error', qx: 'compatible' },
    },
  ]);
  assert.equal(ranking.candidates[0]?.webState, 'unknown');
  assert.equal(ranking.candidates[0]?.reason, 'web_unknown');
  assert.equal(ranking.summary.webRestrictedCount, 0);
  const conversionSummary = summarizeSamples([detection.sample]);
  assert.equal(conversionSummary.webUnknownCount, 1);
  assert.equal(conversionSummary.webRestrictedCount, 0);
  assert.equal(conversionSummary.webNotProbedCount, 0);
});

test('格式兼容性映射与 PH06 评估一致', () => {
  const compatible = makeCandidate('src-a', { index: 0 });
  const incompatible = makeCandidate('src-a', { index: 1, protocol: 'hysteria2' });
  const okEval = evaluateNodeFormat(compatible);
  const badEval = evaluateNodeFormat(incompatible);
  assert.deepEqual(compatibilityFromFormatEvaluation(okEval), {
    clash: 'compatible',
    qx: 'compatible',
  });
  assert.deepEqual(compatibilityFromFormatEvaluation(badEval), {
    clash: 'compatible',
    qx: 'incompatible',
  });
});

test('缓存节点无法还原或摘要不一致时按转换异常记未知，不探测', async () => {
  const candidate = makeCandidate('src-a', { index: 0 });
  const raw = rawNodeOf(candidate);
  const tampered = { ...raw, nodeKey: 'a'.repeat(64) };
  const prober = makeFakeProber(() => {
    throw new Error('不应进入探测');
  });
  const detection = await detectNodeCandidate({
    taskId: 'task-restore',
    sourceId: 'src-a',
    listVersion: 1,
    rawNode: tampered,
    targets: TARGETS,
    prober,
  });
  assert.equal(prober.calls.length, 0);
  assert.equal(detection.staticSkipped, true);
  assert.equal(detection.assessment.web, null);
  assert.deepEqual(detection.assessment.eligibility, {
    state: 'unconfirmed',
    reason: 'conversion_error',
  });
  assert.equal(detection.nonSelectedReason, 'web_unknown');
  assert.equal(detection.assessment.node.nodeKey, 'a'.repeat(64));

  const restored = candidateFromRawNode('src-a', raw);
  assert.equal(restored.ok, true);
  if (restored.ok) assert.equal(restored.node.nodeKey, candidate.nodeKey);
});

test('单节点完整流程：网页前后出口、地区、Mihomo 毫秒与脱敏采样记录', async () => {
  const candidate = makeCandidate('src-a', {
    index: 0,
    name: '敏感节点名-不要外泄',
    server: '93.184.216.34',
    password: 'super-secret-password',
  });
  const result = makeIsolatedResult(candidate.nodeKey);
  const labeler = new ExitLabeler();
  const { detection, calls } = await detectWithResult(candidate, result, {
    nodeLabel: 'N7',
    exitLabeler: labeler,
  });
  assert.equal(calls.length, 1);
  assert.equal(detection.staticSkipped, false);
  assert.deepEqual(detection.assessment.node, {
    sourceId: 'src-a',
    nodeKey: candidate.nodeKey,
    listVersion: 3,
  });
  assert.equal(detection.assessment.nodeName, candidate.name);
  assert.equal(detection.assessment.web?.kind, 'accessible');
  assert.deepEqual(detection.assessment.egress, {
    state: 'observed',
    beforeIp: '203.0.113.210',
    afterIp: '203.0.113.210',
    regionCode: 'jp',
  });
  assert.deepEqual(detection.assessment.latency, { state: 'measured', ms: 42 });
  assert.deepEqual(detection.assessment.eligibility, { state: 'eligible' });
  assert.equal(detection.nonSelectedReason, null);

  // 排名只取 Mihomo 延迟（42ms），其余耗时只进入采样记录。
  assert.equal(detection.sample.timing?.webMs, 321);
  assert.equal(detection.sample.timing?.latencyWallMs, 47);
  assert.equal(detection.sample.timing?.mihomoLatencyMs, 42);
  assert.deepEqual(detection.sample.latency, { state: 'measured', ms: 42 });
  assert.equal(detection.sample.attribution, 'verified');
  assert.deepEqual(detection.sample.requestCounts, { egress: 2, web: 1, latency: 1, total: 4 });
  assert.deepEqual(detection.sample.egress, {
    state: 'observed',
    beforeLabel: 'E1',
    afterLabel: 'E1',
    sameExit: true,
    regionCode: 'jp',
  });
  assert.equal(detection.sample.nodeKey, candidate.nodeKey);
  assert.equal(detection.sample.nodeLabel, 'N7');
  assert.equal(detection.sample.taskId, 'task-1');
  assert.equal(detection.sample.sourceId, 'src-a');
  assert.equal(detection.sample.listVersion, 3);

  // 脱敏：节点名、服务器、密码、原始出口 IP 均不得出现在采样记录中。
  const serialized = JSON.stringify(detection.sample);
  assert.equal(serialized.includes('敏感节点名'), false);
  assert.equal(serialized.includes('93.184.216.34'), false);
  assert.equal(serialized.includes('super-secret-password'), false);
  assert.equal(serialized.includes('203.0.113.210'), false);
  assert.equal(serialized.includes('probe-egress'), false);

  const summary = summarizeSamples([detection.sample]);
  assert.equal(summary.nodeCount, 1);
  assert.equal(summary.probedNodeCount, 1);
  assert.equal(summary.requestCount, 4);
  assert.equal(summary.webAccessibleCount, 1);
  assert.equal(summary.rankedEligibleCount, 1);
  assert.equal(summary.exitLabelCount, 1);
});

test('网页通过后按顺序区分出口无法确认、IP 变化、地区未知与延迟失败，并保留网页结论', async () => {
  const candidate = makeCandidate('src-a', { index: 0 });
  const cases: Array<{
    name: string;
    overrides: Parameters<typeof makeIsolatedResult>[1];
    reason: string;
    nonSelectedReason: NonSelectedReason;
  }> = [
    {
      name: '出口无法确认优先于其他项',
      overrides: {
        egress: { state: 'unverifiable' },
        latency: { state: 'failed' },
        unknownReasons: ['egress_after_unverified'],
        attribution: 'unknown',
      },
      reason: 'egress_unverifiable',
      nonSelectedReason: 'egress_unverifiable',
    },
    {
      name: 'IP 变化优先于地区未知与延迟失败',
      overrides: {
        egress: {
          state: 'observed',
          beforeIp: '203.0.113.210',
          afterIp: '203.0.113.212',
          regionCode: null,
        },
        latency: { state: 'failed' },
      },
      reason: 'egress_changed',
      nonSelectedReason: 'egress_changed',
    },
    {
      name: '地区未知优先于延迟失败',
      overrides: {
        egress: {
          state: 'observed',
          beforeIp: '203.0.113.210',
          afterIp: '203.0.113.210',
          regionCode: null,
        },
        latency: { state: 'failed' },
      },
      reason: 'region_unknown',
      nonSelectedReason: 'region_unknown',
    },
    {
      name: '延迟失败',
      overrides: { latency: { state: 'failed' } },
      reason: 'latency_failed',
      nonSelectedReason: 'latency_failed',
    },
  ];

  for (const item of cases) {
    const { detection } = await detectWithResult(candidate, makeIsolatedResult(candidate.nodeKey, item.overrides));
    assert.equal(detection.assessment.web?.kind, 'accessible', `${item.name}：网页通过结论保留`);
    assert.deepEqual(
      detection.assessment.eligibility,
      { state: 'unconfirmed', reason: item.reason },
      item.name,
    );
    assert.equal(detection.nonSelectedReason, item.nonSelectedReason, item.name);
  }

  // 前后 IP 不同时采样记录也标记 sameExit=false，两个出口标签不同。
  const changed = await detectWithResult(candidate, makeIsolatedResult(candidate.nodeKey, {
    egress: {
      state: 'observed',
      beforeIp: '203.0.113.210',
      afterIp: '203.0.113.212',
      regionCode: 'jp',
    },
  }));
  assert.deepEqual(changed.detection.sample.egress, {
    state: 'observed',
    beforeLabel: 'E1',
    afterLabel: 'E2',
    sameExit: false,
    regionCode: 'jp',
  });
});

test('单独切换 Gemini 地区不影响判定、分组与排名资格', async () => {
  const candidate = makeCandidate('src-a', { index: 0 });
  const first = await detectWithResult(
    candidate,
    makeIsolatedResult(candidate.nodeKey, {
      web: { kind: 'accessible', reason: null, observedAt: OBSERVED_AT },
    }),
  );
  const second = await detectWithResult(
    candidate,
    makeIsolatedResult(candidate.nodeKey, {
      // 模拟页面地区字段变化：网页判定仍为可访问，无地区字段进入判定模型。
      web: { kind: 'accessible', reason: null, observedAt: '2026-12-17T00:00:02.000Z' },
    }),
  );
  assert.equal(first.detection.assessment.eligibility.state, 'eligible');
  assert.deepEqual(second.detection.assessment.eligibility, { state: 'eligible' });
  assert.equal(first.detection.assessment.egress.state, 'observed');
  assert.equal(second.detection.assessment.egress.state, 'observed');
  if (
    first.detection.assessment.egress.state === 'observed' &&
    second.detection.assessment.egress.state === 'observed'
  ) {
    assert.equal(first.detection.assessment.egress.regionCode, 'jp');
    assert.equal(second.detection.assessment.egress.regionCode, 'jp');
  }
  assert.equal(second.detection.nonSelectedReason, null);
});

test('归属不明一律归为暂时无法确认，不误报访问受限', async () => {
  const candidate = makeCandidate('src-a', { index: 0 });
  const result = makeIsolatedResult(candidate.nodeKey, {
    attribution: 'unknown',
    unknownReasons: ['proxy_missing: 节点代理 phprobe_node_1 不存在', 'before:binding_lost'],
    web: { kind: 'unknown', reason: 'load_failed', observedAt: OBSERVED_AT },
    egress: { state: 'unverifiable' },
    latency: { state: 'failed' },
    error: { code: 'acquire_failed', message: '内部错误详情不应外泄', reason: null },
  });
  const { detection } = await detectWithResult(candidate, result);
  assert.equal(detection.assessment.web?.kind, 'unknown');
  assert.equal(detection.assessment.web?.reason, 'load_failed');
  assert.deepEqual(detection.assessment.egress, { state: 'unverifiable' });
  assert.deepEqual(detection.assessment.latency, { state: 'failed' });
  assert.deepEqual(detection.assessment.eligibility, {
    state: 'unconfirmed',
    reason: 'egress_unverifiable',
  });
  assert.equal(detection.nonSelectedReason, 'web_unknown');
  assert.deepEqual(detection.sample.unknownReasons, ['proxy_missing', 'before:binding_lost']);
  assert.equal(detection.sample.probeErrorCode, 'acquire_failed');
  assert.equal(JSON.stringify(detection.sample).includes('内部错误详情'), false);
});

test('探测后端抛异常时按未知处理并继续，不影响其他候选', async () => {
  const candidate = makeCandidate('src-a', { index: 0 });
  const prober = makeFakeProber(() => {
    throw new Error('内部堆栈与密钥不应外泄');
  });
  const detection = await detectNodeCandidate({
    taskId: 'task-throw',
    sourceId: 'src-a',
    listVersion: 1,
    candidate,
    targets: TARGETS,
    prober,
  });
  assert.equal(detection.assessment.web?.kind, 'unknown');
  assert.equal(detection.assessment.web?.reason, 'load_failed');
  assert.deepEqual(detection.assessment.egress, { state: 'unverifiable' });
  assert.deepEqual(detection.assessment.latency, { state: 'failed' });
  assert.equal(detection.nonSelectedReason, 'web_unknown');
  assert.equal(detection.sample.attribution, 'unknown');
  assert.deepEqual(detection.sample.unknownReasons, ['probe_exception']);
  assert.equal(detection.sample.probeErrorCode, 'probe_exception');
  assert.equal(JSON.stringify(detection.sample).includes('内部堆栈'), false);
});

test('单项超时结果记为暂时无法确认 timeout，不写入迟到探测值', () => {
  const candidate = makeCandidate('src-a', { index: 0 });
  const detection = createTimedOutDetection({
    taskId: 'task-timeout',
    sourceId: 'src-a',
    listVersion: 1,
    rawNode: rawNodeOf(candidate),
    nodeLabel: 'N2',
    now: () => new Date(PIPELINE_T0),
    elapsedMs: 30_001,
  });
  assert.equal(detection.assessment.web?.kind, 'unknown');
  assert.equal(detection.assessment.web?.reason, 'timeout');
  assert.deepEqual(detection.assessment.egress, { state: 'unverifiable' });
  assert.deepEqual(detection.assessment.latency, { state: 'failed' });
  assert.equal(detection.nonSelectedReason, 'web_unknown');
  assert.equal(detection.sample.attribution, 'unknown');
  assert.deepEqual(detection.sample.unknownReasons, ['item_timeout']);
  assert.equal(detection.sample.timing?.totalMs, 30_001);
  assert.equal(detection.sample.nodeLabel, 'N2');
});

test('语义相同但写法不同的 IPv6 出口不因文本差异误判为 IP 变化', async () => {
  const candidate = makeCandidate('src-a', { index: 0 });
  const result = makeIsolatedResult(candidate.nodeKey, {
    egress: {
      state: 'observed',
      beforeIp: '2001:db8::1',
      afterIp: '2001:0db8:0:0:0:0:0:1',
      regionCode: 'jp',
    },
  });
  const { detection } = await detectWithResult(candidate, result);
  assert.equal(detection.assessment.eligibility.state, 'eligible');
  assert.equal(detection.assessment.egress.state, 'observed');
  if (detection.assessment.egress.state === 'observed') {
    assert.equal(detection.assessment.egress.beforeIp, detection.assessment.egress.afterIp);
  }
  assert.equal(detection.sample.egress.state, 'observed');
  if (detection.sample.egress.state === 'observed') {
    assert.equal(detection.sample.egress.sameExit, true);
    assert.equal(detection.sample.egress.beforeLabel, detection.sample.egress.afterLabel);
  }
});
