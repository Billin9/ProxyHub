import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { IsolatedProbeResult } from '../src/probe/probe-attribution.ts';
import type { CandidateNode, FormatAdapters } from '../src/nodes/index.ts';
import { toClashProxy } from '../src/nodes/index.ts';
import { BrowserPageGate } from '../src/pipeline/concurrency.ts';
import {
  DetectionPipelineExecutor,
  createManagerProber,
  type DetectionPipelineExecutorOptions,
} from '../src/pipeline/executor.ts';
import type { NodeCandidateProber, PageProbe, PipelineTargets } from '../src/pipeline/types.ts';
import type { SanitizedProbeSample, SampleSummary } from '../src/pipeline/sanitized-sample.ts';
import { DetectionScheduler, ManualClock } from '../src/scheduling/index.ts';
import { loadProbeRuntimeConfig } from '../src/runtime/config.ts';
import { PublishingService } from '../src/publishing/index.ts';
import { buildHomeSnapshot } from '../src/home/service.ts';
import { openStorage } from '../src/storage/index.ts';
import type { ProxyHubStorage, RawNode } from '../src/storage/index.ts';
import { createTempStorage } from './storage-test-helpers.ts';
import {
  bindNodeLatency,
  createFakeProbeHarness,
  makeCandidate,
  makeCandidates,
  makeFakeIsolatedResult,
  rawNodeOf,
  stubPageProbe,
  sleep,
  waitUntil,
  PIPELINE_T0,
  type FakeProbeHarness,
} from './helpers/pipeline-test-helpers.ts';
import type { StubNodeBehavior } from './helpers/stub-proxy-listener.ts';

const STUB_TARGETS: PipelineTargets = {
  egress: {
    url: 'http://stub.invalid/stub/ip',
    timeoutMs: 1_500,
    requireProbeIdEcho: true,
  },
  latency: { url: 'http://stub.invalid/stub/delay', timeoutMs: 1_000 },
  web: { targetUrl: 'http://stub.invalid/stub/gemini', timeoutMs: 2_000 },
};

const REGION_BY_IP: Record<string, string> = {
  '203.0.113.210': 'jp',
  '203.0.113.211': 'us',
  '203.0.113.212': 'sg',
  '203.0.113.213': 'de',
};

function resolveRegionByIp(ip: string): Promise<string | null> {
  return Promise.resolve(REGION_BY_IP[ip] ?? null);
}

function addSourceNodes(storage: ProxyHubStorage, sourceId: string, nodes: RawNode[]): void {
  storage.sources.createSource({
    id: sourceId,
    name: `来源 ${sourceId}`,
    url: `https://${sourceId}.example.com/sub.yaml`,
    enabled: true,
    createdAt: PIPELINE_T0,
  });
  storage.sources.replaceSourceList({
    sourceId,
    expectedListVersion: 0,
    fetchedAt: PIPELINE_T0,
    storedAt: PIPELINE_T0,
    nodes,
  });
}

interface SchedulerRunResult {
  taskId: string;
  endReason: string | null;
}

async function runFullTask(
  storage: ProxyHubStorage,
  executor: DetectionPipelineExecutor,
  options: { roundTimeoutMs?: number; itemTimeoutMs?: number } = {},
): Promise<SchedulerRunResult> {
  const scheduler = new DetectionScheduler({
    storage,
    executor,
    roundTimeoutMs: options.roundTimeoutMs ?? 10_000,
    itemTimeoutMs: options.itemTimeoutMs ?? 5_000,
  });
  scheduler.start();
  try {
    const submit = scheduler.requestFull();
    const taskId = submit.task?.task.id;
    assert.ok(taskId, '全量任务应立即启动');
    await scheduler.waitForIdle();
    await executor.whenIdle();
    const view = scheduler.getTaskView(taskId);
    assert.ok(view);
    return { taskId, endReason: view.task.endReason };
  } finally {
    scheduler.stop();
  }
}

function createExecutor(
  storage: ProxyHubStorage,
  harness: FakeProbeHarness,
  overrides: Partial<DetectionPipelineExecutorOptions> & {
    samples?: SanitizedProbeSample[];
    summaries?: Array<{ taskId: string; samples: SanitizedProbeSample[]; summary: SampleSummary }>;
  } = {},
): DetectionPipelineExecutor {
  const { samples, summaries, ...rest } = overrides;
  const baseProber = createManagerProber(harness.manager, {
    isFailed: () => harness.kernel.failed || harness.manager.failed,
  });
  return new DetectionPipelineExecutor({
    storage,
    prober: baseProber,
    targets: STUB_TARGETS,
    resolveRegion: resolveRegionByIp,
    pageProbe: stubPageProbe,
    monitorIntervalMs: 20,
    abortGraceMs: 100,
    ...rest,
    ...(samples !== undefined
      ? { onSample: (sample: SanitizedProbeSample) => samples.push(sample) }
      : {}),
    ...(summaries !== undefined
      ? {
          onRunSamples: (
            taskId: string,
            runSamples: SanitizedProbeSample[],
            summary: SampleSummary,
          ) => {
            summaries.push({ taskId, samples: [...runSamples], summary });
          },
        }
      : {}),
  });
}

function probeRecordsByKey(storage: ProxyHubStorage, taskId: string) {
  const records = storage.tasks.getProbeRecords(taskId);
  return new Map(records.map((record) => [record.nodeKey, record]));
}

test('静态不兼容排除、转换异常记未知、兼容候选完成网页前后出口/延迟并绑定任务来源与版本', async () => {
  const temp = createTempStorage();
  try {
    const sourceId = 'src-main';
    const compatible = makeCandidate(sourceId, {
      index: 0,
      name: '敏感节点名-secret',
      password: 'super-secret-password',
    });
    const incompatible = makeCandidate(sourceId, { index: 1, protocol: 'hysteria2' });
    const converterError = makeCandidate(sourceId, { index: 2 });
    addSourceNodes(temp.storage, sourceId, [
      rawNodeOf(compatible),
      rawNodeOf(incompatible),
      rawNodeOf(converterError),
    ]);

    const behavior: StubNodeBehavior = {
      exitIp: '203.0.113.210',
      pageKind: 'accessible',
    };
    const behaviors = new Map<string, StubNodeBehavior>([[compatible.nodeKey, behavior]]);
    const harness = createFakeProbeHarness(behaviors);
    bindNodeLatency(harness, behavior, { state: 'measured', ms: 55 });
    try {
      const adapters: FormatAdapters = {
        clash: (node) => {
          if (node.nodeKey === converterError.nodeKey) throw new Error('转换器异常');
          return toClashProxy(node);
        },
      };
      const samples: SanitizedProbeSample[] = [];
      const summaries: Array<{
        taskId: string;
        samples: SanitizedProbeSample[];
        summary: SampleSummary;
      }> = [];
      const executor = createExecutor(temp.storage, harness, {
        formatAdapters: adapters,
        samples,
        summaries,
      });
      const run = await runFullTask(temp.storage, executor);
      assert.equal(run.endReason, 'normal');

      const records = probeRecordsByKey(temp.storage, run.taskId);
      assert.equal(records.size, 3);
      const okRecord = records.get(compatible.nodeKey);
      assert.ok(okRecord);
      assert.deepEqual(okRecord.egress, {
        state: 'observed',
        beforeIp: '203.0.113.210',
        afterIp: '203.0.113.210',
        regionCode: 'jp',
      });
      assert.deepEqual(okRecord.latency, { state: 'measured', ms: 55 });
      assert.deepEqual(okRecord.eligibility, { state: 'eligible' });
      assert.equal(okRecord.nonSelectedReason, null);

      const badRecord = records.get(incompatible.nodeKey);
      assert.ok(badRecord);
      assert.equal(badRecord.web, null);
      assert.deepEqual(badRecord.egress, { state: 'not_observed' });
      assert.deepEqual(badRecord.latency, { state: 'not_observed' });
      assert.deepEqual(badRecord.eligibility, {
        state: 'ineligible',
        reason: 'protocol_incompatible',
      });
      assert.equal(badRecord.nonSelectedReason, 'protocol_incompatible');

      const errorRecord = records.get(converterError.nodeKey);
      assert.ok(errorRecord);
      assert.equal(errorRecord.web, null);
      assert.deepEqual(errorRecord.egress, { state: 'not_observed' });
      assert.deepEqual(errorRecord.latency, { state: 'not_observed' });
      assert.deepEqual(errorRecord.eligibility, {
        state: 'unconfirmed',
        reason: 'conversion_error',
      });
      assert.equal(errorRecord.nonSelectedReason, 'web_unknown');

      // 只有兼容候选发起外连：前/后出口两次 + 页面一次；延迟经控制器接口。
      assert.equal(harness.kit.requests.length, 3);
      assert.equal(
        harness.kit.requests.every((request) => request.nodeId === compatible.nodeKey),
        true,
      );
      assert.equal(
        harness.kit.requests.filter((request) => request.path === '/stub/ip').length,
        2,
      );
      assert.equal(
        harness.kit.requests.filter((request) => request.path === '/stub/gemini').length,
        1,
      );

      const candidates = temp.storage.tasks.getTaskCandidates(run.taskId);
      assert.equal(candidates.length, 1);
      assert.equal(candidates[0]?.node.nodeKey, compatible.nodeKey);
      assert.equal(candidates[0]?.egressIp, '203.0.113.210');
      assert.equal(candidates[0]?.regionCode, 'jp');
      assert.equal(candidates[0]?.latencyMs, 55);

      assert.equal(samples.length, 3);
      const okSample = samples.find((sample) => sample.nodeKey === compatible.nodeKey);
      assert.ok(okSample);
      assert.equal(okSample.attribution, 'verified');
      assert.equal(okSample.nodeLabel.startsWith('N'), true);
      assert.equal(okSample.taskId, run.taskId);
      assert.equal(okSample.sourceId, sourceId);
      assert.equal(okSample.listVersion, 1);
      assert.deepEqual(okSample.requestCounts, { egress: 2, web: 1, latency: 1, total: 4 });
      const serialized = JSON.stringify(samples);
      assert.equal(serialized.includes('敏感节点名'), false);
      assert.equal(serialized.includes('super-secret-password'), false);
      assert.equal(serialized.includes('203.0.113.210'), false);
      assert.equal(serialized.includes('93.184.216.34'), false);
      assert.equal(summaries.length, 1);
      assert.equal(summaries[0]?.summary.nodeCount, 3);
      assert.equal(summaries[0]?.summary.probedNodeCount, 1);
      assert.equal(summaries[0]?.summary.notProbedNodeCount, 2);
      assert.equal(summaries[0]?.summary.requestCount, 4);
      assert.equal(summaries[0]?.summary.webAccessibleCount, 1);

      assert.equal(harness.manager.activeBindings.length, 0);
      assert.equal(executor.stats.recordedSamples, 3);
    } finally {
      await harness.cleanup();
    }
  } finally {
    temp.dispose();
  }
});

test('交错回包：两个受控出口先后延迟返回与第三个出口迟到超时，结果各自归属且迟到回包不污染', async () => {
  const temp = createTempStorage();
  try {
    const sourceId = 'src-interleaved';
    const nodeA = makeCandidate(sourceId, { index: 0, name: 'A' });
    const nodeB = makeCandidate(sourceId, { index: 1, name: 'B' });
    const nodeC = makeCandidate(sourceId, { index: 2, name: 'C' });
    addSourceNodes(temp.storage, sourceId, [
      rawNodeOf(nodeA),
      rawNodeOf(nodeB),
      rawNodeOf(nodeC),
    ]);

    const behaviorA: StubNodeBehavior = {
      exitIp: '203.0.113.210',
      pageKind: 'accessible',
      delayMs: 25,
    };
    const behaviorB: StubNodeBehavior = {
      exitIp: '203.0.113.211',
      pageKind: 'restricted',
      delayMs: 5,
    };
    let lateResponseHandled = false;
    const behaviorC: StubNodeBehavior = {
      exitIp: '203.0.113.212',
      pageKind: 'accessible',
      delayMs: 600,
      onResponse: () => {
        lateResponseHandled = true;
      },
    };
    const behaviors = new Map<string, StubNodeBehavior>([
      [nodeA.nodeKey, behaviorA],
      [nodeB.nodeKey, behaviorB],
      [nodeC.nodeKey, behaviorC],
    ]);
    const harness = createFakeProbeHarness(behaviors);
    bindNodeLatency(harness, behaviorA, { state: 'measured', ms: 35 });
    bindNodeLatency(harness, behaviorB, { state: 'measured', ms: 92 });
    bindNodeLatency(harness, behaviorC, { state: 'measured', ms: 70 });
    try {
      const samples: SanitizedProbeSample[] = [];
      const executor = createExecutor(temp.storage, harness, {
        samples,
        targets: {
          // 超时需明显大于 A/B 的受控延迟，否则并行测试负载下事件循环调度抖动会让
          // 25ms 的延迟响应先被 40ms 超时计时器判为超时；C 的 600ms 迟到回包仍必然超时。
          egress: { ...STUB_TARGETS.egress, timeoutMs: 400 },
          latency: STUB_TARGETS.latency,
          web: STUB_TARGETS.web,
        },
        abortGraceMs: 50,
      });
      const run = await runFullTask(temp.storage, executor);
      assert.equal(run.endReason, 'normal');

      // 确定性等待第三个节点的迟到出口回包处理窗口结束（延迟计时器实际到期），再核对记录未被改写。
      await waitUntil(() => lateResponseHandled, 5_000);
      const records = probeRecordsByKey(temp.storage, run.taskId);
      assert.equal(records.size, 3);

      const recordA = records.get(nodeA.nodeKey);
      assert.ok(recordA);
      assert.equal(recordA.web?.kind, 'accessible');
      assert.deepEqual(recordA.egress, {
        state: 'observed',
        beforeIp: '203.0.113.210',
        afterIp: '203.0.113.210',
        regionCode: 'jp',
      });
      assert.deepEqual(recordA.latency, { state: 'measured', ms: 35 });
      assert.deepEqual(recordA.eligibility, { state: 'eligible' });
      assert.equal(recordA.nonSelectedReason, null);

      const recordB = records.get(nodeB.nodeKey);
      assert.ok(recordB);
      assert.equal(recordB.web?.kind, 'restricted');
      assert.equal(recordB.web?.reason, 'region_unsupported');
      assert.deepEqual(recordB.egress, {
        state: 'observed',
        beforeIp: '203.0.113.211',
        afterIp: '203.0.113.211',
        regionCode: 'us',
      });
      assert.deepEqual(recordB.latency, { state: 'measured', ms: 92 });
      assert.deepEqual(recordB.eligibility, {
        state: 'unconfirmed',
        reason: 'egress_unverifiable',
      });
      assert.equal(recordB.nonSelectedReason, 'web_restricted');

      const recordC = records.get(nodeC.nodeKey);
      assert.ok(recordC);
      assert.equal(recordC.web?.kind, 'unknown');
      assert.equal(recordC.web?.reason, 'load_failed');
      assert.deepEqual(recordC.egress, { state: 'unverifiable' });
      assert.deepEqual(recordC.latency, { state: 'failed' });
      assert.equal(recordC.nonSelectedReason, 'web_unknown');

      // 目标侧请求日志：每个节点的请求都只经自己的监听器与出口，probe_id 互不重叠。
      const requestsByNode = new Map<string, typeof harness.kit.requests>();
      for (const request of harness.kit.requests) {
        const list = requestsByNode.get(request.nodeId) ?? [];
        list.push(request);
        requestsByNode.set(request.nodeId, list);
      }
      assert.equal(requestsByNode.get(nodeA.nodeKey)?.length, 3);
      assert.equal(requestsByNode.get(nodeB.nodeKey)?.length, 3);
      assert.equal(requestsByNode.get(nodeC.nodeKey)?.length, 2);
      assert.equal(
        requestsByNode.get(nodeA.nodeKey)?.filter((request) => request.path === '/stub/ip').length,
        2,
      );
      assert.equal(
        requestsByNode.get(nodeA.nodeKey)?.filter((request) => request.path === '/stub/gemini').length,
        1,
      );
      const probeIds = harness.kit.requests
        .map((request) => request.probeId)
        .filter((id): id is string => id !== null);
      assert.equal(new Set(probeIds).size, probeIds.length);

      const sampleA = samples.find((sample) => sample.nodeKey === nodeA.nodeKey);
      const sampleB = samples.find((sample) => sample.nodeKey === nodeB.nodeKey);
      const sampleC = samples.find((sample) => sample.nodeKey === nodeC.nodeKey);
      assert.ok(sampleA && sampleB && sampleC);
      assert.equal(sampleA.web?.kind, 'accessible');
      assert.equal(sampleB.web?.kind, 'restricted');
      assert.equal(sampleC.attribution, 'unknown');
      assert.equal(sampleC.unknownReasons.includes('request_timeout'), true);
      assert.equal(sampleC.web?.kind, 'unknown');
      assert.equal(sampleC.retryCount, 1);
      assert.equal(sampleC.unknownReason, 'egress_timeout');
      assert.deepEqual(sampleC.requestCounts, { egress: 2, web: 0, latency: 0, total: 2 });
      assert.equal(sampleA.latency.state, 'measured');
      if (sampleA.latency.state === 'measured') assert.equal(sampleA.latency.ms, 35);
      if (sampleB.latency.state === 'measured') assert.equal(sampleB.latency.ms, 92);
      const labels = new Set<string>();
      for (const sample of [sampleA, sampleB, sampleC]) {
        if (sample.egress.state === 'observed') {
          labels.add(sample.egress.beforeLabel);
          assert.equal(sample.egress.beforeLabel, sample.egress.afterLabel);
          assert.equal(sample.egress.sameExit, true);
        }
      }
      assert.equal(labels.size, 2);

      const candidates = temp.storage.tasks.getTaskCandidates(run.taskId);
      assert.equal(candidates.length, 1);
      assert.equal(candidates[0]?.node.nodeKey, nodeA.nodeKey);
      assert.equal(candidates[0]?.latencyMs, 35);
      assert.equal(candidates[0]?.regionCode, 'jp');
      assert.equal(harness.manager.activeBindings.length, 0);
    } finally {
      await harness.cleanup();
    }
  } finally {
    temp.dispose();
  }
});

test('受控并发：轻量并发上限 12、浏览器并发上限 3、同节点最多 1 页', async () => {
  const temp = createTempStorage();
  try {
    const sourceId = 'src-concurrency';
    const count = 14;
    const candidates: CandidateNode[] = [];
    for (let index = 0; index < count; index += 1) {
      candidates.push(makeCandidate(sourceId, { index }));
    }
    addSourceNodes(
      temp.storage,
      sourceId,
      candidates.map((candidate) => rawNodeOf(candidate)),
    );
    const behaviors = new Map<string, StubNodeBehavior>();
    for (const candidate of candidates) {
      behaviors.set(candidate.nodeKey, {
        exitIp: '203.0.113.210',
        pageKind: 'accessible',
      });
    }
    const harness = createFakeProbeHarness(behaviors);
    for (const behavior of behaviors.values()) {
      bindNodeLatency(harness, behavior, { state: 'measured', ms: 40 });
    }
    try {
      const baseProber = createManagerProber(harness.manager, {
        isFailed: () => harness.kernel.failed || harness.manager.failed,
      });
      const active = { count: 0, max: 0 };
      const prober: NodeCandidateProber = {
        async probe(candidate, request) {
          active.count += 1;
          if (active.count > active.max) active.max = active.count;
          try {
            return await baseProber.probe(candidate, request);
          } finally {
            active.count -= 1;
          }
        },
        get failed(): boolean {
          return baseProber.failed === true;
        },
      };
      let activePages = 0;
      let maxPages = 0;
      const activeByNode = new Map<string, number>();
      let maxPerNode = 0;
      const pageProbe: PageProbe = async ({ candidate, now }) => {
        activePages += 1;
        if (activePages > maxPages) maxPages = activePages;
        const nodeCount = (activeByNode.get(candidate.nodeKey) ?? 0) + 1;
        activeByNode.set(candidate.nodeKey, nodeCount);
        if (nodeCount > maxPerNode) maxPerNode = nodeCount;
        try {
          await sleep(60);
          return {
            verdict: { kind: 'accessible', reason: null, observedAt: now().toISOString() },
            evidence: { durationMs: 60, usedProxy: true, httpStatus: 200 },
          };
        } finally {
          activePages -= 1;
          const remaining = (activeByNode.get(candidate.nodeKey) ?? 1) - 1;
          if (remaining <= 0) activeByNode.delete(candidate.nodeKey);
          else activeByNode.set(candidate.nodeKey, remaining);
        }
      };
      const executor = new DetectionPipelineExecutor({
        storage: temp.storage,
        prober,
        targets: STUB_TARGETS,
        resolveRegion: resolveRegionByIp,
        pageProbe,
        monitorIntervalMs: 20,
        abortGraceMs: 100,
      });
      const run = await runFullTask(temp.storage, executor);
      assert.equal(run.endReason, 'normal');
      assert.equal(active.max, 12);
      assert.equal(maxPages, 3);
      assert.equal(maxPerNode, 1);
      const stats = executor.stats;
      assert.equal(stats.maxActiveJobsObserved, 12);
      assert.equal(stats.browser.maxActivePagesObserved, 3);
      assert.equal(stats.browser.maxActivePerNodeObserved, 1);
      assert.equal(stats.browser.totalAcquired, count);
      assert.equal(stats.browser.activePages, 0);

      const records = probeRecordsByKey(temp.storage, run.taskId);
      assert.equal(records.size, count);
      assert.equal(
        [...records.values()].every((record) => record.eligibility.state === 'eligible'),
        true,
      );
      const candidatesInTask = temp.storage.tasks.getTaskCandidates(run.taskId);
      assert.equal(candidatesInTask.length, count);
      assert.equal(harness.manager.activeBindings.length, 0);
      assert.equal(
        harness.kit.requests.filter((request) => request.path === '/stub/ip').length,
        count * 2,
      );
    } finally {
      await harness.cleanup();
    }
  } finally {
    temp.dispose();
  }
});

test('延迟预筛复用同一绑定，拒绝节点只测延迟并单列结果', async (t) => {
  const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/datasets/latency-prefilter.json', import.meta.url), 'utf8')) as {
    threshold_ms: number;
    candidates: Array<{ delay_ms: number | null; error: string | null; outcome: string }>;
    expected_stats: Record<string, number>;
  };
  for (const threshold of [fixture.threshold_ms, 0]) {
    await t.test(threshold > 0 ? '边界、无值与未响应' : '关闭后保留顺序及结果', async () => {
      const rows = threshold > 0 ? fixture.candidates : fixture.candidates.filter((row) => row.delay_ms !== null);
      const temp = createTempStorage();
      const sourceId = 'src-prefilter';
      const { candidates, rawNodes } = makeCandidates(sourceId, rows.length);
      const behaviors = new Map(candidates.map(({ nodeKey }, i) => [
        nodeKey, { exitIp: `203.0.113.${210 + i}`, regionCode: 'jp' },
      ]));
      const harness = createFakeProbeHarness(behaviors);
      try {
        addSourceNodes(temp.storage, sourceId, rawNodes);
        const stages = new Map<string, string[]>();
        const requestTimeouts: number[] = [];
        let timeoutSignal: AbortSignal | undefined;
        for (const { nodeKey } of candidates) stages.set(nodeKey, []);
        for (const [nodeKey, behavior] of behaviors) {
          (behavior as StubNodeBehavior).onRequest = ({ path }) => { stages.get(nodeKey)!.push(path); };
        }
        harness.kernel.controller.measureDelay = async (proxyName, request) => {
          const binding = harness.manager.activeBindings.find((item) => item.proxyName === proxyName);
          assert.ok(binding);
          const row = rows[candidates.findIndex((candidate) => candidate.nodeKey === binding.nodeId)]!;
          stages.get(binding.nodeId)!.push('latency');
          requestTimeouts.push(request.timeoutMs);
          if (row.error === 'timeout') {
            timeoutSignal = request.signal;
            return new Promise(() => {});
          }
          if (row.delay_ms === null) return { state: 'failed', httpStatus: 200, reason: row.error! };
          return { state: 'measured', ms: row.delay_ms };
        };
        const samples: SanitizedProbeSample[] = [];
        const executor = createExecutor(temp.storage, harness, {
          samples,
          targets: { ...STUB_TARGETS, latency: { ...STUB_TARGETS.latency, timeoutMs: 5000, prefilterMaxMs: threshold } },
          resolveRegion: async () => 'jp',
        });
        const run = await runFullTask(temp.storage, executor);
        assert.equal(run.endReason, 'normal');
        const records = probeRecordsByKey(temp.storage, run.taskId);
        const result = new PublishingService({ storage: temp.storage }).publishTaskResult(run.taskId);
        assert.equal(result.decision, 'published_new');
        const outcomes = temp.storage.publishRecords.listTaskCandidateOutcomes(run.taskId);
        for (const [index, row] of rows.entries()) {
          const { nodeKey } = candidates[index]!;
          const record = records.get(nodeKey)!;
          const sample = samples.find((item) => item.nodeKey === nodeKey)!;
          const expected = threshold > 0 ? row.outcome : 'published';
          const outcome = outcomes.find((item) => item.nodeKey === nodeKey)!;
          assert.equal(outcome.outcome, expected);
          assert.equal(sample.requestCounts.latency, 1);
          assert.equal(sample.retryCount, 0);
          if (expected === 'published') {
            const webSteps = ['/stub/ip', '/stub/gemini', '/stub/ip'];
            assert.deepEqual(stages.get(nodeKey), threshold > 0 ? ['latency', ...webSteps] : [...webSteps, 'latency']);
            assert.equal(record.eligibility.state, 'eligible');
            assert.equal(record.web?.kind, 'accessible');
            assert.deepEqual(record.latency, { state: 'measured', ms: row.delay_ms });
          } else {
            assert.deepEqual(stages.get(nodeKey), ['latency']);
            assert.deepEqual(sample.requestCounts, { egress: 0, web: 0, latency: 1, total: 1 });
            assert.equal(record.web, null);
            assert.equal(outcome.regionCode, null);
            assert.deepEqual(record.egress, { state: 'not_observed' });
            assert.equal(sample.nonSelectedReason, expected);
            assert.equal(record.nonSelectedReason, expected);
            assert.deepEqual(record.eligibility, {
              state: expected === 'latency_failed' ? 'unconfirmed' : 'ineligible',
              reason: expected,
            });
            assert.deepEqual(record.latency, row.delay_ms === null
              ? { state: 'failed' } : { state: 'measured', ms: row.delay_ms });
            if (row.error === 'timeout') {
              assert.ok(timeoutSignal?.aborted);
              assert.ok(sample.timing!.latencyWallMs! < 2_000);
            }
          }
        }
        assert.deepEqual(requestTimeouts, rows.map(() => threshold > 0 ? threshold : 5000));
        assert.equal(harness.manager.activeBindings.length, 0);
        const snapshot = buildHomeSnapshot(temp.storage, threshold);
        const sourceSummary = snapshot.sourceSummaries[0]!;
        assert.equal(snapshot.prefilterMaxLatencyMs, threshold);
        assert.equal(sourceSummary.checkedCount, rows.length);
        assert.equal(sourceSummary.qualifiedCount, threshold > 0 ? 2 : 3);
        assert.equal(sourceSummary.latencyFailedCount, threshold > 0 ? fixture.expected_stats.latencyFailedCount : 0);
        assert.equal(sourceSummary.latencyOverThresholdCount, threshold > 0 ? fixture.expected_stats.latencyOverThresholdCount : 0);
        assert.equal(sourceSummary.geminiFailedCount, 0);
        assert.equal(sourceSummary.otherUnqualifiedCount, 0);
        if (threshold > 0) {
          const disabled = buildHomeSnapshot(temp.storage, 0).sourceSummaries[0]!;
          assert.equal(disabled.checkedCount, sourceSummary.checkedCount);
          assert.equal(disabled.latencyOverThresholdCount, 0);
          assert.equal(disabled.otherUnqualifiedCount, sourceSummary.latencyOverThresholdCount);
        }
        assert.deepEqual(snapshot.regions[0]?.nodes.map((node) => node.latencyMs),
          threshold > 0 ? [120, 1000] : [120, 1000, 1001]);
        assert.equal(executor.stats.browser.totalAcquired, threshold > 0 ? 2 : 3);
        assert.equal(snapshot.regions[0]?.rejected.latencyOverThreshold, 0);
        const expectedStats = threshold > 0 ? fixture.expected_stats : {
          checkedCount: 3, webAccessibleCount: 3, webRestrictedCount: 0, webUnknownCount: 0,
          latencyOverThresholdCount: 0, latencyFailedCount: 0,
        };
        for (const [key, count] of Object.entries(expectedStats)) {
          assert.equal(snapshot.stats[key as keyof typeof snapshot.stats], count, key);
        }
      } finally {
        await harness.cleanup();
        temp.dispose();
      }
    });
  }
});

test('运行配置：延迟预筛开关及预算，复测仅允许 0 或 1 次', () => {
  const config = (env: NodeJS.ProcessEnv = {}) => loadProbeRuntimeConfig(env, '/data');
  assert.equal(config().unknownRetries, 1);
  assert.equal(config().browserConcurrency, 3);
  assert.equal(config().prefilterMaxLatencyMs, 1000);
  assert.equal(config().itemTimeoutMs, 60_000);
  assert.equal(config({ PROXYHUB_ITEM_TIMEOUT_MS: '30000' }).itemTimeoutMs, 56_000);
  assert.equal(config({
    PROXYHUB_PAGE_TIMEOUT_MS: '40000', PROXYHUB_EGRESS_TIMEOUT_MS: '12000',
    PROXYHUB_LATENCY_TIMEOUT_MS: '7000', PROXYHUB_GEOIP_TIMEOUT_MS: '6000',
  }).itemTimeoutMs, 77_000);
  const disabled = config({ PROXYHUB_ITEM_TIMEOUT_MS: '1', PROXYHUB_PREFILTER_MAX_LATENCY_MS: '0' });
  assert.equal(disabled.prefilterMaxLatencyMs, 0);
  assert.equal(disabled.itemTimeoutMs, 60_000);
  assert.equal(config({ PROXYHUB_ITEM_TIMEOUT_MS: '1', PROXYHUB_PREFILTER_MAX_LATENCY_MS: '8000' }).itemTimeoutMs, 60_000);
  for (const raw of ['-1', '1.5', 'true', '2147483648']) {
    assert.throws(() => config({ PROXYHUB_PREFILTER_MAX_LATENCY_MS: raw }), /PREFILTER_MAX_LATENCY_MS/);
  }
  const custom = config({
    PROXYHUB_ITEM_TIMEOUT_MS: '95000', PROXYHUB_UNKNOWN_RETRIES: '0',
    PROXYHUB_BROWSER_CONCURRENCY: '2', PROXYHUB_ROUND_TIMEOUT_MS: '5000',
  });
  assert.equal(custom.itemTimeoutMs, 95_000);
  assert.equal(custom.unknownRetries, 0);
  assert.equal(custom.browserConcurrency, 2);
  assert.equal(custom.roundTimeoutMs, 5_000);
  for (const raw of ['2', '-1', 'true']) {
    assert.throws(() => config({ PROXYHUB_UNKNOWN_RETRIES: raw }), /UNKNOWN_RETRIES/);
  }
  assert.throws(() => config({ PROXYHUB_MAX_PAGES_PER_NODE: '2' }), /仅允许 1 页/);
  assert.throws(() => config({ PROXYHUB_PAGE_TIMEOUT_MS: '2147483647' }), /定时器/);
});

test('多节点慢页面：等待浏览器超过整个单项预算仍可完成，排队与页面耗时分离', async () => {
  const temp = createTempStorage();
  const sourceId = 'src-fair';
  const { candidates, rawNodes } = makeCandidates(sourceId, 6);
  const behaviors = new Map(candidates.map(({ nodeKey }) => [nodeKey, { exitIp: '203.0.113.210' }]));
  const harness = createFakeProbeHarness(behaviors);
  try {
    addSourceNodes(temp.storage, sourceId, rawNodes);
    for (const behavior of behaviors.values()) bindNodeLatency(harness, behavior, { state: 'measured', ms: 37 });
    const executor = createExecutor(temp.storage, harness, {
      browserConcurrency: 1,
      pageProbe: async ({ now }) => {
        await sleep(100);
        return { verdict: { kind: 'accessible', reason: null, observedAt: now().toISOString() } };
      },
    });
    const run = await runFullTask(temp.storage, executor, { itemTimeoutMs: 350 });
    assert.equal(run.endReason, 'normal');
    assert.equal(executor.stats.itemTimeouts, 0);
    assert.equal(executor.stats.browser.totalAcquired, 6);
    const records = temp.storage.tasks.getProbeRecords(run.taskId);
    assert.equal(records.length, 6);
    assert.ok(records.every((record) => record.eligibility.state === 'eligible'));
    const queued = records.find((record) => (record.diagnostics?.timing?.queueWaitMs ?? 0) > 350);
    const timing = queued?.diagnostics?.timing;
    assert.ok(timing);
    assert.ok(timing.webMs! >= 90 && timing.webMs! < 350);
    assert.ok(timing.totalMs! >= timing.queueWaitMs! + timing.webMs! - 1);
    assert.equal(typeof timing.egressBeforeMs, 'number');
    assert.equal(typeof timing.egressAfterMs, 'number');
    assert.equal(typeof timing.cleanupMs, 'number');
    assert.equal(typeof timing.latencyWallMs, 'number');
    assert.deepEqual(queued.latency, { state: 'measured', ms: 37 });
  } finally {
    await harness.cleanup();
    temp.dispose();
  }
});

test('复测先释放再重新绑定：新 probe_id、仅落一次最终结论，发布并重启后首页与汇总一致', async () => {
  const temp = createTempStorage();
  const sourceId = 'src-retry';
  const { candidates, rawNodes } = makeCandidates(sourceId, 5);
  const [slow, network, captcha, blocked, persistent] = candidates.map((node) => node.nodeKey);
  const behaviors = new Map<string, StubNodeBehavior>(candidates.map(({ nodeKey }, index) => [
    nodeKey, { exitIp: '203.0.113.' + (210 + index) },
  ]));
  let exitFailures = 0;
  behaviors.get(network)!.onRequest = () => {
    if (exitFailures++ === 0) throw new Error('模拟连接中断');
  };
  behaviors.get(blocked)!.probeIdMode = 'wrong';
  const harness = createFakeProbeHarness(behaviors);
  try {
    addSourceNodes(temp.storage, sourceId, rawNodes);
    for (const behavior of behaviors.values()) bindNodeLatency(harness, behavior, { state: 'measured', ms: 40 });
    const samples: SanitizedProbeSample[] = [];
    const pageIds: string[] = [];
    const leases: string[] = [];
    let summary: SampleSummary | undefined;
    const executor = createExecutor(temp.storage, harness, {
      lightweightConcurrency: 1,
      pageTimeoutMs: 120,
      samples,
      onRunSamples: (_, _samples, result) => { summary = result; },
      pageProbe: async ({ candidate, now, probeId, signal }) => {
        const observedAt = now().toISOString();
        if (candidate.nodeKey === slow) {
          pageIds.push(probeId);
          leases.push(...harness.manager.activeBindings.map(({ leaseId }) => leaseId));
          if (pageIds.length === 1) {
            await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
          }
        }
        if (candidate.nodeKey === captcha || candidate.nodeKey === persistent) {
          return { verdict: {
            kind: 'unknown', reason: candidate.nodeKey === captcha ? 'captcha' : 'timeout', observedAt,
          } };
        }
        return { verdict: { kind: 'accessible', reason: null, observedAt }, evidence: { usedProxy: true } };
      },
    });
    const { taskId } = await runFullTask(temp.storage, executor);
    const byKey = probeRecordsByKey(temp.storage, taskId);
    assert.equal(byKey.size, 5);
    assert.equal(pageIds.length, 2);
    assert.equal(new Set(pageIds).size, 2);
    assert.equal(leases.length, 2);
    assert.equal(new Set(leases).size, 2);
    const egressIds = harness.kit.requests.map((request) => request.probeId);
    assert.equal(new Set(egressIds).size, egressIds.length);
    assert.equal(harness.manager.activeBindings.length, 0);
    assert.equal(executor.stats.browser.maxActivePerNodeObserved, 1);
    assert.equal(executor.stats.completedJobs, 5);
    assert.equal(samples.length, 5);
    assert.equal(samples.at(-1)?.nodeKey, persistent);
    assert.equal(samples.find((sample) => sample.nodeKey === slow)?.requestCounts.total, 8);
    assert.equal(samples.find((sample) => sample.nodeKey === network)?.requestCounts.total, 5);
    for (const key of [slow, network]) {
      assert.equal(byKey.get(key)?.diagnostics?.retryCount, 1);
      assert.equal(byKey.get(key)?.diagnostics?.unknownReason, null);
      assert.equal(byKey.get(key)?.web?.kind, 'accessible');
    }
    assert.equal(byKey.get(blocked)?.diagnostics?.retryCount, 0);
    assert.equal(byKey.get(captcha)?.diagnostics?.retryCount, 0);
    assert.equal(byKey.get(persistent)?.diagnostics?.retryCount, 1);
    assert.equal(byKey.get(persistent)?.web?.kind, 'unknown');
    assert.ok(summary);
    assert.equal(summary.probe.retryCount, 3);
    assert.equal(summary.probe.retryAccessibleCount, 2);
    assert.deepEqual(summary.probe.unknownReasonCounts, { egress_unverified: 1, captcha: 1, page_timeout: 1 });
    assert.equal(summary.webUnknownCount, 3);
    const published = new PublishingService({ storage: temp.storage }).publishTaskResult(taskId);
    assert.equal(published.decision, 'published_new');
    assert.equal(published.batch?.stats.rankedNodeCount, 2);
    temp.storage.close();
    const reopened = openStorage(temp.dataDir);
    try {
      const snapshot = buildHomeSnapshot(reopened);
      assert.equal(snapshot.stats.webUnknownCount, 3);
      assert.deepEqual(snapshot.stats.probe, summary.probe);
      assert.equal(JSON.stringify(snapshot.stats).includes('203.0.113.'), false);
    } finally {
      reopened.close();
    }
  } finally {
    await harness.cleanup();
    temp.dispose();
  }
});

test('白名单只放行暂时性网络原因，受限、确定性未知、归属失败均不复测，开关可禁用', async () => {
  const cases = [
    { kind: 'restricted', reason: 'region_unsupported' },
    { kind: 'restricted', reason: 'service_unavailable' },
    { kind: 'unknown', reason: 'captcha' },
    { kind: 'unknown', reason: 'login_intercept' },
    { kind: 'unknown', reason: 'blank_page' },
    { kind: 'unknown', reason: 'unrecognized_question_ui' },
    { kind: 'unknown', reason: 'load_failed', httpStatus: 403 },
    { kind: 'unknown', reason: 'load_failed', httpStatus: 200 },
    { kind: 'unknown', reason: 'load_failed', networkError: true },
    { kind: 'unknown', reason: 'load_failed', httpStatus: 503 },
    { kind: 'unknown', reason: 'timeout', usedProxy: false },
  ] as const;
  for (const unknownRetries of [0, 1] as const) {
    const temp = createTempStorage();
    const sourceId = 'src-allowlist';
    const { candidates, rawNodes } = makeCandidates(sourceId, cases.length);
    const behaviors = new Map(candidates.map(({ nodeKey }) => [nodeKey, { exitIp: '203.0.113.210' }]));
    const harness = createFakeProbeHarness(behaviors);
    try {
      addSourceNodes(temp.storage, sourceId, rawNodes);
      const calls = new Map<string, number>();
      const executor = createExecutor(temp.storage, harness, {
        unknownRetries,
        lightweightConcurrency: 1,
        pageProbe: async ({ candidate, now }) => {
          const index = candidates.findIndex((node) => node.nodeKey === candidate.nodeKey);
          const { kind, reason, ...evidence } = cases[index]!;
          calls.set(candidate.nodeKey, (calls.get(candidate.nodeKey) ?? 0) + 1);
          return { verdict: { kind, reason, observedAt: now().toISOString() }, evidence };
        },
      });
      const run = await runFullTask(temp.storage, executor);
      const records = probeRecordsByKey(temp.storage, run.taskId);
      assert.equal(records.size, cases.length);
      for (const [index, candidate] of candidates.entries()) {
        const detail = cases[index]!;
        const transient = 'networkError' in detail || ('httpStatus' in detail && detail.httpStatus === 503);
        const retries = transient ? unknownRetries : 0;
        assert.equal(calls.get(candidate.nodeKey), 1 + retries, JSON.stringify(detail));
        const record = records.get(candidate.nodeKey)!;
        assert.equal(record.diagnostics?.retryCount, retries);
        assert.equal(record.web?.kind, detail.kind);
        if (transient) assert.equal(record.diagnostics?.unknownReason, 'page_network');
      }
      assert.equal(temp.storage.tasks.getTaskCandidates(run.taskId).length, 0);
    } finally {
      await harness.cleanup();
      temp.dispose();
    }
  }
});

test('复测正在执行和排队时取消或到达整轮截止，均释放页面和绑定且不发布迟到结果', async () => {
  for (const reason of ['cancelled', 'timeout'] as const) {
    const temp = createTempStorage();
    const sourceId = 'src-retry-cancel';
    const { candidates, rawNodes } = makeCandidates(sourceId, 2);
    const behaviors = new Map(candidates.map(({ nodeKey }) => [nodeKey, { exitIp: '203.0.113.210' }]));
    const harness = createFakeProbeHarness(behaviors);
    const seen = new Set<string>();
    let retryStarted = 0;
    const executor = createExecutor(temp.storage, harness, {
      browserConcurrency: 1,
      pageProbe: async ({ candidate, signal, now }) => {
        if (!seen.has(candidate.nodeKey)) {
          seen.add(candidate.nodeKey);
          return { verdict: { kind: 'unknown', reason: 'timeout', observedAt: now().toISOString() } };
        }
        retryStarted += 1;
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        return { verdict: { kind: 'accessible', reason: null, observedAt: now().toISOString() } };
      },
    });
    const clock = new ManualClock(PIPELINE_T0);
    const scheduler = new DetectionScheduler({ storage: temp.storage, executor, clock, roundTimeoutMs: 500 });
    try {
      addSourceNodes(temp.storage, sourceId, rawNodes);
      scheduler.start();
      const taskId = scheduler.requestFull().task!.task.id;
      await waitUntil(() => retryStarted === 1 && executor.stats.browser.queuedWaiters === 1);
      if (reason === 'timeout') await clock.advanceBy(500);
      else scheduler.cancelTask(taskId);
      await executor.whenIdle();
      assert.equal(scheduler.getTaskView(taskId)?.task.endReason, reason);
      assert.equal(retryStarted, 1);
      assert.equal(executor.stats.browser.activePages, 0);
      assert.equal(executor.stats.browser.queuedWaiters, 0);
      assert.equal(harness.manager.activeBindings.length, 0);
      assert.equal(temp.storage.tasks.getProbeRecords(taskId).length, 0);
      const result = new PublishingService({ storage: temp.storage }).publishTaskResult(taskId);
      assert.equal(result.decision, 'interrupted');
      assert.equal(result.status.activeBatch, null);
    } finally {
      scheduler.stop();
      await harness.cleanup();
      temp.dispose();
    }
  }
});

test('浏览器页面闸门：全局并发 2、同节点互斥 1 页、等待取消立即退出', async () => {
  const gate = new BrowserPageGate({ maxPages: 2, maxPagesPerNode: 1 });
  const releaseA1 = await gate.acquire('node-a');
  assert.ok(releaseA1);
  const a2Promise = gate.acquire('node-a');
  const releaseB1 = await gate.acquire('node-b');
  assert.ok(releaseB1);
  const c1Promise = gate.acquire('node-c');
  assert.equal(gate.stats.activePages, 2);
  assert.equal(gate.stats.maxActivePerNodeObserved, 1);

  releaseA1();
  const releaseA2 = await a2Promise;
  assert.ok(releaseA2);
  assert.equal(gate.stats.maxActivePagesObserved, 2);
  assert.equal(gate.stats.maxActivePerNodeObserved, 1);
  assert.equal(gate.stats.activePages, 2);

  releaseB1();
  const releaseC1 = await c1Promise;
  assert.ok(releaseC1);
  releaseA2();
  releaseC1();
  assert.equal(gate.stats.activePages, 0);
  assert.equal(gate.stats.totalAcquired, 4);
  assert.equal(gate.stats.maxActivePagesObserved, 2);

  const abortController = new AbortController();
  const releaseX = await gate.acquire('node-x');
  assert.ok(releaseX);
  const abortedWaiter = gate.acquire('node-x', abortController.signal);
  abortController.abort();
  assert.equal(await abortedWaiter, null);
  releaseX();
  assert.equal(gate.stats.activePages, 0);
  assert.equal(gate.stats.queuedWaiters, 0);
});

test('单页 30 秒试运行超时：归暂时无法确认 timeout，迟到结果不改写入库记录', async () => {
  const temp = createTempStorage();
  try {
    const sourceId = 'src-page-timeout';
    const node = makeCandidate(sourceId, { index: 0 });
    addSourceNodes(temp.storage, sourceId, [rawNodeOf(node)]);
    const behavior: StubNodeBehavior = {
      exitIp: '203.0.113.210',
      pageKind: 'accessible',
    };
    const behaviors = new Map<string, StubNodeBehavior>([[node.nodeKey, behavior]]);
    const harness = createFakeProbeHarness(behaviors);
    bindNodeLatency(harness, behavior, { state: 'measured', ms: 40 });
    try {
      let pageAborted = false;
      let lateResolved = false;
      const samples: SanitizedProbeSample[] = [];
      const pageProbe: PageProbe = async ({ signal, now }) => {
        signal.addEventListener(
          'abort',
          () => {
            pageAborted = true;
          },
          { once: true },
        );
        await sleep(180);
        lateResolved = true;
        return {
          verdict: { kind: 'accessible', reason: null, observedAt: now().toISOString() },
          evidence: { durationMs: 180, usedProxy: true, httpStatus: 200 },
        };
      };
      const executor = createExecutor(temp.storage, harness, {
        pageProbe,
        pageTimeoutMs: 40,
        abortGraceMs: 20,
        samples,
      });
      const run = await runFullTask(temp.storage, executor);
      assert.equal(run.endReason, 'normal');
      assert.equal(lateResolved, false, '记录应在迟到页面结果返回前入库');
      assert.equal(pageAborted, true);
      assert.ok(executor.stats.pageTimeouts >= 1);
      assert.equal(executor.stats.browser.activePages, 0);

      const record = probeRecordsByKey(temp.storage, run.taskId).get(node.nodeKey);
      assert.ok(record);
      assert.equal(record.web?.kind, 'unknown');
      assert.equal(record.web?.reason, 'timeout');
      assert.deepEqual(record.egress, {
        state: 'observed',
        beforeIp: '203.0.113.210',
        afterIp: '203.0.113.210',
        regionCode: 'jp',
      });
      assert.deepEqual(record.latency, { state: 'measured', ms: 40 });
      assert.equal(record.nonSelectedReason, 'web_unknown');
      assert.equal(samples.length, 1);
      assert.equal(samples[0]?.web?.reason, 'timeout');
      assert.equal(samples[0]?.retryCount, 0, '页面清理超过宽限，不能并行开启复测');
      assert.equal(record.diagnostics?.unknownReason, 'page_timeout');

      const beforePublish = buildHomeSnapshot(temp.storage);
      assert.equal(beforePublish.stats.checkedCount, 0, '发布处理前不可展示部分结果');
      assert.equal(beforePublish.resultTaskId, null);
      const published = new PublishingService({ storage: temp.storage }).publishTaskResult(run.taskId);
      assert.equal(published.decision, 'all_unknown');
      assert.equal(published.committed, false);
      const snapshot = buildHomeSnapshot(temp.storage);
      assert.equal(snapshot.state, 'unpublished');
      assert.equal(snapshot.publishedAt, null);
      assert.equal(snapshot.resultTaskId, run.taskId);
      assert.equal(snapshot.stats.checkedCount, 1);
      assert.equal(snapshot.stats.rankedNodeCount, 0);
      assert.equal(snapshot.stats.webUnknownCount, 1);
      assert.deepEqual(snapshot.stats.probe?.unknownReasonCounts, { page_timeout: 1 });
      temp.storage.sources.setSourceEnabled({ sourceId, enabled: false });
      assert.equal(buildHomeSnapshot(temp.storage).stats.checkedCount, 0, '来源已停用时不沿用旧统计');

      await sleep(200);
      assert.equal(lateResolved, true);
      const after = probeRecordsByKey(temp.storage, run.taskId).get(node.nodeKey);
      assert.equal(after?.web?.kind, 'unknown');
      assert.equal(after?.web?.reason, 'timeout');
      assert.equal(harness.manager.activeBindings.length, 0);
    } finally {
      await harness.cleanup();
    }
  } finally {
    temp.dispose();
  }
});

test('开启预筛后单项超时仍复测一次，最终超时归为暂时无法确认', async () => {
  const temp = createTempStorage();
  try {
    const sourceId = 'src-item-timeout';
    const fast = makeCandidate(sourceId, { index: 0, name: '快节点' });
    const slow = makeCandidate(sourceId, { index: 1, name: '慢节点' });
    addSourceNodes(temp.storage, sourceId, [rawNodeOf(fast), rawNodeOf(slow)]);
    const behaviors = new Map<string, StubNodeBehavior>([
      [fast.nodeKey, { exitIp: '203.0.113.210', pageKind: 'accessible' }],
      [slow.nodeKey, { exitIp: '203.0.113.211', pageKind: 'accessible' }],
    ]);
    const harness = createFakeProbeHarness(behaviors);
    harness.kernel.controller.measureDelay = async () => ({ state: 'measured', ms: 40 });
    try {
      let slowAborted = false;
      let slowLateResolved = false;
      const samples: SanitizedProbeSample[] = [];
      const pageProbe: PageProbe = async ({ candidate, signal, now }) => {
        if (candidate.nodeKey === fast.nodeKey) {
          await sleep(10);
          return {
            verdict: { kind: 'accessible', reason: null, observedAt: now().toISOString() },
            evidence: { durationMs: 10, usedProxy: true, httpStatus: 200 },
          };
        }
        return await new Promise((resolve) => {
          const timer = setTimeout(() => {
            slowLateResolved = true;
            resolve({
              verdict: { kind: 'accessible', reason: null, observedAt: now().toISOString() },
              evidence: { durationMs: 220, usedProxy: true, httpStatus: 200 },
            });
          }, 220);
          timer.unref?.();
          signal.addEventListener(
            'abort',
            () => {
              slowAborted = true;
              clearTimeout(timer);
              // 模拟取消后仍返回可访问的迟到回包，不得覆盖超时未知结果。
              resolve({
                verdict: { kind: 'accessible', reason: null, observedAt: now().toISOString() },
                evidence: { durationMs: 220, usedProxy: true, httpStatus: 200 },
              });
            },
            { once: true },
          );
        });
      };
      const executor = createExecutor(temp.storage, harness, {
        targets: { ...STUB_TARGETS, latency: { ...STUB_TARGETS.latency, prefilterMaxMs: 1000 } },
        pageProbe,
        pageTimeoutMs: 5_000,
        abortGraceMs: 60,
        samples,
      });
      const run = await runFullTask(temp.storage, executor, {
        itemTimeoutMs: 80,
        roundTimeoutMs: 5_000,
      });
      assert.equal(run.endReason, 'normal');
      assert.equal(slowAborted, true);
      assert.ok(executor.stats.itemTimeouts >= 1);

      const records = probeRecordsByKey(temp.storage, run.taskId);
      assert.equal(records.size, 2);
      const fastRecord = records.get(fast.nodeKey);
      assert.ok(fastRecord);
      assert.deepEqual(fastRecord.eligibility, { state: 'eligible' });
      const slowRecord = records.get(slow.nodeKey);
      assert.ok(slowRecord);
      assert.equal(slowRecord.web?.kind, 'unknown');
      assert.equal(slowRecord.web?.reason, 'timeout');
      assert.deepEqual(slowRecord.egress, { state: 'unverifiable' });
      assert.deepEqual(slowRecord.latency, { state: 'failed' });
      assert.equal(slowRecord.nonSelectedReason, 'web_unknown');

      const slowSample = samples.find((sample) => sample.nodeKey === slow.nodeKey);
      assert.ok(slowSample);
      assert.equal(slowSample.attribution, 'unknown');
      assert.deepEqual(slowSample.unknownReasons, ['item_timeout']);
      assert.equal(slowSample.retryCount, 1);
      assert.equal(slowRecord.diagnostics?.unknownReason, 'item_timeout');
      assert.equal(executor.stats.itemTimeouts, 2);
      assert.equal(slowLateResolved, false);
      assert.equal(harness.manager.activeBindings.length, 0);

      await sleep(30);
      const after = probeRecordsByKey(temp.storage, run.taskId).get(slow.nodeKey);
      assert.equal(after?.web?.reason, 'timeout');
      assert.equal(after?.nonSelectedReason, 'web_unknown');
    } finally {
      await harness.cleanup();
    }
  } finally {
    temp.dispose();
  }
});

test('网页归属已核实后清理或 GeoIP 超时：保留网页事实，不复测、不采纳迟到排名证据', async () => {
  const verdicts = [
    { kind: 'restricted', reason: 'region_unsupported' },
    { kind: 'accessible', reason: null },
    { kind: 'unknown', reason: 'captcha' },
    { kind: 'unknown', reason: 'login_intercept' },
    { kind: 'unknown', reason: 'load_failed' },
  ] as const;
  for (const slowPhase of ['geoip', 'cleanup']) {
    const temp = createTempStorage();
    const sourceId = 'src-confirmed';
    const { candidates, rawNodes } = makeCandidates(sourceId, verdicts.length);
    const behaviors = new Map(candidates.map(({ nodeKey }) => [nodeKey, { exitIp: '203.0.113.210' }]));
    const harness = createFakeProbeHarness(behaviors);
    for (const behavior of behaviors.values()) bindNodeLatency(harness, behavior, { state: 'measured', ms: 40 });
    const release = harness.manager.releaseBinding.bind(harness.manager);
    if (slowPhase === 'cleanup') {
      harness.manager.releaseBinding = async (binding) => {
        await sleep(300);
        return release(binding);
      };
    }
    try {
      addSourceNodes(temp.storage, sourceId, rawNodes);
      let pages = 0;
      let geoip = 0;
      const executor = createExecutor(temp.storage, harness, {
        pageProbe: async ({ candidate, now }) => {
          pages += 1;
          const index = candidates.findIndex((node) => node.nodeKey === candidate.nodeKey);
          return {
            verdict: { ...verdicts[index]!, observedAt: now().toISOString() },
            evidence: { usedProxy: true, httpStatus: index === 4 ? 403 : 200 },
          };
        },
        resolveRegion: async () => {
          geoip += 1;
          await sleep(300);
          return 'jp';
        },
      });
      const run = await runFullTask(temp.storage, executor, { itemTimeoutMs: 180 });
      assert.equal(run.endReason, 'normal');
      const records = probeRecordsByKey(temp.storage, run.taskId);
      for (const [index, candidate] of candidates.entries()) {
        const record = records.get(candidate.nodeKey)!;
        const expected = verdicts[index]!;
        assert.equal(record.web?.kind, expected.kind, slowPhase);
        assert.equal(record.web?.reason, expected.reason);
        assert.equal(record.diagnostics?.retryCount, 0);
        assert.equal(record.diagnostics?.unknownReason, expected.kind === 'unknown' ? expected.reason : null);
        assert.equal(record.egress.state, 'unverifiable');
        assert.equal(record.latency.state, 'failed');
        assert.equal(record.eligibility.state, 'unconfirmed');
      }
      assert.equal(pages, verdicts.length);
      assert.equal(geoip, slowPhase === 'geoip' ? verdicts.length : 0);
      assert.equal(executor.stats.itemTimeouts, verdicts.length);
      assert.equal(harness.manager.activeBindings.length, 0);
      const published = new PublishingService({ storage: temp.storage }).publishTaskResult(run.taskId);
      assert.equal(published.decision, 'pruned_and_carried');
      const { stats } = buildHomeSnapshot(temp.storage);
      assert.equal(stats.rankedNodeCount, 0);
      assert.equal(stats.webRestrictedCount, 1);
      assert.equal(stats.webAccessibleCount, 1);
      assert.equal(stats.egressUnverifiableCount, 1);
      assert.deepEqual(stats.probe?.unknownReasonCounts, { captcha: 1, login_intercept: 1, load_failed: 1 });
    } finally {
      await harness.cleanup();
      temp.dispose();
    }
  }
});

test('页面进行中任务取消：中止浏览器、释放绑定，迟到结果不入库', async () => {
  const temp = createTempStorage();
  try {
    const sourceId = 'src-cancel';
    const node = makeCandidate(sourceId, { index: 0 });
    addSourceNodes(temp.storage, sourceId, [rawNodeOf(node)]);
    const behavior: StubNodeBehavior = {
      exitIp: '203.0.113.210',
      pageKind: 'accessible',
    };
    const harness = createFakeProbeHarness(new Map([[node.nodeKey, behavior]]));
    bindNodeLatency(harness, behavior, { state: 'measured', ms: 40 });
    try {
      let pageStarted = false;
      let resolveStarted: (() => void) | null = null;
      const startedPromise = new Promise<void>((resolve) => {
        resolveStarted = resolve;
      });
      let pageAborted = false;
      const samples: SanitizedProbeSample[] = [];
      const pageProbe: PageProbe = async ({ signal, now }) => {
        pageStarted = true;
        resolveStarted?.();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 250);
          timer.unref?.();
          signal.addEventListener(
            'abort',
            () => {
              pageAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return {
          verdict: { kind: 'accessible', reason: null, observedAt: now().toISOString() },
          evidence: { durationMs: 250, usedProxy: true, httpStatus: 200 },
        };
      };
      const executor = createExecutor(temp.storage, harness, {
        pageProbe,
        pageTimeoutMs: 5_000,
        abortGraceMs: 40,
        samples,
      });
      const scheduler = new DetectionScheduler({
        storage: temp.storage,
        executor,
        roundTimeoutMs: 5_000,
        itemTimeoutMs: 5_000,
      });
      scheduler.start();
      try {
        const submit = scheduler.requestFull();
        const taskId = submit.task?.task.id;
        assert.ok(taskId);
        await startedPromise;
        assert.equal(pageStarted, true);
        scheduler.cancelTask(taskId);
        const view = scheduler.getTaskView(taskId);
        assert.equal(view?.task.endReason, 'cancelled');
        await executor.whenIdle();
        assert.equal(pageAborted, true);
        assert.equal(harness.manager.activeBindings.length, 0);
        assert.equal(executor.stats.browser.activePages, 0);
        assert.equal(temp.storage.tasks.getProbeRecords(taskId).length, 0);
        assert.equal(samples.length, 0);
        await sleep(40);
        assert.equal(temp.storage.tasks.getProbeRecords(taskId).length, 0);
      } finally {
        scheduler.stop();
      }
    } finally {
      await harness.cleanup();
    }
  } finally {
    temp.dispose();
  }
});

test('整轮超时中断：不发布本轮探测记录，回收绑定与页面槽位', async () => {
  const temp = createTempStorage();
  try {
    const sourceId = 'src-round-timeout';
    const node = makeCandidate(sourceId, { index: 0 });
    addSourceNodes(temp.storage, sourceId, [rawNodeOf(node)]);
    const behavior: StubNodeBehavior = {
      exitIp: '203.0.113.210',
      pageKind: 'accessible',
    };
    const harness = createFakeProbeHarness(new Map([[node.nodeKey, behavior]]));
    bindNodeLatency(harness, behavior, { state: 'measured', ms: 40 });
    try {
      let resolveStarted: (() => void) | null = null;
      const startedPromise = new Promise<void>((resolve) => {
        resolveStarted = resolve;
      });
      const samples: SanitizedProbeSample[] = [];
      let lateResolved = false;
      const pageProbe: PageProbe = async () => {
        resolveStarted?.();
        await sleep(220);
        lateResolved = true;
        return {
          verdict: { kind: 'accessible', reason: null, observedAt: new Date().toISOString() },
          evidence: { durationMs: 220, usedProxy: true, httpStatus: 200 },
        };
      };
      const executor = createExecutor(temp.storage, harness, {
        pageProbe,
        pageTimeoutMs: 5_000,
        abortGraceMs: 20,
        samples,
      });
      const scheduler = new DetectionScheduler({
        storage: temp.storage,
        executor,
        roundTimeoutMs: 60,
        itemTimeoutMs: 5_000,
      });
      scheduler.start();
      let taskId = '';
      try {
        const submit = scheduler.requestFull();
        taskId = submit.task?.task.id ?? '';
        assert.ok(taskId);
        await startedPromise;
        await waitUntil(() => scheduler.getTaskView(taskId)?.task.status === 'completed');
        const view = scheduler.getTaskView(taskId);
        assert.equal(view?.task.endReason, 'timeout');
        await executor.whenIdle();
        assert.equal(harness.manager.activeBindings.length, 0);
        assert.equal(executor.stats.browser.activePages, 0);
        assert.equal(temp.storage.tasks.getProbeRecords(taskId).length, 0);
        assert.equal(samples.length, 0);
        assert.equal(lateResolved, false);
        await sleep(240);
        assert.equal(lateResolved, true);
        assert.equal(temp.storage.tasks.getProbeRecords(taskId).length, 0);
        assert.equal(samples.length, 0);
      } finally {
        scheduler.stop();
      }
    } finally {
      await harness.cleanup();
    }
  } finally {
    temp.dispose();
  }
});

test('探测期间来源清单被替换：旧版本迟到结果不入库，新清单保持不变', async () => {
  const temp = createTempStorage();
  try {
    const sourceId = 'src-version';
    const nodeV1 = makeCandidate(sourceId, { index: 0 });
    const nodeV2 = makeCandidate(sourceId, { index: 1 });
    addSourceNodes(temp.storage, sourceId, [rawNodeOf(nodeV1)]);
    const behaviors = new Map<string, StubNodeBehavior>([
      [nodeV1.nodeKey, { exitIp: '203.0.113.210', pageKind: 'accessible' }],
      [nodeV2.nodeKey, { exitIp: '203.0.113.211', pageKind: 'accessible' }],
    ]);
    const harness = createFakeProbeHarness(behaviors);
    for (const behavior of behaviors.values()) {
      bindNodeLatency(harness, behavior, { state: 'measured', ms: 40 });
    }
    try {
      let resolveStarted: (() => void) | null = null;
      const startedPromise = new Promise<void>((resolve) => {
        resolveStarted = resolve;
      });
      const samples: SanitizedProbeSample[] = [];
      const pageProbe: PageProbe = async ({ now }) => {
        resolveStarted?.();
        await sleep(100);
        return {
          verdict: { kind: 'accessible', reason: null, observedAt: now().toISOString() },
          evidence: { durationMs: 100, usedProxy: true, httpStatus: 200 },
        };
      };
      const executor = createExecutor(temp.storage, harness, {
        pageProbe,
        pageTimeoutMs: 5_000,
        abortGraceMs: 100,
        samples,
      });
      const scheduler = new DetectionScheduler({
        storage: temp.storage,
        executor,
        roundTimeoutMs: 5_000,
        itemTimeoutMs: 5_000,
      });
      scheduler.start();
      try {
        const submit = scheduler.requestFull();
        const taskId = submit.task?.task.id;
        assert.ok(taskId);
        await startedPromise;
        temp.storage.sources.replaceSourceList({
          sourceId,
          expectedListVersion: 1,
          fetchedAt: new Date(Date.parse(PIPELINE_T0) + 1_000).toISOString(),
          storedAt: new Date(Date.parse(PIPELINE_T0) + 1_000).toISOString(),
          nodes: [rawNodeOf(nodeV2)],
        });
        await scheduler.waitForIdle();
        await executor.whenIdle();
        const view = scheduler.getTaskView(taskId);
        assert.equal(view?.task.endReason, 'normal');
        assert.equal(temp.storage.tasks.getProbeRecords(taskId).length, 0);
        assert.equal(samples.length, 0);
        assert.equal(executor.stats.droppedStaleResults, 1);
        const source = temp.storage.sources.getSource(sourceId);
        assert.equal(source?.listVersion, 2);
        const listV2 = temp.storage.sources.getSourceListVersion(sourceId, 2);
        assert.deepEqual(listV2.nodes.map((node) => node.nodeKey), [nodeV2.nodeKey]);
      } finally {
        scheduler.stop();
      }
    } finally {
      await harness.cleanup();
    }
  } finally {
    temp.dispose();
  }
});

test('探测内核失败关闭时整轮按 engine_exit 结束，失败后的结果不入库', async () => {
  const temp = createTempStorage();
  try {
    const sourceId = 'src-kernel-fail';
    const nodeA = makeCandidate(sourceId, { index: 0 });
    const nodeB = makeCandidate(sourceId, { index: 1 });
    addSourceNodes(temp.storage, sourceId, [rawNodeOf(nodeA), rawNodeOf(nodeB)]);
    const samples: SanitizedProbeSample[] = [];
    let calls = 0;
    const prober: NodeCandidateProber = {
      failed: false,
      async probe(candidate): Promise<IsolatedProbeResult> {
        calls += 1;
        (prober as { failed?: boolean }).failed = true;
        return makeFakeIsolatedResult(candidate.nodeKey);
      },
    };
    const executor = new DetectionPipelineExecutor({
      storage: temp.storage,
      prober,
      targets: STUB_TARGETS,
      pageProbe: stubPageProbe,
      abortGraceMs: 50,
      onSample: (sample) => samples.push(sample),
    });
    const run = await runFullTask(temp.storage, executor);
    assert.equal(run.endReason, 'engine_exit');
    assert.equal(calls >= 1, true);
    assert.equal(temp.storage.tasks.getProbeRecords(run.taskId).length, 0);
    assert.equal(samples.length, 0);
    assert.equal(executor.stats.recordedSamples, 0);
  } finally {
    temp.dispose();
  }
});

test('网页通过后出口后观测失败：保留可访问结论，排名资格为出口 IP 无法确认', async () => {
  const temp = createTempStorage();
  try {
    const sourceId = 'src-egress-after';
    const node = makeCandidate(sourceId, { index: 0 });
    addSourceNodes(temp.storage, sourceId, [rawNodeOf(node)]);
    let ipRequests = 0;
    const behavior: StubNodeBehavior = {
      exitIp: '203.0.113.210',
      pageKind: 'accessible',
      onRequest: (info) => {
        if (info.path !== '/stub/ip') return;
        ipRequests += 1;
        if (ipRequests === 2) behavior.responseStatus = 503;
      },
    };
    const harness = createFakeProbeHarness(new Map([[node.nodeKey, behavior]]));
    bindNodeLatency(harness, behavior, { state: 'measured', ms: 40 });
    try {
      const samples: SanitizedProbeSample[] = [];
      const executor = createExecutor(temp.storage, harness, {
        samples,
        targets: {
          egress: { ...STUB_TARGETS.egress, timeoutMs: 1_500 },
          latency: { ...STUB_TARGETS.latency, timeoutMs: 500 },
          web: STUB_TARGETS.web,
        },
      });
      const run = await runFullTask(temp.storage, executor, { itemTimeoutMs: 5_000 });
      assert.equal(run.endReason, 'normal');
      const records = probeRecordsByKey(temp.storage, run.taskId);
      const record = records.get(node.nodeKey);
      assert.ok(record);
      assert.equal(record.web?.kind, 'accessible');
      assert.deepEqual(record.egress, { state: 'unverifiable' });
      assert.deepEqual(record.latency, { state: 'failed' });
      assert.deepEqual(record.eligibility, {
        state: 'unconfirmed',
        reason: 'egress_unverifiable',
      });
      assert.equal(record.nonSelectedReason, 'egress_unverifiable');
      assert.equal(harness.kernel.controllerState.delayCalls.length, 0);
      assert.equal(harness.kit.requests.length, 3);

      const sample = samples[0];
      assert.ok(sample);
      assert.equal(sample.attribution, 'unknown');
      assert.equal(sample.web?.kind, 'accessible');
      assert.equal(sample.unknownReasons.includes('http_503'), true);
      assert.equal(harness.manager.activeBindings.length, 0);
    } finally {
      await harness.cleanup();
    }
  } finally {
    temp.dispose();
  }
});
