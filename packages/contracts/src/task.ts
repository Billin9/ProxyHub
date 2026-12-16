import type { RequestId, SourceId, TaskId } from './ids.ts';
import type { SourceSnapshot } from './source.ts';

export type DetectionTrigger = 'scheduled_full' | 'manual_full' | 'manual_single';

/**
 * 任务范围：
 * - full：任务启动时的全部启用来源（每天 03:00 自动任务、首页「重新检测」）。
 * - sources：指定来源集合（单元素即订阅源行的「立即更新」；多个为排队单源请求的并集）。
 * 待执行全量请求覆盖局部请求；同一来源同一版本的重复请求去重。
 */
export type TaskScope =
  | { kind: 'full' }
  | { kind: 'sources'; sourceIds: SourceId[] };

export type TaskStatus = 'queued' | 'running' | 'completed';

export const TASK_STATUS_LABELS: Readonly<Record<TaskStatus, string>> = {
  queued: '等待',
  running: '检测中',
  completed: '完成',
};

/** 非 normal 视为整轮中断：不单独发布本轮部分新结果。 */
export type TaskEndReason = 'normal' | 'timeout' | 'cancelled' | 'engine_exit';

export interface TaskRequest {
  id: RequestId;
  scope: TaskScope;
  trigger: DetectionTrigger;
  requestedAt: string;
  /** 排队中被全量任务覆盖时指向全量任务；界面显示「已并入全量检测」。 */
  mergedIntoTaskId: TaskId | null;
}

export interface DetectionTask {
  id: TaskId;
  /** 实际执行范围。 */
  scope: TaskScope;
  trigger: DetectionTrigger;
  status: TaskStatus;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  endReason: TaskEndReason | null;
  /** 被并入本任务的请求标识。 */
  mergedRequestIds: RequestId[];
  /** 任务启动时读取的来源启用状态与清单版本；发布前再次核对。 */
  sourceSnapshots: SourceSnapshot[];
}

export const MERGED_INTO_FULL_LABEL = '已并入全量检测';
