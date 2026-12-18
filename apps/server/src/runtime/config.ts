import path from 'node:path';
import { ENV_KEYS } from '@proxyhub/contracts';
import {
  DEFAULT_GEMINI_TARGET_URL,
  DEFAULT_GEMINI_PAGE_TIMEOUT_MS,
} from '../probe/gemini-browser-probe.ts';
import {
  DEFAULT_EGRESS_TARGET_URL,
  DEFAULT_LATENCY_TARGET_URL,
  DEFAULT_LIGHTWEIGHT_CONCURRENCY,
  DEFAULT_BROWSER_CONCURRENCY,
  DEFAULT_MAX_PAGES_PER_NODE,
  DEFAULT_UNKNOWN_RETRIES,
} from '../pipeline/types.ts';
import { DEFAULT_ITEM_TIMEOUT_MS, ITEM_CLEANUP_MARGIN_MS } from '../scheduling/schedule.ts';
import { resolveSubscriptionUserAgent } from '../subscription/fetch.ts';

/** 真实探测与订阅拉取运行时配置；全部可由部署环境变量覆盖，管理界面不暴露这些参数。 */
export interface ProbeRuntimeConfig {
  mihomoBinaryPath: string;
  mihomoWorkDir: string;
  mihomoLogLevel: 'silent' | 'error' | 'warning' | 'info' | 'debug';
  /** 订阅源拉取专用 User-Agent；默认 Clash 兼容 UA，仅用于订阅拉取请求。 */
  subscriptionUserAgent: string;
  egressUrl: string;
  egressTimeoutMs: number;
  egressRequireProbeIdEcho: boolean;
  latencyUrl: string;
  latencyTimeoutMs: number;
  prefilterMaxLatencyMs: number;
  geminiUrl: string;
  pageTimeoutMs: number;
  geoipUrlTemplate: string | null;
  geoipTimeoutMs: number;
  chromiumExecutablePath: string | null;
  lightweightConcurrency: number;
  browserConcurrency: number;
  maxPagesPerNode: number;
  roundTimeoutMs: number | null;
  itemTimeoutMs: number;
  unknownRetries: 0 | 1;
  ipv6: boolean;
  /** 仅隔离验证环境显式开启时，放行受控实验地址（生产保持为空）。 */
  allowedAddresses: string[];
  /** 仅隔离验证环境显式开启时放宽无头浏览器对测试证书的校验（生产保持 false）。 */
  chromiumIgnoreCertificateErrors: boolean;
}

const LOG_LEVELS = new Set(['silent', 'error', 'warning', 'info', 'debug']);

function positiveInteger(
  raw: string | undefined,
  fallback: number,
  label: string,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} 必须为正整数：${raw}`);
  }
  return value;
}

function positiveOptional(
  raw: string | undefined,
  label: string,
): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new Error(`${label} 必须为 1–2147483647 的整数毫秒数：${raw}`);
  }
  return value;
}

function flag(raw: string | undefined): boolean {
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function parseSubscriptionUserAgent(raw: string | undefined): string {
  try {
    return resolveSubscriptionUserAgent(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`环境变量 ${ENV_KEYS.subscriptionUserAgent} 无效：${reason}`);
  }
}

export function loadProbeRuntimeConfig(
  env: NodeJS.ProcessEnv,
  dataDir: string,
): ProbeRuntimeConfig {
  const logLevelRaw = (env.PROXYHUB_MIHOMO_LOG_LEVEL ?? 'warning').trim().toLowerCase();
  if (!LOG_LEVELS.has(logLevelRaw)) {
    throw new Error(`PROXYHUB_MIHOMO_LOG_LEVEL 无效：${logLevelRaw}`);
  }
  const geoipTemplateRaw = env.PROXYHUB_GEOIP_URL_TEMPLATE?.trim() ?? '';
  if (geoipTemplateRaw !== '' && !geoipTemplateRaw.includes('{ip}')) {
    throw new Error('PROXYHUB_GEOIP_URL_TEMPLATE 必须包含 {ip} 占位符');
  }
  const testMode = flag(env.PROXYHUB_ISOLATED_TEST_MODE);
  const allowedAddresses =
    testMode && env.PROXYHUB_TEST_ALLOWED_ADDRESSES !== undefined
      ? env.PROXYHUB_TEST_ALLOWED_ADDRESSES.split(',')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : [];
  const chromiumExecutable = env.PROXYHUB_CHROMIUM_EXECUTABLE?.trim() ?? '';
  const egressTimeoutMs = positiveInteger(env.PROXYHUB_EGRESS_TIMEOUT_MS, 8_000, '出口查询超时');
  const latencyTimeoutMs = positiveInteger(env.PROXYHUB_LATENCY_TIMEOUT_MS, 5_000, '延迟目标超时');
  const prefilterMaxLatencyMs = Number(env.PROXYHUB_PREFILTER_MAX_LATENCY_MS?.trim() || '1000');
  if (!Number.isSafeInteger(prefilterMaxLatencyMs) || prefilterMaxLatencyMs < 0 || prefilterMaxLatencyMs > 2_147_483_647) {
    throw new Error('PROXYHUB_PREFILTER_MAX_LATENCY_MS 必须为 0–2147483647 的整数毫秒数');
  }
  const delayBudgetMs = prefilterMaxLatencyMs === 0
    ? latencyTimeoutMs
    : Math.min(prefilterMaxLatencyMs, latencyTimeoutMs);
  const geoipTimeoutMs = positiveInteger(env.PROXYHUB_GEOIP_TIMEOUT_MS, 3_000, 'GeoIP 查询超时');
  const pageTimeoutMs = positiveInteger(env.PROXYHUB_PAGE_TIMEOUT_MS, DEFAULT_GEMINI_PAGE_TIMEOUT_MS, '单页超时');
  // 兼容旧部署显式指定的 30 秒。升高任一阶段预算时同步抬高单项下限。
  const itemTimeoutMs = Math.max(
    positiveOptional(env.PROXYHUB_ITEM_TIMEOUT_MS, '单项超时') ?? DEFAULT_ITEM_TIMEOUT_MS,
    pageTimeoutMs + 2 * egressTimeoutMs + delayBudgetMs + Math.max(100, geoipTimeoutMs) + ITEM_CLEANUP_MARGIN_MS,
  );
  if (itemTimeoutMs > 2_147_483_647) throw new Error('探测阶段超时合计超出定时器范围');
  const retries = env.PROXYHUB_UNKNOWN_RETRIES?.trim() || String(DEFAULT_UNKNOWN_RETRIES);
  if (retries !== '0' && retries !== '1') throw new Error('PROXYHUB_UNKNOWN_RETRIES 仅支持 0 或 1');
  const maxPagesPerNode = positiveInteger(env.PROXYHUB_MAX_PAGES_PER_NODE, DEFAULT_MAX_PAGES_PER_NODE, '单节点页面并发');
  if (maxPagesPerNode !== 1) throw new Error('单节点同时仅允许 1 页');
  return {
    mihomoBinaryPath: env.PROXYHUB_MIHOMO_BINARY?.trim() || '/usr/local/bin/mihomo',
    mihomoWorkDir: path.join(dataDir, 'mihomo', 'runtime'),
    mihomoLogLevel: logLevelRaw as ProbeRuntimeConfig['mihomoLogLevel'],
    subscriptionUserAgent: parseSubscriptionUserAgent(env[ENV_KEYS.subscriptionUserAgent]),
    egressUrl: env.PROXYHUB_EGRESS_URL?.trim() || DEFAULT_EGRESS_TARGET_URL,
    egressTimeoutMs,
    egressRequireProbeIdEcho: flag(env.PROXYHUB_EGRESS_REQUIRE_PROBE_ID),
    latencyUrl: env.PROXYHUB_LATENCY_URL?.trim() || DEFAULT_LATENCY_TARGET_URL,
    latencyTimeoutMs,
    prefilterMaxLatencyMs,
    geminiUrl: env.PROXYHUB_GEMINI_URL?.trim() || DEFAULT_GEMINI_TARGET_URL,
    pageTimeoutMs,
    geoipUrlTemplate: geoipTemplateRaw === '' ? null : geoipTemplateRaw,
    geoipTimeoutMs,
    chromiumExecutablePath: chromiumExecutable === '' ? null : chromiumExecutable,
    lightweightConcurrency: positiveInteger(
      env.PROXYHUB_LIGHTWEIGHT_CONCURRENCY,
      DEFAULT_LIGHTWEIGHT_CONCURRENCY,
      '轻量探测并发',
    ),
    browserConcurrency: positiveInteger(
      env.PROXYHUB_BROWSER_CONCURRENCY,
      DEFAULT_BROWSER_CONCURRENCY,
      '浏览器探测并发',
    ),
    maxPagesPerNode,
    roundTimeoutMs: positiveOptional(env.PROXYHUB_ROUND_TIMEOUT_MS, '整轮超时'),
    itemTimeoutMs,
    unknownRetries: retries === '1' ? 1 : 0,
    ipv6: flag(env.PROXYHUB_PROBE_IPV6),
    allowedAddresses,
    chromiumIgnoreCertificateErrors:
      testMode && flag(env.PROXYHUB_TEST_IGNORE_CERT_ERRORS),
  };
}
