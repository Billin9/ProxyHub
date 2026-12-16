import type { NodeKey, SourceId, SourceListVersion } from './ids.ts';

export type SourceFetchState = 'never_fetched' | 'ok' | 'failed_using_cache' | 'failed_no_cache';

export const SOURCE_FETCH_STATE_LABELS: Readonly<Record<SourceFetchState, string>> = {
  never_fetched: '待同步',
  ok: '已同步',
  failed_using_cache: '拉取失败 · 正在使用缓存',
  failed_no_cache: '拉取失败 · 暂无可用缓存',
};

/**
 * 订阅源拉取状态。来源拉取成功时间（lastSuccessAt）与优选结果发布时间（publishedAt）分别记录：
 * 使用缓存完成新一轮检测并发布时只更新 publishedAt，lastSuccessAt 与失败提示保持不变。
 */
export interface SourceFetchStatus {
  state: SourceFetchState;
  usingCache: boolean;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  error: { code: string; message: string } | null;
}

/** 来源与清单版本。 */
export interface SourceVersion {
  sourceId: SourceId;
  listVersion: SourceListVersion;
}

/** 任务启动或发布核对时读取的来源快照；来源是否存在由记录本身体现。 */
export interface SourceSnapshot extends SourceVersion {
  enabled: boolean;
}

/** 节点引用：来源 + 清单版本 + 稳定节点标识。 */
export interface NodeRef extends SourceVersion {
  nodeKey: NodeKey;
}
