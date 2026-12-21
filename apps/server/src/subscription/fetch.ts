import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import type { Transform } from 'node:stream';
import { TextDecoder } from 'node:util';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  OutboundValidationError,
  createPinnedLookup,
  validateOutboundHost,
  type OutboundValidationOptions,
} from '../outbound/index.ts';
import {
  failure,
  subscriptionError,
  success,
  type SubscriptionError,
  type SubscriptionErrorCode,
  type SubscriptionErrorDetails,
  type SubscriptionResult,
} from './errors.ts';
import { resolveSubscriptionLimits, type SubscriptionLimits } from './limits.ts';
import {
  parseSubscriptionText,
  type ParsedSubscription,
  type ParseSubscriptionOptions,
} from './parse.ts';

export type ContentEncoding = 'identity' | 'gzip' | 'deflate' | 'br';

export interface SubscriptionFetchInfo {
  contentEncoding: ContentEncoding;
  /** 传输中的原始响应体字节数（压缩前）。 */
  rawBytes: number;
  /** 解压后的正文字节数。 */
  decodedBytes: number;
}

export interface FetchedSubscriptionText extends SubscriptionFetchInfo {
  text: string;
}

export type SubscriptionRequestFunction = (url: URL, options: RequestOptions) => ClientRequest;

/**
 * 默认订阅拉取 User-Agent：订阅内容需为 Clash 格式的 YAML，而机场常按 User-Agent 选择返回格式，
 * 自报 proxyhub/0.1 时部分机场返回 Base64 节点 URI 列表导致解析失败；
 * 使用 Clash（Mihomo）兼容 UA 可稳定取得标准 Clash 格式 YAML。
 */
export const DEFAULT_SUBSCRIPTION_USER_AGENT = 'clash.meta/1.19.34';
export const MAX_SUBSCRIPTION_USER_AGENT_LENGTH = 256;

// 仅允许可打印 ASCII 与空格（0x20-0x7E），拒绝 CR/LF、控制字符、DEL 与非 ASCII 字符。
const SUBSCRIPTION_USER_AGENT_PATTERN = /^[\x20-\x7e]*$/;

/**
 * 解析并校验订阅拉取 User-Agent：
 * - 未设置或仅空白 → 默认 Clash 兼容 UA；
 * - 非空 → trim 后使用；
 * - 含 CR/LF、控制字符、非法头字符或超过 256 字符 → 抛错（fail-closed）。
 */
export function resolveSubscriptionUserAgent(raw: string | undefined): string {
  if (raw === undefined) return DEFAULT_SUBSCRIPTION_USER_AGENT;
  if (!SUBSCRIPTION_USER_AGENT_PATTERN.test(raw)) {
    throw new Error('订阅拉取 User-Agent 仅允许可打印 ASCII 字符与空格，禁止 CR/LF、控制字符及非 ASCII 字符');
  }
  const value = raw.trim();
  if (value === '') return DEFAULT_SUBSCRIPTION_USER_AGENT;
  if (value.length > MAX_SUBSCRIPTION_USER_AGENT_LENGTH) {
    throw new Error(
      `订阅拉取 User-Agent 长度不能超过 ${MAX_SUBSCRIPTION_USER_AGENT_LENGTH} 个字符`,
    );
  }
  return value;
}

export interface FetchSubscriptionOptions extends OutboundValidationOptions {
  limits?: Partial<SubscriptionLimits>;
  /** 订阅拉取请求使用的 User-Agent；省略或仅空白时使用 DEFAULT_SUBSCRIPTION_USER_AGENT。 */
  userAgent?: string;
  /**
   * 测试注入的请求实现；默认使用 https.request。
   * 无论是否注入，都会先经过 HTTPS 与出站目标校验，并传入已校验地址的 pinned lookup。
   */
  request?: SubscriptionRequestFunction;
}

export interface FetchAndParseSubscriptionOptions
  extends FetchSubscriptionOptions,
    Pick<ParseSubscriptionOptions, 'compatibleProtocols'> {}

export interface SubscriptionIngestData {
  fetch: SubscriptionFetchInfo;
  subscription: ParsedSubscription;
}

const defaultRequest: SubscriptionRequestFunction = (url, options) => https.request(url, options);

type SubscriptionHopResult = SubscriptionResult<FetchedSubscriptionText | { target: URL; status: number }>;

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

const TLS_ERROR_CODES: ReadonlySet<string> = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'HOSTNAME_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function parseContentEncoding(header: string | string[] | undefined): ContentEncoding | null {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (raw === undefined) return 'identity';
  const normalized = raw.trim().toLowerCase();
  if (normalized === '' || normalized === 'identity') return 'identity';
  if (normalized === 'gzip' || normalized === 'x-gzip') return 'gzip';
  if (normalized === 'deflate') return 'deflate';
  if (normalized === 'br') return 'br';
  return null;
}

function createDecoder(encoding: Exclude<ContentEncoding, 'identity'>): Transform {
  switch (encoding) {
    case 'gzip':
      return createGunzip({ chunkSize: 16 * 1024 });
    case 'deflate':
      return createInflate({ chunkSize: 16 * 1024 });
    case 'br':
      return createBrotliDecompress({ chunkSize: 16 * 1024 });
  }
}

function mapOutboundError(error: unknown): SubscriptionError {
  if (error instanceof OutboundValidationError) {
    if (error.kind === 'blocked') {
      const details: SubscriptionErrorDetails | undefined = error.reason
        ? { reason: error.reason }
        : undefined;
      return subscriptionError('outbound_target_blocked', details);
    }
    return subscriptionError('dns_resolution_failed');
  }
  return subscriptionError('dns_resolution_failed');
}

function mapRequestError(error: unknown): SubscriptionErrorCode {
  const code =
    typeof (error as NodeJS.ErrnoException | undefined)?.code === 'string'
      ? (error as NodeJS.ErrnoException).code ?? ''
      : '';
  if (code === 'ERR_OUTBOUND_BLOCKED') return 'outbound_target_blocked';
  if (
    TLS_ERROR_CODES.has(code) ||
    code.startsWith('ERR_TLS') ||
    code.startsWith('ERR_SSL') ||
    code.startsWith('CERT_') ||
    (error as { library?: string } | undefined)?.library === 'ssl'
  ) {
    return 'tls_error';
  }
  if (
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'EAI_FAIL' ||
    code === 'EAI_NONAME' ||
    code === 'EAI_NODATA'
  ) {
    return 'dns_resolution_failed';
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return 'timeout';
  return 'network_error';
}

type TimedOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'error'; error: unknown }
  | { kind: 'timeout' };

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<TimedOutcome<T>> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ kind: 'timeout' });
    }, Math.max(0, timeoutMs));
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ kind: 'ok', value });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ kind: 'error', error });
      },
    );
  });
}

function resolveRedirect(response: IncomingMessage, current: URL): URL | undefined {
  const locations = response.headersDistinct?.location ?? response.headers.location;
  if (Array.isArray(locations) && locations.length !== 1) return;
  const location = (Array.isArray(locations) ? locations[0] : locations)?.trim();
  // 拒绝合并后的多值及 URL 解析器会自动修正的畸形输入。
  if (!location || /[\s\x00-\x1f\x7f,\\]/.test(location) || /%(?![\da-f]{2})/i.test(location)) return;

  // 显式 scheme 必须是绝对 HTTPS 地址。检查原始 authority，覆盖 URL 会省略的空 userinfo。
  if (/^[a-z][a-z\d+.-]*:/i.test(location) && !/^https:\/\//i.test(location)) return;
  const authority = /^(?:https:)?\/\/([^/?#]*)/i.exec(location)?.[1];
  if (authority === '' || authority?.includes('@')) return;
  try {
    const target = new URL(location, current);
    if (target.protocol !== 'https:' || target.username || target.password) return;
    target.hash = '';
    return target;
  } catch {
    return;
  }
}

/**
 * 仅允许 HTTPS，最多跟随五次重定向。每次连接前校验目标，并固定使用该跳的地址快照。
 * 全链共用超时预算，最终响应的下载与解压均受字节上限约束。
 */
export async function fetchSubscriptionText(
  urlText: string,
  options: FetchSubscriptionOptions = {},
): Promise<SubscriptionResult<FetchedSubscriptionText>> {
  const limits = resolveSubscriptionLimits(options.limits);
  const userAgent = resolveSubscriptionUserAgent(options.userAgent);

  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    return failure(subscriptionError('invalid_url'));
  }
  if (url.protocol !== 'https:') {
    return failure(subscriptionError('insecure_scheme'));
  }
  if (!url.hostname) {
    return failure(subscriptionError('invalid_url'));
  }

  // 保留原始订阅链接，传输只使用地址、路径和查询参数。
  url.username = '';
  url.password = '';
  url.hash = '';
  const deadline = performance.now() + limits.timeoutMs;
  const outboundOptions = {
    resolve: options.resolve,
    blockedAddresses: options.blockedAddresses && [...options.blockedAddresses],
    allowedAddresses: options.allowedAddresses && [...options.allowedAddresses],
  };
  const requestFn = options.request ?? defaultRequest;
  const visited = new Set<string>();

  for (let hop = 0; ; hop += 1) {
    visited.add(url.href);
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      return failure(subscriptionError('timeout', { timeoutMs: limits.timeoutMs }));
    }
    const outcome = await raceWithTimeout(
      validateOutboundHost(url.hostname, outboundOptions),
      Math.ceil(remaining),
    );
    if (outcome.kind === 'timeout' || performance.now() >= deadline) {
      return failure(subscriptionError('timeout', { timeoutMs: limits.timeoutMs }));
    }
    if (outcome.kind === 'error') {
      return failure(hop === 0 ? mapOutboundError(outcome.error) : subscriptionError('redirect_rejected'));
    }
    const lookup = createPinnedLookup(outcome.value.addresses, outboundOptions);
    const result = await requestSubscriptionHop(url, requestFn, lookup, userAgent, limits, deadline);
    if (!result.ok) return result;
    if (!('target' in result.value)) return success(result.value);

    const { target, status } = result.value;
    if (hop >= MAX_REDIRECTS || visited.has(target.href)) {
      return failure(subscriptionError('redirect_rejected', { status }));
    }
    url = target;
  }
}

function requestSubscriptionHop(
  url: URL,
  requestFn: SubscriptionRequestFunction,
  lookup: RequestOptions['lookup'],
  userAgent: string,
  limits: SubscriptionLimits,
  deadline: number,
): Promise<SubscriptionHopResult> {
  return new Promise<SubscriptionHopResult>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let req: ClientRequest | undefined;
    let res: IncomingMessage | undefined;
    let decoder: Transform | undefined;

    const finish = (result: SubscriptionHopResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        decoder?.destroy();
      } catch {
        // 忽略清理阶段的错误
      }
      try {
        res?.destroy();
      } catch {
        // 忽略清理阶段的错误
      }
      try {
        req?.destroy();
      } catch {
        // 忽略清理阶段的错误
      }
      resolve(
        performance.now() >= deadline
          ? failure(subscriptionError('timeout', { timeoutMs: limits.timeoutMs }))
          : result,
      );
    };

    const failWith = (code: SubscriptionErrorCode, details?: SubscriptionErrorDetails): void => {
      finish(failure(subscriptionError(code, details)));
    };

    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      failWith('timeout', { timeoutMs: limits.timeoutMs });
      return;
    }
    timer = setTimeout(() => {
      failWith('timeout', { timeoutMs: limits.timeoutMs });
    }, Math.ceil(remaining));
    timer.unref?.();

    try {
      req = requestFn(url, {
        method: 'GET',
        headers: {
          'user-agent': userAgent,
          accept: 'application/yaml, text/yaml, text/plain, */*',
          'accept-encoding': 'gzip, deflate, br',
          connection: 'close',
        },
        lookup,
        agent: false,
      });
    } catch {
      failWith('invalid_url');
      return;
    }

    req.on('error', (error: unknown) => {
      failWith(mapRequestError(error));
    });

    req.on('response', (response: IncomingMessage) => {
      if (settled) {
        response.destroy();
        return;
      }
      res = response;
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        const target = REDIRECT_STATUSES.has(status) ? resolveRedirect(response, url) : undefined;
        if (target) {
          finish(success({ target, status }));
        } else {
          failWith('redirect_rejected', { status });
        }
        return;
      }
      if (status < 200 || status >= 300) {
        failWith('http_error', { status });
        return;
      }

      const encoding = parseContentEncoding(response.headers['content-encoding']);
      if (encoding === null) {
        failWith('unsupported_encoding');
        return;
      }

      const maxDownloadBytes = limits.maxDownloadBytes;
      const maxDecompressedBytes = limits.maxDecompressedBytes;
      let rawBytes = 0;
      let decodedBytes = 0;
      const chunks: Buffer[] = [];

      const appendDecoded = (chunk: Buffer): void => {
        if (settled) return;
        decodedBytes += chunk.length;
        if (decodedBytes > maxDecompressedBytes) {
          failWith('decompressed_too_large', { limit: maxDecompressedBytes });
          return;
        }
        chunks.push(chunk);
      };

      const finishDecoded = (): void => {
        if (settled) return;
        let text: string;
        try {
          const buffer = Buffer.concat(chunks, decodedBytes);
          text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
        } catch {
          failWith('invalid_encoding');
          return;
        }
        finish(
          success({
            text,
            contentEncoding: encoding,
            rawBytes,
            decodedBytes,
          }),
        );
      };

      response.on('aborted', () => {
        failWith('truncated_response');
      });
      response.on('error', (error: unknown) => {
        if (response.complete === false || (error as NodeJS.ErrnoException | undefined)?.code === 'ECONNRESET') {
          failWith('truncated_response');
        } else {
          failWith('network_error');
        }
      });
      response.on('close', () => {
        if (!settled && response.complete === false) {
          failWith('truncated_response');
        }
      });

      if (encoding === 'identity') {
        response.on('data', (chunk: Buffer) => {
          if (settled) return;
          rawBytes += chunk.length;
          if (rawBytes > maxDownloadBytes) {
            failWith('download_too_large', { limit: maxDownloadBytes });
            return;
          }
          appendDecoded(chunk);
        });
        response.on('end', () => {
          if (settled) return;
          if (response.complete === false) {
            failWith('truncated_response');
            return;
          }
          finishDecoded();
        });
        return;
      }

      const stream = createDecoder(encoding);
      decoder = stream;
      stream.on('data', (chunk: Buffer | string) => {
        appendDecoded(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      stream.on('error', () => {
        failWith('decompression_failed');
      });
      stream.on('end', () => {
        if (settled) return;
        if (response.complete === false) {
          failWith('truncated_response');
          return;
        }
        finishDecoded();
      });
      response.on('data', (chunk: Buffer) => {
        if (settled) return;
        rawBytes += chunk.length;
        if (rawBytes > maxDownloadBytes) {
          failWith('download_too_large', { limit: maxDownloadBytes });
          return;
        }
        stream.write(chunk);
      });
      response.on('end', () => {
        if (settled) return;
        if (response.complete === false) {
          failWith('truncated_response');
          return;
        }
        stream.end();
      });
    });

    try {
      req.end();
    } catch {
      failWith('network_error');
    }
  });
}

/** 拉取并解析订阅源；任何拉取、结构或超限失败都整源拒收，不返回部分结果。 */
export async function fetchAndParseSubscription(
  urlText: string,
  options: FetchAndParseSubscriptionOptions = {},
): Promise<SubscriptionResult<SubscriptionIngestData>> {
  const fetched = await fetchSubscriptionText(urlText, options);
  if (!fetched.ok) return fetched;

  const parsed = parseSubscriptionText(fetched.value.text, {
    limits: options.limits,
    compatibleProtocols: options.compatibleProtocols,
  });
  if (!parsed.ok) return parsed;

  return success({
    fetch: {
      contentEncoding: fetched.value.contentEncoding,
      rawBytes: fetched.value.rawBytes,
      decodedBytes: fetched.value.decodedBytes,
    },
    subscription: parsed.value,
  });
}
