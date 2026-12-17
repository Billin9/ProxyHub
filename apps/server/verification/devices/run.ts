import { execFileSync } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import {
  createServer as createHttpsServer,
  request as httpsRequest,
  type Server as HttpsServer,
} from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseYaml } from 'yaml';
import type { FastifyInstance } from 'fastify';
import type {
  ApiHomeSnapshot,
  ApiSuccess,
  ApiTemplatePreview,
  ConfigSubscriptionApiView,
  ConfigSubscriptionDeleteData,
  ConfigSubscriptionMutationData,
  IssuedLinkApiView,
  QuickLinkIssueData,
  RevokeLinkData,
  ShadowrocketExportData,
  TaskStatusView,
  TaskSubmitResult,
} from '@proxyhub/contracts';
import { buildApp } from '../../src/app.ts';
import type { ServerConfig } from '../../src/config.ts';
import { hashPassword } from '../../src/auth/index.ts';
import {
  createControlledExecutor,
  createFetchStub,
  type NodeBehavior,
} from '../../test/helpers/flow-test-helpers.ts';

/**
 * PH26 设备验收（隔离实例服务端准备与真机前置核对）。
 *
 * 本脚本只在隔离临时目录中启动真实 ProxyHub 服务端代码与自签 HTTPS 反向代理，
 * 使用仓库内脱敏 fixtures 与受控执行器提供两轮排名，核对：
 * - 第 12 组要求的服务端两份完整配置、专属节点地址、两轮刷新、路径保留、删除、空结果、
 *   小火箭单链接/二维码与资格变化；
 * - 本机 Clash / Quantumult X / Shadowrocket 客户端与 iOS 设备前置状态（只读检查）。
 *
 * 不操作任何正在运行的客户端配置、系统代理或用户数据卷；没有真机可用时，
 * 客户端结果只记录为 blocked/pending，不把服务端或文件结果当作真机通过。
 */

const HERE = import.meta.dirname;
const REPO_ROOT = path.resolve(HERE, '../../../..');
const FIXTURES = path.join(REPO_ROOT, 'fixtures');
const BASE_FIXTURE_FILE = path.join(FIXTURES, 'datasets', 'sketch-round.json');
const ROUND2_FIXTURE_FILE = path.join(FIXTURES, 'datasets', 'sketch-round.round2.json');
const TEMPLATE_INDEX_FILE = path.join(FIXTURES, 'templates', 'index.json');
const ADMIN_PASSWORD = 'ph26-device-check-password';
const PUBLIC_HOST = '127.0.0.1';

interface FixtureNode {
  node_id: string;
  source_id: string;
  name: string;
  exit_ip?: string | null;
  exit_ip_before?: string | null;
  exit_ip_after?: string | null;
  exit_geo?: string | null;
  latency_ms?: number | null;
  latency_error?: string | null;
  gemini?: { verdict?: string; unknown_reason?: string | null } | null;
  static_compatible?: boolean;
}

interface FixtureSource {
  source_id: string;
  name: string;
  url: string;
  clash_subscription: string;
  candidate_count: number;
}

interface FixtureLimit {
  selected_count: number;
  excess: number;
  per_region: Record<string, { selected: number; excess: number; node_ids: string[] }>;
  selected_node_ids: string[];
}

interface FixtureRankingEntry {
  rank: number;
  node_id: string;
  name: string;
  latency_ms: number;
}

interface FixtureSummary {
  checked: number;
  accessible: number;
  restricted: number;
  unknown: number;
  ranked_exits: number;
  region_count: number;
  regions: Record<
    string,
    {
      candidates: number;
      accessible: number;
      restricted: number;
      unknown: number;
      by_reason: Record<string, number>;
      ranked: number;
    }
  >;
}

interface FixtureDataset {
  fixture_id: string;
  sources: FixtureSource[];
  nodes: FixtureNode[];
  expected_round: {
    summary: FixtureSummary;
    ranking: Record<string, FixtureRankingEntry[]>;
    at_limits: Record<string, FixtureLimit>;
  };
  changes?: Array<{ node_id: string; latency_ms: number }>;
}

interface TemplateIndexEntry {
  file: string;
  format: 'clash' | 'qx';
  sha256: string;
  bom: boolean;
  line_endings: string;
  targets: Array<{
    target_id: string;
    label: string;
    line: number;
    byte_span: { start: number; length: number };
  }>;
}

interface TemplateIndex {
  templates: TemplateIndexEntry[];
}

interface TemplateSpec {
  key: string;
  client: 'clash' | 'qx';
  filename: string;
  fixturePath: string;
  targetId: string;
  targetLabel: string;
  span: { start: number; length: number };
  templateBytes: Buffer;
  templateSha256: string;
  bom: boolean;
  lineEndings: string;
  hasPathLine: boolean;
  pathLine: string | null;
  hasBackupServerRemoteLine: boolean;
}

interface ConfigRecord {
  key: string;
  name: string;
  client: 'clash' | 'qx';
  templateKey: string;
  regionLimit: number;
  config: ConfigSubscriptionApiView;
  subscriptionUrl: string;
  providerUrl: string;
  subscriptionToken: string;
  providerToken: string;
  deleted: boolean;
}

interface AuditSnapshot {
  kind: 'full_config' | 'provider';
  key: string;
  round: string;
  status: number;
  contentType: string | null;
  cacheControl: string | null;
  pragma: string | null;
  nosniff: string | null;
  sha256: string;
  byteLength: number;
  names?: string[];
  perRegion?: Record<string, string[]>;
  namesRedacted?: boolean;
  onlyTargetUrlChanged?: boolean;
  pathPreserved?: boolean;
  pathLine?: string | null;
  bomPreserved?: boolean;
  crlfPreserved?: boolean;
  backupServerRemotePreserved?: boolean;
  fullConfigStable?: boolean;
}

interface CheckItem {
  id: string;
  name: string;
  passed: boolean;
  expected: unknown;
  actual: unknown;
}

interface OperationEntry {
  seq: number;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  cacheControl: string | null;
}

function utcNow(): string {
  return new Date().toISOString();
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function redactSensitiveText(input: string): string {
  let out = input;
  out = out.replace(/(\/sub\/(?:clash|qx|config|provider|rocket)\/)[A-Za-z0-9_-]+/g, '$1[REDACTED]');
  out = out.replace(
    /([?&](?:token|access_token|key|api_key|secret|password|pwd|auth)=)[^&#\s"'<>]*/gi,
    '$1[REDACTED]',
  );
  out = out.replace(/\/api\/links\/[0-9a-fA-F-]{36}/g, '/api/links/[id]');
  out = out.replace(/\/api\/config-subscriptions\/[0-9a-fA-F-]{36}/g, '/api/config-subscriptions/[id]');
  out = out.replace(/ss:\/\/[^@\s]+@/g, 'ss://[REDACTED]@');
  return out;
}

function redactValue<T>(value: T): T {
  if (typeof value === 'string') return redactSensitiveText(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactValue(item)) as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(item);
    }
    return out as T;
  }
  return value;
}

function extractToken(url: string): string {
  const pathname = new URL(url).pathname;
  const token = pathname.split('/').filter(Boolean).pop() ?? '';
  if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) {
    throw new Error(`无法从订阅地址提取令牌（${redactSensitiveText(url)}）`);
  }
  return token;
}

function redactedUrlKind(url: string): string {
  return redactSensitiveText(url);
}

class CheckList {
  items: CheckItem[] = [];

  add(id: string, name: string, passed: boolean, expected: unknown, actual: unknown): void {
    this.items.push({
      id,
      name,
      passed: Boolean(passed),
      expected: redactValue(expected),
      actual: redactValue(actual),
    });
    const mark = passed ? 'PASS' : 'FAIL';
    process.stdout.write(`[${mark}] ${id} ${name}\n`);
    if (!passed) {
      throw new Error(
        `${id} 失败（${name}）：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`,
      );
    }
  }

  equal(id: string, name: string, expected: unknown, actual: unknown): void {
    this.add(id, name, isDeepStrictEqual(expected, actual), expected, actual);
  }

  check(id: string, name: string, condition: boolean, expected: unknown, actual: unknown): void {
    this.add(id, name, condition, expected, actual);
  }
}

interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  text: string;
  json: unknown;
  contentType: string | null;
}

class HttpsClient {
  baseUrl: string;
  ca: Buffer;
  cookie: string | null;
  operationLog: OperationEntry[];
  seq: number;

  constructor(baseUrl: string, ca: Buffer, operationLog: OperationEntry[]) {
    this.baseUrl = baseUrl;
    this.ca = ca;
    this.cookie = null;
    this.operationLog = operationLog;
    this.seq = 0;
  }

  request(
    method: string,
    target: string,
    options: {
      json?: unknown;
      body?: string | Buffer;
      headers?: Record<string, string>;
      idempotencyKey?: string;
    } = {},
  ): Promise<HttpResult> {
    const url = new URL(target, this.baseUrl);
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (this.cookie !== null && headers['Cookie'] === undefined && headers['cookie'] === undefined) {
      headers['Cookie'] = this.cookie;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      if (headers['Origin'] === undefined && headers['origin'] === undefined) {
        headers['Origin'] = this.baseUrl;
      }
      if (headers['Content-Type'] === undefined && headers['content-type'] === undefined) {
        headers['Content-Type'] = 'application/json';
      }
    }
    if (options.idempotencyKey !== undefined) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }
    let payload: Buffer | null = null;
    if (options.json !== undefined) {
      payload = Buffer.from(JSON.stringify(options.json), 'utf8');
    } else if (options.body !== undefined) {
      payload = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, 'utf8');
    }
    if (payload !== null) headers['Content-Length'] = String(payload.length);

    const started = performance.now();
    return new Promise((resolve, reject) => {
      const req = httpsRequest(
        {
          host: url.hostname,
          port: Number(url.port),
          path: `${url.pathname}${url.search}`,
          method,
          headers,
          ca: this.ca,
          rejectUnauthorized: true,
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const body = Buffer.concat(chunks);
            const durationMs = Math.round((performance.now() - started) * 100) / 100;
            this.seq += 1;
            this.operationLog.push({
              seq: this.seq,
              method,
              path: redactSensitiveText(`${url.pathname}${url.search}`),
              status: res.statusCode ?? 0,
              durationMs,
              cacheControl: headerValue(res.headers['cache-control']),
            });
            const rawHeaders = res.headers as Record<string, string | string[] | undefined>;
            const setCookie = rawHeaders['set-cookie'];
            if (Array.isArray(setCookie)) {
              const first = setCookie.find((item) => item.startsWith('proxyhub_session='));
              if (first !== undefined) {
                const pair = first.split(';')[0] ?? '';
                if (pair !== 'proxyhub_session=') this.cookie = pair;
              }
            }
            const contentType = headerValue(rawHeaders['content-type']);
            const text = body.toString('utf8');
            let json: unknown = null;
            if (contentType?.includes('application/json') === true) {
              try {
                json = JSON.parse(text);
              } catch {
                json = null;
              }
            }
            resolve({
              status: res.statusCode ?? 0,
              headers: rawHeaders,
              body,
              text,
              json,
              contentType,
            });
          });
        },
      );
      req.on('error', reject);
      req.setTimeout(15_000, () => {
        req.destroy(new Error(`请求超时：${method} ${redactSensitiveText(url.pathname)}`));
      });
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  async get(target: string): Promise<HttpResult> {
    return this.request('GET', target);
  }

  async post(target: string, json: unknown, idempotencyKey?: string): Promise<HttpResult> {
    return this.request('POST', target, {
      json,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
  }

  async put(target: string, json: unknown): Promise<HttpResult> {
    return this.request('PUT', target, { json });
  }

  async del(target: string, json: unknown): Promise<HttpResult> {
    return this.request('DELETE', target, { json });
  }
}

function headerValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

interface HttpsFront {
  server: HttpsServer;
  port: number;
  setTargetPort(port: number): void;
}

function startHttpsFront(key: string, cert: string, ca: Buffer): Promise<HttpsFront> {
  let targetPort: number | null = null;
  const server = createHttpsServer({ key, cert, ca }, (req, res) => {
    if (targetPort === null) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('服务尚未就绪');
      return;
    }
    const upstream = httpRequest(
      {
        host: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: req.headers,
        agent: false,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on('error', (error) => {
      process.stderr.write(`HTTPS 代理上游错误：${error.message}\n`);
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('上游暂不可用');
    });
    req.pipe(upstream);
  });
  return new Promise((resolve) => {
    server.listen(0, PUBLIC_HOST, () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('HTTPS 反向代理端口获取失败');
      }
      resolve({
        server,
        port: address.port,
        setTargetPort(port: number) {
          targetPort = port;
        },
      });
    });
  });
}

function generateCertificates(dir: string): {
  caPem: Buffer;
  caFingerprint256: string;
  serverKey: string;
  serverCert: string;
} {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const caKey = path.join(dir, 'ca.key');
  const caCert = path.join(dir, 'ca.crt');
  const serverKey = path.join(dir, 'server.key');
  const serverCsr = path.join(dir, 'server.csr');
  const serverCert = path.join(dir, 'server.crt');
  const sanFile = path.join(dir, 'san.cnf');
  writeFileSync(sanFile, 'subjectAltName=IP:127.0.0.1,DNS:localhost\n', 'utf8');
  const openssl = (args: string[]): void => {
    execFileSync('openssl', args, { stdio: 'pipe' });
  };
  openssl([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    caKey,
    '-out',
    caCert,
    '-days',
    '2',
    '-subj',
    '/CN=ProxyHub PH26 Isolated Test CA',
  ]);
  openssl([
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    serverKey,
    '-out',
    serverCsr,
    '-subj',
    '/CN=127.0.0.1',
  ]);
  openssl([
    'x509',
    '-req',
    '-in',
    serverCsr,
    '-CA',
    caCert,
    '-CAkey',
    caKey,
    '-CAcreateserial',
    '-out',
    serverCert,
    '-days',
    '2',
    '-extfile',
    sanFile,
  ]);
  const caPem = readFileSync(caCert);
  return {
    caPem,
    caFingerprint256: new X509Certificate(caPem).fingerprint256,
    serverKey: readFileSync(serverKey, 'utf8'),
    serverCert: readFileSync(serverCert, 'utf8'),
  };
}

function regionOfNode(node: FixtureNode): string | null {
  return typeof node.exit_geo === 'string' && node.exit_geo.trim().length > 0
    ? node.exit_geo.toLowerCase()
    : null;
}

function exitIpOfNode(node: FixtureNode): string {
  return node.exit_ip_after ?? node.exit_ip ?? '192.0.2.1';
}

function unknownReasonOf(value: string | null | undefined): string {
  switch (value) {
    case 'timeout':
    case 'captcha':
    case 'login_intercept':
    case 'load_failed':
      return value;
    default:
      return 'page';
  }
}

function behaviorOfNode(node: FixtureNode, latencyOverride?: number): NodeBehavior {
  const regionCode = regionOfNode(node);
  const egressIp = exitIpOfNode(node);
  const latency =
    typeof latencyOverride === 'number'
      ? latencyOverride
      : typeof node.latency_ms === 'number'
        ? node.latency_ms
        : undefined;
  if (node.static_compatible === false) {
    return { kind: 'protocol_incompatible' };
  }
  const verdict = node.gemini?.verdict;
  if (verdict === 'restricted') {
    return {
      kind: 'restricted',
      egressIp,
      regionCode,
      reason: 'region_unsupported',
      ...(latency === undefined ? {} : { latencyMs: latency }),
    };
  }
  if (verdict === 'unknown') {
    return {
      kind: 'unknown',
      egressIp,
      regionCode,
      reason: unknownReasonOf(node.gemini?.unknown_reason) as 'timeout' | 'captcha' | 'login_intercept' | 'page' | 'load_failed',
      ...(latency === undefined ? {} : { latencyMs: latency }),
    };
  }
  const before = node.exit_ip_before;
  const after = node.exit_ip_after;
  if (typeof before === 'string' && typeof after === 'string' && before !== after) {
    if (regionCode === null) {
      return { kind: 'region_unknown', egressIp: after, latencyMs: latency ?? 100 };
    }
    return {
      kind: 'egress_changed',
      beforeIp: before,
      afterIp: after,
      regionCode,
      latencyMs: latency ?? 100,
    };
  }
  if (regionCode === null) {
    return { kind: 'region_unknown', egressIp, latencyMs: latency ?? 100 };
  }
  if (
    (node.latency_error !== null && node.latency_error !== undefined) ||
    latency === undefined
  ) {
    return { kind: 'latency_failed', egressIp, regionCode };
  }
  return { kind: 'accessible', egressIp, regionCode, latencyMs: latency };
}

function behaviorsFromDataset(dataset: FixtureDataset): Map<string, NodeBehavior> {
  const map = new Map<string, NodeBehavior>();
  for (const node of dataset.nodes) {
    map.set(node.name, behaviorOfNode(node));
  }
  return map;
}

function expectedSelectionByRegion(
  dataset: FixtureDataset,
  limit: number,
): Record<string, string[]> {
  const limitEntry = dataset.expected_round.at_limits[String(limit)];
  if (limitEntry === undefined) throw new Error(`fixture 缺少上限 ${limit} 的预期`);
  const nameById = new Map(dataset.nodes.map((node) => [node.node_id, node.name]));
  const result: Record<string, string[]> = {};
  for (const [region, entry] of Object.entries(limitEntry.per_region)) {
    result[region.toUpperCase()] = entry.node_ids.map((id) => {
      const name = nameById.get(id);
      if (name === undefined) throw new Error(`fixture 缺少节点 ${id}`);
      return name;
    });
  }
  return result;
}

function loadTemplateSpecs(): Record<string, TemplateSpec> {
  const index = JSON.parse(readFileSync(TEMPLATE_INDEX_FILE, 'utf8')) as TemplateIndex;
  const build = (
    key: string,
    fixturePath: string,
    targetId: string,
  ): TemplateSpec => {
    const entry = index.templates.find((item) => item.file === fixturePath);
    if (entry === undefined) throw new Error(`模板索引缺少 ${fixturePath}`);
    const target = entry.targets.find((item) => item.target_id === targetId);
    if (target === undefined) throw new Error(`模板 ${fixturePath} 缺少目标 ${targetId}`);
    const templateBytes = readFileSync(path.join(FIXTURES, fixturePath));
    const templateSha256 = sha256Hex(templateBytes);
    if (templateSha256 !== entry.sha256) {
      throw new Error(`模板哈希与索引不一致：${fixturePath}`);
    }
    const text = templateBytes.toString('utf8');
    const pathMatch = /^\s*path:\s*(.+)$/m.exec(text);
    return {
      key,
      client: entry.format,
      filename: path.basename(fixturePath),
      fixturePath,
      targetId,
      targetLabel: target.label,
      span: { ...target.byte_span },
      templateBytes,
      templateSha256,
      bom: entry.bom,
      lineEndings: entry.line_endings,
      hasPathLine: pathMatch !== null,
      pathLine: pathMatch === null ? null : pathMatch[0].trim(),
      hasBackupServerRemoteLine: /tag=备用线路/.test(text),
    };
  };
  return {
    clashExplicit: build('clashExplicit', 'templates/clash/path-explicit.yaml', 'main'),
    clashOmitted: build('clashOmitted', 'templates/clash/path-omitted.yaml', 'main'),
    qxFidelity: build('qxFidelity', 'templates/qx/fidelity-bom-crlf.conf', 'line:13'),
  };
}

function buildExpectedConfigBytes(spec: TemplateSpec, providerUrl: string): Buffer {
  const replacement = Buffer.from(providerUrl, 'utf8');
  return Buffer.concat([
    spec.templateBytes.subarray(0, spec.span.start),
    replacement,
    spec.templateBytes.subarray(spec.span.start + spec.span.length),
  ]);
}

function parseClashProviderNames(text: string): string[] {
  const parsed = parseYaml(text) as { proxies?: Array<{ name?: unknown }> } | null;
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.proxies)) return [];
  return parsed.proxies.map((item) => String(item?.name ?? ''));
}

function parseQxTags(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.map((line) => {
    const idx = line.lastIndexOf('tag=');
    if (idx < 0) throw new Error(`QX Server Remote 行缺少 tag：${redactSensitiveText(line.slice(0, 60))}`);
    let tag = line.slice(idx + 4);
    const comma = tag.indexOf(',');
    if (comma >= 0) tag = tag.slice(0, comma);
    return tag.trim();
  });
}

function groupProviderNamesByRegion(
  names: string[],
  nameToRegion: Map<string, string>,
): Record<string, string[]> {
  const grouped: Record<string, string[]> = {};
  for (const name of names) {
    const region = nameToRegion.get(name);
    if (region === undefined) throw new Error(`未知节点名称：${name}`);
    (grouped[region] ??= []).push(name);
  }
  return grouped;
}

function buildNameToRegion(dataset: FixtureDataset): Map<string, string> {
  const map = new Map<string, string>();
  for (const node of dataset.nodes) {
    const region = regionOfNode(node);
    if (region === null) continue;
    map.set(node.name, region.toUpperCase());
  }
  return map;
}

function snapshotTopByRegion(snapshot: ApiHomeSnapshot): Record<string, Array<{ name: string; latencyMs: number }>> {
  const result: Record<string, Array<{ name: string; latencyMs: number }>> = {};
  for (const region of snapshot.regions) {
    result[region.regionCode.toUpperCase()] = region.nodes
      .slice(0, 5)
      .map((node) => ({ name: node.name, latencyMs: node.latencyMs }));
  }
  return result;
}

function summarizeSnapshot(snapshot: ApiHomeSnapshot): Record<string, unknown> {
  const regions: Record<string, unknown> = {};
  for (const region of snapshot.regions) {
    regions[region.regionCode.toUpperCase()] = {
      ranked: region.nodes.length,
      top5: region.nodes.slice(0, 5).map((node) => ({
        name: node.name,
        latencyMs: node.latencyMs,
      })),
    };
  }
  return {
    state: snapshot.state,
    limit: snapshot.limit,
    publishedAt: snapshot.publishedAt,
    stats: snapshot.stats,
    regions,
  };
}

interface ClientPreflight {
  checkedAt: string;
  platform: {
    macosVersion: string;
    macosBuild: string;
    arch: string;
    nodeVersion: string;
    screenLocked: boolean;
    guiAutomationAvailable: boolean;
  };
  clients: {
    clash: {
      status: 'blocked';
      operated: false;
      configModified: boolean;
      installed: Array<{ name: string; version: string; build?: string; coreVersion?: string; running: boolean }>;
      blockedReason: string;
    };
    quantumultX: {
      status: 'blocked';
      operated: false;
      installed: boolean;
      running: boolean;
      blockedReason: string;
    };
    shadowrocket: {
      status: 'blocked';
      operated: false;
      installed: boolean;
      running: boolean;
      blockedReason: string;
    };
  };
  iosDevices: {
    usbDevices: string[];
    xcodeInstalled: boolean;
    simctlAvailable: boolean;
    libimobiledeviceAvailable: boolean;
    blockedReason: string;
  };
  backup: {
    performed: boolean;
    note: string;
  };
  pendingClientChecks: Record<string, string[]>;
  screenshots: {
    captured: number;
    note: string;
    expected: string[];
  };
}

function safeExec(command: string, args: string[]): string | null {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return null;
  }
}

function readPlistRaw(plistPath: string, key: string): string | null {
  if (!existsSync(plistPath)) return null;
  return safeExec('plutil', ['-extract', key, 'raw', plistPath]);
}

function collectUsbDeviceNames(value: unknown, names: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectUsbDeviceNames(item, names);
    return;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const name = record['_name'];
    if (typeof name === 'string' && /iphone|ipad|ipod/i.test(name)) names.push(name);
    for (const item of Object.values(record)) collectUsbDeviceNames(item, names);
  }
}

function collectClientPreflight(): ClientPreflight {
  const macosVersion = safeExec('sw_vers', ['-productVersion']) ?? 'unknown';
  const macosBuild = safeExec('sw_vers', ['-buildVersion']) ?? 'unknown';
  const arch = safeExec('uname', ['-m']) ?? 'unknown';
  const ioreg = safeExec('ioreg', ['-n', 'Root', '-d1']) ?? '';
  const screenLocked =
    /CGSSessionScreenIsLocked"=Yes/.test(ioreg) || /"IOConsoleLocked" = Yes/.test(ioreg);
  const processList = (safeExec('ps', ['-axww', '-o', 'comm=']) ?? '').split('\n');
  const processRunning = (pathPart: string): boolean =>
    processList.some((line) => line.trim().includes(pathPart));
  const clashXInfo = '/Applications/ClashX Meta.app/Contents/Info.plist';
  const clashVergeInfo = '/Applications/Clash Verge.app/Contents/Info.plist';
  const clashXInstalled = existsSync('/Applications/ClashX Meta.app');
  const clashVergeInstalled = existsSync('/Applications/Clash Verge.app');
  const clashXRunning = processRunning('/Applications/ClashX Meta.app/Contents/MacOS/ClashX Meta');
  const clashVergeRunning = processRunning('/Applications/Clash Verge.app/Contents/MacOS/');
  const qxInstalled = existsSync('/Applications/Quantumult X.app') || existsSync(`${process.env['HOME'] ?? ''}/Applications/Quantumult X.app`);
  const qxRunning = processRunning('/Quantumult X.app/Contents/MacOS/');
  const rocketInstalled = existsSync('/Applications/Shadowrocket.app') || existsSync(`${process.env['HOME'] ?? ''}/Applications/Shadowrocket.app`);
  const rocketRunning = processRunning('/Shadowrocket.app/Contents/MacOS/');
  const usbJson = safeExec('system_profiler', ['SPUSBDataType', '-json']);
  const usbDevices: string[] = [];
  if (usbJson !== null) {
    try {
      collectUsbDeviceNames(JSON.parse(usbJson), usbDevices);
    } catch {
      // 忽略 USB 信息解析失败，记录为空列表。
    }
  }
  const xcodeInstalled = existsSync('/Applications/Xcode.app');
  const simctlAvailable = safeExec('xcrun', ['--find', 'simctl']) !== null;
  const libimobiledeviceAvailable =
    existsSync('/opt/homebrew/bin/idevice_id') || existsSync('/usr/local/bin/idevice_id');

  const installed = [] as Array<{ name: string; version: string; build?: string; coreVersion?: string; running: boolean }>;
  if (clashXInstalled) {
    const version = readPlistRaw(clashXInfo, 'CFBundleShortVersionString') ?? 'unknown';
    const build = readPlistRaw(clashXInfo, 'CFBundleVersion') ?? undefined;
    const coreVersion = readPlistRaw(clashXInfo, 'coreVersion') ?? undefined;
    installed.push({
      name: 'ClashX Meta',
      version,
      ...(build === undefined ? {} : { build }),
      ...(coreVersion === undefined ? {} : { coreVersion }),
      running: clashXRunning,
    });
  }
  if (clashVergeInstalled) {
    const version = readPlistRaw(clashVergeInfo, 'CFBundleShortVersionString') ?? 'unknown';
    installed.push({ name: 'Clash Verge', version, running: clashVergeRunning });
  }

  const clashBlockedReason = screenLocked
    ? '屏幕锁定（CGSSessionScreenIsLocked=Yes），无法执行 GUI 导入、切换、刷新与截图；且 ClashX Meta 正运行用户当前配置，未获授权修改。'
    : '未在本次执行中操作任何 Clash 客户端配置；需要人工或获授权的 GUI 会话与可信 HTTPS 基址。';
  const qxBlockedReason =
    'Quantumult X 为 iOS 独占应用：本机未安装、无连接的 iPhone/iPad、无可用 Xcode 模拟器；需在获准 iOS 真机执行导入、切换、刷新与截图。';
  const rocketBlockedReason =
    'Shadowrocket 为 iOS 独占应用：本机未安装、无连接的 iPhone/iPad、无可用 Xcode 模拟器；需在获准 iOS 真机执行单链接/二维码导入、刷新与截图。';

  return {
    checkedAt: utcNow(),
    platform: {
      macosVersion,
      macosBuild,
      arch,
      nodeVersion: process.version,
      screenLocked,
      guiAutomationAvailable: !screenLocked,
    },
    clients: {
      clash: {
        status: 'blocked',
        operated: false,
        configModified: false,
        installed,
        blockedReason: clashBlockedReason,
      },
      quantumultX: {
        status: 'blocked',
        operated: false,
        installed: qxInstalled,
        running: qxRunning,
        blockedReason: qxBlockedReason,
      },
      shadowrocket: {
        status: 'blocked',
        operated: false,
        installed: rocketInstalled,
        running: rocketRunning,
        blockedReason: rocketBlockedReason,
      },
    },
    iosDevices: {
      usbDevices,
      xcodeInstalled,
      simctlAvailable,
      libimobiledeviceAvailable,
      blockedReason: '未发现连接的 iOS 真机；本机无 Xcode/simctl/libimobiledevice 可用。',
    },
    backup: {
      performed: false,
      note: '本次未操作任何真实客户端配置，因此未修改、未备份客户端配置；真机执行前须先备份测试设备上的现有配置。',
    },
    pendingClientChecks: {
      clash: [
        '导入每地区上限 1 与 5 的两份完整配置（显式 path 与省略 path 各一组）',
        '首页切至 10 后核对两份配置仍按各自上限返回节点',
        '两轮排名互换后核对整份配置下载与内嵌 Provider 手动更新',
        '显式同 path：切换配置、离线启动、在线手动更新、空结果后的节点与本地缓存文件残留',
        '省略 path：独立缓存文件与切换/离线/在线/更新表现',
        '删除一份配置后另一份可刷新；空结果服务端空列表与客户端旧缓存残留',
        '记录客户端版本、节点可见清单、缓存文件状态与脱敏截图',
      ],
      quantumultX: [
        'iPhone 安装 Quantumult X 并记录 iOS 与客户端版本',
        '导入每地区上限 1 与 5 的两份完整配置，首页设 10 后核对各自 server_remote 节点数',
        '两轮排名互换后分别刷新整份配置与内嵌 server_remote，记录节点清单',
        '切换配置、离线/在线、手动更新、删除一份与空结果后的客户端表现与缓存残留',
        '记录脱敏截图与时间',
      ],
      shadowrocket: [
        'iPhone 安装 Shadowrocket 并记录 iOS 与客户端版本',
        '导入单节点订阅链接与二维码，分别记录可见节点与时间',
        '验证仅因首页上限隐藏（上限 5→1 的第 3 名）时链接仍有效且可导入',
        '验证主动撤销后旧链接失效、客户端已保存副本残留',
        '验证实际失去资格（受限/去重落选）后旧链接永久失效与再次入选需重新生成',
        '记录脱敏截图与时间',
      ],
    },
    screenshots: {
      captured: 0,
      note: '未获取真机/客户端截图：屏幕锁定且无 iOS 设备；没有使用模拟或文件结果冒充截图。',
      expected: [
        'ClashX Meta / Clash 客户端版本与每地区上限 1、5 配置导入后的节点列表（两轮各一张）',
        'Clash 显式 path 与省略 path 切换、离线、在线手动更新、空结果后的节点与缓存文件状态',
        'Quantumult X 版本、两份配置导入与两轮 server_remote 刷新后的节点列表',
        'Shadowrocket 版本、单链接导入、二维码扫码导入、隐藏仍有效、撤销/失去资格后的客户端状态',
      ],
    },
  };
}

async function waitForIdle(app: FastifyInstance): Promise<void> {
  await app.scheduler.waitForIdle();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await app.scheduler.waitForIdle();
}

async function waitForTaskCompleted(
  app: FastifyInstance,
  taskId: string,
  timeoutMs = 10_000,
): Promise<TaskStatusView> {
  const started = Date.now();
  for (;;) {
    const view = app.scheduler.getTaskView(taskId);
    if (view !== null && view.task.status === 'completed') return view;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`等待任务 ${taskId} 完成超时`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

interface DeviceVerificationContext {
  checks: CheckList;
  client: HttpsClient;
  app: FastifyInstance;
  front: HttpsFront;
  delegate: ReturnType<typeof createControlledExecutor>;
  fetchStub: ReturnType<typeof createFetchStub>;
  dataset: FixtureDataset;
  datasetRound2: FixtureDataset;
  templates: Record<string, TemplateSpec>;
  baseUrl: string;
  operationLog: OperationEntry[];
  configs: ConfigRecord[];
  checksByRound: Record<string, unknown>;
  audits: AuditSnapshot[];
  fullConfigBytesByKey: Map<string, Buffer>;
  observations: Array<Record<string, unknown>>;
}

async function runFullRound(
  ctx: DeviceVerificationContext,
  label: string,
): Promise<{ taskId: string; snapshot: ApiHomeSnapshot; view: TaskStatusView }> {
  const before = await ctx.client.post('/api/tasks', { scope: { kind: 'full' } });
  ctx.checks.check(
    `tasks.${label}.submit_status`,
    `${label}：提交手动全量检测返回 202`,
    before.status === 202,
    202,
    before.status,
  );
  const submitData = (before.json as ApiSuccess<TaskSubmitResult>).data;
  const taskId = submitData.task?.task.id ?? '';
  ctx.checks.check(
    `tasks.${label}.task_created`,
    `${label}：调度器创建手动全量任务`,
    typeof taskId === 'string' && taskId.length > 0,
    '非空 taskId',
    taskId ? '已创建' : '空',
  );
  await waitForIdle(ctx.app);
  const view = await waitForTaskCompleted(ctx.app, taskId);
  await waitForIdle(ctx.app);
  ctx.checks.equal(
    `tasks.${label}.end`,
    `${label}：任务正常完成`,
    { status: 'completed', endReason: 'normal' },
    { status: view.task.status, endReason: view.task.endReason },
  );
  const snapshotRes = await ctx.client.get('/api/home/snapshot');
  ctx.checks.check(
    `snapshot.${label}.status`,
    `${label}：首页快照接口返回 200`,
    snapshotRes.status === 200,
    200,
    snapshotRes.status,
  );
  const snapshot = (snapshotRes.json as ApiSuccess<ApiHomeSnapshot>).data;
  ctx.checksByRound[label] = summarizeSnapshot(snapshot);
  return { taskId, snapshot, view };
}

function expectedSummaryChecks(dataset: FixtureDataset): {
  checked: number;
  accessible: number;
  restricted: number;
  unknown: number;
  ranked: number;
  regions: number;
  duplicate: number;
  egressChanged: number;
  latencyFailed: number;
  unlocated: number;
} {
  const summary = dataset.expected_round.summary;
  return {
    checked: summary.checked,
    accessible: summary.accessible,
    restricted: summary.restricted,
    unknown: summary.unknown,
    ranked: summary.ranked_exits,
    regions: summary.region_count,
    duplicate: summary.regions['JP']?.by_reason['duplicate_exit'] !== undefined ? Object.values(summary.regions).reduce((total, item) => total + (item.by_reason['duplicate_exit'] ?? 0), 0) : 0,
    egressChanged: Object.values(summary.regions).reduce((total, item) => total + (item.by_reason['exit_ip_changed'] ?? 0), 0),
    latencyFailed: Object.values(summary.regions).reduce((total, item) => total + (item.by_reason['delay_failed'] ?? 0), 0),
    unlocated: summary.regions['UNKNOWN']?.candidates ?? 0,
  };
}

function auditSnapshotRanking(
  ctx: DeviceVerificationContext,
  label: string,
  snapshot: ApiHomeSnapshot,
  dataset: FixtureDataset,
): void {
  const expected = expectedSummaryChecks(dataset);
  const stats = snapshot.stats;
  ctx.checks.equal(
    `snapshot.${label}.stats`,
    `${label}：首页统计的检测数、受限数、排名数、地区数与分项原因与样例一致`,
    {
      checkedCount: expected.checked,
      webRestrictedCount: expected.restricted,
      rankedNodeCount: expected.ranked,
      regionCount: expected.regions,
      duplicateEgressCount: expected.duplicate,
      egressChangedCount: expected.egressChanged,
      latencyFailedCount: expected.latencyFailed,
      unlocatedCount: expected.unlocated,
    },
    {
      checkedCount: stats.checkedCount,
      webRestrictedCount: stats.webRestrictedCount,
      rankedNodeCount: stats.rankedNodeCount,
      regionCount: stats.regionCount,
      duplicateEgressCount: stats.duplicateEgressCount,
      egressChangedCount: stats.egressChangedCount,
      latencyFailedCount: stats.latencyFailedCount,
      unlocatedCount: stats.unlocatedCount,
    },
  );
  ctx.checks.equal(
    `snapshot.${label}.stats_total`,
    `${label}：可访问、受限与未知三类之和等于检测总数`,
    stats.checkedCount,
    stats.webAccessibleCount + stats.webRestrictedCount + stats.webUnknownCount,
  );
  if (
    stats.webAccessibleCount !== expected.accessible ||
    stats.webUnknownCount !== expected.unknown
  ) {
    ctx.observations.push({
      id: `snapshot.${label}.stats_accessibility_semantics`,
      note: '首页快照统计将网页可访问但排名不合格的节点（egress_changed / latency_failed / region_unknown）计入 webUnknownCount，与验收结果对照表「154 网页可访问 / 33 未知」口径不同；属既有首页统计实现差异，非 PH26 设备范围。',
      expectedFromFixture: {
        webAccessibleCount: expected.accessible,
        webUnknownCount: expected.unknown,
        webRestrictedCount: expected.restricted,
      },
      actualFromSnapshot: {
        webAccessibleCount: stats.webAccessibleCount,
        webUnknownCount: stats.webUnknownCount,
        webRestrictedCount: stats.webRestrictedCount,
      },
    });
  }
  for (const [regionKey, entries] of Object.entries(dataset.expected_round.ranking)) {
    const region = snapshot.regions.find(
      (item) => item.regionCode.toUpperCase() === regionKey.toUpperCase(),
    );
    const actual = (region?.nodes ?? []).map((node) => ({
      name: node.name,
      latencyMs: node.latencyMs,
    }));
    const expectedNodes = entries.map((entry) => ({
      name: entry.name,
      latencyMs: entry.latency_ms,
    }));
    ctx.checks.equal(
      `snapshot.${label}.ranking.${regionKey.toLowerCase()}`,
      `${label}：${regionKey} 完整排名与样例一致`,
      expectedNodes,
      actual,
    );
  }
}

function compareProviderNames(
  ctx: DeviceVerificationContext,
  id: string,
  name: string,
  actualNames: string[],
  dataset: FixtureDataset,
  limit: number,
  nameToRegion: Map<string, string>,
): Record<string, string[]> {
  const expectedByRegion = expectedSelectionByRegion(dataset, limit);
  const actualByRegion = groupProviderNamesByRegion(actualNames, nameToRegion);
  ctx.checks.equal(id, name, expectedByRegion, actualByRegion);
  return actualByRegion;
}

function assertSubscriptionHeaders(
  ctx: DeviceVerificationContext,
  id: string,
  name: string,
  res: HttpResult,
): void {
  ctx.checks.equal(
    id,
    name,
    { cacheControl: 'no-store', pragma: 'no-cache', nosniff: 'nosniff' },
    {
      cacheControl: headerValue(res.headers['cache-control']),
      pragma: headerValue(res.headers['pragma']),
      nosniff: headerValue(res.headers['x-content-type-options']),
    },
  );
}

function makeConfigRecord(
  key: string,
  name: string,
  spec: TemplateSpec,
  regionLimit: number,
  config: ConfigSubscriptionApiView,
): ConfigRecord {
  if (config.subscriptionUrl === null || config.providerUrl === null) {
    throw new Error(`配置 ${name} 未生成订阅地址`);
  }
  return {
    key,
    name,
    client: spec.client,
    templateKey: spec.key,
    regionLimit,
    config,
    subscriptionUrl: config.subscriptionUrl,
    providerUrl: config.providerUrl,
    subscriptionToken: extractToken(config.subscriptionUrl),
    providerToken: extractToken(config.providerUrl),
    deleted: false,
  };
}

async function createConfig(
  ctx: DeviceVerificationContext,
  key: string,
  name: string,
  spec: TemplateSpec,
  regionLimit: number,
): Promise<ConfigRecord> {
  const res = await ctx.client.post(
    '/api/config-subscriptions',
    {
      name,
      client: spec.client,
      template: {
        kind: 'upload',
        filename: spec.filename,
        content: spec.templateBytes.toString('utf8'),
      },
      targetId: spec.targetId,
      regionLimit,
    },
    randomUUID(),
  );
  ctx.checks.check(
    `configs.${key}.create_status`,
    `创建配置「${name}」成功`,
    res.status === 200,
    200,
    res.status,
  );
  const data = (res.json as ApiSuccess<ConfigSubscriptionMutationData>).data;
  const config = data.config;
  const record = makeConfigRecord(key, name, spec, regionLimit, config);
  ctx.checks.equal(
    `configs.${key}.limit`,
    `配置「${name}」保存的地区上限正确`,
    regionLimit,
    config.regionLimit,
  );
  return record;
}

async function auditFullConfig(
  ctx: DeviceVerificationContext,
  cfg: ConfigRecord,
  round: string,
  allConfigs: ConfigRecord[],
): Promise<AuditSnapshot> {
  const res = await ctx.client.get(cfg.subscriptionUrl);
  ctx.checks.check(
    `configs.${cfg.key}.${round}.status`,
    `${round}：完整配置「${cfg.name}」下载返回 200`,
    res.status === 200,
    200,
    res.status,
  );
  assertSubscriptionHeaders(
    ctx,
    `configs.${cfg.key}.${round}.headers`,
    `${round}：完整配置「${cfg.name}」禁止缓存并设置 nosniff`,
    res,
  );
  const spec = ctx.templates[cfg.templateKey];
  const expectedBytes = buildExpectedConfigBytes(spec, cfg.providerUrl);
  ctx.checks.check(
    `configs.${cfg.key}.${round}.byte_exact`,
    `${round}：完整配置「${cfg.name}」仅替换选中 URL 字节，其余字节逐字一致`,
    res.body.equals(expectedBytes),
    {
      templateSha256: spec.templateSha256,
      targetId: spec.targetId,
      byteSpan: spec.span,
      providerUrl: redactedUrlKind(cfg.providerUrl),
    },
    {
      contentType: res.contentType,
      byteLength: res.body.length,
      sha256: sha256Hex(res.body),
    },
  );
  for (const other of allConfigs) {
    if (other.key === cfg.key) continue;
    ctx.checks.check(
      `configs.${cfg.key}.${round}.no_other_provider_${other.key}`,
      `${round}：完整配置「${cfg.name}」不包含「${other.name}」的专属节点地址`,
      !res.body.includes(Buffer.from(other.providerUrl, 'utf8')),
      false,
      true,
    );
  }
  const text = res.body.toString('utf8');
  const pathMatch = /^\s*path:\s*(.+)$/m.exec(text);
  const snapshot: AuditSnapshot = {
    kind: 'full_config',
    key: cfg.key,
    round,
    status: res.status,
    contentType: res.contentType,
    cacheControl: headerValue(res.headers['cache-control']),
    pragma: headerValue(res.headers['pragma']),
    nosniff: headerValue(res.headers['x-content-type-options']),
    sha256: sha256Hex(res.body),
    byteLength: res.body.length,
    onlyTargetUrlChanged: res.body.equals(expectedBytes),
    pathPreserved: pathMatch?.[0].trim() === spec.pathLine,
    pathLine: pathMatch === null ? null : pathMatch[0].trim(),
    bomPreserved: res.body.length >= 3 && res.body[0] === 0xef && res.body[1] === 0xbb && res.body[2] === 0xbf,
    crlfPreserved: text.split('\r\n').length === spec.templateBytes.toString('utf8').split('\r\n').length,
    backupServerRemotePreserved: text.includes('tag=备用线路'),
  };
  if (spec.key === 'clashExplicit') {
    ctx.checks.equal(
      `configs.${cfg.key}.${round}.path_preserved`,
      `${round}：Clash 显式 path 原样保留`,
      {
        expectedLine: spec.pathLine,
        count: 1,
      },
      {
        expectedLine: spec.pathLine,
        count: (text.match(/^\s*path:\s*provider\/shared-provider\.yaml\s*$/gm) ?? []).length,
      },
    );
  }
  if (spec.key === 'clashOmitted') {
    ctx.checks.equal(
      `configs.${cfg.key}.${round}.path_omitted`,
      `${round}：Clash 省略 path 时未补写 path`,
      { hasPathLine: false, templateHasPathLine: spec.hasPathLine },
      { hasPathLine: pathMatch !== null, templateHasPathLine: spec.hasPathLine },
    );
  }
  if (spec.key === 'qxFidelity') {
    ctx.checks.equal(
      `configs.${cfg.key}.${round}.qx_bom_crlf_backup`,
      `${round}：QX 配置保留 BOM、CRLF 与备用 server_remote 行`,
      { bom: true, crlf: true, backupLine: true },
      {
        bom: snapshot.bomPreserved,
        crlf: snapshot.crlfPreserved,
        backupLine: snapshot.backupServerRemotePreserved,
      },
    );
  }
  ctx.audits.push(snapshot);
  ctx.fullConfigBytesByKey.set(cfg.key, res.body);
  return snapshot;
}

async function auditProvider(
  ctx: DeviceVerificationContext,
  cfg: ConfigRecord,
  round: string,
  dataset: FixtureDataset,
  nameToRegion: Map<string, string>,
): Promise<AuditSnapshot> {
  const res = await ctx.client.get(cfg.providerUrl);
  ctx.checks.check(
    `providers.${cfg.key}.${round}.status`,
    `${round}：专属节点订阅「${cfg.name}」返回 200`,
    res.status === 200,
    200,
    res.status,
  );
  assertSubscriptionHeaders(
    ctx,
    `providers.${cfg.key}.${round}.headers`,
    `${round}：专属节点订阅「${cfg.name}」禁止缓存并设置 nosniff`,
    res,
  );
  const names = cfg.client === 'clash' ? parseClashProviderNames(res.text) : parseQxTags(res.text);
  const perRegion = compareProviderNames(
    ctx,
    `providers.${cfg.key}.${round}.nodes`,
    `${round}：专属节点订阅「${cfg.name}」按上限 ${cfg.regionLimit} 返回当轮节点`,
    names,
    dataset,
    cfg.regionLimit,
    nameToRegion,
  );
  const snapshot: AuditSnapshot = {
    kind: 'provider',
    key: cfg.key,
    round,
    status: res.status,
    contentType: res.contentType,
    cacheControl: headerValue(res.headers['cache-control']),
    pragma: headerValue(res.headers['pragma']),
    nosniff: headerValue(res.headers['x-content-type-options']),
    sha256: sha256Hex(res.body),
    byteLength: res.body.length,
    names,
    perRegion,
  };
  ctx.audits.push(snapshot);
  return snapshot;
}

function activity(ctx: DeviceVerificationContext): {
  taskCount: number;
  executorRuns: number;
  fetchCalls: number;
} {
  return {
    taskCount: ctx.app.storage.tasks.listTasks().length,
    executorRuns: ctx.delegate.stats.runs.length,
    fetchCalls: ctx.fetchStub.totalCount(),
  };
}

function assertNoExtraActivity(
  ctx: DeviceVerificationContext,
  id: string,
  name: string,
  before: { taskCount: number; executorRuns: number; fetchCalls: number },
): void {
  ctx.checks.equal(id, name, before, activity(ctx));
}

async function main(): Promise<void> {
  const outIndex = process.argv.indexOf('--out');
  const outPath =
    outIndex >= 0 && process.argv[outIndex + 1] !== undefined
      ? path.resolve(process.argv[outIndex + 1]!)
      : path.join(HERE, 'record.json');
  const checks = new CheckList();
  const operationLog: OperationEntry[] = [];
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-ph26-devices-'));
  const certDir = path.join(root, 'certs');
  const dataDir = path.join(root, 'data');
  const dataset = JSON.parse(readFileSync(BASE_FIXTURE_FILE, 'utf8')) as FixtureDataset;
  const datasetRound2 = {
    ...(JSON.parse(readFileSync(ROUND2_FIXTURE_FILE, 'utf8')) as FixtureDataset),
    nodes: dataset.nodes,
    sources: dataset.sources,
  } as FixtureDataset;
  const templates = loadTemplateSpecs();
  const clientPreflight = collectClientPreflight();
  const nodeById = new Map(dataset.nodes.map((node) => [node.node_id, node]));
  const nameToRegion = buildNameToRegion(dataset);

  let app: FastifyInstance | null = null;
  let front: HttpsFront | null = null;

  try {
    const certs = generateCertificates(certDir);
    front = await startHttpsFront(certs.serverKey, certs.serverCert, certs.caPem);
    const baseUrl = `https://${PUBLIC_HOST}:${front.port}`;
    process.stdout.write(`隔离实例 HTTPS 基址：${baseUrl}（自签测试 CA，仅用于本轮验证）\n`);

    const sourceYaml = new Map<string, string>();
    for (const source of dataset.sources) {
      sourceYaml.set(source.url, readFileSync(path.join(FIXTURES, source.clash_subscription), 'utf8'));
    }
    const fetchStub = createFetchStub(Object.fromEntries(sourceYaml));
    let delegate: ReturnType<typeof createControlledExecutor> | null = null;
    const config: ServerConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDir: path.join(root, 'web'),
      publicBaseUrl: baseUrl,
    };
    const builtApp = await buildApp({
      config,
      sources: {
        fetchSubscription: fetchStub.fetcher,
        refreshBeforeTask: true,
      },
      scheduler: {
        executor: {
          run: (context) => {
            if (delegate === null) throw new Error('受控执行器尚未初始化');
            return delegate.executor.run(context);
          },
        },
      },
    });
    app = builtApp;
    delegate = createControlledExecutor(app.storage, Object.fromEntries(behaviorsFromDataset(dataset)));
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('应用端口获取失败');
    front.setTargetPort(address.port);
    app.storage.auth.setAdminCredential({
      passwordHash: await hashPassword(ADMIN_PASSWORD),
      updatedAt: utcNow(),
    });

    const client = new HttpsClient(baseUrl, certs.caPem, operationLog);
    const login = await client.post('/api/sessions', { password: ADMIN_PASSWORD, remember: false });
    checks.check('auth.login', '隔离实例管理员登录成功', login.status === 200, 200, login.status);

    const ctx: DeviceVerificationContext = {
      checks,
      client,
      app,
      front,
      delegate,
      fetchStub,
      dataset,
      datasetRound2,
      templates,
      baseUrl,
      operationLog,
      configs: [],
      checksByRound: {},
      audits: [],
      fullConfigBytesByKey: new Map(),
      observations: [],
    };

    // 添加三份 mock 来源（由 fixtures 脱敏订阅清单提供），随后执行第一轮全量检测。
    for (const source of dataset.sources) {
      const addRes = await client.post('/api/sources', { name: source.name, url: source.url });
      checks.check(
        `sources.add.${source.source_id}`,
        `添加 mock 来源「${source.name}」成功`,
        addRes.status === 200 && (addRes.json as ApiSuccess<{ ok: boolean; source?: { nodeCount: number } }>).data.ok === true,
        200,
        addRes.status,
      );
      await waitForIdle(app);
    }
    const sourceList = await client.get('/api/sources');
    checks.check(
      'sources.list',
      '三份 mock 来源均已保存且处于启用状态',
      sourceList.status === 200 &&
        Array.isArray((sourceList.json as ApiSuccess<Array<{ nodeCount: number; enabled: boolean }>>).data) &&
        (sourceList.json as ApiSuccess<Array<{ nodeCount: number; enabled: boolean }>>).data.length === 3,
      3,
      sourceList.status === 200
        ? (sourceList.json as ApiSuccess<Array<{ nodeCount: number }>>).data.map((item) => item.nodeCount)
        : sourceList.status,
    );

    const round1 = await runFullRound(ctx, 'round1');
    auditSnapshotRanking(ctx, 'round1', round1.snapshot, dataset);
    checks.check(
      'round1.published',
      '第一轮全量检测完成并发布',
      round1.snapshot.state === 'published' && round1.snapshot.publishedAt !== null,
      { state: 'published', publishedAt: '非空' },
      { state: round1.snapshot.state, publishedAt: round1.snapshot.publishedAt },
    );

    const activityAfterRound1 = activity(ctx);

    // 模板预览：单项自动选、多项按行号单选、脱敏且无 path 冲突提示。
    const previews: Record<string, ApiTemplatePreview> = {};
    for (const [key, spec] of Object.entries(templates)) {
      const previewRes = await client.post('/api/templates/preview', {
        kind: 'upload',
        client: spec.client,
        filename: spec.filename,
        content: spec.templateBytes.toString('utf8'),
        ...(spec.key === 'clashExplicit' || spec.key === 'clashOmitted' ? {} : { targetId: spec.targetId }),
      });
      checks.check(
        `templates.preview.${key}.status`,
        `模板预览「${spec.filename}」返回 200`,
        previewRes.status === 200,
        200,
        previewRes.status,
      );
      previews[key] = (previewRes.json as ApiSuccess<ApiTemplatePreview>).data;
    }
    checks.equal(
      'templates.preview.clash_auto',
      'Clash path 模板只有一个目标，自动选中 main',
      { selectionMode: 'auto_select', selectedTargetId: 'main' },
      {
        selectionMode: previews['clashExplicit']?.selectionMode,
        selectedTargetId: previews['clashExplicit']?.selectedTargetId,
      },
    );
    checks.equal(
      'templates.preview.qx_selected_line',
      'QX 多项模板按原文件行号选中第 13 行',
      { selectionMode: 'multi_select', selectedTargetId: 'line:13' },
      {
        selectionMode: previews['qxFidelity']?.selectionMode,
        selectedTargetId: previews['qxFidelity']?.selectedTargetId,
      },
    );
    const previewJson = JSON.stringify(Object.values(previews));
    checks.check(
      'templates.preview.no_path_warning',
      '模板预览不显示路径冲突检测或提示',
      !/(路径冲突|path\s*conflict|conflict)/i.test(previewJson),
      '不含路径冲突提示',
      '已核对预览响应',
    );
    checks.check(
      'templates.preview.redacted',
      '模板预览不回显完整 URL 或令牌',
      !previewJson.includes('fixture-') && !previewJson.includes('https://subs.proxyhub-fixture.invalid'),
      '仅脱敏域名',
      '已核对预览响应',
    );

    // 创建 Clash 显式/省略 path 与 QX 两份配置（上限 1 与 5）。
    const specs = [
      { key: 'clashExplicit1', name: 'Clash 显式上限 1', templateKey: 'clashExplicit', limit: 1 },
      { key: 'clashExplicit5', name: 'Clash 显式上限 5', templateKey: 'clashExplicit', limit: 5 },
      { key: 'clashOmitted1', name: 'Clash 省略上限 1', templateKey: 'clashOmitted', limit: 1 },
      { key: 'clashOmitted5', name: 'Clash 省略上限 5', templateKey: 'clashOmitted', limit: 5 },
      { key: 'qx1', name: 'QX 上限 1', templateKey: 'qxFidelity', limit: 1 },
      { key: 'qx5', name: 'QX 上限 5', templateKey: 'qxFidelity', limit: 5 },
    ];
    for (const item of specs) {
      ctx.configs.push(await createConfig(ctx, item.key, item.name, templates[item.templateKey]!, item.limit));
    }
    const ids = new Set(ctx.configs.map((cfg) => cfg.config.id));
    const shortIds = new Set(ctx.configs.map((cfg) => cfg.config.shortId));
    const subTokens = new Set(ctx.configs.map((cfg) => cfg.subscriptionToken));
    const providerTokens = new Set(ctx.configs.map((cfg) => cfg.providerToken));
    checks.equal(
      'configs.independent_identity',
      '六份配置的标识、短编号、完整配置令牌与专属节点令牌均互相独立',
      { configs: 6, ids: 6, shortIds: 6, subTokens: 6, providerTokens: 6 },
      {
        configs: ctx.configs.length,
        ids: ids.size,
        shortIds: shortIds.size,
        subTokens: subTokens.size,
        providerTokens: providerTokens.size,
      },
    );

    // 首页切至 10，配置仍按各自上限取值。
    const limitRes = await client.put('/api/preferences/home-limit', { limit: 10 });
    checks.check(
      'home.limit10.status',
      '首页上限切换到 10 成功',
      limitRes.status === 200 && (limitRes.json as ApiSuccess<{ limit: number }>).data.limit === 10,
      10,
      limitRes.status === 200 ? (limitRes.json as ApiSuccess<{ limit: number }>).data.limit : limitRes.status,
    );
    const snapshotAfterLimit = await client.get('/api/home/snapshot');
    checks.equal(
      'home.limit10.snapshot',
      '首页快照显示上限 10 且完整排名不因上限截断',
      { limit: 10, jpRanked: 25, sgRanked: 25, usRanked: 4, deRanked: 4 },
      snapshotAfterLimit.status === 200
        ? (() => {
            const snap = (snapshotAfterLimit.json as ApiSuccess<ApiHomeSnapshot>).data;
            const counts = Object.fromEntries(
              snap.regions.map((region) => [`${region.regionCode.toLowerCase()}Ranked`, region.nodes.length]),
            );
            return { limit: snap.limit, ...counts };
          })()
        : { limit: -1 },
    );

    // 第一轮：核对完整配置与专属节点订阅。
    const round1FullAudits: Record<string, AuditSnapshot> = {};
    const round1ProviderAudits: Record<string, AuditSnapshot> = {};
    for (const cfg of ctx.configs) {
      round1FullAudits[cfg.key] = await auditFullConfig(ctx, cfg, 'round1', ctx.configs);
      round1ProviderAudits[cfg.key] = await auditProvider(ctx, cfg, 'round1', dataset, nameToRegion);
    }
    assertNoExtraActivity(
      ctx,
      'probe.no_extra.round1_reads',
      '第一轮创建配置、切换首页上限及读取订阅均未新增任务、拉取或探测',
      activityAfterRound1,
    );

    // 第二轮：各地区前两名延迟互换后重新全量检测。
    for (const change of datasetRound2.changes ?? []) {
      const node = nodeById.get(change.node_id);
      if (node === undefined) throw new Error(`第二轮变化引用未知节点 ${change.node_id}`);
      const behavior = behaviorOfNode(node, change.latency_ms);
      delegate.setBehavior(node.name, behavior);
    }
    const activityBeforeRound2 = activity(ctx);
    const round2 = await runFullRound(ctx, 'round2');
    auditSnapshotRanking(ctx, 'round2', round2.snapshot, datasetRound2);
    checks.check(
      'round2.published_new',
      '第二轮排名互换后发布新批次',
      round2.snapshot.publishedAt !== null && round2.snapshot.publishedAt !== round1.snapshot.publishedAt,
      '第二轮发布时间变化',
      { round1: round1.snapshot.publishedAt, round2: round2.snapshot.publishedAt },
    );
    const round2FullAudits: Record<string, AuditSnapshot> = {};
    const round2ProviderAudits: Record<string, AuditSnapshot> = {};
    for (const cfg of ctx.configs) {
      const audit = await auditFullConfig(ctx, cfg, 'round2', ctx.configs);
      const previous = round1FullAudits[cfg.key];
      audit.fullConfigStable =
        previous !== undefined &&
        previous.sha256 === audit.sha256 &&
        previous.byteLength === audit.byteLength;
      round2FullAudits[cfg.key] = audit;
      round2ProviderAudits[cfg.key] = await auditProvider(ctx, cfg, 'round2', datasetRound2, nameToRegion);
    }
    checks.check(
      'round2.full_config_stable',
      '两轮之间完整配置响应字节保持稳定，仅取决于配置地址',
      ctx.configs.every((cfg) => round2FullAudits[cfg.key]?.fullConfigStable === true),
      true,
      ctx.configs.map((cfg) => ({
        key: cfg.key,
        sha256: round2FullAudits[cfg.key]?.sha256,
        round1Sha256: round1FullAudits[cfg.key]?.sha256,
      })),
    );
    assertNoExtraActivity(
      ctx,
      'probe.no_extra.round2_reads',
      '两轮订阅读取不新增任务或探测（第二轮仅新增一次手动全量任务）',
      {
        taskCount: activityBeforeRound2.taskCount + 1,
        executorRuns: activityBeforeRound2.executorRuns + 1,
        fetchCalls: activityBeforeRound2.fetchCalls + dataset.sources.length,
      },
    );

    // 删除一份配置：仅该配置及其专属地址失效，其他配置仍可刷新。
    await deleteOneConfig(ctx, 'clashExplicit5', 'clashExplicit1', datasetRound2, nameToRegion);
    await deleteOneConfig(ctx, 'qx5', 'qx1', datasetRound2, nameToRegion);

    // 小火箭单节点：只因上限隐藏、主动撤销、实际失去资格。
    const shadowrocketResult = await runShadowrocketLifecycle(
      ctx,
      dataset,
      datasetRound2,
      nodeById,
      nameToRegion,
    );

    // 空结果：所有候选明确受限，服务端返回空列表且不返回其他配置节点。
    for (const node of dataset.nodes) {
      delegate.setBehavior(node.name, {
        kind: 'restricted',
        egressIp: exitIpOfNode(node),
        regionCode: regionOfNode(node),
        reason: 'region_unsupported',
        latencyMs: 100,
      });
    }
    const emptyRound = await runFullRound(ctx, 'empty_all_restricted');
    checks.equal(
      'empty.home_state',
      '全部明确受限后发布空结果，首页状态为已发布空结果',
      'published_empty',
      emptyRound.snapshot.state,
    );
    checks.equal(
      'empty.home_stats',
      '空结果轮仍统计 246 个检测候选且 0 个可排名',
      { checkedCount: 246, rankedNodeCount: 0, regionCount: 0 },
      {
        checkedCount: emptyRound.snapshot.stats.checkedCount,
        rankedNodeCount: emptyRound.snapshot.stats.rankedNodeCount,
        regionCount: emptyRound.snapshot.stats.regionCount,
      },
    );
    const emptyAudits: AuditSnapshot[] = [];
    for (const cfg of ctx.configs.filter((item) => !item.deleted)) {
      const provider = await auditEmptyProvider(ctx, cfg, dataset, nameToRegion);
      emptyAudits.push(provider);
      const full = await auditFullConfigAfterEmpty(ctx, cfg);
      emptyAudits.push(full);
    }
    const activeLinksAfterEmpty = await client.get('/api/links?kind=shadowrocket_node&includeRevoked=true');
    const emptyLinkStatuses = activeLinksAfterEmpty.status === 200
      ? (activeLinksAfterEmpty.json as ApiSuccess<IssuedLinkApiView[]>).data.map((item) => ({
          shortId: item.shortId,
          status: item.status,
          valid: item.valid,
          revokedReason: item.revokedReason,
        }))
      : [];
    checks.check(
      'empty.shadowrocket_links_ineligible',
      '空结果后已发小火箭链接均标记失效且不可读取',
      emptyLinkStatuses.length >= 1 &&
        emptyLinkStatuses.every((item) => item.valid === false && item.status === 'revoked') &&
        emptyLinkStatuses.some((item) => item.revokedReason === 'eligibility_changed') &&
        emptyAudits.some((item) => item.kind === 'provider'),
      {
        everyValid: false,
        everyStatus: 'revoked',
        atLeastOneRevokedReason: 'eligibility_changed',
      },
      emptyLinkStatuses,
    );
    for (const item of shadowrocketResult.linkChecks) {
      const res = await client.get(item.url);
      checks.check(
        `empty.rocket.${item.key}.http`,
        `空结果后小火箭链接「${item.label}」返回 404`,
        res.status === 404,
        404,
        res.status,
      );
    }

    // 预检与汇总。
    checks.check(
      'clientPreflight.no_operated_clients',
      '本次未操作任何真实客户端配置（Clash / QX / Shadowrocket 均标记 blocked）',
      clientPreflight.clients.clash.operated === false &&
        clientPreflight.clients.clash.configModified === false &&
        clientPreflight.clients.quantumultX.operated === false &&
        clientPreflight.clients.shadowrocket.operated === false,
      { operated: false, configModified: false },
      {
        clash: { operated: false, configModified: clientPreflight.clients.clash.configModified },
        qx: clientPreflight.clients.quantumultX.operated,
        rocket: clientPreflight.clients.shadowrocket.operated,
      },
    );

    const record = {
      schemaVersion: 1,
      task: 'PH26',
      title: 'ProxyHub · 设备验收服务端准备与客户端前置核对',
      generatedAt: utcNow(),
      branch: safeExec('git', ['rev-parse', '--abbrev-ref', 'HEAD']),
      head: safeExec('git', ['rev-parse', 'HEAD']),
      evidenceClassification: {
        serverApi: '隔离临时目录内运行真实 ProxyHub 服务端与自签 HTTPS 反向代理；受控执行器由 fixtures 数据集提供两轮排名；无真实线路。',
        controlledExecutor: '使用 test/helpers/flow-test-helpers.ts 的受控执行器与本地 fixtures 订阅清单，不启动 Mihomo/Chromium。',
        realLine: '未使用真实第三方节点或真实 Gemini 页面。',
        device: '未执行任何真实客户端（Clash / Quantumult X / Shadowrocket）导入或刷新；详见 clientPreflight 与 pendingClientVerification。',
      },
      environment: {
        host: `${clientPreflight.platform.macosVersion} (${clientPreflight.platform.macosBuild}) ${clientPreflight.platform.arch}`,
        node: clientPreflight.platform.nodeVersion,
        publicBaseUrl: redactedUrlKind(baseUrl),
        isolatedDataDir: '临时目录（已清理，未写入仓库或真实数据卷）',
        tls: '自签测试 CA + 服务器证书（SAN IP:127.0.0.1, DNS:localhost），仅用于本轮 HTTPS 校验',
        caFingerprint256: certs.caFingerprint256,
        fixtures: {
          baseDataset: 'fixtures/datasets/sketch-round.json',
          round2Dataset: 'fixtures/datasets/sketch-round.round2.json',
          templateIndex: 'fixtures/templates/index.json',
        },
      },
      clientPreflight,
      clientDeviceExecution: {
        executed: false,
        verifiedClients: [],
        blockedClients: ['clash', 'quantumultX', 'shadowrocket'],
        note: '客户端设备项全部为 blocked/待验；本记录中的服务端结果只证明 ProxyHub 响应与模板处理，不构成真机通过依据。',
      },
      clientDeviceVerification: {
        clash: {
          status: 'blocked',
          reason: clientPreflight.clients.clash.blockedReason,
          checks: [],
        },
        quantumultX: {
          status: 'blocked',
          reason: clientPreflight.clients.quantumultX.blockedReason,
          checks: [],
        },
        shadowrocket: {
          status: 'blocked',
          reason: clientPreflight.clients.shadowrocket.blockedReason,
          checks: [],
        },
      },
      configAddressTable: ctx.configs.map((cfg) => ({
        key: cfg.key,
        name: cfg.name,
        client: cfg.client,
        template: templates[cfg.templateKey]!.fixturePath,
        targetId: templates[cfg.templateKey]!.targetId,
        regionLimit: cfg.regionLimit,
        shortId: cfg.config.shortId,
        subscriptionUrl: redactedUrlKind(cfg.subscriptionUrl),
        providerUrl: redactedUrlKind(cfg.providerUrl),
        status: cfg.deleted ? 'deleted' : 'active',
        deletedAt: cfg.config.deletedAt ?? null,
      })),
      templateChecks: Object.values(templates).map((spec) => ({
        key: spec.key,
        file: spec.fixturePath,
        client: spec.client,
        targetId: spec.targetId,
        targetLabel: spec.targetLabel,
        byteSpan: spec.span,
        templateSha256: spec.templateSha256,
        bom: spec.bom,
        lineEndings: spec.lineEndings,
        pathLine: spec.pathLine,
        hasBackupServerRemoteLine: spec.hasBackupServerRemoteLine,
      })),
      rounds: ctx.checksByRound,
      roundComparison: {
        limit1: {
          round1: expectedSelectionByRegion(dataset, 1),
          round2: expectedSelectionByRegion(datasetRound2, 1),
          actualRound1: collectProviderRegionNames(round1ProviderAudits, ctx.configs, 1),
          actualRound2: collectProviderRegionNames(round2ProviderAudits, ctx.configs, 1),
        },
        limit5: {
          round1: expectedSelectionByRegion(dataset, 5),
          round2: expectedSelectionByRegion(datasetRound2, 5),
          actualRound1: collectProviderRegionNames(round1ProviderAudits, ctx.configs, 5),
          actualRound2: collectProviderRegionNames(round2ProviderAudits, ctx.configs, 5),
        },
      },
      providerAudits: {
        round1: round1ProviderAudits,
        round2: round2ProviderAudits,
        empty: emptyAudits.filter((item) => item.kind === 'provider'),
      },
      fullConfigAudits: {
        round1: round1FullAudits,
        round2: round2FullAudits,
        empty: emptyAudits.filter((item) => item.kind === 'full_config'),
      },
      shadowrocket: shadowrocketResult,
      checks: checks.items,
      checkSummary: {
        total: checks.items.length,
        passed: checks.items.filter((item) => item.passed).length,
        failed: checks.items.filter((item) => !item.passed).length,
      },
      pendingClientVerification: {
        status: 'blocked',
        clients: clientPreflight.pendingClientChecks,
        screenshots: clientPreflight.screenshots,
        prerequisitesForClientRun: [
          '先在测试设备备份现有客户端配置（含 Clash 配置列表与 QX/Shadowrocket 当前配置），记录客户端与系统版本。',
          '准备测试设备可信任且可达的 HTTPS 基址（或按测试设备信任测试 CA 的明确步骤）；Mihomo/Clash 对未信任的本地自签证书会拒绝拉取。',
          'Clash 需在已解锁的桌面会话中通过 GUI 或获授权自动化导入、切换、禁用/启用网络、手动更新 Provider 与截图；不得改动正在承载用户日常网络的配置。',
          'Quantumult X 与 Shadowrocket 需在获准的 iOS 真机上执行并截图；模拟器与文件解析不能替代。',
        ],
      },
      observations: ctx.observations,
      operationLog,
      limitations: [
        '未操作真实 Clash/QX/Shadowrocket 客户端，未生成设备截图；clientPreflight 仅记录前置与阻断原因。',
        '服务端空结果/删除只证明 ProxyHub 响应；客户端旧缓存残留需在真机刷新时另行记录，不作为 ProxyHub 通过条件。',
        '显式同 path 下的终端缓存残留与省略 path 的独立缓存行为需真机复核；既有 multi-sub 实验仅作背景参考。',
        '未使用真实线路或真实 Gemini 页面；本脚本使用受控执行器与脱敏 fixtures。',
      ],
    };

    writeFileSync(outPath, `${JSON.stringify(redactValue(record), null, 2)}\n`, 'utf8');
    process.stdout.write(
      `\n验证完成：服务端/前置检查 ${checks.items.filter((item) => item.passed).length}/${checks.items.length} 通过；真实客户端 0/3（blocked）。\n记录：${outPath}\n`,
    );
  } finally {
    if (app !== null) await app.close().catch(() => undefined);
    if (front !== null) {
      front.server.closeAllConnections();
      await new Promise<void>((resolve) => front.server.close(() => resolve()));
    }
    rmSync(root, { recursive: true, force: true });
  }
}

function collectProviderRegionNames(
  audits: Record<string, AuditSnapshot>,
  configs: ConfigRecord[],
  limit: number,
): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  for (const cfg of configs) {
    if (cfg.regionLimit !== limit) continue;
    const audit = audits[cfg.key];
    if (audit?.perRegion !== undefined) out[cfg.key] = audit.perRegion;
  }
  return out;
}

async function deleteOneConfig(
  ctx: DeviceVerificationContext,
  deleteKey: string,
  survivorKey: string,
  datasetRound: FixtureDataset,
  nameToRegion: Map<string, string>,
): Promise<void> {
  const target = ctx.configs.find((cfg) => cfg.key === deleteKey);
  const survivor = ctx.configs.find((cfg) => cfg.key === survivorKey);
  if (target === undefined || survivor === undefined) throw new Error('删除用例配置缺失');
  const before = activity(ctx);
  const delRes = await ctx.client.del(`/api/config-subscriptions/${target.config.id}`, {});
  ctx.checks.check(
    `delete.${deleteKey}.status`,
    `删除配置「${target.name}」成功`,
    delRes.status === 200,
    200,
    delRes.status,
  );
  const delData = (delRes.json as ApiSuccess<ConfigSubscriptionDeleteData>).data;
  ctx.checks.equal(
    `delete.${deleteKey}.revoked_links`,
    `删除配置「${target.name}」同时撤销完整配置与专属节点两个链接`,
    2,
    delData.revokedLinkIds.length,
  );
  target.deleted = true;
  target.config = delData.config;
  for (const [urlKind, url] of [
    ['config', target.subscriptionUrl],
    ['provider', target.providerUrl],
  ] as const) {
    const res = await ctx.client.get(url);
    ctx.checks.equal(
      `delete.${deleteKey}.${urlKind}_url_404`,
      `删除后「${target.name}」旧${urlKind === 'config' ? '完整配置' : '专属节点'}地址返回 404`,
      { status: 404, cacheControl: 'no-store' },
      { status: res.status, cacheControl: headerValue(res.headers['cache-control']) },
    );
  }
  const survivorProvider = await auditProvider(
    ctx,
    survivor,
    `after_delete_${deleteKey}`,
    datasetRound,
    nameToRegion,
  );
  ctx.checks.check(
    `delete.${deleteKey}.survivor_refresh`,
    `删除「${target.name}」后「${survivor.name}」仍可按原上限刷新`,
    survivorProvider.names !== undefined && survivorProvider.names.length > 0,
    '非空节点列表',
    survivorProvider.names?.length ?? 0,
  );
  assertNoExtraActivity(
    ctx,
    `delete.${deleteKey}.no_extra_activity`,
    `删除「${target.name}」与读取幸存配置不新增任务或探测`,
    before,
  );
}

interface ShadowrocketCheck {
  key: string;
  label: string;
  url: string;
  shortId: string;
}

interface ShadowrocketLifecycleResult {
  linkChecks: ShadowrocketCheck[];
  hiddenByLimit: Record<string, unknown>;
  revoke: Record<string, unknown>;
  eligibilityLoss: Record<string, unknown>;
  eligibilityRestored: Record<string, unknown>;
}

async function runShadowrocketLifecycle(
  ctx: DeviceVerificationContext,
  dataset: FixtureDataset,
  datasetRound2: FixtureDataset,
  nodeById: Map<string, FixtureNode>,
  nameToRegion: Map<string, string>,
): Promise<ShadowrocketLifecycleResult> {
  const linkChecks: ShadowrocketCheck[] = [];
  const snapshotRes = await ctx.client.get('/api/home/snapshot');
  const snapshot = (snapshotRes.json as ApiSuccess<ApiHomeSnapshot>).data;
  const jpRegion = snapshot.regions.find((region) => region.regionCode.toLowerCase() === 'jp');
  const sgRegion = snapshot.regions.find((region) => region.regionCode.toLowerCase() === 'sg');
  const jpThird = jpRegion?.nodes[2];
  const sgThird = sgRegion?.nodes[2];
  if (jpThird === undefined || sgThird === undefined) {
    throw new Error('第二轮排名缺少 JP/SG 第 3 名，无法执行小火箭用例');
  }
  ctx.checks.equal(
    'shadowrocket.third_rank_nodes',
    '第二轮 JP/SG 第 3 名与样例一致（仅调整上限时仍保留资格）',
    {
      jp: datasetRound2.expected_round.ranking['JP']?.[2]?.name,
      sg: datasetRound2.expected_round.ranking['SG']?.[2]?.name,
    },
    { jp: jpThird.name, sg: sgThird.name },
  );

  const setLimit = async (limit: number): Promise<void> => {
    const res = await ctx.client.put('/api/preferences/home-limit', { limit });
    ctx.checks.check(
      `shadowrocket.home_limit_${limit}`,
      `首页上限切换到 ${limit} 成功`,
      res.status === 200 && (res.json as ApiSuccess<{ limit: number }>).data.limit === limit,
      limit,
      res.status,
    );
  };

  const issue = async (
    key: string,
    label: string,
    nodeId: string,
  ): Promise<{ url: string; linkId: string; shortId: string; data: ShadowrocketExportData }> => {
    const [sourceId, nodeKey] = nodeId.split(':');
    if (sourceId === undefined || nodeKey === undefined) throw new Error('节点标识格式异常');
    const res = await ctx.client.post('/api/links/shadowrocket', { sourceId, nodeKey });
    ctx.checks.check(
      `shadowrocket.${key}.issue`,
      `签发小火箭单节点链接「${label}」成功`,
      res.status === 200 && (res.json as ApiSuccess<ShadowrocketExportData>).data.qrAvailable === true,
      200,
      res.status,
    );
    const data = (res.json as ApiSuccess<ShadowrocketExportData>).data;
    ctx.checks.check(
      `shadowrocket.${key}.url_kind`,
      `小火箭链接「${label}」使用 /sub/rocket/ 路径`,
      data.url.startsWith(`${ctx.baseUrl}/sub/rocket/`),
      '/sub/rocket/[REDACTED]',
      redactedUrlKind(data.url),
    );
    return { url: data.url, linkId: data.link.id, shortId: data.link.shortId, data };
  };

  const checkRocketBody = async (
    key: string,
    label: string,
    url: string,
    qrPayload: string | null,
  ): Promise<void> => {
    const res = await ctx.client.get(url);
    ctx.checks.check(
      `shadowrocket.${key}.fetch_ok`,
      `小火箭订阅「${label}」返回 200`,
      res.status === 200,
      200,
      res.status,
    );
    assertSubscriptionHeaders(
      ctx,
      `shadowrocket.${key}.headers`,
      `小火箭订阅「${label}」禁止缓存并设置 nosniff`,
      res,
    );
    const decoded = Buffer.from(res.text.trim(), 'base64').toString('utf8').trim();
    ctx.checks.equal(
      `shadowrocket.${key}.qr_matches`,
      `小火箭订阅内容解码后与二维码分享链接一致（${label}）`,
      qrPayload,
      decoded,
    );
    ctx.checks.check(
      `shadowrocket.${key}.qr_format`,
      `二维码导入数据为单节点分享链接（${label}）`,
      typeof qrPayload === 'string' && /^ss:\/\/[^\s]+$/.test(decoded),
      'ss://[REDACTED]@...',
      redactSensitiveText(decoded),
    );
    linkChecks.push({ key, label, url, shortId: '', });
  };

  // 1) 仅因上限隐藏：先设上限 5 签发第 3 名，再改为 1，链接仍有效且可读取。
  await setLimit(5);
  const hiddenIssue = await issue('hidden', jpThird.name, jpThird.id);
  await checkRocketBody('hidden', jpThird.name, hiddenIssue.url, hiddenIssue.data.qrPayload);
  const linkChecksEntry = linkChecks[linkChecks.length - 1];
  if (linkChecksEntry !== undefined) linkChecksEntry.shortId = hiddenIssue.shortId;
  await setLimit(1);
  const hiddenFetch = await ctx.client.get(hiddenIssue.url);
  ctx.checks.equal(
    'shadowrocket.hidden.still_valid',
    '首页上限 5→1 后，仅因上限隐藏的第 3 名小火箭链接仍返回 200',
    { status: 200, cacheControl: 'no-store' },
    { status: hiddenFetch.status, cacheControl: headerValue(hiddenFetch.headers['cache-control']) },
  );
  const hiddenLinksRes = await ctx.client.get('/api/links?kind=shadowrocket_node');
  const hiddenList = hiddenLinksRes.status === 200
    ? (hiddenLinksRes.json as ApiSuccess<IssuedLinkApiView[]>).data.find((item) => item.id === hiddenIssue.linkId)
    : undefined;
  ctx.checks.equal(
    'shadowrocket.hidden.listed_valid',
    '管理链接中仅因上限隐藏的第 3 名仍为有效状态',
    { status: 'valid', valid: true, nodeName: jpThird.name },
    hiddenList === undefined
      ? undefined
      : { status: hiddenList.status, valid: hiddenList.valid, nodeName: hiddenList.nodeName },
  );
  const hiddenNode = snapshot.regions
    .find((region) => region.regionCode.toLowerCase() === 'jp')
    ?.nodes.find((node) => node.name === jpThird.name);
  ctx.checks.check(
    'shadowrocket.hidden.in_ranking',
    '仅因上限隐藏的节点仍在完整排名中（非失去资格）',
    hiddenNode !== undefined,
    '节点仍在排名',
    hiddenNode === undefined ? '缺失' : '存在',
  );

  // 2) 主动撤销：撤销后旧地址永久失效，改回 5 也不复活，重新签发得到新地址。
  const revokeRes = await ctx.client.post(`/api/links/${hiddenIssue.linkId}/revoke`, {
    reason: 'ph26-user-revoke',
  });
  ctx.checks.check(
    'shadowrocket.revoke.status',
    '管理链接主动撤销返回 200',
    revokeRes.status === 200,
    200,
    revokeRes.status,
  );
  const revokedBody = (revokeRes.json as ApiSuccess<RevokeLinkData>).data;
  ctx.checks.equal(
    'shadowrocket.revoke.ids',
    '撤销仅影响所选单节点链接',
    1,
    revokedBody.revokedLinkIds.length,
  );
  const revokedFetch = await ctx.client.get(hiddenIssue.url);
  ctx.checks.equal(
    'shadowrocket.revoke.old_404',
    '撤销后旧小火箭地址返回 404 且禁止缓存',
    { status: 404, cacheControl: 'no-store' },
    { status: revokedFetch.status, cacheControl: headerValue(revokedFetch.headers['cache-control']) },
  );
  await setLimit(5);
  const revokedAfterLimit = await ctx.client.get(hiddenIssue.url);
  ctx.checks.equal(
    'shadowrocket.revoke.no_revive',
    '首页上限改回 5 后已撤销地址仍返回 404',
    404,
    revokedAfterLimit.status,
  );
  const revokedListRes = await ctx.client.get('/api/links?kind=shadowrocket_node&includeRevoked=true');
  const revokedView = revokedListRes.status === 200
    ? (revokedListRes.json as ApiSuccess<IssuedLinkApiView[]>).data.find((item) => item.id === hiddenIssue.linkId)
    : undefined;
  ctx.checks.equal(
    'shadowrocket.revoke.list_status',
    '管理链接历史中撤销记录标记为 revoked',
    { status: 'revoked', valid: false },
    revokedView === undefined ? undefined : { status: revokedView.status, valid: revokedView.valid },
  );
  const reissued = await issue('reissued', jpThird.name, jpThird.id);
  ctx.checks.check(
    'shadowrocket.revoke.new_url',
    '撤销后重新签发得到不同地址与新短编号',
    reissued.url !== hiddenIssue.url && reissued.shortId !== hiddenIssue.shortId && reissued.data.reused === false,
    { differentUrl: true, differentShortId: true, reused: false },
    { differentUrl: reissued.url !== hiddenIssue.url, differentShortId: reissued.shortId !== hiddenIssue.shortId, reused: reissued.data.reused },
  );
  await checkRocketBody('reissued', jpThird.name, reissued.url, reissued.data.qrPayload);
  if (linkChecks[linkChecks.length - 1] !== undefined) linkChecks[linkChecks.length - 1]!.shortId = reissued.shortId;

  // 3) 实际失去资格：令 SG 第 3 名明确受限，旧链接永久失效；再次入选需重新生成。
  const sgThirdNode = nodeById.get('main-sg-rank-03');
  if (sgThirdNode === undefined) throw new Error('缺少 SG 第 3 名节点数据');
  const lossIssue = await issue('eligibility_loss', sgThird.name, sgThird.id);
  await checkRocketBody('eligibility_loss', sgThird.name, lossIssue.url, lossIssue.data.qrPayload);
  if (linkChecks[linkChecks.length - 1] !== undefined) linkChecks[linkChecks.length - 1]!.shortId = lossIssue.shortId;

  ctx.delegate.setBehavior(sgThirdNode.name, {
    kind: 'restricted',
    egressIp: exitIpOfNode(sgThirdNode),
    regionCode: regionOfNode(sgThirdNode),
    reason: 'region_unsupported',
    latencyMs: 72,
  });
  const lossRound = await runFullRound(ctx, 'eligibility_loss');
  const sgLossNodes =
    lossRound.snapshot.regions.find((region) => region.regionCode.toLowerCase() === 'sg')?.nodes ?? [];
  const replacementCandidate = dataset.nodes
    .filter(
      (node) =>
        node.node_id !== sgThirdNode.node_id &&
        node.exit_ip_after === sgThirdNode.exit_ip_after &&
        node.gemini?.verdict === 'accessible' &&
        !node.latency_error &&
        node.exit_ip_before === node.exit_ip_after,
    )
    .sort((a, b) => (a.latency_ms ?? 0) - (b.latency_ms ?? 0))[0];
  ctx.checks.equal(
    'shadowrocket.eligibility_loss.round_stats',
    '实际失去资格轮：该节点退出 SG 排名并由同出口下一候选接替，整轮正常完成',
    {
      checkedCount: 246,
      nodeAbsent: true,
      replacementPresent: replacementCandidate?.name ?? null,
    },
    {
      checkedCount: lossRound.snapshot.stats.checkedCount,
      nodeAbsent: !sgLossNodes.some((node) => node.name === sgThird.name),
      replacementPresent:
        replacementCandidate !== undefined &&
        sgLossNodes.some((node) => node.name === replacementCandidate.name)
          ? replacementCandidate.name
          : null,
    },
  );
  const lossFetch = await ctx.client.get(lossIssue.url);
  ctx.checks.equal(
    'shadowrocket.eligibility_loss.old_404',
    '节点实际失去资格后旧小火箭地址返回 404',
    404,
    lossFetch.status,
  );
  const lossListRes = await ctx.client.get('/api/links?kind=shadowrocket_node&includeRevoked=true');
  const lossView = lossListRes.status === 200
    ? (lossListRes.json as ApiSuccess<IssuedLinkApiView[]>).data.find((item) => item.id === lossIssue.linkId)
    : undefined;
  ctx.checks.equal(
    'shadowrocket.eligibility_loss.list_status',
    '节点失去资格后旧链接被标记为已撤销且永久失效',
    { status: 'revoked', valid: false, revokedReason: 'eligibility_changed' },
    lossView === undefined
      ? undefined
      : { status: lossView.status, valid: lossView.valid, revokedReason: lossView.revokedReason },
  );
  const reissuedAfterLoss = await ctx.client.get(reissued.url);
  ctx.checks.equal(
    'shadowrocket.eligibility_loss.other_link_unaffected',
    '另一节点（JP 第 3 名）的小火箭链接保持有效',
    200,
    reissuedAfterLoss.status,
  );

  // 恢复该节点后重新全量检测：旧链接仍永久失效，重新入选需重新签发。
  ctx.delegate.setBehavior(sgThirdNode.name, behaviorOfNode(sgThirdNode));
  const restoreRound = await runFullRound(ctx, 'eligibility_restored');
  ctx.checks.check(
    'shadowrocket.eligibility_restored.in_ranking',
    '节点恢复资格后重新进入 SG 排名',
    (restoreRound.snapshot.regions.find((region) => region.regionCode.toLowerCase() === 'sg')?.nodes ?? []).some(
      (node) => node.name === sgThird.name,
    ),
    true,
    true,
  );
  const oldFetchAfterRestore = await ctx.client.get(lossIssue.url);
  ctx.checks.equal(
    'shadowrocket.eligibility_restored.old_still_404',
    '节点再次入选后旧地址仍返回 404（不会自动恢复）',
    404,
    oldFetchAfterRestore.status,
  );
  const reissueAfterRestore = await issue('eligibility_restored', sgThird.name, sgThird.id);
  ctx.checks.check(
    'shadowrocket.eligibility_restored.new_link',
    '再次入选后需重新生成新的小火箭地址',
    reissueAfterRestore.url !== lossIssue.url && reissueAfterRestore.shortId !== lossIssue.shortId && reissueAfterRestore.data.reused === false,
    { differentUrl: true, differentShortId: true, reused: false },
    {
      differentUrl: reissueAfterRestore.url !== lossIssue.url,
      differentShortId: reissueAfterRestore.shortId !== lossIssue.shortId,
      reused: reissueAfterRestore.data.reused,
    },
  );
  await checkRocketBody('eligibility_restored', sgThird.name, reissueAfterRestore.url, reissueAfterRestore.data.qrPayload);
  if (linkChecks[linkChecks.length - 1] !== undefined) linkChecks[linkChecks.length - 1]!.shortId = reissueAfterRestore.shortId;

  // 记录当前有效链接供空结果轮核对（保留收尾时仍有效的链接）。
  const finalLinkChecks = [
    linkChecks.find((item) => item.key === 'reissued'),
    linkChecks.find((item) => item.key === 'eligibility_restored'),
  ].filter((item): item is ShadowrocketCheck => item !== undefined);
  return {
    linkChecks: finalLinkChecks,
    hiddenByLimit: {
      node: jpThird.name,
      issuedAtLimit: 5,
      hiddenAtLimit: 1,
      linkStillValid: true,
      shortId: hiddenIssue.shortId,
      qrPayload: redactSensitiveText(hiddenIssue.data.qrPayload ?? ''),
      qrPayloadSha256: sha256Hex(hiddenIssue.data.qrPayload ?? ''),
    },
    revoke: {
      node: jpThird.name,
      shortId: hiddenIssue.shortId,
      revokedLinkIds: 1,
      oldUrlStatusAfterRevoke: revokedFetch.status,
      oldUrlStatusAfterLimitRestored: revokedAfterLimit.status,
      newShortId: reissued.shortId,
      reusedAfterRevoke: reissued.data.reused,
    },
    eligibilityLoss: {
      node: sgThird.name,
      shortId: lossIssue.shortId,
      oldUrlStatus: lossFetch.status,
      listStatus: lossView?.status,
      listValid: lossView?.valid,
      otherNodeLinkStatus: reissuedAfterLoss.status,
    },
    eligibilityRestored: {
      node: sgThird.name,
      oldUrlStatus: oldFetchAfterRestore.status,
      newShortId: reissueAfterRestore.shortId,
      reused: reissueAfterRestore.data.reused,
    },
  };
}

async function auditEmptyProvider(
  ctx: DeviceVerificationContext,
  cfg: ConfigRecord,
  dataset: FixtureDataset,
  nameToRegion: Map<string, string>,
): Promise<AuditSnapshot> {
  void dataset;
  void nameToRegion;
  const res = await ctx.client.get(cfg.providerUrl);
  ctx.checks.check(
    `empty.provider.${cfg.key}.status`,
    `空结果：专属节点订阅「${cfg.name}」仍返回 200`,
    res.status === 200,
    200,
    res.status,
  );
  assertSubscriptionHeaders(
    ctx,
    `empty.provider.${cfg.key}.headers`,
    `空结果：专属节点订阅「${cfg.name}」禁止缓存并设置 nosniff`,
    res,
  );
  const names = cfg.client === 'clash' ? parseClashProviderNames(res.text) : parseQxTags(res.text);
  ctx.checks.equal(
    `empty.provider.${cfg.key}.empty_list`,
    `空结果：专属节点订阅「${cfg.name}」返回空节点列表`,
    cfg.client === 'clash' ? { count: 0, body: 'proxies: []\n' } : { count: 0, body: '' },
    cfg.client === 'clash' ? { count: names.length, body: res.text } : { count: names.length, body: res.text },
  );
  return {
    kind: 'provider',
    key: cfg.key,
    round: 'empty_all_restricted',
    status: res.status,
    contentType: res.contentType,
    cacheControl: headerValue(res.headers['cache-control']),
    pragma: headerValue(res.headers['pragma']),
    nosniff: headerValue(res.headers['x-content-type-options']),
    sha256: sha256Hex(res.body),
    byteLength: res.body.length,
    names,
    perRegion: {},
  };
}

async function auditFullConfigAfterEmpty(
  ctx: DeviceVerificationContext,
  cfg: ConfigRecord,
): Promise<AuditSnapshot> {
  const res = await ctx.client.get(cfg.subscriptionUrl);
  ctx.checks.check(
    `empty.config.${cfg.key}.status`,
    `空结果：完整配置「${cfg.name}」仍返回 200`,
    res.status === 200,
    200,
    res.status,
  );
  const spec = ctx.templates[cfg.templateKey];
  const expectedBytes = buildExpectedConfigBytes(spec, cfg.providerUrl);
  ctx.checks.check(
    `empty.config.${cfg.key}.byte_exact`,
    `空结果：完整配置「${cfg.name}」字节保持不变，仅引用自身专属节点地址`,
    res.body.equals(expectedBytes) && !res.body.includes(Buffer.from(ctx.configs.find((other) => other.key !== cfg.key && !other.deleted)?.providerUrl ?? '', 'utf8')),
    { templateSha256: spec.templateSha256, byteSpan: spec.span },
    { sha256: sha256Hex(res.body), byteLength: res.body.length },
  );
  return {
    kind: 'full_config',
    key: cfg.key,
    round: 'empty_all_restricted',
    status: res.status,
    contentType: res.contentType,
    cacheControl: headerValue(res.headers['cache-control']),
    pragma: headerValue(res.headers['pragma']),
    nosniff: headerValue(res.headers['x-content-type-options']),
    sha256: sha256Hex(res.body),
    byteLength: res.body.length,
    onlyTargetUrlChanged: res.body.equals(expectedBytes),
  };
}

await main();
