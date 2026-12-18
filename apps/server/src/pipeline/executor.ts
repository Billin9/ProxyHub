import type { DetectionTask, WebVerdict } from '@proxyhub/contracts';
import { createProbeNodeFromCandidate, type MihomoProbeIsolator } from '../probe/isolation.ts';
import type { NodeBindingManager } from '../probe/node-binding-manager.ts';
import {
  isTransientPageFailure,
  probeNodeIsolated,
  type IsolatedProbeRequest,
  type IsolatedProbeResult,
  type WebProbeContext,
  type WebProbeResultLike,
} from '../probe/probe-attribution.ts';
import type { CandidateNode, FormatAdapters } from '../nodes/index.ts';
import type {
  TaskExecutionResult,
  TaskExecutor,
  TaskExecutorContext,
} from '../scheduling/types.ts';
import { isStorageError, type ProxyHubStorage, type RawNode } from '../storage/index.ts';
import { BrowserPageGate, ItemBudget, type BrowserPageGateStats } from './concurrency.ts';
import {
  ExitLabeler,
  includeFirstAttempt,
  summarizeSamples,
  type SampleSummary,
  type SanitizedProbeSample,
} from './sanitized-sample.ts';
import {
  candidateFromRawNode,
  createTimedOutDetection,
  defaultPageProbe,
  detectNodeCandidate,
  resolveWebTarget,
} from './single-node.ts';
import {
  DEFAULT_BROWSER_CONCURRENCY,
  DEFAULT_LIGHTWEIGHT_CONCURRENCY,
  DEFAULT_MAX_PAGES_PER_NODE,
  DEFAULT_PAGE_TIMEOUT_MS,
  DEFAULT_UNKNOWN_RETRIES,
  type NodeCandidateProber,
  type PageProbe,
  type PipelineTargets,
} from './types.ts';

export interface DetectionPipelineExecutorOptions {
  storage: ProxyHubStorage;
  prober: NodeCandidateProber;
  targets: PipelineTargets;
  resolveRegion?: (exitIp: string) => Promise<string | null>;
  /** 轻量并发（同时进行的候选探测流水线数量），默认 12。 */
  lightweightConcurrency?: number;
  /** 整个候选最多复测一次，0 关闭。 */
  unknownRetries?: 0 | 1;
  /** 浏览器页面并发，默认 3。 */
  browserConcurrency?: number;
  /** 同一节点同时最多页面数，默认 1。 */
  maxPagesPerNode?: number;
  /** 单页超时（毫秒），默认 30_000。 */
  pageTimeoutMs?: number;
  formatAdapters?: FormatAdapters;
  /** 页面探测实现；默认使用无头 Chromium。测试或隔离环境可注入受控页面探测。 */
  pageProbe?: PageProbe;
  /** 每条成功入库结果对应的脱敏采样记录回调。 */
  onSample?: (sample: SanitizedProbeSample) => void;
  /** 每轮结束时回调本轮已入库的脱敏采样记录与汇总。 */
  onRunSamples?: (
    taskId: string,
    samples: SanitizedProbeSample[],
    summary: SampleSummary,
    stats: PipelineRunStats,
  ) => void;
  now?: () => Date;
  monitorIntervalMs?: number;
  /** 中止后等待底层探测关闭浏览器/连接并释放绑定的宽限（毫秒），默认 1000。 */
  abortGraceMs?: number;
}

/** 单轮探测的执行统计（脱敏数值，用于验证排队、超时与并发上限）。 */
export interface PipelineRunStats {
  jobCount: number;
  completedJobs: number;
  itemTimeouts: number;
  pageTimeouts: number;
  droppedStaleResults: number;
  maxActiveJobsObserved: number;
  browser: {
    maxPages: number;
    maxPagesPerNode: number;
    maxActivePagesObserved: number;
    maxActivePerNodeObserved: number;
    maxQueuedWaitersObserved: number;
    totalAcquired: number;
  };
}

export interface PipelineExecutorStats {
  activeRuns: number;
  activeJobs: number;
  maxActiveJobsObserved: number;
  completedJobs: number;
  recordedSamples: number;
  droppedStaleResults: number;
  itemTimeouts: number;
  pageTimeouts: number;
  browser: BrowserPageGateStats;
}

interface Job {
  firstAttempt?: SanitizedProbeSample;
  sourceId: string;
  listVersion: number;
  nodeKey: string;
  rawNode: RawNode;
  /** 能从原始节点还原时预先解析，页面步骤直接使用；还原失败走静态未知路径。 */
  candidate: CandidateNode | null;
  nodeLabel: string;
}

interface AttemptState {
  budget: ItemBudget;
  webMs: number | null;
  verifiedWeb: WebVerdict | null;
  retrySafe: boolean;
}

/** 新绑定复测白名单。归属异常、策略丢失、回显不符及未确认清理时一律停止。 */
function retryable(sample: SanitizedProbeSample, result: IsolatedProbeResult | null): boolean {
  if (sample.web?.kind !== 'unknown' || !result || result.error || result.releaseError) return false;
  if (result.binding && (!result.release?.released || result.release.portQuarantined)) return false;
  const reasons = result.unknownReasons;
  switch (sample.unknownReason) {
    case 'item_timeout':
      return reasons.every((reason) => reason === 'external_abort');
    case 'page_timeout':
    case 'page_network':
      return result.attribution === 'verified' && reasons.length === 0;
    case 'egress_timeout':
    case 'egress_network':
      return reasons.every((reason) => [
        'egress_before_unverified', 'request_timeout', 'request_network', 'http_502', 'http_503', 'http_504',
      ].includes(reason));
    default:
      return false;
  }
}

interface RunState {
  kernelFailed: boolean;
  fatalError: unknown | null;
  maxActiveJobs: number;
}

function positiveInteger(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result < 1) {
    throw new RangeError(`${label}必须为正整数`);
  }
  return result;
}

function positiveTimeout(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (typeof result !== 'number' || !Number.isFinite(result) || result <= 0) {
    throw new RangeError(`${label}必须为正的有限毫秒数`);
  }
  return result;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    timer.unref?.();
  });
}

async function waitBounded<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), Math.max(1, ms));
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 由 MihomoProbeIsolator 适配单候选探测后端。 */
export function createIsolatorProber(isolator: MihomoProbeIsolator): NodeCandidateProber {
  return {
    probe(candidate: CandidateNode, request: IsolatedProbeRequest): Promise<IsolatedProbeResult> {
      return isolator.probeNode(createProbeNodeFromCandidate(candidate), request);
    },
    get failed(): boolean {
      return isolator.kernel.failed || isolator.manager.failed;
    },
  };
}

export interface ManagerProberOptions {
  /** 额外报告内核失败关闭；缺省读取 manager.failed。 */
  isFailed?: () => boolean;
}

/** 由 NodeBindingManager 与 probeNodeIsolated 适配单候选探测后端（测试或自定义编排使用）。 */
export function createManagerProber(
  manager: NodeBindingManager,
  options: ManagerProberOptions = {},
): NodeCandidateProber {
  return {
    probe(candidate: CandidateNode, request: IsolatedProbeRequest): Promise<IsolatedProbeResult> {
      return probeNodeIsolated(manager, createProbeNodeFromCandidate(candidate), request);
    },
    get failed(): boolean {
      return options.isFailed?.() ?? manager.failed;
    },
  };
}

/**
 * 受控并发检测执行器（实现 PH15 `TaskExecutor`，供 PH23 接入调度器）：
 * - 读取任务启动时快照中的来源清单版本，逐候选绑定来源/节点/版本；
 * - 静态不兼容与转换异常不进入探测，直接产出未观测记录；
 * - 兼容候选经单节点流程（出口前 → 匿名页面 → 出口后 → Mihomo 延迟）探测；
 * - 轻量并发默认 12、浏览器并发默认 3、同节点最多 1 页、单页默认 30 秒超时；
 * - 通过 `context.recordProbeResults` 即时入库，任务中止后与配置已替换的迟到结果不入库；
 * - 每条入库结果产出脱敏采样记录。
 */
export class DetectionPipelineExecutor implements TaskExecutor {
  private readonly storage: ProxyHubStorage;
  private readonly prober: NodeCandidateProber;
  private readonly targets: PipelineTargets;
  private readonly resolveRegion: ((exitIp: string) => Promise<string | null>) | undefined;
  private readonly lightweightConcurrency: number;
  private readonly unknownRetries: 0 | 1;
  private readonly browserGate: BrowserPageGate;
  private readonly pageTimeoutMs: number;
  private readonly formatAdapters: FormatAdapters | undefined;
  private readonly pageProbe: PageProbe;
  private readonly onSample: ((sample: SanitizedProbeSample) => void) | undefined;
  private readonly onRunSamples:
    | ((
        taskId: string,
        samples: SanitizedProbeSample[],
        summary: SampleSummary,
        stats: PipelineRunStats,
      ) => void)
    | undefined;
  private readonly now: () => Date;
  private readonly monitorIntervalMs: number | undefined;
  private readonly abortGraceMs: number;
  private readonly cleanupGraceMs: number;

  private activeRuns = 0;
  private activeJobs = 0;
  private maxActiveJobsObserved = 0;
  private completedJobs = 0;
  private recordedSamples = 0;
  private droppedStaleResults = 0;
  private itemTimeouts = 0;
  private pageTimeouts = 0;

  constructor(options: DetectionPipelineExecutorOptions) {
    if (!options || !options.storage) throw new TypeError('检测执行器需要存储实例');
    if (!options || !options.prober || typeof options.prober.probe !== 'function') {
      throw new TypeError('检测执行器需要探测后端');
    }
    if (!options.targets || !options.targets.egress || !options.targets.latency) {
      throw new TypeError('检测执行器需要出口与延迟目标配置');
    }
    this.storage = options.storage;
    this.prober = options.prober;
    this.targets = options.targets;
    this.resolveRegion = options.resolveRegion;
    this.lightweightConcurrency = positiveInteger(
      options.lightweightConcurrency,
      DEFAULT_LIGHTWEIGHT_CONCURRENCY,
      '轻量并发',
    );
    this.unknownRetries = options.unknownRetries ?? DEFAULT_UNKNOWN_RETRIES;
    if (this.unknownRetries !== 0 && this.unknownRetries !== 1) throw new RangeError('复测次数仅支持 0 或 1');
    if (options.maxPagesPerNode !== undefined && options.maxPagesPerNode !== 1) {
      throw new RangeError('单节点同时仅允许 1 页');
    }
    this.browserGate = new BrowserPageGate({
      maxPages: positiveInteger(
        options.browserConcurrency,
        DEFAULT_BROWSER_CONCURRENCY,
        '浏览器并发',
      ),
      maxPagesPerNode: DEFAULT_MAX_PAGES_PER_NODE,
    });
    this.pageTimeoutMs = positiveTimeout(
      options.pageTimeoutMs ?? options.targets.web?.timeoutMs,
      DEFAULT_PAGE_TIMEOUT_MS,
      '单页超时',
    );
    this.formatAdapters = options.formatAdapters;
    this.pageProbe =
      options.pageProbe ?? ((params) => defaultPageProbe(params));
    this.onSample = options.onSample;
    this.onRunSamples = options.onRunSamples;
    this.now = options.now ?? (() => new Date());
    this.monitorIntervalMs = options.monitorIntervalMs;
    this.abortGraceMs = positiveTimeout(options.abortGraceMs, 1_000, '中止清理宽限');
    // 外层等待需覆盖页面清理宽限与绑定释放，确保 whenIdle 不会早于连接回收完成。
    this.cleanupGraceMs = this.abortGraceMs + 2_500;
  }

  get stats(): PipelineExecutorStats {
    return {
      activeRuns: this.activeRuns,
      activeJobs: this.activeJobs,
      maxActiveJobsObserved: this.maxActiveJobsObserved,
      completedJobs: this.completedJobs,
      recordedSamples: this.recordedSamples,
      droppedStaleResults: this.droppedStaleResults,
      itemTimeouts: this.itemTimeouts,
      pageTimeouts: this.pageTimeouts,
      browser: this.browserGate.stats,
    };
  }

  /** 等待当前执行轮次与所有探测清理结束（任务中断后的连接/绑定回收也计入）。 */
  async whenIdle(): Promise<void> {
    while (
      this.activeRuns > 0 ||
      this.activeJobs > 0 ||
      this.browserGate.stats.activePages > 0 ||
      this.browserGate.stats.queuedWaiters > 0
    ) {
      await delay(5);
    }
  }

  async run(context: TaskExecutorContext): Promise<TaskExecutionResult> {
    this.activeRuns += 1;
    const state: RunState = { kernelFailed: false, fatalError: null, maxActiveJobs: 0 };
    const before = {
      completedJobs: this.completedJobs,
      itemTimeouts: this.itemTimeouts,
      pageTimeouts: this.pageTimeouts,
      droppedStaleResults: this.droppedStaleResults,
      browserAcquired: this.browserGate.stats.totalAcquired,
    };
    let jobCount = 0;
    const controller = new AbortController();
    const onTaskAbort = (): void => controller.abort();
    if (context.signal.aborted) controller.abort();
    else context.signal.addEventListener('abort', onTaskAbort, { once: true });
    const samples: SanitizedProbeSample[] = [];
    let jobs: Job[] = [];
    try {
      jobs = this.buildJobs(context);
      jobCount = jobs.length;
      if (jobs.length > 0 && !controller.signal.aborted && !this.isProberFailed()) {
        const labeler = new ExitLabeler();
        let nextIndex = 0;
        const worker = async (): Promise<void> => {
          for (;;) {
            if (controller.signal.aborted || state.kernelFailed || state.fatalError !== null) {
              return;
            }
            if (nextIndex >= jobs.length) return;
            const job = jobs[nextIndex++]!;
            try {
              const firstAttempt = await this.processJob(job, context, controller.signal, labeler, samples, state);
              // 复测放在所有首测之后，继续共用同一组 worker 和页面槽位。
              if (firstAttempt) jobs.push({ ...job, firstAttempt });
            } catch (error) {
              state.fatalError = error;
              controller.abort();
              return;
            }
            if (state.kernelFailed) return;
          }
        };
        const workerCount = Math.min(this.lightweightConcurrency, jobs.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      } else if (this.isProberFailed()) {
        state.kernelFailed = true;
      }
    } finally {
      context.signal.removeEventListener('abort', onTaskAbort);
      try {
        const browser = this.browserGate.stats;
        this.onRunSamples?.(context.task.id, samples, summarizeSamples(samples), {
          jobCount,
          completedJobs: this.completedJobs - before.completedJobs,
          itemTimeouts: this.itemTimeouts - before.itemTimeouts,
          pageTimeouts: this.pageTimeouts - before.pageTimeouts,
          droppedStaleResults: this.droppedStaleResults - before.droppedStaleResults,
          maxActiveJobsObserved: state.maxActiveJobs,
          browser: {
            maxPages: browser.maxPages,
            maxPagesPerNode: browser.maxPagesPerNode,
            maxActivePagesObserved: browser.maxActivePagesObserved,
            maxActivePerNodeObserved: browser.maxActivePerNodeObserved,
            maxQueuedWaitersObserved: browser.maxQueuedWaitersObserved,
            totalAcquired: browser.totalAcquired - before.browserAcquired,
          },
        });
      } catch {
        // 采样回调异常不影响任务收尾。
      }
      this.activeRuns -= 1;
    }
    if (state.fatalError !== null) throw state.fatalError;
    if (state.kernelFailed) return { endReason: 'engine_exit' };
    return { endReason: 'normal' };
  }

  private buildJobs(context: TaskExecutorContext): Job[] {
    const task: DetectionTask = context.task;
    const jobs: Job[] = [];
    for (const snapshot of task.sourceSnapshots) {
      if (!snapshot.enabled || snapshot.listVersion < 1) continue;
      let list;
      try {
        list = this.storage.sources.getSourceListVersion(snapshot.sourceId, snapshot.listVersion);
      } catch (error) {
        if (isStorageError(error) && error.code === 'NOT_FOUND') continue;
        throw error;
      }
      for (const rawNode of list.nodes) {
        const restored = candidateFromRawNode(snapshot.sourceId, rawNode);
        jobs.push({
          sourceId: snapshot.sourceId,
          listVersion: snapshot.listVersion,
          nodeKey: rawNode.nodeKey,
          rawNode,
          candidate: restored.ok ? restored.node : null,
          nodeLabel: `N${jobs.length + 1}`,
        });
      }
    }
    return jobs;
  }

  private isRunActive(context: TaskExecutorContext, runSignal: AbortSignal): boolean {
    return !runSignal.aborted && context.isActive();
  }

  private isProberFailed(): boolean {
    return this.prober.failed === true;
  }

  private async processJob(
    job: Job,
    context: TaskExecutorContext,
    runSignal: AbortSignal,
    labeler: ExitLabeler,
    samples: SanitizedProbeSample[],
    state: RunState,
  ): Promise<SanitizedProbeSample | void> {
    if (!this.isRunActive(context, runSignal)) return;
    if (this.isProberFailed()) {
      state.kernelFailed = true;
      return;
    }
    if (job.firstAttempt) {
      const source = this.storage.sources.getSource(job.sourceId);
      if (!source?.enabled || source.listVersion !== job.listVersion) {
        this.droppedStaleResults += 1;
        return;
      }
    }
    this.activeJobs += 1;
    if (this.activeJobs > this.maxActiveJobsObserved) {
      this.maxActiveJobsObserved = this.activeJobs;
    }
    if (this.activeJobs > state.maxActiveJobs) {
      state.maxActiveJobs = this.activeJobs;
    }
    const startedAt = performance.now();
    const itemController = new AbortController();
    const stopped = Promise.withResolvers<'aborted' | 'timeout'>();
    const stop = (reason: 'aborted' | 'timeout'): void => {
      if (itemController.signal.aborted) return;
      if (reason === 'timeout') this.itemTimeouts += 1;
      stopped.resolve(reason);
      itemController.abort();
    };
    const onRunAbort = (): void => stop('aborted');
    runSignal.addEventListener('abort', onRunAbort, { once: true });
    const attempt: AttemptState = {
      budget: new ItemBudget(context.itemTimeoutMs, () => stop('timeout')),
      webMs: null,
      verifiedWeb: null,
      retrySafe: true,
    };
    try {
      const webRun = this.createWebRun(job, itemController.signal, attempt);
      const detectionPromise = detectNodeCandidate({
        taskId: context.task.id,
        sourceId: job.sourceId,
        listVersion: job.listVersion,
        rawNode: job.rawNode,
        ...(job.candidate !== null ? { candidate: job.candidate } : {}),
        nodeLabel: job.nodeLabel,
        targets: this.targets,
        prober: this.prober,
        ...(this.resolveRegion !== undefined ? { resolveRegion: this.resolveRegion } : {}),
        ...(this.formatAdapters !== undefined ? { formatAdapters: this.formatAdapters } : {}),
        webRun,
        onRecord: (record) => {
          if (record.kind !== 'web' || record.attribution !== 'verified' || !record.verifiedWeb) return;
          if (itemController.signal.aborted || attempt.budget.exhausted) return;
          // 只保存截止前已确认的网页结论。页面超时或短暂网络故障仍由有界复测策略处理。
          if (record.verifiedWeb.reason !== 'timeout' && !record.transientPageFailure) {
            attempt.verifiedWeb = { ...record.verifiedWeb };
          }
        },
        signal: itemController.signal,
        pageTimeoutMs: this.pageTimeoutMs,
        now: this.now,
        ...(this.monitorIntervalMs !== undefined
          ? { monitorIntervalMs: this.monitorIntervalMs }
          : {}),
        exitLabeler: labeler,
      });
      const outcome = await Promise.race([detectionPromise, stopped.promise]);
      attempt.budget.close();
      if (outcome === 'aborted' || !this.isRunActive(context, runSignal)) {
        await waitBounded(detectionPromise, this.cleanupGraceMs);
        return;
      }

      // 即使事件循环繁忙、计时器尚未触发，也拒收超过有效预算的结果。
      const timedOut = outcome === 'timeout' || attempt.budget.exhausted;
      if (timedOut) stop('timeout');
      const settled = timedOut ? await waitBounded(detectionPromise, this.cleanupGraceMs) : outcome;
      if (!this.isRunActive(context, runSignal)) return;
      if (this.isProberFailed()) {
        state.kernelFailed = true;
        return;
      }
      const elapsedMs = Math.round(performance.now() - startedAt);
      const detection = timedOut ? createTimedOutDetection({
        taskId: context.task.id,
        sourceId: job.sourceId,
        listVersion: job.listVersion,
        rawNode: job.rawNode,
        nodeLabel: job.nodeLabel,
        now: this.now,
        elapsedMs,
        verifiedWeb: attempt.verifiedWeb,
      }) : outcome;
      const { sample } = detection;
      if (sample.timing) {
        // 超时后仅接收清理完成的成本，不接收迟到的网页、出口或延迟观测。
        if (timedOut && settled?.sample.timing) {
          sample.requestCounts = settled.sample.requestCounts;
          sample.timing = { ...settled.sample.timing, mihomoLatencyMs: null };
        }
        if (attempt.webMs !== null) {
          sample.timing.queueWaitMs = attempt.budget.queueWaitMs;
          sample.timing.webMs = attempt.webMs;
        }
        sample.timing.totalMs = elapsedMs;
      }
      if (job.firstAttempt) {
        includeFirstAttempt(sample, job.firstAttempt);
      } else if (
        this.unknownRetries && attempt.retrySafe &&
        (!timedOut || (this.targets.latency.prefilterMaxMs ?? 0) === 0) &&
        retryable(sample, settled?.probeResult ?? null)
      ) {
        return sample;
      }

      try {
        context.recordProbeResults({
          sourceId: job.sourceId,
          listVersion: job.listVersion,
          records: [
            {
              assessment: detection.assessment,
              diagnostics: { retryCount: sample.retryCount, unknownReason: sample.unknownReason, timing: sample.timing },
              observedAt: detection.observedAt,
              nonSelectedReason: detection.nonSelectedReason,
            },
          ],
        });
      } catch (error) {
        if (
          isStorageError(error) &&
          (error.code === 'TASK_CLOSED' ||
            error.code === 'STATE_CONFLICT' ||
            error.code === 'SOURCE_DISABLED' ||
            error.code === 'VERSION_CONFLICT' ||
            error.code === 'NOT_FOUND' ||
            error.code === 'ALREADY_EXISTS')
        ) {
          // 任务已结束、来源已停用/换版或节点已被替换：迟到/过期结果不入库，也不输出采样记录。
          this.droppedStaleResults += 1;
          return;
        }
        throw error;
      }
      this.completedJobs += 1;
      this.recordedSamples += 1;
      samples.push(detection.sample);
      try {
        this.onSample?.(detection.sample);
      } catch {
        // 采样回调异常不影响入库。
      }
    } finally {
      attempt.budget.close();
      runSignal.removeEventListener('abort', onRunAbort);
      this.activeJobs -= 1;
    }
  }

  private createWebRun(
    job: Job,
    itemSignal: AbortSignal,
    attempt: AttemptState,
  ): (context: WebProbeContext) => Promise<WebProbeResultLike> {
    return async (context) => {
      attempt.budget.pause();
      const release = await this.browserGate.acquire(job.nodeKey, AbortSignal.any([context.signal, itemSignal]));
      attempt.budget.resume();
      if (release === null) return this.abortedPageResult();
      const start = performance.now();
      try {
        const page = await this.executePageWithTimeout(job, context, itemSignal, attempt);
        // 确定性结论不能因后续清理耗尽单项预算而触发复测。
        if (!itemSignal.aborted && (
          page.verdict.kind === 'restricted' ||
          (page.verdict.kind === 'unknown' && page.verdict.reason !== 'timeout' && !isTransientPageFailure(page))
        )) {
          attempt.retrySafe = false;
        }
        return page;
      } finally {
        attempt.webMs = (attempt.webMs ?? 0) + Math.round(performance.now() - start);
        release();
      }
    };
  }

  private abortedPageResult(): WebProbeResultLike {
    return {
      verdict: { kind: 'unknown', reason: 'load_failed', observedAt: this.now().toISOString() },
      evidence: { durationMs: 0, usedProxy: true, httpStatus: null },
    };
  }

  private async executePageWithTimeout(
    job: Job,
    context: WebProbeContext,
    itemSignal: AbortSignal,
    attempt: AttemptState,
  ): Promise<WebProbeResultLike> {
    const target = resolveWebTarget(this.targets, this.pageTimeoutMs);
    const timeoutMs = target.timeoutMs;
    const startedAt = Date.now();
    const nowIso = (): string => this.now().toISOString();
    if (context.signal.aborted || itemSignal.aborted) {
      return {
        verdict: { kind: 'unknown', reason: 'load_failed', observedAt: nowIso() },
        evidence: { durationMs: 0, usedProxy: true, httpStatus: null },
      };
    }
    const inner = new AbortController();
    let timedOut = false;
    let aborted = false;
    let timer: NodeJS.Timeout | null = null;
    const cleanupListeners: Array<() => void> = [];
    const listenAbort = (signal: AbortSignal, listener: () => void): void => {
      if (signal.aborted) {
        listener();
        return;
      }
      signal.addEventListener('abort', listener, { once: true });
      cleanupListeners.push(() => signal.removeEventListener('abort', listener));
    };
    const pagePromise: Promise<WebProbeResultLike> = Promise.resolve()
      .then(() => {
        if (job.candidate === null) {
          return {
            verdict: { kind: 'unknown' as const, reason: 'load_failed' as const, observedAt: nowIso() },
            evidence: { durationMs: 0, usedProxy: true, httpStatus: null },
          };
        }
        return this.pageProbe({
          candidate: job.candidate,
          proxyUrl: context.proxyUrl,
          probeId: context.probeId,
          signal: inner.signal,
          timeoutMs,
          target,
          now: this.now,
        });
      })
      .catch(() => ({
        verdict: { kind: 'unknown' as const, reason: 'load_failed' as const, observedAt: nowIso() },
        evidence: { durationMs: Date.now() - startedAt, usedProxy: true, httpStatus: null },
      }));
    const timeoutPromise = new Promise<WebProbeResultLike>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        inner.abort();
        resolve({
          verdict: { kind: 'unknown', reason: 'timeout', observedAt: nowIso() },
          evidence: { durationMs: Date.now() - startedAt, usedProxy: true, httpStatus: null },
        });
      }, Math.max(1, timeoutMs));
      timer.unref?.();
    });
    const abortPromise = new Promise<WebProbeResultLike>((resolve) => {
      let handled = false;
      const onAbort = (): void => {
        if (handled) return;
        handled = true;
        aborted = true;
        inner.abort();
        resolve({
          verdict: { kind: 'unknown', reason: 'load_failed', observedAt: nowIso() },
          evidence: { durationMs: Date.now() - startedAt, usedProxy: true, httpStatus: null },
        });
      };
      listenAbort(context.signal, onAbort);
      listenAbort(itemSignal, onAbort);
    });
    try {
      const result = await Promise.race([pagePromise, timeoutPromise, abortPromise]);
      if (timer !== null) clearTimeout(timer);
      if (!aborted && result.verdict.reason === 'timeout') this.pageTimeouts += 1;
      if (timedOut || aborted) {
        // 宽限结束仍未确认页面关闭时，拒绝复测，避免同时打开第二页。
        if (!await waitBounded(pagePromise, this.abortGraceMs)) attempt.retrySafe = false;
      }
      return result;
    } finally {
      if (timer !== null) clearTimeout(timer);
      for (const cleanup of cleanupListeners) cleanup();
    }
  }
}
