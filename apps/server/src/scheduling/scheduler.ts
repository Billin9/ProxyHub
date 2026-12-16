import { randomUUID } from 'node:crypto';
import {
  MERGED_INTO_FULL_LABEL,
  TASK_END_REASON_LABELS,
  TASK_STATUS_LABELS,
  isRequestId,
  type DetectionTask,
  type DetectionTrigger,
  type RequestId,
  type SourceId,
  type SourceSnapshot,
  type TaskCurrentStatus,
  type TaskEndReason,
  type TaskListData,
  type TaskRequest,
  type TaskRequestStatusView,
  type TaskStatus,
  type TaskStatusView,
  type TaskSubmitResult,
} from '@proxyhub/contracts';
import {
  StorageError,
  type ProxyHubStorage,
  type RecordProbeResultsInput,
  type RecordProbeResultsResult,
  type TaskRequestRecord,
} from '../storage/index.ts';
import { RealClock, type SchedulerClock } from './clock.ts';
import {
  DEFAULT_ITEM_TIMEOUT_MS,
  DEFAULT_ROUND_TIMEOUT_MS,
  nextDailyRunAt,
  normalizeDailySchedule,
  type DailyScheduleConfig,
} from './schedule.ts';
import type {
  FullRequestOptions,
  RequestSubmitOptions,
  SchedulerOptions,
  SingleSourceRequestOptions,
  TaskExecutor,
  TaskExecutorContext,
  TaskExecutionResult,
  TaskPreparationInput,
} from './types.ts';

function positiveTimeout(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (typeof result !== 'number' || !Number.isFinite(result) || result <= 0) {
    throw new RangeError(`${label}必须为正的有限毫秒数`);
  }
  return result;
}

interface ExistingOutcome {
  kind: 'existing';
  record: TaskRequestRecord;
}

interface CreatedFullOutcome {
  kind: 'created-full';
  record: TaskRequestRecord;
}

interface MergedIntoFullOutcome {
  kind: 'merged-into-full';
  record: TaskRequestRecord;
}

interface CreatedPendingOutcome {
  kind: 'created-pending';
  record: TaskRequestRecord;
}

type SubmitOutcome =
  | ExistingOutcome
  | CreatedFullOutcome
  | MergedIntoFullOutcome
  | CreatedPendingOutcome;

/**
 * 检测任务调度器：协调每日 03:00（UTC+8）、手动全量与单源立即更新，保证同一时刻仅运行一轮。
 * 可注入虚拟时钟与模拟执行器；状态与请求均持久化，可反复读取。
 */
export class DetectionScheduler {
  private readonly storage: ProxyHubStorage;
  private readonly executor: TaskExecutor;
  private readonly clock: SchedulerClock;
  private readonly roundTimeoutMs: number;
  private readonly itemTimeoutMs: number;
  private readonly schedule: DailyScheduleConfig;
  private readonly onTaskFinished: ((taskId: string) => void) | undefined;
  private readonly prepareTask: ((input: TaskPreparationInput) => void | Promise<void>) | undefined;

  private started = false;
  private stopped = false;
  private dispatching = false;
  private preparingTaskId: string | null = null;
  private readonly preparedTaskIds = new Set<string>();
  /** 来源操作已完成拉取的来源版本键（sourceId + listVersion），对应任务启动前无需再次刷新。 */
  private readonly skipPreparationKeys = new Set<string>();

  private runningTaskId: string | null = null;
  private runningController: AbortController | null = null;
  private deadlineTimer: unknown = null;
  private activeRun: Promise<void> | null = null;
  private activeRunTaskId: string | null = null;

  private scheduleTimer: unknown = null;
  private nextScheduledMs: number | null = null;

  constructor(options: SchedulerOptions) {
    if (!options || !options.storage) throw new TypeError('调度器需要存储实例');
    if (!options || !options.executor || typeof options.executor.run !== 'function') {
      throw new TypeError('调度器需要执行器');
    }
    this.storage = options.storage;
    this.executor = options.executor;
    this.clock = options.clock ?? new RealClock();
    this.roundTimeoutMs = positiveTimeout(
      options.roundTimeoutMs,
      DEFAULT_ROUND_TIMEOUT_MS,
      '整轮截止时间',
    );
    this.itemTimeoutMs = positiveTimeout(
      options.itemTimeoutMs,
      DEFAULT_ITEM_TIMEOUT_MS,
      '单项超时',
    );
    this.schedule = normalizeDailySchedule(options.schedule);
    this.onTaskFinished = options.onTaskFinished;
    this.prepareTask = options.prepareTask;
  }

  /** 启动调度：恢复未完成任务、安排每日计划并派发已有等待队列。幂等。 */
  start(): void {
    if (this.started) return;
    this.stopped = false;
    this.recoverUnfinished();
    this.started = true;
    this.scheduleNextDaily();
    this.dispatch();
  }

  /**
   * 停止调度并清理定时器与进行中的执行信号（模拟进程退出）。
   * 未完成任务保留在存储中，下次 start() 时按 engine_exit 中断处理。
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.started = false;
    if (this.scheduleTimer !== null) {
      this.clock.clearTimeout(this.scheduleTimer);
      this.scheduleTimer = null;
    }
    this.nextScheduledMs = null;
    if (this.deadlineTimer !== null) {
      this.clock.clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
    const controller = this.runningController;
    this.runningTaskId = null;
    this.runningController = null;
    this.activeRun = null;
    this.activeRunTaskId = null;
    this.preparingTaskId = null;
    if (controller !== null && !controller.signal.aborted) {
      try {
        controller.abort();
      } catch {
        // 中止监听异常不应阻止关闭。
      }
    }
  }

  /** 下一次自动全量检测时间（ISO 8601 UTC）；手动触发不会改变该时间。 */
  getNextScheduledAt(): string | null {
    return this.nextScheduledMs === null ? null : new Date(this.nextScheduledMs).toISOString();
  }

  /** 首页「重新检测」或每日 03:00 定时全量：覆盖任务启动时的全部启用来源。 */
  requestFull(options: FullRequestOptions = {}): TaskSubmitResult {
    const trigger: DetectionTrigger = options.trigger ?? 'manual_full';
    if (trigger !== 'manual_full' && trigger !== 'scheduled_full') {
      throw new StorageError('VALIDATION_ERROR', '全量任务触发方式无效');
    }
    const requestId = this.resolveRequestId(options.requestId);
    const requestedAt = options.requestedAt ?? this.nowIso();
    const updatedAt = this.nowIso();

    const outcome = this.storage.transaction((): SubmitOutcome => {
      const existing = this.storage.taskRequests.getRequest(requestId);
      if (existing) return { kind: 'existing', record: existing };

      const queuedFull = this.storage.tasks
        .listUnfinishedTasks()
        .find((task) => task.status === 'queued' && task.scope.kind === 'full');
      if (queuedFull) {
        this.storage.tasks.addMergedRequestIds({
          taskId: queuedFull.id,
          requestIds: [requestId],
          updatedAt,
        });
        const record = this.storage.taskRequests.createRequest({
          id: requestId,
          scope: { kind: 'full' },
          trigger,
          requestedAt,
          targets: [],
          taskId: queuedFull.id,
          mergedIntoTaskId: null,
          updatedAt,
        });
        return { kind: 'merged-into-full', record };
      }

      // 待执行全量请求覆盖所有待执行单源请求：记录并入关系并指向全量任务。
      const pendingSingles = this.storage.taskRequests
        .listActiveRequests()
        .filter(
          (record) =>
            record.taskId === null &&
            record.endReason === null &&
            record.scope.kind === 'sources',
        );
      const mergedIds = pendingSingles.map((record) => record.id);
      const taskId = randomUUID();
      this.storage.tasks.createTask({
        id: taskId,
        scope: { kind: 'full' },
        trigger,
        status: 'queued',
        requestedAt,
        startedAt: null,
        finishedAt: null,
        endReason: null,
        mergedRequestIds: [requestId, ...mergedIds],
        sourceSnapshots: [],
      });
      const record = this.storage.taskRequests.createRequest({
        id: requestId,
        scope: { kind: 'full' },
        trigger,
        requestedAt,
        targets: [],
        taskId,
        mergedIntoTaskId: null,
        updatedAt,
      });
      if (mergedIds.length > 0) {
        this.storage.taskRequests.attachRequestsToTask({
          requestIds: mergedIds,
          taskId,
          mergedIntoTaskId: taskId,
          updatedAt,
        });
      }
      return { kind: 'created-full', record };
    });

    if (outcome.kind === 'existing') {
      return this.existingSubmit(outcome.record);
    }
    if (outcome.kind === 'merged-into-full') {
      const request = this.buildRequestView(outcome.record);
      return {
        request,
        task: outcome.record.taskId === null ? null : this.buildTaskById(outcome.record.taskId),
        deduplicated: true,
      };
    }
    if (this.started && !this.stopped && this.runningTaskId === null) {
      this.dispatch();
    }
    return {
      request: this.getRequestViewOrThrow(outcome.record.id),
      task: outcome.record.taskId === null ? null : this.buildTaskById(outcome.record.taskId),
      deduplicated: false,
    };
  }

  /** 单源「立即更新」：只处理指定来源；同源同版本去重，多个待执行请求取并集。 */
  requestSingleSource(
    sourceId: SourceId,
    options: SingleSourceRequestOptions = {},
  ): TaskSubmitResult {
    const trigger: DetectionTrigger = options.trigger ?? 'manual_single';
    if (trigger !== 'manual_single') {
      throw new StorageError('VALIDATION_ERROR', '单源任务触发方式无效');
    }
    const source = this.storage.sources.getSource(sourceId);
    if (!source) throw new StorageError('NOT_FOUND', '订阅源不存在');
    if (!source.enabled) {
      throw new StorageError('STATE_CONFLICT', '订阅源已停用，无法执行检测');
    }
    const targetVersion = source.listVersion;
    const requestId = this.resolveRequestId(options.requestId);
    const requestedAt = options.requestedAt ?? this.nowIso();
    const updatedAt = this.nowIso();

    const outcome = this.storage.transaction((): SubmitOutcome => {
      const existingById = this.storage.taskRequests.getRequest(requestId);
      if (existingById) return { kind: 'existing', record: existingById };

      const active = this.storage.taskRequests.listActiveRequests();
      const sameTarget = active.find((record) =>
        record.targets.some(
          (target) => target.sourceId === sourceId && target.listVersion === targetVersion,
        ),
      );
      if (sameTarget) return { kind: 'existing', record: sameTarget };

      // 正在运行的任务已按相同来源版本包含该来源：去重，不重复排队执行。
      const runningTask = this.storage.tasks
        .listUnfinishedTasks()
        .find((task) => task.status === 'running');
      if (runningTask && this.taskCoversVersion(runningTask, sourceId, targetVersion)) {
        const taskRequests = this.storage.taskRequests.listRequestsByTask(runningTask.id);
        const origin = taskRequests.find((record) => record.taskId === runningTask.id) ?? taskRequests[0];
        if (origin) return { kind: 'existing', record: origin };
      }

      // 已有待执行全量任务：该来源将被全量覆盖，直接并入并显示「已并入全量检测」。
      const queuedFull = this.storage.tasks
        .listUnfinishedTasks()
        .find((task) => task.status === 'queued' && task.scope.kind === 'full');
      if (queuedFull) {
        this.storage.tasks.addMergedRequestIds({
          taskId: queuedFull.id,
          requestIds: [requestId],
          updatedAt,
        });
        const record = this.storage.taskRequests.createRequest({
          id: requestId,
          scope: { kind: 'sources', sourceIds: [sourceId] },
          trigger,
          requestedAt,
          targets: [{ sourceId, listVersion: targetVersion }],
          taskId: queuedFull.id,
          mergedIntoTaskId: queuedFull.id,
          updatedAt,
        });
        return { kind: 'merged-into-full', record };
      }

      const record = this.storage.taskRequests.createRequest({
        id: requestId,
        scope: { kind: 'sources', sourceIds: [sourceId] },
        trigger,
        requestedAt,
        targets: [{ sourceId, listVersion: targetVersion }],
        taskId: null,
        mergedIntoTaskId: null,
        updatedAt,
      });
      return { kind: 'created-pending', record };
    });

    if (outcome.kind === 'existing') {
      return this.existingSubmit(outcome.record);
    }
    if (outcome.kind === 'merged-into-full') {
      const request = this.buildRequestView(outcome.record);
      return {
        request,
        task: outcome.record.taskId === null ? null : this.buildTaskById(outcome.record.taskId),
        deduplicated: true,
      };
    }
    if (outcome.kind === 'created-pending' && options.skipPreparation === true) {
      this.skipPreparationKeys.add(`${sourceId}\u0000${targetVersion}`);
    }
    if (this.started && !this.stopped && this.runningTaskId === null) {
      this.dispatch();
    }
    const latestRecord = this.storage.taskRequests.getRequest(outcome.record.id) ?? outcome.record;
    return {
      request: this.buildRequestView(latestRecord),
      task:
        latestRecord.taskId === null ? null : this.buildTaskById(latestRecord.taskId),
      deduplicated: false,
    };
  }

  /** 添加来源后触发首轮检测（等同于针对该来源的立即更新）。 */
  requestSourceAdded(
    sourceId: SourceId,
    options: SingleSourceRequestOptions = {},
  ): TaskSubmitResult {
    return this.requestSingleSource(sourceId, options);
  }

  /** 取消运行中任务或尚未开始的排队任务；已完成任务拒绝再次取消。 */
  cancelTask(taskId: string): TaskStatusView {
    const task = this.storage.tasks.getTask(taskId);
    if (!task) throw new StorageError('NOT_FOUND', '任务不存在');
    if (task.status === 'completed') {
      throw new StorageError('STATE_CONFLICT', '任务已结束，无法取消');
    }
    if (task.status === 'queued') {
      const finishedAt = this.nowIso();
      this.storage.tasks.cancelQueuedTask({ taskId, finishedAt, updatedAt: finishedAt });
      if (this.started && !this.stopped) this.dispatch();
      return this.buildTaskView(this.requireTask(taskId));
    }
    if (this.runningTaskId === taskId && this.runningController !== null) {
      this.completeTask(taskId, 'cancelled');
    } else {
      const finishedAt = this.nowIso();
      this.storage.tasks.finishTask({
        taskId,
        finishedAt,
        endReason: 'cancelled',
        updatedAt: finishedAt,
      });
      this.syncRunningTask(null);
      if (this.started && !this.stopped) this.dispatch();
    }
    return this.buildTaskView(this.requireTask(taskId));
  }

  /** 取消尚未关联任务的等待中请求（如排队中的单源请求）。 */
  cancelRequest(requestId: RequestId): TaskRequestStatusView {
    const record = this.storage.taskRequests.getRequest(requestId);
    if (!record) throw new StorageError('NOT_FOUND', '任务请求不存在');
    if (record.taskId !== null) {
      throw new StorageError('STATE_CONFLICT', '任务请求已关联任务，请取消对应任务');
    }
    if (record.endReason !== null) return this.buildRequestView(record);
    const finished = this.storage.taskRequests.finishRequest({
      requestId,
      endReason: 'cancelled',
      updatedAt: this.nowIso(),
    });
    return this.buildRequestView(finished);
  }

  getTaskView(taskId: string): TaskStatusView | null {
    const task = this.storage.tasks.getTask(taskId);
    return task === null ? null : this.buildTaskView(task);
  }

  getRequestView(requestId: RequestId): TaskRequestStatusView | null {
    const record = this.storage.taskRequests.getRequest(requestId);
    return record === null ? null : this.buildRequestView(record);
  }

  /** 可反复读取的当前状态：运行中任务与等待中请求。 */
  getCurrentStatus(): TaskCurrentStatus {
    const runningTask = this.storage.tasks.listTasks().find((task) => task.status === 'running');
    const queuedRequests = this.storage.taskRequests
      .listActiveRequests()
      .map((record) => this.buildRequestView(record))
      .filter((view) => view.status === 'queued');
    return {
      running: runningTask === undefined ? null : this.buildTaskView(runningTask),
      queuedRequests,
    };
  }

  /** 最近任务列表（按请求时间倒序）与当前运行/等待状态。 */
  getOverview(): TaskListData {
    const current = this.getCurrentStatus();
    const tasks = this.storage.tasks
      .listTasks()
      .slice()
      .sort((a, b) => {
        if (a.requestedAt !== b.requestedAt) return a.requestedAt < b.requestedAt ? 1 : -1;
        if (a.id !== b.id) return a.id < b.id ? 1 : -1;
        return 0;
      })
      .map((task) => this.buildTaskView(task));
    return { running: current.running, queuedRequests: current.queuedRequests, tasks };
  }

  /** 等待当前运行任务与紧随其后的排队任务全部结束（执行器未完成时需先推进时钟或释放执行器）。 */
  async waitForIdle(): Promise<void> {
    for (let iteration = 0; iteration < 10_000; iteration += 1) {
      if (
        this.runningTaskId === null &&
        this.activeRun === null &&
        this.preparingTaskId === null
      ) {
        await Promise.resolve();
        if (
          this.runningTaskId === null &&
          this.activeRun === null &&
          this.preparingTaskId === null
        ) {
          return;
        }
        continue;
      }
      const run = this.activeRun;
      if (run !== null) {
        await run;
      } else {
        await Promise.resolve();
      }
    }
    throw new Error('等待调度器空闲超时');
  }

  private nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  private resolveRequestId(value: RequestId | undefined): RequestId {
    if (value === undefined) return randomUUID();
    if (!isRequestId(value)) {
      throw new StorageError('VALIDATION_ERROR', '请求标识必须为 UUID');
    }
    return value;
  }

  private requireTask(taskId: string): DetectionTask {
    const task = this.storage.tasks.getTask(taskId);
    if (!task) throw new StorageError('NOT_FOUND', '任务不存在');
    return task;
  }

  private buildTaskById(taskId: string): TaskStatusView {
    const task = this.storage.tasks.getTask(taskId);
    if (!task) throw new StorageError('NOT_FOUND', '任务不存在');
    return this.buildTaskView(task);
  }

  private getRequestViewOrThrow(requestId: RequestId): TaskRequestStatusView {
    const record = this.storage.taskRequests.getRequest(requestId);
    if (!record) throw new StorageError('NOT_FOUND', '任务请求不存在');
    return this.buildRequestView(record);
  }

  private existingSubmit(record: TaskRequestRecord): TaskSubmitResult {
    return {
      request: this.buildRequestView(record),
      task: record.taskId === null ? null : this.buildTaskById(record.taskId),
      deduplicated: true,
    };
  }

  private taskCoversVersion(
    task: DetectionTask,
    sourceId: SourceId,
    listVersion: number,
  ): boolean {
    const inScope =
      task.scope.kind === 'full' || task.scope.sourceIds.includes(sourceId);
    if (!inScope) return false;
    const snapshot = task.sourceSnapshots.find((item) => item.sourceId === sourceId);
    return snapshot !== undefined && snapshot.enabled && snapshot.listVersion === listVersion;
  }

  private buildRequestView(record: TaskRequestRecord): TaskRequestStatusView {
    let status: TaskStatus = 'queued';
    let endReason: TaskEndReason | null = null;
    if (record.taskId !== null) {
      const task = this.storage.tasks.getTask(record.taskId);
      if (task !== null) {
        status = task.status;
        endReason = task.endReason;
      } else {
        status = 'completed';
        endReason = record.endReason ?? 'cancelled';
      }
    } else if (record.endReason !== null) {
      status = 'completed';
      endReason = record.endReason;
    }
    const mergedIntoFull = record.mergedIntoTaskId !== null;
    const statusLabel = TASK_STATUS_LABELS[status];
    const displayLabel =
      mergedIntoFull && status === 'queued' ? MERGED_INTO_FULL_LABEL : statusLabel;
    const interrupted =
      status === 'completed' && endReason !== null && endReason !== 'normal';
    const request: TaskRequest = {
      id: record.id,
      scope: record.scope,
      trigger: record.trigger,
      requestedAt: record.requestedAt,
      mergedIntoTaskId: record.mergedIntoTaskId,
    };
    return {
      request,
      taskId: record.taskId,
      status,
      statusLabel,
      displayLabel,
      mergedIntoFull,
      interrupted,
      endReason,
      endReasonLabel: endReason === null ? null : TASK_END_REASON_LABELS[endReason],
    };
  }

  private buildTaskView(task: DetectionTask): TaskStatusView {
    const requests = this.storage.taskRequests
      .listRequestsByTask(task.id)
      .map((record) => this.buildRequestView(record));
    const interrupted =
      task.status === 'completed' && task.endReason !== null && task.endReason !== 'normal';
    return {
      task,
      statusLabel: TASK_STATUS_LABELS[task.status],
      interrupted,
      endReasonLabel:
        task.endReason === null ? null : TASK_END_REASON_LABELS[task.endReason],
      requests,
    };
  }

  private recoverUnfinished(): void {
    const now = this.nowIso();
    const unfinished = this.storage.tasks.listUnfinishedTasks();
    let finishedStaleRunning = false;
    for (const task of unfinished) {
      if (task.status === 'running') {
        this.storage.tasks.finishTask({
          taskId: task.id,
          finishedAt: now,
          endReason: 'engine_exit',
          updatedAt: now,
        });
        this.notifyTaskFinished(task.id);
        finishedStaleRunning = true;
      }
    }
    const distribution = this.storage.publishing.getDistribution();
    if (
      finishedStaleRunning ||
      (distribution.status.runningTaskId !== null &&
        this.storage.tasks.getTask(distribution.status.runningTaskId)?.status !== 'running')
    ) {
      this.syncRunningTask(null);
    }
  }

  private notifyTaskFinished(taskId: string): void {
    if (this.onTaskFinished === undefined) return;
    try {
      this.onTaskFinished(taskId);
    } catch {
      // 发布等收尾逻辑失败不应影响任务状态收尾与后续队列派发。
    }
  }

  private scheduleNextDaily(): void {
    if (this.scheduleTimer !== null) {
      this.clock.clearTimeout(this.scheduleTimer);
      this.scheduleTimer = null;
    }
    if (this.stopped) return;
    const now = this.clock.now();
    const next = nextDailyRunAt(now, this.schedule);
    this.nextScheduledMs = next;
    this.scheduleTimer = this.clock.setTimeout(() => {
      this.scheduleTimer = null;
      if (this.stopped) return;
      const firedAt = this.clock.now();
      // 先安排次日计划：手动触发和本轮执行都不改变自动计划。
      this.scheduleNextDaily();
      try {
        this.requestFull({
          trigger: 'scheduled_full',
          requestedAt: new Date(firedAt).toISOString(),
        });
      } catch {
        // 单次定时触发失败不停止后续每日计划。
      }
    }, Math.max(0, next - now));
  }

  private syncRunningTask(taskId: string | null): void {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const snapshot = this.storage.publishing.getDistribution();
        if (snapshot.status.runningTaskId === taskId) return;
        this.storage.publishing.setRunningTask({
          taskId,
          expectedGeneration: snapshot.generation,
          updatedAt: this.nowIso(),
        });
        return;
      } catch (error) {
        if (error instanceof StorageError && error.code === 'VERSION_CONFLICT') continue;
        return;
      }
    }
  }

  private readStartSnapshots(scope: DetectionTask['scope']): SourceSnapshot[] {
    if (scope.kind === 'full') {
      return this.storage.sources
        .listSources()
        .filter((source) => source.enabled)
        .map((source) => ({
          sourceId: source.id,
          listVersion: source.listVersion,
          enabled: true,
        }));
    }
    const snapshots: SourceSnapshot[] = [];
    const seen = new Set<string>();
    for (const sourceId of scope.sourceIds) {
      if (seen.has(sourceId)) continue;
      const source = this.storage.sources.getSource(sourceId);
      if (source !== null && source.enabled) {
        seen.add(sourceId);
        snapshots.push({
          sourceId: source.id,
          listVersion: source.listVersion,
          enabled: true,
        });
      }
    }
    return snapshots;
  }

  private dispatch(): void {
    if (!this.started || this.stopped || this.dispatching) return;
    this.dispatching = true;
    try {
      while (this.runningTaskId === null) {
        const step = this.dispatchNext();
        if (step !== 'completed-empty') break;
      }
    } finally {
      this.dispatching = false;
    }
  }

  private dispatchNext(): 'none' | 'launched' | 'completed-empty' {
    const unfinished = this.storage.tasks.listUnfinishedTasks();
    if (unfinished.some((task) => task.status === 'running')) return 'none';
    const queuedTask = unfinished.find((task) => task.status === 'queued');
    if (queuedTask) {
      return this.startTaskForRun(queuedTask);
    }

    const pending = this.storage.taskRequests
      .listActiveRequests()
      .filter((record) => record.taskId === null && record.endReason === null);
    const pendingSingles = pending.filter((record) => record.scope.kind === 'sources');
    if (pendingSingles.length === 0) return 'none';

    const now = this.nowIso();
    const sourceCache = new Map<SourceId, { listVersion: number; enabled: boolean } | null>();
    const lookup = (sourceId: SourceId): { listVersion: number; enabled: boolean } | null => {
      if (sourceCache.has(sourceId)) return sourceCache.get(sourceId) ?? null;
      const source = this.storage.sources.getSource(sourceId);
      const value =
        source === null ? null : { listVersion: source.listVersion, enabled: source.enabled };
      sourceCache.set(sourceId, value);
      return value;
    };

    const orderedSourceIds: SourceId[] = [];
    const seenSources = new Set<string>();
    const validRequests: TaskRequestRecord[] = [];
    const droppedRequestIds: RequestId[] = [];

    for (const record of pendingSingles) {
      if (record.scope.kind !== 'sources') continue;
      const validForRequest: string[] = [];
      for (const sourceId of record.scope.sourceIds) {
        const source = lookup(sourceId);
        if (source === null || !source.enabled) continue;
        validForRequest.push(sourceId);
        if (!seenSources.has(sourceId)) {
          seenSources.add(sourceId);
          orderedSourceIds.push(sourceId);
        }
      }
      if (validForRequest.length === 0) {
        droppedRequestIds.push(record.id);
      } else {
        validRequests.push(record);
      }
    }

    if (validRequests.length === 0) {
      if (droppedRequestIds.length > 0) {
        this.storage.transaction(() => {
          for (const requestId of droppedRequestIds) {
            this.storage.taskRequests.finishRequest({
              requestId,
              endReason: 'cancelled',
              updatedAt: now,
            });
          }
        });
      }
      return 'none';
    }

    const taskId = randomUUID();
    const requestedAt = validRequests
      .map((record) => record.requestedAt)
      .sort()[0]!;
    const trigger = validRequests[0]!.trigger;
    const mergedRequestIds = validRequests.map((record) => record.id);
    const created = this.storage.transaction(() => {
      const task = this.storage.tasks.createTask({
        id: taskId,
        scope: { kind: 'sources', sourceIds: orderedSourceIds },
        trigger,
        status: 'queued',
        requestedAt,
        startedAt: null,
        finishedAt: null,
        endReason: null,
        mergedRequestIds,
        sourceSnapshots: [],
      });
      this.storage.taskRequests.attachRequestsToTask({
        requestIds: mergedRequestIds,
        taskId,
        updatedAt: now,
      });
      for (const requestId of droppedRequestIds) {
        this.storage.taskRequests.finishRequest({
          requestId,
          endReason: 'cancelled',
          updatedAt: now,
        });
      }
      return task;
    });
    return this.startTaskForRun(created);
  }

  private collectSkipSourceIds(task: DetectionTask): SourceId[] {
    if (this.skipPreparationKeys.size === 0) return [];
    const scopedIds =
      task.scope.kind === 'sources' ? new Set(task.scope.sourceIds) : null;
    const skip: SourceId[] = [];
    for (const source of this.storage.sources.listSources()) {
      if (!source.enabled) continue;
      if (scopedIds !== null && !scopedIds.has(source.id)) continue;
      const key = `${source.id}\u0000${source.listVersion}`;
      if (this.skipPreparationKeys.has(key)) {
        this.skipPreparationKeys.delete(key);
        skip.push(source.id);
      }
    }
    return skip;
  }

  private startTaskForRun(task: DetectionTask): 'launched' | 'completed-empty' | 'none' {
    if (this.runningTaskId !== null) return 'launched';
    if (this.prepareTask !== undefined && !this.preparedTaskIds.has(task.id)) {
      if (this.preparingTaskId !== task.id) {
        this.preparingTaskId = task.id;
        const skipSourceIds = this.collectSkipSourceIds(task);
        let prepared: void | Promise<void>;
        try {
          prepared = this.prepareTask({
            taskId: task.id,
            scope: task.scope,
            trigger: task.trigger,
            skipSourceIds,
          });
        } catch {
          prepared = undefined;
        }
        void Promise.resolve(prepared)
          .catch(() => undefined)
          .finally(() => {
            if (this.preparingTaskId === task.id) this.preparingTaskId = null;
            this.preparedTaskIds.add(task.id);
            if (this.started && !this.stopped) this.dispatch();
          });
      }
      return 'none';
    }
    const now = this.nowIso();
    const snapshots = this.readStartSnapshots(task.scope);
    if (snapshots.length === 0) {
      this.storage.tasks.startTask({
        taskId: task.id,
        startedAt: now,
        sourceSnapshots: [],
      });
      this.storage.tasks.finishTask({
        taskId: task.id,
        finishedAt: now,
        endReason: 'normal',
        updatedAt: now,
      });
      this.notifyTaskFinished(task.id);
      return 'completed-empty';
    }

    const started = this.storage.tasks.startTask({
      taskId: task.id,
      startedAt: now,
      sourceSnapshots: snapshots,
    });
    const controller = new AbortController();
    this.runningTaskId = started.id;
    this.runningController = controller;
    this.deadlineTimer = this.clock.setTimeout(() => {
      this.deadlineTimer = null;
      this.onRoundDeadline(started.id, controller);
    }, this.roundTimeoutMs);
    this.syncRunningTask(started.id);
    this.launchExecutor(started, controller);
    return 'launched';
  }

  private launchExecutor(task: DetectionTask, controller: AbortController): void {
    const context = this.createContext(task, controller);
    let resultPromise: Promise<TaskExecutionResult>;
    try {
      resultPromise = Promise.resolve(this.executor.run(context));
    } catch (error) {
      resultPromise = Promise.reject(error);
    }
    const run = resultPromise.then(
      (result) => {
        this.safelySettle(task.id, controller, result, null);
      },
      (error: unknown) => {
        this.safelySettle(task.id, controller, null, error);
      },
    );
    this.activeRun = run;
    this.activeRunTaskId = task.id;
  }

  private createContext(task: DetectionTask, controller: AbortController): TaskExecutorContext {
    const scheduler = this;
    return {
      task,
      signal: controller.signal,
      itemTimeoutMs: this.itemTimeoutMs,
      now: () => scheduler.nowIso(),
      isActive: () => scheduler.isActiveTask(task.id, controller),
      recordProbeResults(
        input: Omit<RecordProbeResultsInput, 'taskId'>,
      ): RecordProbeResultsResult {
        if (!scheduler.isActiveTask(task.id, controller)) {
          throw new StorageError('TASK_CLOSED', '任务已结束或已过期，拒收迟到的探测结果');
        }
        return scheduler.storage.tasks.recordProbeResults({ ...input, taskId: task.id });
      },
    };
  }

  private isActiveTask(taskId: string, controller: AbortController): boolean {
    return (
      !this.stopped &&
      this.runningTaskId === taskId &&
      this.runningController === controller &&
      !controller.signal.aborted
    );
  }

  private safelySettle(
    taskId: string,
    controller: AbortController,
    result: TaskExecutionResult | null,
    error: unknown,
  ): void {
    try {
      this.onExecutorSettled(taskId, controller, result, error);
    } catch {
      // 收尾异常不应造成未处理的 Promise 拒绝；若任务仍处于运行状态则按内核异常中断收尾。
      if (this.isActiveTask(taskId, controller)) {
        try {
          this.completeTask(taskId, 'engine_exit');
        } catch {
          // 忽略二次收尾失败。
        }
      }
    }
  }

  private onExecutorSettled(
    taskId: string,
    controller: AbortController,
    result: TaskExecutionResult | null,
    error: unknown,
  ): void {
    if (!this.isActiveTask(taskId, controller)) return;
    let endReason: TaskEndReason = 'normal';
    if (error !== null) {
      endReason = 'engine_exit';
    } else if (result !== undefined && result !== null && typeof result === 'object') {
      const declared = (result as { endReason?: unknown }).endReason;
      if (declared === 'engine_exit') endReason = 'engine_exit';
      else if (declared !== undefined && declared !== 'normal') endReason = 'engine_exit';
    }
    this.completeTask(taskId, endReason);
  }

  private onRoundDeadline(taskId: string, controller: AbortController): void {
    if (!this.isActiveTask(taskId, controller)) return;
    this.completeTask(taskId, 'timeout');
  }

  private completeTask(taskId: string, endReason: TaskEndReason): void {
    if (this.runningTaskId !== taskId || this.runningController === null) return;
    const controller = this.runningController;
    const finishedAt = this.nowIso();
    if (this.deadlineTimer !== null) {
      this.clock.clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
    if (this.activeRunTaskId === taskId) {
      this.activeRun = null;
      this.activeRunTaskId = null;
    }
    // 先清空运行态再收尾，确保中止回调与迟到回包都无法再写回结果。
    this.runningTaskId = null;
    this.runningController = null;
    let finishError: unknown = null;
    try {
      this.storage.tasks.finishTask({
        taskId,
        finishedAt,
        endReason,
        updatedAt: finishedAt,
      });
    } catch (error) {
      finishError = error;
    }
    if (finishError === null) {
      this.notifyTaskFinished(taskId);
    }
    this.syncRunningTask(null);
    if (!controller.signal.aborted) {
      try {
        controller.abort();
      } catch {
        // 忽略中止监听异常。
      }
    }
    if (this.started && !this.stopped) this.dispatch();
    if (finishError !== null) throw finishError;
  }
}
