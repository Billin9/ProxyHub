import type { RegionLimit } from '@proxyhub/contracts';

export type SubscriptionClient = 'clash' | 'qx';

export interface TemplateCatalogEntry {
  files: string[];
  /** 模板文件名 → 该文件内可替换的代理集合/远程订阅项（单选）。 */
  targets: Record<string, string[]>;
}

export interface TemplateCatalog {
  clash: TemplateCatalogEntry;
  qx: TemplateCatalogEntry;
}

export interface ConfigSubscription {
  id: string;
  shortId: string;
  name: string;
  client: SubscriptionClient;
  file: string;
  target: string;
  limit: RegionLimit;
  link: string;
  createdAt: string;
}

export interface ConfigSubscriptionInput {
  name: string;
  client: SubscriptionClient;
  file: string;
  target: string;
  limit: RegionLimit;
}

/**
 * 配置订阅业务区域（PH18 接续区域）的接口边界。
 * 写操作携带幂等请求标识（requestId）；相同标识与内容的迟到重试必须返回同一记录。
 * 模拟实现见 `mock.ts`。
 */
export interface SubscriptionsApi {
  getTemplateCatalog(): Promise<TemplateCatalog>;
  list(): Promise<ConfigSubscription[]>;
  create(input: ConfigSubscriptionInput, requestId: string): Promise<ConfigSubscription>;
  rename(id: string, name: string): Promise<ConfigSubscription>;
  remove(id: string): Promise<void>;
}
