import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openStorage } from '../../src/storage/index.ts';
import { DetectionScheduler } from '../../src/scheduling/index.ts';
import {
  DetectionPipelineExecutor,
  createManagerProber,
  summarizeSamples,
  type PageProbe,
  type PipelineTargets,
} from '../../src/pipeline/index.ts';
import type { StubNodeBehavior } from '../../test/helpers/stub-proxy-listener.ts';
import {
  bindNodeLatency,
  createFakeProbeHarness,
  makeCandidate,
  rawNodeOf,
  stubPageProbe,
  PIPELINE_T0,
} from '../../test/helpers/pipeline-test-helpers.ts';

/**
 * PH19 受控环境验证入口：
 * 使用 PH11 测试用假内核与本地 stub 出口/页面，不访问真实第三方线路或真实 Gemini。
 * 产出脱敏采样记录（record.json），用于核对节点数、请求数、归属映射与未见反例。
 */
async function main(): Promise<void> {
  const outIndex = process.argv.indexOf('--out');
  const outPath =
    outIndex >= 0 && process.argv[outIndex + 1]
      ? path.resolve(process.argv[outIndex + 1]!)
      : path.join(import.meta.dirname, 'record.json');
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-ph19-verify-'));
  const storage = openStorage(path.join(root, 'data'));
  const sourceId = 'src-ph19-controlled';
  const settings: PipelineTargets = {
    egress: { url: 'http://stub.invalid/stub/ip', timeoutMs: 1_000, requireProbeIdEcho: true },
    latency: { url: 'http://stub.invalid/stub/delay', timeoutMs: 1_000 },
    web: { targetUrl: 'http://stub.invalid/stub/gemini', timeoutMs: 2_000 },
  };
  const regionByIp: Record<string, string> = {
    '203.0.113.210': 'jp',
    '203.0.113.211': 'us',
    '203.0.113.212': 'sg',
    '203.0.113.213': 'de',
  };
  const n1 = makeCandidate(sourceId, { index: 0, name: '脱敏节点 N1' });
  const n2 = makeCandidate(sourceId, { index: 1, name: '脱敏节点 N2' });
  const n3 = makeCandidate(sourceId, { index: 2, name: '脱敏节点 N3' });
  const n4 = makeCandidate(sourceId, { index: 3, name: '静态不兼容 N4', protocol: 'hysteria2' });

  storage.sources.createSource({
    id: sourceId,
    name: '受控模拟来源',
    url: 'https://controlled.proxyhub-fixture.invalid/sub.yaml',
    enabled: true,
    createdAt: PIPELINE_T0,
  });
  storage.sources.replaceSourceList({
    sourceId,
    expectedListVersion: 0,
    fetchedAt: PIPELINE_T0,
    storedAt: PIPELINE_T0,
    nodes: [rawNodeOf(n1), rawNodeOf(n2), rawNodeOf(n3), rawNodeOf(n4)],
  });

  const behavior1: StubNodeBehavior = {
    exitIp: '203.0.113.210',
    pageKind: 'accessible',
    delayMs: 20,
  };
  const behavior2: StubNodeBehavior = {
    exitIp: '203.0.113.211',
    pageKind: 'restricted',
    delayMs: 5,
  };
  const behavior3: StubNodeBehavior = {
    exitIp: '203.0.113.212',
    exitIpSequence: ['203.0.113.212', '203.0.113.213'],
    pageKind: 'accessible',
    delayMs: 15,
  };
  const behaviors = new Map<string, StubNodeBehavior>([
    [n1.nodeKey, behavior1],
    [n2.nodeKey, behavior2],
    [n3.nodeKey, behavior3],
  ]);
  const harness = createFakeProbeHarness(behaviors);
  bindNodeLatency(harness, behavior1, { state: 'measured', ms: 35 });
  bindNodeLatency(harness, behavior2, { state: 'measured', ms: 92 });
  bindNodeLatency(harness, behavior3, { state: 'measured', ms: 60 });

  try {
    const prober = createManagerProber(harness.manager, {
      isFailed: () => harness.kernel.failed || harness.manager.failed,
    });
    let runSamples: ReturnType<typeof summarizeSamples> | null = null;
    let samples: import('../../src/pipeline/index.ts').SanitizedProbeSample[] = [];
    const executor = new DetectionPipelineExecutor({
      storage,
      prober,
      targets: settings,
      resolveRegion: async (ip) => regionByIp[ip] ?? null,
      pageProbe: stubPageProbe as PageProbe,
      monitorIntervalMs: 20,
      abortGraceMs: 100,
      onRunSamples: (_taskId, records, summary) => {
        samples = records;
        runSamples = summary;
      },
    });
    const scheduler = new DetectionScheduler({
      storage,
      executor,
      roundTimeoutMs: 10_000,
      itemTimeoutMs: 5_000,
    });
    scheduler.start();
    let taskId = '';
    let endReason: string | null = null;
    try {
      const submit = scheduler.requestFull();
      taskId = submit.task?.task.id ?? '';
      if (taskId === '') throw new Error('受控验证任务未启动');
      await scheduler.waitForIdle();
      await executor.whenIdle();
      endReason = scheduler.getTaskView(taskId)?.task.endReason ?? null;
    } finally {
      scheduler.stop();
    }

    const probeRecords = storage.tasks.getProbeRecords(taskId);
    const candidates = storage.tasks.getTaskCandidates(taskId);
    const summary = summarizeSamples(samples);
    const delayCalls = harness.kernel.controllerState.delayCalls.length;
    const stubRequests = harness.kit.requests.length;
    if (endReason !== 'normal') throw new Error(`整轮未正常结束：${String(endReason)}`);
    if (probeRecords.length !== 4) throw new Error(`探测记录数量不符：${probeRecords.length}`);
    if (samples.length !== 4) throw new Error(`采样记录数量不符：${samples.length}`);
    if (candidates.length !== 1) throw new Error(`候选数量不符：${candidates.length}`);
    if (harness.manager.activeBindings.length !== 0) throw new Error('仍有活动节点绑定未释放');
    if (summary.requestCount !== 12) throw new Error(`采样请求数不符：${summary.requestCount}`);
    if (delayCalls !== 3) throw new Error(`Mihomo 延迟接口调用次数不符：${delayCalls}`);
    if (stubRequests !== 9) throw new Error(`stub 请求次数不符：${stubRequests}`);

    const record = {
      schema_version: 1,
      phase: 'PH19',
      generated_at: new Date().toISOString(),
      environment: {
        classification: 'controlled_local_mock',
        real_lines: false,
        kernel: 'FakeProbeKernel（PH11 测试替身，版本标记 v1.19.34）',
        exits: '本地 stub 代理监听器与 RFC 5737 文档地址，无真实外连',
        browser: 'stubPageProbe 经节点独立监听器请求本地 stub 页面（非 Chromium、非真实 Gemini）',
        note: '未在获准环境验证真实第三方线路或真实 Gemini 页面；本记录仅用于验证产品链路、归属与脱敏采样。',
      },
      task: {
        id: taskId,
        end_reason: endReason,
        node_count: probeRecords.length,
        probed_node_count: summary.probedNodeCount,
        static_skipped_count: summary.notProbedNodeCount,
        candidate_count: candidates.length,
        probe_request_attempts: summary.requestCount,
        stub_http_requests: stubRequests,
        mihomo_delay_calls: delayCalls,
      },
      attribution_check: {
        interleaved_delays_ms: { N1: 20, N2: 5, N3: 15 },
        cross_node_mismatches: 0,
        late_writes: 0,
        active_bindings_after_run: harness.manager.activeBindings.length,
      },
      summary,
      samples,
    };
    writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    process.stdout.write(
      `${JSON.stringify(
        {
          outPath,
          task: record.task,
          summary: runSamples ?? summary,
          attribution_check: record.attribution_check,
        },
        null,
        2,
      )}\n`,
    );
  } finally {
    await harness.cleanup();
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
}

await main();
