import { randomUUID } from 'node:crypto';
import { ROUTES, type ApiSourceActionResult, type TaskStatusView, type TaskSubmitResult } from '@proxyhub/contracts';
import {
  CheckList,
  FaultEnv,
  makeProbeRecord,
  nodeKeyByName,
  type NodeBehavior,
  type PublishStateSnapshot,
  type ScenarioResult,
  type TrackedLink,
} from '../lib.ts';

const SCALE_COUNT = 2000;
const SCALE_URL = 'https://scale.proxyhub-fixture.invalid/sub/2000.yaml';
const EARLY = 'scale-early-1';
const OLD_REJECT = 'scale-old-reject';
const OLD_KEEP = 'scale-old-keep';

type ScaleProfile = 'normal' | 'old' | 'interrupted';

function scaleNodeName(index: number): string {
  if (index === 0) return EARLY;
  if (index === 1) return OLD_REJECT;
  if (index === 2) return OLD_KEEP;
  return `scale-node-${String(index + 1).padStart(4, '0')}`;
}

/** 生成确定性的 2,000 条 Clash 订阅 YAML（仅测试用虚构域名与凭据）。 */
function buildScaleYaml(): string {
  const lines: string[] = ['proxies:'];
  for (let index = 0; index < SCALE_COUNT; index += 1) {
    const name = scaleNodeName(index);
    lines.push(`- name: ${name}`);
    lines.push('  type: ss');
    lines.push(`  server: edge-${name}.proxyhub-fixture.invalid`);
    lines.push(`  port: ${30000 + index}`);
    lines.push('  cipher: aes-128-gcm');
    lines.push(`  password: fixture-scale-secret-${index}`);
  }
  return `${lines.join('\n')}\n`;
}

function behaviorForProfile(profile: ScaleProfile, name: string, index: number): NodeBehavior {
  const unknown: NodeBehavior = {
    kind: 'unknown',
    egressIp: `192.0.2.${(index % 250) + 1}`,
    regionCode: 'jp',
    reason: 'timeout',
  };
  if (profile === 'normal') {
    return name === EARLY
      ? { kind: 'accessible', egressIp: '203.0.113.10', regionCode: 'jp', latencyMs: 30 }
      : unknown;
  }
  if (profile === 'old') {
    if (name === EARLY) {
      return { kind: 'accessible', egressIp: '203.0.113.10', regionCode: 'jp', latencyMs: 60 };
    }
    if (name === OLD_REJECT) {
      return { kind: 'accessible', egressIp: '203.0.113.11', regionCode: 'jp', latencyMs: 50 };
    }
    if (name === OLD_KEEP) {
      return { kind: 'accessible', egressIp: '203.0.113.12', regionCode: 'jp', latencyMs: 70 };
    }
    return unknown;
  }
  // interrupted：早到节点新通过、旧明确落选项受限、其余超时未测
  if (name === EARLY) {
    return { kind: 'accessible', egressIp: '203.0.113.10', regionCode: 'jp', latencyMs: 10 };
  }
  if (name === OLD_REJECT) {
    return {
      kind: 'restricted',
      egressIp: '203.0.113.11',
      regionCode: 'jp',
      reason: 'region_unsupported',
    };
  }
  return unknown;
}

function publishedNames(state: PublishStateSnapshot): string[] {
  return state.regions.flatMap((region) => region.nodes.map((node) => node.name));
}

export async function runScaleScenario(): Promise<ScenarioResult> {
  const checks = new CheckList();
  const states: PublishStateSnapshot[] = [];
  const tables: Record<string, unknown> = {};
  const yaml = buildScaleYaml();
  tables['scale'] = { candidates: SCALE_COUNT, yamlBytes: Buffer.byteLength(yaml, 'utf8') };

  // -----------------------------------------------------------------------
  // 13-B 正常结束：仅 scale-early-1 早到通过，其余单项超时归未知
  // -----------------------------------------------------------------------
  {
    const env = new FaultEnv({
      routes: { [SCALE_URL]: yaml },
      behaviors: new Map(),
    });
    try {
      env.executor.setOptions({
        behaviorForNode: (name, _raw, index) => behaviorForProfile('normal', name, index),
      });
      await env.start({ startAt: '2026-12-15T22:00:00.000Z', itemTimeoutMs: 30_000 });
      await env.login();
      const startedAt = Date.now();
      const added = await env.api<ApiSourceActionResult>('POST', ROUTES.sources, {
        name: '规模 2000',
        url: SCALE_URL,
      });
      await env.waitIdle();
      const runtimeMs = Date.now() - startedAt;
      if (added.status !== 200 || added.data?.source === null) {
        throw new Error(`添加 2,000 条来源失败：HTTP ${added.status} ${added.body}`);
      }
      const sourceId = added.data!.source!.id;
      const state = await env.captureState('scale-normal-completed');
      states.push(state);
      const task = env.app.storage.tasks.listTasks()[0];
      const probes = task ? env.app.storage.tasks.getProbeRecords(task.id) : [];
      const earlyProbe = probes.find((probe) => probe.nodeName === EARLY);
      const home = await env.homeSnapshot();
      const meta = env.app.storage.sources.getSourceListMetadata(sourceId);
      checks.truthy(
        '13-B-normal-2000',
        '2,000 候选仅一条早到通过、其余单项超时但整轮正常结束：按全量规则发布该条，未测/超时归未知',
        '源缓存 2000 条；任务 normal 结束、探测记录 2000 条；stats checked=2000/accessible=1/unknown=1999/ranked=1；仅发布 scale-early-1；发布时间更新',
        meta?.nodeCount === SCALE_COUNT &&
          task?.status === 'completed' &&
          task.endReason === 'normal' &&
          probes.length === SCALE_COUNT &&
          earlyProbe?.web?.kind === 'accessible' &&
          home.stats.checkedCount === SCALE_COUNT &&
          home.stats.webAccessibleCount === 1 &&
          home.stats.webRestrictedCount === 0 &&
          home.stats.webUnknownCount === SCALE_COUNT - 1 &&
          home.stats.rankedNodeCount === 1 &&
          JSON.stringify(publishedNames(state)) === JSON.stringify([EARLY]) &&
          state.publishedAt === '2026-12-15T22:00:00.000Z',
        `nodes=${meta?.nodeCount} task=${task?.status}/${task?.endReason} probes=${probes.length} stats=${JSON.stringify(home.stats)} published=${JSON.stringify(publishedNames(state))} runtimeMs=${runtimeMs}`,
        { runtimeMs, homeStats: home.stats },
      );
      tables['normal'] = { runtimeMs, stats: home.stats, published: publishedNames(state) };
    } finally {
      await env.dispose();
    }
  }

  // -----------------------------------------------------------------------
  // 13-B 整轮中断 + 重启 + 迟到回包：不发布早到通过项，保留旧版与原时间
  // -----------------------------------------------------------------------
  {
    let profile: ScaleProfile = 'old';
    const env = new FaultEnv({
      routes: { [SCALE_URL]: yaml },
      behaviors: new Map(),
    });
    let oldContext: import('../../../src/scheduling/index.ts').TaskExecutorContext | null = null;
    let oldScheduler: import('../../../src/scheduling/index.ts').DetectionScheduler | null = null;
    try {
      env.executor.setOptions({
        behaviorForNode: (name, _raw, index) => behaviorForProfile(profile, name, index),
      });
      await env.start({ startAt: '2026-12-15T22:00:00.000Z', roundTimeoutMs: 5 * 60 * 1000 });
      await env.login();
      const added = await env.api<ApiSourceActionResult>('POST', ROUTES.sources, {
        name: '规模 2000 旧版',
        url: SCALE_URL,
      });
      await env.waitIdle();
      const sourceId = added.data!.source!.id;
      const oldState = await env.captureState('scale-old-baseline');
      const oldPublishedAt = oldState.publishedAt;
      const oldBatchId = oldState.batchId;
      const earlyKey = nodeKeyByName(env.app.storage, sourceId, EARLY);
      const rejectKey = nodeKeyByName(env.app.storage, sourceId, OLD_REJECT);
      const keepKey = nodeKeyByName(env.app.storage, sourceId, OLD_KEEP);
      const earlyLink = await env.issueShadowrocket(sourceId, earlyKey);
      const rejectLink = await env.issueShadowrocket(sourceId, rejectKey);
      const keepLink = await env.issueShadowrocket(sourceId, keepKey);
      await env.trackLinksFromApi();
      states.push(oldState);
      checks.truthy(
        '13-B-old-baseline',
        '中断前旧版：3 个合格节点发布，旧发布时间与旧小火箭链接有效',
        '仅发布 scale-early-1 / scale-old-reject / scale-old-keep；3 条小火箭链接均 200；缓存 2000 条',
        JSON.stringify(publishedNames(oldState).sort()) ===
          JSON.stringify([EARLY, OLD_KEEP, OLD_REJECT].sort()) &&
          oldState.links.every((link) => link.httpStatus === 200) &&
          earlyLink.shortId !== rejectLink.shortId &&
          keepLink.shortId !== earlyLink.shortId,
        `published=${JSON.stringify(publishedNames(oldState))} publishedAt=${oldPublishedAt} links=${oldState.links.map((l) => `${l.key}:${l.httpStatus}`).join(',')}`,
      );

      // 新一轮：早到通过 + 明确落选；随后触发整轮截止（虚拟时钟推进 6 分钟）。
      await env.advanceBy(60_000);
      profile = 'interrupted';
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let partialRecorded: (() => void) | null = null;
      const partialReady = new Promise<void>((resolve) => {
        partialRecorded = resolve;
      });
      let lateError: string | null = null;
      let lateResultAttempted = false;
      env.executor.setOptions({
        customRun: async (context, executor) => {
          oldContext = context;
          oldScheduler = env.app.scheduler;
          const storage = executor.boundStorage();
          const snap = context.task.sourceSnapshots[0]!;
          const list = storage.sources.getSourceListVersion(snap.sourceId, snap.listVersion);
          const earlyRaw = list.nodes.find((node) => node.name === EARLY)!;
          const rejectRaw = list.nodes.find((node) => node.name === OLD_REJECT)!;
          const observedAt = context.now();
          context.recordProbeResults({
            sourceId: snap.sourceId,
            listVersion: snap.listVersion,
            records: [
              makeProbeRecord(
                snap.sourceId,
                snap.listVersion,
                earlyRaw,
                { kind: 'accessible', egressIp: '203.0.113.10', regionCode: 'jp', latencyMs: 10 },
                observedAt,
              ),
              makeProbeRecord(
                snap.sourceId,
                snap.listVersion,
                rejectRaw,
                {
                  kind: 'restricted',
                  egressIp: '203.0.113.11',
                  regionCode: 'jp',
                  reason: 'region_unsupported',
                },
                observedAt,
              ),
            ],
          });
          if (partialRecorded !== null) (partialRecorded as () => void)();
          await gate;
          // 超时后的迟到结果写入必须被拒绝。
          lateResultAttempted = true;
          try {
            const keepRaw = list.nodes.find((node) => node.name === OLD_KEEP)!;
            context.recordProbeResults({
              sourceId: snap.sourceId,
              listVersion: snap.listVersion,
              records: [
                makeProbeRecord(
                  snap.sourceId,
                  snap.listVersion,
                  keepRaw,
                  { kind: 'accessible', egressIp: '203.0.113.12', regionCode: 'jp', latencyMs: 5 },
                  context.now(),
                ),
              ],
            });
          } catch (error) {
            lateError = (error as { code?: string }).code ?? String(error);
          }
          return { endReason: 'normal' };
        },
      });
      const submit = await env.api<TaskSubmitResult>(
        'POST',
        ROUTES.tasks,
        { scope: { kind: 'full' } },
        { 'idempotency-key': randomUUID() },
      );
      const interruptedTaskId = submit.data!.task!.task.id;
      await partialReady;
      // 推进虚拟时钟越过 5 分钟整轮截止，触发 timeout。
      await env.advanceBy(6 * 60 * 1000);
      const afterTimeoutState = await env.captureState('scale-interrupted-timeout');
      states.push(afterTimeoutState);
      const taskView = await env.getJson<TaskStatusView>(`${ROUTES.tasks}/${interruptedTaskId}`);
      releaseGate();
      for (let i = 0; i < 100; i += 1) {
        if (lateResultAttempted && lateError !== null) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await env.waitIdle();
      const outcomes = new Map(
        env.app.storage.publishRecords
          .listTaskCandidateOutcomes(interruptedTaskId)
          .map((item) => [item.nodeName, item.outcome]),
      );
      const earlyAfter = afterTimeoutState.links.find((link) => link.shortId === earlyLink.shortId);
      const rejectAfter = afterTimeoutState.links.find((link) => link.shortId === rejectLink.shortId);
      const keepAfter = afterTimeoutState.links.find((link) => link.shortId === keepLink.shortId);
      checks.truthy(
        '13-B-interrupted',
        '早到通过后整轮截止（timeout）：不发布该早到新通过项；撤下明确落选项；保留仍有资格旧版与原发布时间',
        '任务 endReason=timeout；决策 interrupted；发布仅 scale-early-1 与 scale-old-keep（均 carried_over、confirmedAt=22:00Z）；scale-old-reject 撤下且链接 404；scale-early-1 仍为旧延迟 60 而非新 10；publishedAt 保持 22:00Z；早到探针结果 interrupted；迟到写入错误 TASK_CLOSED',
        taskView.task.endReason === 'timeout' &&
          afterTimeoutState.decision === 'interrupted' &&
          JSON.stringify(publishedNames(afterTimeoutState).sort()) ===
            JSON.stringify([EARLY, OLD_KEEP].sort()) &&
          afterTimeoutState.regions.every((region) =>
            region.nodes.every(
              (node) => node.origin === 'carried_over' && node.confirmedAt === '2026-12-15T22:00:00.000Z',
            ),
          ) &&
          afterTimeoutState.regions
            .flatMap((region) => region.nodes)
            .find((node) => node.name === EARLY)?.latencyMs === 60 &&
          afterTimeoutState.publishedAt === oldPublishedAt &&
          earlyAfter?.httpStatus === 200 &&
          keepAfter?.httpStatus === 200 &&
          rejectAfter?.httpStatus === 404 &&
          rejectAfter?.status === 'revoked' &&
          outcomes.get(EARLY) === 'interrupted' &&
          outcomes.get(OLD_REJECT) === 'web_restricted' &&
          outcomes.get(OLD_KEEP) === 'carried_over' &&
          lateError === 'TASK_CLOSED',
        `endReason=${taskView.task.endReason} decision=${afterTimeoutState.decision} nodes=${JSON.stringify(publishedNames(afterTimeoutState))} earlyLatency=${afterTimeoutState.regions.flatMap((r) => r.nodes).find((n) => n.name === EARLY)?.latencyMs} publishedAt=${afterTimeoutState.publishedAt}/${oldPublishedAt} links=${earlyAfter?.httpStatus}/${rejectAfter?.httpStatus}/${keepAfter?.httpStatus} outcomes=${JSON.stringify([...outcomes.entries()])} lateError=${lateError}`,
        { outcomes: [...outcomes.entries()], lateError },
      );

      // 重启（新进程实例打开同一数据卷）：旧版保留，迟到回包仍被拒绝。
      await env.restart({ startAt: '2026-12-15T22:10:00.000Z' });
      await env.login();
      const afterRestart = await env.captureState('scale-after-restart');
      states.push(afterRestart);
      let restartLateError: string | null = null;
      if (oldContext !== null) {
        try {
          const stored = env.app.storage.sources.getSourceListVersion(
            (oldContext as import('../../../src/scheduling/index.ts').TaskExecutorContext).task
              .sourceSnapshots[0]!.sourceId,
            (oldContext as import('../../../src/scheduling/index.ts').TaskExecutorContext).task
              .sourceSnapshots[0]!.listVersion,
          );
          const raw = stored.nodes.find((node) => node.name === OLD_KEEP)!;
          (oldContext as import('../../../src/scheduling/index.ts').TaskExecutorContext).recordProbeResults({
            sourceId: (oldContext as import('../../../src/scheduling/index.ts').TaskExecutorContext).task
              .sourceSnapshots[0]!.sourceId,
            listVersion: (oldContext as import('../../../src/scheduling/index.ts').TaskExecutorContext).task
              .sourceSnapshots[0]!.listVersion,
            records: [
              makeProbeRecord(
                (oldContext as import('../../../src/scheduling/index.ts').TaskExecutorContext).task
                  .sourceSnapshots[0]!.sourceId,
                (oldContext as import('../../../src/scheduling/index.ts').TaskExecutorContext).task
                  .sourceSnapshots[0]!.listVersion,
                raw,
                { kind: 'accessible', egressIp: '203.0.113.12', regionCode: 'jp', latencyMs: 3 },
                '2026-12-15T22:10:00.000Z',
              ),
            ],
          });
        } catch (error) {
          restartLateError = (error as { code?: string }).code ?? String(error);
        }
      }
      const restartEarly = afterRestart.links.find((link) => link.shortId === earlyLink.shortId);
      const restartReject = afterRestart.links.find((link) => link.shortId === rejectLink.shortId);
      const restartKeep = afterRestart.links.find((link) => link.shortId === keepLink.shortId);
      const restartMeta = env.app.storage.sources.getSourceListMetadata(sourceId);
      checks.truthy(
        '13-B-restart-late',
        '重启后旧版与发布时间保留，迟到回包仍被拒绝（TASK_CLOSED），不污染保留旧版',
        '重启后 active batch 仍为 interrupted 版（同 batchId、同一节点集合、同 publishedAt）；A 缓存 2000 条；早到/保留链接 200、落选链接 404；旧任务上下文写入返回 TASK_CLOSED',
        afterRestart.batchId === afterTimeoutState.batchId &&
          afterRestart.publishedAt === oldPublishedAt &&
          afterRestart.decision === 'interrupted' &&
          JSON.stringify(publishedNames(afterRestart).sort()) ===
            JSON.stringify([EARLY, OLD_KEEP].sort()) &&
          restartMeta?.nodeCount === SCALE_COUNT &&
          restartEarly?.httpStatus === 200 &&
          restartKeep?.httpStatus === 200 &&
          restartReject?.httpStatus === 404 &&
          restartLateError === 'TASK_CLOSED',
        `batchSame=${afterRestart.batchId === afterTimeoutState.batchId} publishedAt=${afterRestart.publishedAt} nodes=${JSON.stringify(publishedNames(afterRestart))} cache=${restartMeta?.nodeCount} links=${restartEarly?.httpStatus}/${restartReject?.httpStatus}/${restartKeep?.httpStatus} restartLateError=${restartLateError}`,
        { restartLateError, oldBatchId: oldBatchId ?? null },
      );
      tables['interrupted'] = {
        oldPublishedAt,
        interruptedTaskId,
        afterTimeout: {
          decision: afterTimeoutState.decision,
          nodes: publishedNames(afterTimeoutState),
          publishedAt: afterTimeoutState.publishedAt,
        },
        afterRestart: {
          decision: afterRestart.decision,
          nodes: publishedNames(afterRestart),
          publishedAt: afterRestart.publishedAt,
        },
        outcomes: [...outcomes.entries()],
      };
    } catch (error) {
      checks.add(
        '13-B-scenario-error',
        '规模退化场景执行异常',
        '完整执行 13-B 场景',
        error instanceof Error ? error.message : String(error),
        false,
        error instanceof Error ? error.stack : undefined,
      );
      return {
        id: '13-scale-early-pass',
        title: '资源退化（13-B）：2,000 候选早到通过、整轮中断、重启与迟到回包',
        acceptanceGroups: ['13'],
        checks: checks.items,
        states,
        tables,
        error: error instanceof Error ? `${error.stack ?? error.message}` : String(error),
      };
    } finally {
      await env.dispose();
    }
  }

  return {
    id: '13-scale-early-pass',
    title: '资源退化（13-B）：2,000 候选早到通过、整轮中断、重启与迟到回包',
    acceptanceGroups: ['13'],
    checks: checks.items,
    states,
    tables,
    notes: [
      '2,000 条候选使用确定性生成的 SS 节点 YAML，经真实订阅解析、缓存、调度、探测写入、排名与发布链路；执行器为按节点规则写入的受控模拟器，不启动真实 Mihomo/Chromium。',
      '整轮截止通过 ManualClock 推进虚拟时间触发 roundTimeoutMs=5 分钟；未做真实长时间负载与多架构容器构建（属 PH26–PH28 或第 13 组其余部分）。',
    ],
  };
}
