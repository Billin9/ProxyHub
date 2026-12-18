import { randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import type {
  EgressObservation,
  LatencyObservation,
  UnknownReason,
  WebVerdict,
} from '@proxyhub/contracts';
import {
  DEFAULT_GEMINI_PAGE_TIMEOUT_MS,
  DEFAULT_GEMINI_TARGET_URL,
  probeGeminiPrompt,
  type GeminiBrowserProbeOptions,
  type GeminiProbeResult,
} from './gemini-browser-probe.ts';
import type { MihomoDelayOutcome } from './mihomo-controller.ts';
import {
  NodeBindingError,
  NodeBindingManager,
  type BindingReleaseResult,
  type BindingVerification,
  type NodeBinding,
  type ProbeNodeInput,
} from './node-binding-manager.ts';

/**
 * 单个候选在隔离绑定下的探测归属记录与执行。
 *
 * 一个节点探测流程：
 *   绑定独立回环监听器 → 出口查询（前）→ 浏览器页面探测 → 出口查询（后）→ Mihomo 延迟
 * 每个步骤前后都校验绑定仍有效（运行时策略、节点代理与独立监听器），任一校验失败立即
 * 中止本次外连，且归属不明一律按未知处理：
 * - 出口观测记为 `unverifiable`；
 * - 延迟记为 `failed`；
 * - 网页判定记为「暂时无法确认」（`unknown` / `load_failed`），不会误报为访问受限。
 * 页面可访问但前后出口漂移、地区未知或延迟失败只影响后续排名资格，不改变网页通过结论。
 *
 * 每次出口请求使用独立 `probe_id`（优先通过请求头 X-Probe-Id 与响应回显核对），
 * 超时或迟到响应会被丢弃，不会写入后续探测结果。
 */

export interface ProxyHttpRequestOptions {
  proxyPort: number;
  proxyHost?: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ProxyHttpSuccess {
  ok: true;
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  durationMs: number;
}

export interface ProxyHttpFailure {
  ok: false;
  kind: 'timeout' | 'aborted' | 'network';
  message: string;
  durationMs: number;
  httpStatus: number | null;
}

export type ProxyHttpResult = ProxyHttpSuccess | ProxyHttpFailure;

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

/**
 * 经指定回环 HTTP 代理（Mihomo 独立监听器）发起单个请求。
 * 支持 http（绝对 URI）与 https（CONNECT + TLS）；禁用自动跳转；超时/取消会销毁底层连接，
 * 迟到响应不会返回给调用方。
 */
export function requestViaHttpProxy(options: ProxyHttpRequestOptions): Promise<ProxyHttpResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 10_000;
  const proxyHost = options.proxyHost ?? '127.0.0.1';

  return new Promise<ProxyHttpResult>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const sockets = new Set<net.Socket>();
    const requests = new Set<http.ClientRequest>();

    const finish = (result: ProxyHttpResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      for (const request of requests) {
        request.destroy();
      }
      requests.clear();
      resolve(result);
    };

    const fail = (
      kind: ProxyHttpFailure['kind'],
      message: string,
      httpStatus: number | null = null,
    ): void => {
      finish({ ok: false, kind, message, durationMs: Date.now() - startedAt, httpStatus });
    };
    const onAbort = (): void => fail('aborted', '请求已取消');

    if (!isLoopbackHost(proxyHost)) {
      fail('network', '代理地址必须为回环地址');
      return;
    }
    if (!Number.isInteger(options.proxyPort) || options.proxyPort <= 0 || options.proxyPort > 65535) {
      fail('network', '代理端口无效');
      return;
    }
    let target: URL;
    try {
      target = new URL(options.url);
    } catch {
      fail('network', '目标地址无效');
      return;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      fail('network', '目标地址仅支持 http/https');
      return;
    }
    if (options.signal?.aborted) {
      fail('aborted', '请求已取消');
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => fail('timeout', '请求超时'), Math.max(1, timeoutMs));
    timer.unref?.();

    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      headers[key] = value;
    }
    const hasHeader = (name: string): boolean =>
      Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase());
    if (!hasHeader('Host')) headers['Host'] = target.host;
    if (!hasHeader('Connection')) headers['Connection'] = 'close';

    const handleResponse = (res: http.IncomingMessage): void => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          res.destroy();
          fail('network', '响应体超过大小上限');
          return;
        }
        chunks.push(chunk);
      });
      res.once('end', () => {
        finish({
          ok: true,
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          durationMs: Date.now() - startedAt,
        });
      });
      res.once('error', () => fail('network', '读取响应失败'));
      res.once('aborted', () => fail('network', '响应被中断'));
    };

    if (target.protocol === 'http:') {
      let request: http.ClientRequest;
      try {
        request = http.request(
          {
            host: proxyHost,
            port: options.proxyPort,
            method: options.method ?? 'GET',
            path: target.toString(),
            headers,
            agent: false,
          },
          handleResponse,
        );
      } catch {
        fail('network', '创建代理请求失败');
        return;
      }
      requests.add(request);
      request.once('error', (error) => fail('network', `代理请求失败：${error.message}`));
      if (options.body !== undefined) request.write(options.body);
      request.end();
      return;
    }

    const bareHost = target.hostname.replace(/^\[|\]$/g, '');
    const targetPort = target.port === '' ? 443 : Number(target.port);
    const authority = `${target.hostname}:${targetPort}`;
    const connectRequest = http.request(
      {
        host: proxyHost,
        port: options.proxyPort,
        method: 'CONNECT',
        path: authority,
        headers: {
          Host: authority,
          Connection: 'close',
          ...(options.headers?.['Proxy-Authorization']
            ? { 'Proxy-Authorization': options.headers['Proxy-Authorization'] }
            : {}),
        },
        agent: false,
      },
    );
    requests.add(connectRequest);
    connectRequest.once('error', (error) => fail('network', `CONNECT 失败：${error.message}`));
    connectRequest.once('connect', (res, socket, head) => {
      sockets.add(socket);
      if (res.statusCode !== 200) {
        fail('network', `CONNECT 返回 HTTP ${res.statusCode ?? 0}`, res.statusCode ?? null);
        return;
      }
      if (settled) {
        socket.destroy();
        return;
      }
      if (head.length > 0) socket.unshift(head);
      const tlsSocket = tls.connect({
        socket,
        servername: net.isIP(bareHost) === 0 ? bareHost : undefined,
        rejectUnauthorized: true,
      });
      sockets.add(tlsSocket);
      tlsSocket.once('error', (error) => fail('network', `TLS 握手失败：${error.message}`));
      tlsSocket.once('secureConnect', () => {
        if (settled) {
          tlsSocket.destroy();
          return;
        }
        let request: http.ClientRequest;
        try {
          request = http.request(
            {
              host: bareHost,
              port: targetPort,
              method: options.method ?? 'GET',
              path: `${target.pathname}${target.search}`,
              headers,
              createConnection: () => tlsSocket,
            } as http.RequestOptions,
            handleResponse,
          );
        } catch {
          fail('network', '创建代理内层请求失败');
          return;
        }
        requests.add(request);
        request.once('error', (error) => fail('network', `代理内层请求失败：${error.message}`));
        if (options.body !== undefined) request.write(options.body);
        request.end();
      });
    });
    connectRequest.end();
  });
}

export interface EgressResponsePayload {
  exitIp: string | null;
  probeId: string | null;
  regionCode: string | null;
}

export interface EgressTargetConfig {
  /** 出口 IP 查询接口地址（经节点代理访问）。 */
  url: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** 请求标识请求头名称，默认 X-Probe-Id。 */
  probeIdHeader?: string;
  /** 自定义响应解析；默认支持 JSON 的 exit_ip/ip、probe_id/probeId 与 region_code/region/country，或纯文本 IP。 */
  parseResponse?: (body: string, result: ProxyHttpSuccess) => EgressResponsePayload;
  /** 是否要求响应回显 probe_id；默认 false（通用出口查询接口不一定回显），控制器试验设为 true。 */
  requireProbeIdEcho?: boolean;
}

export interface LatencyTargetConfig {
  url: string;
  timeoutMs?: number;
  expected?: string;
  /** 大于 0 时先测延迟。只有归属已核实且不超过阈值的候选继续。 */
  prefilterMaxMs?: number;
}

export interface WebProbeContext {
  proxyUrl: string;
  probeId: string;
  signal: AbortSignal;
  verifyBinding: () => Promise<BindingVerification>;
}

export interface WebProbeResultLike {
  verdict: WebVerdict;
  evidence?: {
    durationMs?: number;
    usedProxy?: boolean;
    networkError?: boolean;
    httpStatus?: number | null;
  };
}

export function isTransientPageFailure({ verdict, evidence }: WebProbeResultLike): boolean {
  if (verdict.kind !== 'unknown' || verdict.reason !== 'load_failed') return false;
  const status = evidence?.httpStatus;
  return evidence?.networkError === true || status === 502 || status === 503 || status === 504;
}

export interface WebProbeConfig {
  targetUrl?: string;
  timeoutMs?: number;
  settleMs?: number;
  probeText?: string;
  executablePath?: string;
  launchArgs?: readonly string[];
  /** 自定义页面探测函数（测试或复用页面抓取）；默认使用无头 Chromium Gemini 提问界面探测。 */
  run?: (context: WebProbeContext) => Promise<WebProbeResultLike>;
}

export interface IsolatedProbeRequest {
  egress: EgressTargetConfig;
  latency: LatencyTargetConfig;
  web?: WebProbeConfig;
  /** 出口 GeoIP 地区解析（仅用于分组，不影响归属；失败/缺失时 regionCode 为 null）。 */
  resolveRegion?: (exitIp: string) => Promise<string | null>;
  /** 绑定监控轮询间隔，默认 200ms；小于等于 0 关闭后台轮询（仍逐步校验）。 */
  monitorIntervalMs?: number;
  /** 每条归属记录生成时回调。 */
  onRecord?: (record: AttributionRecord) => void;
  /** 外部取消信号（任务中止或单项超时）：中止后续外连、关闭绑定连接并尽快释放绑定。 */
  signal?: AbortSignal;
  now?: () => Date;
}

export type AttributionState = 'verified' | 'unknown';

export interface AttributionRecord {
  kind: 'egress' | 'web' | 'latency';
  phase: 'before' | 'after' | null;
  nodeId: string;
  leaseId: string;
  probeId: string | null;
  proxyName: string;
  listenerPort: number;
  configVersion: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  attribution: AttributionState;
  unknownReasons: string[];
  httpStatus: number | null;
  exitIp: string | null;
  probeIdEchoed: boolean | null;
  /** 只在页面前后归属检查均通过后生成，供后续步骤超时时保留网页事实。 */
  verifiedWeb?: WebVerdict;
  /** 已确认的页面导航网络失败或临时网关错误。 */
  transientPageFailure?: boolean;
  /** Mihomo 延迟接口返回的毫秒数（仅延迟步骤，且仅在响应有效时有值）。 */
  measuredDelayMs: number | null;
  error: string | null;
  /** 本步骤尝试次数；配置重载竞态下可能重试一次。 */
  attempts: number;
  /** 被重试替换的旧 probe_id 列表（瞬时重载失败，不写入最终结果）。 */
  previousProbeIds: string[];
}

export interface IsolatedProbeTiming {
  cleanupMs?: number | null;
  egressBeforeMs: number | null;
  egressAfterMs: number | null;
  /** 网页探测总耗时（含浏览器启动与页面加载，仅记录，不参与排名）。 */
  webMs: number | null;
  /** 延迟接口墙钟耗时，仅记录。 */
  latencyWallMs: number | null;
  /** Mihomo 延迟毫秒；仅 measured 且归属已核实时参与排名。 */
  mihomoLatencyMs: number | null;
  totalMs: number;
}

export interface IsolatedProbeErrorInfo {
  code: string;
  message: string;
  reason: string | null;
}

export interface IsolatedProbeResult {
  nodeId: string;
  attribution: AttributionState;
  unknownReasons: string[];
  /** 仅归属整体可核实时为 observed；否则 unverifiable。 */
  egress: EgressObservation;
  /** 仅归属整体可核实时保留 measured/failed；否则 failed。 */
  latency: LatencyObservation;
  prefilterRejection?: 'latency_over_threshold' | 'latency_failed';
  /** 归属不明时统一记为 unknown（load_failed），不会误报访问受限。 */
  web: WebVerdict | null;
  timing: IsolatedProbeTiming;
  egressIps: { before: string | null; after: string | null };
  records: AttributionRecord[];
  binding: {
    leaseId: string;
    proxyName: string;
    listenerName: string;
    listenerPort: number;
    configVersion: number;
  } | null;
  release: BindingReleaseResult | null;
  releaseError: string | null;
  error: IsolatedProbeErrorInfo | null;
}

function pickString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

function stripBrackets(address: string): string {
  return address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
}

export function normalizeEgressIpCandidate(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = stripBrackets(raw.trim());
  return net.isIP(trimmed) === 0 ? null : trimmed;
}

function normalizeRegionCodeValue(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return /^[a-z]{2}$/.test(value) ? value : null;
}

export function defaultParseEgressResponse(body: string): EgressResponsePayload {
  const trimmed = body.trim();
  if (trimmed.length > 0) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        return {
          exitIp: normalizeEgressIpCandidate(
            pickString(record['exit_ip'], record['exitIp'], record['ip']),
          ),
          probeId: pickString(record['probe_id'], record['probeId']),
          regionCode: normalizeRegionCodeValue(
            pickString(record['region_code'], record['regionCode'], record['country'], record['region']),
          ),
        };
      }
    } catch {
      // 非 JSON，继续按纯文本 IP 尝试。
    }
    if (net.isIP(stripBrackets(trimmed)) !== 0) {
      return { exitIp: stripBrackets(trimmed), probeId: null, regionCode: null };
    }
  }
  return { exitIp: null, probeId: null, regionCode: null };
}

function unknownWebVerdict(now: () => Date): WebVerdict {
  const reason: UnknownReason = 'load_failed';
  return { kind: 'unknown', reason, observedAt: now().toISOString() };
}

class BindingWatcher {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;
  private lostReason: string | null = null;
  private readonly manager: NodeBindingManager;
  private readonly binding: NodeBinding;
  private readonly intervalMs: number;
  private readonly onLost: (reason: string) => void;

  constructor(
    manager: NodeBindingManager,
    binding: NodeBinding,
    intervalMs: number,
    onLost: (reason: string) => void,
  ) {
    this.manager = manager;
    this.binding = binding;
    this.intervalMs = intervalMs;
    this.onLost = onLost;
  }

  start(): void {
    if (this.stopped || this.timer || this.intervalMs <= 0) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async checkNow(): Promise<BindingVerification> {
    if (this.stopped) {
      return { ok: false, reason: 'released', detail: '绑定监控已停止' };
    }
    if (this.lostReason !== null) {
      return { ok: false, reason: 'binding_lost', detail: this.lostReason };
    }
    const verification = await this.manager.verifyBinding(this.binding);
    // 校验进行中监控已停止（探测步骤完成、准备释放绑定）：在途结果不再触发失效，
    // 否则释放时关闭监听器会被误判为 listener_missing，把已验证结果改判为归属未知。
    if (this.stopped) {
      return { ok: false, reason: 'released', detail: '绑定监控已停止' };
    }
    if (!verification.ok) {
      this.markLost(verification.reason, verification.detail);
    }
    return verification;
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      await this.checkNow();
    } catch {
      // 校验异常按绑定失效处理，由下一轮或步骤校验记录。
    } finally {
      this.ticking = false;
    }
  }

  private markLost(reason: string, detail: string | null): void {
    // 探测收尾 stop() 后，已在途的监控校验可能观察到绑定已释放；停止后的结果不再触发归属失效。
    if (this.stopped || this.lostReason !== null) return;
    this.lostReason = detail ? `${reason}: ${detail}` : reason;
    this.onLost(this.lostReason);
  }
}

interface EgressStepOutcome {
  attribution: AttributionState;
  unknownReasons: string[];
  ip: string | null;
  regionCode: string | null;
  durationMs: number;
  record: AttributionRecord;
}

interface WebStepOutcome {
  attribution: AttributionState;
  unknownReasons: string[];
  verdict: WebVerdict;
  durationMs: number;
  record: AttributionRecord;
}

interface LatencyStepOutcome {
  attribution: AttributionState;
  unknownReasons: string[];
  outcome: MihomoDelayOutcome;
  measuredMs: number | null;
  wallMs: number;
  record: AttributionRecord;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 在独立绑定下执行一次候选探测，返回分组/排名所需的观测与完整归属记录。
 * 目标校验失败、绑定失败或归属不明时不会建立未受控外连，结果按未知返回。
 */
export async function probeNodeIsolated(
  manager: NodeBindingManager,
  node: ProbeNodeInput,
  request: IsolatedProbeRequest,
): Promise<IsolatedProbeResult> {
  const startedAtMs = Date.now();
  const now = request.now ?? (() => new Date());
  const prefilterMaxMs = request.latency.prefilterMaxMs ?? 0;
  const prefilterEnabled = prefilterMaxMs > 0;
  const records: AttributionRecord[] = [];
  const emit = (record: AttributionRecord): void => {
    records.push(record);
    try {
      request.onRecord?.(record);
    } catch {
      // 记录回调异常不影响探测。
    }
  };

  const emptyEgress: EgressObservation = { state: prefilterEnabled ? 'not_observed' : 'unverifiable' };
  const emptyLatency: LatencyObservation = { state: 'failed' };
  const baseTiming = (): IsolatedProbeTiming => ({
    egressBeforeMs: null,
    egressAfterMs: null,
    webMs: null,
    latencyWallMs: null,
    mihomoLatencyMs: null,
    totalMs: Date.now() - startedAtMs,
  });

  if (request.signal?.aborted) {
    return {
      nodeId: node.nodeId,
      attribution: 'unknown',
      unknownReasons: ['external_abort'],
      egress: emptyEgress,
      latency: emptyLatency,
      web: !prefilterEnabled && request.web ? unknownWebVerdict(now) : null,
      ...(prefilterEnabled ? { prefilterRejection: 'latency_failed' as const } : {}),
      timing: baseTiming(),
      egressIps: { before: null, after: null },
      records,
      binding: null,
      release: null,
      releaseError: null,
      error: { code: 'aborted', message: '探测已取消', reason: 'external_abort' },
    };
  }

  let binding: NodeBinding;
  try {
    binding = await manager.acquireNode(node);
  } catch (error) {
    const bindingError =
      error instanceof NodeBindingError
        ? { code: error.code, message: error.message, reason: error.reason }
        : { code: 'acquire_failed', message: errorMessage(error), reason: null };
    return {
      nodeId: node.nodeId,
      attribution: 'unknown',
      unknownReasons: [`acquire:${bindingError.code}`],
      egress: emptyEgress,
      latency: emptyLatency,
      web: !prefilterEnabled && request.web ? unknownWebVerdict(now) : null,
      ...(prefilterEnabled ? { prefilterRejection: 'latency_failed' as const } : {}),
      timing: baseTiming(),
      egressIps: { before: null, after: null },
      records,
      binding: null,
      release: null,
      releaseError: null,
      error: bindingError,
    };
  }

  const abortController = new AbortController();
  let halted = false;
  let haltReason: string | null = null;
  const halt = (reason: string): void => {
    if (!halted) {
      halted = true;
      haltReason = reason;
    }
    if (!abortController.signal.aborted) abortController.abort();
  };
  const onExternalAbort = (): void => {
    halt('external_abort');
    void manager.closeBindingConnections(binding).catch(() => undefined);
  };
  if (request.signal?.aborted) {
    onExternalAbort();
  } else {
    request.signal?.addEventListener('abort', onExternalAbort, { once: true });
  }
  const watcher = new BindingWatcher(
    manager,
    binding,
    request.monitorIntervalMs ?? 200,
    (reason) => {
      halt(reason);
      void manager.closeBindingConnections(binding).catch(() => undefined);
    },
  );

  const makeRecord = (
    kind: AttributionRecord['kind'],
    phase: 'before' | 'after' | null,
    probeId: string | null,
    startedAtIso: string,
    durationMs: number,
    attribution: AttributionState,
    unknownReasons: string[],
    detail: {
      httpStatus?: number | null;
      exitIp?: string | null;
      probeIdEchoed?: boolean | null;
      measuredDelayMs?: number | null;
      error?: string | null;
      attempts?: number;
      previousProbeIds?: string[];
    } = {},
  ): AttributionRecord => ({
    kind,
    phase,
    nodeId: binding.nodeId,
    leaseId: binding.leaseId,
    probeId,
    proxyName: binding.proxyName,
    listenerPort: binding.listenerPort,
    configVersion: binding.configVersion,
    startedAt: startedAtIso,
    finishedAt: now().toISOString(),
    durationMs,
    attribution,
    unknownReasons: [...unknownReasons],
    httpStatus: detail.httpStatus ?? null,
    exitIp: detail.exitIp ?? null,
    probeIdEchoed: detail.probeIdEchoed ?? null,
    measuredDelayMs: detail.measuredDelayMs ?? null,
    error: detail.error ?? null,
    attempts: detail.attempts ?? 1,
    previousProbeIds: detail.previousProbeIds ? [...detail.previousProbeIds] : [],
  });

  const addHaltReason = (reasons: string[]): void => {
    if (haltReason !== null && !reasons.includes(haltReason)) {
      reasons.push(haltReason);
    }
  };

  /**
   * 配置重载窗口的重试上限：出口观测对瞬时网络/网关错误等待队列稳定后最多尝试 10 次；
   * 页面（仅网络或网关导致的 load_failed）在等待队列稳定并确认配置版本变化后最多尝试 4 次；
   * 延迟步骤对非超时失败等待队列稳定后最多尝试 4 次。
   */
  const EGRESS_MAX_STEP_ATTEMPTS = 10;
  const WEB_MAX_STEP_ATTEMPTS = 4;
  const LATENCY_MAX_STEP_ATTEMPTS = 4;
  const LATENCY_TRANSIENT_FAILURES = ['unreachable', 'proxy_error', 'http_502', 'controller_error'];

  const runEgress = async (phase: 'before' | 'after'): Promise<EgressStepOutcome> => {
    const opStartedAt = Date.now();
    const startedAtIso = now().toISOString();
    const previousProbeIds: string[] = [];
    let attempts = 0;
    let probeId = `ph-${randomUUID()}`;
    let unknownReasons: string[] = [];
    let httpStatus: number | null = null;
    let exitIp: string | null = null;
    let probeIdEchoed: boolean | null = null;
    let error: string | null = null;
    let durationMs = 0;
    let regionCode: string | null = null;
    let attribution: AttributionState = 'unknown';

    while (attempts < EGRESS_MAX_STEP_ATTEMPTS) {
      attempts += 1;
      if (attempts > 1) probeId = `ph-${randomUUID()}`;
      unknownReasons = [];
      httpStatus = null;
      exitIp = null;
      probeIdEchoed = null;
      error = null;
      durationMs = 0;
      regionCode = null;

      await manager.waitForIdle();
      const revisionAtStart = manager.configRevision;
      const before = await watcher.checkNow();
      if (!before.ok) {
        unknownReasons.push(`before:${before.reason}`);
        error = before.detail;
      } else if (halted) {
        unknownReasons.push(haltReason ?? 'halted');
      } else {
        const headers: Record<string, string> = { ...(request.egress.headers ?? {}) };
        const headerName = request.egress.probeIdHeader ?? 'X-Probe-Id';
        headers[headerName] = probeId;
        const result = await requestViaHttpProxy({
          proxyPort: binding.listenerPort,
          url: request.egress.url,
          headers,
          timeoutMs: request.egress.timeoutMs ?? 8_000,
          signal: abortController.signal,
        });
        durationMs = result.durationMs;
        if (!result.ok) {
          if (result.kind === 'aborted' && haltReason !== null) {
            unknownReasons.push(haltReason);
          } else {
            unknownReasons.push(`request_${result.kind}`);
          }
          httpStatus = result.httpStatus;
          error = result.message;
        } else {
          httpStatus = result.statusCode;
          if (result.statusCode < 200 || result.statusCode >= 300) {
            unknownReasons.push(`http_${result.statusCode}`);
            error = `出口查询返回 HTTP ${result.statusCode}`;
          } else {
            let payload: EgressResponsePayload;
            try {
              payload = (request.egress.parseResponse ?? defaultParseEgressResponse)(result.body, result);
            } catch {
              payload = { exitIp: null, probeId: null, regionCode: null };
              unknownReasons.push('response_parse_error');
            }
            const parsedIp = normalizeEgressIpCandidate(payload.exitIp);
            if (parsedIp !== null) {
              exitIp = parsedIp;
            } else {
              unknownReasons.push('invalid_exit_ip');
            }
            if (payload.probeId !== null && payload.probeId !== undefined && payload.probeId !== '') {
              if (payload.probeId.trim() === probeId) {
                probeIdEchoed = true;
              } else {
                probeIdEchoed = false;
                unknownReasons.push('probe_id_mismatch');
              }
            } else {
              probeIdEchoed = false;
              if (request.egress.requireProbeIdEcho) unknownReasons.push('probe_id_missing');
            }
            regionCode = normalizeRegionCodeValue(payload.regionCode);
          }
        }
        const after = await watcher.checkNow();
        if (!after.ok) {
          unknownReasons.push(`after:${after.reason}`);
          if (after.detail) error = after.detail;
        }
      }
      addHaltReason(unknownReasons);
      attribution = unknownReasons.length === 0 ? 'verified' : 'unknown';

      // 仅在绑定仍有效时，对配置重载窗口可能出现的瞬时网络错误/网关错误等待重载队列稳定后重试；
      // 每次重试前都会等待配置稳定并重新校验绑定，策略丢失、节点移除、取消或 probe_id 不匹配等归属问题绝不重试。
      const transient = unknownReasons.some(
        (reason) =>
          reason === 'request_network' ||
          reason === 'http_502' ||
          reason === 'http_503' ||
          reason === 'http_504',
      );
      const canRetry =
        attribution === 'unknown' &&
        transient &&
        !halted &&
        !abortController.signal.aborted &&
        attempts < EGRESS_MAX_STEP_ATTEMPTS;
      if (!canRetry) break;
      // 先等待进行中的配置变更完成，再比较配置版本，覆盖「重载尚未结束」的竞态窗口。
      await manager.waitForIdle();
      if (manager.configRevision === revisionAtStart) break;
      previousProbeIds.push(probeId);
    }

    const record = makeRecord(
      'egress',
      phase,
      probeId,
      startedAtIso,
      Date.now() - opStartedAt,
      attribution,
      unknownReasons,
      {
        httpStatus,
        exitIp,
        probeIdEchoed,
        error,
        attempts,
        previousProbeIds,
      },
    );
    emit(record);
    return {
      attribution,
      unknownReasons,
      ip: attribution === 'verified' ? exitIp : null,
      regionCode: attribution === 'verified' ? regionCode : null,
      durationMs: record.durationMs,
      record,
    };
  };

  const runWeb = async (): Promise<WebStepOutcome> => {
    const opStartedAt = Date.now();
    const startedAtIso = now().toISOString();
    const webConfig = request.web;
    if (!webConfig) {
      const record = makeRecord('web', null, `ph-web-${randomUUID()}`, startedAtIso, 0, 'unknown', ['web_not_requested'], {
        error: '未请求网页探测',
      });
      emit(record);
      return {
        attribution: 'unknown',
        unknownReasons: ['web_not_requested'],
        verdict: unknownWebVerdict(now),
        durationMs: 0,
        record,
      };
    }

    const previousProbeIds: string[] = [];
    let attempts = 0;
    let probeId = `ph-web-${randomUUID()}`;
    let unknownReasons: string[] = [];
    let error: string | null = null;
    let verdict: WebVerdict | null = null;
    let durationMs = 0;
    let httpStatus: number | null = null;
    let attribution: AttributionState = 'unknown';
    let retryByRevision = false;
    let transientPageFailure = false;

    while (attempts < WEB_MAX_STEP_ATTEMPTS) {
      attempts += 1;
      if (attempts > 1) probeId = `ph-web-${randomUUID()}`;
      unknownReasons = [];
      error = null;
      verdict = null;
      durationMs = 0;
      httpStatus = null;
      retryByRevision = false;
      transientPageFailure = false;

      await manager.waitForIdle();
      const revisionAtStart = manager.configRevision;
      const before = await watcher.checkNow();
      if (!before.ok) {
        unknownReasons.push(`before:${before.reason}`);
        error = before.detail;
      } else if (halted) {
        unknownReasons.push(haltReason ?? 'halted');
      } else {
        const attemptStartedAt = Date.now();
        try {
          const context: WebProbeContext = {
            proxyUrl: binding.proxyUrl,
            probeId,
            signal: abortController.signal,
            verifyBinding: () => watcher.checkNow(),
          };
          let result: WebProbeResultLike;
          if (webConfig.run) {
            result = await webConfig.run(context);
          } else {
            const options: GeminiBrowserProbeOptions = {
              proxyServer: binding.proxyUrl,
              targetUrl: webConfig.targetUrl ?? DEFAULT_GEMINI_TARGET_URL,
              timeoutMs: webConfig.timeoutMs ?? DEFAULT_GEMINI_PAGE_TIMEOUT_MS,
              signal: abortController.signal,
              now,
            };
            if (webConfig.settleMs !== undefined) options.settleMs = webConfig.settleMs;
            if (webConfig.probeText !== undefined) options.probeText = webConfig.probeText;
            if (webConfig.executablePath !== undefined) options.executablePath = webConfig.executablePath;
            if (webConfig.launchArgs !== undefined) options.launchArgs = webConfig.launchArgs;
            const fullResult: GeminiProbeResult = await probeGeminiPrompt(options);
            result = fullResult;
          }
          verdict = result.verdict;
          if (result.evidence) {
            durationMs = result.evidence.durationMs ?? Date.now() - attemptStartedAt;
            httpStatus = result.evidence.httpStatus ?? null;
            transientPageFailure = isTransientPageFailure(result);
            if (result.evidence.usedProxy === false) {
              unknownReasons.push('web_proxy_not_used');
            }
          } else {
            durationMs = Date.now() - attemptStartedAt;
          }
        } catch (caught) {
          if (abortController.signal.aborted) {
            unknownReasons.push(haltReason ?? 'aborted');
            error = errorMessage(caught);
          } else {
            throw caught;
          }
        }
        const after = await watcher.checkNow();
        if (!after.ok) {
          unknownReasons.push(`after:${after.reason}`);
          if (after.detail) error = after.detail;
        }
        if (
          unknownReasons.length === 0 &&
          verdict?.kind === 'unknown' &&
          verdict.reason === 'load_failed' &&
          transientPageFailure &&
          !halted &&
          !abortController.signal.aborted &&
          attempts < WEB_MAX_STEP_ATTEMPTS
        ) {
          // 等待进行中的配置变更完成后再比较版本，覆盖「重载尚未结束」的竞态窗口。
          await manager.waitForIdle();
          if (manager.configRevision !== revisionAtStart) retryByRevision = true;
        }
      }
      addHaltReason(unknownReasons);
      attribution = unknownReasons.length === 0 ? 'verified' : 'unknown';
      if (!retryByRevision) break;
      previousProbeIds.push(probeId);
      await manager.waitForIdle();
    }

    const finalVerdict = attribution === 'verified' && verdict ? verdict : unknownWebVerdict(now);
    const record = makeRecord(
      'web',
      null,
      probeId,
      startedAtIso,
      durationMs || Date.now() - opStartedAt,
      attribution,
      unknownReasons,
      {
        httpStatus,
        probeIdEchoed: null,
        error,
        attempts,
        previousProbeIds,
      },
    );
    if (attribution === 'verified' && verdict) record.verifiedWeb = { ...verdict };
    if (transientPageFailure) record.transientPageFailure = true;
    emit(record);
    return {
      attribution,
      unknownReasons,
      verdict: finalVerdict,
      durationMs: record.durationMs,
      record,
    };
  };

  const runLatency = async (): Promise<LatencyStepOutcome> => {
    const opStartedAt = Date.now();
    const startedAtIso = now().toISOString();
    const previousProbeIds: string[] = [];
    let attempts = 0;
    let unknownReasons: string[] = [];
    let error: string | null = null;
    let measuredMs: number | null = null;
    let outcome: MihomoDelayOutcome = { state: 'failed', httpStatus: null, reason: 'not_run' };
    let attribution: AttributionState = 'unknown';
    const targetTimeoutMs = request.latency.timeoutMs ?? 5_000;
    const timeoutMs = prefilterEnabled ? Math.min(prefilterMaxMs, targetTimeoutMs) : targetTimeoutMs;
    let deadline: AbortSignal | undefined;

    while (attempts < LATENCY_MAX_STEP_ATTEMPTS) {
      unknownReasons = [];
      error = null;
      measuredMs = null;
      outcome = { state: 'failed', httpStatus: null, reason: 'not_run' };

      await manager.waitForIdle();
      const revisionAtStart = manager.configRevision;
      const before = await watcher.checkNow();
      if (!before.ok) {
        unknownReasons.push(`before:${before.reason}`);
        error = before.detail;
      } else if (halted) {
        unknownReasons.push(haltReason ?? 'halted');
      } else if (deadline?.aborted) {
        outcome = { state: 'failed', httpStatus: null, reason: 'timeout' };
        error = outcome.reason;
      } else {
        attempts += 1;
        // 留 50 ms 给本地控制接口回传边界结果，重载竞态重试共享此截止时间。
        if (prefilterEnabled) deadline ??= AbortSignal.timeout(Math.min(timeoutMs + 50, 2_147_483_647));
        const delaySignal = deadline
          ? AbortSignal.any([abortController.signal, deadline])
          : abortController.signal;
        let delayFailed = false;
        const delayPromise = manager.controller.measureDelay(binding.proxyName, {
          url: request.latency.url,
          timeoutMs,
          signal: delaySignal,
          ...(request.latency.expected !== undefined ? { expected: request.latency.expected } : {}),
        });
        // 即使注入的控制器不支持取消，也及时结束等待并丢弃迟到结果。
        outcome = await new Promise<MihomoDelayOutcome>((resolveDelay) => {
          let settled = false;
          const finish = (value: MihomoDelayOutcome): void => {
            if (settled) return;
            settled = true;
            delaySignal.removeEventListener('abort', onAbort);
            resolveDelay(value);
          };
          const onAbort = (): void =>
            finish({ state: 'failed', httpStatus: null, reason: halted ? 'aborted' : 'timeout' });
          if (delaySignal.aborted) onAbort();
          else delaySignal.addEventListener('abort', onAbort, { once: true });
          delayPromise.then(
            (value) => finish(value),
            (delayError: unknown) => {
              if (!settled) {
                delayFailed = true;
                error = errorMessage(delayError);
              }
              finish({ state: 'failed', httpStatus: null, reason: 'controller_error' });
            },
          );
        });
        if (delayFailed) unknownReasons.push('delay_api_error');
        if (outcome.state === 'measured') {
          measuredMs = outcome.ms;
        } else if (outcome.reason === 'aborted') {
          error = '请求已取消';
        } else if (error === null) {
          error = outcome.reason;
        }
        if (!prefilterEnabled || (!halted && (outcome.state !== 'failed' || outcome.reason !== 'timeout'))) {
          const after = await watcher.checkNow();
          if (!after.ok) {
            unknownReasons.push(`after:${after.reason}`);
            if (after.detail) error = after.detail;
          }
        }
      }
      addHaltReason(unknownReasons);
      attribution = unknownReasons.length === 0 ? 'verified' : 'unknown';
      let retryable =
        !halted &&
        !abortController.signal.aborted &&
        outcome.state === 'failed' &&
        outcome.reason !== 'timeout' &&
        outcome.reason !== 'proxy_missing' &&
        outcome.reason !== 'aborted' &&
        (!prefilterEnabled || LATENCY_TRANSIENT_FAILURES.includes(outcome.reason)) &&
        !deadline?.aborted &&
        attempts < LATENCY_MAX_STEP_ATTEMPTS;
      if (retryable) {
        // 非超时的瞬时延迟失败（如重载期间的网关/控制接口错误）等待配置队列稳定并确认发生过重载后重试；超时不重试。
        await manager.waitForIdle();
        retryable = manager.configRevision !== revisionAtStart;
      }
      if (!retryable) break;
    }

    const record = makeRecord(
      'latency',
      null,
      null,
      startedAtIso,
      Date.now() - opStartedAt,
      attribution,
      unknownReasons,
      {
        measuredDelayMs: measuredMs,
        httpStatus: outcome.state === 'failed' ? outcome.httpStatus : null,
        error,
        attempts,
        previousProbeIds,
      },
    );
    emit(record);
    return {
      attribution,
      unknownReasons,
      outcome,
      measuredMs: attribution === 'verified' ? measuredMs : null,
      wallMs: record.durationMs,
      record,
    };
  };

  let egressBefore: EgressStepOutcome | null = null;
  let egressAfter: EgressStepOutcome | null = null;
  let webOutcome: WebStepOutcome | null = null;
  let latencyOutcome: LatencyStepOutcome | null = null;
  let prefilterRejection: IsolatedProbeResult['prefilterRejection'];
  let releaseResult: BindingReleaseResult | null = null;
  let releaseError: string | null = null;
  let cleanupMs = 0;

  try {
    watcher.start();

    if (prefilterEnabled) {
      if (!halted) latencyOutcome = await runLatency();
      const ms = latencyOutcome?.measuredMs;
      if (halted || ms == null || !Number.isFinite(ms) || ms <= 0) {
        prefilterRejection = 'latency_failed';
      } else if (ms > prefilterMaxMs) {
        prefilterRejection = 'latency_over_threshold';
      }
    }

    if (!halted && !prefilterRejection) {
      egressBefore = await runEgress('before');
      if (egressBefore.attribution === 'unknown') {
        halt('egress_before_unverified');
      }
    }

    if (!halted && !prefilterRejection && request.web) {
      webOutcome = await runWeb();
      if (webOutcome.attribution === 'unknown') {
        halt('web_unverified');
      }
    }

    if (!halted && !prefilterRejection) {
      egressAfter = await runEgress('after');
      if (egressAfter.attribution === 'unknown') {
        halt('egress_after_unverified');
      }
    }

    if (!halted && !prefilterEnabled) {
      latencyOutcome = await runLatency();
      if (latencyOutcome.attribution === 'unknown') {
        halt('latency_unverified');
      }
    }

    if (!halted && !prefilterRejection) {
      const finalCheck = await watcher.checkNow();
      if (!finalCheck.ok) {
        halt(`final:${finalCheck.reason}`);
      }
    }
  } finally {
    request.signal?.removeEventListener('abort', onExternalAbort);
    watcher.stop();
    const releaseStartedAt = Date.now();
    try {
      releaseResult = await manager.releaseBinding(binding);
      if (releaseResult.error !== null) releaseError = releaseResult.error;
    } catch (error) {
      releaseError = errorMessage(error);
    }
    cleanupMs = Date.now() - releaseStartedAt;
  }

  const unknownReasons: string[] = [];
  if (halted && haltReason !== null) unknownReasons.push(haltReason);
  for (const outcome of [egressBefore, egressAfter, webOutcome, latencyOutcome]) {
    if (!outcome) continue;
    for (const reason of outcome.unknownReasons) {
      if (!unknownReasons.includes(reason)) unknownReasons.push(reason);
    }
  }
  const overallAttribution: AttributionState =
    unknownReasons.length === 0 &&
    (prefilterRejection
      ? latencyOutcome?.attribution === 'verified'
      : egressBefore?.attribution === 'verified' &&
        egressAfter?.attribution === 'verified' &&
        (!request.web || webOutcome?.attribution === 'verified'))
      ? 'verified'
      : 'unknown';
  if (overallAttribution === 'unknown' && unknownReasons.length === 0) {
    unknownReasons.push('attribution_unverified');
  }

  const timing: IsolatedProbeTiming = {
    cleanupMs,
    egressBeforeMs: egressBefore?.durationMs ?? null,
    egressAfterMs: egressAfter?.durationMs ?? null,
    webMs: webOutcome?.durationMs ?? null,
    latencyWallMs: latencyOutcome?.wallMs ?? null,
    mihomoLatencyMs: latencyOutcome?.measuredMs ?? null,
    totalMs: Date.now() - startedAtMs,
  };

  let egress: EgressObservation = { state: 'unverifiable' };
  let latency: LatencyObservation = { state: 'failed' };
  let web: WebVerdict | null = null;
  const egressBeforeIp: string | null = egressBefore?.ip ?? null;
  const egressAfterIp: string | null = egressAfter?.ip ?? null;

  if (prefilterRejection) {
    egress = { state: 'not_observed' };
    if (prefilterRejection === 'latency_over_threshold' && latencyOutcome?.measuredMs != null) {
      latency = { state: 'measured', ms: latencyOutcome.measuredMs };
    }
  } else if (overallAttribution === 'verified' && egressBefore && egressAfter) {
    const beforeIp = egressBefore.ip;
    const afterIp = egressAfter.ip;
    let regionCode: string | null = egressAfter.regionCode ?? egressBefore.regionCode ?? null;
    if (request.resolveRegion && !request.signal?.aborted) {
      try {
        const resolved = await request.resolveRegion(afterIp ?? beforeIp ?? '');
        const normalized = normalizeRegionCodeValue(resolved);
        if (normalized !== null) regionCode = normalized;
      } catch {
        // 地区解析失败只影响排名资格（出口地区未知），不影响页面结论与归属。
      }
    }
    if (beforeIp !== null && afterIp !== null) {
      egress = { state: 'observed', beforeIp, afterIp, regionCode };
    }
    if (latencyOutcome?.outcome.state === 'measured' && latencyOutcome.measuredMs !== null) {
      latency = { state: 'measured', ms: latencyOutcome.measuredMs };
    } else {
      latency = { state: 'failed' };
    }
  } else {
    egress = { state: 'unverifiable' };
    latency = { state: 'failed' };
  }
  if (!request.web || prefilterRejection) {
    web = null;
  } else if (webOutcome?.attribution === 'verified') {
    // 网页步骤自身归属已核实时保留页面结论；后续出口查询或延迟步骤归属不明只影响排名资格。
    web = webOutcome.verdict;
  } else {
    web = unknownWebVerdict(now);
  }

  timing.totalMs = Date.now() - startedAtMs;
  return {
    nodeId: node.nodeId,
    attribution: overallAttribution,
    unknownReasons,
    egress,
    latency,
    ...(prefilterRejection ? { prefilterRejection } : {}),
    web,
    timing,
    egressIps: { before: egressBeforeIp, after: egressAfterIp },
    records,
    binding: {
      leaseId: binding.leaseId,
      proxyName: binding.proxyName,
      listenerName: binding.listenerName,
      listenerPort: binding.listenerPort,
      configVersion: binding.configVersion,
    },
    release: releaseResult,
    releaseError,
    error: null,
  };
}
