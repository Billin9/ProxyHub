import type {
  IssuedLinkId,
  NodeKey,
  PublishedNodeOrigin,
  RegionLimit,
  RequestId,
  ShortId,
  SourceId,
} from '@proxyhub/contracts';
import type {
  ClientKind,
  ConfigSubscriptionRecord,
  IssuedLinkKind,
  IssuedLinkRecord,
  JsonValue,
  LinkClient,
} from '../storage/index.ts';

export interface IdempotencyKey {
  method: string;
  path: string;
}

export interface LinkServiceOptions {
  /** 部署者指定的访问基址（http:// 或 https://，由 PROXYHUB_PUBLIC_BASE_URL 规范化得到）；未配置时不能签发/复制链接地址。 */
  baseUrl?: string;
  /** 仅测试或扩展使用：覆盖默认的令牌、短编号与内部标识生成器。 */
  ids?: Partial<{
    token: () => string;
    shortId: () => ShortId;
    id: () => string;
  }>;
  /** 完整配置渲染器；PH21 可注入模板解析器生成的字节范围替换实现。 */
  configRenderer?: ConfigRenderer;
  now?: () => string;
}

export interface QuickLinkInput {
  client: ClientKind;
  regionLimit: RegionLimit;
  requestId?: RequestId | null;
  idempotency?: IdempotencyKey;
  createdAt?: string;
}

export interface LinkWithUrl {
  link: IssuedLinkRecord;
  url: string;
  /** 是否复用了已存在的有效地址（而非新建）。 */
  reused: boolean;
  /** 是否来自相同请求标识的幂等重放。 */
  replayed: boolean;
}

export interface ShadowrocketLinkInput {
  sourceId: SourceId;
  nodeKey: NodeKey;
  requestId?: RequestId | null;
  idempotency?: IdempotencyKey;
  createdAt?: string;
}

export interface QuickLinkResult {
  link: IssuedLinkRecord;
  url: string;
  /** 是否复用了已存在的有效地址（而非新建）。 */
  reused: boolean;
  /** 是否来自相同请求标识的幂等重放。 */
  replayed: boolean;
}

export interface ShadowrocketLinkResult extends QuickLinkResult {
  qrAvailable: boolean;
  /** 二维码导入数据（节点分享链接，含节点连接凭据）；不可用时为 null。 */
  qrPayload: string | null;
  qrUnavailableReason: string | null;
}

export interface CreateConfigLinksInput {
  id?: string;
  name: string;
  client: ClientKind;
  templateVersionId: string;
  replacements: JsonValue;
  regionLimit: RegionLimit;
  requestId?: RequestId | null;
  idempotency?: IdempotencyKey;
  /** 可选：调用方提供的语义请求摘要（例如上传模板内容的摘要）；用于相同请求标识的幂等核对。 */
  idempotencyHash?: string;
  createdAt?: string;
}

export interface ConfigLinksResult {
  config: ConfigSubscriptionRecord;
  subscriptionLink: IssuedLinkRecord;
  providerLink: IssuedLinkRecord;
  subscriptionUrl: string;
  providerUrl: string;
  /** 是否来自相同请求标识的幂等重放；重放时返回当前记录状态（可能已删除/撤销）。 */
  replayed: boolean;
}

export interface RevokeLinkInput {
  linkId: IssuedLinkId;
  reason?: string;
  revokedAt?: string;
  requestId?: RequestId | null;
}

export interface RevokeLinkResult {
  link: IssuedLinkRecord;
  revokedLinks: IssuedLinkRecord[];
}

export type LinkViewStatus =
  | 'valid'
  | 'revoked'
  | 'config_deleted'
  | 'source_unavailable'
  | 'node_ineligible'
  | 'suspended';

export interface LinkSourceSummary {
  id: SourceId;
  name: string;
  enabled: boolean;
}

export interface LinkNodeSummary {
  sourceId: SourceId;
  nodeKey: NodeKey;
  name: string;
  egressIp: string;
  regionCode: string;
  latencyMs: number;
  /** 该节点在完整排名地区内的名次（从 1 开始，不按首页上限截断）。 */
  rank: number;
  origin: PublishedNodeOrigin;
  confirmedAt: string;
}

export interface LinkView {
  link: IssuedLinkRecord;
  /** 基于访问基址的订阅地址；未配置基址时为 null。 */
  url: string | null;
  valid: boolean;
  status: LinkViewStatus;
  configSubscription: ConfigSubscriptionRecord | null;
  source: LinkSourceSummary | null;
  node: LinkNodeSummary | null;
  /** 小火箭链接用于确认提示的节点名（当前排名名优先，其次签发时快照）。 */
  nodeName: string | null;
}

export interface ListLinksOptions {
  kind?: IssuedLinkKind;
  client?: LinkClient;
  configSubscriptionId?: string;
  sourceId?: SourceId;
  includeRevoked?: boolean;
}

export interface ConfigRenderInput {
  config: ConfigSubscriptionRecord;
  template: Uint8Array;
  providerUrl: string;
  providerLink: IssuedLinkRecord;
}

export type ConfigRenderer = (input: ConfigRenderInput) => Uint8Array | string;

export type SubscriptionDeniedReason =
  | 'invalid_token'
  | 'unknown_token'
  | 'kind_mismatch'
  | 'revoked'
  | 'config_deleted'
  | 'source_unavailable'
  | 'node_ineligible'
  | 'shadowrocket_unsupported'
  | 'suspended'
  | 'base_url_required'
  | 'render_unavailable';

export interface SubscriptionDenied {
  ok: false;
  status: 404 | 503;
  /** 对外错误码：撤销/不存在/跨资源统一 404，不暴露令牌是否存在。 */
  code: 'NOT_FOUND' | 'DISTRIBUTION_SUSPENDED' | 'INTERNAL_ERROR';
  message: string;
  reason: SubscriptionDeniedReason;
  headers: Readonly<Record<string, string>>;
}

export interface SubscriptionPayload {
  ok: true;
  kind: IssuedLinkKind;
  link: IssuedLinkRecord;
  configSubscription: ConfigSubscriptionRecord | null;
  contentType: string;
  body: string | Uint8Array;
  headers: Readonly<Record<string, string>>;
}

export type SubscriptionAccessResult = SubscriptionPayload | SubscriptionDenied;
