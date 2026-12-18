import type {
  CarryOverReason,
  CarryOverSummary,
  ConfigSubscriptionId,
  DetectionTask,
  DetectionTrigger,
  DistributionState,
  DistributionStatus,
  EgressObservation,
  IssuedLinkId,
  LatencyObservation,
  NodeAssessment,
  NodeKey,
  NodeRef,
  NonSelectedReason,
  ProbeDiagnostics,
  PublishBatch,
  PublishBatchDecision,
  PublishedNode,
  PublishedRegion,
  RankingEligibility,
  RegionLimit,
  RequestId,
  RoundStats,
  ShortId,
  SourceFetchState,
  SourceFetchStatus,
  SourceId,
  SourceListVersion,
  SourceSnapshot,
  SuspensionInfo,
  SuspensionScope,
  TaskEndReason,
  TaskId,
  TaskScope,
  TaskStatus,
  WebVerdict,
} from '@proxyhub/contracts';
import type { JsonObject, JsonValue } from './validation.ts';

export type {
  CarryOverReason,
  CarryOverSummary,
  DetectionTask,
  DetectionTrigger,
  DistributionState,
  DistributionStatus,
  EgressObservation,
  LatencyObservation,
  NodeAssessment,
  NonSelectedReason,
  PublishBatch,
  PublishBatchDecision,
  PublishedNode,
  PublishedRegion,
  RankingEligibility,
  RoundStats,
  SourceFetchState,
  SourceFetchStatus,
  SourceSnapshot,
  SuspensionInfo,
  SuspensionScope,
  TaskEndReason,
  TaskId,
  TaskScope,
  TaskStatus,
  WebVerdict,
};
export type { JsonObject, JsonValue };

export type ClientKind = 'clash' | 'qx';
export const CLIENT_KINDS: readonly ClientKind[] = ['clash', 'qx'];

/**
 * 原始节点条目：保留原始域名与全部连接参数。
 * connection 为完整的原始连接参数对象（协议、服务器、端口、凭据、TLS/传输等），
 * nodeKey 由连接参数摘要生成，与显示名无关。
 */
export interface RawNode {
  nodeKey: NodeKey;
  name: string;
  protocol: string;
  /** 原始服务器域名或 IP，原样保存，不做解析或替换。 */
  server: string;
  port: number;
  connection: JsonObject;
}

/** 写入原始清单时提交的节点；nodeKey 必填，其余字段由解析模块提供。 */
export type RawNodeInput = RawNode;

export interface RawNodeList {
  sourceId: SourceId;
  listVersion: SourceListVersion;
  fetchedAt: string;
  nodes: RawNode[];
}

export interface SourceRecord {
  id: SourceId;
  name: string;
  /** 完整订阅链接（可能含凭据）；不得写入日志。 */
  url: string;
  enabled: boolean;
  listVersion: SourceListVersion;
  fetchStatus: SourceFetchStatus;
  createdAt: string;
  updatedAt: string;
}

export interface SourceListMetadata {
  sourceId: SourceId;
  listVersion: SourceListVersion;
  fetchedAt: string;
  storedAt: string;
  nodeCount: number;
  sha256: string;
  byteLength: number;
}

export interface StoredSourceList extends SourceListMetadata {
  nodes: RawNode[];
}

export interface ReplaceSourceListInput {
  sourceId: SourceId;
  /** 发起拉取时读取的清单版本；与当前版本不一致时拒绝写入。 */
  expectedListVersion: SourceListVersion;
  fetchedAt: string;
  nodes: readonly RawNodeInput[];
  /** 若提供，必须与当前订阅链接完全一致，否则视为过期拉取。 */
  expectedUrl?: string;
  /** 若提供，仅在清单成功保存的同一事务中切换订阅链接。 */
  newUrl?: string;
  storedAt?: string;
}

export interface ReplaceSourceListResult {
  source: SourceRecord;
  list: SourceListMetadata;
  previousListVersion: SourceListVersion;
}

export interface RecordFetchFailureInput {
  sourceId: SourceId;
  /** 发起拉取时读取的清单版本；版本已变化时拒绝写入。 */
  expectedListVersion: SourceListVersion;
  attemptAt: string;
  error: { code: string; message: string };
}

export interface CreateSourceInput {
  id?: SourceId;
  name: string;
  url: string;
  enabled?: boolean;
  createdAt?: string;
}

export interface UpdateSourceNameInput {
  sourceId: SourceId;
  name: string;
  updatedAt?: string;
}

export interface SetSourceEnabledInput {
  sourceId: SourceId;
  enabled: boolean;
  updatedAt?: string;
}

export interface DeleteSourceInput {
  sourceId: SourceId;
  revokedAt?: string;
  reason?: string;
  requestId?: RequestId | null;
}

export interface DeleteSourceResult {
  sourceId: SourceId;
  deleted: boolean;
  revokedLinkIds: IssuedLinkId[];
}

export interface RecordProbeInput {
  diagnostics?: ProbeDiagnostics;
  assessment: NodeAssessment;
  observedAt?: string;
  nonSelectedReason?: NonSelectedReason | null;
}

export interface RecordProbeResultsInput {
  taskId: TaskId;
  sourceId: SourceId;
  listVersion: SourceListVersion;
  records: readonly RecordProbeInput[];
  recordedAt?: string;
}

export interface RecordProbeResultsResult {
  probeCount: number;
  candidateCount: number;
}

export interface StoredProbeRecord {
  diagnostics?: ProbeDiagnostics;
  taskId: TaskId;
  sourceId: SourceId;
  listVersion: SourceListVersion;
  nodeKey: NodeKey;
  nodeName: string;
  web: WebVerdict | null;
  egress: EgressObservation;
  latency: LatencyObservation;
  eligibility: RankingEligibility;
  nonSelectedReason: NonSelectedReason | null;
  observedAt: string;
  createdAt: string;
}

/** 去重前的合格候选（网页可访问、出口可核实且一致、地区已知、延迟有效）。 */
export interface StoredCandidate {
  taskId: TaskId;
  node: NodeRef;
  name: string;
  egressIp: string;
  regionCode: string;
  latencyMs: number;
  confirmedAt: string;
}

export interface StartTaskInput {
  taskId: TaskId;
  startedAt?: string;
  /** 任务启动时读取的最新来源启用状态与清单版本；提供时与状态切换在同一事务写入。 */
  sourceSnapshots?: SourceSnapshot[];
}

export interface AddMergedRequestIdsInput {
  taskId: TaskId;
  requestIds: readonly RequestId[];
  updatedAt?: string;
}

export interface CancelQueuedTaskInput {
  taskId: TaskId;
  finishedAt?: string;
  updatedAt?: string;
}

/** 单源请求提交时记录的目标来源版本，用于同源同版本去重。 */
export interface TaskRequestTarget {
  sourceId: SourceId;
  listVersion: SourceListVersion;
}

/** 持久化的任务请求记录；任务状态由关联的 detection_tasks 推导。 */
export interface TaskRequestRecord {
  id: RequestId;
  scope: TaskScope;
  trigger: DetectionTrigger;
  requestedAt: string;
  targets: TaskRequestTarget[];
  taskId: TaskId | null;
  mergedIntoTaskId: TaskId | null;
  /** 仅用于未关联任务即结束的请求（如等待期间来源被删除或停用）。 */
  endReason: TaskEndReason | null;
  updatedAt: string;
}

export interface CreateTaskRequestInput {
  id?: RequestId;
  scope: TaskScope;
  trigger: DetectionTrigger;
  requestedAt?: string;
  targets?: readonly TaskRequestTarget[];
  taskId?: TaskId | null;
  mergedIntoTaskId?: TaskId | null;
  endReason?: TaskEndReason | null;
  updatedAt?: string;
}

export interface AttachTaskRequestsInput {
  requestIds: readonly RequestId[];
  taskId: TaskId;
  /** 未提供时保留原值；单源请求被全量任务覆盖时传入全量任务标识。 */
  mergedIntoTaskId?: TaskId | null;
  updatedAt?: string;
}

export interface FinishTaskRequestInput {
  requestId: RequestId;
  endReason: TaskEndReason;
  updatedAt?: string;
}

export interface FinishTaskInput {
  taskId: TaskId;
  finishedAt?: string;
  endReason: DetectionTask['endReason'];
  updatedAt?: string;
}

export interface DistributionSnapshot {
  generation: number;
  status: DistributionStatus;
}

export interface CommitPublishResult {
  generation: number;
  batch: PublishBatch;
  status: DistributionStatus;
}

export interface CommitPublishBatchInput {
  expectedGeneration: number;
  batch: PublishBatch;
  updatedAt?: string;
}

export interface SetRunningTaskInput {
  taskId: TaskId | null;
  expectedGeneration: number;
  updatedAt?: string;
}

export interface UpdateSuspensionInput {
  suspension: SuspensionInfo | null;
  expectedGeneration: number;
  updatedAt?: string;
}

export interface AdminCredentialRecord {
  passwordHash: string;
  updatedAt: string;
}

export interface SetAdminCredentialResult {
  credential: AdminCredentialRecord;
  revokedSessionCount: number;
}

export interface AdminSessionRecord {
  id: string;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  /** 是否勾选「保持登录 30 天」。 */
  remember: boolean;
  revokedAt: string | null;
}

export interface CreateAdminSessionInput {
  id?: string;
  tokenHash: string;
  createdAt?: string;
  expiresAt: string;
  remember?: boolean;
}

export interface TemplateVersionRecord {
  id: string;
  client: ClientKind;
  filename: string;
  sha256: string;
  byteLength: number;
  createdAt: string;
}

export interface CreateTemplateVersionInput {
  id?: string;
  client: ClientKind;
  filename: string;
  content: Uint8Array | string;
  createdAt?: string;
}

export interface ConfigSubscriptionRecord {
  id: string;
  name: string;
  client: ClientKind;
  templateVersionId: string;
  replacements: JsonValue;
  regionLimit: RegionLimit;
  shortId: ShortId;
  requestId: RequestId | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  deletedReason: string | null;
}

export interface CreateConfigSubscriptionInput {
  id?: string;
  name: string;
  client: ClientKind;
  templateVersionId: string;
  replacements: JsonValue;
  regionLimit: RegionLimit;
  shortId: ShortId;
  requestId?: RequestId | null;
  createdAt?: string;
}

export interface RenameConfigSubscriptionInput {
  id: string;
  name: string;
  updatedAt?: string;
}

export interface DeleteConfigSubscriptionInput {
  id: string;
  revokedAt?: string;
  reason: string;
  requestId?: RequestId | null;
}

export interface DeleteConfigSubscriptionResult {
  subscription: ConfigSubscriptionRecord;
  revokedLinks: IssuedLinkRecord[];
}

export const ISSUED_LINK_KINDS = [
  'quick_provider',
  'quick_server_remote',
  'config_provider',
  'config_subscription',
  'shadowrocket_node',
] as const;

export type IssuedLinkKind = (typeof ISSUED_LINK_KINDS)[number];
export type LinkClient = ClientKind | 'shadowrocket';

export interface IssuedLinkRecord {
  id: IssuedLinkId;
  kind: IssuedLinkKind;
  client: LinkClient;
  /** 高熵随机令牌（可能出现在订阅地址中）；不得写入日志。 */
  token: string;
  shortId: ShortId;
  regionLimit: RegionLimit | null;
  sourceId: SourceId | null;
  nodeKey: NodeKey | null;
  configSubscriptionId: string | null;
  requestId: RequestId | null;
  metadata: JsonValue | null;
  createdAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

export interface IssueIssuedLinkInput {
  id?: IssuedLinkId;
  kind: IssuedLinkKind;
  client: LinkClient;
  token: string;
  shortId: ShortId;
  regionLimit?: RegionLimit | null;
  sourceId?: SourceId | null;
  nodeKey?: NodeKey | null;
  configSubscriptionId?: string | null;
  requestId?: RequestId | null;
  metadata?: JsonValue | null;
  createdAt?: string;
}

export interface ListIssuedLinksOptions {
  includeRevoked?: boolean;
  kind?: IssuedLinkKind;
  configSubscriptionId?: string;
  sourceId?: SourceId;
}

export interface RevokeIssuedLinkInput {
  id: IssuedLinkId;
  revokedAt?: string;
  reason: string;
  requestId?: RequestId | null;
}

export interface RevokeIssuedLinkResult {
  link: IssuedLinkRecord;
  revokedLinks: IssuedLinkRecord[];
}

export interface RevocationRecord {
  seq: number;
  resourceType: 'issued_link' | 'config_subscription';
  resourceId: string;
  reason: string;
  revokedAt: string;
  requestId: RequestId | null;
}

export interface HomePreferencesRecord {
  regionLimit: RegionLimit;
  updatedAt: string | null;
}

export interface SetHomeRegionLimitInput {
  regionLimit: RegionLimit;
  updatedAt?: string;
}

export interface IdempotencyRecord {
  requestId: RequestId;
  method: string;
  path: string;
  requestHash: string;
  responseStatus: number;
  response: JsonValue;
  resourceType: string | null;
  resourceId: string | null;
  createdAt: string;
}

export interface SaveIdempotencyRecordInput {
  requestId: RequestId;
  method: string;
  path: string;
  requestHash: string;
  responseStatus: number;
  response: JsonValue;
  resourceType?: string | null;
  resourceId?: string | null;
  createdAt?: string;
}

export interface MetaRecord {
  key: string;
  value: string;
  updatedAt: string;
}

/** 旧备份恢复隔离状态；isolated 为 true 时服务拒绝一切对外请求。 */
export type RecoveryAction = 'reissued' | 'restored';

export interface RecoveryStateRecord {
  isolated: boolean;
  isolatedAt: string | null;
  isolatedReason: string | null;
  /** 最近一次成功完成的恢复动作：换发新链接或按可信记录还原。 */
  lastAction: RecoveryAction | null;
  lastActionAt: string | null;
  lastSummary: JsonValue | null;
  updatedAt: string;
}

/** 外部可信状态记录中的安全相关数据快照（不含模板与原始节点缓存）。 */
export interface RecoveryTrustedCredential {
  passwordHash: string;
  updatedAt: string;
}

export interface RecoveryRevokedToken {
  token: string;
  issuedLinkId: IssuedLinkId;
  revokedAt: string;
}

export interface RecoveryDeletedConfig {
  id: ConfigSubscriptionId;
  deletedAt: string;
  deletedReason: string;
  deletedRequestId: RequestId | null;
}

export interface RecoveryTrustedPayload {
  credential: RecoveryTrustedCredential | null;
  sessions: AdminSessionRecord[];
  issuedLinks: IssuedLinkRecord[];
  revokedTokens: RecoveryRevokedToken[];
  revocationRecords: RevocationRecord[];
  deletedConfigs: RecoveryDeletedConfig[];
}
