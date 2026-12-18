import type {
  ApiHomeSourceSummary,
  CarryOverReason,
  ProbeSummary,
  RegionLimit,
  SuspensionReason,
  SuspensionScope,
  TaskId,
} from '@proxyhub/contracts';

/** 客户端类型：Clash / Mihomo 与 Quantumult X。 */
export type ClientKind = 'clash' | 'qx';

export type PublishedOrigin = 'current_round' | 'carried_over';

export interface HomeNode {
  id: string;
  name: string;
  egressIp: string;
  latencyMs: number;
  origin: PublishedOrigin;
  /** ISO 8601 UTC：本轮确认或上次通过的时间。 */
  confirmedAt: string;
  /** 节点所属来源；用于小火箭链接的「来源」展示与管理链接按来源核对。 */
  sourceId: string;
  sourceName: string;
  /** 小火箭单节点导出是否可用；不兼容时为 false 并给出禁用原因。 */
  shadowrocketAvailable: boolean;
  shadowrocketDisabledReason?: string | null;
}

export interface HomeRegionRejections {
  restricted: number;
  unknown: number;
  /** 可访问但出口无法核实（可选，缺省按 0 计）。 */
  egressUnverifiable?: number;
  egressChanged: number;
  latencyFailed: number;
  latencyOverThreshold: number;
  /** 转换器异常（可选，缺省按 0 计）。 */
  conversionError?: number;
  duplicate: number;
}

export interface HomeRegionData {
  regionCode: string;
  regionName: string;
  /** 该地区完整合格排名（按延迟升序），界面按当前上限截取前 N 个。 */
  nodes: HomeNode[];
  /** 本地区未入选原因明细；每条候选只计一个最终原因。 */
  rejected: HomeRegionRejections;
}

export type HomeDistributionState =
  | 'published'
  | 'published_empty'
  | 'unpublished'
  | 'carried_over'
  | 'suspended';

export interface HomeRoundStats {
  probe?: ProbeSummary;
  /** 本轮实际检测的节点数；单源任务只统计该源，不等于当前分发数。 */
  checkedCount: number;
  webAccessibleCount: number;
  webRestrictedCount: number;
  webUnknownCount: number;
  /** 可访问但出口地区未知的数量，只列入汇总，不归入任何地区卡片。 */
  unlocatedCount: number;
  /** 可访问但出口无法核实（可选，缺省按 0 计）。 */
  egressUnverifiableCount?: number;
  egressChangedCount: number;
  latencyFailedCount: number;
  latencyOverThresholdCount: number;
  /** 可访问但转换器异常（可选，缺省按 0 计）。 */
  conversionErrorCount?: number;
  /** 静态不兼容（明确落选，可选，缺省按 0 计）。 */
  protocolIncompatibleCount?: number;
  duplicateEgressCount: number;
  /** 去重后的完整合格排名节点数（与当前上限无关）。 */
  rankedNodeCount: number;
  regionCount: number;
}

/** 本轮实际执行范围；单源任务需要与当前分发数分开展示。 */
export type HomeRoundScope =
  | { kind: 'full' }
  | { kind: 'sources'; sourceIds: string[]; sourceNames?: string[] };

export interface HomeCarryOver {
  count: number;
  sourceIds: string[];
  sourceNames?: string[];
  earliestConfirmedAt: string;
  reasons: CarryOverReason[];
}

export interface HomeSuspension {
  scope: SuspensionScope;
  reason: SuspensionReason;
  /** 面向用户的中文原因说明。 */
  message: string;
  since: string;
  /** 受影响来源的名称（scope 为 sources 时用于界面展示）。 */
  sourceNames?: string[];
  /** 受影响链接的短编号或说明（scope 为 resources 时用于界面展示）。 */
  resourceLabels?: string[];
}

/** 原链接失效后用缓存清单复测并已产生新结果的说明。 */
export interface HomeCacheRetest {
  sourceIds: string[];
  sourceNames?: string[];
  failedReason?: string | null;
  passed: boolean;
}

/** 从未成功发布结果时的三种引导原因：添加、启用或更换来源重试。 */
export type HomeUnpublishedReason = 'no_sources' | 'all_disabled' | 'no_cache_failed';

export interface HomeSnapshot {
  limit: RegionLimit;
  state: HomeDistributionState;
  resultTaskId: TaskId | null;
  sourceSummaries: ApiHomeSourceSummary[];
  prefilterMaxLatencyMs: number;
  regions: HomeRegionData[];
  stats: HomeRoundStats;
  /** 本轮实际范围；全量或指定来源。 */
  scope: HomeRoundScope;
  /** 沿用旧结果摘要；本轮无沿用项时为 null。 */
  carryOver: HomeCarryOver | null;
  /** 暂停分发信息；仅 state 为 suspended 时存在。 */
  suspension: HomeSuspension | null;
  /** 缓存复测通过说明；未使用缓存复测时为 null。 */
  cacheRetest: HomeCacheRetest | null;
  /** 未发布时的引导原因。 */
  unpublishedReason: HomeUnpublishedReason | null;
  /** 最近一次成功发布（含空结果）时间；未发布为 null。 */
  publishedAt: string | null;
}

export interface NodeExportInfo {
  nodeId: string;
  name: string;
  egressIp: string;
  /** 已签发的小火箭单节点链接记录标识。 */
  linkId: string;
  /** 用于在管理链接中区分的短编号。 */
  shortId: string;
  sourceId: string;
  sourceName: string;
  /** 单节点订阅链接（不是二维码内容）。 */
  url: string;
  qrAvailable: boolean;
  /** 二维码导入数据（当前节点分享链接）；不可用时为 null。 */
  qrPayload: string | null;
  qrUnavailableReason?: string | null;
}

/** 已签发且仍有效的快捷节点订阅或小火箭单节点订阅记录。 */
export type IssuedLinkKind = 'quick_provider' | 'quick_server_remote' | 'shadowrocket_node';

export interface IssuedLinkBase {
  id: string;
  kind: IssuedLinkKind;
  client: ClientKind | 'shadowrocket';
  shortId: string;
  url: string;
  createdAt: string;
}

export interface IssuedQuickLink extends IssuedLinkBase {
  kind: 'quick_provider' | 'quick_server_remote';
  client: ClientKind;
  regionLimit: RegionLimit;
}

export interface IssuedNodeLink extends IssuedLinkBase {
  kind: 'shadowrocket_node';
  client: 'shadowrocket';
  sourceId: string;
  sourceName: string;
  nodeId: string;
  nodeName: string;
}

export type IssuedLink = IssuedQuickLink | IssuedNodeLink;

/**
 * 首页/优选节点业务区域（PH17）的接口边界。
 * 模拟实现见 `mock.ts`；接入真实后端时以同一接口替换 `createMockHomeApi`。
 */
export interface HomeApi {
  getSnapshot(): Promise<HomeSnapshot>;
  /** 保存首页的个人上限偏好；返回服务端接受的值。无效输入由调用方校验并保留原值。 */
  setLimit(limit: RegionLimit): Promise<RegionLimit>;
  /** 按当前上限取得或复用客户端快捷地址；同一客户端与上限重复调用返回同一有效地址。 */
  getQuickLink(client: ClientKind): Promise<string>;
  /** 取得单个节点的 Shadowrocket 导出信息；同一节点有效期内重复调用不更换地址。 */
  getNodeExport(nodeId: string): Promise<NodeExportInfo>;
  /** 列出已签发且仍有效的链接，与首页当前上限无关。 */
  listLinks(): Promise<IssuedLink[]>;
  /** 按记录标识撤销一条已发链接；撤销后原地址永久失效。 */
  revokeLink(id: string): Promise<void>;
  requestRefresh(): Promise<{ accepted: boolean }>;
}
