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

/** 任务结束原因标签；normal 之外的结束原因视为整轮中断。 */
export const TASK_END_REASON_LABELS: Readonly<Record<TaskEndReason, string>> = {
  normal: '正常完成',
  timeout: '超过整轮时限',
  cancelled: '已取消',
  engine_exit: '内核异常退出',
};

/** 单条任务请求的可重新读取状态视图。 */
export interface TaskRequestStatusView {
  request: TaskRequest;
  /** 实际执行或将要执行该请求的任务标识；未关联任务时为 null。 */
  taskId: TaskId | null;
  /** 等待 / 检测中 / 完成；未关联任务却被取消时归为 completed。 */
  status: TaskStatus;
  statusLabel: string;
  /**
   * 界面显示标签：排队中被全量任务覆盖且全量任务仍等待时显示「已并入全量检测」，
   * 其余与 statusLabel 相同。
   */
  displayLabel: string;
  /** 排队中的单源请求被待执行全量任务覆盖时为 true。 */
  mergedIntoFull: boolean;
  /** completed 且 endReason 非 normal。 */
  interrupted: boolean;
  endReason: TaskEndReason | null;
  endReasonLabel: string | null;
}

/** 单个检测任务的可重新读取状态视图。 */
export interface TaskStatusView {
  task: DetectionTask;
  /** 等待 / 检测中 / 完成。 */
  statusLabel: string;
  /** completed 且 endReason 非 normal。 */
  interrupted: boolean;
  endReasonLabel: string | null;
  /** 关联到本任务的请求（含被并入的排队请求）。 */
  requests: TaskRequestStatusView[];
}

export interface TaskSubmitRequest {
  /** 手动提交仅支持 full（首页重新检测）或单元素 sources（立即更新/添加来源）。 */
  scope: TaskScope;
}

export interface TaskSubmitResult {
  request: TaskRequestStatusView;
  /** 请求关联的任务；单源请求仍在等待首个任务时为 null。 */
  task: TaskStatusView | null;
  /** 同源同版本/同请求标识去重，或并入已有排队任务时为 true。 */
  deduplicated: boolean;
}

export interface TaskCurrentStatus {
  /** 当前正在检测的任务；无则 null。检测期间继续分发上一版结果。 */
  running: TaskStatusView | null;
  /** 等待中的请求（含已并入待执行全量任务的请求）。 */
  queuedRequests: TaskRequestStatusView[];
}

export interface TaskListData extends TaskCurrentStatus {
  /** 最近任务，按请求时间倒序。 */
  tasks: TaskStatusView[];
}
