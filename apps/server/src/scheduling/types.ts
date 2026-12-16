import type {
  DetectionTask,
  RequestId,
  TaskEndReason,
} from '@proxyhub/contracts';
import type {
  ProxyHubStorage,
  RecordProbeResultsInput,
  RecordProbeResultsResult,
} from '../storage/index.ts';
import type { SchedulerClock } from './clock.ts';
import type { DailyScheduleConfig } from './schedule.ts';

/** 整轮正常结束或执行器发现内核异常退出；取消/超时由调度器自行判定。 */
export interface TaskExecutionOutcome {
  endReason?: Extract<TaskEndReason, 'normal' | 'engine_exit'>;
}

export type TaskExecutionResult = void | TaskExecutionOutcome;

/**
 * 调度器提供给执行器的本轮上下文（PH23 接入实际探测链路，测试使用模拟执行器）。
 * 执行器不得自行修改任务状态；结果写入必须经过 recordProbeResults，以便拒收过期版本与迟到回包。
 */
export interface TaskExecutorContext {
  /** 已写入启动时来源快照的运行中任务。 */
  readonly task: DetectionTask;
  /** 整轮超时、取消或调度器停止时触发；执行器应尽快结束并关闭资源。 */
  readonly signal: AbortSignal;
  /** 单项探测超时（毫秒）：执行器据此将单项归为暂时无法确认，不结束整轮。 */
  readonly itemTimeoutMs: number;
  now(): string;
  /** 任务仍是当前运行轮次且未被中止时为 true。 */
  isActive(): boolean;
  /** 写入本轮探测结果；任务已结束、过期版本或来源已变化时抛出错误拒绝写入。 */
  recordProbeResults(
    input: Omit<RecordProbeResultsInput, 'taskId'>,
  ): RecordProbeResultsResult;
}

export interface TaskExecutor {
  /**
   * 执行一轮检测。正常完成可返回 undefined / { endReason: 'normal' }；
   * 发现探测内核异常退出时返回 { endReason: 'engine_exit' } 或抛出异常。
   * 调度器会在整轮截止或取消时中止 signal 并忽略迟到的返回。
   */
  run(context: TaskExecutorContext): Promise<TaskExecutionResult> | TaskExecutionResult;
}

export interface SchedulerOptions {
  storage: ProxyHubStorage;
  executor: TaskExecutor;
  clock?: SchedulerClock;
  /** 整轮截止时间（毫秒）；到期以 timeout 中断本轮。 */
  roundTimeoutMs?: number;
  /** 单项超时（毫秒）；传给执行器，不结束整轮。 */
  itemTimeoutMs?: number;
  schedule?: Partial<DailyScheduleConfig>;
  /**
   * 任务结束（正常完成、中断、重启恢复）后的同步通知，供发布层按任务结果更新分发。
   * 回调异常不会影响任务收尾与后续队列派发。
   */
  onTaskFinished?: (taskId: string) => void;
}

export interface RequestSubmitOptions {
  requestId?: RequestId;
  requestedAt?: string;
}

export interface SingleSourceRequestOptions extends RequestSubmitOptions {
  trigger?: Extract<DetectionTask['trigger'], 'manual_single'>;
}

export interface FullRequestOptions extends RequestSubmitOptions {
  trigger?: Extract<DetectionTask['trigger'], 'manual_full' | 'scheduled_full'>;
}
