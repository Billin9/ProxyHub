import type { SourceListVersion, SourceId, TaskId } from '@proxyhub/contracts';
import type { CandidateNode, FormatAdapters } from '../nodes/index.ts';
import type {
  EgressTargetConfig,
  IsolatedProbeRequest,
  IsolatedProbeResult,
  LatencyTargetConfig,
  WebProbeContext,
  WebProbeResultLike,
} from '../probe/probe-attribution.ts';
import type { RawNode } from '../storage/index.ts';
import type { ExitLabeler } from './sanitized-sample.ts';

/**
 * 探测流水线默认配置（首版起始值，可在构造执行器时覆盖）：
 * - 轻量并发 12：同时进行的候选探测流水线数量上限（出口观测与 Mihomo 延迟共享该上限）；
 * - 浏览器并发 3：同时打开的 Gemini 页面数量上限；
 * - 同节点最多 1 页；
 * - 单页 30 秒试运行超时（超时归为暂时无法确认）。
 */
export const DEFAULT_LIGHTWEIGHT_CONCURRENCY = 12;
export const DEFAULT_BROWSER_CONCURRENCY = 3;
export const DEFAULT_UNKNOWN_RETRIES = 1;
export const DEFAULT_MAX_PAGES_PER_NODE = 1;
export const DEFAULT_PAGE_TIMEOUT_MS = 30_000;

/** 默认出口查询与统一延迟目标；真实部署需在获准环境核对可用性与 TLS 行为后再使用。 */
export const DEFAULT_EGRESS_TARGET_URL = 'https://api.ipify.org?format=json';
export const DEFAULT_LATENCY_TARGET_URL = 'https://www.google.com/generate_204';

export interface PipelineWebTarget {
  targetUrl?: string;
  /** 单页总超时（含浏览器启动、加载与交互）；缺省取执行器的 pageTimeoutMs（默认 30 秒）。 */
  timeoutMs?: number;
  settleMs?: number;
  probeText?: string;
  executablePath?: string;
  launchArgs?: readonly string[];
}

/** 一次探测使用的统一目标配置。 */
export interface PipelineTargets {
  egress: EgressTargetConfig;
  latency: LatencyTargetConfig;
  web?: PipelineWebTarget;
}

export const DEFAULT_PIPELINE_TARGETS: PipelineTargets = Object.freeze({
  egress: {
    url: DEFAULT_EGRESS_TARGET_URL,
    timeoutMs: 8_000,
  },
  latency: {
    url: DEFAULT_LATENCY_TARGET_URL,
    timeoutMs: 5_000,
  },
  web: {
    timeoutMs: DEFAULT_PAGE_TIMEOUT_MS,
  },
});

/** 单候选探测后端：通常由 MihomoProbeIsolator 或 NodeBindingManager 适配而来。 */
export interface NodeCandidateProber {
  probe(candidate: CandidateNode, request: IsolatedProbeRequest): Promise<IsolatedProbeResult>;
  /** 探测内核或绑定管理器是否已失败关闭；用于把内核异常退出上报为整轮中断。 */
  readonly failed?: boolean;
}

/** 页面探测实现；默认调用无头 Chromium 的 Gemini 提问界面探测。 */
export interface PageProbeParams {
  candidate: CandidateNode;
  proxyUrl: string;
  probeId: string;
  signal: AbortSignal;
  timeoutMs: number;
  target: ResolvedWebTarget;
  now: () => Date;
}

export type PageProbe = (params: PageProbeParams) => Promise<WebProbeResultLike>;

export interface ResolvedWebTarget {
  targetUrl: string;
  timeoutMs: number;
  settleMs?: number;
  probeText?: string;
  executablePath?: string;
  launchArgs?: readonly string[];
}

/** 页面探测包装：由执行器提供并发槽、同节点互斥与超时控制。 */
export type WebRun = (context: WebProbeContext) => Promise<WebProbeResultLike>;

export interface DetectCandidateOptions {
  taskId?: TaskId | null;
  sourceId: SourceId;
  listVersion: SourceListVersion;
  /** 从来源缓存清单读取的原始节点；与 candidate 二选一。 */
  rawNode?: RawNode;
  /** 已解析的候选节点；提供时不再从 rawNode 还原。 */
  candidate?: CandidateNode;
  targets: PipelineTargets;
  prober: NodeCandidateProber;
  resolveRegion?: (exitIp: string) => Promise<string | null>;
  formatAdapters?: FormatAdapters;
  /** 自定义页面步骤（由并发执行器注入并发槽与超时）；缺省使用默认无头浏览器探测。 */
  webRun?: WebRun;
  /** 归属检查完成时同步记录步骤结果，早于后续清理和可选地区查询。 */
  onRecord?: IsolatedProbeRequest['onRecord'];
  /** 外部取消信号（单项超时/任务取消）；中止后不再发起新步骤并尽快释放绑定。 */
  signal?: AbortSignal;
  pageTimeoutMs?: number;
  now?: () => Date;
  monitorIntervalMs?: number;
  nodeLabel?: string;
  exitLabeler?: ExitLabeler;
}
