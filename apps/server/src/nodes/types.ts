import type {
  EgressObservation,
  LatencyObservation,
  NodeKey,
  RankingEligibility,
  SourceId,
} from '@proxyhub/contracts';

/** 三种客户端：Clash Provider、QX Server Remote 与 Shadowrocket 单节点导出。 */
export const NODE_CLIENTS = ['clash', 'qx', 'shadowrocket'] as const;
export type NodeClient = (typeof NODE_CLIENTS)[number];

export const CLIENT_LABELS: Readonly<Record<NodeClient, string>> = {
  clash: 'Clash Provider',
  qx: 'QX Server Remote',
  shadowrocket: 'Shadowrocket 单节点',
};

/** 各客户端提供的格式；QX 只提供全量格式，不提供单节点导出。 */
export const CLIENT_FORMATS: Readonly<
  Record<NodeClient, { readonly fullSubscription: boolean; readonly singleNodeExport: boolean }>
> = {
  clash: { fullSubscription: true, singleNodeExport: false },
  qx: { fullSubscription: true, singleNodeExport: false },
  shadowrocket: { fullSubscription: false, singleNodeExport: true },
};

/** 已纳入兼容表的协议；不在其中的协议按明确不兼容处理。 */
export const KNOWN_PROTOCOLS = [
  'ss',
  'vmess',
  'trojan',
  'vless',
  'hysteria2',
  'wireguard',
  'anytls',
] as const;
export type KnownProtocol = (typeof KNOWN_PROTOCOLS)[number];

/** 两种全量订阅都能表达的核心协议。 */
export type FullSubscriptionProtocol = 'ss' | 'vmess' | 'trojan' | 'vless' | 'anytls';

export type RawProxy = Record<string, unknown>;

/** 规范化后的候选节点。显示名不参与身份摘要；连接参数原样保存在 params 中以便转换与审计。 */
export interface CandidateNode {
  readonly sourceId: SourceId;
  readonly nodeKey: NodeKey;
  readonly name: string;
  readonly protocol: string;
  readonly server: string;
  readonly port: number;
  /** 除 name/type/server/port 外的全部连接参数（保留原始值，结构校验已确认类型）。 */
  readonly params: Readonly<Record<string, unknown>>;
  /** 原始条目（只读参考）。 */
  readonly raw: Readonly<RawProxy>;
}

export type StructuralIssueCode =
  | 'missing_proxies_list'
  | 'invalid_proxy_list'
  | 'invalid_proxy_entry'
  | 'missing_required_field'
  | 'invalid_field_type'
  | 'invalid_name'
  | 'invalid_server'
  | 'invalid_protocol'
  | 'invalid_port';

export interface StructuralIssue {
  code: StructuralIssueCode;
  /** 字段名（不含字段值，避免把凭据写进错误信息）。 */
  field?: string;
  /** 在 proxies 列表中的下标。 */
  index?: number;
  message: string;
}

/** 结构损坏、必填字段缺失或清单截断：整源拒收，保留旧缓存。 */
export type ProxyListParseResult =
  | { ok: true; nodes: CandidateNode[] }
  | { ok: false; kind: 'structural'; message: string; issues: StructuralIssue[] };

export type IncompatibilityCode =
  | 'protocol_unsupported'
  | 'parameter_unsupported'
  | 'parameter_value_unsupported'
  | 'parameter_not_representable';

/** 某项明确无法由指定客户端无损表达。 */
export interface NodeCompatibilityFailure {
  client: NodeClient;
  code: IncompatibilityCode;
  protocol: string;
  parameter?: string;
  message: string;
}

/** 转换器遇到已知不兼容时抛出；其他异常视为转换器异常（conversion_error）。 */
export class NodeCompatibilityError extends Error {
  readonly failure: NodeCompatibilityFailure;

  constructor(failure: NodeCompatibilityFailure) {
    super(failure.message);
    this.name = 'NodeCompatibilityError';
    this.failure = failure;
  }
}

export interface ConversionOptions {
  /** 输出显示名覆盖（例如同名节点消歧后的名称）。 */
  displayName?: string;
}

export type ShadowrocketConversionOptions = ConversionOptions;

export type ClientCheckResult =
  | { status: 'ok' }
  | {
      status: 'incompatible';
      code: IncompatibilityCode;
      message: string;
      parameter?: string;
    }
  | { status: 'conversion_failed'; message: string };

export type ShadowrocketDisabledCode = IncompatibilityCode | 'conversion_failed';

export interface ShadowrocketDisabledReason {
  code: ShadowrocketDisabledCode;
  message: string;
  protocol: string;
  parameter?: string;
}

export interface ShadowrocketEnabledExport {
  enabled: true;
  /** Shadowrocket 单节点分享链接，同时用作二维码导入数据。 */
  uri: string;
  /** 二维码导入数据：扫描后保存当前节点配置，无法远程撤回。 */
  qrPayload: string;
  /** 单节点订阅内容：Base64 编码的单条分享链接（小火箭订阅链接返回体）。 */
  subscriptionContent: string;
}

export interface ShadowrocketDisabledExport {
  enabled: false;
  disabledReason: ShadowrocketDisabledReason;
}

export type ShadowrocketSingleNodeExport = ShadowrocketEnabledExport | ShadowrocketDisabledExport;

/** 静态格式评估阶段的观测占位：尚未探测的出口与延迟一律为未观测。 */
export interface FormatObservations {
  web: null;
  egress: EgressObservation;
  latency: LatencyObservation;
}

export interface NodeFormatEvaluation {
  nodeKey: NodeKey;
  name: string;
  protocol: string;
  /** 排名资格：两种全量格式均可无损表达才 eligible。 */
  eligibility: RankingEligibility;
  clients: Readonly<Record<NodeClient, ClientCheckResult>>;
  /** 小火箭单节点导出结果；不兼容时包含禁用原因，且不影响两种全量订阅。 */
  shadowrocketExport: ShadowrocketSingleNodeExport;
  observations: FormatObservations;
}

/** 测试或上层故障注入用：默认使用真实转换器。 */
export interface FormatAdapters {
  clash?: (node: CandidateNode, options?: ConversionOptions) => unknown;
  qx?: (node: CandidateNode, options?: ConversionOptions) => unknown;
  shadowrocket?: (
    node: CandidateNode,
    options?: ShadowrocketConversionOptions,
  ) => ShadowrocketSingleNodeExport;
}
