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
  'RECOVERY_ISOLATED',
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

/** 命名配置订阅可使用的客户端（模板格式与之一致）。 */
export type ApiConfigClient = 'clash' | 'qx';

/** 模板脱敏预览中的可替换目标：只含标签、行号与脱敏域名，不含完整 URL 或凭据。 */
export interface ApiTemplateTargetPreview {
  /** Clash 为集合名；QX 为 `line:<原文件物理行号>`。 */
  targetId: string;
  /** Clash 为集合名；QX 为「标签或无标签 · 第 N 行」。 */
  label: string;
  provider: string | null;
  tag: string | null;
  line: number;
  /** 例如 `subs.example.com/***`。 */
  maskedDomain: string;
}

export interface ApiTemplatePreview {
  format: ApiConfigClient;
  version: {
    sha256: string;
    templateVersionId: string | null;
    filename: string | null;
  };
  sizeBytes: number;
  bom: boolean;
  lineEndings: 'lf' | 'crlf' | 'mixed' | 'none';
  selectionMode: 'auto_select' | 'multi_select';
  /** 仅一个目标时的自动选中项；多个目标为 null（需用户单选）。 */
  autoSelectedTargetId: string | null;
  /** 本次预览选中的目标；未选择或多项未单选时为 null。 */
  selectedTargetId: string | null;
  selectedTarget: ApiTemplateTargetPreview | null;
  targets: ApiTemplateTargetPreview[];
  sourceCount: number;
  preservedSourceCount: number;
  targetCount: number;
  preservedTargetCount: number;
}

export interface ApiStoredTemplate {
  templateVersionId: string;
  filename: string;
  sha256: string;
  createdAt: string;
  preview: ApiTemplatePreview;
}

/** 按客户端分组的已保存模板版本；每个客户端内按创建时间倒序（最近保存的在前）。 */
export interface ApiTemplateCatalog {
  clash: { templates: ApiStoredTemplate[] };
  qx: { templates: ApiStoredTemplate[] };
}

export interface ApiConfigTemplateSummary {
  templateVersionId: string;
  filename: string;
  sha256: string;
  createdAt: string;
}

/** 命名配置订阅管理视图：不包含内部令牌字段，地址在 url 中（未配置可信基址时为 null）。 */
export interface ConfigSubscriptionApiView {
  id: string;
  shortId: ShortId;
  name: string;
  client: ApiConfigClient;
  templateVersionId: string;
  template: ApiConfigTemplateSummary;
  replacements: Record<string, unknown>;
  /** 不可变模板版本中选中的替换项；模板无法解析时为 null。 */
  target: ApiTemplateTargetPreview | null;
  regionLimit: RegionLimit;
  /** 固定完整配置地址（未配置基址时为 null）。 */
  subscriptionUrl: string | null;
  /** 专属节点订阅地址（未配置基址时为 null）。 */
  providerUrl: string | null;
  links: {
    subscription: IssuedLinkApiView | null;
    provider: IssuedLinkApiView | null;
  };
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  deletedReason: string | null;
}

/** 新建订阅时使用的模板：复用已保存版本，或随本次新订阅上传新文件。 */
export type ConfigTemplateInput =
  | { kind: 'stored'; templateVersionId: string }
  | { kind: 'upload'; filename: string; content: string };

export interface ConfigSubscriptionCreateRequest {
  /** 去掉首尾空格后不得为空，最长 60 个字符。 */
  name: string;
  client: ApiConfigClient;
  /** 省略时按客户端复用最近保存的模板（及最近一份配置的替换项）。 */
  template?: ConfigTemplateInput;
  /** 选中的替换项；模板只有一个目标时可省略并自动选中。 */
  targetId?: string;
  regionLimit: RegionLimit;
}

export type TemplatePreviewRequest =
  | {
      kind: 'stored';
      client: ApiConfigClient;
      templateVersionId: string;
      targetId?: string;
    }
  | {
      kind: 'upload';
      client: ApiConfigClient;
      filename: string;
      content: string;
      targetId?: string;
    };

export interface ConfigSubscriptionRenameRequest {
  name: string;
}

export interface ConfigSubscriptionDeleteRequest {
  /** 删除与撤销原因；缺省为 `user_deleted`。 */
  reason?: string;
}

export interface ConfigSubscriptionMutationData {
  config: ConfigSubscriptionApiView;
  /** 是否来自相同请求标识的幂等重放。 */
  replayed: boolean;
}

export interface ConfigSubscriptionDeleteData {
  config: ConfigSubscriptionApiView;
  /** 本次实际新撤销的链接记录标识（完整配置与其专属节点地址）。 */
  revokedLinkIds: IssuedLinkId[];
  /** 此前已删除，本次调用未产生新的撤销。 */
  alreadyDeleted: boolean;
  replayed: boolean;
}
