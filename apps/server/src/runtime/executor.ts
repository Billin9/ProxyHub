import net from 'node:net';
import type { TaskExecutor } from '../scheduling/index.ts';
import type { ProxyHubStorage } from '../storage/index.ts';
import {
  DetectionPipelineExecutor,
  type PageProbe,
  type PipelineRunStats,
  type SanitizedProbeSample,
  type SampleSummary,
} from '../pipeline/index.ts';
import type { NodeCandidateProber } from '../pipeline/types.ts';
import { createProbeNodeFromCandidate, MihomoProbeIsolator } from '../probe/isolation.ts';
import type { ProbeRuntimeConfig } from './config.ts';

export interface RuntimeExecutorOptions {
  storage: ProxyHubStorage;
  config: ProbeRuntimeConfig;
  /** 测试注入：覆盖默认真实探测后端或页面探测实现。 */
  prober?: NodeCandidateProber;
  pageProbe?: PageProbe;
  resolveRegion?: (exitIp: string) => Promise<string | null>;
  onSample?: (sample: SanitizedProbeSample) => void;
  onRunSamples?: (
    taskId: string,
    samples: SanitizedProbeSample[],
    summary: SampleSummary,
    stats: PipelineRunStats,
  ) => void;
  now?: () => Date;
}

export interface RuntimeExecutorHandle {
  executor: TaskExecutor;
  /** 等待当前执行轮次与探测清理完成。 */
  whenIdle(): Promise<void>;
  /** 关闭探测内核与浏览器资源。 */
  close(): Promise<void>;
  /** 测试或健康检查：读取底层流水线统计（可用时）。 */
  stats(): unknown;
}

function isValidIp(value: string): boolean {
  return net.isIP(value) !== 0;
}

function parseRegionResponse(body: string): string | null {
  const trimmed = body.trim();
  if (trimmed === '') return null;
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toLowerCase();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const key of ['country_code', 'countryCode', 'region_code', 'regionCode', 'country', 'region']) {
        const value = parsed[key];
        if (typeof value === 'string' && /^[A-Za-z]{2}$/.test(value.trim())) {
          return value.trim().toLowerCase();
        }
      }
    } catch {
      return null;
    }
  }
  const match = /(?:^|[^A-Za-z])([A-Za-z]{2})(?:$|[^A-Za-z])/.exec(trimmed);
  return match === null ? null : (match[1] ?? '').toLowerCase() || null;
}

export function createGeoipResolver(
  template: string,
  timeoutMs: number,
): (exitIp: string) => Promise<string | null> {
  const cache = new Map<string, string | null>();
  return async (exitIp: string): Promise<string | null> => {
    if (!isValidIp(exitIp)) return null;
    if (cache.has(exitIp)) return cache.get(exitIp) ?? null;
    let result: string | null = null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
    timer.unref?.();
    try {
      const url = template.replaceAll('{ip}', encodeURIComponent(exitIp));
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { accept: 'application/json, text/plain;q=0.9' },
        redirect: 'error',
      });
      if (response.ok) {
        result = parseRegionResponse(await response.text());
      }
    } catch {
      result = null;
    } finally {
      clearTimeout(timer);
    }
    if (cache.size > 10_000) cache.clear();
    cache.set(exitIp, result);
    return result;
  };
}

/**
 * 真实探测运行时：把 Mihomo 隔离内核、无头 Chromium 页面探测与受控并发执行器接入调度器。
 * 内核在首次执行任务时惰性启动；启动失败按整轮内核异常处理（不直连、不绕过）。
 */
export function createRuntimeExecutor(options: RuntimeExecutorOptions): RuntimeExecutorHandle {
  const { config, storage } = options;
  let isolator: MihomoProbeIsolator | null = null;
  let startPromise: Promise<void> | null = null;
  let closed = false;

  const resolveRegion =
    options.resolveRegion ??
    (config.geoipUrlTemplate !== null
      ? createGeoipResolver(config.geoipUrlTemplate, config.geoipTimeoutMs)
      : undefined);

  const buildIsolator = (): MihomoProbeIsolator => {
    isolator = new MihomoProbeIsolator({
      binaryPath: config.mihomoBinaryPath,
      workDir: config.mihomoWorkDir,
      ipv6: config.ipv6,
      logLevel: config.mihomoLogLevel,
      ...(config.allowedAddresses.length > 0
        ? { allowedAddresses: config.allowedAddresses }
        : {}),
    });
    return isolator;
  };

  let prober: NodeCandidateProber;
  if (options.prober !== undefined) {
    prober = options.prober;
  } else {
    const ensureStarted = async (): Promise<void> => {
      if (closed) throw new Error('探测运行时已关闭');
      if (isolator === null) buildIsolator();
      if (startPromise === null) {
        startPromise = isolator!.start().catch((error: unknown) => {
          startPromise = null;
          throw error;
        });
      }
      await startPromise;
    };
    prober = {
      async probe(candidate, request) {
        await ensureStarted();
        return isolator!.probeNode(createProbeNodeFromCandidate(candidate), request);
      },
      get failed() {
        return isolator?.kernel.failed === true || isolator?.manager.failed === true;
      },
    };
  }

  const targets = {
    egress: {
      url: config.egressUrl,
      timeoutMs: config.egressTimeoutMs,
      requireProbeIdEcho: config.egressRequireProbeIdEcho,
    },
    latency: {
      url: config.latencyUrl,
      timeoutMs: config.latencyTimeoutMs,
      prefilterMaxMs: config.prefilterMaxLatencyMs,
    },
    web: {
      targetUrl: config.geminiUrl,
      timeoutMs: config.pageTimeoutMs,
      ...(config.chromiumExecutablePath === null
        ? {}
        : { executablePath: config.chromiumExecutablePath }),
      ...(config.chromiumIgnoreCertificateErrors
        ? { launchArgs: ['--ignore-certificate-errors'] }
        : {}),
    },
  };

  const pipeline = new DetectionPipelineExecutor({
    storage,
    prober,
    targets,
    ...(resolveRegion === undefined ? {} : { resolveRegion }),
    lightweightConcurrency: config.lightweightConcurrency,
    browserConcurrency: config.browserConcurrency,
    unknownRetries: config.unknownRetries,
    maxPagesPerNode: config.maxPagesPerNode,
    pageTimeoutMs: config.pageTimeoutMs,
    ...(options.pageProbe === undefined ? {} : { pageProbe: options.pageProbe }),
    ...(options.onSample === undefined ? {} : { onSample: options.onSample }),
    ...(options.onRunSamples === undefined ? {} : { onRunSamples: options.onRunSamples }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  const executor: TaskExecutor = {
    async run(context) {
      if (options.prober === undefined) {
        if (closed) return { endReason: 'engine_exit' };
        if (isolator === null) buildIsolator();
        if (startPromise === null) {
          startPromise = isolator!.start().catch((error: unknown) => {
            startPromise = null;
            throw error;
          });
        }
        try {
          await startPromise;
        } catch (error) {
          console.error(
            `[runtime] 探测内核启动失败：${error instanceof Error ? error.message : '未知错误'}`,
          );
          return { endReason: 'engine_exit' };
        }
      }
      return pipeline.run(context);
    },
  };

  return {
    executor,
    whenIdle: () => pipeline.whenIdle(),
    async close() {
      if (closed) return;
      closed = true;
      try {
        await pipeline.whenIdle();
      } catch {
        // 继续关闭内核
      }
      try {
        await isolator?.stop();
      } catch {
        // 关闭失败不覆盖主流程错误
      }
    },
    stats: () => pipeline.stats,
  };
}

