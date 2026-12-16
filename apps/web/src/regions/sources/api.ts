import type { TaskStatus } from '@proxyhub/contracts';

export type { TaskStatus };

/** 拉取状态，与 @proxyhub/contracts 的 SourceFetchState 一致。 */
export type SourceSyncState = 'ok' | 'failed_using_cache' | 'never_fetched' | 'failed_no_cache';

export type SourceImpactAction = 'disable' | 'delete' | 'change_link';

/** 单源更新任务完成后的结果分类。 */
export type SourceUpdateOutcome =
  | 'updated'
  | 'failed_using_cache'
  | 'failed_no_cache'
  | 'reprobed'
  | 'stopped';

/**
 * 单源更新任务（约定的模拟响应结构；联调时由真实任务状态映射）。
 * status 取自 contracts 的 TaskStatus：queued（等待）→ running（检测中）→ completed（完成）。
 * 排队中被全量任务覆盖时 mergedIntoFull 为 true，界面显示「已并入全量检测」。
 */
export interface SourceUpdateTask {
  id: string;
  sourceId: string;
  status: TaskStatus;
  mergedIntoFull: boolean;
  /** 实际执行范围：single=仅该来源；full=并入全量检测。 */
  scope: 'single' | 'full';
  /** 面向用户的状态或结果说明。 */
  message: string;
  outcome: SourceUpdateOutcome | null;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface SourceItem {
  id: string;
  name: string;
  url: string;
  domain: string;
  /** 已保存的原始节点缓存数量；首次拉取失败且无缓存时为 null。 */
  nodeCount: number | null;
  syncState: SourceSyncState;
  /** 面向用户的拉取结果标签，例如「已同步」「拉取超时 · 正在使用缓存」「连接失败 · 暂无可用缓存」。 */
  syncMessage: string;
  /** 上次成功拉取并保存清单的时间（ISO 8601 UTC）；界面按 UTC+8 显示。 */
  lastSuccessAt: string | null;
  /** 最近一次失败原因；成功或尚未失败时为 null。 */
  errorMessage?: string | null;
  enabled: boolean;
  /** 最近一次单源更新/复测任务；关闭弹窗后重新打开仍据此恢复进度。 */
  updateTask: SourceUpdateTask | null;
}

export interface SourceInput {
  name: string;
  url: string;
}

export interface SourceActionResult {
  ok: boolean;
  source: SourceItem | null;
  /** 面向用户的结果说明（用于统一反馈）。 */
  message: string;
  /** 本次操作导致失效的已发单节点链接数量。 */
  invalidatedLinkCount: number;
  /** 是否需要重新生成受影响的单节点链接。 */
  requiresRegeneration: boolean;
}

/** 停用、删除或换链前的影响预览（只读，不修改数据）。 */
export interface SourceImpactPreview {
  sourceId: string;
  sourceName: string;
  action: SourceImpactAction;
  /** 影响范围说明：保留/清除哪些缓存、撤下哪些发布内容、是否影响其他来源。 */
  scopeText: string;
  /** 受影响/即将失效的已发单节点链接数量。 */
  invalidatedLinkCount: number;
  /** 受影响的已发布节点数量。 */
  affectedPublishedNodeCount: number;
  /** 是否需要重新生成受影响的单节点链接。 */
  requiresRegeneration: boolean;
  /** 重新生成要求说明。 */
  regenerationText: string;
  /** 面向用户的确认提示。 */
  message: string;
  /** 仅换链：新清单节点数与增删数量。 */
  change?: {
    nextNodeCount: number;
    removedNodeCount: number;
    addedNodeCount: number;
  };
}

/** 换链前对新链接的验证与影响预览结果（不修改来源数据）。 */
export interface ChangeLinkPreviewResult {
  ok: boolean;
  sourceId: string;
  preview: SourceImpactPreview | null;
  /** 验证通过时新清单的节点数。 */
  nextNodeCount: number;
  /** 面向用户的验证结果或失败原因说明。 */
  message: string;
}

/**
 * 订阅源业务区域（PH16）的接口边界。模拟实现见 `mock.ts`；
 * 联调真实后端时以同一接口替换 `createMockSourcesApi`，任务进度取自真实任务状态。
 * 所有写操作失败时抛出 ApiRequestError；操作结果内的 `ok=false` 表示已受理但业务未生效（例如换链验证失败）。
 */
export interface SourcesApi {
  list(): Promise<SourceItem[]>;
  create(input: SourceInput): Promise<SourceActionResult>;
  update(id: string, input: SourceInput): Promise<SourceActionResult>;
  remove(id: string): Promise<SourceActionResult>;
  /** 立即提交单源更新任务；只提交该源，同一来源已有未完成任务时返回同一任务（去重）。 */
  requestUpdate(id: string): Promise<SourceUpdateTask>;
  /** 查询指定来源最近一次单源更新任务，用于轮询进度与重开弹窗恢复进度。 */
  getUpdateTask(id: string): Promise<SourceUpdateTask | null>;
  /** 停用（保留缓存、停止检测和分发）或重新启用（先复测，通过后再分发）。 */
  setEnabled(id: string, enabled: boolean): Promise<SourceActionResult>;
  /** 停用或删除前的影响预览；只读，不修改数据。 */
  previewImpact(id: string, action: Exclude<SourceImpactAction, 'change_link'>): Promise<SourceImpactPreview>;
  /** 换链前拉取并校验候选链接（只读）；失败时返回未切换提示与原因。 */
  previewChangeLink(id: string, newUrl: string): Promise<ChangeLinkPreviewResult>;
}
