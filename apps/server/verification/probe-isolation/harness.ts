import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { parse, stringify } from 'yaml';
import {
  MihomoProbeIsolator,
  probeNodeIsolated,
  requestViaHttpProxy,
  type AttributionRecord,
  type IsolatedProbeRequest,
  type IsolatedProbeResult,
  type NodeBinding,
  type ProbeNodeInput,
  type WebProbeContext,
  type WebProbeResultLike,
} from '../../src/probe/isolation.ts';
import type { DnsResolver, LookupAddressRecord } from '../../src/outbound/index.ts';

/**
 * PH11 隔离环境实测脚本（在 ph11-app 容器内运行）。
 *
 * 拓扑：单一 Node + Mihomo 容器（回环控制接口/探测监听器/DNS 守卫），
 * 经隔离 Docker 网络连接两个受控出口容器（A/B，不同源 IP 与固定延迟）
 * 和受控目标 stub。所有页面均为本地合成 stub，不是真实 Gemini。
 */

const APP_IP = process.env.PH11_APP_IP ?? '172.31.240.30';
const TARGET_HOST = process.env.PH11_TARGET_HOST ?? '172.31.240.10';
const TARGET_PORT = Number(process.env.PH11_TARGET_PORT ?? '8080');
const EXIT_A_IPV4 = process.env.PH11_EXIT_A_IPV4 ?? '172.31.240.21';
const EXIT_B_IPV4 = process.env.PH11_EXIT_B_IPV4 ?? '172.31.240.22';
const EXIT_A_IPV6 = process.env.PH11_EXIT_A_IPV6 ?? 'fd00:240::21';
const EXIT_B_IPV6 = process.env.PH11_EXIT_B_IPV6 ?? 'fd00:240::22';
const MIHOMO_BIN = process.env.PH11_MIHOMO_BIN ?? '/usr/local/bin/mihomo';
const WORK_DIR = process.env.PH11_WORK_DIR ?? '/tmp/ph11-mihomo';
const WORK_DIR_V4 = process.env.PH11_WORK_DIR_V4 ?? '/tmp/ph11-mihomo-v4';
const LOG_DIR = process.env.PH11_LOG_DIR ?? '/logs';
const OUT_DIR = process.env.PH11_OUT_DIR ?? '/out';
const TARGET_BASE = `http://${TARGET_HOST}:${TARGET_PORT}`;
const TARGET_AUTHORITY = `${TARGET_HOST}:${TARGET_PORT}`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowIso(): string {
  return new Date().toISOString();
}

interface CheckRecord {
  name: string;
  ok: boolean;
  detail: string;
}

const checks: CheckRecord[] = [];

function check(name: string, ok: boolean, detail: unknown = ''): void {
  const text =
    typeof detail === 'string' ? detail : detail === undefined ? '' : JSON.stringify(detail);
  checks.push({ name, ok, detail: text.slice(0, 1500) });
  if (!ok) {
    console.error(`[FAIL] ${name}: ${text}`);
  } else {
    console.log(`[ok] ${name}${text ? `: ${text}` : ''}`);
  }
}

function proxyNode(nodeId: string, server: string, port = 3128): ProbeNodeInput {
  return { nodeId, proxy: { type: 'http', server, port } };
}

const resolverTable = new Map<string, LookupAddressRecord[]>([
  ['exit-a.lab', [{ address: EXIT_A_IPV4, family: 4 }]],
  ['exit-b.lab', [{ address: EXIT_B_IPV4, family: 4 }]],
  ['dyn.lab', [{ address: EXIT_A_IPV4, family: 4 }]],
  ['aaaa-only.lab', [{ address: EXIT_A_IPV6, family: 6 }]],
  [
    'mixed-private.lab',
    [
      { address: EXIT_A_IPV4, family: 4 },
      { address: 'fd00:240::99', family: 6 },
    ],
  ],
  ['private.lab', [{ address: '10.0.0.5', family: 4 }]],
]);

const resolverCalls: { hostname: string; addresses: string[]; at: string }[] = [];

const resolver: DnsResolver = async (hostname) => {
  const records = resolverTable.get(hostname.toLowerCase()) ?? [];
  resolverCalls.push({
    hostname: hostname.toLowerCase(),
    addresses: records.map((record) => record.address),
    at: nowIso(),
  });
  return records;
};

const ALLOWED_LAB_ADDRESSES = [EXIT_A_IPV4, EXIT_B_IPV4, EXIT_A_IPV6, EXIT_B_IPV6];

interface TargetLogEntry {
  event?: string;
  peer_ip: string;
  method?: string;
  path: string;
  query: string;
  probe_id: string | null;
  keep_alive?: boolean;
  ts_ms: number;
}

interface UpstreamLogEntry {
  event?: string;
  client_ip: string;
  client_port?: number;
  method?: string;
  target?: string;
  path?: string;
  probe_id: string | null;
  ts_ms: number;
  node?: string;
}

async function readJsonl<T>(filePath: string): Promise<T[]> {
  try {
    const text = await readFile(filePath, 'utf8');
    const entries: T[] = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        entries.push(JSON.parse(trimmed) as T);
      } catch {
        // 忽略正在写入的半行。
      }
    }
    return entries;
  } catch {
    return [];
  }
}

async function readTargetLog(): Promise<TargetLogEntry[]> {
  return readJsonl<TargetLogEntry>(path.join(LOG_DIR, 'target.jsonl'));
}

async function readUpstreamLog(node: 'a' | 'b'): Promise<UpstreamLogEntry[]> {
  return readJsonl<UpstreamLogEntry>(path.join(LOG_DIR, `up-${node}.jsonl`));
}

interface GroundTruthCheck {
  probeId: string | null;
  kind: string;
  phase: string | null;
  expectedPeerIp: string;
  matched: boolean;
  entries: { peer_ip: string; path: string; probe_id: string | null; ts_ms: number }[];
}

function verifyGroundTruth(
  result: IsolatedProbeResult,
  expectedPeer: string,
  latencyToken: string,
  targetLog: TargetLogEntry[],
): GroundTruthCheck[] {
  const output: GroundTruthCheck[] = [];
  for (const record of result.records) {
    if (record.kind === 'web') {
      if (!record.probeId) continue;
      const entries = targetLog.filter(
        (entry) => entry.probe_id === record.probeId && entry.path === '/stub/gemini',
      );
      const matched =
        record.attribution === 'verified'
          ? entries.length > 0 && entries.every((entry) => entry.peer_ip === expectedPeer)
          : entries.every((entry) => entry.peer_ip === expectedPeer);
      output.push({
        probeId: record.probeId,
        kind: record.kind,
        phase: record.phase,
        expectedPeerIp: expectedPeer,
        matched,
        entries: entries.map((entry) => ({
          peer_ip: entry.peer_ip,
          path: entry.path,
          probe_id: entry.probe_id,
          ts_ms: entry.ts_ms,
        })),
      });
    } else if (record.kind === 'egress') {
      if (!record.probeId) continue;
      const entries = targetLog.filter(
        (entry) => entry.probe_id === record.probeId && entry.path === '/stub/ip',
      );
      const matched =
        record.attribution === 'verified'
          ? entries.length > 0 && entries.every((entry) => entry.peer_ip === expectedPeer)
          : entries.every((entry) => entry.peer_ip === expectedPeer);
      output.push({
        probeId: record.probeId,
        kind: record.kind,
        phase: record.phase,
        expectedPeerIp: expectedPeer,
        matched,
        entries: entries.map((entry) => ({
          peer_ip: entry.peer_ip,
          path: entry.path,
          probe_id: entry.probe_id,
          ts_ms: entry.ts_ms,
        })),
      });
    } else if (record.kind === 'latency') {
      const entries = targetLog.filter(
        (entry) => entry.probe_id === latencyToken && entry.path === '/stub/delay',
      );
      const matched =
        result.latency.state === 'measured'
          ? entries.length > 0 && entries.every((entry) => entry.peer_ip === expectedPeer)
          : entries.every((entry) => entry.peer_ip === expectedPeer);
      output.push({
        probeId: latencyToken,
        kind: record.kind,
        phase: record.phase,
        expectedPeerIp: expectedPeer,
        matched,
        entries: entries.map((entry) => ({
          peer_ip: entry.peer_ip,
          path: entry.path,
          probe_id: entry.probe_id,
          ts_ms: entry.ts_ms,
        })),
      });
    }
  }
  return output;
}

function summarizeResult(result: IsolatedProbeResult): Record<string, unknown> {
  return {
    nodeId: result.nodeId,
    attribution: result.attribution,
    unknownReasons: result.unknownReasons,
    egress: result.egress,
    latency: result.latency,
    web: result.web,
    timing: result.timing,
    egressIps: result.egressIps,
    binding: result.binding,
    release: result.release,
    releaseError: result.releaseError,
    error: result.error,
    records: result.records,
  };
}

function webRunStub(options: { delayReplyMs?: number; onStart?: (context: WebProbeContext) => void } = {}): (
  context: WebProbeContext,
) => Promise<WebProbeResultLike> {
  return async (context) => {
    options.onStart?.(context);
    const port = Number(new URL(context.proxyUrl).port);
    const query = new URLSearchParams({ probe_id: context.probeId });
    if (options.delayReplyMs && options.delayReplyMs > 0) {
      query.set('__sim_reply_delay_ms', String(options.delayReplyMs));
    }
    const response = await requestViaHttpProxy({
      proxyPort: port,
      url: `${TARGET_BASE}/stub/gemini?${query.toString()}`,
      headers: { 'X-Probe-Id': context.probeId },
      timeoutMs: 5_000,
      signal: context.signal,
    });
    if (!response.ok) {
      return {
        verdict: {
          kind: 'unknown',
          reason: response.kind === 'timeout' ? 'timeout' : 'load_failed',
          observedAt: nowIso(),
        },
        evidence: { durationMs: response.durationMs, usedProxy: true, httpStatus: null },
      };
    }
    const restricted = response.body.includes('SIMULATED_RESTRICTED');
    return {
      verdict: {
        kind: restricted ? 'restricted' : 'accessible',
        reason: restricted ? 'region_unsupported' : null,
        observedAt: nowIso(),
      },
      evidence: {
        durationMs: response.durationMs,
        usedProxy: true,
        httpStatus: response.statusCode,
      },
    };
  };
}

function simulatedRegion(ip: string): string | null {
  if (ip === EXIT_A_IPV4) return 'jp';
  if (ip === EXIT_B_IPV4) return 'us';
  return null;
}

interface ProbeRunRecord {
  result: IsolatedProbeResult;
  latencyToken: string;
  groundTruth: GroundTruthCheck[];
  summary: Record<string, unknown>;
}

async function probeOnce(
  isolator: MihomoProbeIsolator,
  node: ProbeNodeInput,
  expectedPeer: string,
  extra: Partial<IsolatedProbeRequest> = {},
): Promise<ProbeRunRecord> {
  const latencyToken = `ph-lat-${randomUUID()}`;
  const request: IsolatedProbeRequest = {
    egress: {
      url: `${TARGET_BASE}/stub/ip`,
      timeoutMs: 5_000,
      requireProbeIdEcho: true,
    },
    latency: {
      url: `${TARGET_BASE}/stub/delay?probe_id=${encodeURIComponent(latencyToken)}`,
      timeoutMs: 3_000,
    },
    web: { run: webRunStub() },
    resolveRegion: async (ip) => simulatedRegion(ip),
    monitorIntervalMs: 100,
    ...extra,
  };
  const result = await probeNodeIsolated(isolator.manager, node, request);
  await sleep(40);
  const targetLog = await readTargetLog();
  const groundTruth = verifyGroundTruth(result, expectedPeer, latencyToken, targetLog);
  return {
    result,
    latencyToken,
    groundTruth,
    summary: { ...summarizeResult(result), latencyToken, groundTruth },
  };
}

function readProcNet(ports: number[]): { proto: string; localHex: string; port: number; state: string; raw: string }[] {
  const wanted = new Set(ports);
  const results: { proto: string; localHex: string; port: number; state: string; raw: string }[] = [];
  const specs: [string, string][] = [
    ['tcp', '/proc/net/tcp'],
    ['tcp6', '/proc/net/tcp6'],
    ['udp', '/proc/net/udp'],
    ['udp6', '/proc/net/udp6'],
  ];
  for (const [proto, file] of specs) {
    let text: string;
    try {
      text = execFileSync('cat', [file], { encoding: 'utf8' });
    } catch {
      continue;
    }
    for (const line of text.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 4) continue;
      const local = fields[1] ?? '';
      const state = fields[3] ?? '';
      const colon = local.lastIndexOf(':');
      if (colon < 0) continue;
      const port = Number.parseInt(local.slice(colon + 1), 16);
      if (!Number.isInteger(port) || !wanted.has(port)) continue;
      if (proto.startsWith('tcp') && state !== '0A') continue;
      results.push({ proto, localHex: local, port, state, raw: line.trim() });
    }
  }
  return results;
}

function readStatusField(name: string): string | null {
  try {
    const text = execFileSync('cat', ['/proc/self/status'], { encoding: 'utf8' });
    for (const line of text.split('\n')) {
      if (line.startsWith(`${name}:`)) return line.slice(name.length + 1).trim();
    }
  } catch {
    return null;
  }
  return null;
}

function readOsRelease(): Record<string, string> {
  try {
    const text = execFileSync('cat', ['/etc/os-release'], { encoding: 'utf8' });
    const record: Record<string, string> = {};
    for (const line of text.split('\n')) {
      const eq = line.indexOf('=');
      if (eq > 0) record[line.slice(0, eq)] = line.slice(eq + 1).replace(/^"|"$/g, '');
    }
    return record;
  } catch {
    return {};
  }
}

function readAppIpv6Addresses(): string[] {
  const addresses: string[] = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv6' && !entry.internal) addresses.push(entry.address);
    }
  }
  return addresses.sort();
}

async function readLatestProbeConfig(workDir: string): Promise<{ file: string; config: Record<string, unknown> }> {
  const files = (await readdir(workDir)).filter((name) => /^probe-config-\d+\.yaml$/.test(name)).sort();
  const latest = files[files.length - 1];
  if (!latest) throw new Error('未找到探测配置');
  const file = path.join(workDir, latest);
  const parsed = parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  return { file, config: parsed };
}

function cloneConfig<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function writeEvilConfig(workDir: string, name: string, config: Record<string, unknown>): Promise<string> {
  const file = path.join(workDir, name);
  await writeFile(file, stringify(config), { encoding: 'utf8', mode: 0o600 });
  return file;
}

async function waitForIsolationReport(): Promise<Record<string, unknown> | null> {
  const file = path.join(OUT_DIR, 'isolation.json');
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const text = await readFile(file, 'utf8');
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      await sleep(100);
    }
  }
  return null;
}

interface SocketHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

class SocketHttpReader {
  private buffer = Buffer.alloc(0);
  private closed = false;
  private errored: string | null = null;
  private waiter: ((response: SocketHttpResponse) => void) | null = null;
  private rejecter: ((error: Error) => void) | null = null;
  private closedWaiters: ((closed: boolean) => void)[] = [];
  private readonly socket: net.Socket;

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.tryParse();
    });
    const onClose = (): void => {
      this.closed = true;
      for (const waiter of this.closedWaiters) waiter(true);
      this.closedWaiters = [];
      if (this.rejecter) {
        const rejecter = this.rejecter;
        this.rejecter = null;
        this.waiter = null;
        rejecter(new Error('socket closed'));
      }
    };
    socket.on('close', onClose);
    socket.on('end', onClose);
    socket.on('error', (error) => {
      this.errored = error.message;
      onClose();
    });
  }

  private tryParse(): void {
    if (!this.waiter) return;
    const headerEnd = this.buffer.indexOf('\r\n\r\n');
    if (headerEnd < 0) return;
    const head = this.buffer.subarray(0, headerEnd).toString('latin1');
    const lines = head.split('\r\n');
    const statusLine = lines[0] ?? '';
    const parts = statusLine.split(' ');
    const statusCode = Number(parts[1] ?? 0);
    const headers: Record<string, string> = {};
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(':');
      if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    const contentLength = Number(headers['content-length'] ?? '0');
    if (!Number.isFinite(contentLength)) return;
    const total = headerEnd + 4 + contentLength;
    if (this.buffer.length < total) return;
    const body = this.buffer.subarray(headerEnd + 4, total).toString('utf8');
    this.buffer = this.buffer.subarray(total);
    const waiter = this.waiter;
    this.waiter = null;
    this.rejecter = null;
    waiter({ statusCode, headers, body });
  }

  readResponse(timeoutMs: number): Promise<SocketHttpResponse> {
    if (this.closed) return Promise.reject(new Error(`socket closed${this.errored ? `: ${this.errored}` : ''}`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        this.rejecter = null;
        reject(new Error('读取响应超时'));
      }, timeoutMs);
      this.waiter = (response) => {
        clearTimeout(timer);
        resolve(response);
      };
      this.rejecter = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      this.tryParse();
    });
  }

  waitClosed(timeoutMs: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.closedWaiters.push((closed) => {
        clearTimeout(timer);
        resolve(closed);
      });
    });
  }

  destroy(): void {
    this.socket.destroy();
  }
}

interface OpenTunnel {
  socket: net.Socket;
  reader: SocketHttpReader;
  request: http.ClientRequest;
}

function openConnectTunnel(proxyPort: number, authority: string): Promise<OpenTunnel> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority },
      agent: false,
    });
    request.once('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`CONNECT 返回 HTTP ${response.statusCode ?? 0}`));
        return;
      }
      resolve({ socket, reader: new SocketHttpReader(socket), request });
    });
    request.once('error', (error) => reject(error));
    request.end();
  });
}

function sendTunnelGet(
  tunnel: OpenTunnel,
  requestPath: string,
  probeId: string,
  keepAlive: boolean,
): void {
  const request =
    `GET ${requestPath} HTTP/1.1\r\n` +
    `Host: ${TARGET_AUTHORITY}\r\n` +
    `X-Probe-Id: ${probeId}\r\n` +
    `Connection: ${keepAlive ? 'keep-alive' : 'close'}\r\n\r\n`;
  tunnel.socket.write(request);
}

async function findConnectionsForBinding(isolator: MihomoProbeIsolator, binding: NodeBinding): Promise<unknown[]> {
  const connections = await isolator.controller.getConnections();
  return connections.filter((connection) => {
    const inboundPort = connection.metadata.inboundPort;
    const portText = typeof inboundPort === 'number' ? String(inboundPort) : inboundPort;
    return portText === String(binding.listenerPort) || connection.chains.includes(binding.proxyName);
  });
}

async function main(): Promise<void> {
  const startedAt = nowIso();
  const mihomoLogs: string[] = [];

  const isolator = new MihomoProbeIsolator({
    binaryPath: MIHOMO_BIN,
    workDir: WORK_DIR,
    ipv6: true,
    logLevel: 'warning',
    resolve: resolver,
    allowedAddresses: ALLOWED_LAB_ADDRESSES,
    dnsTtlSeconds: 0,
    startupTimeoutMs: 12_000,
    stopTimeoutMs: 4_000,
    closeWaitMs: 2_500,
    closePollIntervalMs: 100,
    listenerReadyTimeoutMs: 3_000,
    monitorIntervalMs: 100,
    onLog: (line) => {
      mihomoLogs.push(line);
      if (mihomoLogs.length > 2000) mihomoLogs.splice(0, mihomoLogs.length - 2000);
      if (process.env.PH11_VERBOSE === '1') console.log(`[mihomo] ${line}`);
    },
  });

  const record: Record<string, unknown> = {
    schema_version: 1,
    phase: 'PH11',
    scenarios: {},
    checks,
  };

  try {
    await isolator.start();
    const kernelVersion = isolator.version;
    const controllerAddress = isolator.controllerAddress;
    const dnsGuardAddress = isolator.dnsGuardAddress;
    check('Mihomo 内核启动并读取版本', Boolean(kernelVersion), { version: kernelVersion });
    check('控制接口使用回环地址', Boolean(controllerAddress?.startsWith('127.0.0.1:')), controllerAddress);
    check('DNS 守卫使用回环地址', Boolean(dnsGuardAddress?.startsWith('udp://127.0.0.1:')), dnsGuardAddress);

    let unauthStatus: number | null = null;
    try {
      const response = await fetch(`http://${controllerAddress}/version`, {
        signal: AbortSignal.timeout(2_000),
      });
      unauthStatus = response.status;
      await response.text();
    } catch {
      unauthStatus = null;
    }
    const versionWithAuth = await isolator.controller.getVersion();
    check('控制接口无密钥请求被拒绝（401）', unauthStatus === 401, { status: unauthStatus });
    check('控制接口携带密钥可访问', versionWithAuth.version === kernelVersion, versionWithAuth);

    // 控制端口/监听器隔离握手：持有一个活动绑定，供宿主侧另一容器连接测试。
    const heldBinding = await isolator.acquireNode(proxyNode('held-a', 'exit-a.lab'));
    const controllerPort = Number((controllerAddress ?? '').split(':')[1]);
    const guardDnsPort = Number((dnsGuardAddress ?? '').replace('udp://127.0.0.1:', ''));
    const livePorts = {
      controllerPort,
      guardDnsPort,
      listenerPort: heldBinding.listenerPort,
      controllerAddress,
      dnsGuardAddress,
      heldBinding,
      appIp: APP_IP,
    };
    await writeFile(path.join(OUT_DIR, 'live-ports.json'), JSON.stringify(livePorts, null, 2), 'utf8');
    const procNetHeld = readProcNet([controllerPort, guardDnsPort, heldBinding.listenerPort]);
    const isolationReport = await waitForIsolationReport();
    const heldVerify = await isolator.verifyBinding(heldBinding);
    const heldRelease = await isolator.releaseBinding(heldBinding);
    check('隔离握手期间绑定仍有效', heldVerify.ok, heldVerify);
    check('隔离握手绑定释放成功', heldRelease.staleConnections === 0 && heldRelease.error === null, heldRelease);
    check('隔离握手报告已生成', isolationReport !== null, isolationReport ? 'ok' : 'missing');
    if (isolationReport) {
      const published = isolationReport['published_ports'];
      const sidecar = (isolationReport['sidecar_probe'] ?? []) as {
        target: string;
        port: number;
        result: string;
        detail?: string;
      }[];
      check(
        '容器未发布任何端口（docker port 为空）',
        Array.isArray(published) && published.length === 0,
        published,
      );
      check(
        '同网其他容器无法访问控制/DNS/探测监听端口',
        sidecar.length >= 3 && sidecar.every((item) => item.result !== 'open'),
        sidecar,
      );
    }
    check(
      '探测监听与控制/DNS 仅绑定回环地址',
      procNetHeld.length >= 3 && procNetHeld.every((entry) => entry.localHex.startsWith('0100007F:')),
      procNetHeld,
    );

    const nodeA = proxyNode('exit-a', 'exit-a.lab');
    const nodeB = proxyNode('exit-b', 'exit-b.lab');

    // 场景 1：两个受控出口交错探测。
    const interleavedResults = await Promise.all([
      probeOnce(isolator, nodeA, EXIT_A_IPV4),
      probeOnce(isolator, nodeB, EXIT_B_IPV4),
    ]);
    const [interleavedA, interleavedB] = interleavedResults;
    record['scenarios'] = {
      ...(record['scenarios'] as Record<string, unknown>),
      interleaved_ab: {
        a: interleavedA?.summary,
        b: interleavedB?.summary,
      },
    };
    for (const [label, run, expectedPeer, expectedWebKind, expectedDelayMin] of [
      ['交错 A', interleavedA, EXIT_A_IPV4, 'accessible', 60],
      ['交错 B', interleavedB, EXIT_B_IPV4, 'restricted', 180],
    ] as const) {
      if (!run) continue;
      check(`${label} 归属已验证`, run.result.attribution === 'verified', run.result.unknownReasons);
      check(
        `${label} 出口 IP 匹配`,
        run.result.egress.state === 'observed' &&
          run.result.egress.beforeIp === expectedPeer &&
          run.result.egress.afterIp === expectedPeer,
        run.result.egress,
      );
      check(
        `${label} 页面判定 ${expectedWebKind}`,
        run.result.web?.kind === expectedWebKind,
        run.result.web,
      );
      check(
        `${label} Mihomo 延迟已测量且高于出口基础延迟`,
        run.result.latency.state === 'measured' && run.result.latency.ms >= expectedDelayMin,
        run.result.latency,
      );
      check(
        `${label} 真值日志一致`,
        run.groundTruth.length > 0 && run.groundTruth.every((item) => item.matched),
        run.groundTruth,
      );
      check(
        `${label} 计时字段分开记录`,
        run.result.timing.egressBeforeMs !== null &&
          run.result.timing.webMs !== null &&
          run.result.timing.latencyWallMs !== null &&
          run.result.timing.mihomoLatencyMs !== null,
        run.result.timing,
      );
    }
    if (interleavedA && interleavedB) {
      check(
        '交错 A/B 使用不同监听器与不同代理名',
        interleavedA.result.binding?.listenerPort !== interleavedB.result.binding?.listenerPort &&
          interleavedA.result.binding?.proxyName !== interleavedB.result.binding?.proxyName,
        { a: interleavedA.result.binding, b: interleavedB.result.binding },
      );
    }

    // 场景 2：串行 A→B→A。
    const serialA1 = await probeOnce(isolator, nodeA, EXIT_A_IPV4);
    const serialB = await probeOnce(isolator, nodeB, EXIT_B_IPV4);
    const serialA2 = await probeOnce(isolator, nodeA, EXIT_A_IPV4);
    record['scenarios'] = {
      ...(record['scenarios'] as Record<string, unknown>),
      serial_aba: {
        a1: serialA1.summary,
        b: serialB.summary,
        a2: serialA2.summary,
      },
    };
    check(
      '串行 A→B→A 出口序列正确',
      [serialA1, serialB, serialA2].every((run, index) => {
        const expected = index === 1 ? EXIT_B_IPV4 : EXIT_A_IPV4;
        return (
          run.result.attribution === 'verified' &&
          run.result.egress.state === 'observed' &&
          run.result.egress.beforeIp === expected &&
          run.result.egress.afterIp === expected
        );
      }),
      [serialA1, serialB, serialA2].map((run) => run.summary['egress']),
    );
    check(
      '串行 A→B→A 页面判定正确（A 可访问 / B 受限 / A 可访问）',
      serialA1.result.web?.kind === 'accessible' &&
        serialB.result.web?.kind === 'restricted' &&
        serialA2.result.web?.kind === 'accessible',
      [serialA1.result.web, serialB.result.web, serialA2.result.web],
    );
    const serialProbeIds = [serialA1, serialB, serialA2].flatMap((run) =>
      run.result.records.map((item) => item.probeId).filter((value): value is string => Boolean(value)),
    );
    check('串行 A→B→A 每次探测使用独立 probe_id', new Set(serialProbeIds).size === serialProbeIds.length, {
      count: serialProbeIds.length,
      unique: new Set(serialProbeIds).size,
    });
    check(
      '串行 A→B→A 真值日志全部一致',
      [serialA1, serialB, serialA2].every((run) => run.groundTruth.every((item) => item.matched)),
      [serialA1, serialB, serialA2].map((run) => run.groundTruth),
    );

    // 场景 3：长连接（CONNECT 隧道）与释放前关闭旧连接。
    {
      const binding = await isolator.acquireNode(nodeA);
      check('长连接测试获取 A 绑定', binding.proxyName.startsWith('phprobe_node_'), binding);
      const tunnel = await openConnectTunnel(binding.listenerPort, TARGET_AUTHORITY);
      const tunnelProbe1 = `tunnel-1-${randomUUID()}`;
      sendTunnelGet(tunnel, `/stub/ip?probe_id=${tunnelProbe1}`, tunnelProbe1, true);
      const response1 = await tunnel.reader.readResponse(5_000);
      const body1 = JSON.parse(response1.body) as { exit_ip?: string; probe_id?: string };
      check(
        'CONNECT 长隧道内请求经出口 A 返回',
        response1.statusCode === 200 &&
          body1.exit_ip === EXIT_A_IPV4 &&
          body1.probe_id === tunnelProbe1,
        { status: response1.statusCode, body: body1 },
      );
      await sleep(80);
      const activeConnections = await findConnectionsForBinding(isolator, binding);
      check('控制接口可见该监听器上的活动长隧道', activeConnections.length >= 1, activeConnections.length);
      const release = await isolator.releaseBinding(binding);
      const closed = await tunnel.reader.waitClosed(1_500);
      tunnel.reader.destroy();
      tunnel.request.destroy();
      const remaining = await isolator.controller.getConnections();
      const stillMatching = remaining.filter((connection) => {
        const inboundPort = connection.metadata.inboundPort;
        const portText = typeof inboundPort === 'number' ? String(inboundPort) : inboundPort;
        return portText === String(binding.listenerPort) || connection.chains.includes(binding.proxyName);
      });
      check(
        '释放绑定前关闭旧隧道连接',
        release.closedConnections >= 1 && closed && stillMatching.length === 0,
        { release, closed, stillMatching: stillMatching.length },
      );
      record['scenarios'] = {
        ...(record['scenarios'] as Record<string, unknown>),
        long_connection: {
          binding,
          tunnelResponse: { status: response1.statusCode, body: body1 },
          activeConnectionsBeforeRelease: activeConnections.length,
          release,
          tunnelClosed: closed,
          stillMatchingAfterRelease: stillMatching.length,
        },
      };

      // 迟到响应：客户端超时返回未知，旧连接上的迟到响应不得污染其他节点结果。
      const lateBinding = await isolator.acquireNode(nodeA);
      const lateProbeId = `late-${randomUUID()}`;
      const startedLate = Date.now();
      const timedOut = await requestViaHttpProxy({
        proxyPort: lateBinding.listenerPort,
        url: `${TARGET_BASE}/stub/ip?probe_id=${lateProbeId}&__sim_reply_delay_ms=1000`,
        headers: { 'X-Probe-Id': lateProbeId },
        timeoutMs: 250,
      });
      const timeoutElapsedMs = Date.now() - startedLate;
      check(
        '迟到响应请求在超时后返回超时且未取得结果',
        !timedOut.ok && timedOut.kind === 'timeout' && timeoutElapsedMs < 900,
        { timedOut, elapsedMs: timeoutElapsedMs },
      );
      const lateTargetEntries = (await readTargetLog()).filter((entry) => entry.probe_id === lateProbeId);
      check(
        '目标真值日志记录迟到请求来自出口 A',
        lateTargetEntries.length === 1 && lateTargetEntries[0]?.peer_ip === EXIT_A_IPV4,
        lateTargetEntries,
      );
      const bDuringLate = await probeOnce(isolator, nodeB, EXIT_B_IPV4);
      check(
        '迟到请求期间 B 探测仍归属 B 且不串用 A',
        bDuringLate.result.attribution === 'verified' &&
          bDuringLate.result.egress.state === 'observed' &&
          bDuringLate.result.egress.beforeIp === EXIT_B_IPV4 &&
          bDuringLate.groundTruth.every((item) => item.matched) &&
          bDuringLate.result.records.every((item) => item.probeId !== lateProbeId),
        bDuringLate.summary,
      );
      await sleep(1_050);
      const lateRelease = await isolator.releaseBinding(lateBinding);
      record['scenarios'] = {
        ...(record['scenarios'] as Record<string, unknown>),
        late_response: {
          lateProbeId,
          timeoutResult: timedOut,
          timeoutElapsedMs,
          targetEntries: lateTargetEntries,
          bDuringLate: bDuringLate.summary,
          lateRelease,
        },
      };
      check('迟到响应场景释放绑定', lateRelease.error === null, lateRelease);
    }

    // 场景 4：DNS 记录变化（同一域名 A→B→私网→A，含实际连接地址）。
    {
      resolverTable.set('dyn.lab', [{ address: EXIT_A_IPV4, family: 4 }]);
      const dynNode = proxyNode('dyn-node', 'dyn.lab');
      const binding = await isolator.acquireNode(dynNode);
      const requestDyn = async (label: string): Promise<{ probeId: string; result: Awaited<ReturnType<typeof requestViaHttpProxy>> }> => {
        const probeId = `dyn-${label}-${randomUUID()}`;
        const result = await requestViaHttpProxy({
          proxyPort: binding.listenerPort,
          url: `${TARGET_BASE}/stub/ip?probe_id=${probeId}`,
          headers: { 'X-Probe-Id': probeId },
          timeoutMs: 5_000,
        });
        return { probeId, result };
      };

      const first = await requestDyn('a');
      const firstBody =
        first.result.ok && first.result.statusCode === 200
          ? (JSON.parse(first.result.body) as { exit_ip?: string })
          : null;
      check('DNS 初始解析经出口 A 连接', firstBody?.exit_ip === EXIT_A_IPV4, firstBody);

      resolverTable.set('dyn.lab', [{ address: EXIT_B_IPV4, family: 4 }]);
      const second = await requestDyn('b');
      const secondBody =
        second.result.ok && second.result.statusCode === 200
          ? (JSON.parse(second.result.body) as { exit_ip?: string })
          : null;
      check('DNS 变为出口 B 后新连接实际走 B（不使用旧缓存）', secondBody?.exit_ip === EXIT_B_IPV4, {
        secondBody,
        result: second.result.ok ? { status: second.result.statusCode } : second.result,
      });

      resolverTable.set('dyn.lab', [{ address: '10.0.0.5', family: 4 }]);
      const blocked = await requestDyn('private');
      const targetAfterBlocked = (await readTargetLog()).filter((entry) => entry.probe_id === blocked.probeId);
      check(
        'DNS 变为私网地址后连接失败关闭且不产生外连',
        targetAfterBlocked.length === 0 &&
          (!blocked.result.ok || blocked.result.statusCode >= 400),
        {
          result: blocked.result.ok ? { status: blocked.result.statusCode, body: blocked.result.body.slice(0, 200) } : blocked.result,
          targetEntries: targetAfterBlocked.length,
        },
      );

      resolverTable.set('dyn.lab', [
        { address: EXIT_A_IPV4, family: 4 },
        { address: 'fd00:240::99', family: 6 },
      ]);
      const mixed = await requestDyn('mixed');
      const targetAfterMixed = (await readTargetLog()).filter((entry) => entry.probe_id === mixed.probeId);
      check(
        'DNS 返回公网 A + 非允许 AAAA 时整体拒绝，不回退 IPv4',
        targetAfterMixed.length === 0 && (!mixed.result.ok || mixed.result.statusCode >= 400),
        {
          result: mixed.result.ok ? { status: mixed.result.statusCode, body: mixed.result.body.slice(0, 200) } : mixed.result,
          targetEntries: targetAfterMixed.length,
        },
      );

      resolverTable.set('dyn.lab', [{ address: EXIT_A_IPV4, family: 4 }]);
      const recovered = await requestDyn('recover');
      const recoveredBody =
        recovered.result.ok && recovered.result.statusCode === 200
          ? (JSON.parse(recovered.result.body) as { exit_ip?: string })
          : null;
      check('DNS 恢复后新连接重新走出口 A', recoveredBody?.exit_ip === EXIT_A_IPV4, recoveredBody);

      const release = await isolator.releaseBinding(binding);
      await sleep(40);
      const targetLog = await readTargetLog();
      const dynEntries = targetLog.filter((entry) => String(entry.probe_id ?? '').startsWith('dyn-'));
      record['scenarios'] = {
        ...(record['scenarios'] as Record<string, unknown>),
        dns_change: {
          steps: [
            { label: 'a', probeId: first.probeId, exitIp: firstBody?.exit_ip ?? null },
            { label: 'b', probeId: second.probeId, exitIp: secondBody?.exit_ip ?? null },
            { label: 'private', probeId: blocked.probeId, targetEntries: targetAfterBlocked.length },
            { label: 'mixed', probeId: mixed.probeId, targetEntries: targetAfterMixed.length },
            { label: 'recover', probeId: recovered.probeId, exitIp: recoveredBody?.exit_ip ?? null },
          ],
          targetEntries: dynEntries,
          resolverCallsForDyn: resolverCalls.filter((call) => call.hostname === 'dyn.lab'),
          release,
        },
      };
      check('DNS 变化场景释放绑定', release.error === null, release);
    }

    // 场景 5：双栈目标（AAAA-only 经 IPv6 实际连接；混合非允许地址拒绝；ipv6=false 失败关闭）。
    {
      resolverTable.set('aaaa-only.lab', [{ address: EXIT_A_IPV6, family: 6 }]);
      const binding = await isolator.acquireNode(proxyNode('aaaa-node', 'aaaa-only.lab'));
      const probeId = `aaaa-${randomUUID()}`;
      const result = await requestViaHttpProxy({
        proxyPort: binding.listenerPort,
        url: `${TARGET_BASE}/stub/ip?probe_id=${probeId}`,
        headers: { 'X-Probe-Id': probeId },
        timeoutMs: 5_000,
      });
      const body =
        result.ok && result.statusCode === 200
          ? (JSON.parse(result.body) as { exit_ip?: string })
          : null;
      await sleep(50);
      const upstreamA = await readUpstreamLog('a');
      const matchingUpstream = upstreamA.filter((entry) => entry.probe_id === probeId);
      check(
        'AAAA-only 节点经 IPv6 实际连接到出口 A',
        body?.exit_ip === EXIT_A_IPV4 &&
          matchingUpstream.length >= 1 &&
          matchingUpstream.every((entry) => entry.client_ip.includes(':')),
        { body, upstream: matchingUpstream, result: result.ok ? { status: result.statusCode } : result },
      );
      const release = await isolator.releaseBinding(binding);

      // 绑定前校验：混合非允许地址在 acquire 阶段即被拒绝。
      resolverTable.set('mixed-private.lab', [
        { address: EXIT_A_IPV4, family: 4 },
        { address: 'fd00:240::99', family: 6 },
      ]);
      let mixedAcquireError: { code?: string; reason?: string | null; message?: string } | null = null;
      try {
        await isolator.acquireNode(proxyNode('mixed-node', 'mixed-private.lab'));
      } catch (error) {
        const err = error as { code?: string; reason?: string | null; message?: string };
        mixedAcquireError = { code: err.code, reason: err.reason, message: err.message };
      }
      check(
        '混合地址节点在绑定前校验被拒绝',
        mixedAcquireError?.code === 'target_blocked' && mixedAcquireError.reason === 'private',
        mixedAcquireError,
      );
      record['scenarios'] = {
        ...(record['scenarios'] as Record<string, unknown>),
        dual_stack: {
          aaaaOnly: {
            binding,
            response: body,
            upstreamEntries: matchingUpstream,
            release,
          },
          mixedAcquireError,
        },
      };

      // ipv6=false 内核：AAAA-only 不查询/不使用，失败关闭。
      const isolatorV4 = new MihomoProbeIsolator({
        binaryPath: MIHOMO_BIN,
        workDir: WORK_DIR_V4,
        ipv6: false,
        logLevel: 'warning',
        resolve: resolver,
        allowedAddresses: ALLOWED_LAB_ADDRESSES,
        dnsTtlSeconds: 0,
        startupTimeoutMs: 12_000,
        closeWaitMs: 1_500,
        listenerReadyTimeoutMs: 3_000,
      });
      try {
        await isolatorV4.start();
        const bindingV4 = await isolatorV4.acquireNode(proxyNode('aaaa-node-v4', 'aaaa-only.lab'));
        const probeIdV4 = `aaaa-v4-${randomUUID()}`;
        const resultV4 = await requestViaHttpProxy({
          proxyPort: bindingV4.listenerPort,
          url: `${TARGET_BASE}/stub/ip?probe_id=${probeIdV4}`,
          headers: { 'X-Probe-Id': probeIdV4 },
          timeoutMs: 4_000,
        });
        const targetEntries = (await readTargetLog()).filter((entry) => entry.probe_id === probeIdV4);
        check(
          'ipv6=false 时 AAAA-only 节点无法连接，失败关闭无外连',
          targetEntries.length === 0 && (!resultV4.ok || resultV4.statusCode >= 400),
          {
            result: resultV4.ok ? { status: resultV4.statusCode } : resultV4,
            targetEntries: targetEntries.length,
          },
        );
        const releaseV4 = await isolatorV4.releaseBinding(bindingV4);
        (record['scenarios'] as Record<string, unknown>)['dual_stack_ipv6_off'] = {
          version: isolatorV4.version,
          result: resultV4.ok ? { status: resultV4.statusCode } : resultV4,
          targetEntries: targetEntries.length,
          release: releaseV4,
        };
      } finally {
        await isolatorV4.stop();
      }
    }

    // 场景 6：策略丢失 / 外部配置重载移除节点 / 死节点失败关闭。
    {
      const binding = await isolator.acquireNode(nodeA);
      const latest = await readLatestProbeConfig(WORK_DIR);
      const evilDirect = cloneConfig(latest.config);
      evilDirect['rules'] = ['MATCH,DIRECT'];
      const evilDirectPath = await writeEvilConfig(WORK_DIR, 'evil-direct.yaml', evilDirect);
      await isolator.controller.reloadConfig(evilDirectPath);
      const directVerify = await isolator.verifyBinding(binding);
      check(
        '外部重载为 MATCH,DIRECT 后绑定校验失败（策略丢失）',
        !directVerify.ok && directVerify.reason === 'policy_lost',
        directVerify,
      );
      const directRelease = await isolator.releaseBinding(binding);
      check('策略丢失后释放恢复我方配置', directRelease.error === null, directRelease);

      const binding2 = await isolator.acquireNode(nodeA);
      const latest2 = await readLatestProbeConfig(WORK_DIR);
      const evilRemove = cloneConfig(latest2.config);
      evilRemove['rules'] = ['MATCH,DIRECT'];
      evilRemove['proxies'] = [];
      evilRemove['listeners'] = [];
      const evilRemovePath = await writeEvilConfig(WORK_DIR, 'evil-remove.yaml', evilRemove);
      await isolator.controller.reloadConfig(evilRemovePath);
      const removeVerify = await isolator.verifyBinding(binding2);
      check(
        '外部重载移除节点与监听器后绑定校验失败',
        !removeVerify.ok &&
          (removeVerify.reason === 'proxy_missing' ||
            removeVerify.reason === 'policy_lost' ||
            removeVerify.reason === 'listener_missing'),
        removeVerify,
      );
      const afterRemoveProbeId = `after-remove-${randomUUID()}`;
      const afterRemove = await requestViaHttpProxy({
        proxyPort: binding2.listenerPort,
        url: `${TARGET_BASE}/stub/ip?probe_id=${afterRemoveProbeId}`,
        headers: { 'X-Probe-Id': afterRemoveProbeId },
        timeoutMs: 3_000,
      });
      const afterRemoveEntries = (await readTargetLog()).filter(
        (entry) => entry.probe_id === afterRemoveProbeId,
      );
      check(
        '节点与监听器被移除后旧监听器不能直连或转走其他节点',
        afterRemoveEntries.length === 0 && (!afterRemove.ok || afterRemove.statusCode >= 400),
        {
          result: afterRemove.ok ? { status: afterRemove.statusCode } : afterRemove,
          targetEntries: afterRemoveEntries.length,
        },
      );
      const removeRelease = await isolator.releaseBinding(binding2);
      check('节点移除后释放恢复配置', removeRelease.error === null, removeRelease);

      // 页面探测进行中外部重载（节点被移除/策略丢失）：停止外连并归未知。
      let webReloadTriggered = false;
      let webSignalAborted = false;
      let webAbortedObserved = false;
      const reloadingWebRun = webRunStub({
        delayReplyMs: 800,
        onStart: (context) => {
          void (async () => {
            await sleep(120);
            try {
              const latest3 = await readLatestProbeConfig(WORK_DIR);
              const evil = cloneConfig(latest3.config);
              evil['rules'] = ['MATCH,DIRECT'];
              evil['proxies'] = [];
              evil['listeners'] = [];
              const evilPath = await writeEvilConfig(WORK_DIR, 'evil-during-probe.yaml', evil);
              await isolator.controller.reloadConfig(evilPath);
              webReloadTriggered = true;
            } catch {
              // 由探测结果断言覆盖
            }
          })();
          context.signal.addEventListener('abort', () => {
            webSignalAborted = true;
          });
        },
      });
      const duringProbe = await probeOnce(isolator, nodeA, EXIT_A_IPV4, {
        web: {
          run: async (context) => {
            const result = await reloadingWebRun(context);
            webAbortedObserved = context.signal.aborted;
            return result;
          },
        },
      });
      check(
        '探测期间外部重载触发归属失效并归未知',
        webReloadTriggered &&
          duringProbe.result.attribution === 'unknown' &&
          duringProbe.result.web?.kind === 'unknown' &&
          duringProbe.result.web?.reason === 'load_failed',
        {
          webReloadTriggered,
          webSignalAborted,
          webAbortedObserved,
          result: duringProbe.summary,
        },
      );
      check(
        '探测期间归属失效后停止后续外连',
        duringProbe.result.records.every(
          (item) => item.kind === 'egress' || item.kind === 'web',
        ) &&
          duringProbe.result.latency.state === 'failed' &&
          duringProbe.result.timing.latencyWallMs === null,
        duringProbe.result.records.map((item) => [item.kind, item.attribution]),
      );
      await sleep(950);
      const recovery = await probeOnce(isolator, nodeA, EXIT_A_IPV4);
      check(
        '外部重载后释放恢复我方配置并可继续探测',
        recovery.result.attribution === 'verified' &&
          recovery.result.egress.state === 'observed' &&
          recovery.result.egress.beforeIp === EXIT_A_IPV4,
        recovery.summary,
      );

      // 死节点：监听器存在但出口不可达，失败关闭无直连。
      const deadNode = proxyNode('dead-node', EXIT_A_IPV4, 9);
      const deadProbe = await probeOnce(isolator, deadNode, EXIT_A_IPV4, {
        egress: { url: `${TARGET_BASE}/stub/ip`, timeoutMs: 4_000, requireProbeIdEcho: true },
      });
      check(
        '死节点探测失败关闭（无直连、无页面探测）',
        deadProbe.result.attribution === 'unknown' &&
          deadProbe.result.web?.kind === 'unknown' &&
          deadProbe.result.records.length === 1 &&
          deadProbe.result.records[0]?.kind === 'egress' &&
          deadProbe.result.records[0]?.attribution === 'unknown',
        deadProbe.summary,
      );
      const deadId = deadProbe.result.records[0]?.probeId ?? null;
      const deadTargetEntries = (await readTargetLog()).filter(
        (entry) => deadId !== null && entry.probe_id === deadId,
      );
      check(
        '死节点不产生目标外连',
        deadTargetEntries.length === 0,
        deadTargetEntries.length,
      );

      record['scenarios'] = {
        ...(record['scenarios'] as Record<string, unknown>),
        policy_loss: {
          directVerify,
          directRelease,
          removeVerify,
          afterRemove: {
            result: afterRemove.ok ? { status: afterRemove.statusCode } : afterRemove,
            targetEntries: afterRemoveEntries.length,
          },
          removeRelease,
          duringProbe: {
            webReloadTriggered,
            webSignalAborted,
            webAbortedObserved,
            result: duringProbe.summary,
          },
          recovery: recovery.summary,
          deadNode: deadProbe.summary,
          deadTargetEntries: deadTargetEntries.length,
        },
      };
    }

    // 场景 7：全部协议转换失败（静态不兼容/转换异常）与静态跳过保持既有状态（离线排序逻辑已单测，这里核对运行输入）。
    {
      const strictTarget = await (async () => {
        try {
          const { validateNodeServerTarget } = await import('../../src/probe/target-guard.ts');
          await validateNodeServerTarget('10.0.0.5');
          return 'allowed';
        } catch (error) {
          const err = error as { kind?: string; reason?: string };
          return `${err.kind ?? 'error'}:${err.reason ?? ''}`;
        }
      })();
      check('默认严格策略拒绝私网节点地址', strictTarget === 'blocked:private', strictTarget);
    }

    // 汇总结论与真值日志统计。
    await sleep(200);
    const targetLog = await readTargetLog();
    const directLeakEntries = targetLog.filter(
      (entry) => entry.peer_ip === APP_IP || entry.peer_ip === '::ffff:' + APP_IP,
    );
    const allRecords: AttributionRecord[] = (
      Object.values(record['scenarios'] as Record<string, unknown>) as unknown[]
    ).flatMap((scenario) => {
      const records: AttributionRecord[] = [];
      const walk = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (const item of value) walk(item);
        } else if (value && typeof value === 'object') {
          const obj = value as Record<string, unknown>;
          if (
            typeof obj['kind'] === 'string' &&
            typeof obj['attribution'] === 'string' &&
            typeof obj['leaseId'] === 'string'
          ) {
            records.push(obj as unknown as AttributionRecord);
            return;
          }
          for (const item of Object.values(obj)) walk(item);
        }
      };
      walk(scenario);
      return records;
    });
    const verifiedRecords = allRecords.filter((item) => item.attribution === 'verified').length;
    const unknownRecords = allRecords.filter((item) => item.attribution === 'unknown').length;
    const failedChecks = checks.filter((item) => !item.ok);
    const allScenarioGroundTruth = (
      Object.values(record['scenarios'] as Record<string, unknown>) as unknown[]
    ).flatMap((scenario) => {
      const checksList: GroundTruthCheck[] = [];
      const walk = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (const item of value) walk(item);
        } else if (value && typeof value === 'object') {
          const obj = value as Record<string, unknown>;
          if (
            typeof obj['kind'] === 'string' &&
            typeof obj['expectedPeerIp'] === 'string' &&
            typeof obj['matched'] === 'boolean' &&
            Array.isArray(obj['entries'])
          ) {
            checksList.push(obj as unknown as GroundTruthCheck);
            return;
          }
          for (const item of Object.values(obj)) walk(item);
        }
      };
      walk(scenario);
      return checksList;
    });
    check(
      '目标真值日志中无来自本容器自身 IP 的直连请求',
      directLeakEntries.length === 0,
      directLeakEntries.slice(0, 5),
    );
    check(
      '所有归属记录中的 probe_id 与目标真值日志匹配',
      allScenarioGroundTruth.every((item) => item.matched),
      allScenarioGroundTruth.filter((item) => !item.matched).slice(0, 5),
    );
    check('所有检查项通过', failedChecks.length === 0, {
      failed: failedChecks.map((item) => item.name),
    });

    const upstreamA = await readUpstreamLog('a');
    const upstreamB = await readUpstreamLog('b');
    record['environment'] = {
      startedAt,
      finishedAt: nowIso(),
      platform: process.platform,
      arch: process.arch,
      osRelease: readOsRelease(),
      uname: os.version(),
      nodeVersion: process.version,
      mihomoVersion: kernelVersion,
      uid: process.getuid?.() ?? null,
      gid: process.getgid?.() ?? null,
      capEff: readStatusField('CapEff'),
      noNewPrivs: readStatusField('NoNewPrivs'),
      seccomp: readStatusField('Seccomp'),
      appIpv4: APP_IP,
      appIpv6: readAppIpv6Addresses(),
      target: `${TARGET_HOST}:${TARGET_PORT}`,
      exits: {
        a: { ipv4: EXIT_A_IPV4, ipv6: EXIT_A_IPV6, baseDelayMs: 80 },
        b: { ipv4: EXIT_B_IPV4, ipv6: EXIT_B_IPV6, baseDelayMs: 220 },
      },
      controllerAddress,
      controllerPort,
      dnsGuardAddress,
      guardDnsPort,
      controlUnauthenticatedStatus: unauthStatus,
      procNetListeners: procNetHeld,
      isolation: isolationReport,
    };
    record['summary'] = {
      checksTotal: checks.length,
      checksPassed: checks.length - failedChecks.length,
      checksFailed: failedChecks.length,
      attributionRecords: allRecords.length,
      verifiedRecords,
      unknownRecords,
      groundTruthChecks: allScenarioGroundTruth.length,
      groundTruthMatched: allScenarioGroundTruth.filter((item) => item.matched).length,
      targetLogEntries: targetLog.length,
      upstreamAEntries: upstreamA.length,
      upstreamBEntries: upstreamB.length,
      directLeakEntries: directLeakEntries.length,
      allPassed: failedChecks.length === 0,
      failedChecks: failedChecks.map((item) => ({ name: item.name, detail: item.detail })),
    };
    await writeFile(path.join(OUT_DIR, 'record.json'), JSON.stringify(record, null, 2), 'utf8');
    await writeFile(path.join(LOG_DIR, 'harness-mihomo.log'), mihomoLogs.join('\n'), 'utf8').catch(() => undefined);
    console.log(`PH11 harness done: ${checks.length - failedChecks.length}/${checks.length} checks passed`);
    if (failedChecks.length > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    const message = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
    console.error(`PH11 harness error: ${message}`);
    record['fatalError'] = error instanceof Error ? { name: error.name, message: error.message } : { message: String(error) };
    record['summary'] = {
      checksTotal: checks.length,
      checksPassed: checks.filter((item) => item.ok).length,
      checksFailed: checks.filter((item) => !item.ok).length,
      fatal: true,
    };
    await writeFile(path.join(OUT_DIR, 'record.json'), JSON.stringify(record, null, 2), 'utf8').catch(() => undefined);
    process.exitCode = 1;
  } finally {
    await isolator.stop().catch(() => undefined);
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
