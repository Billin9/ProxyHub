import { assignDisplayNames } from './identity.ts';
import { isPlainObject } from './helpers.ts';
import {
  allParametersForProtocol,
  assertAllowedParams,
  assertClientProtocol,
  readOptionalBoolean,
  readOptionalNonNegativeInteger,
  readOptionalString,
  readRequiredString,
  readAnyTlsFields,
  readSsPlugin,
  readTlsFields,
  readTransport,
  readTrojanTls,
  readVlessFlow,
  readVmessCipher,
  type TransportConfig,
} from './protocols.ts';
import type { CandidateNode, ConversionOptions, KnownProtocol } from './types.ts';

export interface ClashProxy {
  name: string;
  type: string;
  server: string;
  port: number;
  [key: string]: unknown;
}

export interface ClashProviderDocument {
  proxies: ClashProxy[];
  yaml: string;
}

function hasParam(node: CandidateNode, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(node.params, key);
}

function buildWsOpts(transport: TransportConfig): Record<string, unknown> {
  const opts: Record<string, unknown> = {};
  if (transport.wsPath !== undefined) opts['path'] = transport.wsPath;
  if (transport.wsHost !== undefined) opts['headers'] = { Host: transport.wsHost };
  return opts;
}

function buildSsProxy(name: string, node: CandidateNode): ClashProxy {
  assertAllowedParams('clash', node, allParametersForProtocol('ss'));
  const proxy: ClashProxy = {
    name,
    type: 'ss',
    server: node.server,
    port: node.port,
    cipher: readRequiredString('clash', node, 'cipher'),
    password: readRequiredString('clash', node, 'password'),
  };
  if (hasParam(node, 'udp')) {
    proxy['udp'] = readOptionalBoolean('clash', node, 'udp', false);
  }
  if (hasParam(node, 'plugin') || hasParam(node, 'plugin-opts')) {
    const plugin = readSsPlugin('clash', node);
    if (plugin === undefined) return proxy;
    const inputOpts = isPlainObject(node.params['plugin-opts'])
      ? node.params['plugin-opts']
      : {};
    proxy['plugin'] = plugin.kind;
    if (plugin.kind === 'obfs') {
      const opts: Record<string, unknown> = { mode: plugin.mode };
      if (plugin.host !== undefined) opts['host'] = plugin.host;
      proxy['plugin-opts'] = opts;
    } else {
      const opts: Record<string, unknown> = { mode: 'websocket' };
      if (Object.prototype.hasOwnProperty.call(inputOpts, 'tls')) opts['tls'] = plugin.tls;
      if (plugin.host !== undefined) opts['host'] = plugin.host;
      if (plugin.path !== undefined) opts['path'] = plugin.path;
      if (Object.prototype.hasOwnProperty.call(inputOpts, 'skip-cert-verify')) {
        opts['skip-cert-verify'] = plugin.skipCertVerify;
      }
      proxy['plugin-opts'] = opts;
    }
  }
  return proxy;
}

function buildVmessProxy(name: string, node: CandidateNode): ClashProxy {
  assertAllowedParams('clash', node, allParametersForProtocol('vmess'));
  const cipher = readVmessCipher('clash', node);
  const tls = readTlsFields('clash', node);
  const transport = readTransport('clash', node);
  const alterId = readOptionalNonNegativeInteger('clash', node, 'alterId', 0);

  const proxy: ClashProxy = {
    name,
    type: 'vmess',
    server: node.server,
    port: node.port,
    uuid: readRequiredString('clash', node, 'uuid'),
  };
  if (hasParam(node, 'alterId')) proxy['alterId'] = alterId;
  if (hasParam(node, 'cipher')) proxy['cipher'] = cipher.source;
  if (hasParam(node, 'tls')) proxy['tls'] = tls.tls;
  if (tls.servername !== undefined) proxy['servername'] = tls.servername;
  if (hasParam(node, 'skip-cert-verify')) proxy['skip-cert-verify'] = tls.skipCertVerify;
  if (hasParam(node, 'network')) proxy['network'] = transport.network;
  if (hasParam(node, 'ws-opts')) proxy['ws-opts'] = buildWsOpts(transport);
  if (hasParam(node, 'udp')) proxy['udp'] = readOptionalBoolean('clash', node, 'udp', false);
  return proxy;
}

function buildTrojanProxy(name: string, node: CandidateNode): ClashProxy {
  assertAllowedParams('clash', node, allParametersForProtocol('trojan'));
  const tls = readTrojanTls('clash', node);
  const transport = readTransport('clash', node);

  const proxy: ClashProxy = {
    name,
    type: 'trojan',
    server: node.server,
    port: node.port,
    password: readRequiredString('clash', node, 'password'),
  };
  if (tls.sni !== undefined) proxy['sni'] = tls.sni;
  if (hasParam(node, 'skip-cert-verify')) proxy['skip-cert-verify'] = tls.skipCertVerify;
  if (hasParam(node, 'network')) proxy['network'] = transport.network;
  if (hasParam(node, 'ws-opts')) proxy['ws-opts'] = buildWsOpts(transport);
  if (hasParam(node, 'udp')) proxy['udp'] = readOptionalBoolean('clash', node, 'udp', false);
  return proxy;
}

function buildVlessProxy(name: string, node: CandidateNode): ClashProxy {
  assertAllowedParams('clash', node, allParametersForProtocol('vless'));
  const flow = readVlessFlow('clash', node);
  const tls = readTlsFields('clash', node);
  const transport = readTransport('clash', node);

  const proxy: ClashProxy = {
    name,
    type: 'vless',
    server: node.server,
    port: node.port,
    uuid: readRequiredString('clash', node, 'uuid'),
  };
  if (flow !== undefined) proxy['flow'] = flow;
  if (hasParam(node, 'tls')) proxy['tls'] = tls.tls;
  if (tls.servername !== undefined) proxy['servername'] = tls.servername;
  if (hasParam(node, 'skip-cert-verify')) proxy['skip-cert-verify'] = tls.skipCertVerify;
  if (hasParam(node, 'network')) proxy['network'] = transport.network;
  if (hasParam(node, 'ws-opts')) proxy['ws-opts'] = buildWsOpts(transport);
  if (hasParam(node, 'udp')) proxy['udp'] = readOptionalBoolean('clash', node, 'udp', false);
  return proxy;
}

function buildHysteria2Proxy(name: string, node: CandidateNode): ClashProxy {
  assertAllowedParams('clash', node, allParametersForProtocol('hysteria2'));
  const proxy: ClashProxy = {
    name,
    type: 'hysteria2',
    server: node.server,
    port: node.port,
    password: readRequiredString('clash', node, 'password'),
  };
  const sni = readOptionalString('clash', node, 'sni');
  if (sni !== undefined) proxy['sni'] = sni;
  if (hasParam(node, 'skip-cert-verify')) {
    proxy['skip-cert-verify'] = readOptionalBoolean('clash', node, 'skip-cert-verify', false);
  }
  if (hasParam(node, 'udp')) proxy['udp'] = readOptionalBoolean('clash', node, 'udp', false);
  return proxy;
}

function buildWireguardProxy(name: string, node: CandidateNode): ClashProxy {
  assertAllowedParams('clash', node, allParametersForProtocol('wireguard'));
  const proxy: ClashProxy = {
    name,
    type: 'wireguard',
    server: node.server,
    port: node.port,
    'private-key': readRequiredString('clash', node, 'private-key'),
    'public-key': readRequiredString('clash', node, 'public-key'),
    ip: readRequiredString('clash', node, 'ip'),
  };
  const ipv6 = readOptionalString('clash', node, 'ipv6');
  if (ipv6 !== undefined) proxy['ipv6'] = ipv6;
  const preSharedKey = readOptionalString('clash', node, 'pre-shared-key');
  if (preSharedKey !== undefined) proxy['pre-shared-key'] = preSharedKey;
  if (hasParam(node, 'reserved')) {
    const reserved = node.params['reserved'];
    if (Array.isArray(reserved) && reserved.every((item) => typeof item === 'number')) {
      proxy['reserved'] = [...reserved];
    }
  }
  if (hasParam(node, 'mtu')) {
    proxy['mtu'] = readOptionalNonNegativeInteger('clash', node, 'mtu', 0);
  }
  if (hasParam(node, 'udp')) proxy['udp'] = readOptionalBoolean('clash', node, 'udp', false);
  if (hasParam(node, 'remote-dns-resolve')) {
    proxy['remote-dns-resolve'] = readOptionalBoolean('clash', node, 'remote-dns-resolve', false);
  }
  if (hasParam(node, 'dns')) {
    const dns = node.params['dns'];
    if (Array.isArray(dns) && dns.every((item) => typeof item === 'string')) {
      proxy['dns'] = [...dns];
    }
  }
  return proxy;
}

function buildAnyTlsProxy(name: string, node: CandidateNode): ClashProxy {
  assertAllowedParams('clash', node, allParametersForProtocol('anytls'));
  const fields = readAnyTlsFields('clash', node);
  const proxy: ClashProxy = {
    name,
    type: 'anytls',
    server: node.server,
    port: node.port,
    password: readRequiredString('clash', node, 'password'),
  };
  if (fields.sni !== undefined) proxy['sni'] = fields.sni;
  if (hasParam(node, 'skip-cert-verify')) proxy['skip-cert-verify'] = fields.skipCertVerify;
  if (hasParam(node, 'udp')) proxy['udp'] = fields.udp;
  if (fields.clientFingerprint !== undefined) {
    proxy['client-fingerprint'] = fields.clientFingerprint;
  }
  return proxy;
}

/** 将候选节点转换为 Clash Provider 中的单条 proxy 对象；无法无损表达时抛出 NodeCompatibilityError。 */
export function toClashProxy(
  node: CandidateNode,
  options: ConversionOptions = {},
): ClashProxy {
  const protocol: KnownProtocol = assertClientProtocol('clash', node);
  const name = options.displayName ?? node.name;
  switch (protocol) {
    case 'ss':
      return buildSsProxy(name, node);
    case 'vmess':
      return buildVmessProxy(name, node);
    case 'trojan':
      return buildTrojanProxy(name, node);
    case 'vless':
      return buildVlessProxy(name, node);
    case 'hysteria2':
      return buildHysteria2Proxy(name, node);
    case 'wireguard':
      return buildWireguardProxy(name, node);
    case 'anytls':
      return buildAnyTlsProxy(name, node);
  }
}

function formatYamlScalar(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') {
    const safePlain =
      /^[A-Za-z_][A-Za-z0-9_.+=@\/-]*$/.test(value) &&
      !/^(?:true|false|null|yes|no|on|off)$/i.test(value) &&
      !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value);
    return safePlain ? value : JSON.stringify(value);
  }
  return JSON.stringify(value);
}

function renderYamlMap(
  map: Record<string, unknown>,
  indent: number,
  lines: string[],
): void {
  for (const [key, value] of Object.entries(map)) {
    if (value === undefined) continue;
    const pad = ' '.repeat(indent);
    if (isPlainObject(value)) {
      if (Object.keys(value).length === 0) {
        lines.push(`${pad}${key}: {}`);
      } else {
        lines.push(`${pad}${key}:`);
        renderYamlMap(value, indent + 2, lines);
      }
    } else if (Array.isArray(value)) {
      lines.push(`${pad}${key}: ${JSON.stringify(value)}`);
    } else {
      lines.push(`${pad}${key}: ${formatYamlScalar(value)}`);
    }
  }
}

/** 渲染 Clash Provider 内容（`proxies:` 列表 YAML）。 */
export function renderClashProviderYaml(proxies: readonly ClashProxy[]): string {
  if (proxies.length === 0) return 'proxies: []\n';
  const lines: string[] = ['proxies:'];
  for (const proxy of proxies) {
    const entries = Object.entries(proxy).filter(([, value]) => value !== undefined);
    entries.forEach(([key, value], index) => {
      const prefix = index === 0 ? '  - ' : '    ';
      if (isPlainObject(value)) {
        if (Object.keys(value).length === 0) {
          lines.push(`${prefix}${key}: {}`);
        } else {
          lines.push(`${prefix}${key}:`);
          renderYamlMap(value, 6, lines);
        }
      } else if (Array.isArray(value)) {
        lines.push(`${prefix}${key}: ${JSON.stringify(value)}`);
      } else {
        lines.push(`${prefix}${key}: ${formatYamlScalar(value)}`);
      }
    });
  }
  return `${lines.join('\n')}\n`;
}

/** 生成完整 Clash Provider 文档；节点顺序与传入一致，同名节点自动补稳定短后缀。 */
export function buildClashProvider(nodes: readonly CandidateNode[]): ClashProviderDocument {
  const named = assignDisplayNames(nodes);
  const proxies = named.map((node) =>
    toClashProxy(node, { displayName: node.displayName }),
  );
  return { proxies, yaml: renderClashProviderYaml(proxies) };
}

export function renderClashProvider(nodes: readonly CandidateNode[]): string {
  return buildClashProvider(nodes).yaml;
}
