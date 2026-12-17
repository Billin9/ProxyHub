import { assignDisplayNames } from './identity.ts';
import { formatHostForAuthority, hasControlCharacters } from './helpers.ts';
import {
  allParametersForProtocol,
  assertAllowedParams,
  assertClientProtocol,
  incompatibility,
  readOptionalBoolean,
  readOptionalNonNegativeInteger,
  readRequiredString,
  readAnyTlsFields,
  readSsPlugin,
  readTlsFields,
  readTransport,
  readTrojanTls,
  readVlessFlow,
  readVmessCipher,
} from './protocols.ts';
import type { CandidateNode, ConversionOptions, KnownProtocol } from './types.ts';

export interface QxServerRemoteDocument {
  lines: string[];
  content: string;
}

function hasParam(node: CandidateNode, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(node.params, key);
}

function udpRelay(node: CandidateNode): string {
  return readOptionalBoolean('qx', node, 'udp', false) ? 'true' : 'false';
}

/** QX 行内参数不能含逗号、换行、控制字符或首尾空白，否则无法无损表达。 */
function qxValue(node: CandidateNode, parameter: string, value: string): string {
  if (value.length === 0) {
    throw incompatibility(
      'qx',
      node,
      'parameter_value_unsupported',
      `QX Server Remote 无法表达空的参数：${parameter}`,
      parameter,
    );
  }
  if (
    value.includes(',') ||
    value !== value.trim() ||
    hasControlCharacters(value)
  ) {
    throw incompatibility(
      'qx',
      node,
      'parameter_not_representable',
      `参数 ${parameter} 含有 QX Server Remote 无法无损表达的字符`,
      parameter,
    );
  }
  return value;
}

function qxTag(node: CandidateNode, displayName: string): string {
  // 显示名不属于连接身份；QX 行内不能含逗号，替换为全角逗号以保留可读名称。
  const tag = displayName.replaceAll(',', '，');
  if (tag.length === 0 || hasControlCharacters(tag)) {
    throw incompatibility(
      'qx',
      node,
      'parameter_not_representable',
      '节点显示名无法作为 QX Server Remote 的 tag',
      'name',
    );
  }
  return tag;
}

function qxTail(node: CandidateNode, displayName: string, parts: string[]): string {
  parts.push('fast-open=false');
  parts.push(`udp-relay=${udpRelay(node)}`);
  parts.push(`tag=${qxTag(node, displayName)}`);
  return parts.join(', ');
}

function buildSsLine(node: CandidateNode, displayName: string): string {
  assertAllowedParams('qx', node, allParametersForProtocol('ss'));
  const parts = [
    `shadowsocks=${formatHostForAuthority(node.server)}:${node.port}`,
    `method=${qxValue(node, 'cipher', readRequiredString('qx', node, 'cipher'))}`,
    `password=${qxValue(node, 'password', readRequiredString('qx', node, 'password'))}`,
  ];
  if (hasParam(node, 'plugin') || hasParam(node, 'plugin-opts')) {
    const plugin = readSsPlugin('qx', node);
    if (plugin?.kind === 'obfs') {
      parts.push(`obfs=${qxValue(node, 'plugin-opts.mode', plugin.mode)}`);
      if (plugin.host !== undefined) {
        parts.push(`obfs-host=${qxValue(node, 'plugin-opts.host', plugin.host)}`);
      }
    } else if (plugin?.kind === 'v2ray-plugin') {
      parts.push(`obfs=${plugin.tls ? 'wss' : 'ws'}`);
      if (plugin.host !== undefined) {
        parts.push(`obfs-host=${qxValue(node, 'plugin-opts.host', plugin.host)}`);
      }
      if (plugin.path !== undefined) {
        parts.push(`obfs-uri=${qxValue(node, 'plugin-opts.path', plugin.path)}`);
      }
      if (plugin.tls) {
        parts.push(`tls-verification=${plugin.skipCertVerify ? 'false' : 'true'}`);
      }
    }
  }
  return qxTail(node, displayName, parts);
}

function appendTlsTransport(
  node: CandidateNode,
  parts: string[],
  network: 'tcp' | 'ws',
  tls: boolean,
  servername: string | undefined,
  wsHost: string | undefined,
  wsPath: string | undefined,
  skipCertVerify: boolean,
): void {
  if (network === 'ws') {
    if (tls) {
      if (servername !== undefined && wsHost !== undefined && servername !== wsHost) {
        throw incompatibility(
          'qx',
          node,
          'parameter_not_representable',
          'TLS SNI 与 WebSocket Host 不同，QX Server Remote 无法同时表达',
          'servername',
        );
      }
      const obfsHost = servername ?? wsHost;
      parts.push('obfs=wss');
      if (obfsHost !== undefined) {
        parts.push(`obfs-host=${qxValue(node, 'obfs-host', obfsHost)}`);
      }
      if (wsPath !== undefined) {
        parts.push(`obfs-uri=${qxValue(node, 'ws-opts.path', wsPath)}`);
      }
      parts.push(`tls-verification=${skipCertVerify ? 'false' : 'true'}`);
    } else {
      parts.push('obfs=ws');
      if (wsHost !== undefined) {
        parts.push(`obfs-host=${qxValue(node, 'ws-opts.headers.Host', wsHost)}`);
      }
      if (wsPath !== undefined) {
        parts.push(`obfs-uri=${qxValue(node, 'ws-opts.path', wsPath)}`);
      }
    }
    return;
  }

  if (tls) {
    parts.push('obfs=over-tls');
    if (servername !== undefined) {
      parts.push(`obfs-host=${qxValue(node, 'servername', servername)}`);
    }
    parts.push(`tls-verification=${skipCertVerify ? 'false' : 'true'}`);
  }
}

function buildVmessLine(node: CandidateNode, displayName: string): string {
  assertAllowedParams('qx', node, allParametersForProtocol('vmess'));
  const cipher = readVmessCipher('qx', node);
  const tls = readTlsFields('qx', node);
  const transport = readTransport('qx', node);
  const alterId = readOptionalNonNegativeInteger('qx', node, 'alterId', 0);

  const parts = [
    `vmess=${formatHostForAuthority(node.server)}:${node.port}`,
    `method=${qxValue(node, 'cipher', cipher.qx)}`,
    `password=${qxValue(node, 'uuid', readRequiredString('qx', node, 'uuid'))}`,
  ];
  if (alterId > 0) parts.push('aead=false');
  appendTlsTransport(
    node,
    parts,
    transport.network,
    tls.tls,
    tls.servername,
    transport.wsHost,
    transport.wsPath,
    tls.skipCertVerify,
  );
  return qxTail(node, displayName, parts);
}

function buildTrojanLine(node: CandidateNode, displayName: string): string {
  assertAllowedParams('qx', node, allParametersForProtocol('trojan'));
  const tls = readTrojanTls('qx', node);
  const transport = readTransport('qx', node);
  const parts = [
    `trojan=${formatHostForAuthority(node.server)}:${node.port}`,
    `password=${qxValue(node, 'password', readRequiredString('qx', node, 'password'))}`,
  ];

  if (transport.network === 'ws') {
    if (tls.sni !== undefined && transport.wsHost !== undefined && tls.sni !== transport.wsHost) {
      throw incompatibility(
        'qx',
        node,
        'parameter_not_representable',
        'TLS SNI 与 WebSocket Host 不同，QX Server Remote 无法同时表达',
        'sni',
      );
    }
    const obfsHost = tls.sni ?? transport.wsHost;
    parts.push('obfs=wss');
    if (obfsHost !== undefined) {
      parts.push(`obfs-host=${qxValue(node, 'obfs-host', obfsHost)}`);
    }
    if (transport.wsPath !== undefined) {
      parts.push(`obfs-uri=${qxValue(node, 'ws-opts.path', transport.wsPath)}`);
    }
    parts.push(`tls-verification=${tls.skipCertVerify ? 'false' : 'true'}`);
  } else {
    parts.push('over-tls=true');
    if (tls.sni !== undefined) {
      parts.push(`tls-host=${qxValue(node, 'sni', tls.sni)}`);
    }
    parts.push(`tls-verification=${tls.skipCertVerify ? 'false' : 'true'}`);
  }
  return qxTail(node, displayName, parts);
}

function buildVlessLine(node: CandidateNode, displayName: string): string {
  assertAllowedParams('qx', node, allParametersForProtocol('vless'));
  const flow = readVlessFlow('qx', node);
  const tls = readTlsFields('qx', node);
  const transport = readTransport('qx', node);
  const parts = [
    `vless=${formatHostForAuthority(node.server)}:${node.port}`,
    'method=none',
    `password=${qxValue(node, 'uuid', readRequiredString('qx', node, 'uuid'))}`,
  ];
  if (flow !== undefined) parts.push(`vless-flow=${qxValue(node, 'flow', flow)}`);
  appendTlsTransport(
    node,
    parts,
    transport.network,
    tls.tls,
    tls.servername,
    transport.wsHost,
    transport.wsPath,
    tls.skipCertVerify,
  );
  return qxTail(node, displayName, parts);
}

function buildAnyTlsLine(node: CandidateNode, displayName: string): string {
  assertAllowedParams('qx', node, allParametersForProtocol('anytls'));
  const fields = readAnyTlsFields('qx', node);
  const parts = [
    `anytls=${formatHostForAuthority(node.server)}:${node.port}`,
    `password=${qxValue(node, 'password', readRequiredString('qx', node, 'password'))}`,
    'over-tls=true',
  ];
  if (fields.sni !== undefined) {
    parts.push(`tls-host=${qxValue(node, 'sni', fields.sni)}`);
  }
  parts.push(`tls-verification=${fields.skipCertVerify ? 'false' : 'true'}`);
  // client-fingerprint 在 QX Server Remote 中没有对应字段，使用 QX 客户端默认 TLS 指纹。
  return qxTail(node, displayName, parts);
}

/** 将候选节点转换为一行 QX Server Remote 节点；QX 不提供单节点导出格式。 */
export function toQxServerLine(
  node: CandidateNode,
  options: ConversionOptions = {},
): string {
  const protocol: KnownProtocol = assertClientProtocol('qx', node);
  const displayName = options.displayName ?? node.name;
  switch (protocol) {
    case 'ss':
      return buildSsLine(node, displayName);
    case 'vmess':
      return buildVmessLine(node, displayName);
    case 'trojan':
      return buildTrojanLine(node, displayName);
    case 'vless':
      return buildVlessLine(node, displayName);
    case 'anytls':
      return buildAnyTlsLine(node, displayName);
    case 'hysteria2':
    case 'wireguard':
      throw incompatibility(
        'qx',
        node,
        'protocol_unsupported',
        `QX Server Remote 不支持协议：${protocol}`,
      );
  }
}

/** 生成完整 QX Server Remote（server_remote 节点订阅内容），同名节点自动补稳定短后缀。 */
export function buildQxServerRemote(nodes: readonly CandidateNode[]): QxServerRemoteDocument {
  const named = assignDisplayNames(nodes);
  const lines = named.map((node) => toQxServerLine(node, { displayName: node.displayName }));
  const content = lines.length === 0 ? '' : `${lines.join('\n')}\n`;
  return { lines, content };
}

export function renderQxServerRemote(nodes: readonly CandidateNode[]): string {
  return buildQxServerRemote(nodes).content;
}
