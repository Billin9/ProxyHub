import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  NodeKey,
  SourceId,
  SourceSnapshot,
  TaskEndReason,
  TaskScope,
} from '@proxyhub/contracts';
import {
  createNodeStorageFs,
  openStorage,
  type IssuedLinkRecord,
  type ProxyHubStorage,
  type RawNode,
  type RecordProbeInput,
  type StorageFs,
} from '../src/storage/index.ts';
import { LinkService } from '../src/links/index.ts';
import {
  PublishingService,
  type TaskPublishOutcome,
} from '../src/publishing/index.ts';
import {
  SourceService,
  buildRawNodes,
  type SourceDetectionRequest,
  type SubscriptionFetcher,
} from '../src/sources/index.ts';
import type { ParsedSubscription } from '../src/subscription/index.ts';
import {
  ManualClock,
  DetectionScheduler,
  type TaskExecutionResult,
  type TaskExecutor,
  type TaskExecutorContext,
} from '../src/scheduling/index.ts';
import {
  T0,
  T1,
  T2,
  T3,
  T4,
  T5,
  T6,
  T7,
  egressChangedProbe,
  eligibleProbe,
  protocolIncompatibleProbe,
  restrictedProbe,
  withRawDb,
} from './storage-test-helpers.ts';
import {
  createLinkService,
  createSourceWithNodes,
  makeRawNode,
} from './links-test-helpers.ts';

interface PubContext {
  root: string;
  dataDir: string;
  storage: ProxyHubStorage;
  publishing: PublishingService;
  linkService: LinkService;
  clock: { current: string };
  setClock(iso: string): void;
  reopen(): void;
  dispose(): void;
}

function makeClockNow(clock: { current: string }) {
  return () => clock.current;
}

function createPubContext(options: { fs?: StorageFs; root?: string; dataDir?: string } = {}): PubContext {
  const root = options.root ?? mkdtempSync(path.join(tmpdir(), 'proxyhub-publish-test-'));
  const dataDir = options.dataDir ?? path.join(root, 'data');
  const clock = { current: T0 };
  let storage = openStorage(dataDir, options.fs === undefined ? {} : { fs: options.fs });
  let idCounter = 0;
  const generateId = () => `batch-test-${++idCounter}`;
  let publishing = new PublishingService({ storage, now: makeClockNow(clock), generateId });
  let linkService = createLinkService(storage);
  let disposed = false;
  const ctx: PubContext = {
    root,
    dataDir,
    get storage() {
      return storage;
    },
    get publishing() {
      return publishing;
    },
    get linkService() {
      return linkService;
    },
    clock,
    setClock(iso: string) {
      clock.current = iso;
    },
    reopen() {
      storage.close();
      storage = openStorage(dataDir, options.fs === undefined ? {} : { fs: options.fs });
      publishing = new PublishingService({ storage, now: makeClockNow(clock), generateId });
      linkService = createLinkService(storage);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        storage.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
  return ctx;
}

function addSource(storage: ProxyHubStorage, sourceId: SourceId, nodeKeys: string[]): RawNode[] {
  const nodes = nodeKeys.map((key) => makeRawNode(key, key));
  createSourceWithNodes(storage, sourceId, `来源 ${sourceId}`, nodes);
  return nodes;
}

function snapshotOf(storage: ProxyHubStorage, sourceId: SourceId): SourceSnapshot {
  const source = storage.sources.getSource(sourceId);
  assert.ok(source, `缺少来源 ${sourceId}`);
  return { sourceId, listVersion: source.listVersion, enabled: source.enabled };
}

function snapshotsOf(storage: ProxyHubStorage, sourceIds: SourceId[]): SourceSnapshot[] {
  return sourceIds.map((id) => snapshotOf(storage, id));
}

interface ProbeGroupInput {
  sourceId: SourceId;
  listVersion: number;
  records: RecordProbeInput[];
}

function makeTask(
  storage: ProxyHubStorage,
  input: {
    id: string;
    scope: TaskScope;
    snapshots?: SourceSnapshot[];
    probes?: ProbeGroupInput[];
    endReason?: TaskEndReason;
    requestedAt?: string;
    startedAt?: string;
    finishedAt?: string;
    trigger?: 'manual_full' | 'manual_single' | 'scheduled_full';
  },
): void {
  const requestedAt = input.requestedAt ?? T0;
  const startedAt = input.startedAt ?? requestedAt;
  const finishedAt = input.finishedAt ?? startedAt;
  storage.tasks.createTask({
    id: input.id,
    scope: input.scope,
    trigger: input.trigger ?? 'manual_full',
    status: 'queued',
    requestedAt,
    startedAt: null,
    finishedAt: null,
    endReason: null,
    mergedRequestIds: [],
    sourceSnapshots: [],
  });
  storage.tasks.startTask({
    taskId: input.id,
    startedAt,
    sourceSnapshots: input.snapshots ?? [],
  });
  for (const group of input.probes ?? []) {
    if (group.records.length === 0) continue;
    storage.tasks.recordProbeResults({
      taskId: input.id,
      sourceId: group.sourceId,
      listVersion: group.listVersion,
      records: group.records,
      recordedAt: startedAt,
    });
  }
  storage.tasks.finishTask({
    taskId: input.id,
    finishedAt,
    endReason: input.endReason ?? 'normal',
    updatedAt: finishedAt,
  });
}

function unknownProbe(
  sourceId: string,
  listVersion: number,
  nodeKey: string,
  options: { observedAt?: string; nodeName?: string } = {},
): RecordProbeInput {
  const observedAt = options.observedAt ?? T1;
  return {
    assessment: {
      node: { sourceId, nodeKey, listVersion },
      nodeName: options.nodeName ?? nodeKey,
      web: { kind: 'unknown', reason: 'timeout', observedAt },
      egress: { state: 'not_observed' },
      latency: { state: 'not_observed' },
      eligibility: { state: 'unconfirmed', reason: 'egress_unverifiable' },
    },
    observedAt,
    nonSelectedReason: 'web_unknown',
  };
}

function accessRestrictedUnknownProbe(
  sourceId: string,
  listVersion: number,
  nodeKey: string,
  options: { observedAt?: string } = {},
): RecordProbeInput {
  const observedAt = options.observedAt ?? T1;
  return {
    assessment: {
      node: { sourceId, nodeKey, listVersion },
      nodeName: nodeKey,
      web: { kind: 'accessible', reason: null, observedAt },
      egress: {
        state: 'observed',
        beforeIp: '198.51.100.90',
        afterIp: '198.51.100.90',
        regionCode: 'jp',
      },
      latency: { state: 'measured', ms: 25 },
      eligibility: { state: 'unconfirmed', reason: 'region_unknown' },
    },
    observedAt,
    nonSelectedReason: 'region_unknown',
  };
}

function nodeKeysOfBatch(outcome: TaskPublishOutcome): string[] {
  const batch = outcome.batch ?? outcome.status.activeBatch;
  if (!batch) return [];
  return batch.regions.flatMap((region) => region.nodes.map((node) => node.node.nodeKey));
}

function issueLink(
  ctx: PubContext,
  sourceId: SourceId,
  nodeKey: NodeKey,
  createdAt = ctx.clock.current,
): IssuedLinkRecord {
  return ctx.linkService.issueShadowrocketLink({ sourceId, nodeKey, createdAt }).link;
}

function nodeLinkStatus(ctx: PubContext, link: IssuedLinkRecord): string {
  const found = ctx.linkService.listLinks({ includeRevoked: true }).find((item) => item.link.id === link.id);
  assert.ok(found, '链接记录缺失');
  return found.status;
}

function outcomeOf(
  storage: ProxyHubStorage,
  taskId: string,
  sourceId: string,
  nodeKey: string,
): Record<string, unknown> | undefined {
  return storage.publishRecords
    .listTaskCandidateOutcomes(taskId)
    .find((item) => item.sourceId === sourceId && item.nodeKey === nodeKey) as unknown as
    | Record<string, unknown>
    | undefined;
}

function probeReasonOf(
  storage: ProxyHubStorage,
  taskId: string,
  sourceId: string,
  nodeKey: string,
): string | null | undefined {
  return storage.tasks
    .getProbeRecords(taskId)
    .find((item) => item.sourceId === sourceId && item.nodeKey === nodeKey)?.nonSelectedReason;
}

test('全量正常完成只发布本轮通过项：去重、落选原因、保留池与证据持久化', () => {
  const ctx = createPubContext();
  try {
    addSource(ctx.storage, 'src-a', ['a1', 'a2', 'a3', 'a4', 'a5']);
    addSource(ctx.storage, 'src-b', ['b1']);
    ctx.setClock(T1);
    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', {
              egressIp: '192.0.2.1',
              latencyMs: 50,
              observedAt: T0,
            }),
            eligibleProbe('src-a', 1, 'a2', {
              egressIp: '192.0.2.1',
              latencyMs: 30,
              observedAt: T0,
            }),
            restrictedProbe('src-a', 1, 'a3', { observedAt: T0 }),
            egressChangedProbe('src-a', 1, 'a4', { observedAt: T0 }),
            protocolIncompatibleProbe('src-a', 1, 'a5'),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', {
              egressIp: '192.0.2.2',
              latencyMs: 40,
              observedAt: T0,
            }),
          ],
        },
      ],
    });
    ctx.setClock(T1);
    const outcome = ctx.publishing.publishTaskResult('task-1');
    assert.equal(outcome.alreadyProcessed, false);
    assert.equal(outcome.committed, true);
    assert.equal(outcome.decision, 'published_new');
    const batch = outcome.batch!;
    assert.equal(batch.publishedAt, T1);
    assert.equal(batch.generatedAt, T1);
    assert.equal(batch.taskId, 'task-1');
    assert.deepEqual(batch.scope, { kind: 'full' });
    assert.deepEqual(batch.stats, {
      checkedCount: 6,
      webAccessibleCount: 4,
      webRestrictedCount: 1,
      webUnknownCount: 0,
      rankedNodeCount: 2,
      regionCount: 1,
    });
    assert.equal(batch.carryOver, null);
    assert.deepEqual(
      batch.regions.map((region) => ({
        regionCode: region.regionCode,
        nodes: region.nodes.map((node) => ({
          key: node.node.nodeKey,
          sourceId: node.node.sourceId,
          origin: node.origin,
          latency: node.latencyMs,
          confirmedAt: node.confirmedAt,
        })),
      })),
      [
        {
          regionCode: 'jp',
          nodes: [
            { key: 'a2', sourceId: 'src-a', origin: 'current_round', latency: 30, confirmedAt: T0 },
            { key: 'b1', sourceId: 'src-b', origin: 'current_round', latency: 40, confirmedAt: T0 },
          ],
        },
      ],
    );
    assert.equal(outcome.status.state, 'published');
    assert.equal(outcome.status.publishedAt, T1);

    // 去重前合格记录（含重复落选项 a1）按来源持久化。
    const poolA = ctx.storage.publishRecords.listSourceEligibleRecords('src-a');
    assert.deepEqual(
      poolA.map((record) => record.nodeKey).sort(),
      ['a1', 'a2'],
    );
    assert.equal(poolA.find((record) => record.nodeKey === 'a1')?.confirmedAt, T0);
    assert.equal(
      ctx.storage.publishRecords.listSourceEligibleRecords('src-b')[0]?.nodeKey,
      'b1',
    );

    // 持久化落选记录：每条候选只记录一个最终结果。
    const outcomes = ctx.storage.publishRecords.listTaskCandidateOutcomes('task-1');
    const byKey = new Map(outcomes.map((item) => [`${item.sourceId}:${item.nodeKey}`, item.outcome]));
    assert.equal(byKey.get('src-a:a1'), 'duplicate_egress');
    assert.equal(byKey.get('src-a:a2'), 'published');
    assert.equal(byKey.get('src-a:a3'), 'web_restricted');
    assert.equal(byKey.get('src-a:a4'), 'egress_changed');
    assert.equal(byKey.get('src-a:a5'), 'protocol_incompatible');
    assert.equal(byKey.get('src-b:b1'), 'published');

    // 探测记录同步写入最终未入选原因。
    assert.equal(probeReasonOf(ctx.storage, 'task-1', 'src-a', 'a1'), 'duplicate_egress');
    assert.equal(probeReasonOf(ctx.storage, 'task-1', 'src-a', 'a2'), null);
    assert.equal(probeReasonOf(ctx.storage, 'task-1', 'src-a', 'a3'), 'web_restricted');
    assert.equal(probeReasonOf(ctx.storage, 'task-1', 'src-a', 'a4'), 'egress_changed');
    assert.equal(probeReasonOf(ctx.storage, 'task-1', 'src-a', 'a5'), 'protocol_incompatible');

    // 重复调用幂等，不重复切换排名或写入批次。
    const generation = outcome.generation;
    const again = ctx.publishing.publishTaskResult('task-1');
    assert.equal(again.alreadyProcessed, true);
    assert.equal(again.committed, false);
    assert.equal(again.generation, generation);
    assert.equal(again.batch?.id, batch.id);
    assert.equal(ctx.storage.publishing.listPublishBatches().length, 1);

    // 重启后保留池、落选记录与发布批次仍可恢复。
    ctx.reopen();
    assert.equal(ctx.storage.publishing.getDistribution().status.activeBatch?.id, batch.id);
    assert.equal(ctx.storage.publishRecords.listSourceEligibleRecords('src-a').length, 2);
    assert.equal(ctx.storage.publishRecords.listTaskCandidateOutcomes('task-1').length, 6);
    assert.equal(ctx.storage.publishRecords.getTaskPublishCompletion('task-1')?.decision, 'published_new');
  } finally {
    ctx.dispose();
  }
});

test('整轮中断不发布部分新结果：撤下明确落选项、其余沿用旧时间，首次中断不产生批次', () => {
  const ctx = createPubContext();
  try {
    addSource(ctx.storage, 'src-a', ['a1', 'a2']);
    addSource(ctx.storage, 'src-b', ['b1']);
    ctx.setClock(T1);
    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', latencyMs: 20, observedAt: T0 }),
            eligibleProbe('src-a', 1, 'a2', { egressIp: '192.0.2.2', latencyMs: 30, observedAt: T0 }),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '198.51.100.1', regionCode: 'us', latencyMs: 80, observedAt: T0 }),
          ],
        },
      ],
    });
    const initial = ctx.publishing.publishTaskResult('task-1');
    assert.equal(initial.decision, 'published_new');
    const linkA1 = issueLink(ctx, 'src-a', 'a1', T1);
    const linkA2 = issueLink(ctx, 'src-a', 'a2', T1);
    const linkB1 = issueLink(ctx, 'src-b', 'b1', T1);

    // 整轮超时：a1 本轮通过、a2 明确受限、b1 未测完；只撤下 a2，沿用 a1/b1 旧时间。
    ctx.setClock(T2);
    makeTask(ctx.storage, {
      id: 'task-2',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      endReason: 'timeout',
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', latencyMs: 10, observedAt: T2 }),
            restrictedProbe('src-a', 1, 'a2', { observedAt: T2 }),
          ],
        },
      ],
      finishedAt: T3,
    });
    ctx.setClock(T4);
    const interrupted = ctx.publishing.publishTaskResult('task-2');
    assert.equal(interrupted.decision, 'interrupted');
    const batch2 = interrupted.batch!;
    assert.equal(batch2.publishedAt, null);
    assert.equal(batch2.generatedAt, T4);
    assert.equal(interrupted.status.publishedAt, T1);
    assert.deepEqual(
      batch2.regions.map((region) => ({
        region: region.regionCode,
        nodes: region.nodes.map((node) => ({
          key: node.node.nodeKey,
          origin: node.origin,
          confirmedAt: node.confirmedAt,
        })),
      })),
      [
        { region: 'jp', nodes: [{ key: 'a1', origin: 'carried_over', confirmedAt: T0 }] },
        { region: 'us', nodes: [{ key: 'b1', origin: 'carried_over', confirmedAt: T0 }] },
      ],
    );
    assert.deepEqual(batch2.carryOver, {
      count: 2,
      sourceIds: ['src-a', 'src-b'],
      earliestConfirmedAt: T0,
      reasons: ['interrupted'],
    });
    assert.equal(batch2.stats.checkedCount, 2);
    assert.equal(batch2.stats.webAccessibleCount, 1);
    assert.equal(batch2.stats.webRestrictedCount, 1);
    // a2 明确落选被撤下并撤销单节点链接；a1/b1 旧链接保留。
    assert.equal(nodeLinkStatus(ctx, linkA2), 'revoked');
    assert.equal(nodeLinkStatus(ctx, linkA1), 'valid');
    assert.equal(nodeLinkStatus(ctx, linkB1), 'valid');
    assert.deepEqual(
      ctx.storage.publishRecords.listSourceEligibleRecords('src-a').map((record) => record.nodeKey),
      ['a1'],
    );
    assert.equal(outcomeOf(ctx.storage, 'task-2', 'src-a', 'a1')?.outcome, 'interrupted');
    assert.equal(outcomeOf(ctx.storage, 'task-2', 'src-a', 'a2')?.outcome, 'web_restricted');
    assert.equal(outcomeOf(ctx.storage, 'task-2', 'src-b', 'b1')?.outcome, 'carried_over');

    // 首次中断且无旧结果：不发布部分新节点，保持未发布状态。
    const fresh = createPubContext();
    try {
      addSource(fresh.storage, 'src-c', ['c1']);
      fresh.setClock(T1);
      makeTask(fresh.storage, {
        id: 'task-fresh',
        scope: { kind: 'full' },
        snapshots: snapshotsOf(fresh.storage, ['src-c']),
        endReason: 'engine_exit',
        probes: [
          {
            sourceId: 'src-c',
            listVersion: 1,
            records: [
              eligibleProbe('src-c', 1, 'c1', { egressIp: '203.0.113.1', latencyMs: 10, observedAt: T1 }),
            ],
          },
        ],
      });
      fresh.setClock(T2);
      const interruptedFresh = fresh.publishing.publishTaskResult('task-fresh');
      assert.equal(interruptedFresh.decision, 'interrupted');
      assert.equal(interruptedFresh.committed, false);
      assert.equal(interruptedFresh.status.state, 'unpublished');
      assert.equal(interruptedFresh.status.activeBatch, null);
      assert.equal(fresh.storage.publishing.listPublishBatches().length, 0);
    } finally {
      fresh.dispose();
    }
  } finally {
    ctx.dispose();
  }
});

test('全未知沿用合格旧项与原时间；明确拒绝与未知混合剔除明确拒绝项；全拒发布空结果', () => {
  const ctx = createPubContext();
  try {
    addSource(ctx.storage, 'src-a', ['a1', 'a2']);
    addSource(ctx.storage, 'src-b', ['b1']);
    ctx.setClock(T1);
    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', latencyMs: 20, observedAt: T0 }),
            eligibleProbe('src-a', 1, 'a2', { egressIp: '192.0.2.2', latencyMs: 30, observedAt: T0 }),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '198.51.100.1', regionCode: 'us', latencyMs: 80, observedAt: T0 }),
          ],
        },
      ],
    });
    assert.equal(ctx.publishing.publishTaskResult('task-1').decision, 'published_new');
    const links = new Map<string, IssuedLinkRecord>([
      ['a1', issueLink(ctx, 'src-a', 'a1', T1)],
      ['a2', issueLink(ctx, 'src-a', 'a2', T1)],
      ['b1', issueLink(ctx, 'src-b', 'b1', T1)],
    ]);

    // 单源 A 全部无法确认：A 旧结果与范围外 B 旧结果沿用原时间，发布时间不变。
    ctx.setClock(T2);
    makeTask(ctx.storage, {
      id: 'task-2',
      scope: { kind: 'sources', sourceIds: ['src-a'] },
      snapshots: snapshotsOf(ctx.storage, ['src-a']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            unknownProbe('src-a', 1, 'a1', { observedAt: T2 }),
            unknownProbe('src-a', 1, 'a2', { observedAt: T2 }),
          ],
        },
      ],
      trigger: 'manual_single',
    });
    ctx.setClock(T3);
    const allUnknown = ctx.publishing.publishTaskResult('task-2');
    assert.equal(allUnknown.decision, 'all_unknown');
    assert.equal(allUnknown.batch!.publishedAt, null);
    assert.equal(allUnknown.status.publishedAt, T1);
    assert.equal(allUnknown.status.state, 'carried_over');
    assert.deepEqual(nodeKeysOfBatch(allUnknown).sort(), ['a1', 'a2', 'b1']);
    for (const region of allUnknown.batch!.regions) {
      for (const node of region.nodes) {
        assert.equal(node.origin, 'carried_over');
        assert.equal(node.confirmedAt, T0);
      }
    }
    assert.deepEqual(allUnknown.batch!.carryOver, {
      count: 3,
      sourceIds: ['src-a', 'src-b'],
      earliestConfirmedAt: T0,
      reasons: ['all_unknown', 'out_of_scope'],
    });
    assert.equal(allUnknown.batch!.stats.checkedCount, 2);
    assert.equal(allUnknown.batch!.stats.webUnknownCount, 2);
    for (const link of links.values()) assert.equal(nodeLinkStatus(ctx, link), 'valid');
    // B 未被复测：本轮没有 B 的探测记录。
    assert.equal(
      ctx.storage.tasks.getProbeRecords('task-2').some((probe) => probe.sourceId === 'src-b'),
      false,
    );

    // 拒绝与未知混合（A 单源）：剔除明确拒绝的 a1，沿用 a2 与范围外 b1。
    ctx.setClock(T4);
    makeTask(ctx.storage, {
      id: 'task-3',
      scope: { kind: 'sources', sourceIds: ['src-a'] },
      snapshots: snapshotsOf(ctx.storage, ['src-a']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            restrictedProbe('src-a', 1, 'a1', { observedAt: T4 }),
            unknownProbe('src-a', 1, 'a2', { observedAt: T4 }),
          ],
        },
      ],
      trigger: 'manual_single',
    });
    ctx.setClock(T5);
    const mixed = ctx.publishing.publishTaskResult('task-3');
    assert.equal(mixed.decision, 'pruned_and_carried');
    assert.equal(mixed.batch!.publishedAt, null);
    assert.equal(mixed.status.publishedAt, T1);
    assert.deepEqual(nodeKeysOfBatch(mixed).sort(), ['a2', 'b1']);
    assert.equal(nodeLinkStatus(ctx, links.get('a1')!), 'revoked');
    assert.equal(nodeLinkStatus(ctx, links.get('a2')!), 'valid');
    assert.equal(nodeLinkStatus(ctx, links.get('b1')!), 'valid');
    assert.deepEqual(mixed.batch!.carryOver, {
      count: 2,
      sourceIds: ['src-a', 'src-b'],
      earliestConfirmedAt: T0,
      reasons: ['pruned_mixed', 'out_of_scope'],
    });
    assert.deepEqual(
      ctx.storage.publishRecords.listSourceEligibleRecords('src-a').map((record) => record.nodeKey),
      ['a2'],
    );

    // 全量全部明确拒绝：发布空结果并更新时间，清空分发与保留池。
    ctx.setClock(T6);
    makeTask(ctx.storage, {
      id: 'task-4',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            restrictedProbe('src-a', 1, 'a1', { observedAt: T6 }),
            restrictedProbe('src-a', 1, 'a2', { observedAt: T6 }),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [protocolIncompatibleProbe('src-b', 1, 'b1')],
        },
      ],
    });
    ctx.setClock(T7);
    const allRejected = ctx.publishing.publishTaskResult('task-4');
    assert.equal(allRejected.decision, 'all_rejected');
    assert.equal(allRejected.batch!.publishedAt, T7);
    assert.equal(allRejected.batch!.regions.length, 0);
    assert.equal(allRejected.batch!.carryOver, null);
    assert.equal(allRejected.status.state, 'published_empty');
    assert.equal(allRejected.status.publishedAt, T7);
    assert.equal(nodeLinkStatus(ctx, links.get('a2')!), 'revoked');
    assert.equal(nodeLinkStatus(ctx, links.get('b1')!), 'revoked');
    assert.equal(ctx.storage.publishRecords.listSourceEligibleRecords('src-a').length, 0);
    assert.equal(ctx.storage.publishRecords.listSourceEligibleRecords('src-b').length, 0);
    // 明确拒绝记录已持久化。
    assert.equal(outcomeOf(ctx.storage, 'task-4', 'src-b', 'b1')?.outcome, 'protocol_incompatible');
  } finally {
    ctx.dispose();
  }
});

test('A 全未知 B 通过：单源只更新 A 沿用旧 A；全量只发 B 并永久撤下 A 链接', () => {
  const ctx = createPubContext();
  try {
    addSource(ctx.storage, 'src-a', ['a1']);
    addSource(ctx.storage, 'src-b', ['b1']);
    ctx.setClock(T1);
    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', latencyMs: 20, observedAt: T0 }),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '198.51.100.1', regionCode: 'us', latencyMs: 80, observedAt: T0 }),
          ],
        },
      ],
    });
    assert.equal(ctx.publishing.publishTaskResult('task-1').decision, 'published_new');
    const linkA = issueLink(ctx, 'src-a', 'a1', T1);
    const linkB = issueLink(ctx, 'src-b', 'b1', T1);

    // 单更 A 且 A 全未知：A 旧结果沿用，B 不复测也不变化。
    ctx.setClock(T2);
    makeTask(ctx.storage, {
      id: 'task-2',
      scope: { kind: 'sources', sourceIds: ['src-a'] },
      snapshots: snapshotsOf(ctx.storage, ['src-a']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [unknownProbe('src-a', 1, 'a1', { observedAt: T2 })],
        },
      ],
      trigger: 'manual_single',
    });
    ctx.setClock(T3);
    const singleA = ctx.publishing.publishTaskResult('task-2');
    assert.equal(singleA.decision, 'all_unknown');
    assert.equal(singleA.status.publishedAt, T1);
    assert.deepEqual(
      singleA.batch!.regions.flatMap((region) => region.nodes.map((node) => node.node.nodeKey)).sort(),
      ['a1', 'b1'],
    );
    assert.equal(nodeLinkStatus(ctx, linkA), 'valid');
    assert.equal(nodeLinkStatus(ctx, linkB), 'valid');
    assert.equal(
      ctx.storage.tasks.getProbeRecords('task-2').every((probe) => probe.sourceId === 'src-a'),
      true,
    );

    // 全量任务中 A 全未知、B 通过：只发布 B，A 旧结果撤下且单节点链接永久失效，A 原始缓存保留。
    const sourceAListBefore = ctx.storage.sources.getSourceList('src-a');
    assert.equal(sourceAListBefore?.nodes.length, 1);
    ctx.setClock(T4);
    makeTask(ctx.storage, {
      id: 'task-3',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [unknownProbe('src-a', 1, 'a1', { observedAt: T4 })],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '198.51.100.1', regionCode: 'us', latencyMs: 70, observedAt: T4 }),
          ],
        },
      ],
    });
    ctx.setClock(T5);
    const full = ctx.publishing.publishTaskResult('task-3');
    assert.equal(full.decision, 'published_new');
    assert.equal(full.batch!.publishedAt, T5);
    assert.equal(full.status.publishedAt, T5);
    assert.equal(full.status.state, 'published');
    assert.deepEqual(nodeKeysOfBatch(full), ['b1']);
    assert.equal(full.batch!.regions[0]!.nodes[0]!.origin, 'current_round');
    assert.equal(full.batch!.carryOver, null);
    assert.equal(nodeLinkStatus(ctx, linkA), 'revoked');
    assert.equal(nodeLinkStatus(ctx, linkB), 'valid');
    assert.equal(ctx.storage.publishRecords.listSourceEligibleRecords('src-a').length, 0);
    // 原始清单缓存未丢失，A 仍保留 1 个节点供下次复测。
    assert.equal(ctx.storage.sources.getSource('src-a')?.listVersion, 1);
    assert.equal(ctx.storage.sources.getSourceList('src-a')?.nodes.length, 1);
    // A 旧链接不可通过重新签发复活旧令牌：当前无资格，禁止签发。
    assert.throws(
      () => ctx.linkService.issueShadowrocketLink({ sourceId: 'src-a', nodeKey: 'a1', createdAt: T5 }),
      (error: unknown) => error instanceof Error && /NODE_NOT_ELIGIBLE|不具有发布资格/.test(`${(error as { code?: string }).code} ${error.message}`),
    );
    assert.equal(outcomeOf(ctx.storage, 'task-3', 'src-a', 'a1')?.outcome, 'web_unknown');
  } finally {
    ctx.dispose();
  }
});

test('多个局部任务逐源判定后与范围外来源合并去重：新通过胜出时旧项撤下、落选者保留在池', () => {
  const ctx = createPubContext();
  try {
    addSource(ctx.storage, 'src-a', ['a1']);
    addSource(ctx.storage, 'src-b', ['b1', 'b2']);
    addSource(ctx.storage, 'src-c', ['c1']);
    ctx.setClock(T1);
    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b', 'src-c']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', regionCode: 'jp', latencyMs: 20, observedAt: T0 }),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '198.51.100.1', regionCode: 'us', latencyMs: 80, observedAt: T0 }),
          ],
        },
        {
          sourceId: 'src-c',
          listVersion: 1,
          records: [
            eligibleProbe('src-c', 1, 'c1', { egressIp: '203.0.113.1', regionCode: 'eu', latencyMs: 90, observedAt: T0 }),
          ],
        },
      ],
    });
    assert.equal(ctx.publishing.publishTaskResult('task-1').decision, 'published_new');
    const linkA = issueLink(ctx, 'src-a', 'a1', T1);
    const linkB = issueLink(ctx, 'src-b', 'b1', T1);
    const linkC = issueLink(ctx, 'src-c', 'c1', T1);

    // 局部任务 {A,B}：A 全未知沿用旧 a1；B 新通过 b2 延迟更低且与 a1 共用出口；C 范围外沿用。
    ctx.setClock(T2);
    makeTask(ctx.storage, {
      id: 'task-2',
      scope: { kind: 'sources', sourceIds: ['src-a', 'src-b'] },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [unknownProbe('src-a', 1, 'a1', { observedAt: T2 })],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '198.51.100.1', regionCode: 'us', latencyMs: 80, observedAt: T2 }),
            eligibleProbe('src-b', 1, 'b2', { egressIp: '192.0.2.1', regionCode: 'jp', latencyMs: 10, observedAt: T2 }),
          ],
        },
      ],
      trigger: 'manual_single',
    });
    ctx.setClock(T3);
    const merged = ctx.publishing.publishTaskResult('task-2');
    assert.equal(merged.decision, 'published_new');
    assert.equal(merged.batch!.publishedAt, T3);
    assert.deepEqual(
      merged.batch!.regions.map((region) => ({
        region: region.regionCode,
        nodes: region.nodes.map((node) => ({
          key: node.node.nodeKey,
          sourceId: node.node.sourceId,
          origin: node.origin,
        })),
      })),
      [
        { region: 'eu', nodes: [{ key: 'c1', sourceId: 'src-c', origin: 'carried_over' }] },
        { region: 'jp', nodes: [{ key: 'b2', sourceId: 'src-b', origin: 'current_round' }] },
        { region: 'us', nodes: [{ key: 'b1', sourceId: 'src-b', origin: 'current_round' }] },
      ],
    );
    // A 旧结果 a1 因同出口输给 b2 被撤下；B 本轮重新通过，C 范围外沿用。
    assert.deepEqual(nodeKeysOfBatch(merged).sort(), ['b1', 'b2', 'c1']);
    assert.equal(nodeLinkStatus(ctx, linkA), 'revoked');
    assert.equal(nodeLinkStatus(ctx, linkB), 'valid');
    assert.equal(nodeLinkStatus(ctx, linkC), 'valid');
    // B 的保留池只保留本轮通过项（b1/b2 均为本轮通过）；A 池保留 a1 供未来重选。
    assert.deepEqual(
      ctx.storage.publishRecords.listSourceEligibleRecords('src-b').map((record) => record.nodeKey).sort(),
      ['b1', 'b2'],
    );
    assert.deepEqual(
      ctx.storage.publishRecords.listSourceEligibleRecords('src-a').map((record) => record.nodeKey),
      ['a1'],
    );
    assert.equal(outcomeOf(ctx.storage, 'task-2', 'src-b', 'b2')?.outcome, 'published');
    assert.equal(outcomeOf(ctx.storage, 'task-2', 'src-a', 'a1')?.outcome, 'web_unknown');
  } finally {
    ctx.dispose();
  }
});

test('缓存复测成功只更新优选发布时间，来源拉取成功时间与失败状态保持不变', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-publish-cache-test-'));
  const dataDir = path.join(root, 'data');
  const clock = { current: T1 };
  const storage = openStorage(dataDir);
  try {
    const publishing = new PublishingService({
      storage,
      now: () => clock.current,
      generateId: (() => {
        let n = 0;
        return () => `batch-cache-${++n}`;
      })(),
    });
    const parsed: ParsedSubscription = {
      nodes: [
        {
          index: 0,
          name: '缓存节点',
          type: 'ss',
          server: 'cache.example.com',
          port: 443,
          compatibility: 'compatible',
          incompatibilityReason: null,
          params: { cipher: 'aes-128-gcm', password: 'cache-secret' },
        },
      ],
      compatibleCount: 1,
      incompatibleCount: 0,
    };
    let mode: 'ok' | 'fail' = 'ok';
    const fetcher: SubscriptionFetcher = async () => {
      if (mode === 'fail') {
        return { ok: false, error: { code: 'timeout', message: '拉取订阅超时' } };
      }
      return { ok: true, value: parsed };
    };
    const sourceService = new SourceService({
      storage,
      fetchSubscription: fetcher,
      now: () => clock.current,
      generateId: () => 'src-cache',
      onDetectionRequest: () => undefined,
    });
    const added = await sourceService.addSource({
      id: 'src-cache',
      name: '缓存线路',
      url: 'https://cache.example.invalid/sub.yaml',
    });
    assert.equal(added.fetched, true);
    const cacheKey = buildRawNodes('src-cache', parsed)[0]!.nodeKey;
    const lastSuccessAt = storage.sources.getSource('src-cache')!.fetchStatus.lastSuccessAt;
    assert.equal(lastSuccessAt, T1);

    // 拉取失败改用缓存复测。
    clock.current = T2;
    mode = 'fail';
    const failed = await sourceService.refreshSource('src-cache');
    assert.equal(failed.fetched, false);
    assert.equal(storage.sources.getSource('src-cache')!.fetchStatus.state, 'failed_using_cache');
    const listVersion = storage.sources.getSource('src-cache')!.listVersion;

    clock.current = T3;
    makeTask(storage, {
      id: 'task-cache',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(storage, ['src-cache']),
      probes: [
        {
          sourceId: 'src-cache',
          listVersion,
          records: [
            eligibleProbe('src-cache', listVersion, cacheKey, {
              egressIp: '192.0.2.50',
              latencyMs: 35,
              observedAt: T3,
            }),
          ],
        },
      ],
    });
    clock.current = T4;
    const outcome = publishing.publishTaskResult('task-cache');
    assert.equal(outcome.decision, 'published_new');
    assert.equal(outcome.status.publishedAt, T4);
    assert.equal(outcome.batch!.publishedAt, T4);

    const sourceAfter = storage.sources.getSource('src-cache')!;
    assert.equal(sourceAfter.fetchStatus.lastSuccessAt, T1);
    assert.equal(sourceAfter.fetchStatus.lastAttemptAt, T2);
    assert.equal(sourceAfter.fetchStatus.state, 'failed_using_cache');
    assert.equal(sourceAfter.fetchStatus.usingCache, true);
    assert.equal(sourceAfter.listVersion, listVersion);
    assert.equal(storage.sources.getSourceList('src-cache')?.nodes.length, 1);
  } finally {
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function parsedSub(
  nodes: Array<{ name: string; server: string; port?: number }>,
): ParsedSubscription {
  const parsedNodes = nodes.map((node, index) => ({
    index,
    name: node.name,
    type: 'ss',
    server: node.server,
    port: node.port ?? 443,
    compatibility: 'compatible' as const,
    incompatibilityReason: null,
    params: { cipher: 'aes-128-gcm', password: `secret-${node.server}` },
  }));
  return {
    nodes: parsedNodes,
    compatibleCount: parsedNodes.length,
    incompatibleCount: 0,
  };
}

function rawKeys(sourceId: string, parsed: ParsedSubscription): Map<string, string> {
  const map = new Map<string, string>();
  for (const node of buildRawNodes(sourceId, parsed)) {
    map.set(node.name, node.nodeKey);
  }
  return map;
}

function createSourceServiceFor(
  ctx: PubContext,
  fetcher: SubscriptionFetcher,
  triggers: SourceDetectionRequest[] = [],
): SourceService {
  return new SourceService({
    storage: ctx.storage,
    fetchSubscription: fetcher,
    now: () => ctx.clock.current,
    transactionHook: ctx.publishing.createSourceTransactionHook(),
    onDetectionRequest: (request) => {
      triggers.push(request);
    },
  });
}

test('来源清单替换在同一事务内撤下失效项并重选落选胜者；停用保留缓存不分发；删除最后一源归零', async () => {
  const ctx = createPubContext();
  try {
    const urlA1 = 'https://a.example.invalid/list-1.yaml';
    const urlA2 = 'https://a.example.invalid/list-2.yaml';
    const urlB = 'https://b.example.invalid/list.yaml';
    const parsedA1 = parsedSub([
      { name: 'a1', server: 'a1.example.com' },
      { name: 'a2', server: 'a2.example.com' },
    ]);
    const parsedA2 = parsedSub([{ name: 'a2', server: 'a2.example.com' }]);
    const parsedB = parsedSub([{ name: 'b1', server: 'b1.example.com' }]);
    const routes: Record<string, ParsedSubscription> = {
      [urlA1]: parsedA1,
      [urlA2]: parsedA2,
      [urlB]: parsedB,
    };
    const fetcher: SubscriptionFetcher = async (url) => {
      const value = routes[url];
      if (!value) return { ok: false, error: { code: 'invalid_url', message: '订阅链接无效' } };
      return { ok: true, value };
    };
    const triggers: SourceDetectionRequest[] = [];
    const service = createSourceServiceFor(ctx, fetcher, triggers);

    ctx.setClock(T1);
    await service.addSource({ id: 'src-a', name: '来源 A', url: urlA1 });
    await service.addSource({ id: 'src-b', name: '来源 B', url: urlB });
    const keysA1 = rawKeys('src-a', parsedA1);
    const keysA2 = rawKeys('src-a', parsedA2);
    const keysB = rawKeys('src-b', parsedB);
    const keyA1 = keysA1.get('a1')!;
    const keyA2 = keysA2.get('a2')!;
    assert.equal(keysA1.get('a2'), keyA2);
    const keyB1 = keysB.get('b1')!;

    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, keyA1, {
              nodeName: 'a1',
              egressIp: '192.0.2.1',
              regionCode: 'jp',
              latencyMs: 20,
              observedAt: T1,
            }),
            eligibleProbe('src-a', 1, keyA2, {
              nodeName: 'a2',
              egressIp: '192.0.2.2',
              regionCode: 'jp',
              latencyMs: 60,
              observedAt: T1,
            }),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, keyB1, {
              nodeName: 'b1',
              egressIp: '192.0.2.1',
              regionCode: 'jp',
              latencyMs: 50,
              observedAt: T1,
            }),
          ],
        },
      ],
    });
    const initial = ctx.publishing.publishTaskResult('task-1');
    assert.equal(initial.decision, 'published_new');
    assert.deepEqual(nodeKeysOfBatch(initial), [keyA1, keyA2]);
    const linkA1 = issueLink(ctx, 'src-a', keyA1, T1);
    const linkA2 = issueLink(ctx, 'src-a', keyA2, T1);
    // b1 此前为同出口落选者，尚无资格签发链接。
    assert.throws(() => issueLink(ctx, 'src-b', keyB1, T1));

    // 换链：新清单移除 a1、保留 a2；同一短事务撤下 a1 并重选 b1（原落选者）为胜者。
    ctx.setClock(T2);
    const changed = await service.editSource({ sourceId: 'src-a', name: '来源 A', url: urlA2 });
    assert.equal(changed.operation, 'change_link');
    assert.equal(changed.source?.listVersion, 2);
    const afterChange = ctx.storage.publishing.getDistribution();
    assert.equal(afterChange.status.publishedAt, T1);
    const batchAfterChange = afterChange.status.activeBatch!;
    assert.equal(batchAfterChange.decision, 'pruned_and_carried');
    assert.equal(batchAfterChange.publishedAt, null);
    assert.equal(batchAfterChange.generatedAt, T2);
    assert.equal(batchAfterChange.taskId, 'task-1');
    assert.deepEqual(batchAfterChange.scope, { kind: 'sources', sourceIds: ['src-a'] });
    const regionNodes = batchAfterChange.regions[0]!.nodes;
    assert.deepEqual(
      regionNodes.map((node) => ({ key: node.node.nodeKey, latency: node.latencyMs, origin: node.origin })),
      [
        { key: keyB1, latency: 50, origin: 'carried_over' },
        { key: keyA2, latency: 60, origin: 'carried_over' },
      ],
    );
    assert.equal(regionNodes[1]!.node.listVersion, 2);
    assert.equal(regionNodes[0]!.node.listVersion, 1);
    assert.equal(regionNodes[0]!.confirmedAt, T1);
    assert.deepEqual(batchAfterChange.carryOver, {
      count: 2,
      sourceIds: ['src-a', 'src-b'],
      earliestConfirmedAt: T1,
      reasons: ['pruned_mixed'],
    });
    // a1 链接撤销且永久不可用；a2 链接保持有效；新晋 b1 可签发新链接。
    assert.equal(nodeLinkStatus(ctx, linkA1), 'revoked');
    assert.equal(nodeLinkStatus(ctx, linkA2), 'valid');
    const linkB1 = issueLink(ctx, 'src-b', keyB1, T2);
    assert.equal(nodeLinkStatus(ctx, linkB1), 'valid');
    assert.equal(
      ctx.linkService.openSubscription('shadowrocket_node', linkA1.token).ok,
      false,
    );
    // 保留池按新版本过滤：a1 移除，a2 版本更新；B 的落选记录仍在池中。
    assert.deepEqual(
      ctx.storage.publishRecords.listSourceEligibleRecords('src-a').map((record) => ({
        key: record.nodeKey,
        version: record.listVersion,
      })),
      [{ key: keyA2, version: 2 }],
    );
    assert.deepEqual(
      ctx.storage.publishRecords.listSourceEligibleRecords('src-b').map((record) => record.nodeKey),
      [keyB1],
    );
    assert.equal(ctx.storage.sources.getSource('src-b')?.listVersion, 1);
    assert.equal(ctx.storage.sources.getSource('src-b')?.fetchStatus.lastSuccessAt, T1);

    // 停用 B：保留缓存但不分发；b1 撤下并撤销链接，A a2 保持。
    ctx.setClock(T3);
    service.disableSource('src-b');
    const afterDisable = ctx.storage.publishing.getDistribution();
    assert.equal(afterDisable.status.publishedAt, T1);
    assert.equal(afterDisable.status.activeBatch!.decision, 'pruned_and_carried');
    assert.deepEqual(nodeKeysOfBatch({ ...initial, status: afterDisable.status, batch: afterDisable.status.activeBatch }), [keyA2]);
    assert.equal(ctx.linkService.listLinks({ includeRevoked: true }).find((l) => l.link.id === linkB1.id)?.link.revokedAt, T3);
    assert.equal(nodeLinkStatus(ctx, linkA2), 'valid');
    assert.equal(ctx.storage.sources.getSource('src-b')?.enabled, false);
    assert.deepEqual(
      ctx.storage.sources.getSourceList('src-b')?.nodes.map((node) => node.nodeKey),
      [keyB1],
    );
    assert.equal(ctx.storage.publishRecords.listSourceEligibleRecords('src-b').length, 0);

    // 重新启用 B：复测通过前不得分发；不恢复旧链接。
    ctx.setClock(T4);
    await service.enableSource('src-b');
    const afterEnable = ctx.storage.publishing.getDistribution();
    assert.equal(afterEnable.status.activeBatch!.id, afterDisable.status.activeBatch!.id);
    assert.deepEqual(nodeKeysOfBatch({ ...initial, status: afterEnable.status, batch: afterEnable.status.activeBatch }), [keyA2]);
    assert.deepEqual(
      ctx.storage.publishRecords.listSourceEligibleRecords('src-b').length,
      0,
    );
    assert.throws(() => issueLink(ctx, 'src-b', keyB1, T4));
    assert.equal(triggers.some((trigger) => trigger.sourceId === 'src-b' && trigger.reason === 'source_enabled'), true);

    // 删除 B 后删除最后一源 A：发布结果归零，activeBatch 为空结果批次并更新时间。
    ctx.setClock(T5);
    service.deleteSource('src-b');
    ctx.setClock(T6);
    service.deleteSource('src-a');
    const finalDistribution = ctx.storage.publishing.getDistribution();
    assert.equal(finalDistribution.status.state, 'published_empty');
    assert.equal(finalDistribution.status.publishedAt, T6);
    assert.equal(finalDistribution.status.activeBatch!.decision, 'all_rejected');
    assert.equal(finalDistribution.status.activeBatch!.publishedAt, T6);
    assert.equal(finalDistribution.status.activeBatch!.regions.length, 0);
    assert.equal(finalDistribution.status.activeBatch!.carryOver, null);
    assert.equal(ctx.storage.sources.listSources().length, 0);
    assert.equal(ctx.storage.publishRecords.listSourceEligibleRecords().length, 0);
    assert.equal(ctx.storage.links.listIssuedLinks({ includeRevoked: true }).every((l) => l.revokedAt !== null), true);
  } finally {
    ctx.dispose();
  }
});

test('同出口胜者 A→B→A：失去资格时撤销单节点链接，旧链接不复活', () => {
  const ctx = createPubContext();
  try {
    addSource(ctx.storage, 'src-a', ['a1']);
    addSource(ctx.storage, 'src-b', ['b1']);
    ctx.setClock(T1);
    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', latencyMs: 10, observedAt: T1 }),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '192.0.2.1', latencyMs: 20, observedAt: T1 }),
          ],
        },
      ],
    });
    const round1 = ctx.publishing.publishTaskResult('task-1');
    assert.equal(round1.decision, 'published_new');
    assert.deepEqual(nodeKeysOfBatch(round1), ['a1']);
    const linkAOld = issueLink(ctx, 'src-a', 'a1', T1);
    assert.equal(linkAOld.token.length > 0, true);

    // 第 2 轮 B 更快：B 胜出，A 失去分发资格，原单节点链接撤销。
    ctx.setClock(T2);
    makeTask(ctx.storage, {
      id: 'task-2',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', latencyMs: 30, observedAt: T2 }),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '192.0.2.1', latencyMs: 15, observedAt: T2 }),
          ],
        },
      ],
    });
    const round2 = ctx.publishing.publishTaskResult('task-2');
    assert.equal(round2.decision, 'published_new');
    assert.deepEqual(nodeKeysOfBatch(round2), ['b1']);
    assert.equal(linkAOld.revokedAt, null);
    assert.equal(nodeLinkStatus(ctx, linkAOld), 'revoked');
    assert.equal(ctx.linkService.openSubscription('shadowrocket_node', linkAOld.token).ok, false);
    assert.equal(round2.revokedLinkIds.includes(linkAOld.id), true);
    const linkB = issueLink(ctx, 'src-b', 'b1', T2);
    assert.equal(nodeLinkStatus(ctx, linkB), 'valid');
    assert.equal(outcomeOf(ctx.storage, 'task-2', 'src-a', 'a1')?.outcome, 'duplicate_egress');

    // 第 3 轮 A 再次更快：B 链接撤销；A 可重新入选但旧链接不复活，必须生成新地址。
    ctx.setClock(T3);
    makeTask(ctx.storage, {
      id: 'task-3',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', latencyMs: 10, observedAt: T3 }),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '192.0.2.1', latencyMs: 20, observedAt: T3 }),
          ],
        },
      ],
    });
    const round3 = ctx.publishing.publishTaskResult('task-3');
    assert.equal(round3.decision, 'published_new');
    assert.deepEqual(nodeKeysOfBatch(round3), ['a1']);
    assert.equal(nodeLinkStatus(ctx, linkB), 'revoked');
    assert.equal(nodeLinkStatus(ctx, linkAOld), 'revoked');
    const reissued = ctx.linkService.issueShadowrocketLink({
      sourceId: 'src-a',
      nodeKey: 'a1',
      createdAt: T3,
    });
    assert.equal(reissued.reused, false);
    assert.notEqual(reissued.link.id, linkAOld.id);
    assert.notEqual(reissued.link.token, linkAOld.token);
    assert.equal(nodeLinkStatus(ctx, reissued.link), 'valid');
    assert.equal(ctx.linkService.openSubscription('shadowrocket_node', linkAOld.token).ok, false);
    assert.equal(
      ctx.linkService.openSubscription('shadowrocket_node', reissued.link.token).ok,
      true,
    );
  } finally {
    ctx.dispose();
  }
});

test('来源变更事务失败时整体回滚：来源清单、活动批次、保留池与单节点链接均保持原状', async () => {
  const ctx = createPubContext();
  try {
    const urlA1 = 'https://a.example.invalid/list-1.yaml';
    const urlA2 = 'https://a.example.invalid/list-2.yaml';
    const parsedA1 = parsedSub([
      { name: 'a1', server: 'a1.example.com' },
      { name: 'a2', server: 'a2.example.com' },
    ]);
    const parsedA2 = parsedSub([{ name: 'a2', server: 'a2.example.com' }]);
    let routeA: ParsedSubscription = parsedA1;
    const fetcher: SubscriptionFetcher = async (url) => {
      if (url === urlA1 || url === urlA2) return { ok: true, value: routeA };
      return { ok: false, error: { code: 'invalid_url', message: '订阅链接无效' } };
    };
    const service = createSourceServiceFor(ctx, fetcher);
    ctx.setClock(T1);
    await service.addSource({ id: 'src-a', name: '来源 A', url: urlA1 });
    const keysA = rawKeys('src-a', parsedA1);
    const keyA1 = keysA.get('a1')!;
    const keyA2 = keysA.get('a2')!;
    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, keyA1, {
              nodeName: 'a1',
              egressIp: '192.0.2.1',
              latencyMs: 20,
              observedAt: T1,
            }),
            eligibleProbe('src-a', 1, keyA2, {
              nodeName: 'a2',
              egressIp: '192.0.2.2',
              latencyMs: 30,
              observedAt: T1,
            }),
          ],
        },
      ],
    });
    ctx.publishing.publishTaskResult('task-1');
    const linkA1 = issueLink(ctx, 'src-a', keyA1, T1);
    const batchBefore = ctx.storage.publishing.getDistribution().status.activeBatch!;
    const poolBefore = ctx.storage.publishRecords.listSourceEligibleRecords('src-a');

    withRawDb(ctx.dataDir, (db) => {
      db.exec(
        "CREATE TRIGGER fail_publish_batch BEFORE INSERT ON publish_batches BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;",
      );
    });
    ctx.setClock(T2);
    routeA = parsedA2;
    await assert.rejects(async () =>
      service.editSource({ sourceId: 'src-a', name: '来源 A', url: urlA2 }),
    );
    const sourceAfterFail = ctx.storage.sources.getSource('src-a')!;
    assert.equal(sourceAfterFail.listVersion, 1);
    assert.equal(sourceAfterFail.url, urlA1);
    assert.deepEqual(
      ctx.storage.sources.getSourceList('src-a')?.nodes.map((node) => node.nodeKey).sort(),
      [keyA1, keyA2].sort(),
    );
    assert.equal(ctx.storage.publishing.getDistribution().status.activeBatch?.id, batchBefore.id);
    assert.deepEqual(
      ctx.storage.publishRecords.listSourceEligibleRecords('src-a').map((record) => record.nodeKey).sort(),
      poolBefore.map((record) => record.nodeKey).sort(),
    );
    assert.equal(nodeLinkStatus(ctx, linkA1), 'valid');

    // 移除故障后重试成功：版本切换并撤下 a1。
    withRawDb(ctx.dataDir, (db) => {
      db.exec('DROP TRIGGER fail_publish_batch');
    });
    const retried = await service.editSource({ sourceId: 'src-a', name: '来源 A', url: urlA2 });
    assert.equal(retried.source?.listVersion, 2);
    const batchAfter = ctx.storage.publishing.getDistribution().status.activeBatch!;
    assert.notEqual(batchAfter.id, batchBefore.id);
    assert.deepEqual(
      batchAfter.regions.flatMap((region) => region.nodes.map((node) => node.node.nodeKey)),
      [keyA2],
    );
    assert.equal(nodeLinkStatus(ctx, linkA1), 'revoked');
  } finally {
    ctx.dispose();
  }
});

test('重启核对未完成任务：遗留运行中任务按内核退出中断发布回退，重复核对幂等', () => {
  const ctx = createPubContext();
  try {
    addSource(ctx.storage, 'src-a', ['a1', 'a2']);
    addSource(ctx.storage, 'src-b', ['b1']);
    ctx.setClock(T1);
    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', regionCode: 'jp', latencyMs: 20, observedAt: T1 }),
            eligibleProbe('src-a', 1, 'a2', { egressIp: '192.0.2.2', regionCode: 'jp', latencyMs: 30, observedAt: T1 }),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '198.51.100.1', regionCode: 'us', latencyMs: 80, observedAt: T1 }),
          ],
        },
      ],
    });
    ctx.publishing.publishTaskResult('task-1');
    const linkA1 = issueLink(ctx, 'src-a', 'a1', T1);
    const linkA2 = issueLink(ctx, 'src-a', 'a2', T1);
    const linkB1 = issueLink(ctx, 'src-b', 'b1', T1);

    // 模拟进程在第 2 轮运行中被关闭：任务保持 running，仅写入部分探测记录。
    ctx.storage.tasks.createTask({
      id: 'task-crash',
      scope: { kind: 'full' },
      trigger: 'manual_full',
      status: 'queued',
      requestedAt: T2,
      startedAt: null,
      finishedAt: null,
      endReason: null,
      mergedRequestIds: [],
      sourceSnapshots: [],
    });
    ctx.storage.tasks.startTask({
      taskId: 'task-crash',
      startedAt: T2,
      sourceSnapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
    });
    ctx.storage.tasks.recordProbeResults({
      taskId: 'task-crash',
      sourceId: 'src-a',
      listVersion: 1,
      records: [restrictedProbe('src-a', 1, 'a1', { observedAt: T2 })],
      recordedAt: T2,
    });
    ctx.reopen();
    assert.equal(ctx.storage.tasks.getTask('task-crash')?.status, 'running');

    ctx.setClock(T3);
    const result = ctx.publishing.reconcileStartup({ now: T4 });
    assert.deepEqual(result.processedTaskIds, ['task-crash']);
    assert.deepEqual(result.failedTaskIds, []);
    assert.equal(result.verified, true);
    assert.equal(result.suspended, null);
    const task = ctx.storage.tasks.getTask('task-crash')!;
    assert.equal(task.status, 'completed');
    assert.equal(task.endReason, 'engine_exit');
    assert.equal(task.finishedAt, T4);

    const distribution = ctx.storage.publishing.getDistribution();
    assert.equal(distribution.status.publishedAt, T1);
    assert.equal(distribution.status.activeBatch!.decision, 'interrupted');
    assert.equal(distribution.status.activeBatch!.publishedAt, null);
    assert.deepEqual(
      distribution.status.activeBatch!.regions.flatMap((region) =>
        region.nodes.map((node) => node.node.nodeKey),
      ),
      ['a2', 'b1'],
    );
    assert.equal(nodeLinkStatus(ctx, linkA1), 'revoked');
    assert.equal(nodeLinkStatus(ctx, linkA2), 'valid');
    assert.equal(nodeLinkStatus(ctx, linkB1), 'valid');
    assert.equal(ctx.storage.publishRecords.getTaskPublishCompletion('task-crash')?.decision, 'interrupted');

    // 再次核对为幂等操作，不重复提交批次。
    const generation = distribution.generation;
    const again = ctx.publishing.reconcileStartup({ now: T5 });
    assert.deepEqual(again.processedTaskIds, []);
    assert.equal(again.verified, true);
    assert.equal(ctx.storage.publishing.getDistribution().generation, generation);
    assert.equal(ctx.storage.publishing.listPublishBatches().length, 2);
  } finally {
    ctx.dispose();
  }
});

test('重启补处理已完成但尚未发布的任务：按结束原因提交并记录处理结果', () => {
  const ctx = createPubContext();
  try {
    addSource(ctx.storage, 'src-a', ['a1', 'a2']);
    ctx.setClock(T1);
    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', regionCode: 'jp', latencyMs: 20, observedAt: T1 }),
            eligibleProbe('src-a', 1, 'a2', { egressIp: '192.0.2.2', regionCode: 'jp', latencyMs: 30, observedAt: T1 }),
          ],
        },
      ],
    });
    const initial = ctx.publishing.publishTaskResult('task-1');
    const linkA1 = issueLink(ctx, 'src-a', 'a1', T1);
    const linkA2 = issueLink(ctx, 'src-a', 'a2', T1);

    // 模拟任务已正常结束但发布批次尚未提交即断电。
    makeTask(ctx.storage, {
      id: 'task-missing',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', regionCode: 'jp', latencyMs: 25, observedAt: T2 }),
            eligibleProbe('src-a', 1, 'a2', { egressIp: '192.0.2.9', regionCode: 'jp', latencyMs: 15, observedAt: T2 }),
          ],
        },
      ],
      requestedAt: T2,
      finishedAt: T2,
    });
    ctx.reopen();
    assert.equal(ctx.storage.publishRecords.getTaskPublishCompletion('task-missing'), null);

    ctx.setClock(T3);
    const result = ctx.publishing.reconcileStartup({ now: T3 });
    assert.deepEqual(result.processedTaskIds, ['task-missing']);
    assert.equal(result.verified, true);
    const distribution = ctx.storage.publishing.getDistribution();
    assert.equal(distribution.status.publishedAt, T3);
    assert.equal(distribution.status.activeBatch!.decision, 'published_new');
    assert.notEqual(distribution.status.activeBatch!.id, initial.batch!.id);
    assert.deepEqual(
      distribution.status.activeBatch!.regions[0]!.nodes.map((node) => ({
        key: node.node.nodeKey,
        latency: node.latencyMs,
        origin: node.origin,
      })),
      [
        { key: 'a2', latency: 15, origin: 'current_round' },
        { key: 'a1', latency: 25, origin: 'current_round' },
      ],
    );
    assert.equal(nodeLinkStatus(ctx, linkA1), 'valid');
    assert.equal(nodeLinkStatus(ctx, linkA2), 'valid');
    assert.equal(ctx.storage.publishRecords.getTaskPublishCompletion('task-missing')?.decision, 'published_new');
  } finally {
    ctx.dispose();
  }
});

test('无法核实来源清单时暂停受影响分发并保留链接，清单恢复后重启核对恢复分发', () => {
  const ctx = createPubContext();
  try {
    addSource(ctx.storage, 'src-a', ['a1']);
    addSource(ctx.storage, 'src-b', ['b1']);
    ctx.setClock(T1);
    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', regionCode: 'jp', latencyMs: 20, observedAt: T1 }),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '198.51.100.1', regionCode: 'us', latencyMs: 80, observedAt: T1 }),
          ],
        },
      ],
    });
    ctx.publishing.publishTaskResult('task-1');
    const linkA = issueLink(ctx, 'src-a', 'a1', T1);
    const linkB = issueLink(ctx, 'src-b', 'b1', T1);

    const files = createNodeStorageFs().listFilesRecursive(
      path.join(ctx.dataDir, 'sources', 'src-a'),
    );
    assert.equal(files.length, 1);
    const saved = readFileSync(files[0]!);
    unlinkSync(files[0]!);

    ctx.setClock(T2);
    const suspendedStartup = ctx.publishing.reconcileStartup({ now: T2 });
    assert.equal(suspendedStartup.verified, false);
    assert.deepEqual(suspendedStartup.unverifiableSourceIds, ['src-a']);
    assert.deepEqual(suspendedStartup.suspended?.scope, {
      kind: 'sources',
      sourceIds: ['src-a'],
    });
    assert.equal(suspendedStartup.suspended?.reason, 'revocation_unverified');
    const suspendedDist = ctx.storage.publishing.getDistribution();
    assert.equal(suspendedDist.status.state, 'suspended');
    assert.equal(suspendedDist.status.publishedAt, T1);
    assert.deepEqual(
      suspendedDist.status.activeBatch!.regions.flatMap((region) =>
        region.nodes.map((node) => node.node.nodeKey),
      ),
      ['b1'],
    );
    // 受影响单节点链接不撤销，但分发被暂停；另一来源仍可读取。
    assert.equal(nodeLinkStatus(ctx, linkA), 'suspended');
    assert.equal(nodeLinkStatus(ctx, linkB), 'valid');
    const suspendedAccess = ctx.linkService.openSubscription('shadowrocket_node', linkA.token);
    assert.equal(suspendedAccess.ok, false);
    if (!suspendedAccess.ok) {
      assert.equal(suspendedAccess.status, 503);
      assert.equal(suspendedAccess.code, 'DISTRIBUTION_SUSPENDED');
    }
    const okB = ctx.linkService.openSubscription('shadowrocket_node', linkB.token);
    assert.equal(okB.ok, true);
    // 保留池在无法核实期间原样保留，便于状态核实后恢复。
    assert.deepEqual(
      ctx.storage.publishRecords.listSourceEligibleRecords('src-a').map((record) => record.nodeKey),
      ['a1'],
    );

    // 恢复清单后再次启动核对：撤销暂停并恢复旧结果与链接。
    writeFileSync(files[0]!, saved);
    ctx.setClock(T3);
    const recovered = ctx.publishing.reconcileStartup({ now: T3 });
    assert.equal(recovered.verified, true);
    assert.deepEqual(recovered.unverifiableSourceIds, []);
    assert.equal(recovered.suspended, null);
    const recoveredDist = ctx.storage.publishing.getDistribution();
    assert.equal(recoveredDist.status.suspension, null);
    assert.equal(recoveredDist.status.publishedAt, T1);
    assert.deepEqual(
      recoveredDist.status.activeBatch!.regions.flatMap((region) =>
        region.nodes.map((node) => ({ key: node.node.nodeKey, origin: node.origin })),
      ),
      [
        { key: 'a1', origin: 'carried_over' },
        { key: 'b1', origin: 'carried_over' },
      ],
    );
    assert.equal(nodeLinkStatus(ctx, linkA), 'valid');
    assert.equal(ctx.linkService.openSubscription('shadowrocket_node', linkA.token).ok, true);
  } finally {
    ctx.dispose();
  }
});

test('启动核对清理断电遗留的未引用完整孤儿清单，保留引用文件与无法确认的文件', () => {
  const ctx = createPubContext();
  try {
    const nodes = addSource(ctx.storage, 'src-a', ['a1']);
    const dir = path.join(ctx.dataDir, 'sources', 'src-a');
    const fs = createNodeStorageFs();
    const referenced = fs.listFilesRecursive(dir);
    assert.equal(referenced.length, 1);
    const orphanPath = path.join(dir, 'v2-00000000-0000-4000-8000-000000000000.json');
    writeFileSync(
      orphanPath,
      JSON.stringify({
        format: 1,
        sourceId: 'src-a',
        listVersion: 2,
        fetchedAt: T1,
        nodes,
      }),
    );
    const malformedPath = path.join(dir, 'v3-00000000-0000-4000-8000-000000000000.json');
    writeFileSync(malformedPath, '{"format":1}');
    const tempPath = path.join(dir, 'v2-00000000-0000-4000-8000-000000000001.json.tmp-1-x');
    writeFileSync(tempPath, '{"format":1');

    ctx.setClock(T2);
    const result = ctx.publishing.reconcileStartup({ now: T2 });
    assert.deepEqual(result.removedOrphanListFiles, [path.relative(ctx.dataDir, orphanPath)]);
    const remaining = fs.listFilesRecursive(dir).sort();
    assert.deepEqual(remaining, [referenced[0]!, malformedPath, tempPath].sort());
    assert.equal(ctx.storage.sources.getSource('src-a')?.listVersion, 1);
    assert.deepEqual(
      ctx.storage.sources.getSourceList('src-a')?.nodes.map((node) => node.nodeKey),
      ['a1'],
    );
    assert.equal(result.verified, true);
  } finally {
    ctx.dispose();
  }
});

test('发布写入失败时保留原批次与发布时间并暂停受影响来源；重启重试成功后解除暂停', () => {
  const ctx = createPubContext();
  try {
    addSource(ctx.storage, 'src-a', ['a1']);
    addSource(ctx.storage, 'src-b', ['b1']);
    ctx.setClock(T1);
    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [
            eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', regionCode: 'jp', latencyMs: 20, observedAt: T1 }),
          ],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '198.51.100.1', regionCode: 'us', latencyMs: 80, observedAt: T1 }),
          ],
        },
      ],
    });
    const initial = ctx.publishing.publishTaskResult('task-1');
    const linkA = issueLink(ctx, 'src-a', 'a1', T1);
    const linkB = issueLink(ctx, 'src-b', 'b1', T1);

    // 第 2 轮 A 明确受限、B 通过；模拟发布批次写入失败。
    makeTask(ctx.storage, {
      id: 'task-2',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-b']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [restrictedProbe('src-a', 1, 'a1', { observedAt: T2 })],
        },
        {
          sourceId: 'src-b',
          listVersion: 1,
          records: [
            eligibleProbe('src-b', 1, 'b1', { egressIp: '198.51.100.1', regionCode: 'us', latencyMs: 70, observedAt: T2 }),
          ],
        },
      ],
      requestedAt: T2,
      finishedAt: T2,
    });
    withRawDb(ctx.dataDir, (db) => {
      db.exec(
        "CREATE TRIGGER fail_publish_batch BEFORE INSERT ON publish_batches BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;",
      );
    });
    ctx.setClock(T3);
    assert.throws(() => ctx.publishing.publishTaskResult('task-2'));
    const failedDist = ctx.storage.publishing.getDistribution();
    assert.equal(failedDist.status.activeBatch?.id, initial.batch!.id);
    assert.equal(failedDist.status.publishedAt, T1);
    assert.equal(failedDist.status.state, 'suspended');
    assert.deepEqual(failedDist.status.suspension?.scope, {
      kind: 'sources',
      sourceIds: ['src-a'],
    });
    assert.equal(failedDist.status.suspension?.reason, 'revocation_unverified');
    // 事务整体回滚：a1 链接未撤销但暂停分发；保留池与落选证据未写入。
    assert.equal(nodeLinkStatus(ctx, linkA), 'suspended');
    assert.equal(ctx.storage.publishRecords.listTaskCandidateOutcomes('task-2').length, 0);
    assert.deepEqual(
      ctx.storage.publishRecords.listSourceEligibleRecords('src-a').map((record) => record.nodeKey),
      ['a1'],
    );
    assert.equal(ctx.storage.publishRecords.getTaskPublishCompletion('task-2'), null);

    // 移除故障后重启核对：补处理任务、撤销失效项并解除暂停。
    withRawDb(ctx.dataDir, (db) => {
      db.exec('DROP TRIGGER fail_publish_batch');
    });
    ctx.setClock(T4);
    const recovered = ctx.publishing.reconcileStartup({ now: T4 });
    assert.deepEqual(recovered.processedTaskIds, ['task-2']);
    assert.equal(recovered.verified, true);
    assert.equal(recovered.suspended, null);
    const recoveredDist = ctx.storage.publishing.getDistribution();
    assert.equal(recoveredDist.status.suspension, null);
    assert.equal(recoveredDist.status.state, 'published');
    assert.equal(recoveredDist.status.publishedAt, T4);
    assert.deepEqual(
      recoveredDist.status.activeBatch!.regions.flatMap((region) =>
        region.nodes.map((node) => node.node.nodeKey),
      ),
      ['b1'],
    );
    assert.equal(nodeLinkStatus(ctx, linkA), 'revoked');
    assert.equal(nodeLinkStatus(ctx, linkB), 'valid');
    assert.equal(ctx.storage.publishRecords.listSourceEligibleRecords('src-a').length, 0);
    assert.equal(
      ctx.storage.publishRecords.getTaskPublishCompletion('task-2')?.decision,
      'published_new',
    );
  } finally {
    ctx.dispose();
  }
});

class SchedulerManualExecutor {
  readonly runs: Array<{
    context: TaskExecutorContext;
    resolve(result?: TaskExecutionResult): void;
  }> = [];

  readonly executor: TaskExecutor = {
    run: (context) =>
      new Promise<TaskExecutionResult>((resolvePromise) => {
        this.runs.push({
          context,
          resolve: (result = undefined) => resolvePromise(result),
        });
      }),
  };

  get lastRun() {
    const run = this.runs[this.runs.length - 1];
    assert.ok(run, '执行器尚未被调用');
    return run;
  }
}

test('调度器任务结束回调接入发布：正常完成发布、整轮截止按中断回退', async () => {
  const ctx = createPubContext();
  try {
    addSource(ctx.storage, 'src-a', ['a1']);
    const clock = new ManualClock(T1);
    const manual = new SchedulerManualExecutor();
    const scheduler = new DetectionScheduler({
      storage: ctx.storage,
      executor: manual.executor,
      clock,
      roundTimeoutMs: 1000,
      itemTimeoutMs: 100,
      schedule: { utcOffsetMinutes: 480, hour: 3, minute: 0 },
      onTaskFinished: (taskId) => {
        ctx.publishing.publishTaskResult(taskId);
      },
    });
    try {
      scheduler.start();
      ctx.setClock(T1);
      const first = scheduler.requestFull({ requestedAt: T1 });
      assert.equal(first.task!.task.status, 'running');
      const run1 = manual.lastRun;
      run1.context.recordProbeResults({
        sourceId: 'src-a',
        listVersion: 1,
        records: [
          eligibleProbe('src-a', 1, 'a1', { egressIp: '192.0.2.1', regionCode: 'jp', latencyMs: 20, observedAt: T1 }),
        ],
      });
      run1.resolve(undefined);
      await scheduler.waitForIdle();
      const published = ctx.storage.publishing.getDistribution();
      assert.equal(published.status.state, 'published');
      assert.equal(published.status.publishedAt, T1);
      assert.equal(published.status.activeBatch!.decision, 'published_new');
      assert.deepEqual(
        published.status.activeBatch!.regions[0]!.nodes.map((node) => node.node.nodeKey),
        ['a1'],
      );

      ctx.setClock(T2);
      scheduler.requestFull({ requestedAt: T2 });
      const run2 = manual.lastRun;
      assert.equal(run2.context.task.status, 'running');
      await clock.advanceBy(1000);
      await scheduler.waitForIdle();
      const timedOut = scheduler.getTaskView(run2.context.task.id)!;
      assert.equal(timedOut.task.endReason, 'timeout');
      const afterTimeout = ctx.storage.publishing.getDistribution();
      assert.equal(afterTimeout.status.publishedAt, T1);
      assert.equal(afterTimeout.status.activeBatch!.decision, 'interrupted');
      assert.equal(afterTimeout.status.activeBatch!.regions[0]!.nodes[0]!.origin, 'carried_over');
      assert.equal(afterTimeout.status.activeBatch!.regions[0]!.nodes[0]!.confirmedAt, T1);
    } finally {
      scheduler.stop();
    }
  } finally {
    ctx.dispose();
  }
});

test('全量任务中无缓存被跳过的来源不阻止全拒发布空结果', () => {
  const ctx = createPubContext();
  try {
    addSource(ctx.storage, 'src-a', ['a1']);
    ctx.storage.sources.createSource({
      id: 'src-nocache',
      name: '无缓存来源',
      url: 'https://nocache.example.invalid/sub.yaml',
      enabled: true,
      createdAt: T0,
    });
    ctx.setClock(T1);
    makeTask(ctx.storage, {
      id: 'task-1',
      scope: { kind: 'full' },
      snapshots: snapshotsOf(ctx.storage, ['src-a', 'src-nocache']),
      probes: [
        {
          sourceId: 'src-a',
          listVersion: 1,
          records: [restrictedProbe('src-a', 1, 'a1', { observedAt: T1 })],
        },
      ],
    });
    ctx.setClock(T2);
    const outcome = ctx.publishing.publishTaskResult('task-1');
    assert.equal(outcome.decision, 'all_rejected');
    assert.equal(outcome.batch!.publishedAt, T2);
    assert.equal(outcome.batch!.regions.length, 0);
    assert.equal(outcome.status.state, 'published_empty');
    assert.equal(outcome.status.publishedAt, T2);
    assert.equal(outcome.batch!.stats.checkedCount, 1);
    assert.equal(outcome.batch!.stats.webRestrictedCount, 1);
  } finally {
    ctx.dispose();
  }
});
