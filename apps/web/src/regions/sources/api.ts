export type SourceSyncState = 'ok' | 'failed_using_cache' | 'never_fetched' | 'failed_no_cache';

export interface SourceItem {
  id: string;
  name: string;
  url: string;
  domain: string;
  nodeCount: number | null;
  syncState: SourceSyncState;
  /** 面向用户的同步状态标签，例如「已同步」「拉取超时 · 正在使用缓存」。 */
  syncMessage: string;
  /** 上次成功拉取时间（ISO 8601 UTC）；界面按 UTC+8 显示。 */
  lastSuccessAt: string | null;
  errorMessage?: string | null;
  enabled: boolean;
}

export interface SourceInput {
  name: string;
  url: string;
}

/**
 * 订阅源业务区域（PH16 接续区域）的接口边界。
 * 模拟实现见 `mock.ts`；真实拉取、缓存、停用与单源更新由 PH16 接入。
 */
export interface SourcesApi {
  list(): Promise<SourceItem[]>;
  create(input: SourceInput): Promise<SourceItem>;
  update(id: string, input: SourceInput): Promise<SourceItem>;
  remove(id: string): Promise<void>;
  /** 立即更新单个订阅源；真实实现提交单源任务并返回该源最新状态。 */
  requestUpdate(id: string): Promise<SourceItem>;
}
