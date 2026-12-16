import type { RegionLimit } from '@proxyhub/contracts';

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
}

export interface HomeRegionRejections {
  restricted: number;
  unknown: number;
  egressChanged: number;
  latencyFailed: number;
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
  checkedCount: number;
  webAccessibleCount: number;
  webRestrictedCount: number;
  webUnknownCount: number;
  unlocatedCount: number;
  egressChangedCount: number;
  latencyFailedCount: number;
  duplicateEgressCount: number;
  rankedNodeCount: number;
  regionCount: number;
}

export interface HomeSnapshot {
  limit: RegionLimit;
  state: HomeDistributionState;
  regions: HomeRegionData[];
  stats: HomeRoundStats;
  /** 沿用旧版等提示（可选，模拟接口暂不使用）。 */
  carryOverNote?: string | null;
  suspensionMessage?: string | null;
}

export interface NodeExportInfo {
  nodeId: string;
  name: string;
  egressIp: string;
  url: string;
  qrAvailable: boolean;
}

/**
 * 首页/优选节点业务区域（PH17 接续区域）的接口边界。
 * 模拟实现见 `mock.ts`；接入真实后端时以同一接口替换 `createMockHomeApi`。
 */
export interface HomeApi {
  getSnapshot(): Promise<HomeSnapshot>;
  /** 保存首页的个人上限偏好；返回服务端接受的值。无效输入由调用方校验并保留原值。 */
  setLimit(limit: RegionLimit): Promise<RegionLimit>;
  /** 按当前上限取得或复用客户端快捷地址；同一客户端与上限重复调用返回同一地址。 */
  getQuickLink(client: ClientKind): Promise<string>;
  /** 取得单个节点的 Shadowrocket 导出链接；同一节点重复调用不更换地址。 */
  getNodeExport(nodeId: string): Promise<NodeExportInfo>;
  requestRefresh(): Promise<{ accepted: boolean }>;
}
