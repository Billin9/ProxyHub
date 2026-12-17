import { isPlainObject } from './helpers.ts';
import {
  CLIENT_LABELS,
  KNOWN_PROTOCOLS,
  NodeCompatibilityError,
  type CandidateNode,
  type IncompatibilityCode,
  type KnownProtocol,
  type NodeClient,
} from './types.ts';

export interface ClientSupport {
  readonly supported: boolean;
  readonly note: string;
}

export interface ProtocolCompatibilityEntry {
  readonly protocol: KnownProtocol;
  readonly clash: ClientSupport;
  readonly qx: ClientSupport;
  readonly shadowrocket: ClientSupport;
  readonly requiredParameters: readonly string[];
  readonly optionalParameters: readonly string[];
}

/** 协议维度的兼容表：Clash Provider / QX Server Remote / Shadowrocket 单节点。 */
export const PROTOCOL_COMPATIBILITY: Readonly<Record<KnownProtocol, ProtocolCompatibilityEntry>> = {
  ss: {
    protocol: 'ss',
    clash: { supported: true, note: '原生输出；保留基础参数及 obfs / v2ray-plugin 插件参数。' },
    qx: {
      supported: true,
      note: '转换为 shadowsocks= 行；插件映射为 obfs=http|tls|ws|wss。',
    },
    shadowrocket: {
      supported: true,
      note: '仅支持基础 Shadowsocks；带 plugin/plugin-opts 的节点禁用小火箭入口并给出原因。',
    },
    requiredParameters: ['cipher', 'password'],
    optionalParameters: ['udp', 'plugin', 'plugin-opts'],
  },
  vmess: {
    protocol: 'vmess',
    clash: { supported: true, note: '原生输出；支持 tcp/ws 与 TLS。' },
    qx: {
      supported: true,
      note: '转换为 vmess= 行；cipher=auto 映射为 chacha20-ietf-poly1305，alterId>0 映射为 aead=false。',
    },
    shadowrocket: {
      supported: true,
      note: '输出 vmess://<base64(JSON)> 分享链接。',
    },
    requiredParameters: ['uuid'],
    optionalParameters: [
      'alterId',
      'cipher',
      'tls',
      'servername',
      'skip-cert-verify',
      'network',
      'ws-opts',
      'udp',
    ],
  },
  trojan: {
    protocol: 'trojan',
    clash: { supported: true, note: '原生输出；支持 tcp/ws。' },
    qx: { supported: true, note: '转换为 trojan= 行；over-tls/tls-host 或 obfs=wss。' },
    shadowrocket: { supported: true, note: '输出 trojan:// 分享链接。' },
    requiredParameters: ['password'],
    optionalParameters: ['sni', 'skip-cert-verify', 'network', 'ws-opts', 'udp'],
  },
  vless: {
    protocol: 'vless',
    clash: { supported: true, note: '原生输出；支持 tcp/ws 与 TLS。' },
    qx: {
      supported: true,
      note: '转换为 vless= 行；method=none，flow 映射为 vless-flow。',
    },
    shadowrocket: { supported: true, note: '输出 vless:// 分享链接。' },
    requiredParameters: ['uuid'],
    optionalParameters: [
      'flow',
      'tls',
      'servername',
      'skip-cert-verify',
      'network',
      'ws-opts',
      'udp',
    ],
  },
  hysteria2: {
    protocol: 'hysteria2',
    clash: { supported: true, note: 'Clash Provider 可透传已支持的字段。' },
    qx: { supported: false, note: '首版兼容表未纳入 QX Server Remote，不参与排名。' },
    shadowrocket: { supported: false, note: '首版不提供 hysteria2 小火箭单节点导出。' },
    requiredParameters: ['password'],
    optionalParameters: ['sni', 'skip-cert-verify', 'udp'],
  },
  wireguard: {
    protocol: 'wireguard',
    clash: { supported: true, note: 'Clash Provider 可透传已支持的字段。' },
    qx: { supported: false, note: 'QX Server Remote 不支持 WireGuard，不参与排名。' },
    shadowrocket: { supported: false, note: '首版不提供 wireguard 小火箭单节点导出。' },
    requiredParameters: ['private-key', 'public-key', 'ip'],
    optionalParameters: [
      'ipv6',
      'pre-shared-key',
      'reserved',
      'mtu',
      'udp',
      'remote-dns-resolve',
      'dns',
    ],
  },
  anytls: {
    protocol: 'anytls',
    clash: {
      supported: true,
      note: '原生输出；透传 password、sni、skip-cert-verify、udp 与 client-fingerprint。',
    },
    qx: {
      supported: true,
      note: '转换为 anytls= 行；over-tls=true、tls-host、tls-verification、udp-relay；client-fingerprint 使用 QX 客户端默认 TLS 指纹。',
    },
    shadowrocket: {
      supported: true,
      note: '输出 anytls:// 分享链接（password 百分号编码，sni 与 insecure 查询参数）；udp/client-fingerprint 使用客户端默认。',
    },
    requiredParameters: ['password'],
    optionalParameters: ['sni', 'skip-cert-verify', 'udp', 'client-fingerprint'],
  },
};

export interface ParameterCompatibilityRow {
  readonly protocol: KnownProtocol;
  readonly parameter: string;
  readonly required: boolean;
  readonly clash: boolean;
  readonly qx: boolean;
  readonly shadowrocket: boolean;
  readonly mapping: string;
}

/** 参数维度的兼容表（供文档、测试与后续任务判断能力；实际转换以转换器为准）。 */
export const PARAMETER_COMPATIBILITY: readonly ParameterCompatibilityRow[] = [
  // Shadowsocks
  {
    protocol: 'ss',
    parameter: 'cipher',
    required: true,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'Clash cipher → QX method → SIP002 userinfo 的 method:password。',
  },
  {
    protocol: 'ss',
    parameter: 'password',
    required: true,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'Clash password → QX password → SIP002 userinfo。',
  },
  {
    protocol: 'ss',
    parameter: 'udp',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX 显式输出 udp-relay；Shadowrocket 使用客户端默认 UDP 转发。',
  },
  {
    protocol: 'ss',
    parameter: 'plugin',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: false,
    mapping: '支持 obfs（映射 obfs=http|tls）与 v2ray-plugin（映射 obfs=ws|wss）；小火箭入口禁用。',
  },
  {
    protocol: 'ss',
    parameter: 'plugin-opts',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: false,
    mapping: 'obfs: mode/host；v2ray-plugin: mode/tls/host/path/skip-cert-verify；小火箭入口禁用。',
  },
  // VMess
  {
    protocol: 'vmess',
    parameter: 'uuid',
    required: true,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX password / Shadowrocket JSON id。',
  },
  {
    protocol: 'vmess',
    parameter: 'alterId',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'alterId>0 时 QX 输出 aead=false；Shadowrocket JSON aid 保留原值。',
  },
  {
    protocol: 'vmess',
    parameter: 'cipher',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX method：auto→chacha20-ietf-poly1305，其余支持值透传；Shadowrocket JSON scy。',
  },
  {
    protocol: 'vmess',
    parameter: 'tls',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX obfs=over-tls（tcp）或 wss（ws）；Shadowrocket JSON tls/tls。',
  },
  {
    protocol: 'vmess',
    parameter: 'servername',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: '仅 tls=true 时允许；QX obfs-host、Shadowrocket JSON sni。',
  },
  {
    protocol: 'vmess',
    parameter: 'skip-cert-verify',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX tls-verification（默认校验）；Shadowrocket allowInsecure。',
  },
  {
    protocol: 'vmess',
    parameter: 'network',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: '支持 tcp 与 ws；其余传输方式明确不兼容。',
  },
  {
    protocol: 'vmess',
    parameter: 'ws-opts',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: '支持 path 与 headers.Host；QX 映射 obfs-uri / obfs-host；小火箭映射 path/host。',
  },
  {
    protocol: 'vmess',
    parameter: 'udp',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX udp-relay；Shadowrocket 使用客户端默认 UDP 转发。',
  },
  // Trojan
  {
    protocol: 'trojan',
    parameter: 'password',
    required: true,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX password / Shadowrocket userinfo。',
  },
  {
    protocol: 'trojan',
    parameter: 'sni',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX tls-host（tcp）或 obfs-host（ws）；Shadowrocket sni。',
  },
  {
    protocol: 'trojan',
    parameter: 'skip-cert-verify',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX tls-verification（默认校验）；Shadowrocket allowInsecure。',
  },
  {
    protocol: 'trojan',
    parameter: 'network',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: '支持 tcp 与 ws；ws 在 QX 中映射为 obfs=wss。',
  },
  {
    protocol: 'trojan',
    parameter: 'ws-opts',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: '支持 path 与 headers.Host；QX ws 下 SNI 与 Host 必须一致。',
  },
  {
    protocol: 'trojan',
    parameter: 'udp',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX udp-relay；Shadowrocket 使用客户端默认 UDP 转发。',
  },
  // VLESS
  {
    protocol: 'vless',
    parameter: 'uuid',
    required: true,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX password / Shadowrocket userinfo。',
  },
  {
    protocol: 'vless',
    parameter: 'flow',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX vless-flow / Shadowrocket flow 查询参数。',
  },
  {
    protocol: 'vless',
    parameter: 'tls',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX obfs=over-tls（tcp）或 wss（ws）；Shadowrocket security=tls|none。',
  },
  {
    protocol: 'vless',
    parameter: 'servername',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: '仅 tls=true 时允许；QX obfs-host、Shadowrocket sni。',
  },
  {
    protocol: 'vless',
    parameter: 'skip-cert-verify',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX tls-verification（默认校验）；Shadowrocket allowInsecure。',
  },
  {
    protocol: 'vless',
    parameter: 'network',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: '支持 tcp 与 ws；其余传输方式明确不兼容。',
  },
  {
    protocol: 'vless',
    parameter: 'ws-opts',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: '支持 path 与 headers.Host；QX 映射 obfs-uri / obfs-host。',
  },
  {
    protocol: 'vless',
    parameter: 'udp',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'QX udp-relay；Shadowrocket 使用客户端默认 UDP 转发。',
  },
  // Hysteria2
  {
    protocol: 'hysteria2',
    parameter: 'password',
    required: true,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不兼容。',
  },
  {
    protocol: 'hysteria2',
    parameter: 'sni',
    required: false,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不兼容。',
  },
  {
    protocol: 'hysteria2',
    parameter: 'skip-cert-verify',
    required: false,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不兼容。',
  },
  {
    protocol: 'hysteria2',
    parameter: 'udp',
    required: false,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不兼容。',
  },
  // WireGuard
  {
    protocol: 'wireguard',
    parameter: 'private-key',
    required: true,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不支持 WireGuard。',
  },
  {
    protocol: 'wireguard',
    parameter: 'public-key',
    required: true,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不支持 WireGuard。',
  },
  {
    protocol: 'wireguard',
    parameter: 'ip',
    required: true,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不支持 WireGuard。',
  },
  {
    protocol: 'wireguard',
    parameter: 'ipv6',
    required: false,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不支持 WireGuard。',
  },
  {
    protocol: 'wireguard',
    parameter: 'pre-shared-key',
    required: false,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不支持 WireGuard。',
  },
  {
    protocol: 'wireguard',
    parameter: 'reserved',
    required: false,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不支持 WireGuard。',
  },
  {
    protocol: 'wireguard',
    parameter: 'mtu',
    required: false,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不支持 WireGuard。',
  },
  {
    protocol: 'wireguard',
    parameter: 'udp',
    required: false,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不支持 WireGuard。',
  },
  {
    protocol: 'wireguard',
    parameter: 'remote-dns-resolve',
    required: false,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不支持 WireGuard。',
  },
  {
    protocol: 'wireguard',
    parameter: 'dns',
    required: false,
    clash: true,
    qx: false,
    shadowrocket: false,
    mapping: '仅 Clash Provider 透传；QX 不支持 WireGuard。',
  },
  // AnyTLS
  {
    protocol: 'anytls',
    parameter: 'password',
    required: true,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'Clash password → QX password → anytls:// auth（百分号编码）。',
  },
  {
    protocol: 'anytls',
    parameter: 'sni',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'Clash 原样透传 → QX tls-host → anytls:// 查询参数 sni（缺省时客户端按 hostname 处理）。',
  },
  {
    protocol: 'anytls',
    parameter: 'skip-cert-verify',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'Clash 原样透传 → QX tls-verification=true|false（总是显式输出）→ anytls:// insecure=1|0。',
  },
  {
    protocol: 'anytls',
    parameter: 'udp',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'Clash 原样透传 → QX udp-relay=true|false；Shadowrocket 使用客户端默认 UDP 转发。',
  },
  {
    protocol: 'anytls',
    parameter: 'client-fingerprint',
    required: false,
    clash: true,
    qx: true,
    shadowrocket: true,
    mapping: 'Clash 原样透传；QX 与 Shadowrocket 无对应字段，接受该参数并使用客户端默认 TLS 指纹（不输出、不视为不兼容）。',
  },
];

const KNOWN_PROTOCOL_SET = new Set<string>(KNOWN_PROTOCOLS);

export function isKnownProtocol(protocol: string): protocol is KnownProtocol {
  return KNOWN_PROTOCOL_SET.has(protocol);
}

export function getProtocolCompatibility(protocol: string): ProtocolCompatibilityEntry | undefined {
  return isKnownProtocol(protocol) ? PROTOCOL_COMPATIBILITY[protocol] : undefined;
}

export function clientSupportsProtocol(client: NodeClient, protocol: string): boolean {
  const entry = getProtocolCompatibility(protocol);
  return entry !== undefined && entry[client].supported;
}

export function allParametersForProtocol(protocol: KnownProtocol): readonly string[] {
  const entry = PROTOCOL_COMPATIBILITY[protocol];
  return [...entry.requiredParameters, ...entry.optionalParameters];
}

export function incompatibility(
  client: NodeClient,
  node: CandidateNode,
  code: IncompatibilityCode,
  message: string,
  parameter?: string,
): NodeCompatibilityError {
  const failure =
    parameter === undefined
      ? { client, code, protocol: node.protocol, message }
      : { client, code, protocol: node.protocol, parameter, message };
  return new NodeCompatibilityError(failure);
}

export function assertClientProtocol(client: NodeClient, node: CandidateNode): KnownProtocol {
  const entry = getProtocolCompatibility(node.protocol);
  if (!entry) {
    throw incompatibility(
      client,
      node,
      'protocol_unsupported',
      `${CLIENT_LABELS[client]} 不支持协议：${node.protocol}`,
    );
  }
  if (!entry[client].supported) {
    throw incompatibility(
      client,
      node,
      'protocol_unsupported',
      `${CLIENT_LABELS[client]} 不支持协议：${node.protocol}`,
    );
  }
  return entry.protocol;
}

export function assertAllowedParams(
  client: NodeClient,
  node: CandidateNode,
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(node.params)
    .filter((key) => !allowedSet.has(key))
    .sort();
  if (unknown.length === 0) return;
  const parameter = unknown.length === 1 ? unknown[0] : unknown.join(',');
  throw incompatibility(
    client,
    node,
    'parameter_unsupported',
    `${CLIENT_LABELS[client]} 不支持参数：${unknown.join('、')}`,
    parameter,
  );
}

export function readRequiredString(
  client: NodeClient,
  node: CandidateNode,
  key: string,
): string {
  const value = node.params[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达缺少或无效的必填参数：${key}`,
      key,
    );
  }
  return value;
}

export function readOptionalString(
  client: NodeClient,
  node: CandidateNode,
  key: string,
): string | undefined {
  const value = node.params[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达参数 ${key} 的值`,
      key,
    );
  }
  return value;
}

export function readOptionalBoolean(
  client: NodeClient,
  node: CandidateNode,
  key: string,
  fallback: boolean,
): boolean {
  const value = node.params[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达参数 ${key} 的值`,
      key,
    );
  }
  return value;
}

export function readOptionalNonNegativeInteger(
  client: NodeClient,
  node: CandidateNode,
  key: string,
  fallback: number,
): number {
  const value = node.params[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达参数 ${key} 的值`,
      key,
    );
  }
  return value;
}

export interface TransportConfig {
  readonly network: 'tcp' | 'ws';
  readonly wsPath?: string;
  readonly wsHost?: string;
}

export function readTransport(client: NodeClient, node: CandidateNode): TransportConfig {
  const rawNetwork = node.params['network'];
  let network: 'tcp' | 'ws' = 'tcp';
  if (rawNetwork !== undefined) {
    if (rawNetwork === 'tcp' || rawNetwork === 'ws') {
      network = rawNetwork;
    } else {
      throw incompatibility(
        client,
        node,
        'parameter_value_unsupported',
        `${CLIENT_LABELS[client]} 不支持传输方式：${String(rawNetwork)}`,
        'network',
      );
    }
  }

  const rawWsOpts = node.params['ws-opts'];
  if (rawWsOpts === undefined) return { network };
  if (!isPlainObject(rawWsOpts)) {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达 ws-opts`,
      'ws-opts',
    );
  }
  if (network !== 'ws') {
    throw incompatibility(
      client,
      node,
      'parameter_not_representable',
      `${CLIENT_LABELS[client]} 仅在 network=ws 时支持 ws-opts`,
      'ws-opts',
    );
  }

  const allowed = new Set(['path', 'headers']);
  const unknownKeys = Object.keys(rawWsOpts)
    .filter((key) => !allowed.has(key))
    .sort();
  if (unknownKeys.length > 0) {
    const first = unknownKeys[0] ?? 'ws-opts';
    throw incompatibility(
      client,
      node,
      'parameter_unsupported',
      `${CLIENT_LABELS[client]} 不支持 ws-opts 参数：${unknownKeys.join('、')}`,
      `ws-opts.${first}`,
    );
  }

  let wsPath: string | undefined;
  if (rawWsOpts['path'] !== undefined) {
    if (typeof rawWsOpts['path'] !== 'string') {
      throw incompatibility(
        client,
        node,
        'parameter_value_unsupported',
        `${CLIENT_LABELS[client]} 无法表达 ws-opts.path`,
        'ws-opts.path',
      );
    }
    wsPath = rawWsOpts['path'];
  }

  let wsHost: string | undefined;
  const rawHeaders = rawWsOpts['headers'];
  if (rawHeaders !== undefined) {
    if (!isPlainObject(rawHeaders)) {
      throw incompatibility(
        client,
        node,
        'parameter_value_unsupported',
        `${CLIENT_LABELS[client]} 无法表达 ws-opts.headers`,
        'ws-opts.headers',
      );
    }
    const entries = Object.entries(rawHeaders);
    if (entries.some(([, value]) => typeof value !== 'string')) {
      throw incompatibility(
        client,
        node,
        'parameter_value_unsupported',
        `${CLIENT_LABELS[client]} 仅接受字符串请求头值`,
        'ws-opts.headers',
      );
    }
    const hostKeys = entries
      .filter(([key]) => key.toLowerCase() === 'host')
      .map(([key]) => key);
    const otherKeys = entries
      .filter(([key]) => key.toLowerCase() !== 'host')
      .map(([key]) => key)
      .sort();
    if (otherKeys.length > 0) {
      const first = otherKeys[0] ?? 'headers';
      throw incompatibility(
        client,
        node,
        'parameter_unsupported',
        `${CLIENT_LABELS[client]} 不支持自定义请求头：${otherKeys.join('、')}`,
        `ws-opts.headers.${first}`,
      );
    }
    if (hostKeys.length > 1) {
      throw incompatibility(
        client,
        node,
        'parameter_not_representable',
        `${CLIENT_LABELS[client]} 无法表达重复的 Host 请求头`,
        'ws-opts.headers',
      );
    }
    const hostKey = hostKeys[0];
    if (hostKey !== undefined) {
      const value = rawHeaders[hostKey];
      if (typeof value === 'string') wsHost = value;
    }
  }

  return { network, wsPath, wsHost };
}

export interface VmessCipherMapping {
  /** Clash/Shadowrocket 使用的原值（缺省为 auto）。 */
  readonly source: string;
  /** QX method 取值。 */
  readonly qx: string;
}

const VMESS_CIPHERS = new Map<string, string>([
  ['auto', 'chacha20-ietf-poly1305'],
  ['aes-128-gcm', 'aes-128-gcm'],
  ['chacha20-poly1305', 'chacha20-poly1305'],
  ['chacha20-ietf-poly1305', 'chacha20-ietf-poly1305'],
  ['none', 'none'],
]);

export function readVmessCipher(client: NodeClient, node: CandidateNode): VmessCipherMapping {
  const raw = node.params['cipher'];
  if (raw === undefined) return { source: 'auto', qx: 'chacha20-ietf-poly1305' };
  if (typeof raw !== 'string') {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达 VMess 加密方式`,
      'cipher',
    );
  }
  const mapped = VMESS_CIPHERS.get(raw);
  if (mapped === undefined) {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 不支持 VMess 加密方式：${raw}`,
      'cipher',
    );
  }
  return { source: raw, qx: mapped };
}

export function readVlessFlow(client: NodeClient, node: CandidateNode): string | undefined {
  const flow = readOptionalString(client, node, 'flow');
  if (flow === undefined) return undefined;
  if (flow.length === 0) {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达空的 flow`,
      'flow',
    );
  }
  return flow;
}

export interface TlsFields {
  readonly tls: boolean;
  readonly servername?: string;
  readonly skipCertVerify: boolean;
}

/** VMess / VLESS 的 TLS 字段（trojan 自身默认 TLS，使用 readTrojanTls）。 */
export function readTlsFields(client: NodeClient, node: CandidateNode): TlsFields {
  const tls = readOptionalBoolean(client, node, 'tls', false);
  const servername = readOptionalString(client, node, 'servername');
  if (servername !== undefined) {
    if (servername.length === 0) {
      throw incompatibility(
        client,
        node,
        'parameter_value_unsupported',
        `${CLIENT_LABELS[client]} 无法表达空的 servername`,
        'servername',
      );
    }
    if (!tls) {
      throw incompatibility(
        client,
        node,
        'parameter_not_representable',
        `${CLIENT_LABELS[client]} 仅在 tls=true 时支持 servername`,
        'servername',
      );
    }
  }
  const skipCertVerify = readOptionalBoolean(client, node, 'skip-cert-verify', false);
  return { tls, servername, skipCertVerify };
}

export interface TrojanTlsFields {
  readonly sni?: string;
  readonly skipCertVerify: boolean;
}

export function readTrojanTls(client: NodeClient, node: CandidateNode): TrojanTlsFields {
  const sni = readOptionalString(client, node, 'sni');
  if (sni !== undefined && sni.length === 0) {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达空的 sni`,
      'sni',
    );
  }
  const skipCertVerify = readOptionalBoolean(client, node, 'skip-cert-verify', false);
  return { sni, skipCertVerify };
}

export interface AnyTlsFields {
  readonly sni?: string;
  readonly skipCertVerify: boolean;
  readonly udp: boolean;
  readonly clientFingerprint?: string;
}

/** AnyTLS 连接字段：Clash/Mihomo 原生字段，三种客户端共用校验。 */
export function readAnyTlsFields(client: NodeClient, node: CandidateNode): AnyTlsFields {
  const sni = readOptionalString(client, node, 'sni');
  if (sni !== undefined && sni.length === 0) {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达空的 sni`,
      'sni',
    );
  }
  const skipCertVerify = readOptionalBoolean(client, node, 'skip-cert-verify', false);
  const udp = readOptionalBoolean(client, node, 'udp', false);
  const clientFingerprint = readOptionalString(client, node, 'client-fingerprint');
  if (clientFingerprint !== undefined && clientFingerprint.length === 0) {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达空的 client-fingerprint`,
      'client-fingerprint',
    );
  }
  return { sni, skipCertVerify, udp, clientFingerprint };
}

export type SsPlugin =
  | { readonly kind: 'obfs'; readonly mode: 'http' | 'tls'; readonly host?: string }
  | {
      readonly kind: 'v2ray-plugin';
      readonly tls: boolean;
      readonly host?: string;
      readonly path?: string;
      readonly skipCertVerify: boolean;
    };

function readPluginOptString(
  client: NodeClient,
  node: CandidateNode,
  opts: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = opts[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达 plugin-opts.${key}`,
      `plugin-opts.${key}`,
    );
  }
  return value;
}

function readPluginOptBoolean(
  client: NodeClient,
  node: CandidateNode,
  opts: Record<string, unknown>,
  key: string,
  fallback: boolean,
): boolean {
  const value = opts[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达 plugin-opts.${key}`,
      `plugin-opts.${key}`,
    );
  }
  return value;
}

export function readSsPlugin(client: NodeClient, node: CandidateNode): SsPlugin | undefined {
  const pluginRaw = node.params['plugin'];
  const optsRaw = node.params['plugin-opts'];
  if (pluginRaw === undefined && optsRaw === undefined) return undefined;
  if (pluginRaw === undefined) {
    throw incompatibility(
      client,
      node,
      'parameter_not_representable',
      `${CLIENT_LABELS[client]} 需要 plugin 与 plugin-opts 成对出现`,
      'plugin-opts',
    );
  }
  if (typeof pluginRaw !== 'string' || pluginRaw.length === 0) {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 无法表达 Shadowsocks 插件名`,
      'plugin',
    );
  }
  if (!isPlainObject(optsRaw)) {
    throw incompatibility(
      client,
      node,
      'parameter_value_unsupported',
      `${CLIENT_LABELS[client]} 的 Shadowsocks 插件缺少 plugin-opts`,
      'plugin-opts',
    );
  }
  const opts = optsRaw;

  if (pluginRaw === 'obfs') {
    const unknown = Object.keys(opts)
      .filter((key) => key !== 'mode' && key !== 'host')
      .sort();
    if (unknown.length > 0) {
      const first = unknown[0] ?? 'plugin-opts';
      throw incompatibility(
        client,
        node,
        'parameter_unsupported',
        `${CLIENT_LABELS[client]} 不支持 obfs 参数：${unknown.join('、')}`,
        `plugin-opts.${first}`,
      );
    }
    const mode = readPluginOptString(client, node, opts, 'mode');
    if (mode !== 'http' && mode !== 'tls') {
      throw incompatibility(
        client,
        node,
        'parameter_value_unsupported',
        `${CLIENT_LABELS[client]} 仅支持 obfs 模式 http 或 tls`,
        'plugin-opts.mode',
      );
    }
    const host = readPluginOptString(client, node, opts, 'host');
    return host === undefined
      ? { kind: 'obfs', mode }
      : { kind: 'obfs', mode, host };
  }

  if (pluginRaw === 'v2ray-plugin') {
    const unknown = Object.keys(opts)
      .filter(
        (key) =>
          key !== 'mode' &&
          key !== 'tls' &&
          key !== 'host' &&
          key !== 'path' &&
          key !== 'skip-cert-verify',
      )
      .sort();
    if (unknown.length > 0) {
      const first = unknown[0] ?? 'plugin-opts';
      throw incompatibility(
        client,
        node,
        'parameter_unsupported',
        `${CLIENT_LABELS[client]} 不支持 v2ray-plugin 参数：${unknown.join('、')}`,
        `plugin-opts.${first}`,
      );
    }
    const mode = readPluginOptString(client, node, opts, 'mode');
    if (mode !== 'websocket' && mode !== 'ws') {
      throw incompatibility(
        client,
        node,
        'parameter_value_unsupported',
        `${CLIENT_LABELS[client]} 仅支持 v2ray-plugin 的 websocket 模式`,
        'plugin-opts.mode',
      );
    }
    const tls = readPluginOptBoolean(client, node, opts, 'tls', false);
    const skipCertVerify = readPluginOptBoolean(client, node, opts, 'skip-cert-verify', false);
    const host = readPluginOptString(client, node, opts, 'host');
    const path = readPluginOptString(client, node, opts, 'path');
    return {
      kind: 'v2ray-plugin',
      tls,
      host,
      path,
      skipCertVerify,
    };
  }

  throw incompatibility(
    client,
    node,
    'parameter_value_unsupported',
    `${CLIENT_LABELS[client]} 不支持 Shadowsocks 插件：${pluginRaw}`,
    'plugin',
  );
}
