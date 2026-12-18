import { normalizeHostname } from '../outbound/index.ts';

/**
 * Mihomo 控制接口客户端（仅回环地址 + 独立密钥）。
 *
 * 只暴露探测隔离需要的端点：
 * - `GET /version`（含无鉴权检查，确认控制接口确实要求独立密钥）；
 * - `GET /configs`、`GET /rules`、`GET /proxies`（运行策略校验）；
 * - `GET /proxies/{name}/delay`（显式指定节点测量延迟，绝不通过共享选择器切换）；
 * - `PUT /configs`（由内核适配器写入新配置后重载）；
 * - `GET /connections`、`DELETE /connections/{id}`（释放监听器前关闭旧连接/长隧道）。
 *
 * 不提供任何修改 proxy-group / selector 选择项的方法，避免并发切换共享选择器。
 */

export type MihomoControllerErrorCode =
  | 'invalid_options'
  | 'unreachable'
  | 'timeout'
  | 'auth_failed'
  | 'auth_not_enforced'
  | 'http_error'
  | 'invalid_response'
  | 'reload_failed';

export class MihomoControllerError extends Error {
  readonly code: MihomoControllerErrorCode;
  readonly status: number | null;

  constructor(code: MihomoControllerErrorCode, message: string, status: number | null = null) {
    super(message);
    this.name = 'MihomoControllerError';
    this.code = code;
    this.status = status;
  }
}

export interface MihomoVersionInfo {
  version: string;
  meta: boolean;
}

export interface MihomoRuleInfo {
  index: number | null;
  type: string;
  payload: string;
  proxy: string;
}

export interface MihomoProxyInfo {
  name: string;
  type: string;
  now?: string;
  all?: string[];
  alive?: boolean;
  [key: string]: unknown;
}

export interface MihomoConnectionMetadata {
  network?: string;
  type?: string;
  destinationIP?: string;
  destinationPort?: string;
  sourceIP?: string;
  sourcePort?: string;
  inboundIP?: string;
  inboundPort?: string;
  inboundName?: string;
  inboundUser?: string;
  host?: string;
  [key: string]: unknown;
}

export interface MihomoConnectionInfo {
  id: string;
  metadata: MihomoConnectionMetadata;
  chains: string[];
  rule: string;
  rulePayload: string;
  [key: string]: unknown;
}

export type MihomoDelayOutcome =
  | { state: 'measured'; ms: number }
  | { state: 'failed'; httpStatus: number | null; reason: string };

export interface MihomoDelayRequest {
  /** 延迟测试目标 URL（经指定节点访问）。 */
  url: string;
  timeoutMs: number;
  expected?: string;
  signal?: AbortSignal;
}

export interface MihomoControllerOptions {
  /** 只允许 `http://127.0.0.1:<port>` 或 IPv6 回环地址。 */
  baseUrl: string;
  /** 控制接口独立密钥，仅用于 Authorization 请求头，不进入日志或错误信息。 */
  secret: string;
  /** 单次控制请求超时（毫秒），延迟接口会自动加上探测超时。 */
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface MihomoControllerApi {
  getVersion(): Promise<MihomoVersionInfo>;
  verifyAuth(): Promise<void>;
  getConfigs(): Promise<Record<string, unknown>>;
  getRules(): Promise<MihomoRuleInfo[]>;
  getProxies(): Promise<Record<string, MihomoProxyInfo>>;
  getProxy(name: string): Promise<MihomoProxyInfo | null>;
  measureDelay(name: string, request: MihomoDelayRequest): Promise<MihomoDelayOutcome>;
  reloadConfig(configPath: string): Promise<void>;
  getConnections(): Promise<MihomoConnectionInfo[]>;
  closeConnection(id: string): Promise<void>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;

function isValidSecret(secret: string): boolean {
  return (
    typeof secret === 'string' &&
    secret.length >= 16 &&
    !/\s/.test(secret) &&
    !/[\u0000-\u001f\u007f]/.test(secret)
  );
}

function parseControllerBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MihomoControllerError('invalid_options', 'Mihomo 控制地址无效');
  }
  if (url.protocol !== 'http:') {
    throw new MihomoControllerError('invalid_options', 'Mihomo 控制接口仅支持回环 HTTP 地址');
  }
  const host = normalizeHostname(url.hostname);
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new MihomoControllerError('invalid_options', 'Mihomo 控制接口必须绑定回环地址');
  }
  if (url.username || url.password) {
    throw new MihomoControllerError('invalid_options', 'Mihomo 控制地址不能包含凭据');
  }
  if (url.port === '') {
    throw new MihomoControllerError('invalid_options', 'Mihomo 控制地址必须显式指定端口');
  }
  if (url.pathname !== '' && url.pathname !== '/') {
    throw new MihomoControllerError('invalid_options', 'Mihomo 控制地址不能包含路径');
  }
  const hostForUrl = host.includes(':') ? `[${host}]` : host;
  return `http://${hostForUrl}:${url.port}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseVersionBody(value: unknown): MihomoVersionInfo {
  if (!isRecord(value)) {
    throw new MihomoControllerError('invalid_response', 'Mihomo 版本响应格式无效');
  }
  const version = asString(value['version']);
  if (!version || version.length === 0) {
    throw new MihomoControllerError('invalid_response', 'Mihomo 版本响应缺少版本号');
  }
  return { version, meta: value['meta'] === true };
}

function parseRulesBody(value: unknown): MihomoRuleInfo[] {
  if (!isRecord(value) || !Array.isArray(value['rules'])) {
    throw new MihomoControllerError('invalid_response', 'Mihomo 规则响应格式无效');
  }
  const rules: MihomoRuleInfo[] = [];
  for (const item of value['rules']) {
    if (!isRecord(item)) {
      throw new MihomoControllerError('invalid_response', 'Mihomo 规则条目格式无效');
    }
    const type = asString(item['type']);
    const payload = asString(item['payload']) ?? '';
    const proxy = asString(item['proxy']);
    if (type === null || proxy === null) {
      throw new MihomoControllerError('invalid_response', 'Mihomo 规则条目缺少字段');
    }
    const index = typeof item['index'] === 'number' ? item['index'] : null;
    rules.push({ index, type, payload, proxy });
  }
  return rules;
}

function parseProxiesBody(value: unknown): Record<string, MihomoProxyInfo> {
  if (!isRecord(value) || !isRecord(value['proxies'])) {
    throw new MihomoControllerError('invalid_response', 'Mihomo 代理响应格式无效');
  }
  const result: Record<string, MihomoProxyInfo> = {};
  for (const [key, item] of Object.entries(value['proxies'])) {
    if (!isRecord(item)) {
      throw new MihomoControllerError('invalid_response', 'Mihomo 代理条目格式无效');
    }
    const name = asString(item['name']) ?? key;
    const type = asString(item['type']) ?? '';
    const info: MihomoProxyInfo = { ...item, name, type };
    result[key] = info;
  }
  return result;
}

function parseConnectionsBody(value: unknown): MihomoConnectionInfo[] {
  if (!isRecord(value)) {
    throw new MihomoControllerError('invalid_response', 'Mihomo 连接响应格式无效');
  }
  const raw = value['connections'];
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new MihomoControllerError('invalid_response', 'Mihomo 连接列表格式无效');
  }
  const connections: MihomoConnectionInfo[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = asString(item['id']);
    if (!id) continue;
    const metadata = isRecord(item['metadata']) ? (item['metadata'] as MihomoConnectionMetadata) : {};
    const chains = Array.isArray(item['chains'])
      ? item['chains'].filter((entry): entry is string => typeof entry === 'string')
      : [];
    connections.push({
      ...item,
      id,
      metadata,
      chains,
      rule: asString(item['rule']) ?? '',
      rulePayload: asString(item['rulePayload']) ?? '',
    });
  }
  return connections;
}

function normalizeInboundPort(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value));
  if (typeof value === 'string' && value.length > 0) return value;
  return null;
}

export function getConnectionInboundPort(connection: MihomoConnectionInfo): string | null {
  return normalizeInboundPort(connection.metadata.inboundPort);
}

export class MihomoController implements MihomoControllerApi {
  private readonly baseUrl: string;
  private readonly secret: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: MihomoControllerOptions) {
    this.baseUrl = parseControllerBaseUrl(options.baseUrl);
    if (!isValidSecret(options.secret)) {
      throw new MihomoControllerError('invalid_options', 'Mihomo 控制接口密钥无效');
    }
    this.secret = options.secret;
    const timeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new MihomoControllerError('invalid_options', 'Mihomo 控制请求超时无效');
    }
    this.requestTimeoutMs = timeout;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async verifyAuth(): Promise<void> {
    const unauthenticated = await this.rawRequest('GET', '/version', {
      timeoutMs: this.requestTimeoutMs,
      authenticate: false,
    });
    if (unauthenticated.status === 200) {
      throw new MihomoControllerError(
        'auth_not_enforced',
        'Mihomo 控制接口未启用密钥鉴权',
        unauthenticated.status,
      );
    }
    if (unauthenticated.status !== 401 && unauthenticated.status !== 403) {
      throw new MihomoControllerError(
        'auth_failed',
        'Mihomo 控制接口鉴权探测失败',
        unauthenticated.status,
      );
    }
    const authenticated = await this.rawRequest('GET', '/version', {
      timeoutMs: this.requestTimeoutMs,
      authenticate: true,
    });
    if (authenticated.status === 401 || authenticated.status === 403) {
      throw new MihomoControllerError('auth_failed', 'Mihomo 控制接口拒绝当前密钥', authenticated.status);
    }
    if (authenticated.status !== 200) {
      throw new MihomoControllerError('auth_failed', 'Mihomo 控制接口鉴权失败', authenticated.status);
    }
  }

  async getVersion(): Promise<MihomoVersionInfo> {
    const response = await this.rawRequest('GET', '/version', {
      timeoutMs: this.requestTimeoutMs,
      authenticate: true,
    });
    this.assertOk(response, '获取 Mihomo 版本');
    return parseVersionBody(response.json);
  }

  async getConfigs(): Promise<Record<string, unknown>> {
    const response = await this.rawRequest('GET', '/configs', {
      timeoutMs: this.requestTimeoutMs,
      authenticate: true,
    });
    this.assertOk(response, '读取 Mihomo 配置');
    if (!isRecord(response.json)) {
      throw new MihomoControllerError('invalid_response', 'Mihomo 配置响应格式无效');
    }
    return response.json;
  }

  async getRules(): Promise<MihomoRuleInfo[]> {
    const response = await this.rawRequest('GET', '/rules', {
      timeoutMs: this.requestTimeoutMs,
      authenticate: true,
    });
    this.assertOk(response, '读取 Mihomo 规则');
    return parseRulesBody(response.json);
  }

  async getProxies(): Promise<Record<string, MihomoProxyInfo>> {
    const response = await this.rawRequest('GET', '/proxies', {
      timeoutMs: this.requestTimeoutMs,
      authenticate: true,
    });
    this.assertOk(response, '读取 Mihomo 代理列表');
    return parseProxiesBody(response.json);
  }

  async getProxy(name: string): Promise<MihomoProxyInfo | null> {
    this.assertProxyName(name);
    const response = await this.rawRequest('GET', `/proxies/${encodeURIComponent(name)}`, {
      timeoutMs: this.requestTimeoutMs,
      authenticate: true,
    });
    if (response.status === 404) return null;
    this.assertOk(response, '读取 Mihomo 节点信息');
    if (!isRecord(response.json)) {
      throw new MihomoControllerError('invalid_response', 'Mihomo 节点响应格式无效');
    }
    const type = asString(response.json['type']) ?? '';
    return { ...response.json, name: asString(response.json['name']) ?? name, type };
  }

  async measureDelay(name: string, request: MihomoDelayRequest): Promise<MihomoDelayOutcome> {
    this.assertProxyName(name);
    if (typeof request.url !== 'string' || request.url.length === 0) {
      throw new MihomoControllerError('invalid_options', '延迟测试目标地址无效');
    }
    if (!Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0) {
      throw new MihomoControllerError('invalid_options', '延迟测试超时无效');
    }
    const params = new URLSearchParams();
    params.set('url', request.url);
    params.set('timeout', String(Math.trunc(request.timeoutMs)));
    if (request.expected !== undefined) params.set('expected', request.expected);

    let response: RawResponse;
    try {
      response = await this.rawRequest(
        'GET',
        `/proxies/${encodeURIComponent(name)}/delay?${params.toString()}`,
        {
          // Mihomo 在达到 timeout 后才返回 504，额外留出本地网络开销。
          timeoutMs: Math.min(Math.trunc(request.timeoutMs) + 2_000, 2_147_483_647),
          authenticate: true,
          ...(request.signal ? { signal: request.signal } : {}),
        },
      );
    } catch (error) {
      if (request.signal?.aborted) {
        return { state: 'failed', httpStatus: null, reason: 'aborted' };
      }
      if (error instanceof MihomoControllerError) {
        if (error.code === 'timeout') {
          return { state: 'failed', httpStatus: null, reason: 'timeout' };
        }
        return { state: 'failed', httpStatus: null, reason: error.code };
      }
      return { state: 'failed', httpStatus: null, reason: 'unreachable' };
    }

    if (response.status === 200) {
      if (!isRecord(response.json)) {
        return { state: 'failed', httpStatus: response.status, reason: 'invalid_response' };
      }
      const delay = response.json['delay'];
      if (typeof delay === 'number' && Number.isFinite(delay) && delay > 0) {
        return { state: 'measured', ms: delay };
      }
      return { state: 'failed', httpStatus: response.status, reason: 'invalid_delay' };
    }
    if (response.status === 408 || response.status === 504) {
      return { state: 'failed', httpStatus: response.status, reason: 'timeout' };
    }
    if (response.status === 503) {
      return { state: 'failed', httpStatus: response.status, reason: 'proxy_error' };
    }
    if (response.status === 404) {
      return { state: 'failed', httpStatus: response.status, reason: 'proxy_missing' };
    }
    if (response.status === 401 || response.status === 403) {
      throw new MihomoControllerError('auth_failed', 'Mihomo 控制接口拒绝当前密钥', response.status);
    }
    return { state: 'failed', httpStatus: response.status, reason: `http_${response.status}` };
  }

  async reloadConfig(configPath: string): Promise<void> {
    if (
      typeof configPath !== 'string' ||
      configPath.length === 0 ||
      /[\u0000-\u001f\u007f]/.test(configPath)
    ) {
      throw new MihomoControllerError('reload_failed', 'Mihomo 配置路径无效');
    }
    const response = await this.rawRequest('PUT', '/configs?force=true', {
      timeoutMs: Math.max(this.requestTimeoutMs, 10_000),
      authenticate: true,
      body: JSON.stringify({ path: configPath }),
      contentType: 'application/json',
    });
    if (response.status === 204 || response.status === 200) return;
    if (response.status === 401 || response.status === 403) {
      throw new MihomoControllerError('auth_failed', 'Mihomo 控制接口拒绝当前密钥', response.status);
    }
    throw new MihomoControllerError(
      'reload_failed',
      `重载 Mihomo 配置失败（HTTP ${response.status}）`,
      response.status,
    );
  }

  async getConnections(): Promise<MihomoConnectionInfo[]> {
    const response = await this.rawRequest('GET', '/connections', {
      timeoutMs: this.requestTimeoutMs,
      authenticate: true,
    });
    this.assertOk(response, '读取 Mihomo 连接列表');
    return parseConnectionsBody(response.json);
  }

  async closeConnection(id: string): Promise<void> {
    if (typeof id !== 'string' || id.length === 0) {
      throw new MihomoControllerError('invalid_options', '连接标识无效');
    }
    const response = await this.rawRequest('DELETE', `/connections/${encodeURIComponent(id)}`, {
      timeoutMs: this.requestTimeoutMs,
      authenticate: true,
    });
    if (response.status === 204 || response.status === 200 || response.status === 404) return;
    if (response.status === 401 || response.status === 403) {
      throw new MihomoControllerError('auth_failed', 'Mihomo 控制接口拒绝当前密钥', response.status);
    }
    throw new MihomoControllerError(
      'http_error',
      `关闭 Mihomo 连接失败（HTTP ${response.status}）`,
      response.status,
    );
  }

  private assertProxyName(name: string): void {
    if (typeof name !== 'string' || name.length === 0 || /\s/.test(name)) {
      throw new MihomoControllerError('invalid_options', '节点代理名称无效');
    }
  }

  private assertOk(response: RawResponse, action: string): void {
    if (response.status === 401 || response.status === 403) {
      throw new MihomoControllerError('auth_failed', 'Mihomo 控制接口拒绝当前密钥', response.status);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new MihomoControllerError(
        'http_error',
        `${action}失败（HTTP ${response.status}）`,
        response.status,
      );
    }
  }

  private async rawRequest(
    method: string,
    path: string,
    options: {
      timeoutMs: number;
      authenticate: boolean;
      body?: string;
      contentType?: string;
      signal?: AbortSignal;
    },
  ): Promise<RawResponse> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options.authenticate) {
      headers['Authorization'] = `Bearer ${this.secret}`;
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = options.contentType ?? 'application/json';
    }
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: options.body,
        redirect: 'error',
        signal,
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new MihomoControllerError('timeout', 'Mihomo 控制接口请求超时');
      }
      throw new MihomoControllerError('unreachable', '无法连接 Mihomo 控制接口');
    }

    const text = await response.text().catch(() => '');
    let json: unknown = null;
    if (text.length > 0) {
      try {
        json = JSON.parse(text) as unknown;
      } catch {
        json = null;
      }
    }
    return { status: response.status, json };
  }
}

interface RawResponse {
  status: number;
  json: unknown;
}
