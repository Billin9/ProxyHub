import dgram from 'node:dgram';
import net from 'node:net';
import {
  OutboundValidationError,
  normalizeHostname,
  validateOutboundHost,
  type OutboundTarget,
  type OutboundValidationOptions,
} from '../outbound/index.ts';
import type { DnsResolver } from '../outbound/index.ts';

/**
 * 实际连接阶段的目标校验（供 Mihomo 节点连接使用）。
 *
 * Mihomo 自身没有公网地址白名单能力，因此本模块在容器回环地址上启动一个最小
 * DNS 守卫：Mihomo 的 `proxy-server-nameserver` / `nameserver` 只指向它，
 * 每次建立到节点域名的连接、每次解析时都重新解析 A + AAAA 并复用 `outbound`
 * 的公网分类规则（拒绝回环、内网、链路本地、CGNAT、元数据、多播、保留、文档等地址）。
 *
 * 安全语义：
 * - 主机名任一 A/AAAA 非公网即整体拒绝（防止双栈回退到内网），返回 REFUSED 或 SERVFAIL 且无答案；
 * - 不缓存解析结果，响应 TTL 默认为 0，避免 DNS 记录变化后继续复用旧地址；
 * - `use-hosts` / `use-system-hosts` 在 Mihomo 配置中关闭，防止 /etc/hosts 绕过；
 * - 解析失败或校验失败时不会给出地址，Mihomo 只会得到解析错误，按失败关闭处理。
 *
 * `allowedAddresses` 仅用于隔离验证环境放行受控实验出口地址；默认不设置，始终只允许公网地址。
 */

export interface GuardDnsEvent {
  event: 'guard-dns-query';
  qname: string;
  qtype: 'A' | 'AAAA' | 'OTHER';
  decision: 'allowed' | 'empty' | 'rejected';
  reason: string | null;
  addressCount: number;
  addresses: string[];
  at: string;
}

export interface GuardDnsServerOptions extends OutboundValidationOptions {
  /** 响应 TTL 秒数，默认 0，避免 Mihomo 持有旧解析缓存。 */
  ttlSeconds?: number;
  /** 事件回调，仅用于测试与观测，不包含凭据。 */
  onEvent?: (event: GuardDnsEvent) => void;
  now?: () => Date;
}

const DNS_TYPE_A = 1;
const DNS_TYPE_AAAA = 28;
const DNS_CLASS_IN = 1;
const DNS_RCODE_NOERROR = 0;
const DNS_RCODE_SERVFAIL = 2;
const DNS_RCODE_REFUSED = 5;

interface ParsedDnsQuery {
  id: number;
  flags: number;
  qname: string;
  qtype: number;
  qclass: number;
  questionEnd: number;
  rawQuestion: Buffer;
}

interface ParsedDnsAnswer {
  type: number;
  ttl: number;
  data: Buffer;
}

function parseDnsQuestion(message: Buffer): ParsedDnsQuery | null {
  if (message.length < 12) return null;
  const id = message.readUInt16BE(0);
  const flags = message.readUInt16BE(2);
  const qdcount = message.readUInt16BE(4);
  if ((flags & 0x8000) !== 0) return null; // 只处理查询
  if (((flags >> 11) & 0x0f) !== 0) return null; // 只支持标准查询
  if (qdcount < 1) return null;

  let offset = 12;
  const labels: string[] = [];
  let jumped = false;
  let nextOffset = offset;
  let hops = 0;
  while (true) {
    if (offset >= message.length) return null;
    const length = message[offset] ?? 0;
    if (length === 0) {
      offset += 1;
      if (!jumped) nextOffset = offset;
      break;
    }
    if ((length & 0xc0) !== 0) return null; // 问题段不使用压缩指针
    offset += 1;
    if (offset + length > message.length) return null;
    labels.push(message.subarray(offset, offset + length).toString('ascii').toLowerCase());
    offset += length;
    if (++hops > 128) return null;
  }
  if (offset + 4 > message.length) return null;
  const qtype = message.readUInt16BE(offset);
  const qclass = message.readUInt16BE(offset + 2);
  const questionEnd = offset + 4;
  if (nextOffset > questionEnd) return null;
  return {
    id,
    flags,
    qname: labels.join('.'),
    qtype,
    qclass,
    questionEnd,
    rawQuestion: message.subarray(12, questionEnd),
  };
}

function encodeDnsResponse(
  query: ParsedDnsQuery,
  rcode: number,
  answers: readonly ParsedDnsAnswer[],
): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(query.id, 0);
  // QR=1、保留查询的 RD 位、RA=1、rcode。
  const flags = 0x8080 | (query.flags & 0x0100) | (rcode & 0x0f);
  header.writeUInt16BE(flags, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);

  const parts: Buffer[] = [header, query.rawQuestion];
  for (const answer of answers) {
    const fixed = Buffer.alloc(12);
    fixed.writeUInt16BE(0xc00c, 0); // 指向问题段中的 qname
    fixed.writeUInt16BE(answer.type, 2);
    fixed.writeUInt16BE(DNS_CLASS_IN, 4);
    fixed.writeUInt32BE(answer.ttl >>> 0, 6);
    fixed.writeUInt16BE(answer.data.length, 10);
    parts.push(fixed, answer.data);
  }
  return Buffer.concat(parts);
}

function encodeIpv4(address: string): Buffer | null {
  const bytes = address.split('.').map((part) => Number(part));
  if (bytes.length !== 4 || bytes.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
    return null;
  }
  return Buffer.from(bytes);
}

function encodeIpv6(address: string): Buffer | null {
  try {
    const url = new URL(`http://[${address}]/`);
    const normalized = url.hostname.replace(/^\[|\]$/g, '');
    // Node 的 URL 会规范化 IPv6 为压缩形式；通过 net.isIP 复核后按 8 组展开。
    if (net.isIP(normalized) !== 6) return null;
    const groups = expandIpv6(normalized);
    if (!groups) return null;
    const buffer = Buffer.alloc(16);
    groups.forEach((group, index) => buffer.writeUInt16BE(group, index * 2));
    return buffer;
  } catch {
    return null;
  }
}

function expandIpv6(address: string): number[] | null {
  const doubleIndex = address.indexOf('::');
  const parseSide = (side: string): number[] | null => {
    if (side === '') return [];
    const groups: number[] = [];
    for (const part of side.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      groups.push(Number.parseInt(part, 16));
    }
    return groups;
  };
  if (doubleIndex === -1) {
    const groups = parseSide(address);
    return groups && groups.length === 8 ? groups : null;
  }
  const head = parseSide(address.slice(0, doubleIndex));
  const tail = parseSide(address.slice(doubleIndex + 2));
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

async function listenTcp(server: net.Server, port: number, host: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function closeTcpServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

/**
 * 回环 DNS 守卫服务（UDP + TCP 同一端口）。
 * Mihomo 的节点域名解析全部经此校验；校验失败时返回无答案的失败响应。
 */
export class TargetGuardDnsServer {
  private readonly options: GuardDnsServerOptions;
  private readonly ttlSeconds: number;
  private readonly host = '127.0.0.1';
  private udpSocket: dgram.Socket | null = null;
  private tcpServer: net.Server | null = null;
  private readonly tcpConnections = new Set<net.Socket>();
  private listeningPort: number | null = null;
  private closed = false;

  constructor(options: GuardDnsServerOptions = {}) {
    this.options = options;
    const ttl = options.ttlSeconds ?? 0;
    if (!Number.isInteger(ttl) || ttl < 0 || ttl > 300) {
      throw new Error('DNS 守卫 TTL 必须为 0-300 的整数秒');
    }
    this.ttlSeconds = ttl;
  }

  get port(): number {
    if (this.listeningPort === null) throw new Error('DNS 守卫尚未启动');
    return this.listeningPort;
  }

  get address(): string {
    return `udp://${this.host}:${this.port}`;
  }

  async start(): Promise<void> {
    if (this.listeningPort !== null) throw new Error('DNS 守卫已启动');
    if (this.closed) throw new Error('DNS 守卫已关闭');
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const udp = dgram.createSocket({ type: 'udp4', reuseAddr: false });
      try {
        const port = await new Promise<number>((resolve, reject) => {
          const onError = (error: Error): void => {
            udp.off('message', onMessage);
            reject(error);
          };
          const onMessage = (): void => {
            // 仅等待绑定完成；消息监听在绑定后替换。
          };
          udp.once('error', onError);
          udp.once('message', onMessage);
          udp.bind(0, this.host, () => {
            udp.off('error', onError);
            udp.off('message', onMessage);
            const info = udp.address();
            resolve(info.port);
          });
        });
        const tcp = net.createServer();
        try {
          await listenTcp(tcp, port, this.host);
        } catch (error) {
          lastError = error;
          try {
            udp.close();
          } catch {
            // 忽略关闭失败
          }
          continue;
        }
        this.udpSocket = udp;
        this.tcpServer = tcp;
        this.listeningPort = port;
        udp.on('error', () => {
          // 绑定后的套接字错误不抛出，失败关闭由解析响应与 Mihomo 拨号结果体现。
        });
        udp.on('message', (message, rinfo) => {
          void this.handleWireQuery(message).then((response) => {
            if (!response || !this.udpSocket) return;
            this.udpSocket.send(response, rinfo.port, rinfo.address, () => {
              // 发送失败按丢弃处理，不记录目标地址。
            });
          });
        });
        tcp.on('error', () => {
          // 服务套接字错误不抛出。
        });
        tcp.on('connection', (socket) => this.handleTcpConnection(socket));
        return;
      } catch (error) {
        lastError = error;
        try {
          udp.close();
        } catch {
          // 忽略关闭失败
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('无法在回环地址上启动 DNS 守卫');
  }

  async close(): Promise<void> {
    this.closed = true;
    this.listeningPort = null;
    for (const socket of this.tcpConnections) {
      socket.destroy();
    }
    this.tcpConnections.clear();
    const tcp = this.tcpServer;
    this.tcpServer = null;
    const udp = this.udpSocket;
    this.udpSocket = null;
    if (udp) {
      await new Promise<void>((resolve) => {
        try {
          udp.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    if (tcp) await closeTcpServer(tcp);
  }

  private handleTcpConnection(socket: net.Socket): void {
    this.tcpConnections.add(socket);
    socket.on('close', () => this.tcpConnections.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    let buffer = Buffer.alloc(0);
    let chain: Promise<void> = Promise.resolve();
    socket.on('data', (chunk: Buffer | string) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'binary') : chunk;
      buffer = Buffer.concat([buffer, bytes]);
      while (buffer.length >= 2) {
        const length = buffer.readUInt16BE(0);
        if (length === 0 || length > 65535) {
          socket.destroy();
          return;
        }
        if (buffer.length < 2 + length) return;
        const message = buffer.subarray(2, 2 + length);
        buffer = buffer.subarray(2 + length);
        chain = chain
          .then(async () => {
            const response = await this.handleWireQuery(message);
            if (!response || socket.destroyed) return;
            const prefix = Buffer.alloc(2);
            prefix.writeUInt16BE(response.length, 0);
            socket.write(Buffer.concat([prefix, response]));
          })
          .catch(() => {
            socket.destroy();
          });
      }
    });
  }

  private async handleWireQuery(message: Buffer): Promise<Buffer | null> {
    const query = parseDnsQuestion(message);
    if (!query || query.qclass !== DNS_CLASS_IN) return null;
    const qtypeLabel =
      query.qtype === DNS_TYPE_A ? 'A' : query.qtype === DNS_TYPE_AAAA ? 'AAAA' : 'OTHER';
    const at = (this.options.now ?? (() => new Date()))().toISOString();

    if (query.qtype !== DNS_TYPE_A && query.qtype !== DNS_TYPE_AAAA) {
      this.emitEvent({
        event: 'guard-dns-query',
        qname: query.qname,
        qtype: qtypeLabel,
        decision: 'empty',
        reason: 'unsupported_qtype',
        addressCount: 0,
        addresses: [],
        at,
      });
      return encodeDnsResponse(query, DNS_RCODE_NOERROR, []);
    }

    let target: OutboundTarget;
    try {
      target = await validateOutboundHost(query.qname, {
        resolve: this.options.resolve,
        blockedAddresses: this.options.blockedAddresses,
        // 始终同时校验 IPv4 与 IPv6，防止双栈回退到非公网地址。
        family: 0,
        allowedAddresses: this.options.allowedAddresses,
      });
    } catch (error) {
      const outbound = error instanceof OutboundValidationError ? error : null;
      const rcode = outbound?.kind === 'blocked' ? DNS_RCODE_REFUSED : DNS_RCODE_SERVFAIL;
      this.emitEvent({
        event: 'guard-dns-query',
        qname: query.qname,
        qtype: qtypeLabel,
        decision: 'rejected',
        reason: outbound ? (outbound.reason ?? outbound.kind) : 'resolve_error',
        addressCount: 0,
        addresses: [],
        at,
      });
      return encodeDnsResponse(query, rcode, []);
    }

    const askedFamily = query.qtype === DNS_TYPE_A ? 4 : 6;
    const answers: ParsedDnsAnswer[] = [];
    const answeredAddresses: string[] = [];
    for (const address of target.addresses) {
      if (address.family !== askedFamily) continue;
      const data = askedFamily === 4 ? encodeIpv4(address.address) : encodeIpv6(address.address);
      if (!data) continue;
      answers.push({ type: query.qtype, ttl: this.ttlSeconds, data });
      answeredAddresses.push(address.address);
    }

    this.emitEvent({
      event: 'guard-dns-query',
      qname: query.qname,
      qtype: qtypeLabel,
      decision: answers.length > 0 ? 'allowed' : 'empty',
      reason: answers.length > 0 ? null : 'no_address_for_family',
      addressCount: answers.length,
      addresses: answeredAddresses,
      at,
    });
    return encodeDnsResponse(query, DNS_RCODE_NOERROR, answers);
  }

  private emitEvent(event: GuardDnsEvent): void {
    try {
      this.options.onEvent?.(event);
    } catch {
      // 观测回调异常不影响解析与失败关闭。
    }
  }
}

/**
 * 绑定前对节点服务器地址做一次校验（IP 字面量或域名 A/AAAA）。
 * 实际连接时仍会由 `TargetGuardDnsServer` 在每次解析时再次校验。
 */
export async function validateNodeServerTarget(
  server: string,
  options: OutboundValidationOptions = {},
): Promise<OutboundTarget> {
  const normalized = normalizeHostname(server);
  return validateOutboundHost(normalized, options);
}

export type { DnsResolver };
