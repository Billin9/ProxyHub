import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  MERGED_INTO_FULL_LABEL,
  TASK_END_REASON_LABELS,
  TASK_STATUS_LABELS,
} from '@proxyhub/contracts';
import {
  DAILY_SCHEDULE_UTC8,
  DEFAULT_ITEM_TIMEOUT_MS,
  DetectionScheduler,
  ManualClock,
  createSourceDetectionHandler,
  nextDailyRunAt,
  type TaskExecutionResult,
  type TaskExecutor,
  type TaskExecutorContext,
} from '../src/scheduling/index.ts';
import type { SourceDetectionRequest } from '../src/sources/index.ts';
import {
  StorageError,
  openStorage,
  type ProxyHubStorage,
} from '../src/storage/index.ts';
import {
  createTempStorage,
  eligibleProbe,
  sampleNodes,
} from './storage-test-helpers.ts';

const T0 = '2026-12-17T18:00:00.000Z'; // UTC+8 2026-12-18 02:00

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

interface ManualRun {
  context: TaskExecutorContext;
  resolve(result?: TaskExecutionResult): void;
  reject(error: unknown): void;
}

class ManualExecutor {
  readonly runs: ManualRun[] = [];

  readonly executor: TaskExecutor = {
    run: (context) =>
      new Promise<TaskExecutionResult>((resolvePromise, rejectPromise) => {
        this.runs.push({
          context,
          resolve: (result = undefined) => resolvePromise(result),
          reject: rejectPromise,
        });
      }),
  };

  get lastRun(): ManualRun {
    const run = this.runs[this.runs.length - 1];
    if (!run) throw new Error('执行器尚未被调用');
    return run;
  }
}

function addSource(
  storage: ProxyHubStorage,
  id: string,
  version = 1,
  enabled = true,
): void {
  storage.sources.createSource({
    id,
    name: `来源 ${id}`,
    url: `https://${id}.example.com/sub`,
    enabled: true,
    createdAt: T0,
  });
  for (let next = 1; next <= version; next += 1) {
    storage.sources.replaceSourceList({
      sourceId: id,
      expectedListVersion: next - 1,
      fetchedAt: T0,
      storedAt: T0,
      nodes: sampleNodes(next, 1),
    });
  }
  if (!enabled) {
    storage.sources.setSourceEnabled({ sourceId: id, enabled: false, updatedAt: T0 });
  }
}

function bumpVersion(storage: ProxyHubStorage, id: string, nextVersion: number): void {
  const source = storage.sources.getSource(id);
  if (!source) throw new Error(`来源不存在：${id}`);
  storage.sources.replaceSourceList({
    sourceId: id,
    expectedListVersion: source.listVersion,
    fetchedAt: T0,
    storedAt: T0,
    nodes: sampleNodes(nextVersion, 1),
  });
}

function snapshotPairs(context: TaskExecutorContext): Array<[string, number]> {
  return context.task.sourceSnapshots
    .map((item) => [item.sourceId, item.listVersion] as [string, number])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function expectStorageError(fn: () => unknown, codes: string[]): StorageError {
  try {
    fn();
  } catch (error) {
    assert.equal(error instanceof StorageError, true, `期望 StorageError，实际 ${String(error)}`);
    const storageError = error as StorageError;
    assert.equal(
      codes.includes(storageError.code),
      true,
      `期望错误码 ${codes.join('/')}，实际 ${storageError.code}：${storageError.message}`,
    );
    return storageError;
  }
  assert.fail(`期望抛出 StorageError(${codes.join('/')})`);
}

test('每日计划按 UTC+8 03:00 计算，恰好命中计划时刻顺延次日', () => {
  assert.deepEqual(DAILY_SCHEDULE_UTC8, { hour: 3, minute: 0, utcOffsetMinutes: 480 });
  const next = (iso: string) => new Date(nextDailyRunAt(Date.parse(iso))).toISOString();
  assert.equal(next('2026-12-17T00:00:00.000Z'), '2026-12-17T19:00:00.000Z');
  assert.equal(next('2026-12-17T18:59:59.999Z'), '2026-12-17T19:00:00.000Z');
  assert.equal(next('2026-12-17T19:00:00.000Z'), '2026-12-18T19:00:00.000Z');
  assert.equal(next('2026-12-17T19:00:00.001Z'), '2026-12-18T19:00:00.000Z');
  assert.equal(next('2026-12-17T12:00:00.000Z'), '2026-12-17T19:00:00.000Z');
});

test('每日 03:00 定时全量触发；手动全量不改计划并读取启动时最新启用来源与版本', async () => {
  const manual = new ManualExecutor();
  const temp = createTempStorage();
  const clock = new ManualClock(T0);
  const scheduler = new DetectionScheduler({
    storage: temp.storage,
    executor: manual.executor,
    clock,
  });
  try {
    addSource(temp.storage, 'src-a', 1, true);
    addSource(temp.storage, 'src-b', 2, true);
    addSource(temp.storage, 'src-c', 1, false);
    scheduler.start();
    assert.equal(scheduler.getNextScheduledAt(), '2026-12-17T19:00:00.000Z');

    const manualSubmit = scheduler.requestFull();
    assert.equal(manualSubmit.deduplicated, false);
    assert.equal(manualSubmit.request.request.trigger, 'manual_full');
    assert.equal(manualSubmit.request.displayLabel, TASK_STATUS_LABELS.running);
    assert.equal(manualSubmit.task?.task.status, 'running');
    const run1 = manual.lastRun;
    assert.equal(run1.context.task.trigger, 'manual_full');
    assert.deepEqual(snapshotPairs(run1.context), [
      ['src-a', 1],
      ['src-b', 2],
    ]);
    run1.resolve(undefined);
    await scheduler.waitForIdle();
    assert.equal(scheduler.getNextScheduledAt(), '2026-12-17T19:00:00.000Z');

    // 版本更新后推进虚拟时钟跨过 03:00（UTC+8），定时任务读取最新版本。
    bumpVersion(temp.storage, 'src-a', 2);
    await clock.advanceTo('2026-12-17T19:00:00.000Z');
    assert.equal(manual.runs.length, 2);
    const run2 = manual.runs[1]!;
    assert.equal(run2.context.task.trigger, 'scheduled_full');
    assert.equal(run2.context.task.id !== manualSubmit.task!.task.id, true);
    assert.equal(run2.context.task.scope.kind, 'full');
    assert.deepEqual(snapshotPairs(run2.context), [
      ['src-a', 2],
      ['src-b', 2],
    ]);
    assert.equal(scheduler.getNextScheduledAt(), '2026-12-18T19:00:00.000Z');
    run2.resolve(undefined);
    await scheduler.waitForIdle();
    assert.deepEqual(
      temp.storage.tasks.listTasks().map((task) => [task.trigger, task.status, task.endReason]),
      [
        ['manual_full', 'completed', 'normal'],
        ['scheduled_full', 'completed', 'normal'],
      ],
    );
  } finally {
    scheduler.stop();
    temp.dispose();
  }
});

test('添加来源触发首轮；单源只处理该来源，同源同版本与同请求标识去重', async () => {
  const manual = new ManualExecutor();
  const temp = createTempStorage();
  const clock = new ManualClock(T0);
  const scheduler = new DetectionScheduler({
    storage: temp.storage,
    executor: manual.executor,
    clock,
  });
  try {
    addSource(temp.storage, 'src-a', 1, true);
    addSource(temp.storage, 'src-b', 1, true);
    temp.storage.sources.createSource({
      id: 'src-c',
      name: '新来源',
      url: 'https://src-c.example.com/sub',
      createdAt: T0,
    });
    scheduler.start();

    const requestId = randomUUID();
    const first = scheduler.requestSourceAdded('src-c', { requestId });
    assert.equal(first.deduplicated, false);
    assert.equal(first.request.request.id, requestId);
    const taskId = first.task!.task.id;
    const run = manual.lastRun;
    assert.deepEqual(run.context.task.scope, { kind: 'sources', sourceIds: ['src-c'] });
    assert.equal(run.context.task.trigger, 'manual_single');
    assert.deepEqual(snapshotPairs(run.context), [['src-c', 0]]);
    assert.equal(run.context.itemTimeoutMs, DEFAULT_ITEM_TIMEOUT_MS);

    const retrySameId = scheduler.requestSourceAdded('src-c', { requestId });
    assert.equal(retrySameId.deduplicated, true);
    assert.equal(retrySameId.request.request.id, requestId);
    assert.equal(retrySameId.task?.task.id, taskId);

    const duplicate = scheduler.requestSingleSource('src-c');
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.request.status, 'running');
    assert.equal(duplicate.task?.task.id, taskId);
    assert.equal(scheduler.getCurrentStatus().queuedRequests.length, 0);
    assert.equal(temp.storage.tasks.listTasks().length, 1);

    run.resolve(undefined);
    await scheduler.waitForIdle();
    const done = scheduler.getTaskView(taskId)!;
    assert.equal(done.task.status, 'completed');
    assert.equal(done.task.endReason, 'normal');
    assert.equal(done.interrupted, false);
    assert.equal(done.statusLabel, TASK_STATUS_LABELS.completed);
    assert.equal(done.requests.length, 1);
    assert.equal(manual.runs.length, 1);
  } finally {
    scheduler.stop();
    temp.dispose();
  }
});

test('A 运行、B/C 等排队取并集；删除 B、停用/重新启用与持续触发不饿死其他任务', async () => {
  const manual = new ManualExecutor();
  const temp = createTempStorage();
  const clock = new ManualClock(T0);
  const scheduler = new DetectionScheduler({
    storage: temp.storage,
    executor: manual.executor,
    clock,
  });
  try {
    for (const id of ['src-a', 'src-b', 'src-c', 'src-d', 'src-f', 'src-g']) {
      addSource(temp.storage, id, 1, true);
    }
    scheduler.start();

    const aFirst = scheduler.requestSingleSource('src-a');
    const runA = manual.lastRun;
    assert.equal(runA.context.task.id, aFirst.task!.task.id);

    const bReq = scheduler.requestSingleSource('src-b');
    const cReq = scheduler.requestSingleSource('src-c');
    const dReq = scheduler.requestSingleSource('src-d');
    const fReq = scheduler.requestSingleSource('src-f');
    assert.equal(bReq.task, null);
    assert.equal(cReq.task, null);

    // 持续重复触发同一来源同一版本：均去重，不产生额外排队。
    for (let index = 0; index < 10; index += 1) {
      assert.equal(scheduler.requestSingleSource('src-a').deduplicated, true);
      assert.equal(scheduler.requestSingleSource('src-b').deduplicated, true);
      assert.equal(scheduler.requestSingleSource('src-c').deduplicated, true);
    }

    // 删除 B；F 停用；D 停用后重新启用；A 版本更新后重新请求。
    temp.storage.sources.deleteSource({ sourceId: 'src-b' });
    temp.storage.sources.setSourceEnabled({ sourceId: 'src-f', enabled: false });
    temp.storage.sources.setSourceEnabled({ sourceId: 'src-d', enabled: false });
    temp.storage.sources.setSourceEnabled({ sourceId: 'src-d', enabled: true });
    bumpVersion(temp.storage, 'src-a', 2);
    const aSecond = scheduler.requestSingleSource('src-a');
    assert.equal(aSecond.deduplicated, false);

    const current = scheduler.getCurrentStatus();
    assert.equal(current.running?.task.id, runA.context.task.id);
    assert.equal(current.running?.statusLabel, TASK_STATUS_LABELS.running);
    assert.equal(current.queuedRequests.length > 0, true);
    for (const queued of current.queuedRequests) {
      assert.equal(queued.status, 'queued');
      assert.equal(queued.statusLabel, TASK_STATUS_LABELS.queued);
      assert.equal(queued.displayLabel, TASK_STATUS_LABELS.queued);
      assert.equal(queued.mergedIntoFull, false);
    }

    // 完成 A 后，B 已删除、F 已停用被排除；C/D/A 取并集执行。
    runA.resolve(undefined);
    await flushAsync();
    assert.equal(manual.runs.length, 2);
    const runUnion = manual.runs[1]!;
    assert.equal(runUnion.context.task.scope.kind, 'sources');
    if (runUnion.context.task.scope.kind === 'sources') {
      assert.deepEqual([...runUnion.context.task.scope.sourceIds].sort(), [
        'src-a',
        'src-c',
        'src-d',
      ]);
    }
    assert.equal(runUnion.context.task.trigger, 'manual_single');
    assert.deepEqual(snapshotPairs(runUnion.context), [
      ['src-a', 2],
      ['src-c', 1],
      ['src-d', 1],
    ]);
    assert.equal(
      runUnion.context.task.mergedRequestIds.length,
      3,
      '并集任务应关联三个有效请求',
    );
    const bView = scheduler.getRequestView(bReq.request.request.id)!;
    assert.equal(bView.status, 'completed');
    assert.equal(bView.endReason, 'cancelled');
    assert.equal(bView.interrupted, true);
    assert.equal(bView.taskId, null);
    const fView = scheduler.getRequestView(fReq.request.request.id)!;
    assert.equal(fView.endReason, 'cancelled');
    assert.equal(fView.interrupted, true);
    assert.equal(
      scheduler.getRequestView(dReq.request.request.id)!.taskId,
      runUnion.context.task.id,
    );

    // 并集执行期间持续触发已有来源去重，同时新来源 G 排队，完成后不会被饿死。
    for (let index = 0; index < 20; index += 1) {
      assert.equal(scheduler.requestSingleSource('src-c').deduplicated, true);
      assert.equal(scheduler.requestSingleSource('src-d').deduplicated, true);
      assert.equal(scheduler.requestSingleSource('src-a').deduplicated, true);
    }
    const gReq = scheduler.requestSingleSource('src-g');
    assert.equal(gReq.task, null);
    assert.equal(scheduler.getCurrentStatus().queuedRequests.length, 1);

    runUnion.resolve(undefined);
    await flushAsync();
    assert.equal(manual.runs.length, 3);
    const runG = manual.runs[2]!;
    assert.deepEqual(runG.context.task.scope, { kind: 'sources', sourceIds: ['src-g'] });
    assert.deepEqual(snapshotPairs(runG.context), [['src-g', 1]]);
    runG.resolve(undefined);
    await scheduler.waitForIdle();

    assert.equal(temp.storage.tasks.listTasks().length, 3);
    assert.equal(
      temp.storage.tasks.listTasks().every((task) => task.endReason === 'normal'),
      true,
    );
    assert.equal(scheduler.getCurrentStatus().running, null);
    assert.equal(scheduler.getCurrentStatus().queuedRequests.length, 0);
  } finally {
    scheduler.stop();
    temp.dispose();
  }
});

test('全量覆盖待执行单源并显示已并入全量检测；启动读取最新启用来源与版本', async () => {
  const manual = new ManualExecutor();
  const temp = createTempStorage();
  const clock = new ManualClock(T0);
  const scheduler = new DetectionScheduler({
    storage: temp.storage,
    executor: manual.executor,
    clock,
  });
  try {
    for (const id of ['src-a', 'src-b', 'src-c', 'src-d']) {
      addSource(temp.storage, id, 1, true);
    }
    scheduler.start();

    const aSubmit = scheduler.requestSingleSource('src-a');
    const runA = manual.lastRun;
    assert.equal(runA.context.task.id, aSubmit.task!.task.id);
    const bReq = scheduler.requestSingleSource('src-b');
    const cReq = scheduler.requestSingleSource('src-c');

    const fullSubmit = scheduler.requestFull({ requestId: randomUUID() });
    assert.equal(fullSubmit.deduplicated, false);
    const fullTaskId = fullSubmit.task!.task.id;
    assert.equal(fullSubmit.task!.task.status, 'queued');
    assert.equal(fullSubmit.task!.statusLabel, TASK_STATUS_LABELS.queued);
    assert.equal(fullSubmit.task!.interrupted, false);

    for (const reqId of [bReq.request.request.id, cReq.request.request.id]) {
      const view = scheduler.getRequestView(reqId)!;
      assert.equal(view.mergedIntoFull, true);
      assert.equal(view.request.mergedIntoTaskId, fullTaskId);
      assert.equal(view.taskId, fullTaskId);
      assert.equal(view.status, 'queued');
      assert.equal(view.displayLabel, MERGED_INTO_FULL_LABEL);
    }
    const fullView = scheduler.getTaskView(fullTaskId)!;
    assert.equal(fullView.requests.length, 3);
    assert.equal(
      fullView.requests.filter((item) => item.request.mergedIntoTaskId === null).length,
      1,
    );
    assert.equal(
      fullView.requests.filter((item) => item.request.mergedIntoTaskId === fullTaskId).length,
      2,
    );

    // 排队中的全量请求被再次触发时合并到同一任务，不叠加执行轮次。
    const fullAgain = scheduler.requestFull();
    assert.equal(fullAgain.deduplicated, true);
    assert.equal(fullAgain.task?.task.id, fullTaskId);
    assert.equal(
      temp.storage.tasks.listUnfinishedTasks().filter((task) => task.status === 'queued').length,
      1,
    );

    // 排队期间新增的单源请求直接并入等待中的全量任务。
    const dReq = scheduler.requestSingleSource('src-d');
    assert.equal(dReq.deduplicated, true);
    assert.equal(dReq.request.mergedIntoFull, true);
    assert.equal(dReq.request.request.mergedIntoTaskId, fullTaskId);
    assert.equal(dReq.request.displayLabel, MERGED_INTO_FULL_LABEL);

    // 全量排队期间来源变化：B 升级版本、新增停用 E、新增启用 G。
    bumpVersion(temp.storage, 'src-b', 2);
    addSource(temp.storage, 'src-e', 1, false);
    addSource(temp.storage, 'src-g', 1, true);
    const mergedIds = temp.storage.tasks.getTask(fullTaskId)!.mergedRequestIds;
    assert.equal(mergedIds.includes(fullSubmit.request.request.id), true);
    assert.equal(mergedIds.includes(fullAgain.request.request.id), true);
    assert.equal(mergedIds.includes(bReq.request.request.id), true);
    assert.equal(mergedIds.includes(cReq.request.request.id), true);
    assert.equal(mergedIds.includes(dReq.request.request.id), true);

    // A 结束后全量任务启动；B/C/D 不另起单源任务。
    runA.resolve(undefined);
    await flushAsync();
    assert.equal(manual.runs.length, 2);
    const runFull = manual.runs[1]!;
    assert.equal(runFull.context.task.id, fullTaskId);
    assert.equal(runFull.context.task.scope.kind, 'full');
    assert.equal(runFull.context.task.trigger, 'manual_full');
    assert.deepEqual(snapshotPairs(runFull.context), [
      ['src-a', 1],
      ['src-b', 2],
      ['src-c', 1],
      ['src-d', 1],
      ['src-g', 1],
    ]);
    runFull.resolve(undefined);
    await scheduler.waitForIdle();

    assert.equal(temp.storage.tasks.listTasks().length, 2);
    const bDone = scheduler.getRequestView(bReq.request.request.id)!;
    assert.equal(bDone.status, 'completed');
    assert.equal(bDone.displayLabel, TASK_STATUS_LABELS.completed);
    assert.equal(bDone.interrupted, false);
    assert.equal(bDone.mergedIntoFull, true);
  } finally {
    scheduler.stop();
    temp.dispose();
  }
});

test('定时全量覆盖待执行单源并显示已并入全量检测，手动触发不改自动计划', async () => {
  const manual = new ManualExecutor();
  const temp = createTempStorage();
  const clock = new ManualClock(T0);
  const scheduler = new DetectionScheduler({
    storage: temp.storage,
    executor: manual.executor,
    clock,
    roundTimeoutMs: 2 * 60 * 60 * 1000,
  });
  try {
    addSource(temp.storage, 'src-a', 1, true);
    addSource(temp.storage, 'src-b', 1, true);
    scheduler.start();

    const aSubmit = scheduler.requestSingleSource('src-a');
    const bReq = scheduler.requestSingleSource('src-b');
    assert.equal(scheduler.getNextScheduledAt(), '2026-12-17T19:00:00.000Z');

    await clock.advanceTo('2026-12-17T19:00:00.000Z');
    const queuedFull = temp.storage.tasks
      .listUnfinishedTasks()
      .find((task) => task.status === 'queued');
    assert.ok(queuedFull);
    assert.equal(queuedFull.trigger, 'scheduled_full');
    assert.equal(queuedFull.scope.kind, 'full');
    assert.equal(scheduler.getNextScheduledAt(), '2026-12-18T19:00:00.000Z');

    const bView = scheduler.getRequestView(bReq.request.request.id)!;
    assert.equal(bView.mergedIntoFull, true);
    assert.equal(bView.request.mergedIntoTaskId, queuedFull.id);
    assert.equal(bView.displayLabel, MERGED_INTO_FULL_LABEL);
    assert.equal(bView.status, 'queued');

    // 手动全量并入同一排队全量任务，不改变自动计划。
    const manualFull = scheduler.requestFull();
    assert.equal(manualFull.deduplicated, true);
    assert.equal(manualFull.task?.task.id, queuedFull.id);
    assert.equal(scheduler.getNextScheduledAt(), '2026-12-18T19:00:00.000Z');
    assert.equal(temp.storage.tasks.listUnfinishedTasks().filter((t) => t.status === 'queued').length, 1);

    manual.runs[0]!.resolve(undefined);
    await flushAsync();
    assert.equal(manual.runs.length, 2);
    const runFull = manual.runs[1]!;
    assert.equal(runFull.context.task.id, queuedFull.id);
    assert.equal(runFull.context.task.trigger, 'scheduled_full');
    assert.equal(runFull.context.task.id !== aSubmit.task!.task.id, true);
    assert.deepEqual(snapshotPairs(runFull.context), [
      ['src-a', 1],
      ['src-b', 1],
    ]);
    runFull.resolve(undefined);
    await scheduler.waitForIdle();
    assert.equal(scheduler.getNextScheduledAt(), '2026-12-18T19:00:00.000Z');
  } finally {
    scheduler.stop();
    temp.dispose();
  }
});

test('状态可反复读取：等待、检测、完成；整轮截止为中断并拒绝迟到回包', async () => {
  const manual = new ManualExecutor();
  const temp = createTempStorage();
  const clock = new ManualClock(T0);
  const scheduler = new DetectionScheduler({
    storage: temp.storage,
    executor: manual.executor,
    clock,
    roundTimeoutMs: 1000,
    itemTimeoutMs: 100,
  });
  try {
    addSource(temp.storage, 'src-a', 1, true);
    scheduler.start();

    const submit = scheduler.requestSingleSource('src-a');
    const taskId = submit.task!.task.id;
    const run = manual.lastRun;
    assert.equal(run.context.itemTimeoutMs, 100);

    for (let read = 0; read < 3; read += 1) {
      const view = scheduler.getTaskView(taskId)!;
      assert.equal(view.task.status, 'running');
      assert.equal(view.statusLabel, TASK_STATUS_LABELS.running);
      assert.equal(view.interrupted, false);
      assert.equal(view.endReasonLabel, null);
      assert.equal(view.requests[0]?.status, 'running');
      assert.equal(view.requests[0]?.interrupted, false);
      const current = scheduler.getCurrentStatus();
      assert.equal(current.running?.task.id, taskId);
      assert.equal(temp.storage.publishing.getDistribution().status.runningTaskId, taskId);
    }

    await clock.advanceBy(500);
    assert.equal(scheduler.getTaskView(taskId)!.task.status, 'running');

    await clock.advanceBy(500);
    const timedOut = scheduler.getTaskView(taskId)!;
    assert.equal(timedOut.task.status, 'completed');
    assert.equal(timedOut.task.endReason, 'timeout');
    assert.equal(timedOut.statusLabel, TASK_STATUS_LABELS.completed);
    assert.equal(timedOut.interrupted, true);
    assert.equal(timedOut.endReasonLabel, TASK_END_REASON_LABELS.timeout);
    assert.equal(timedOut.task.finishedAt, new Date(Date.parse(T0) + 1000).toISOString());
    assert.equal(timedOut.requests[0]?.status, 'completed');
    assert.equal(timedOut.requests[0]?.interrupted, true);
    assert.equal(timedOut.requests[0]?.endReason, 'timeout');
    assert.equal(run.context.signal.aborted, true);
    assert.equal(run.context.isActive(), false);
    assert.equal(temp.storage.publishing.getDistribution().status.runningTaskId, null);

    // 迟到的回包与结果写入均被忽略或拒绝，不覆盖已中断状态。
    run.resolve({ endReason: 'normal' });
    await flushAsync();
    expectStorageError(
      () =>
        run.context.recordProbeResults({
          sourceId: 'src-a',
          listVersion: 1,
          records: [eligibleProbe('src-a', 1, 'node-1-0')],
        }),
      ['TASK_CLOSED'],
    );
    const afterLate = scheduler.getTaskView(taskId)!;
    assert.equal(afterLate.task.endReason, 'timeout');
    assert.equal(afterLate.task.finishedAt, timedOut.task.finishedAt);
  } finally {
    scheduler.stop();
    temp.dispose();
  }
});

test('单项超时归为未知且整轮正常结束，不误判为整轮截止', async () => {
  const temp = createTempStorage();
  const clock = new ManualClock(T0);
  let observedItemTimeout: number | null = null;
  const runs: ManualRun[] = [];
  const executor: TaskExecutor = {
    run: (context) =>
      new Promise<TaskExecutionResult>((resolvePromise) => {
        observedItemTimeout = context.itemTimeoutMs;
        runs.push({ context, resolve: (result = undefined) => resolvePromise(result), reject: () => {} });
        // 单项探测超过单项超时：归为暂时无法确认，整轮仍正常结束。
        clock.setTimeout(() => {
          context.recordProbeResults({
            sourceId: 'src-a',
            listVersion: 1,
            records: [
              {
                assessment: {
                  node: { sourceId: 'src-a', nodeKey: 'node-1-0', listVersion: 1 },
                  nodeName: '节点 1-0',
                  web: { kind: 'unknown', reason: 'timeout', observedAt: context.now() },
                  egress: { state: 'not_observed' },
                  latency: { state: 'not_observed' },
                  eligibility: { state: 'unconfirmed', reason: 'egress_unverifiable' },
                },
                observedAt: context.now(),
                nonSelectedReason: 'web_unknown',
              },
            ],
          });
          resolvePromise(undefined);
        }, (context.itemTimeoutMs ?? 0) + 1);
      }),
  };
  const scheduler = new DetectionScheduler({
    storage: temp.storage,
    executor,
    clock,
    roundTimeoutMs: 10_000,
    itemTimeoutMs: 100,
  });
  try {
    addSource(temp.storage, 'src-a', 1, true);
    scheduler.start();
    const submit = scheduler.requestSourceAdded('src-a');
    const taskId = submit.task!.task.id;
    assert.equal(observedItemTimeout, 100);

    await clock.advanceBy(101);
    await scheduler.waitForIdle();
    const view = scheduler.getTaskView(taskId)!;
    assert.equal(view.task.status, 'completed');
    assert.equal(view.task.endReason, 'normal');
    assert.equal(view.interrupted, false);
    assert.equal(view.endReasonLabel, TASK_END_REASON_LABELS.normal);
    assert.equal(view.task.finishedAt, new Date(Date.parse(T0) + 101).toISOString());
    const probes = temp.storage.tasks.getProbeRecords(taskId);
    assert.equal(probes.length, 1);
    assert.equal(probes[0]?.web?.kind, 'unknown');
    assert.equal(probes[0]?.web?.reason, 'timeout');
    assert.equal(probes[0]?.nonSelectedReason, 'web_unknown');
  } finally {
    scheduler.stop();
    temp.dispose();
  }
});

test('取消运行中任务、排队任务与等待请求；取消后继续队列并拒绝迟到结果', async () => {
  const manual = new ManualExecutor();
  const temp = createTempStorage();
  const clock = new ManualClock(T0);
  const scheduler = new DetectionScheduler({
    storage: temp.storage,
    executor: manual.executor,
    clock,
  });
  try {
    for (const id of ['src-a', 'src-b', 'src-c']) addSource(temp.storage, id, 1, true);
    scheduler.start();

    const aSubmit = scheduler.requestSingleSource('src-a');
    const aTaskId = aSubmit.task!.task.id;
    const runA = manual.lastRun;
    const bReq = scheduler.requestSingleSource('src-b');
    const cReq = scheduler.requestSingleSource('src-c');

    // 取消尚未执行的等待中单源请求：不影响其他排队请求。
    const cancelledC = scheduler.cancelRequest(cReq.request.request.id);
    assert.equal(cancelledC.status, 'completed');
    assert.equal(cancelledC.endReason, 'cancelled');
    assert.equal(cancelledC.interrupted, true);
    assert.equal(cancelledC.endReasonLabel, TASK_END_REASON_LABELS.cancelled);
    assert.equal(scheduler.getCurrentStatus().queuedRequests.length, 1);

    // 全量排队覆盖 B；取消排队全量任务后，其并入请求一并结束为取消。
    const fullSubmit = scheduler.requestFull();
    const fullTaskId = fullSubmit.task!.task.id;
    assert.equal(scheduler.getRequestView(bReq.request.request.id)!.request.mergedIntoTaskId, fullTaskId);
    const cancelledFull = scheduler.cancelTask(fullTaskId);
    assert.equal(cancelledFull.task.status, 'completed');
    assert.equal(cancelledFull.task.endReason, 'cancelled');
    assert.equal(cancelledFull.interrupted, true);
    assert.equal(cancelledFull.endReasonLabel, TASK_END_REASON_LABELS.cancelled);
    assert.equal(cancelledFull.requests.length, 2);
    assert.equal(cancelledFull.requests.every((item) => item.interrupted), true);
    const bAfterCancel = scheduler.getRequestView(bReq.request.request.id)!;
    assert.equal(bAfterCancel.status, 'completed');
    assert.equal(bAfterCancel.endReason, 'cancelled');
    assert.equal(bAfterCancel.interrupted, true);

    // 重新排队 B 并取消运行中的 A：A 记取消，B 自动开始执行。
    const bAgain = scheduler.requestSingleSource('src-b');
    assert.equal(bAgain.task, null);
    const cancelledA = scheduler.cancelTask(aTaskId);
    assert.equal(cancelledA.task.status, 'completed');
    assert.equal(cancelledA.task.endReason, 'cancelled');
    assert.equal(cancelledA.interrupted, true);
    assert.equal(runA.context.signal.aborted, true);
    await flushAsync();
    assert.equal(manual.runs.length, 2);
    const runB = manual.runs[1]!;
    assert.deepEqual(runB.context.task.scope, { kind: 'sources', sourceIds: ['src-b'] });
    const bRequestView = scheduler.getRequestView(bAgain.request.request.id)!;
    assert.equal(bRequestView.status, 'running');
    assert.equal(bRequestView.taskId, runB.context.task.id);

    // 迟到回包与结果写入不能复活已取消任务。
    runA.resolve({ endReason: 'normal' });
    await flushAsync();
    expectStorageError(
      () =>
        runA.context.recordProbeResults({
          sourceId: 'src-a',
          listVersion: 1,
          records: [eligibleProbe('src-a', 1, 'node-1-0')],
        }),
      ['TASK_CLOSED'],
    );
    assert.equal(scheduler.getTaskView(aTaskId)!.task.endReason, 'cancelled');

    runB.resolve(undefined);
    await scheduler.waitForIdle();
    assert.equal(scheduler.getTaskView(runB.context.task.id)!.task.endReason, 'normal');
    expectStorageError(() => scheduler.cancelTask(aTaskId), ['STATE_CONFLICT']);
  } finally {
    scheduler.stop();
    temp.dispose();
  }
});

test('拒绝过期版本结果与已结束任务的迟到写入', async () => {
  const manual = new ManualExecutor();
  const temp = createTempStorage();
  const clock = new ManualClock(T0);
  const scheduler = new DetectionScheduler({
    storage: temp.storage,
    executor: manual.executor,
    clock,
  });
  try {
    addSource(temp.storage, 'src-a', 1, true);
    scheduler.start();
    const submit = scheduler.requestSingleSource('src-a');
    const taskId = submit.task!.task.id;
    const run = manual.lastRun;
    assert.deepEqual(snapshotPairs(run.context), [['src-a', 1]]);

    const accepted = run.context.recordProbeResults({
      sourceId: 'src-a',
      listVersion: 1,
      records: [eligibleProbe('src-a', 1, 'node-1-0', { nodeName: '节点一' })],
    });
    assert.deepEqual(accepted, { probeCount: 1, candidateCount: 1 });

    // 任务运行期间来源清单升级到新版本：旧版本结果与不在启动快照中的新版本结果均被拒收。
    bumpVersion(temp.storage, 'src-a', 2);
    expectStorageError(
      () =>
        run.context.recordProbeResults({
          sourceId: 'src-a',
          listVersion: 1,
          records: [eligibleProbe('src-a', 1, 'node-1-1')],
        }),
      ['VERSION_CONFLICT', 'STATE_CONFLICT'],
    );
    expectStorageError(
      () =>
        run.context.recordProbeResults({
          sourceId: 'src-a',
          listVersion: 2,
          records: [eligibleProbe('src-a', 2, 'node-2-0')],
        }),
      ['STATE_CONFLICT', 'VERSION_CONFLICT'],
    );
    assert.equal(temp.storage.tasks.getProbeRecords(taskId).length, 1);

    run.resolve(undefined);
    await scheduler.waitForIdle();
    assert.equal(scheduler.getTaskView(taskId)!.task.endReason, 'normal');

    // 任务完成后迟到的旧版本写入被拒收，不污染已保存的探测记录。
    expectStorageError(
      () =>
        run.context.recordProbeResults({
          sourceId: 'src-a',
          listVersion: 1,
          records: [eligibleProbe('src-a', 1, 'node-1-1')],
        }),
      ['TASK_CLOSED'],
    );
    assert.equal(temp.storage.tasks.getProbeRecords(taskId).length, 1);
    assert.equal(temp.storage.sources.getSource('src-a')?.listVersion, 2);
  } finally {
    scheduler.stop();
    temp.dispose();
  }
});

test('启动时读取最新启用来源与版本；重启恢复未完成任务为中断并保留等待请求', async () => {
  const temp = createTempStorage();
  try {
    const clock = new ManualClock(T0);
    const manual = new ManualExecutor();
    const scheduler = new DetectionScheduler({
      storage: temp.storage,
      executor: manual.executor,
      clock,
    });
    addSource(temp.storage, 'src-a', 1, true);
    addSource(temp.storage, 'src-b', 1, true);
    addSource(temp.storage, 'src-c', 1, false);

    // 调度器尚未启动时排队全量任务；启动前来源启用状态和版本变化，启动时按最新读取。
    const queuedFull = scheduler.requestFull();
    assert.equal(queuedFull.task!.task.status, 'queued');
    bumpVersion(temp.storage, 'src-a', 2);
    temp.storage.sources.setSourceEnabled({ sourceId: 'src-b', enabled: false });
    temp.storage.sources.setSourceEnabled({ sourceId: 'src-c', enabled: true });
    addSource(temp.storage, 'src-d', 0, true);

    scheduler.start();
    const run = manual.lastRun;
    assert.equal(run.context.task.id, queuedFull.task!.task.id);
    assert.deepEqual(snapshotPairs(run.context), [
      ['src-a', 2],
      ['src-c', 1],
      ['src-d', 0],
    ]);
    run.resolve(undefined);
    await scheduler.waitForIdle();
    scheduler.stop();
  } finally {
    temp.dispose();
  }

  // 重启场景：旧调度器在同一存储上中断后重新打开存储与调度器。
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-scheduler-restart-'));
  const dataDir = path.join(root, 'data');
  let storage = openStorage(dataDir);
  try {
    addSource(storage, 'src-a', 1, true);
    addSource(storage, 'src-b', 1, true);
    const clock1 = new ManualClock(T0);
    const manual1 = new ManualExecutor();
    const scheduler1 = new DetectionScheduler({
      storage,
      executor: manual1.executor,
      clock: clock1,
    });
    scheduler1.start();
    const aSubmit = scheduler1.requestSingleSource('src-a');
    const aTaskId = aSubmit.task!.task.id;
    const bSubmit = scheduler1.requestSingleSource('src-b');
    assert.equal(bSubmit.task, null);
    const bRequestId = bSubmit.request.request.id;
    assert.equal(scheduler1.getCurrentStatus().queuedRequests.length, 1);
    scheduler1.stop(); // 模拟进程退出：运行中任务保留为 running，等待请求保留。
    storage.close();

    storage = openStorage(dataDir);
    const clock2 = new ManualClock('2026-12-17T18:05:00.000Z');
    const manual2 = new ManualExecutor();
    const scheduler2 = new DetectionScheduler({
      storage,
      executor: manual2.executor,
      clock: clock2,
    });
    scheduler2.start();

    const recovered = scheduler2.getTaskView(aTaskId)!;
    assert.equal(recovered.task.status, 'completed');
    assert.equal(recovered.task.endReason, 'engine_exit');
    assert.equal(recovered.interrupted, true);
    assert.equal(recovered.endReasonLabel, TASK_END_REASON_LABELS.engine_exit);
    assert.equal(recovered.task.finishedAt, '2026-12-17T18:05:00.000Z');
    assert.equal(recovered.requests[0]?.interrupted, true);
    assert.equal(recovered.requests[0]?.endReasonLabel, TASK_END_REASON_LABELS.engine_exit);

    // 等待中的 B 请求在重启后继续执行。
    assert.equal(manual2.runs.length, 1);
    const runB = manual2.runs[0]!;
    assert.deepEqual(runB.context.task.scope, { kind: 'sources', sourceIds: ['src-b'] });
    assert.equal(runB.context.task.id !== aTaskId, true);
    const bViewWhileRunning = scheduler2.getRequestView(bRequestId)!;
    assert.equal(bViewWhileRunning.status, 'running');
    assert.equal(bViewWhileRunning.taskId, runB.context.task.id);

    runB.resolve(undefined);
    await scheduler2.waitForIdle();
    const bDone = scheduler2.getRequestView(bRequestId)!;
    assert.equal(bDone.status, 'completed');
    assert.equal(bDone.endReason, 'normal');
    assert.equal(bDone.interrupted, false);
    scheduler2.stop();
  } finally {
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('执行器异常退出记为内核异常中断并继续处理后续队列', async () => {
  const temp = createTempStorage();
  const clock = new ManualClock(T0);
  let calls = 0;
  const executor: TaskExecutor = {
    run: async () => {
      calls += 1;
      if (calls === 1) return { endReason: 'engine_exit' };
      return { endReason: 'normal' };
    },
  };
  const scheduler = new DetectionScheduler({ storage: temp.storage, executor, clock });
  try {
    addSource(temp.storage, 'src-a', 1, true);
    addSource(temp.storage, 'src-b', 1, true);
    scheduler.start();
    const aSubmit = scheduler.requestSingleSource('src-a');
    const bSubmit = scheduler.requestSingleSource('src-b');
    await scheduler.waitForIdle();
    assert.equal(calls, 2);
    const aView = scheduler.getTaskView(aSubmit.task!.task.id)!;
    assert.equal(aView.task.endReason, 'engine_exit');
    assert.equal(aView.interrupted, true);
    assert.equal(aView.endReasonLabel, TASK_END_REASON_LABELS.engine_exit);
    const bDone = scheduler.getRequestView(bSubmit.request.request.id)!;
    assert.equal(bDone.status, 'completed');
    assert.equal(bDone.endReason, 'normal');
    assert.equal(bDone.taskId !== aSubmit.task!.task.id, true);
  } finally {
    scheduler.stop();
    temp.dispose();
  }
});

test('PH12 来源检测请求处理器提交单源任务并沿用请求时间', async () => {
  const manual = new ManualExecutor();
  const temp = createTempStorage();
  const clock = new ManualClock(T0);
  const scheduler = new DetectionScheduler({
    storage: temp.storage,
    executor: manual.executor,
    clock,
  });
  try {
    addSource(temp.storage, 'src-a', 1, true);
    scheduler.start();
    const handler = createSourceDetectionHandler(scheduler);
    const requestedAt = '2026-12-17T18:00:30.000Z';
    const request: SourceDetectionRequest = {
      sourceId: 'src-a',
      trigger: 'manual_single',
      scope: { kind: 'sources', sourceIds: ['src-a'] },
      reason: 'source_added',
      listVersion: 1,
      nodeCount: 1,
      useCachedListAsIs: true,
      requestedAt,
    };
    const result = handler(request);
    assert.equal(result.deduplicated, false);
    assert.equal(result.task?.task.trigger, 'manual_single');
    assert.equal(result.task?.task.requestedAt, requestedAt);
    assert.deepEqual(result.task?.task.scope, { kind: 'sources', sourceIds: ['src-a'] });
    const run = manual.lastRun;
    assert.deepEqual(snapshotPairs(run.context), [['src-a', 1]]);
    run.resolve(undefined);
    await scheduler.waitForIdle();
    assert.equal(scheduler.getTaskView(result.task!.task.id)!.task.endReason, 'normal');
    expectStorageError(
      () =>
        handler({
          ...request,
          scope: { kind: 'sources', sourceIds: ['src-a', 'src-b'] },
        }),
      ['VALIDATION_ERROR'],
    );
  } finally {
    scheduler.stop();
    temp.dispose();
  }
});

test('取消运行任务时执行器抛出错误仍保持取消结论', async () => {
  const temp = createTempStorage();
  const clock = new ManualClock(T0);
  let rejectRun: ((error: Error) => void) | null = null;
  const executor: TaskExecutor = {
    run: () =>
      new Promise<TaskExecutionResult>((_resolve, reject) => {
        rejectRun = reject;
      }),
  };
  const scheduler = new DetectionScheduler({ storage: temp.storage, executor, clock });
  try {
    addSource(temp.storage, 'src-a', 1, true);
    scheduler.start();
    const submit = scheduler.requestSingleSource('src-a');
    const taskId = submit.task!.task.id;
    scheduler.cancelTask(taskId);
    rejectRun!(new Error('模拟执行器中止异常'));
    await flushAsync();
    const view = scheduler.getTaskView(taskId)!;
    assert.equal(view.task.endReason, 'cancelled');
    assert.equal(view.interrupted, true);
    assert.equal(view.endReasonLabel, TASK_END_REASON_LABELS.cancelled);
  } finally {
    scheduler.stop();
    temp.dispose();
  }
});
