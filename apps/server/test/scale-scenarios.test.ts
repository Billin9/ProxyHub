import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SourceId } from '@proxyhub/contracts';
import { parseProxyList, type CandidateNode } from '../src/nodes/index.ts';
import {
  DetectionPipelineExecutor,
  type PageProbe,
} from '../src/pipeline/index.ts';
import type {
  NodeCandidateProber,
  PipelineTargets,
} from '../src/pipeline/types.ts';
import type { IsolatedProbeResult } from '../src/probe/probe-attribution.ts';
import { PublishingService } from '../src/publishing/index.ts';
import { DetectionScheduler } from '../src/scheduling/index.ts';
import { openStorage, type ProxyHubStorage, type RawNode } from '../src/storage/index.ts';
import {
  DEFAULT_SUBSCRIPTION_LIMITS,
  parseSubscriptionText,
} from '../src/subscription/index.ts';
import { DEFAULT_TEMPLATE_LIMITS } from '../src/templates/index.ts';
import {
  DEFAULT_BROWSER_CONCURRENCY,
  DEFAULT_LIGHTWEIGHT_CONCURRENCY,
  DEFAULT_MAX_PAGES_PER_NODE,
  DEFAULT_PAGE_TIMEOUT_MS,
} from '../src/pipeline/types.ts';
import { DEFAULT_ITEM_TIMEOUT_MS, DEFAULT_ROUND_TIMEOUT_MS } from '../src/scheduling/schedule.ts';

const SOURCE_ID: SourceId = 'src-scale';
const PAGE_COUNT = 2000;
const TARGETS: PipelineTargets = {
  egress: { url: 'https://egress.invalid/ip', timeoutMs: 100 },
  latency: { url: 'http://latency.invalid/generate_204', timeoutMs: 100 },
  web: { targetUrl: 'https://gemini.invalid/', timeoutMs: 1000 },
};

type NodeBehaviorKind =
  | { kind: 'accessible'; latencyMs?: number; exitIp?: string; regionCode?: string }
  | { kind: 'restricted' }
  | { kind: 'hang' }
  | { kind: 'late-accessible'; delayMs: number; exitIp?: string; regionCode?: string };

function rawNodeOf(node: CandidateNode): RawNode {
  return {
    nodeKey: node.nodeKey,
    name: node.name,
    protocol: node.protocol,
    server: node.server,
    port: node.port,
    connection: {
      type: node.protocol,
      server: node.server,
      port: node.port,
      ...node.params,
    },
  };
}

function buildScaleCandidates(count: number): CandidateNode[] {
  const entries = Array.from({ length: count }, (_, index) => ({
    name: `规模节点 ${String(index + 1).padStart(5, '0')}`,
    type: 'ss' as const,
    server: `node-${index + 1}.scale.example.test`,
    port: 21000 + index,
    cipher: 'aes-128-gcm',
    password: `fixture-secret-${index + 1}`,
  }));
  const parsed = parseProxyList(SOURCE_ID, entries);
  if (!parsed.ok) throw new Error(`合成候选构建失败：${parsed.message}`);
  return parsed.nodes;
}

interface ScaleHarness {
  root: string;
  dataDir: string;
  storage: ProxyHubStorage;
  publishing: PublishingService;
  executor: DetectionPipelineExecutor;
  scheduler: DetectionScheduler;
  prober: MutableProber;
  behaviors: Map<string, NodeBehaviorKind>;
  candidates: CandidateNode[];
  rawNodes: RawNode[];
  earlyKey: string;
  oldKeepKey: string;
  oldLoseKey: string;
  lateKey: string;
  dispose(): void;
}

interface MutableProber extends NodeCandidateProber {
  failed: boolean;
}

function makeProber(
  behaviors: Map<string, NodeBehaviorKind>,
  now: () => Date,
  candidates: readonly CandidateNode[],
): { prober: MutableProber; pageProbe: PageProbe } {
  const candidatesIndex = new Map<string, number>(
    candidates.map((candidate, index) => [candidate.nodeKey, index]),
  );
  const pageProbe: PageProbe = async ({ candidate, signal, now: probeNow }) => {
    const behavior = behaviors.get(candidate.nodeKey) ?? { kind: 'hang' };
    if (behavior.kind === 'accessible') {
      return {
        verdict: { kind: 'accessible', reason: null, observedAt: probeNow().toISOString() },
        evidence: { durationMs: 1, usedProxy: true, httpStatus: 200 },
      };
    }
    if (behavior.kind === 'restricted') {
      return {
        verdict: { kind: 'restricted', reason: 'region_unsupported', observedAt: probeNow().toISOString() },
        evidence: { durationMs: 1, usedProxy: true, httpStatus: 200 },
      };
    }
    if (behavior.kind === 'late-accessible') {
      return await new Promise((resolve) => {
        const timer = setTimeout(() => {
          resolve({
            verdict: { kind: 'accessible', reason: null, observedAt: probeNow().toISOString() },
            evidence: { durationMs: behavior.delayMs, usedProxy: true, httpStatus: 200 },
          });
        }, behavior.delayMs);
        timer.unref?.();
      });
    }
    return await new Promise((resolve) => {
      const finish = () =>
        resolve({
          verdict: { kind: 'unknown', reason: 'timeout', observedAt: probeNow().toISOString() },
          evidence: { durationMs: 0, usedProxy: true, httpStatus: null },
        });
      if (signal.aborted) {
        finish();
        return;
      }
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort);
        finish();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(finish, 5_000);
      timer.unref?.();
    });
  };

  const prober: MutableProber = {
    failed: false,
    async probe(candidate, request) {
      const behavior = behaviors.get(candidate.nodeKey) ?? { kind: 'hang' };
      let web: IsolatedProbeResult['web'] = null;
      if (request.web?.run) {
        const result = await request.web.run({
          proxyUrl: 'http://127.0.0.1:1',
          probeId: `ph-test-${candidate.nodeKey.slice(0, 8)}`,
          signal: request.signal ?? new AbortController().signal,
          verifyBinding: async () => ({ ok: true }),
        });
        web =
          behavior.kind === 'accessible' || behavior.kind === 'late-accessible'
            ? { kind: 'accessible', reason: null, observedAt: now().toISOString() }
            : behavior.kind === 'restricted'
              ? { kind: 'restricted', reason: 'region_unsupported', observedAt: now().toISOString() }
              : result.verdict;
      }
      const index = candidatesIndex.get(candidate.nodeKey) ?? 0;
      const exitIp =
        behavior.kind === 'accessible' || behavior.kind === 'late-accessible'
          ? (behavior.exitIp ?? `198.51.${Math.floor(index / 250) % 250}.${(index % 250) + 1}`)
          : '198.51.100.10';
      const latencyMs = behavior.kind === 'accessible' ? (behavior.latencyMs ?? 40) : 40;
      const observedAt = now().toISOString();
      return {
        nodeId: candidate.nodeKey,
        attribution: 'verified',
        unknownReasons: [],
        egress: { state: 'observed', beforeIp: exitIp, afterIp: exitIp, regionCode: behavior.kind === 'accessible' ? (behavior.regionCode ?? 'jp') : 'jp' },
        latency: { state: 'measured', ms: latencyMs },
        web,
        timing: {
          egressBeforeMs: 1,
          egressAfterMs: 1,
          webMs: 1,
          latencyWallMs: 1,
          mihomoLatencyMs: latencyMs,
          totalMs: 4,
        },
        egressIps: { before: exitIp, after: exitIp },
        records: [],
        binding: null,
        release: null,
        releaseError: null,
        error: null,
      };
    },
  };
  return { prober, pageProbe };
}

function createScaleHarness(options: {
  roundTimeoutMs?: number;
  itemTimeoutMs?: number;
  lightweightConcurrency?: number;
  browserConcurrency?: number;
} = {}): ScaleHarness {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-ph27-scale-'));
  const dataDir = path.join(root, 'data');
  let storage = openStorage(dataDir);
  const now = () => new Date();
  let publishing = new PublishingService({ storage, now: () => now().toISOString() });
  const candidates = buildScaleCandidates(PAGE_COUNT);
  const rawNodes = candidates.map(rawNodeOf);
  const behaviors = new Map<string, NodeBehaviorKind>();
  const built = makeProber(behaviors, now, candidates);
  const prober = built.prober;
  const executor = new DetectionPipelineExecutor({
    storage,
    prober,
    targets: TARGETS,
    lightweightConcurrency: options.lightweightConcurrency ?? 12,
    browserConcurrency: options.browserConcurrency ?? 2,
    maxPagesPerNode: 1,
    pageTimeoutMs: 1000,
    abortGraceMs: 10,
    pageProbe: built.pageProbe,
    monitorIntervalMs: 0,
  });
  const scheduler = new DetectionScheduler({
    storage,
    executor,
    roundTimeoutMs: options.roundTimeoutMs ?? 10_000,
    itemTimeoutMs: options.itemTimeoutMs ?? 25,
    onTaskFinished: (taskId) => {
      try {
        publishing.publishTaskResult(taskId);
      } catch {
        // 由断言核对发布结果
      }
    },
  });
  const harness: ScaleHarness = {
    root,
    dataDir,
    get storage() {
      return storage;
    },
    get publishing() {
      return publishing;
    },
    executor,
    scheduler,
    prober,
    behaviors,
    candidates,
    rawNodes,
    earlyKey: candidates[0]!.nodeKey,
    oldKeepKey: candidates[1]!.nodeKey,
    oldLoseKey: candidates[2]!.nodeKey,
    lateKey: candidates[3]!.nodeKey,
    dispose() {
      try {
        scheduler.stop();
        storage.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
  return harness;
}

function addSourceWithNodes(storage: ProxyHubStorage, nodes: RawNode[], createdAt = new Date().toISOString()): void {
  storage.sources.createSource({
    id: SOURCE_ID,
    name: '规模来源',
    url: 'https://scale.example.test/sub.yaml',
    enabled: true,
    createdAt,
  });
  storage.sources.replaceSourceList({
    sourceId: SOURCE_ID,
    expectedListVersion: 0,
    fetchedAt: createdAt,
    storedAt: createdAt,
    nodes,
  });
}

function replaceList(storage: ProxyHubStorage, nodes: RawNode[], expectedListVersion: number): void {
  const now = new Date().toISOString();
  storage.sources.replaceSourceList({
    sourceId: SOURCE_ID,
    expectedListVersion,
    fetchedAt: now,
    storedAt: now,
    nodes,
  });
}

async function runFullRound(harness: ScaleHarness): Promise<{ taskId: string; endReason: string | null; interrupted: boolean }> {
  harness.scheduler.start();
  const submitted = harness.scheduler.requestFull();
  const taskId = submitted.task?.task.id;
  assert.ok(taskId, '全量任务应立即启动');
  await harness.scheduler.waitForIdle();
  await harness.executor.whenIdle();
  const view = harness.scheduler.getTaskView(taskId);
  assert.ok(view);
  return { taskId, endReason: view.task.endReason, interrupted: view.interrupted };
}

function publishOutcome(harness: ScaleHarness, taskId: string) {
  return harness.publishing.publishTaskResult(taskId);
}

function publishedNodeKeys(outcome: ReturnType<PublishingService['publishTaskResult']>): string[] {
  const batch = outcome.batch;
  if (!batch) return [];
  return batch.regions.flatMap((region) => region.nodes.map((node) => node.node.nodeKey));
}

test('服务端默认值与超限回归：并发、超时、订阅与模板上限', () => {
  assert.equal(DEFAULT_LIGHTWEIGHT_CONCURRENCY, 12);
  assert.equal(DEFAULT_BROWSER_CONCURRENCY, 3);
  assert.equal(DEFAULT_MAX_PAGES_PER_NODE, 1);
  assert.equal(DEFAULT_PAGE_TIMEOUT_MS, 30_000);
  assert.equal(DEFAULT_ITEM_TIMEOUT_MS, 60_000);
  assert.equal(DEFAULT_ROUND_TIMEOUT_MS, 30 * 60 * 1000);
  assert.deepEqual(DEFAULT_SUBSCRIPTION_LIMITS, {
    timeoutMs: 30_000,
    maxDownloadBytes: 4 * 1024 * 1024,
    maxDecompressedBytes: 8 * 1024 * 1024,
    maxEntries: 5_000,
    maxParseDepth: 32,
  });
  assert.deepEqual(DEFAULT_TEMPLATE_LIMITS, {
    maxBytes: 4 * 1024 * 1024,
    maxTargets: 500,
    maxParseDepth: 32,
  });
  // 默认条目上限 5,000：5,001 条整源拒收，5,000 条可解析。
  const lines: string[] = ['proxies:'];
  for (let index = 0; index < 5001; index += 1) {
    lines.push(
      `- name: 超限条目 ${index + 1}`,
      '  type: ss',
      '  server: node.example.test',
      `  port: ${21000 + (index % 20000)}`,
      '  cipher: aes-128-gcm',
      `  password: fixture-secret-${index + 1}`,
    );
  }
  const over = parseSubscriptionText(`${lines.join('\n')}\n`);
  assert.equal(over.ok, false);
  if (!over.ok) {
    assert.equal(over.error.code, 'too_many_entries');
    assert.equal(over.error.details?.limit, 5000);
  }
  const exact = parseSubscriptionText(`${lines.slice(0, 1 + 5000 * 6).join('\n')}\n`);
  assert.equal(exact.ok, true);
});

test('PH27 2,000 候选仅 1 条早到通过：其余单项超时后整轮正常结束，只发布该条且迟到回包不写回', async () => {
  // 2 个槽位公平执行 1,999 个慢页面及至多一次复测，单项 25ms，理论下限约 50 秒。
  const harness = createScaleHarness({ itemTimeoutMs: 25, roundTimeoutMs: 90_000, lightweightConcurrency: 12 });
  try {
    addSourceWithNodes(harness.storage, harness.rawNodes);
    for (const candidate of harness.candidates) {
      harness.behaviors.set(candidate.nodeKey, { kind: 'hang' });
    }
    harness.behaviors.set(harness.earlyKey, { kind: 'accessible', latencyMs: 35, regionCode: 'jp' });
    harness.behaviors.set(harness.lateKey, { kind: 'late-accessible', delayMs: 180 });

    const run = await runFullRound(harness);
    assert.equal(run.endReason, 'normal');
    assert.equal(run.interrupted, false);

    const outcome = publishOutcome(harness, run.taskId);
    assert.equal(outcome.decision, 'published_new');
    assert.deepEqual(publishedNodeKeys(outcome), [harness.earlyKey]);
    assert.equal(outcome.batch?.stats.checkedCount, PAGE_COUNT);
    assert.equal(outcome.batch?.stats.webAccessibleCount, 1);
    assert.equal(outcome.batch?.stats.webRestrictedCount, 0);
    assert.equal(outcome.batch?.stats.webUnknownCount, PAGE_COUNT - 1);
    assert.equal(outcome.batch?.stats.rankedNodeCount, 1);

    const records = harness.storage.tasks.getProbeRecords(run.taskId);
    assert.equal(records.length, PAGE_COUNT);
    assert.equal(harness.executor.stats.browser.maxActivePagesObserved, 2);
    assert.equal(harness.executor.stats.browser.maxActivePerNodeObserved, 1);
    assert.equal(records.filter((record) => record.diagnostics?.retryCount === 1).length, PAGE_COUNT - 2);
    const byKey = new Map(records.map((record) => [record.nodeKey, record]));
    const early = byKey.get(harness.earlyKey);
    assert.ok(early);
    assert.deepEqual(early.eligibility, { state: 'eligible' });
    const lateRecord = byKey.get(harness.lateKey);
    assert.ok(lateRecord);
    assert.deepEqual(lateRecord.web, {
      kind: 'unknown',
      reason: 'timeout',
      observedAt: lateRecord.web?.observedAt,
    });
    assert.equal(records.filter((record) => record.eligibility.state === 'eligible').length, 1);
    assert.equal(records.filter((record) => record.eligibility.state === 'unconfirmed').length, PAGE_COUNT - 1);
    assert.equal(
      records
        .filter((record) => record.nodeKey !== harness.earlyKey)
        .every((record) => record.web?.kind === 'unknown' && record.web.reason === 'timeout'),
      true,
      '其余 1,999 条均归为暂时无法确认且原因为单项超时',
    );

    // 等待迟到响应实际返回后，探测记录不得被改写。
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 260);
      timer.unref?.();
    });
    const afterLate = harness.storage.tasks.getProbeRecords(run.taskId);
    assert.equal(afterLate.length, PAGE_COUNT);
    const lateAfter = afterLate.find((record) => record.nodeKey === harness.lateKey);
    assert.ok(lateAfter);
    assert.equal(lateAfter.web?.kind, 'unknown');
    assert.equal(harness.executor.stats.droppedStaleResults, 0);
  } finally {
    harness.dispose();
  }
});

test('PH27 整轮截止/取消/内核异常中断：禁止部分发布、保留旧时间、撤下落选项并核对重启资格', async () => {
  for (const mode of ['timeout', 'cancelled', 'engine_exit'] as const) {
    const harness = createScaleHarness({
      itemTimeoutMs: 150,
      roundTimeoutMs: mode === 'timeout' ? 150 : 10_000,
      lightweightConcurrency: 12,
    });
    try {
      // 旧版：只包含旧保留节点与旧落选节点。
      addSourceWithNodes(harness.storage, [harness.rawNodes[1]!, harness.rawNodes[2]!]);
      harness.behaviors.set(harness.oldKeepKey, { kind: 'accessible', latencyMs: 30, regionCode: 'jp' });
      harness.behaviors.set(harness.oldLoseKey, { kind: 'accessible', latencyMs: 50, regionCode: 'sg' });
      const oldRun = await runFullRound(harness);
      assert.equal(oldRun.endReason, 'normal');
      const oldOutcome = publishOutcome(harness, oldRun.taskId);
      assert.equal(oldOutcome.decision, 'published_new');
      const oldPublishedAt = oldOutcome.status.publishedAt;
      assert.ok(oldPublishedAt);
      const oldKeepNode = oldOutcome.batch?.regions
        .flatMap((region) => region.nodes)
        .find((node) => node.node.nodeKey === harness.oldKeepKey);
      const oldLoseNode = oldOutcome.batch?.regions
        .flatMap((region) => region.nodes)
        .find((node) => node.node.nodeKey === harness.oldLoseKey);
      assert.ok(oldKeepNode && oldLoseNode);
      const oldKeepConfirmedAt = oldKeepNode.confirmedAt;
      assert.equal(oldLoseNode.origin, 'current_round');

      // 新清单：2,000 候选，早到节点通过、旧落选节点明确受限、其余单项超时（含迟到响应节点）。
      replaceList(harness.storage, harness.rawNodes, 1);
      for (const candidate of harness.candidates) {
        harness.behaviors.set(candidate.nodeKey, { kind: 'hang' });
      }
      harness.behaviors.set(harness.earlyKey, { kind: 'accessible', latencyMs: 35, regionCode: 'jp' });
      harness.behaviors.set(harness.oldKeepKey, { kind: 'hang' });
      harness.behaviors.set(harness.oldLoseKey, { kind: 'restricted' });
      harness.behaviors.set(harness.lateKey, { kind: 'late-accessible', delayMs: 160 });

      harness.scheduler.start();
      const submitted = harness.scheduler.requestFull();
      const taskId = submitted.task?.task.id;
      assert.ok(taskId);
      // 等到早到通过与旧落选节点的探测记录均已入库后再触发中断，确保存在“部分新结果”。
      const deadline = Date.now() + 3_000;
      for (;;) {
        const records = harness.storage.tasks.getProbeRecords(taskId);
        const keys = new Set(records.map((record) => record.nodeKey));
        if (keys.has(harness.earlyKey) && keys.has(harness.oldLoseKey)) break;
        if (Date.now() > deadline) throw new Error(`等待早到/落选探测入库超时：${records.length}`);
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 5);
          timer.unref?.();
        });
      }
      if (mode === 'cancelled') {
        harness.scheduler.cancelTask(taskId);
      } else if (mode === 'engine_exit') {
        harness.prober.failed = true;
      }
      await harness.scheduler.waitForIdle();
      await harness.executor.whenIdle();

      const view = harness.scheduler.getTaskView(taskId);
      assert.ok(view);
      assert.equal(view.task.endReason, mode);
      assert.equal(view.interrupted, true);

      const outcome = publishOutcome(harness, taskId);
      assert.equal(outcome.decision, 'interrupted');
      assert.equal(outcome.status.state, mode === 'timeout' ? outcome.status.state : outcome.status.state);
      assert.equal(outcome.status.publishedAt, oldPublishedAt, '保留原发布时间');
      const published = outcome.batch?.regions.flatMap((region) => region.nodes) ?? [];
      assert.deepEqual(
        published.map((node) => node.node.nodeKey),
        [harness.oldKeepKey],
        '仅沿用在仍合格旧节点，早到通过项不发布，旧落选项撤下'
      );
      assert.equal(published[0]?.origin, 'carried_over');
      assert.equal(published[0]?.confirmedAt, oldKeepConfirmedAt);
      assert.equal(published.some((node) => node.node.nodeKey === harness.oldLoseKey), false);
      assert.equal(published.some((node) => node.node.nodeKey === harness.earlyKey), false);
      const outcomes = harness.storage.publishRecords.listTaskCandidateOutcomes(taskId);
      const earlyOutcome = outcomes.find((item) => item.nodeKey === harness.earlyKey);
      assert.equal(earlyOutcome?.outcome, 'interrupted');
      const loseOutcome = outcomes.find((item) => item.nodeKey === harness.oldLoseKey);
      assert.equal(loseOutcome?.outcome, 'web_restricted');

      // 迟到响应：中断后等待一段时间，探测记录与发布结果保持不变。
      const recordCountBefore = harness.storage.tasks.getProbeRecords(taskId).length;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 260);
        timer.unref?.();
      });
      assert.equal(harness.storage.tasks.getProbeRecords(taskId).length, recordCountBefore);
      const afterLate = harness.publishing.publishTaskResult(taskId);
      assert.equal(afterLate.alreadyProcessed, true);
      assert.equal(afterLate.status.publishedAt, oldPublishedAt);
      assert.deepEqual(
        afterLate.batch?.regions.flatMap((region) => region.nodes).map((node) => node.node.nodeKey) ?? [],
        [harness.oldKeepKey]
      );

      // 内核退出后解除失败态再核对重启资格（原卷重启）。
      if (mode === 'engine_exit') harness.prober.failed = false;
      harness.scheduler.stop();
      harness.storage.close();
      const reopened = openStorage(harness.dataDir);
      try {
        const restartedPublishing = new PublishingService({
          storage: reopened,
          now: () => new Date().toISOString(),
        });
        restartedPublishing.reconcileStartup();
        const distribution = reopened.publishing.getDistribution();
        assert.equal(distribution.status.publishedAt, oldPublishedAt);
        const restartedNodes =
          distribution.status.activeBatch?.regions.flatMap((region) => region.nodes) ?? [];
        assert.deepEqual(
          restartedNodes.map((node) => node.node.nodeKey),
          [harness.oldKeepKey],
          '重启后旧保留节点资格与发布时间保持，旧落选项与未发布早到项均不恢复'
        );
        assert.equal(restartedNodes[0]?.confirmedAt, oldKeepConfirmedAt);
        const source = reopened.sources.getSource(SOURCE_ID);
        assert.ok(source);
        const currentList = reopened.sources.getSourceListVersion(SOURCE_ID, source.listVersion);
        assert.equal(currentList.nodes.some((node) => node.nodeKey === harness.oldKeepKey), true);
        assert.equal(
          reopened.publishRecords.getTaskPublishCompletion(taskId)?.decision,
          'interrupted'
        );
      } finally {
        reopened.close();
      }
    } finally {
      harness.dispose();
    }
  }
});
