import { formatHostForAuthority } from './helpers.ts';
import {
  allParametersForProtocol,
  assertAllowedParams,
  assertClientProtocol,
  incompatibility,
  readOptionalBoolean,
  readOptionalNonNegativeInteger,
  readRequiredString,
  readAnyTlsFields,
  readTlsFields,
  readTransport,
  readTrojanTls,
  readVlessFlow,
  readVmessCipher,
} from './protocols.ts';
import {
  NodeCompatibilityError,
  type CandidateNode,
  type ConversionOptions,
  type KnownProtocol,
  type ShadowrocketConversionOptions,
  type ShadowrocketSingleNodeExport,
} from './types.ts';

function hasParam(node: CandidateNode, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(node.params, key);
}

function encodeQuery(pairs: ReadonlyArray<readonly [string, string]>): string {
  return pairs
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
}

function buildSsUri(node: CandidateNode, displayName: string): string {
  if (hasParam(node, 'plugin') || hasParam(node, 'plugin-opts')) {
    throw incompatibility(
      'shadowrocket',
      node,
      'parameter_unsupported',
      'Shadowrocket 单节点链接不支持 Shadowsocks 插件参数（plugin/plugin-opts）',
      'plugin',
    );
  }
  assertAllowedParams('shadowrocket', node, ['cipher', 'password', 'udp']);
  readOptionalBoolean('shadowrocket', node, 'udp', false);
  const cipher = readRequiredString('shadowrocket', node, 'cipher');
  const password = readRequiredString('shadowrocket', node, 'password');
  const userinfo = Buffer.from(`${cipher}:${password}`, 'utf8').toString('base64url');
  return `ss://${userinfo}@${formatHostForAuthority(node.server)}:${node.port}#${encodeURIComponent(displayName)}`;
}

function buildVmessUri(node: CandidateNode, displayName: string): string {
  assertAllowedParams('shadowrocket', node, allParametersForProtocol('vmess'));
  const cipher = readVmessCipher('shadowrocket', node);
  const tls = readTlsFields('shadowrocket', node);
  const transport = readTransport('shadowrocket', node);
  const alterId = readOptionalNonNegativeInteger('shadowrocket', node, 'alterId', 0);
  const uuid = readRequiredString('shadowrocket', node, 'uuid');

  const payload: Record<string, string> = {
    v: '2',
    ps: displayName,
    add: node.server,
    port: String(node.port),
    id: uuid,
    aid: String(alterId),
    scy: cipher.source,
    net: transport.network,
    type: 'none',
    host: transport.wsHost ?? '',
    path: transport.wsPath ?? '',
    tls: tls.tls ? 'tls' : '',
    sni: tls.servername ?? '',
  };
  if (tls.skipCertVerify) payload['allowInsecure'] = '1';
  return `vmess://${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}`;
}

function buildTrojanUri(node: CandidateNode, displayName: string): string {
  assertAllowedParams('shadowrocket', node, allParametersForProtocol('trojan'));
  const tls = readTrojanTls('shadowrocket', node);
  const transport = readTransport('shadowrocket', node);
  const password = readRequiredString('shadowrocket', node, 'password');

  const query: Array<readonly [string, string]> = [
    ['security', 'tls'],
    ['type', transport.network],
    ['sni', tls.sni ?? node.server],
    ['allowInsecure', tls.skipCertVerify ? '1' : '0'],
  ];
  if (transport.network === 'ws') {
    if (transport.wsHost !== undefined) query.push(['host', transport.wsHost]);
    if (transport.wsPath !== undefined) query.push(['path', transport.wsPath]);
  }
  return `trojan://${encodeURIComponent(password)}@${formatHostForAuthority(node.server)}:${node.port}?${encodeQuery(query)}#${encodeURIComponent(displayName)}`;
}

function buildVlessUri(node: CandidateNode, displayName: string): string {
  assertAllowedParams('shadowrocket', node, allParametersForProtocol('vless'));
  const flow = readVlessFlow('shadowrocket', node);
  const tls = readTlsFields('shadowrocket', node);
  const transport = readTransport('shadowrocket', node);
  const uuid = readRequiredString('shadowrocket', node, 'uuid');

  const query: Array<readonly [string, string]> = [
    ['encryption', 'none'],
    ['security', tls.tls ? 'tls' : 'none'],
    ['type', transport.network],
  ];
  if (tls.tls) {
    query.push(['sni', tls.servername ?? node.server]);
    query.push(['allowInsecure', tls.skipCertVerify ? '1' : '0']);
  }
  if (flow !== undefined) query.push(['flow', flow]);
  if (transport.network === 'ws') {
    if (transport.wsHost !== undefined) query.push(['host', transport.wsHost]);
    if (transport.wsPath !== undefined) query.push(['path', transport.wsPath]);
  }
  return `vless://${encodeURIComponent(uuid)}@${formatHostForAuthority(node.server)}:${node.port}?${encodeQuery(query)}#${encodeURIComponent(displayName)}`;
}

/**
 * AnyTLS 分享链接（遵循 anytls-go docs/uri_scheme.md）：
 * `anytls://[auth@]hostname[:port]/?[sni=...&]insecure=0|1#name`。
 * - auth 为验证密码，按 URI username 组件做 percent-encoding（@ : / # % 等必须编码）；
 * - sni 仅在节点配置了 sni 时输出（缺省由客户端按 hostname 处理；IP 字面量不应作为 SNI）；
 * - insecure 取 1（跳过证书校验）或 0（校验），总是显式输出；
 * - 保留规范示例中的 `/?` 分隔；name 在 fragment 中 URL 编码；
 * - udp 与 client-fingerprint 不属于 anytls URI 规范，使用客户端默认行为。
 */
function buildAnyTlsUri(node: CandidateNode, displayName: string): string {
  assertAllowedParams('shadowrocket', node, allParametersForProtocol('anytls'));
  const fields = readAnyTlsFields('shadowrocket', node);
  const password = readRequiredString('shadowrocket', node, 'password');
  const query: Array<readonly [string, string]> = [];
  if (fields.sni !== undefined) query.push(['sni', fields.sni]);
  query.push(['insecure', fields.skipCertVerify ? '1' : '0']);
  const path = query.length === 0 ? '/' : `/?${encodeQuery(query)}`;
  return `anytls://${encodeURIComponent(password)}@${formatHostForAuthority(node.server)}:${node.port}${path}#${encodeURIComponent(displayName)}`;
}

/**
 * 生成 Shadowrocket 单节点分享链接（同时用作二维码导入数据）。
 * 已知不兼容时抛出 NodeCompatibilityError；调用方可用 buildShadowrocketSingleNodeExport 取得禁用原因。
 */
export function toShadowrocketUri(
  node: CandidateNode,
  options: ConversionOptions = {},
): string {
  const protocol: KnownProtocol = assertClientProtocol('shadowrocket', node);
  const displayName = options.displayName ?? node.name;
  switch (protocol) {
    case 'ss':
      return buildSsUri(node, displayName);
    case 'vmess':
      return buildVmessUri(node, displayName);
    case 'trojan':
      return buildTrojanUri(node, displayName);
    case 'vless':
      return buildVlessUri(node, displayName);
    case 'anytls':
      return buildAnyTlsUri(node, displayName);
    case 'hysteria2':
    case 'wireguard':
      throw incompatibility(
        'shadowrocket',
        node,
        'protocol_unsupported',
        `Shadowrocket 单节点不支持协议：${protocol}`,
      );
  }
}

/** Shadowrocket 订阅格式：每行一条分享链接后整体 Base64（UTF-8）。 */
export function encodeShadowrocketSubscription(uris: readonly string[]): string {
  if (uris.length === 0) return '';
  return Buffer.from(`${uris.join('\n')}\n`, 'utf8').toString('base64');
}

/**
 * 小火箭单节点导出结果：同时提供单节点订阅内容（链接返回体）与二维码导入数据（分享链接本身）。
 * 不兼容时返回禁用原因，不影响 Clash Provider / QX Server Remote 全量订阅。
 */
export function buildShadowrocketSingleNodeExport(
  node: CandidateNode,
  options: ShadowrocketConversionOptions = {},
): ShadowrocketSingleNodeExport {
  try {
    const uri = toShadowrocketUri(node, options);
    return {
      enabled: true,
      uri,
      qrPayload: uri,
      subscriptionContent: encodeShadowrocketSubscription([uri]),
    };
  } catch (error) {
    if (error instanceof NodeCompatibilityError) {
      const failure = error.failure;
      const disabledReason =
        failure.parameter === undefined
          ? { code: failure.code, message: failure.message, protocol: failure.protocol }
          : {
              code: failure.code,
              message: failure.message,
              protocol: failure.protocol,
              parameter: failure.parameter,
            };
      return { enabled: false, disabledReason };
    }
    throw error;
  }
}
