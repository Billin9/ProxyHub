import {
  isAlias,
  isMap,
  isPair,
  isSeq,
  parseAllDocuments,
  type DocumentOptions,
  type ParseOptions,
  type SchemaOptions,
} from 'yaml';
import {
  failure,
  subscriptionError,
  success,
  type SubscriptionResult,
} from './errors.ts';
import { resolveSubscriptionLimits, type SubscriptionLimits } from './limits.ts';

/**
 * 两种全量订阅（Clash / Mihomo 与 Quantumult X）都能可靠表达的协议。
 * 其余协议只记为单项不兼容（protocol_incompatible），不影响整份清单的解析。
 */
export const DEFAULT_COMPATIBLE_PROTOCOLS = [
  'ss',
  'vmess',
  'trojan',
  'socks5',
  'http',
  'anytls',
] as const;

const PROTOCOL_REQUIRED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  ss: ['cipher', 'password'],
  vmess: ['uuid'],
  vless: ['uuid'],
  trojan: ['password'],
  anytls: ['password'],
  ssr: ['cipher', 'password', 'protocol', 'obfs'],
  socks5: [],
  http: [],
};

/**
 * 节点允许保留的字段：只包含 Clash / Mihomo 代理节点连接参数。
 * 顶层其他配置（mixed-port、dns、rules、proxy-groups、listeners 等）一律不读取；
 * 节点内未知字段也会被丢弃，确保订阅不能夹带非节点配置。
 */
export const ALLOWED_PROXY_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'type',
  'server',
  'port',
  'password',
  'cipher',
  'uuid',
  'alterId',
  'username',
  'auth',
  'auth-str',
  'tls',
  'sni',
  'servername',
  'skip-cert-verify',
  'client-fingerprint',
  'fingerprint',
  'udp',
  'network',
  'flow',
  'up',
  'down',
  'packet-encoding',
  'plugin',
  'plugin-opts',
  'obfs',
  'obfs-host',
  'obfs-password',
  'obfs-uri',
  'obfs-param',
  'protocol',
  'protocol-param',
  'ss-opts',
  'smux',
  'private-key',
  'public-key',
  'pre-shared-key',
  'preshared-key',
  'ip',
  'ipv6',
  'mtu',
  'allowed-ips',
  'reserved',
  'peers',
  'ip-version',
  'dialer-proxy',
  'interface-name',
  'routing-mark',
  'tfo',
  'mptcp',
  'fast-open',
  'persistent-keepalive',
  'amnezia-wg-option',
  'ports',
  'hop-interval',
  'alpn',
  'v2ray-http-upgrade',
  'v2ray-http-upgrade-fast-open',
  'session-id',
  'session-id-length',
  'max-udp-relay',
  'idle-session-check-interval',
  'disable-sni',
  'reduce-rtt',
  'heartbeat-interval',
  'up-speed',
  'down-speed',
  'udp-over-tcp',
  'udp-over-tcp-version',
  'ws-opts',
  'ws-path',
  'ws-headers',
  'grpc-opts',
  'h2-opts',
  'http-opts',
  'xhttp-opts',
  'reality-opts',
  'ech-opts',
  'headers',
  'health-check',
  'override',
  'certificate',
  'private-key-passphrase',
  'ecdh',
  'ca',
  'ca-str',
  'psk',
  'version',
  'obfs-opts',
  'mode',
  'token',
  'congestion-controller',
  'udp-relay-mode',
  'max-idle-time',
  'brutal-opts',
]);

export type NodeCompatibility = 'compatible' | 'incompatible';

export interface ParsedSubscriptionNode {
  /** 节点在 proxies 列表中的原始顺序（从 0 开始）。 */
  index: number;
  name: string;
  type: string;
  server: string;
  port: number;
  compatibility: NodeCompatibility;
  incompatibilityReason: 'protocol_incompatible' | null;
  /** 完整连接参数（已过滤为节点字段并转为普通 JSON 值），供缓存与转换模块使用。 */
  params: Readonly<Record<string, unknown>>;
}

export interface ParsedSubscription {
  nodes: ParsedSubscriptionNode[];
  compatibleCount: number;
  incompatibleCount: number;
}

export interface ParseSubscriptionOptions {
  limits?: Partial<SubscriptionLimits>;
  /** 覆盖默认协议兼容集合（小写协议名）。 */
  compatibleProtocols?: Iterable<string>;
}

type YamlParseOptions = ParseOptions & DocumentOptions & SchemaOptions;

const YAML_PARSE_OPTIONS: YamlParseOptions = {
  schema: 'core',
  version: '1.2',
  strict: true,
  uniqueKeys: true,
  merge: false,
  stringKeys: true,
  resolveKnownTags: false,
  prettyErrors: false,
  logLevel: 'silent',
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface AstInspection {
  hasAlias: boolean;
  depthExceeded: boolean;
}

/** 迭代遍历 AST：拒绝别名节点，并在转为 JS 值之前检查嵌套深度。 */
function inspectYamlAst(root: unknown, maxDepth: number): AstInspection {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 1 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    const { node, depth } = current;
    if (node === null || node === undefined) continue;
    if (depth > maxDepth) return { hasAlias: false, depthExceeded: true };
    if (isAlias(node)) return { hasAlias: true, depthExceeded: false };
    if (isMap(node)) {
      for (const item of node.items) {
        if (isPair(item)) {
          stack.push({ node: item.key, depth: depth + 1 });
          stack.push({ node: item.value, depth: depth + 1 });
        } else {
          stack.push({ node: item, depth: depth + 1 });
        }
      }
    } else if (isSeq(node)) {
      for (const item of node.items) {
        stack.push({ node: item, depth: depth + 1 });
      }
    }
  }
  return { hasAlias: false, depthExceeded: false };
}

function sanitizeValue(value: unknown, depth: number, maxDepth: number): unknown {
  if (depth > maxDepth) throw new RangeError('max_depth');
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non_finite_number');
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1, maxDepth));
  }
  if (isPlainRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (nested === undefined) continue;
      Object.defineProperty(result, key, {
        value: sanitizeValue(nested, depth + 1, maxDepth),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return result;
  }
  throw new TypeError('unsupported_value');
}

function normalizeCompatibleProtocols(protocols?: Iterable<string>): Set<string> {
  const source = protocols ?? DEFAULT_COMPATIBLE_PROTOCOLS;
  const result = new Set<string>();
  for (const protocol of source) {
    result.add(protocol.trim().toLowerCase());
  }
  return result;
}

/**
 * 解析 Clash 订阅文本，只读取顶层 proxies 列表中的节点。
 *
 * 分类规则：
 * - 结构损坏、截断、缺少必填字段、空列表、结构无效或超限：整源拒收（ok: false）。
 * - 清单完整但节点协议不在兼容集合中：保留该节点并标记 protocol_incompatible，
 *   其余节点正常返回（ok: true）。
 */
export function parseSubscriptionText(
  text: string,
  options: ParseSubscriptionOptions = {},
): SubscriptionResult<ParsedSubscription> {
  const limits = resolveSubscriptionLimits(options.limits);

  let byteLength: number;
  try {
    byteLength = Buffer.byteLength(text, 'utf8');
  } catch {
    return failure(subscriptionError('invalid_encoding'));
  }
  if (byteLength > limits.maxDecompressedBytes) {
    return failure(subscriptionError('decompressed_too_large', { limit: limits.maxDecompressedBytes }));
  }

  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (source.trim().length === 0) {
    return failure(subscriptionError('empty_list'));
  }

  let documents: ReturnType<typeof parseAllDocuments>;
  try {
    documents = parseAllDocuments(source, YAML_PARSE_OPTIONS);
  } catch (error) {
    if (error instanceof RangeError) {
      return failure(subscriptionError('parse_depth_exceeded', { limit: limits.maxParseDepth }));
    }
    return failure(subscriptionError('invalid_yaml'));
  }

  if (documents.length === 0) {
    return failure(subscriptionError('empty_list'));
  }
  if (documents.length > 1) {
    return failure(subscriptionError('invalid_structure', { reason: 'multiple_documents' }));
  }

  const doc = documents[0];
  if (!doc) {
    return failure(subscriptionError('empty_list'));
  }
  if (doc.errors.length > 0) {
    if (doc.errors.some((item) => item.code === 'RESOURCE_EXHAUSTION')) {
      return failure(subscriptionError('parse_depth_exceeded', { limit: limits.maxParseDepth }));
    }
    return failure(subscriptionError('invalid_yaml'));
  }
  if (doc.warnings.some((item) => item.code === 'TAG_RESOLVE_FAILED')) {
    return failure(subscriptionError('invalid_structure', { reason: 'unsupported_tag' }));
  }
  if (doc.contents === null || doc.contents === undefined) {
    return failure(subscriptionError('empty_list'));
  }

  const inspection = inspectYamlAst(doc.contents, limits.maxParseDepth);
  if (inspection.hasAlias) {
    return failure(subscriptionError('invalid_structure', { reason: 'unsupported_alias' }));
  }
  if (inspection.depthExceeded) {
    return failure(subscriptionError('parse_depth_exceeded', { limit: limits.maxParseDepth }));
  }

  let root: unknown;
  try {
    root = doc.toJS({ maxAliasCount: 0, mapAsMap: false });
  } catch (error) {
    if (error instanceof ReferenceError) {
      return failure(subscriptionError('invalid_structure', { reason: 'unsupported_alias' }));
    }
    if (error instanceof RangeError) {
      return failure(subscriptionError('parse_depth_exceeded', { limit: limits.maxParseDepth }));
    }
    return failure(subscriptionError('invalid_yaml'));
  }

  if (!isPlainRecord(root)) {
    return failure(subscriptionError('invalid_structure', { reason: 'root_not_mapping' }));
  }
  if (!Object.prototype.hasOwnProperty.call(root, 'proxies')) {
    return failure(subscriptionError('missing_proxies'));
  }
  const proxies = root.proxies;
  if (!Array.isArray(proxies)) {
    return failure(subscriptionError('invalid_structure', { reason: 'proxies_not_sequence' }));
  }
  if (proxies.length === 0) {
    return failure(subscriptionError('empty_list'));
  }
  if (proxies.length > limits.maxEntries) {
    return failure(subscriptionError('too_many_entries', { limit: limits.maxEntries }));
  }

  const compatibleProtocols = normalizeCompatibleProtocols(options.compatibleProtocols);
  const nodes: ParsedSubscriptionNode[] = [];

  for (let index = 0; index < proxies.length; index += 1) {
    const entry = proxies[index];
    if (!isPlainRecord(entry)) {
      return failure(subscriptionError('invalid_structure', { index, reason: 'node_not_mapping' }));
    }

    const rawName = entry.name;
    if (typeof rawName !== 'string' || rawName.trim().length === 0) {
      return failure(subscriptionError('incomplete_node', { index, field: 'name' }));
    }
    const rawType = entry.type;
    if (typeof rawType !== 'string' || rawType.trim().length === 0) {
      return failure(subscriptionError('incomplete_node', { index, field: 'type' }));
    }
    const rawServer = entry.server;
    if (
      typeof rawServer !== 'string' ||
      rawServer.trim().length === 0 ||
      /[\s\u0000-\u001f]/.test(rawServer)
    ) {
      return failure(subscriptionError('incomplete_node', { index, field: 'server' }));
    }
    const rawPort = entry.port;
    let port: number | null = null;
    if (typeof rawPort === 'number') {
      port = rawPort;
    } else if (typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim())) {
      port = Number(rawPort.trim());
    }
    if (port === null || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
      return failure(subscriptionError('incomplete_node', { index, field: 'port' }));
    }

    const type = rawType.trim().toLowerCase();
    const compatible = compatibleProtocols.has(type);
    if (compatible) {
      const requiredFields = PROTOCOL_REQUIRED_FIELDS[type] ?? [];
      for (const field of requiredFields) {
        const fieldValue = entry[field];
        if (
          (typeof fieldValue !== 'string' && typeof fieldValue !== 'number') ||
          String(fieldValue).trim().length === 0
        ) {
          return failure(subscriptionError('incomplete_node', { index, field }));
        }
      }
    }

    const params: Record<string, unknown> = {};
    try {
      for (const key of Object.keys(entry)) {
        if (!ALLOWED_PROXY_FIELDS.has(key)) continue;
        const value = entry[key];
        if (value === undefined) continue;
        Object.defineProperty(params, key, {
          value: sanitizeValue(value, 1, limits.maxParseDepth),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    } catch (error) {
      if (error instanceof RangeError) {
        return failure(subscriptionError('parse_depth_exceeded', { limit: limits.maxParseDepth }));
      }
      return failure(subscriptionError('invalid_structure', { index, reason: 'invalid_value' }));
    }
    params.type = type;
    // port 已在此处规范化为 1-65535 的整数（兼容带引号纯数字字符串）。
    params.port = port;

    const node: ParsedSubscriptionNode = {
      index,
      name: rawName,
      type,
      server: rawServer,
      port,
      compatibility: compatible ? 'compatible' : 'incompatible',
      incompatibilityReason: compatible ? null : 'protocol_incompatible',
      params,
    };
    nodes.push(node);
  }

  const compatibleCount = nodes.filter((node) => node.compatibility === 'compatible').length;
  return success({
    nodes,
    compatibleCount,
    incompatibleCount: nodes.length - compatibleCount,
  });
}
