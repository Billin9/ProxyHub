import type { IssuedLinkId, NodeKey, RequestId, ShortId, SourceId } from './ids.ts';
import type { RegionLimit } from './limits.ts';
import type { DistributionStateExample } from './examples.ts';
import type { PublishedNodeOrigin } from './publish.ts';

export const API_ERROR_CODES = [
  'INVALID_REQUEST',
  'INVALID_REQUEST_ID',
  'REQUEST_ID_CONFLICT',
  'INVALID_LIMIT',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'CSRF_REJECTED',
  'NOT_FOUND',
  'RESOURCE_REVOKED',
  'DISTRIBUTION_SUSPENDED',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'BASE_URL_REQUIRED',
  'NODE_NOT_ELIGIBLE',
  'SHADOWROCKET_UNSUPPORTED',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiError {
  code: ApiErrorCode;
  /** 面向用户的中文提示。 */
  message: string;
  details?: unknown;
}

/** 成功响应统一信封；requestId 与响应头 X-Request-Id 一致。 */
export interface ApiSuccess<T> {
  requestId: RequestId;
  data: T;
}

/** 失败响应统一信封；HTTP 状态码按语义使用 400/401/403/404/409/410/429/500。 */
export interface ApiFailure {
  requestId: RequestId;
  error: ApiError;
}

export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

export interface HealthData {
  service: 'proxyhub';
  status: 'ok';
  version: string;
  contractVersion: string;
  time: string;
}

export interface SampleLimits {
  presets: readonly RegionLimit[];
  default: RegionLimit;
  custom: 'positive_safe_integer';
}

export interface SampleData {
  contractVersion: string;
  limits: SampleLimits;
  shortIdExample: string;
  distributionExamples: DistributionStateExample[];
}

export type ApiIssuedLinkKind =
  | 'quick_provider'
  | 'quick_server_remote'
  | 'config_subscription'
  | 'config_provider'
  | 'shadowrocket_node';

export type ApiLinkClient = 'clash' | 'qx' | 'shadowrocket';

export type ApiLinkStatus =
  | 'valid'
  | 'revoked'
  | 'config_deleted'
  | 'source_unavailable'
  | 'node_ineligible'
  | 'suspended';

export interface ApiLinkNodeSummary {
  sourceId: SourceId;
  nodeKey: NodeKey;
  name: string;
  egressIp: string;
  regionCode: string;
  latencyMs: number;
  /** 节点在完整排名地区内的名次（从 1 开始，不按首页上限截断）。 */
  rank: number;
  origin: PublishedNodeOrigin;
  confirmedAt: string;
}

export interface ApiLinkSourceSummary {
  id: SourceId;
  name: string;
  enabled: boolean;
}

export interface ApiLinkConfigSummary {
  id: string;
  name: string;
  client: 'clash' | 'qx';
  regionLimit: RegionLimit;
  shortId: ShortId;
  deletedAt: string | null;
}

/** 管理端已签发链接视图：不含内部令牌字段；复制地址在 `url` 中（未配置基址时为 null）。 */
export interface IssuedLinkApiView {
  id: IssuedLinkId;
  kind: ApiIssuedLinkKind;
  client: ApiLinkClient;
  shortId: ShortId;
  url: string | null;
  createdAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
  status: ApiLinkStatus;
  valid: boolean;
  regionLimit: RegionLimit | null;
  configSubscriptionId: string | null;
  sourceId: SourceId | null;
  sourceName: string | null;
  nodeKey: NodeKey | null;
  nodeName: string | null;
  config: ApiLinkConfigSummary | null;
  source: ApiLinkSourceSummary | null;
  node: ApiLinkNodeSummary | null;
}

export interface QuickLinkIssueData {
  link: IssuedLinkApiView;
  url: string;
  /** 是否复用了已存在的有效地址。 */
  reused: boolean;
  /** 是否来自相同请求标识的幂等重放。 */
  replayed: boolean;
}

export interface ShadowrocketExportData {
  link: IssuedLinkApiView;
  url: string;
  reused: boolean;
  replayed: boolean;
  /** 当前节点是否可导出二维码导入数据；不兼容时为 false 且不签发链接。 */
  qrAvailable: boolean;
  /** 二维码导入数据（节点分享链接）；设备保存副本后无法远程撤回。 */
  qrPayload: string | null;
  qrUnavailableReason: string | null;
}

export interface RevokeLinkData {
  link: IssuedLinkApiView;
  /** 本次实际新撤销的链接记录标识（完整配置链接会同时包含其专属节点地址）。 */
  revokedLinkIds: IssuedLinkId[];
  /** 目标链接此前已撤销或删除，本次调用未产生新的撤销。 */
  alreadyRevoked: boolean;
}
