import type {
  DistributionStatus,
  IssuedLinkId,
  PublishBatch,
  PublishBatchDecision,
  SourceId,
  SuspensionInfo,
  TaskId,
} from '@proxyhub/contracts';
import type { ProxyHubStorage } from '../storage/index.ts';

export interface PublishingServiceOptions {
  storage: ProxyHubStorage;
  /** 虚拟时钟；返回 ISO 字符串或 Date。 */
  now?: () => string | Date;
  /** 生成发布批次标识；默认 randomUUID。 */
  generateId?: () => string;
}

export interface PublishTaskOptions {
  /** 覆盖本次处理使用的时间（ISO 字符串或 Date）。 */
  now?: string | Date;
}

export interface TaskPublishOutcome {
  taskId: TaskId;
  /** 之前已处理过该任务（幂等返回），不重复写入或切换排名。 */
  alreadyProcessed: boolean;
  decision: PublishBatchDecision | null;
  /** 本次提交或已存在的活动批次；未提交批次（如首次全部未知）为 null。 */
  batch: PublishBatch | null;
  /** 本次调用是否写入了新批次（已处理或跳过提交为 false）。 */
  committed: boolean;
  generation: number;
  status: DistributionStatus;
  /** 本次资格变化同步撤销的单节点链接。 */
  revokedLinkIds: IssuedLinkId[];
  /** 当前暂停分发信息（无暂停为 null）。 */
  suspended: SuspensionInfo | null;
}

export interface StartupReconcileResult {
  /** 在启动核对中完成发布处理的任务。 */
  processedTaskIds: TaskId[];
  /** 启动核对中发布或写入失败的任务。 */
  failedTaskIds: TaskId[];
  /** 是否已核实当前分发状态（无无法核实的来源或失败）。 */
  verified: boolean;
  /** 无法核实清单的来源（受影响分发已暂停或保留暂停）。 */
  unverifiableSourceIds: SourceId[];
  suspended: SuspensionInfo | null;
  /** 启动核对清理的未引用完整孤儿清单文件（相对数据卷根目录）。 */
  removedOrphanListFiles: string[];
}
