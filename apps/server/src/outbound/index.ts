import * as dns from 'node:dns';
import type { LookupFunction } from 'node:net';

/**
 * 统一出站目标校验：供订阅拉取与实际节点连接共用。
 *
 * 约束（见设计方案「运行约束」）：
 * - 仅允许公网地址；拒绝回环、内网、链路本地、CGNAT、元数据、多播和保留地址。
 * - 主机名需解析出全部 A/AAAA 地址后逐一校验；只要有一个非公网地址即整体拒绝，
 *   避免双栈回退（autoSelectFamily）或 DNS 变化时落到内网。
 * - 连接阶段通过 `createGuardedLookup` 在每次 DNS 解析时校验，
 *   或通过 `createPinnedLookup` 只使用已校验的地址快照，防止解析缓存与重绑定绕过。
 */

export type OutboundAddressReason =
  | 'loopback'
  | 'private'
  | 'link_local'
  | 'metadata'
  | 'cgnat'
  | 'unspecified'
  | 'multicast'
  | 'reserved'
  | 'documentation'
  | 'benchmarking'
  | 'local_hostname'
  | 'invalid_hostname'
  | 'invalid_address'
  | 'blocked_address';

export interface IpClassification {
  public: boolean;
  reason: OutboundAddressReason | null;
}

export interface LookupAddressRecord {
  address: string;
  family: 4 | 6;
}

export interface ValidatedAddress extends LookupAddressRecord {
  /** 规范化后的地址键，用于去重与额外黑名单比对。 */
  key: string;
}

export interface OutboundTarget {
  /** 规范化后的主机名（去除方括号与末尾的点，小写）。 */
  hostname: string;
  addresses: ValidatedAddress[];
}

export type DnsResolver = (
  hostname: string,
  options: { family: 0 | 4 | 6 },
) => Promise<LookupAddressRecord[]>;

export interface OutboundValidationOptions {
  /** 测试或宿主环境可注入的解析器；默认使用 dns.promises.lookup（A + AAAA）。 */
  resolve?: DnsResolver;
  /** 0 表示 IPv4/IPv6 均可；4 或 6 仅接受对应族。 */
  family?: 0 | 4 | 6;
  /** 额外拦截的精确地址（例如本机公网地址、内部控制服务地址）。 */
  blockedAddresses?: Iterable<string>;
  /**
   * 精确放行的地址（即使属于非公网段）。
   * 仅供隔离验证环境放行受控实验出口地址；默认不设置，生产路径仍只允许公网地址。
   * `blockedAddresses` 优先于本项。
   */
  allowedAddresses?: Iterable<string>;
}

export type OutboundErrorKind = 'blocked' | 'dns_failed' | 'no_addresses';

export class OutboundValidationError extends Error {
  readonly kind: OutboundErrorKind;
  readonly reason: OutboundAddressReason | null;

  constructor(kind: OutboundErrorKind, reason: OutboundAddressReason | null, message: string) {
    super(message);
    this.name = 'OutboundValidationError';
    this.kind = kind;
    this.reason = reason;
  }
}

const defaultResolver: DnsResolver = async (hostname, options) => {
  const records = await dns.promises.lookup(hostname, {
    all: true,
    verbatim: true,
    family: options.family,
  });
  const addresses: LookupAddressRecord[] = [];
  for (const record of records) {
    if (record.family !== 4 && record.family !== 6) continue;
    addresses.push({ address: record.address, family: record.family });
  }
  return addresses;
};

function parseIpv4(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes.push(value);
  }
  return bytes;
}

function parseIpv6(address: string): number[] | null {
  if (!address.includes(':') || address.includes('%')) return null;
  const lower = address.toLowerCase();
  if (!/^[0-9a-f:.]+$/.test(lower)) return null;

  const firstDouble = lower.indexOf('::');
  if (firstDouble !== -1 && lower.indexOf('::', firstDouble + 2) !== -1) return null;

  const parseGroups = (segment: string, allowIpv4Tail: boolean): number[] | null => {
    if (segment === '') return [];
    const parts = segment.split(':');
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] ?? '';
      if (part === '') return null;
      if (part.includes('.')) {
        if (!allowIpv4Tail || i !== parts.length - 1) return null;
        const v4 = parseIpv4(part);
        if (!v4) return null;
        groups.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        groups.push(Number.parseInt(part, 16));
      }
    }
    return groups;
  };

  if (firstDouble === -1) {
    const groups = parseGroups(lower, true);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseGroups(lower.slice(0, firstDouble), false);
  if (!head) return null;
  const tail = parseGroups(lower.slice(firstDouble + 2), true);
  if (!tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function classifyIpv4Bytes(bytes: number[]): OutboundAddressReason | null {
  const a = bytes[0] ?? 0;
  const b = bytes[1] ?? 0;
  const c = bytes[2] ?? 0;
  const d = bytes[3] ?? 0;

  if (a === 0) {
    return b === 0 && c === 0 && d === 0 ? 'unspecified' : 'reserved';
  }
  if (a === 10) return 'private';
  if (a === 100 && b >= 64 && b <= 127) {
    // 100.100.100.200 为云厂商元数据地址
    if (b === 100 && c === 100 && d === 200) return 'metadata';
    return 'cgnat';
  }
  if (a === 127) return 'loopback';
  if (a === 169 && b === 254) {
    // 169.254.169.254（云元数据）与 169.254.170.2（ECS 任务元数据）
    if ((c === 169 && d === 254) || (c === 170 && d === 2)) return 'metadata';
    return 'link_local';
  }
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 0 && c === 0) {
    // 192.0.0.192 为 Oracle 元数据地址
    return d === 192 ? 'metadata' : 'reserved';
  }
  if (a === 192 && b === 0 && c === 2) return 'documentation';
  if (a === 192 && b === 168) return 'private';
  if (a === 192 && b === 88 && c === 99) return 'reserved';
  if (a === 198 && (b === 18 || b === 19)) return 'benchmarking';
  if (a === 198 && b === 51 && c === 100) return 'documentation';
  if (a === 203 && b === 0 && c === 113) return 'documentation';
  if (a >= 224 && a <= 239) return 'multicast';
  if (a >= 240) return 'reserved';
  return null;
}

function ipv4FromGroups(high: number | undefined, low: number | undefined): number[] {
  const hi = high ?? 0;
  const lo = low ?? 0;
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

function classifyIpv6Groups(groups: number[]): OutboundAddressReason | null {
  const zeroPrefix = (length: number): boolean => groups.slice(0, length).every((value) => value === 0);
  const g = (index: number): number => groups[index] ?? 0;

  if (groups.every((value) => value === 0)) return 'unspecified';
  if (zeroPrefix(7) && g(7) === 1) return 'loopback';

  // IPv4 映射地址 ::ffff:0:0/96：按内嵌 IPv4 分类
  if (zeroPrefix(5) && g(5) === 0xffff) {
    return classifyIpv4Bytes(ipv4FromGroups(g(6), g(7)));
  }
  // IPv4 转换地址 ::ffff:0:0:0/96：统一拦截，避免历史兼容形式绕过
  if (zeroPrefix(4) && g(4) === 0xffff && g(5) === 0) {
    return 'reserved';
  }
  // NAT64 知名前缀 64:ff9b::/96：按内嵌 IPv4 分类；本地用途前缀直接拦截
  if (g(0) === 0x0064 && g(1) === 0xff9b && g(2) === 0 && g(3) === 0 && g(4) === 0 && g(5) === 0) {
    return classifyIpv4Bytes(ipv4FromGroups(g(6), g(7)));
  }
  if (g(0) === 0x0064 && g(1) === 0xff9b && g(2) === 0x0001) return 'reserved';
  // 100::/64 仅用于丢弃
  if (g(0) === 0x0100 && g(1) === 0 && g(2) === 0 && g(3) === 0) return 'reserved';
  // 2001::/32 Teredo 隧道
  if (g(0) === 0x2001 && g(1) === 0x0000) return 'reserved';
  // 2001:2::/48 基准测试
  if (g(0) === 0x2001 && g(1) === 0x0002 && g(2) === 0) return 'benchmarking';
  // 2001:10::/28 与 2001:20::/28（ORCHID）
  if (g(0) === 0x2001 && g(1) >= 0x0010 && g(1) <= 0x002f) return 'reserved';
  // 2001:db8::/32 文档地址
  if (g(0) === 0x2001 && g(1) === 0x0db8) return 'documentation';
  // 2002::/16 6to4（可编码内网 IPv4）
  if (g(0) === 0x2002) return 'reserved';
  // fc00::/7 唯一本地地址；fd00:ec2::254 为 AWS IPv6 元数据地址
  if ((g(0) & 0xfe00) === 0xfc00) {
    const isAwsMetadata =
      g(0) === 0xfd00 &&
      g(1) === 0x0ec2 &&
      g(2) === 0 &&
      g(3) === 0 &&
      g(4) === 0 &&
      g(5) === 0 &&
      g(6) === 0 &&
      g(7) === 0x0254;
    return isAwsMetadata ? 'metadata' : 'private';
  }
  // fe80::/10 链路本地
  if ((g(0) & 0xffc0) === 0xfe80) return 'link_local';
  // fec0::/10 已废弃的站点本地地址
  if ((g(0) & 0xffc0) === 0xfec0) return 'private';
  // ff00::/8 多播
  if ((g(0) & 0xff00) === 0xff00) return 'multicast';
  // 仅允许全球单播 2000::/3；其余未分配/保留段一律拦截
  if ((g(0) & 0xe000) !== 0x2000) return 'reserved';
  // 3fff::/20 文档地址（RFC 9637）
  if (g(0) === 0x3fff && (g(1) & 0xf000) === 0) return 'documentation';
  return null;
}

function stripBrackets(address: string): string {
  const trimmed = address.trim();
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
}

/**
 * 分类单个 IPv4/IPv6 地址；无法解析的输入按非公网处理。
 */
export function classifyIpAddress(address: string): IpClassification {
  const candidate = stripBrackets(address);
  if (candidate.includes(':')) {
    const groups = parseIpv6(candidate);
    if (!groups) return { public: false, reason: 'invalid_address' };
    const reason = classifyIpv6Groups(groups);
    return reason === null ? { public: true, reason: null } : { public: false, reason };
  }
  const bytes = parseIpv4(candidate);
  if (!bytes) return { public: false, reason: 'invalid_address' };
  const reason = classifyIpv4Bytes(bytes);
  return reason === null ? { public: true, reason: null } : { public: false, reason };
}

export function isPublicIpAddress(address: string): boolean {
  return classifyIpAddress(address).public;
}

/** 规范化地址键：IPv4 为点分十进制，IPv6 为完整 16 字节十六进制（不压缩）。 */
function addressKey(address: string): string | null {
  const candidate = stripBrackets(address);
  if (candidate.includes(':')) {
    const groups = parseIpv6(candidate);
    if (!groups) return null;
    return `6:${groups.map((group) => group.toString(16).padStart(4, '0')).join('')}`;
  }
  const bytes = parseIpv4(candidate);
  if (!bytes) return null;
  return `4:${bytes.join('.')}`;
}

export function normalizeHostname(hostname: string): string {
  let normalized = hostname.trim().toLowerCase();
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1);
  }
  while (normalized.endsWith('.')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);

function checkBlockedHostname(hostname: string): OutboundAddressReason | null {
  if (BLOCKED_HOSTNAMES.has(hostname)) {
    return hostname === 'localhost' ? 'local_hostname' : 'metadata';
  }
  if (hostname.endsWith('.localhost') || hostname.endsWith('.local')) return 'local_hostname';
  return null;
}

function looksLikeIpLiteral(hostname: string): boolean {
  if (hostname.includes(':')) return true;
  // 纯数字/十六进制/点分形式按 IP 字面量处理，避免 127.1、2130706433 等非规范写法绕过
  return /^[0-9.]+$/.test(hostname) || /^0x[0-9a-f]+$/.test(hostname);
}

function isValidHostnameSyntax(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > 253) return false;
  if (hostname.startsWith('.') || hostname.includes('..')) return false;
  const labels = hostname.split('.');
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return false;
    if (!/^[a-z0-9_-]+$/.test(label)) return false;
    if (label.startsWith('-') || label.endsWith('-')) return false;
  }
  return true;
}

export function validateAddressList(
  addresses: readonly LookupAddressRecord[],
  options: {
    family?: 0 | 4 | 6;
    blockedAddresses?: ReadonlySet<string>;
    allowedAddresses?: ReadonlySet<string>;
  } = {},
): ValidatedAddress[] {
  const family = options.family ?? 0;
  const result: ValidatedAddress[] = [];
  const seen = new Set<string>();

  for (const record of addresses) {
    if (!record || typeof record.address !== 'string') {
      throw new OutboundValidationError('blocked', 'invalid_address', '目标地址格式无效');
    }
    const classification = classifyIpAddress(record.address);
    const candidate = stripBrackets(record.address);
    const isV6 = candidate.includes(':');
    const detectedFamily: 4 | 6 = isV6 ? 6 : 4;
    if (classification.reason === 'invalid_address') {
      throw new OutboundValidationError('blocked', 'invalid_address', '目标地址格式无效');
    }
    const key = addressKey(candidate);
    if (key === null) {
      throw new OutboundValidationError('blocked', 'invalid_address', '目标地址格式无效');
    }
    if (options.blockedAddresses?.has(key)) {
      throw new OutboundValidationError('blocked', 'blocked_address', '目标地址在额外拦截列表中');
    }
    if (!classification.public && !options.allowedAddresses?.has(key)) {
      throw new OutboundValidationError('blocked', classification.reason, '目标地址不在允许的公网范围内');
    }
    if (family !== 0 && detectedFamily !== family) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ address: candidate, family: detectedFamily, key });
  }
  return result;
}

export function buildBlockedAddressSet(addresses?: Iterable<string>): ReadonlySet<string> {
  const set = new Set<string>();
  if (!addresses) return set;
  for (const address of addresses) {
    const key = addressKey(address);
    if (key) set.add(key);
  }
  return set;
}

/**
 * 校验主机名及其解析结果：返回全部已确认公网的地址。
 * - IP 字面量与本地/元数据主机名不发起 DNS 查询；
 * - 主机名解析出的任一地址非公网即整体拒绝；
 * - 解析失败或没有可用地址时抛出对应错误，调用方此时不会建立外连。
 */
export async function validateOutboundHost(
  hostname: string,
  options: OutboundValidationOptions = {},
): Promise<OutboundTarget> {
  const normalized = normalizeHostname(hostname);
  if (normalized.length === 0) {
    throw new OutboundValidationError('blocked', 'invalid_hostname', '目标主机名为空');
  }

  const blockedReason = checkBlockedHostname(normalized);
  if (blockedReason) {
    throw new OutboundValidationError('blocked', blockedReason, '目标主机名不允许访问');
  }

  const blockedSet = buildBlockedAddressSet(options.blockedAddresses);
  const allowedSet = buildBlockedAddressSet(options.allowedAddresses);

  if (looksLikeIpLiteral(normalized)) {
    const classification = classifyIpAddress(normalized);
    if (classification.reason === 'invalid_address') {
      throw new OutboundValidationError('blocked', 'invalid_hostname', '目标主机名格式无效');
    }
    const key = addressKey(normalized);
    if (key === null) {
      throw new OutboundValidationError('blocked', 'invalid_hostname', '目标主机名格式无效');
    }
    if (blockedSet.has(key)) {
      throw new OutboundValidationError('blocked', 'blocked_address', '目标地址在额外拦截列表中');
    }
    if (!classification.public && !allowedSet.has(key)) {
      throw new OutboundValidationError('blocked', classification.reason, '目标地址不在允许的公网范围内');
    }
    const family: 4 | 6 = normalized.includes(':') ? 6 : 4;
    if (options.family !== undefined && options.family !== 0 && options.family !== family) {
      throw new OutboundValidationError('no_addresses', null, '目标地址族与请求不一致');
    }
    return { hostname: normalized, addresses: [{ address: stripBrackets(normalized), family, key }] };
  }

  if (!isValidHostnameSyntax(normalized)) {
    throw new OutboundValidationError('blocked', 'invalid_hostname', '目标主机名格式无效');
  }

  const family = options.family ?? 0;
  const resolver = options.resolve ?? defaultResolver;
  let records: LookupAddressRecord[];
  try {
    records = await resolver(normalized, { family });
  } catch {
    throw new OutboundValidationError('dns_failed', null, '目标主机名解析失败');
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new OutboundValidationError('no_addresses', null, '目标主机名没有可用地址');
  }

  const addresses = validateAddressList(records, {
    family,
    blockedAddresses: blockedSet,
    allowedAddresses: allowedSet,
  });
  if (addresses.length === 0) {
    throw new OutboundValidationError('no_addresses', null, '目标主机名没有可用地址');
  }
  return { hostname: normalized, addresses };
}

export interface GuardedLookupOptions extends OutboundValidationOptions {}

function toNodeLookupError(error: OutboundValidationError): NodeJS.ErrnoException {
  const lookupError = new Error(error.message) as NodeJS.ErrnoException;
  lookupError.code =
    error.kind === 'blocked'
      ? 'ERR_OUTBOUND_BLOCKED'
      : error.kind === 'dns_failed'
        ? 'EAI_AGAIN'
        : 'ENOTFOUND';
  return lookupError;
}

/**
 * 连接阶段使用的 lookup：每次调用都重新解析并校验全部地址。
 * 任何一次解析出现非公网地址（含 DNS 变化或双栈回退）都会拒绝连接。
 */
export function createGuardedLookup(options: GuardedLookupOptions = {}): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    const requestedFamily = normalizeFamily(lookupOptions?.family);
    const all = lookupOptions?.all === true;
    validateOutboundHost(hostname, {
      resolve: options.resolve,
      family: requestedFamily,
      blockedAddresses: options.blockedAddresses,
    }).then(
      (target) => {
        const addresses = target.addresses.map((item) => ({
          address: item.address,
          family: item.family,
        }));
        if (all) {
          callback(null, addresses);
        } else {
          const first = addresses[0];
          if (!first) {
            callback(toNodeLookupError(new OutboundValidationError('no_addresses', null, '无可用地址')), '');
            return;
          }
          callback(null, first.address, first.family);
        }
      },
      (error: unknown) => {
        if (error instanceof OutboundValidationError) {
          callback(toNodeLookupError(error), '');
        } else {
          callback(toNodeLookupError(new OutboundValidationError('dns_failed', null, '目标主机名解析失败')), '');
        }
      },
    );
  };
}

/**
 * 使用已校验地址快照的 lookup：不重新查询 DNS，并在每次被调用时再次核验地址分类，
 * 避免 DNS 记录变化与连接阶段解析缓存造成的内网回退。
 */
export function createPinnedLookup(
  addresses: readonly ValidatedAddress[],
  options: {
    family?: 0 | 4 | 6;
    blockedAddresses?: Iterable<string>;
    allowedAddresses?: Iterable<string>;
  } = {},
): LookupFunction {
  const blockedSet = buildBlockedAddressSet(options.blockedAddresses);
  const allowedSet = buildBlockedAddressSet(options.allowedAddresses);
  return (_hostname, lookupOptions, callback) => {
    try {
      const requestedFamily = normalizeFamily(lookupOptions?.family);
      const family = requestedFamily === 0 ? (options.family ?? 0) : requestedFamily;
      const validated = validateAddressList(
        addresses.map((item) => ({ address: item.address, family: item.family })),
        { family, blockedAddresses: blockedSet, allowedAddresses: allowedSet },
      );
      if (validated.length === 0) {
        callback(toNodeLookupError(new OutboundValidationError('no_addresses', null, '无可用地址')), '');
        return;
      }
      if (lookupOptions?.all === true) {
        callback(
          null,
          validated.map((item) => ({ address: item.address, family: item.family })),
        );
      } else {
        const first = validated[0];
        if (!first) {
          callback(toNodeLookupError(new OutboundValidationError('no_addresses', null, '无可用地址')), '');
          return;
        }
        callback(null, first.address, first.family);
      }
    } catch (error) {
      if (error instanceof OutboundValidationError) {
        callback(toNodeLookupError(error), '');
      } else {
        callback(toNodeLookupError(new OutboundValidationError('blocked', 'invalid_address', '目标地址无效')), '');
      }
    }
  };
}

function normalizeFamily(family: unknown): 0 | 4 | 6 {
  if (family === 4 || family === 'IPv4') return 4;
  if (family === 6 || family === 'IPv6') return 6;
  return 0;
}
