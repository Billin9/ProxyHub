import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import {
  MERGED_INTO_FULL_LABEL,
  TASK_END_REASON_LABELS,
  TASK_STATUS_LABELS,
  type ApiFailure,
  type ApiSuccess,
  type TaskCurrentStatus,
  type TaskListData,
  type TaskRequestStatusView,
  type TaskStatusView,
  type TaskSubmitResult,
} from '@proxyhub/contracts';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth/index.ts';
import type { ServerConfig } from '../src/config.ts';
import {
  ManualClock,
  type TaskExecutionResult,
  type TaskExecutor,
  type TaskExecutorContext,
} from '../src/scheduling/index.ts';
import type { ProxyHubStorage } from '../src/storage/index.ts';
import { sampleNodes } from './storage-test-helpers.ts';

const T0 = '2026-12-17T18:00:00.000Z';
const AUTH_ORIGIN = 'https://proxyhub.example.test';
const PASSWORD = 'scheduler-test-password-1';

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

interface ManualRun {
  context: TaskExecutorContext;
  resolve(result?: TaskExecutionResult): void;
}

class ManualExecutor {
  readonly runs: ManualRun[] = [];

  readonly executor: TaskExecutor = {
    run: (context) =>
      new Promise<TaskExecutionResult>((resolvePromise) => {
        this.runs.push({
          context,
          resolve: (result = undefined) => resolvePromise(result),
        });
      }),
  };

  get lastRun(): ManualRun {
    const run = this.runs[this.runs.length - 1];
    if (!run) throw new Error('执行器尚未被调用');
    return run;
  }
}

function addSource(storage: ProxyHubStorage, id: string, enabled = true): void {
  storage.sources.createSource({
    id,
    name: `来源 ${id}`,
    url: `https://${id}.example.com/sub`,
    enabled: true,
    createdAt: T0,
  });
  storage.sources.replaceSourceList({
    sourceId: id,
    expectedListVersion: 0,
    fetchedAt: T0,
    storedAt: T0,
    nodes: sampleNodes(1, 1),
  });
  if (!enabled) {
    storage.sources.setSourceEnabled({ sourceId: id, enabled: false, updatedAt: T0 });
  }
}

interface TestContext {
  root: string;
  app: FastifyInstance;
  clock: ManualClock;
  manual: ManualExecutor;
  cookie: string;
}

async function createTestApp(): Promise<TestContext> {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-scheduler-api-'));
  const dataDir = path.join(root, 'data');
  const webDir = path.join(root, 'web');
  mkdirSync(webDir, { recursive: true });
  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    webDir,
    publicBaseUrl: AUTH_ORIGIN,
  };
  const clock = new ManualClock(T0);
  const manual = new ManualExecutor();
  const app = await buildApp({
    config,
    auth: { now: () => Date.parse(T0) },
    scheduler: {
      executor: manual.executor,
      clock,
      roundTimeoutMs: 5000,
      itemTimeoutMs: 250,
    },
  });
  const passwordHash = await hashPassword(PASSWORD);
  app.storage.auth.setAdminCredential({ passwordHash, updatedAt: T0 });
  const login = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: { origin: AUTH_ORIGIN },
    payload: { password: PASSWORD, remember: false },
  });
  assert.equal(login.statusCode, 200, login.body);
  const rawCookie = login.headers['set-cookie'];
  const cookieHeader = Array.isArray(rawCookie) ? rawCookie[0] : rawCookie;
  assert.equal(typeof cookieHeader, 'string');
  const cookie = (cookieHeader as string).split(';')[0] ?? '';
  return { root, app, clock, manual, cookie };
}

function authGet(context: TestContext, url: string): Promise<LightMyRequestResponse> {
  return context.app.inject({
    method: 'GET',
    url,
    headers: { cookie: context.cookie },
  });
}

function authPost(
  context: TestContext,
  url: string,
  options: { requestId?: string; payload?: Record<string, unknown> } = {},
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {
    cookie: context.cookie,
    origin: AUTH_ORIGIN,
  };
  if (options.requestId !== undefined) headers['idempotency-key'] = options.requestId;
  return context.app.inject({
    method: 'POST',
    url,
    headers,
    ...(options.payload === undefined ? {} : { payload: options.payload }),
  });
}

async function disposeTestApp(context: TestContext): Promise<void> {
  await context.app.close();
  rmSync(context.root, { recursive: true, force: true });
}

test('任务接口：手动全量与单源提交、重复去重、全量合并、状态读取与取消', async () => {
  const context = await createTestApp();
  try {
    const { app, manual } = context;
    addSource(app.storage, 'src-a');
    addSource(app.storage, 'src-b');
    addSource(app.storage, 'src-disabled', false);

    const initial = await authGet(context, '/api/tasks/current');
    assert.equal(initial.statusCode, 200);
    assert.deepEqual((initial.json() as ApiSuccess<TaskCurrentStatus>).data, {
      running: null,
      queuedRequests: [],
    });

    // 单源立即更新提交
    const requestId = randomUUID();
    const submitted = await authPost(context, '/api/tasks', {
      requestId,
      payload: { scope: { kind: 'sources', sourceIds: ['src-a'] } },
    });
    assert.equal(submitted.statusCode, 202);
    assert.equal(submitted.headers['cache-control'], 'no-store');
    const submittedBody = submitted.json() as ApiSuccess<TaskSubmitResult>;
    assert.equal(submittedBody.requestId, requestId);
    assert.equal(submitted.headers['x-request-id'], requestId);
    assert.equal(submittedBody.data.request.request.id, requestId);
    assert.equal(submittedBody.data.request.status, 'running');
    assert.equal(submittedBody.data.request.displayLabel, TASK_STATUS_LABELS.running);
    assert.equal(submittedBody.data.deduplicated, false);
    assert.equal(submittedBody.data.task?.task.status, 'running');
    assert.equal(submittedBody.data.task?.task.trigger, 'manual_single');
    const taskId = submittedBody.data.task!.task.id;
    const runA = manual.lastRun;
    assert.equal(runA.context.task.id, taskId);
    assert.equal(runA.context.itemTimeoutMs, 250);

    // 可反复读取当前状态与指定任务/请求
    const current = await authGet(context, '/api/tasks/current');
    assert.equal(current.statusCode, 200);
    const currentData = (current.json() as ApiSuccess<TaskCurrentStatus>).data;
    assert.equal(currentData.running?.task.id, taskId);
    assert.equal(currentData.running?.statusLabel, TASK_STATUS_LABELS.running);
    assert.equal(currentData.queuedRequests.length, 0);

    const taskResponse = await authGet(context, `/api/tasks/${taskId}`);
    assert.equal(taskResponse.statusCode, 200);
    assert.equal((taskResponse.json() as ApiSuccess<TaskStatusView>).data.task.id, taskId);

    const requestResponse = await authGet(context, `/api/tasks/requests/${requestId}`);
    assert.equal(requestResponse.statusCode, 200);
    const requestView = (requestResponse.json() as ApiSuccess<TaskRequestStatusView>).data;
    assert.equal(requestView.status, 'running');
    assert.equal(requestView.taskId, taskId);
    assert.equal(requestView.mergedIntoFull, false);

    // 同源同版本重复提交：去重，不增加执行轮次。
    const duplicate = await authPost(context, '/api/tasks', {
      requestId: randomUUID(),
      payload: { scope: { kind: 'sources', sourceIds: ['src-a'] } },
    });
    assert.equal(duplicate.statusCode, 202);
    const duplicateBody = duplicate.json() as ApiSuccess<TaskSubmitResult>;
    assert.equal(duplicateBody.data.deduplicated, true);
    assert.equal(duplicateBody.data.task?.task.id, taskId);
    assert.equal(manual.runs.length, 1);

    // A 运行期间提交 B（排队）与全量（覆盖 B 并显示已并入全量检测）。
    const bRequestId = randomUUID();
    const bSubmit = await authPost(context, '/api/tasks', {
      requestId: bRequestId,
      payload: { scope: { kind: 'sources', sourceIds: ['src-b'] } },
    });
    assert.equal(bSubmit.statusCode, 202);
    const bBody = bSubmit.json() as ApiSuccess<TaskSubmitResult>;
    assert.equal(bBody.data.task, null);
    assert.equal(bBody.data.request.status, 'queued');
    assert.equal(bBody.data.request.displayLabel, TASK_STATUS_LABELS.queued);

    const fullRequestId = randomUUID();
    const fullSubmit = await authPost(context, '/api/tasks', {
      requestId: fullRequestId,
      payload: { scope: { kind: 'full' } },
    });
    assert.equal(fullSubmit.statusCode, 202);
    const fullBody = fullSubmit.json() as ApiSuccess<TaskSubmitResult>;
    assert.equal(fullBody.data.request.request.trigger, 'manual_full');
    assert.equal(fullBody.data.task?.task.status, 'queued');
    const fullTaskId = fullBody.data.task!.task.id;

    const bViewResponse = await authGet(context, `/api/tasks/requests/${bRequestId}`);
    const bView = (bViewResponse.json() as ApiSuccess<TaskRequestStatusView>).data;
    assert.equal(bView.mergedIntoFull, true);
    assert.equal(bView.request.mergedIntoTaskId, fullTaskId);
    assert.equal(bView.displayLabel, MERGED_INTO_FULL_LABEL);
    assert.equal(bView.status, 'queued');

    const currentWithQueue = await authGet(context, '/api/tasks/current');
    const currentWithQueueData = (currentWithQueue.json() as ApiSuccess<TaskCurrentStatus>).data;
    assert.equal(currentWithQueueData.running?.task.id, taskId);
    assert.equal(currentWithQueueData.queuedRequests.length, 2);
    assert.equal(
      currentWithQueueData.queuedRequests.some(
        (item) => item.request.id === bRequestId && item.displayLabel === MERGED_INTO_FULL_LABEL,
      ),
      true,
    );

    // 再次提交全量：合并到同一排队全量任务。
    const fullAgain = await authPost(context, '/api/tasks', {
      requestId: randomUUID(),
      payload: { scope: { kind: 'full' } },
    });
    assert.equal(fullAgain.statusCode, 202);
    const fullAgainBody = fullAgain.json() as ApiSuccess<TaskSubmitResult>;
    assert.equal(fullAgainBody.data.deduplicated, true);
    assert.equal(fullAgainBody.data.task?.task.id, fullTaskId);

    // 取消排队中的全量任务：任务与并入请求均显示中断/取消。
    const cancelFull = await authPost(context, `/api/tasks/${fullTaskId}/cancel`);
    assert.equal(cancelFull.statusCode, 200);
    const cancelledFull = (cancelFull.json() as ApiSuccess<TaskStatusView>).data;
    assert.equal(cancelledFull.task.status, 'completed');
    assert.equal(cancelledFull.task.endReason, 'cancelled');
    assert.equal(cancelledFull.interrupted, true);
    assert.equal(cancelledFull.endReasonLabel, TASK_END_REASON_LABELS.cancelled);
    const bAfterCancel = (
      (await authGet(context, `/api/tasks/requests/${bRequestId}`)).json() as ApiSuccess<TaskRequestStatusView>
    ).data;
    assert.equal(bAfterCancel.status, 'completed');
    assert.equal(bAfterCancel.endReason, 'cancelled');
    assert.equal(bAfterCancel.interrupted, true);

    // 取消已完成任务被拒绝。
    const cancelCompleted = await authPost(context, `/api/tasks/${fullTaskId}/cancel`);
    assert.equal(cancelCompleted.statusCode, 409);
    assert.equal((cancelCompleted.json() as ApiFailure).error.code, 'INVALID_REQUEST');

    // A 正常完成；队列中已无待执行任务。
    runA.resolve(undefined);
    await flushAsync();
    await app.scheduler.waitForIdle();
    const doneA = await authGet(context, `/api/tasks/${taskId}`);
    const doneAView = (doneA.json() as ApiSuccess<TaskStatusView>).data;
    assert.equal(doneAView.task.status, 'completed');
    assert.equal(doneAView.task.endReason, 'normal');
    assert.equal(doneAView.statusLabel, TASK_STATUS_LABELS.completed);
    assert.equal(doneAView.interrupted, false);

    const idle = await authGet(context, '/api/tasks/current');
    assert.deepEqual((idle.json() as ApiSuccess<TaskCurrentStatus>).data, {
      running: null,
      queuedRequests: [],
    });

    // 手动全量（首页重新检测）提交与完成
    const manualFull = await authPost(context, '/api/tasks', {
      requestId: randomUUID(),
      payload: { scope: { kind: 'full' } },
    });
    assert.equal(manualFull.statusCode, 202);
    const manualFullBody = (manualFull.json() as ApiSuccess<TaskSubmitResult>).data;
    assert.equal(manualFullBody.task?.task.trigger, 'manual_full');
    assert.deepEqual(manualFullBody.task?.task.sourceSnapshots, [
      { sourceId: 'src-a', listVersion: 1, enabled: true },
      { sourceId: 'src-b', listVersion: 1, enabled: true },
    ]);
    manual.lastRun.resolve(undefined);
    await flushAsync();
    await app.scheduler.waitForIdle();

    const list = await authGet(context, '/api/tasks');
    assert.equal(list.statusCode, 200);
    const listData = (list.json() as ApiSuccess<TaskListData>).data;
    assert.equal(listData.running, null);
    assert.equal(listData.tasks.length, 3);
    assert.equal(listData.tasks.some((item) => item.task.id === taskId), true);

    // 请求校验与错误映射
    const multiSource = await authPost(context, '/api/tasks', {
      payload: { scope: { kind: 'sources', sourceIds: ['src-a', 'src-b'] } },
    });
    assert.equal(multiSource.statusCode, 400);
    assert.equal((multiSource.json() as ApiFailure).error.code, 'INVALID_REQUEST');

    const invalidBody = await authPost(context, '/api/tasks', { payload: {} });
    assert.equal(invalidBody.statusCode, 400);
    assert.equal((invalidBody.json() as ApiFailure).error.code, 'INVALID_REQUEST');

    const missingSource = await authPost(context, '/api/tasks', {
      payload: { scope: { kind: 'sources', sourceIds: ['src-missing'] } },
    });
    assert.equal(missingSource.statusCode, 404);
    assert.equal((missingSource.json() as ApiFailure).error.code, 'NOT_FOUND');

    const disabledSource = await authPost(context, '/api/tasks', {
      payload: { scope: { kind: 'sources', sourceIds: ['src-disabled'] } },
    });
    assert.equal(disabledSource.statusCode, 409);
    assert.equal((disabledSource.json() as ApiFailure).error.code, 'INVALID_REQUEST');

    const missingTask = await authGet(context, `/api/tasks/${randomUUID()}`);
    assert.equal(missingTask.statusCode, 404);
    assert.equal((missingTask.json() as ApiFailure).error.code, 'NOT_FOUND');

    const missingRequest = await authGet(context, `/api/tasks/requests/${randomUUID()}`);
    assert.equal(missingRequest.statusCode, 404);
    assert.equal((missingRequest.json() as ApiFailure).error.code, 'NOT_FOUND');

    const invalidRequestId = await authPost(context, '/api/tasks', {
      requestId: 'not-a-uuid',
      payload: { scope: { kind: 'full' } },
    });
    assert.equal(invalidRequestId.statusCode, 400);
    assert.equal((invalidRequestId.json() as ApiFailure).error.code, 'INVALID_REQUEST_ID');
  } finally {
    await disposeTestApp(context);
  }
});

test('任务接口受 PH13 管理会话与写入来源校验保护', async () => {
  const context = await createTestApp();
  try {
    const { app } = context;
    addSource(app.storage, 'src-a');

    const anonymousRead = await app.inject({ method: 'GET', url: '/api/tasks/current' });
    assert.equal(anonymousRead.statusCode, 401);
    assert.equal((anonymousRead.json() as ApiFailure).error.code, 'UNAUTHORIZED');

    const anonymousSubmit = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { origin: AUTH_ORIGIN },
      payload: { scope: { kind: 'full' } },
    });
    assert.equal(anonymousSubmit.statusCode, 401);
    assert.equal((anonymousSubmit.json() as ApiFailure).error.code, 'UNAUTHORIZED');

    const missingOrigin = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie: context.cookie },
      payload: { scope: { kind: 'full' } },
    });
    assert.equal(missingOrigin.statusCode, 403);
    assert.equal((missingOrigin.json() as ApiFailure).error.code, 'CSRF_REJECTED');

    const crossSite = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: {
        cookie: context.cookie,
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
      },
      payload: { scope: { kind: 'full' } },
    });
    assert.equal(crossSite.statusCode, 403);
    assert.equal((crossSite.json() as ApiFailure).error.code, 'CSRF_REJECTED');

    const crossSiteCancel = await app.inject({
      method: 'POST',
      url: `/api/tasks/${randomUUID()}/cancel`,
      headers: { cookie: context.cookie, origin: 'https://evil.example' },
    });
    assert.equal(crossSiteCancel.statusCode, 403);
    assert.equal((crossSiteCancel.json() as ApiFailure).error.code, 'CSRF_REJECTED');

    assert.equal(app.storage.tasks.listTasks().length, 0);

    const authorized = await authPost(context, '/api/tasks', {
      requestId: randomUUID(),
      payload: { scope: { kind: 'sources', sourceIds: ['src-a'] } },
    });
    assert.equal(authorized.statusCode, 202);
    assert.equal(context.manual.runs.length, 1);
    context.manual.lastRun.resolve(undefined);
    await flushAsync();
    await app.scheduler.waitForIdle();
  } finally {
    await disposeTestApp(context);
  }
});

test('任务接口：整轮截止后状态为中断，迟到回包不会改变读取结果', async () => {
  const context = await createTestApp();
  try {
    const { app, clock, manual } = context;
    addSource(app.storage, 'src-a');
    const submitted = await authPost(context, '/api/tasks', {
      requestId: randomUUID(),
      payload: { scope: { kind: 'full' } },
    });
    assert.equal(submitted.statusCode, 202);
    const taskId = (submitted.json() as ApiSuccess<TaskSubmitResult>).data.task!.task.id;
    const run = manual.lastRun;

    await clock.advanceBy(5000);
    const timedOut = await authGet(context, `/api/tasks/${taskId}`);
    const timedOutView = (timedOut.json() as ApiSuccess<TaskStatusView>).data;
    assert.equal(timedOutView.task.status, 'completed');
    assert.equal(timedOutView.task.endReason, 'timeout');
    assert.equal(timedOutView.interrupted, true);
    assert.equal(timedOutView.endReasonLabel, TASK_END_REASON_LABELS.timeout);
    assert.equal(timedOutView.task.finishedAt, new Date(Date.parse(T0) + 5000).toISOString());

    run.resolve({ endReason: 'normal' });
    await flushAsync();
    const afterLate = await authGet(context, `/api/tasks/${taskId}`);
    assert.equal(
      (afterLate.json() as ApiSuccess<TaskStatusView>).data.task.endReason,
      'timeout',
    );
  } finally {
    await disposeTestApp(context);
  }
});
