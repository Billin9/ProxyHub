import type { SourceId } from '@proxyhub/contracts';
import { computeNodeKey } from './identity.ts';
import { hasControlCharacters, isPlainObject } from './helpers.ts';
import {
  KNOWN_PROTOCOLS,
  type CandidateNode,
  type KnownProtocol,
  type ProxyListParseResult,
  type StructuralIssue,
} from './types.ts';

type FieldKind =
  | 'string'
  | 'boolean'
  | 'nonNegativeInteger'
  | 'plainObject'
  | 'numberArray'
  | 'stringArray';

interface ProtocolSchema {
  readonly required: readonly string[];
  readonly optional: Readonly<Record<string, FieldKind>>;
}

const PROTOCOL_SCHEMAS: Readonly<Record<KnownProtocol, ProtocolSchema>> = {
  ss: {
    required: ['cipher', 'password'],
    optional: {
      udp: 'boolean',
      plugin: 'string',
      'plugin-opts': 'plainObject',
    },
  },
  vmess: {
    required: ['uuid'],
    optional: {
      alterId: 'nonNegativeInteger',
      cipher: 'string',
      tls: 'boolean',
      servername: 'string',
      'skip-cert-verify': 'boolean',
      network: 'string',
      'ws-opts': 'plainObject',
      udp: 'boolean',
    },
  },
  trojan: {
    required: ['password'],
    optional: {
      sni: 'string',
      'skip-cert-verify': 'boolean',
      network: 'string',
      'ws-opts': 'plainObject',
      udp: 'boolean',
    },
  },
  vless: {
    required: ['uuid'],
    optional: {
      flow: 'string',
      tls: 'boolean',
      servername: 'string',
      'skip-cert-verify': 'boolean',
      network: 'string',
      'ws-opts': 'plainObject',
      udp: 'boolean',
    },
  },
  hysteria2: {
    required: ['password'],
    optional: {
      sni: 'string',
      'skip-cert-verify': 'boolean',
      udp: 'boolean',
    },
  },
  wireguard: {
    required: ['private-key', 'public-key', 'ip'],
    optional: {
      ipv6: 'string',
      'pre-shared-key': 'string',
      reserved: 'numberArray',
      mtu: 'nonNegativeInteger',
      udp: 'boolean',
      'remote-dns-resolve': 'boolean',
      dns: 'stringArray',
    },
  },
  anytls: {
    required: ['password'],
    optional: {
      sni: 'string',
      'skip-cert-verify': 'boolean',
      udp: 'boolean',
      'client-fingerprint': 'string',
    },
  },
};

const BASE_FIELDS = new Set(['name', 'type', 'server', 'port']);
const KNOWN_PROTOCOL_SET = new Set<string>(KNOWN_PROTOCOLS);

function isKnownProtocol(value: string): value is KnownProtocol {
  return KNOWN_PROTOCOL_SET.has(value);
}

function hasOwn(target: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function checkJsonValue(value: unknown, depth: number): boolean {
  if (depth > 32) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => checkJsonValue(item, depth + 1));
  if (isPlainObject(value)) {
    return Object.values(value).every((item) => checkJsonValue(item, depth + 1));
  }
  return false;
}

function matchesKind(value: unknown, kind: FieldKind): boolean {
  switch (kind) {
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'nonNegativeInteger':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0;
    case 'plainObject':
      return isPlainObject(value);
    case 'numberArray':
      return (
        Array.isArray(value) &&
        value.every((item) => typeof item === 'number' && Number.isFinite(item))
      );
    case 'stringArray':
      return Array.isArray(value) && value.every((item) => typeof item === 'string');
  }
}

function validateWsOptsShape(
  value: Record<string, unknown>,
  index: number,
  issues: StructuralIssue[],
): void {
  if (hasOwn(value, 'path') && typeof value['path'] !== 'string') {
    issues.push({
      code: 'invalid_field_type',
      index,
      field: 'ws-opts.path',
      message: `第 ${index + 1} 项的 ws-opts.path 必须为字符串`,
    });
  }
  if (hasOwn(value, 'headers')) {
    const headers = value['headers'];
    if (!isPlainObject(headers)) {
      issues.push({
        code: 'invalid_field_type',
        index,
        field: 'ws-opts.headers',
        message: `第 ${index + 1} 项的 ws-opts.headers 必须为键值映射`,
      });
    } else if (!Object.values(headers).every((item) => typeof item === 'string')) {
      issues.push({
        code: 'invalid_field_type',
        index,
        field: 'ws-opts.headers',
        message: `第 ${index + 1} 项的 ws-opts.headers 只接受字符串值`,
      });
    }
  }
}

function validateEntry(
  sourceId: SourceId,
  raw: unknown,
  index: number,
  issues: StructuralIssue[],
): CandidateNode | null {
  if (!isPlainObject(raw)) {
    issues.push({
      code: 'invalid_proxy_entry',
      index,
      message: `第 ${index + 1} 项不是节点对象`,
    });
    return null;
  }

  const before = issues.length;

  let name: string | undefined;
  if (!hasOwn(raw, 'name') || raw['name'] === null || raw['name'] === undefined) {
    issues.push({
      code: 'missing_required_field',
      index,
      field: 'name',
      message: `第 ${index + 1} 项缺少必填字段 name`,
    });
  } else if (typeof raw['name'] !== 'string') {
    issues.push({
      code: 'invalid_field_type',
      index,
      field: 'name',
      message: `第 ${index + 1} 项的 name 必须为字符串`,
    });
  } else {
    const trimmed = raw['name'].trim();
    if (trimmed.length === 0 || hasControlCharacters(trimmed)) {
      issues.push({
        code: 'invalid_name',
        index,
        field: 'name',
        message: `第 ${index + 1} 项的 name 不能为空或包含控制字符`,
      });
    } else {
      name = trimmed;
    }
  }

  let protocol: string | undefined;
  if (!hasOwn(raw, 'type') || raw['type'] === null || raw['type'] === undefined) {
    issues.push({
      code: 'missing_required_field',
      index,
      field: 'type',
      message: `第 ${index + 1} 项缺少必填字段 type`,
    });
  } else if (typeof raw['type'] !== 'string') {
    issues.push({
      code: 'invalid_field_type',
      index,
      field: 'type',
      message: `第 ${index + 1} 项的 type 必须为字符串`,
    });
  } else {
    const normalized = raw['type'].trim().toLowerCase();
    if (normalized.length === 0 || /\s/.test(normalized) || hasControlCharacters(normalized)) {
      issues.push({
        code: 'invalid_protocol',
        index,
        field: 'type',
        message: `第 ${index + 1} 项的 type 无效`,
      });
    } else {
      protocol = normalized;
    }
  }

  let server: string | undefined;
  if (!hasOwn(raw, 'server') || raw['server'] === null || raw['server'] === undefined) {
    issues.push({
      code: 'missing_required_field',
      index,
      field: 'server',
      message: `第 ${index + 1} 项缺少必填字段 server`,
    });
  } else if (typeof raw['server'] !== 'string') {
    issues.push({
      code: 'invalid_field_type',
      index,
      field: 'server',
      message: `第 ${index + 1} 项的 server 必须为字符串`,
    });
  } else {
    let normalized = raw['server'].trim();
    if (normalized.startsWith('[') && normalized.endsWith(']')) {
      normalized = normalized.slice(1, -1);
    }
    normalized = normalized.toLowerCase();
    if (
      normalized.length === 0 ||
      /[\s/?#@,]/.test(normalized) ||
      hasControlCharacters(normalized)
    ) {
      issues.push({
        code: 'invalid_server',
        index,
        field: 'server',
        message: `第 ${index + 1} 项的 server 无效`,
      });
    } else {
      server = normalized;
    }
  }

  let port: number | undefined;
  if (!hasOwn(raw, 'port') || raw['port'] === null || raw['port'] === undefined) {
    issues.push({
      code: 'missing_required_field',
      index,
      field: 'port',
      message: `第 ${index + 1} 项缺少必填字段 port`,
    });
  } else {
    const value = raw['port'];
    let parsed: number | null = null;
    if (typeof value === 'number') {
      parsed = value;
    } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      parsed = Number(value.trim());
    }
    if (parsed === null || !Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      issues.push({
        code: 'invalid_port',
        index,
        field: 'port',
        message: `第 ${index + 1} 项的 port 必须为 1-65535 的整数`,
      });
    } else {
      port = parsed;
    }
  }

  const params: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (BASE_FIELDS.has(key)) continue;
    const value = raw[key];
    if (value === undefined) continue;
    if (!checkJsonValue(value, 0)) {
      issues.push({
        code: 'invalid_field_type',
        index,
        field: key,
        message: `第 ${index + 1} 项的字段 ${key} 值无效`,
      });
      continue;
    }
    Object.defineProperty(params, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  if (protocol !== undefined && isKnownProtocol(protocol)) {
    const schema = PROTOCOL_SCHEMAS[protocol];
    for (const field of schema.required) {
      if (!hasOwn(raw, field) || raw[field] === null || raw[field] === undefined) {
        issues.push({
          code: 'missing_required_field',
          index,
          field,
          message: `第 ${index + 1} 项（${protocol}）缺少必填字段 ${field}`,
        });
        continue;
      }
      const value = raw[field];
      if (typeof value !== 'string' || value.trim().length === 0) {
        issues.push({
          code: 'invalid_field_type',
          index,
          field,
          message: `第 ${index + 1} 项（${protocol}）的必填字段 ${field} 必须为非空字符串`,
        });
      }
    }
    for (const [field, kind] of Object.entries(schema.optional)) {
      if (!hasOwn(raw, field) || raw[field] === undefined) continue;
      if (!matchesKind(raw[field], kind)) {
        issues.push({
          code: 'invalid_field_type',
          index,
          field,
          message: `第 ${index + 1} 项（${protocol}）的字段 ${field} 类型无效`,
        });
        continue;
      }
      if (field === 'ws-opts') {
        validateWsOptsShape(raw[field] as Record<string, unknown>, index, issues);
      }
    }
  }

  if (issues.length > before) return null;
  if (name === undefined || protocol === undefined || server === undefined || port === undefined) {
    return null;
  }

  const nodeKey = computeNodeKey(sourceId, { protocol, server, port, params });
  return {
    sourceId,
    nodeKey,
    name,
    protocol,
    server,
    port,
    params,
    raw,
  };
}

/**
 * 校验并规范化 Clash `proxies` 列表。
 * 任一项结构损坏或缺少必填字段时整源拒收（ok=false），不返回部分结果。
 * 协议不在兼容表内属于明确不兼容，不在此处拒收。
 */
export function parseProxyList(sourceId: SourceId, input: unknown): ProxyListParseResult {
  if (!Array.isArray(input)) {
    return {
      ok: false,
      kind: 'structural',
      message: '节点清单结构损坏，整源拒收：proxies 必须为列表',
      issues: [
        {
          code: 'invalid_proxy_list',
          message: 'proxies 必须为列表',
        },
      ],
    };
  }

  const issues: StructuralIssue[] = [];
  const nodes: CandidateNode[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const node = validateEntry(sourceId, input[index], index, issues);
    if (node !== null) nodes.push(node);
  }

  if (issues.length > 0) {
    const first = issues[0];
    const suffix = first === undefined ? '' : `：${first.message}`;
    return {
      ok: false,
      kind: 'structural',
      message: `节点清单结构损坏，整源拒收${suffix}`,
      issues,
    };
  }

  return { ok: true, nodes };
}

/**
 * 校验 Clash 订阅顶层对象（已经过 YAML 解析）。
 * YAML 语法错误或截断由解析层判为结构损坏；此处核对顶层 proxies 列表与每个节点。
 */
export function parseClashSubscription(sourceId: SourceId, document: unknown): ProxyListParseResult {
  if (!isPlainObject(document) || !hasOwn(document, 'proxies')) {
    return {
      ok: false,
      kind: 'structural',
      message: '节点清单结构损坏，整源拒收：缺少 proxies 列表',
      issues: [
        {
          code: 'missing_proxies_list',
          message: '缺少 proxies 列表',
        },
      ],
    };
  }
  return parseProxyList(sourceId, document['proxies']);
}
