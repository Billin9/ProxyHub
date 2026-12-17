#!/usr/bin/env node
// ProxyHub 真机验证测试台（局域网 HTTPS 受控实例，第 12 组设备验收辅助）。
//
// 设计边界：
// - 只在临时状态目录中启动真实 ProxyHub 应用（Fastify + SQLite + 发布/链接服务）与受控执行器；
//   使用仓库内脱敏 fixtures 提供两轮排名，不访问真实第三方线路、真实 Gemini 页面或真实凭据。
// - 内置 HTTPS 反向代理监听 0.0.0.0:<port>，以临时测试 CA 签发的服务器证书提供服务；
//   仅 `/__harness/*` 路径由测试台脚本层拦截（CA 描述文件/证书/说明页），其余请求原样转发正式应用，
//   不放宽产品任何安全校验。
// - 管理员测试密码由 CLI（apps/server/dist/admin-cli.js init）写入临时数据目录。
// - 本地控制端口只监听 127.0.0.1（随机端口 + 随机令牌），供协调者在真机验证过程中切换场景。
// - 不操作任何真实客户端配置、系统代理、系统钥匙串或用户数据卷。
//
// 用法：
//   node apps/server/verification/devices/harness.ts [--state-dir <目录>] [--port 8443] [--http-port 8088] [--lan-ip <IP>] [--keep-state]
//   node apps/server/verification/devices/harness.ts control --state-dir <目录> [--json] <命令> [参数...]
// 详细步骤见同目录 HARNESS.md。

import { execFileSync, spawnSync } from 'node:child_process';
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  X509Certificate,
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import {
  createServer as createHttpsServer,
  request as httpsRequest,
  type Server as HttpsServer,
} from 'node:https';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { parse as parseYaml } from 'yaml';
import type {
  ApiHomeSnapshot,
  ApiSuccess,
  ConfigSubscriptionApiView,
  ConfigSubscriptionMutationData,
  IssuedLinkApiView,
  RevokeLinkData,
  ShadowrocketExportData,
  TaskSubmitResult,
} from '@proxyhub/contracts';
import { buildApp } from '../../src/app.ts';
import type { ServerConfig } from '../../src/config.ts';
import {
  createControlledExecutor,
  createFetchStub,
  type ControlledExecutorHandle,
  type NodeBehavior,
} from '../../test/helpers/flow-test-helpers.ts';
import { encodeQr } from '../../../web/src/regions/home/qr.ts';

// 即使标准输出管道被关闭（例如被 head 截断或后台日志轮转），也不因 EPIPE 中断停机清理流程。
process.stdout.on('error', () => undefined);
process.stderr.on('error', () => undefined);

const HERE = import.meta.dirname;
const REPO_ROOT = path.resolve(HERE, '../../../..');
const FIXTURES = path.join(REPO_ROOT, 'fixtures');
const BASE_FIXTURE_FILE = path.join(FIXTURES, 'datasets', 'sketch-round.json');
const ROUND2_FIXTURE_FILE = path.join(FIXTURES, 'datasets', 'sketch-round.round2.json');
const TEMPLATE_INDEX_FILE = path.join(FIXTURES, 'templates', 'index.json');
const WEB_DIR = path.join(REPO_ROOT, 'apps/web/dist');
const ADMIN_CLI = path.join(REPO_ROOT, 'apps/server/dist/admin-cli.js');

const DEFAULT_HTTPS_PORT = 8443;
const DEFAULT_HTTP_PORT = 8088;
const STATE_FILE_NAME = 'state.json';
const OPERATIONS_FILE_NAME = 'OPERATIONS.md';
const CONTROL_COMMAND_EXAMPLES = [
  'round1',
  'round2',
  'empty',
  'limit 1',
  'limit 10',
  'delete clashExplicit5',
  'delete qx5',
  'revoke tokyo03',
  'reissue tokyo03',
  'ineligible singapore03',
  'restore singapore03',
  'reissue singapore03',
  'restart',
  'reset',
  'status',
  'export',
  'stop',
];

const HARNESS_NOTE =
  '临时测试台状态：包含测试配置订阅地址令牌、测试管理员密码、小火箭单节点测试链接/分享链接，以及测试 CA 材料。仅用于本次局域网真机验证；请勿提交仓库、粘贴到公共渠道或写入正式验收记录。测完请按 HARNESS.md 清理。';
const PLAIN_HTTP_NOTE =
  '临时测试台状态（纯 HTTP 测试模式，--plain-http）：包含测试配置订阅地址令牌、测试管理员密码与小火箭单节点测试链接/分享链接；不生成测试 CA 材料。仅用于本次局域网临时真机验证，不得用于正式部署；请勿提交仓库、粘贴到公共渠道或写入正式验收记录。测完请按 HARNESS.md 清理。';

// ---------------------------------------------------------------------------
// Fixtures 类型（与 PH26 devices/run.ts 使用同一份脱敏数据）
// ---------------------------------------------------------------------------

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
  per_region: Record<string, { node_ids: string[] }>;
}

interface FixtureRankingEntry {
  rank: number;
  node_id: string;
  name: string;
  latency_ms: number;
}

interface FixtureDataset {
  fixture_id: string;
  sources: FixtureSource[];
  nodes: FixtureNode[];
  expected_round: {
    summary: {
      checked: number;
      accessible: number;
      restricted: number;
      unknown: number;
      ranked_exits: number;
      region_count: number;
    };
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
  templateBytes: Buffer;
  templateSha256: string;
}

interface ConfigSpec {
  key: string;
  name: string;
  templateKey: string;
  regionLimit: number;
}

const CONFIG_SPECS: ConfigSpec[] = [
  { key: 'clashExplicit1', name: 'Clash 显式上限 1', templateKey: 'clashExplicit', regionLimit: 1 },
  { key: 'clashExplicit5', name: 'Clash 显式上限 5', templateKey: 'clashExplicit', regionLimit: 5 },
  { key: 'clashOmitted1', name: 'Clash 省略上限 1', templateKey: 'clashOmitted', regionLimit: 1 },
  { key: 'clashOmitted5', name: 'Clash 省略上限 5', templateKey: 'clashOmitted', regionLimit: 5 },
  { key: 'qx1', name: 'QX 上限 1', templateKey: 'qxFidelity', regionLimit: 1 },
  { key: 'qx5', name: 'QX 上限 5', templateKey: 'qxFidelity', regionLimit: 5 },
];

const TEMPLATE_SPECS: TemplateSpec[] = (() => {
  const index = JSON.parse(readFileSync(TEMPLATE_INDEX_FILE, 'utf8')) as TemplateIndex;
  const build = (key: string, fixturePath: string, targetId: string): TemplateSpec => {
    const entry = index.templates.find((item) => item.file === fixturePath);
    if (entry === undefined) throw new Error(`模板索引缺少 ${fixturePath}`);
    const target = entry.targets.find((item) => item.target_id === targetId);
    if (target === undefined) throw new Error(`模板 ${fixturePath} 缺少目标 ${targetId}`);
    const templateBytes = readFileSync(path.join(FIXTURES, fixturePath));
    const templateSha256 = sha256Hex(templateBytes);
    if (templateSha256 !== entry.sha256) {
      throw new Error(`模板哈希与索引不一致：${fixturePath}`);
    }
    return {
      key,
      client: entry.format,
      filename: path.basename(fixturePath),
      fixturePath,
      targetId,
      templateBytes,
      templateSha256,
    };
  };
  return [
    build('clashExplicit', 'templates/clash/path-explicit.yaml', 'main'),
    build('clashOmitted', 'templates/clash/path-omitted.yaml', 'main'),
    build('qxFidelity', 'templates/qx/fidelity-bom-crlf.conf', 'line:13'),
  ];
})();

const TEMPLATE_BY_KEY = new Map(TEMPLATE_SPECS.map((spec) => [spec.key, spec]));

// ---------------------------------------------------------------------------
// 状态类型
// ---------------------------------------------------------------------------

interface CaState {
  cn: string;
  fingerprint256: string;
  crtPath: string;
  mobileconfigPath: string;
  caHttpUrl: string;
  caHttpsUrl: string;
  profileHttpUrl: string;
  profileHttpsUrl: string;
}

interface UrlRewriteInfo {
  /** 产品内部生成链接使用的可信 HTTPS 基址（纯 HTTP 模式不监听）。 */
  from: string;
  /** 外部 HTTP 测试入口基址。 */
  to: string;
  /** 应用响应体改写的路径范围（完整配置与 API JSON）。 */
  paths: string[];
  note: string;
}

type HarnessMode = 'https' | 'plain-http';

interface ControlState {
  url: string;
  token: string;
}

interface ConfigState {
  key: string;
  name: string;
  client: 'clash' | 'qx';
  template: string;
  targetId: string;
  regionLimit: number;
  configId: string;
  shortId: string;
  configUrl: string;
  providerUrl: string;
  deleted: boolean;
  deletedAt: string | null;
  deletedEvidence: {
    configStatus: number;
    configCacheControl: string | null;
    providerStatus: number;
    providerCacheControl: string | null;
  } | null;
}

interface ShadowHistoryEntry {
  linkId: string;
  shortId: string;
  url: string;
  qrPayload: string;
  qrPayloadSha256: string;
  qrFile: string;
  issuedAt: string;
  reason: string;
  status: 'valid' | 'revoked';
  apiStatus: string;
  valid: boolean;
  revokedAt: string | null;
  revokedReason: string | null;
  httpStatusAfterChange: number | null;
}

interface ShadowScenarioState {
  key: string;
  nodeName: string;
  nodeId: string | null;
  description: string;
  current: ShadowHistoryEntry | null;
  history: ShadowHistoryEntry[];
}

interface HiddenByLimitCheck {
  node: string;
  issuedAtLimit: number;
  hiddenAtLimit: number;
  linkStatus: number;
  stillInFullRanking: boolean;
  verifiedAt: string;
}

interface CommandLogEntry {
  at: string;
  command: string;
  result: string;
}

interface ScenarioState {
  round: 'round1' | 'round2';
  empty: boolean;
  ineligibleNodes: string[];
  homeLimit: number;
  appRestarts: number;
  lastPublishLabel: string;
  lastTaskId: string | null;
  lastPublishAt: string | null;
  homeState: string | null;
  stats: {
    checkedCount: number;
    rankedNodeCount: number;
    regionCount: number;
    webAccessibleCount: number;
    webRestrictedCount: number;
    webUnknownCount: number;
  } | null;
  rankings: Record<string, Array<{ name: string; latencyMs: number }>>;
  configs: ConfigState[];
  shadowrocket: ShadowScenarioState[];
  hiddenByLimitCheck: HiddenByLimitCheck | null;
  commandLog: CommandLogEntry[];
}

interface HarnessState {
  schemaVersion: 1;
  harness: 'proxyhub-device-harness';
  mode: HarnessMode;
  note: string;
  startedAt: string;
  updatedAt: string;
  stateDir: string;
  dataDir: string;
  lanIp: string;
  lanIps: string[];
  /** HTTPS 监听端口；纯 HTTP 模式下为 0（未启动 HTTPS）。 */
  httpsPort: number;
  /** 外部入口端口：HTTPS 模式下为 CA 辅助 HTTP 端口，纯 HTTP 模式下为完整反向代理端口。 */
  httpPort: number;
  baseUrl: string;
  adminUrl: string;
  adminPassword: string;
  adminInit: string;
  ca: CaState | null;
  urlRewrite: UrlRewriteInfo | null;
  control: ControlState;
  scenario: ScenarioState;
}

interface CommandResponse {
  ok: true;
  command: string;
  message: string;
  summary?: unknown;
  state?: HarnessState;
}

interface ControlResult {
  response: CommandResponse;
  stop?: boolean;
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function utcNow(): string {
  return new Date().toISOString();
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function sha256Base64Url(data: string): string {
  return createHash('sha256').update(data).digest('base64url');
}

function redactSensitiveText(input: string): string {
  let out = input;
  out = out.replace(/(\/sub\/(?:clash|qx|config|provider|rocket)\/)[A-Za-z0-9_-]+/g, '$1[REDACTED]');
  out = out.replace(
    /([?&](?:token|access_token|key|api_key|secret|password|pwd|auth)=)[^&#\s"'<>]*/gi,
    '$1[REDACTED]',
  );
  out = out.replace(/ss:\/\/[^@\s]+@/g, 'ss://[REDACTED]@');
  return out;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function xmlEscape(text: string): string {
  return escapeHtml(text);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureDirectory(dir: string, mode = 0o700): void {
  mkdirSync(dir, { recursive: true, mode });
  try {
    chmodSync(dir, mode);
  } catch {
    // 权限设置尽力而为（部分文件系统不支持）。
  }
}

function safeReadJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

// ---------------------------------------------------------------------------
// 节点行为（与 PH26 同类推导，不访问真实网络）
// ---------------------------------------------------------------------------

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
      reason: unknownReasonOf(node.gemini?.unknown_reason) as
        | 'timeout'
        | 'captcha'
        | 'login_intercept'
        | 'page'
        | 'load_failed',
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
  if ((node.latency_error !== null && node.latency_error !== undefined) || latency === undefined) {
    return { kind: 'latency_failed', egressIp, regionCode };
  }
  return { kind: 'accessible', egressIp, regionCode, latencyMs: latency };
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
    if (idx < 0) throw new Error('QX Server Remote 行缺少 tag');
    let tag = line.slice(idx + 4);
    const comma = tag.indexOf(',');
    if (comma >= 0) tag = tag.slice(0, comma);
    return tag.trim();
  });
}

// ---------------------------------------------------------------------------
// LAN IP 探测
// ---------------------------------------------------------------------------

function detectLanIps(): { primary: string; all: string[] } {
  const interfaces = networkInterfaces();
  const candidates: Array<{ name: string; address: string }> = [];
  for (const [name, infos] of Object.entries(interfaces)) {
    for (const info of infos ?? []) {
      if (info.internal) continue;
      const family = String(info.family);
      if (family !== 'IPv4' && family !== '4') continue;
      const address = info.address;
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(address)) continue;
      if (address.startsWith('169.254.')) continue;
      candidates.push({ name, address });
    }
  }
  const score = (name: string): number => {
    if (/^en\d+$/.test(name)) return 0;
    if (/^(eth|wlan)/i.test(name)) return 1;
    if (/^(utun|tun|tap|awdl|llw|bridge|docker|veth|zt)/i.test(name)) return 9;
    return 5;
  };
  candidates.sort((a, b) => score(a.name) - score(b.name) || a.name.localeCompare(b.name));
  if (candidates.length === 0) {
    throw new Error('未检测到非回环 IPv4 LAN 地址；请连接局域网后重试，或使用 --lan-ip 指定');
  }
  const primary = candidates[0]!.address;
  const all = [...new Set(candidates.map((item) => item.address))];
  return { primary, all };
}

function isValidIPv4(value: string): boolean {
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

// ---------------------------------------------------------------------------
// 测试 CA / 服务器证书 / iOS 描述文件
// ---------------------------------------------------------------------------

interface CertBundle {
  caPem: Buffer;
  caFingerprint256: string;
  caCn: string;
  serverKeyPem: string;
  serverCertPem: string;
  subjectAltName: string;
  caCertPath: string;
  caKeyPath: string;
  serverCertPath: string;
  serverKeyPath: string;
}

function generateTestCertificates(certDir: string, sanIps: string[], runId: string): CertBundle {
  ensureDirectory(certDir, 0o700);
  const caKeyPath = path.join(certDir, 'ca.key');
  const caCertPath = path.join(certDir, 'ca.crt');
  const serverKeyPath = path.join(certDir, 'server.key');
  const serverCsrPath = path.join(certDir, 'server.csr');
  const serverCertPath = path.join(certDir, 'server.crt');
  const extPath = path.join(certDir, 'server.ext.cnf');
  const caCn = `ProxyHub Device Harness Test CA ${runId}`;
  const openssl = (args: string[]): void => {
    try {
      execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      const stderr =
        error !== null && typeof error === 'object' && 'stderr' in error
          ? String((error as { stderr?: Buffer | string }).stderr ?? '')
          : '';
      throw new Error(`openssl 执行失败：${redactSensitiveText(stderr.trim() || String(error))}`);
    }
  };
  openssl([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    caKeyPath,
    '-out',
    caCertPath,
    '-days',
    '2',
    '-subj',
    `/CN=${caCn}`,
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
    '-addext',
    'subjectKeyIdentifier=hash',
    '-addext',
    'authorityKeyIdentifier=keyid:always',
  ]);
  const ipSet = [...new Set([...sanIps, '127.0.0.1'])];
  const sanEntries = [...ipSet.map((ip) => `IP:${ip}`), 'DNS:localhost'];
  const subjectAltName = sanEntries.join(',');
  writeFileSync(
    extPath,
    [
      'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      `subjectAltName=${subjectAltName}`,
      'subjectKeyIdentifier=hash',
      'authorityKeyIdentifier=keyid,issuer',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  openssl([
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    serverKeyPath,
    '-out',
    serverCsrPath,
    '-subj',
    `/CN=${sanIps[0] ?? 'proxyhub-harness'}`,
  ]);
  openssl([
    'x509',
    '-req',
    '-in',
    serverCsrPath,
    '-CA',
    caCertPath,
    '-CAkey',
    caKeyPath,
    '-CAcreateserial',
    '-out',
    serverCertPath,
    '-days',
    '2',
    '-extfile',
    extPath,
  ]);
  for (const file of [caKeyPath, serverKeyPath]) chmodSync(file, 0o600);
  for (const file of [caCertPath, serverCertPath, extPath]) chmodSync(file, 0o600);
  const caPem = readFileSync(caCertPath);
  const serverCertPem = readFileSync(serverCertPath, 'utf8');
  const serverKeyPem = readFileSync(serverKeyPath, 'utf8');
  const caX509 = new X509Certificate(caPem);
  const serverX509 = new X509Certificate(serverCertPem);
  if (!serverX509.verify(caX509.publicKey)) {
    throw new Error('服务器证书未通过测试 CA 校验');
  }
  const expectedSan = `IP Address:${sanIps[0]}`;
  if (serverX509.subjectAltName === undefined || !serverX509.subjectAltName.includes(expectedSan)) {
    throw new Error(`服务器证书 SAN 缺少当前 LAN IP（${expectedSan}）`);
  }
  return {
    caPem,
    caFingerprint256: caX509.fingerprint256,
    caCn,
    serverKeyPem,
    serverCertPem,
    subjectAltName: serverX509.subjectAltName ?? subjectAltName,
    caCertPath,
    caKeyPath,
    serverCertPath,
    serverKeyPath,
  };
}

function buildMobileConfig(caPem: Buffer, caCn: string, runId: string): Buffer {
  const derBase64 = new X509Certificate(caPem).raw.toString('base64');
  const certUuid = randomUUID().toUpperCase();
  const profileUuid = randomUUID().toUpperCase();
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>PayloadContent</key>',
    '  <array>',
    '    <dict>',
    '      <key>PayloadCertificateFileName</key>',
    '      <string>proxyhub-device-harness-ca.crt</string>',
    '      <key>PayloadContent</key>',
    `      <data>${derBase64}</data>`,
    '      <key>PayloadDescription</key>',
    '      <string>ProxyHub 真机验证临时测试 CA（仅本次局域网测试；测完请删除）</string>',
    '      <key>PayloadDisplayName</key>',
    `      <string>${xmlEscape(caCn)}</string>`,
    '      <key>PayloadIdentifier</key>',
    `      <string>local.proxyhub.harness.ca.${xmlEscape(runId)}</string>`,
    '      <key>PayloadType</key>',
    '      <string>com.apple.security.root</string>',
    '      <key>PayloadUUID</key>',
    `      <string>${certUuid}</string>`,
    '      <key>PayloadVersion</key>',
    '      <integer>1</integer>',
    '    </dict>',
    '  </array>',
    '  <key>PayloadDisplayName</key>',
    `  <string>ProxyHub 真机验证测试 CA（临时 ${xmlEscape(runId)}）</string>`,
    '  <key>PayloadIdentifier</key>',
    `  <string>local.proxyhub.harness.profile.${xmlEscape(runId)}</string>`,
    '  <key>PayloadOrganization</key>',
    '  <string>ProxyHub 本地验证</string>',
    '  <key>PayloadRemovalDisallowed</key>',
    '  <false/>',
    '  <key>PayloadType</key>',
    '  <string>Configuration</string>',
    '  <key>PayloadUUID</key>',
    `  <string>${profileUuid}</string>`,
    '  <key>PayloadVersion</key>',
    '  <integer>1</integer>',
    '  <key>Description</key>',
    '  <string>仅用于 ProxyHub 真机验证测试台的临时根证书。请勿保留在常用设备上。</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
  return Buffer.from(xml, 'utf8');
}

// ---------------------------------------------------------------------------
// 二维码 PNG（复用前端 qr.ts 编码器 + 本脚本最小 PNG 输出）
// ---------------------------------------------------------------------------

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function renderQrPng(payload: string, scale = 8, quiet = 4): Buffer {
  const matrix = encodeQr(payload);
  const extent = matrix.size + quiet * 2;
  const size = extent * scale;
  const rowBytes = size + 1;
  const raw = Buffer.alloc(rowBytes * size, 255);
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0; // filter type: None
    const moduleY = Math.floor(y / scale) - quiet;
    for (let x = 0; x < size; x += 1) {
      const moduleX = Math.floor(x / scale) - quiet;
      const dark =
        moduleY >= 0 &&
        moduleX >= 0 &&
        moduleY < matrix.size &&
        moduleX < matrix.size &&
        matrix.modules[moduleY]?.[moduleX] === true;
      raw[rowStart + 1 + x] = dark ? 0 : 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // color type: grayscale
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const idat = deflateSync(raw, { level: 9 });
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// HTTP 客户端（对局域网 HTTPS 基址做严格 CA 校验，内部驱动受控应用）
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  text: string;
  json: unknown;
  contentType: string | null;
}

function headerValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

function apiErrorMessage(res: HttpResult): string {
  const json = res.json;
  if (json !== null && typeof json === 'object' && 'error' in json) {
    const error = (json as { error?: { message?: unknown; code?: unknown } }).error;
    if (error !== undefined && typeof error.message === 'string') {
      return `${error.message}（${String(error.code ?? 'ERROR')}）`;
    }
  }
  return res.text.trim().slice(0, 200) || `HTTP ${res.status}`;
}

class AdminClient {
  baseUrl: string;
  ca: Buffer | null;
  cookie: string | null = null;

  constructor(baseUrl: string, ca: Buffer | null = null) {
    this.baseUrl = baseUrl;
    this.ca = ca;
  }

  request(
    method: string,
    target: string,
    options: {
      json?: unknown;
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
    }
    if (payload !== null) headers['Content-Length'] = String(payload.length);

    return new Promise((resolve, reject) => {
      const isHttps = url.protocol === 'https:';
      const onResponse = (res: IncomingMessage): void => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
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
      };
      const requestOptions = {
        host: url.hostname,
        port: Number(url.port || (isHttps ? '443' : '80')),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        agent: false,
      };
      const req = isHttps
        ? httpsRequest(
            { ...requestOptions, ca: this.ca ?? undefined, rejectUnauthorized: true },
            onResponse,
          )
        : httpRequest(requestOptions, onResponse);
      req.on('error', (error) => {
        reject(
          new Error(
            `请求失败：${method} ${redactSensitiveText(url.pathname)}（${error.message}）`,
          ),
        );
      });
      req.setTimeout(30_000, () => {
        req.destroy(new Error(`请求超时：${method} ${redactSensitiveText(url.pathname)}`));
      });
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  get(target: string): Promise<HttpResult> {
    return this.request('GET', target);
  }

  post(target: string, json: unknown, idempotencyKey?: string): Promise<HttpResult> {
    return this.request('POST', target, {
      json,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
  }

  put(target: string, json: unknown): Promise<HttpResult> {
    return this.request('PUT', target, { json });
  }

  del(target: string, json: unknown): Promise<HttpResult> {
    return this.request('DELETE', target, { json });
  }

  async login(password: string): Promise<void> {
    this.cookie = null;
    const res = await this.post('/api/sessions', { password, remember: false });
    if (res.status !== 200) {
      throw new Error(`管理员测试密码登录失败（HTTP ${res.status}）：${apiErrorMessage(res)}`);
    }
    if (this.cookie === null) throw new Error('登录成功但未收到管理会话 Cookie');
  }
}

function expectStatus(res: HttpResult, expected: number, label: string): void {
  if (res.status !== expected) {
    throw new Error(`${label}失败（期望 HTTP ${expected}，实际 ${res.status}）：${apiErrorMessage(res)}`);
  }
}

// ---------------------------------------------------------------------------
// 监听服务：HTTPS 反向代理、HTTP CA 辅助入口、本地控制端口
// ---------------------------------------------------------------------------

interface ProxyFront {
  server: HttpServer | HttpsServer;
  port: number;
  setTargetPort(port: number | null): void;
}

interface ProxyForwardRewrite {
  productBaseUrl: string;
  externalBaseUrl: string;
}

function listenServer(
  server: HttpServer | HttpsServer,
  port: number,
  host: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(new Error(`端口监听失败（${host}:${port}）：${error.message}`));
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('端口获取失败'));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server: HttpServer | HttpsServer | null): Promise<void> {
  if (server === null) return Promise.resolve();
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  return new Promise((resolve) => {
    server.close(() => resolve());
    // 极端情况下 close 回调可能因残留连接不触发，限时兜底。
    setTimeout(resolve, 500);
  });
}

function replaceAllBuffer(input: Buffer, search: Buffer, replacement: Buffer): Buffer {
  if (search.length === 0) return input;
  const chunks: Buffer[] = [];
  let position = 0;
  for (;;) {
    const index = input.indexOf(search, position);
    if (index < 0) {
      chunks.push(input.subarray(position));
      break;
    }
    chunks.push(input.subarray(position, index), replacement);
    position = index + search.length;
  }
  return Buffer.concat(chunks);
}

/**
 * 纯 HTTP 测试模式的代理层请求头适配：
 * 产品仍以内部可信 HTTPS 基址做同源来源校验；仅当 Origin / Referer 精确等于外部 HTTP
 * 测试基址时映射为产品内部基址，其他来源保持原样并继续由产品拒绝（跨站仍 403）。
 */
function adaptPlainHttpRequestHeaders(
  req: IncomingMessage,
  rewrite: ProxyForwardRewrite,
): Record<string, string | string[] | undefined> {
  const headers: Record<string, string | string[] | undefined> = { ...req.headers };
  try {
    const externalOrigin = new URL(rewrite.externalBaseUrl).origin;
    const productOrigin = new URL(rewrite.productBaseUrl).origin;
    const origin = headers.origin;
    if (typeof origin === 'string' && origin.trim() !== '') {
      try {
        if (new URL(origin.trim()).origin === externalOrigin) headers.origin = productOrigin;
      } catch {
        // 非法 Origin 原样转发给产品校验。
      }
    }
    const referer = headers.referer;
    if (
      typeof referer === 'string' &&
      (referer === rewrite.externalBaseUrl ||
        referer.startsWith(`${rewrite.externalBaseUrl}/`) ||
        referer.startsWith(`${rewrite.externalBaseUrl}?`))
    ) {
      headers.referer = `${rewrite.productBaseUrl}${referer.slice(rewrite.externalBaseUrl.length)}`;
    }
  } catch {
    // 极端情况下保持原请求头，由产品自行校验。
  }
  return headers;
}

function stripSecureCookies(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = { ...headers };
  const setCookie = out['set-cookie'];
  if (setCookie !== undefined) {
    const strip = (value: string): string => value.replace(/;\s*Secure\b/gi, '');
    out['set-cookie'] = Array.isArray(setCookie) ? setCookie.map(strip) : strip(setCookie);
  }
  return out;
}

interface ReverseProxyOptions {
  kind: 'https' | 'http';
  port: number;
  key?: string;
  cert?: string;
  harnessRoute: (req: IncomingMessage, res: ServerResponse, pathname: string) => boolean;
  getRewrite?: () => ProxyForwardRewrite | null;
}

function startReverseProxy(options: ReverseProxyOptions): Promise<ProxyFront> {
  let targetPort: number | null = null;
  const label = options.kind === 'https' ? 'HTTPS' : 'HTTP';
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const pathname = new URL(req.url ?? '/', 'http://harness.local').pathname;
    if (pathname === '/__harness' || pathname.startsWith('/__harness/')) {
      options.harnessRoute(req, res, pathname);
      return;
    }
    if (targetPort === null) {
      res.writeHead(503, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('ProxyHub 测试台实例尚未就绪或正在重启，请稍后重试。\n');
      return;
    }
    const rewrite = options.getRewrite === undefined ? null : options.getRewrite();
    const headers = rewrite === null ? req.headers : adaptPlainHttpRequestHeaders(req, rewrite);
    const upstream = httpRequest(
      {
        host: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: req.url,
        headers,
        agent: false,
      },
      (upRes) => {
        const status = upRes.statusCode ?? 502;
        if (rewrite === null) {
          res.writeHead(status, upRes.headers);
          upRes.pipe(res);
          return;
        }
        const responseHeaders = stripSecureCookies(upRes.headers);
        // 仅纯 HTTP 测试模式改写：
        // 1) GET /sub/config/* 200 响应体的内部可信 HTTPS 基址 -> 外部 HTTP 基址；
        // 2) /api/* 的 2xx JSON 响应体同样替换（使管理界面展示/复制到的订阅地址为 HTTP）。
        // 其他 /sub/* 响应逐字节透传，不改写。
        const contentType = String(upRes.headers['content-type'] ?? '');
        const shouldRewriteConfigBody =
          req.method === 'GET' &&
          pathname.startsWith('/sub/config/') &&
          status === 200 &&
          upRes.headers['content-encoding'] === undefined;
        const shouldRewriteApiJsonBody =
          pathname.startsWith('/api/') &&
          status >= 200 &&
          status < 300 &&
          contentType.includes('application/json') &&
          upRes.headers['content-encoding'] === undefined;
        if (!shouldRewriteConfigBody && !shouldRewriteApiJsonBody) {
          res.writeHead(status, responseHeaders);
          upRes.pipe(res);
          return;
        }
        const chunks: Buffer[] = [];
        upRes.on('data', (chunk: Buffer) => chunks.push(chunk));
        upRes.on('end', () => {
          const original = Buffer.concat(chunks);
          const transformed = replaceAllBuffer(
            original,
            Buffer.from(rewrite.productBaseUrl, 'utf8'),
            Buffer.from(rewrite.externalBaseUrl, 'utf8'),
          );
          delete responseHeaders['content-length'];
          delete responseHeaders['transfer-encoding'];
          delete responseHeaders['content-encoding'];
          responseHeaders['content-length'] = String(transformed.length);
          res.writeHead(status, responseHeaders);
          res.end(transformed);
        });
        upRes.on('error', (error) => {
          process.stderr.write(`代理改写读取上游失败：${redactSensitiveText(error.message)}\n`);
          res.destroy();
        });
      },
    );
    upstream.on('error', (error) => {
      process.stderr.write(`${label} 代理上游错误：${redactSensitiveText(error.message)}\n`);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      }
      res.end('上游暂不可用');
    });
    req.on('aborted', () => upstream.destroy());
    req.pipe(upstream);
  };
  const server =
    options.kind === 'https'
      ? createHttpsServer({ key: options.key ?? '', cert: options.cert ?? '' }, handler)
      : createHttpServer(handler);
  return listenServer(server, options.port, '0.0.0.0').then((actualPort) => ({
    server,
    port: actualPort,
    setTargetPort(next: number | null) {
      targetPort = next;
    },
  }));
}

interface ControlServerHandle {
  server: HttpServer;
  port: number;
  token: string;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function readRequestBody(req: IncomingMessage, limitBytes = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('控制请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

// ---------------------------------------------------------------------------
// 预期结果推导（来自脱敏 fixtures）
// ---------------------------------------------------------------------------

interface ExpectedOverview {
  round1Limit1: Record<string, string[]>;
  round2Limit1: Record<string, string[]>;
  round1Limit5: Record<string, string[]>;
  round2Limit5: Record<string, string[]>;
  round1Limit10Counts: Record<string, number>;
  round2Limit10Counts: Record<string, number>;
  round1Stats: FixtureDataset['expected_round']['summary'];
  round2Stats: FixtureDataset['expected_round']['summary'];
  sg03Replacement: string | null;
  pathExplicitLine: string | null;
}

function selectedByLimit(dataset: FixtureDataset, base: FixtureDataset, limit: number): Record<string, string[]> {
  const entry = dataset.expected_round.at_limits[String(limit)];
  if (entry === undefined) return {};
  const nameById = new Map(base.nodes.map((node) => [node.node_id, node.name]));
  const out: Record<string, string[]> = {};
  for (const [region, value] of Object.entries(entry.per_region)) {
    out[region.toUpperCase()] = value.node_ids.map((id) => nameById.get(id) ?? id);
  }
  return out;
}

function selectedCountsByRegion(dataset: FixtureDataset, limit: number): Record<string, number> {
  const entry = dataset.expected_round.at_limits[String(limit)];
  if (entry === undefined) return {};
  return Object.fromEntries(
    Object.entries(entry.per_region).map(([region, value]) => [region.toUpperCase(), value.node_ids.length]),
  );
}

function computeExpectedOverview(
  dataset: FixtureDataset,
  datasetRound2: FixtureDataset,
  templates: TemplateSpec[],
): ExpectedOverview {
  const sg03 = dataset.nodes.find((node) => node.name === '新加坡 03');
  let sg03Replacement: string | null = null;
  if (sg03 !== undefined) {
    const candidate = dataset.nodes
      .filter(
        (node) =>
          node.node_id !== sg03.node_id &&
          node.exit_ip_after !== null &&
          node.exit_ip_after === sg03.exit_ip_after &&
          node.exit_ip_before === node.exit_ip_after &&
          node.gemini?.verdict === 'accessible' &&
          (node.latency_error === null || node.latency_error === undefined),
      )
      .sort((a, b) => (a.latency_ms ?? 0) - (b.latency_ms ?? 0))[0];
    sg03Replacement = candidate?.name ?? null;
  }
  const explicit = templates.find((spec) => spec.key === 'clashExplicit');
  const explicitText = explicit?.templateBytes.toString('utf8') ?? '';
  const pathMatch = /^\s*path:\s*(.+)$/m.exec(explicitText);
  return {
    round1Limit1: selectedByLimit(dataset, dataset, 1),
    round2Limit1: selectedByLimit(datasetRound2, dataset, 1),
    round1Limit5: selectedByLimit(dataset, dataset, 5),
    round2Limit5: selectedByLimit(datasetRound2, dataset, 5),
    round1Limit10Counts: selectedCountsByRegion(dataset, 10),
    round2Limit10Counts: selectedCountsByRegion(datasetRound2, 10),
    round1Stats: dataset.expected_round.summary,
    round2Stats: datasetRound2.expected_round.summary,
    sg03Replacement,
    pathExplicitLine: pathMatch === null ? null : pathMatch[0].trim(),
  };
}

// ---------------------------------------------------------------------------
// 主测试台类
// ---------------------------------------------------------------------------

interface HarnessOptions {
  stateDir: string;
  explicitStateDir: boolean;
  keepState: boolean;
  plainHttp: boolean;
  port: number;
  httpPort: number;
  lanIpOverride?: string;
}

interface HarnessApp {
  app: FastifyInstance;
  delegate: ControlledExecutorHandle;
  port: number;
}

const NODE_ALIASES: Record<string, string> = {
  tokyo03: '东京 03',
  'tokyo 03': '东京 03',
  jp03: '东京 03',
  东京03: '东京 03',
  singapore03: '新加坡 03',
  'singapore 03': '新加坡 03',
  sg03: '新加坡 03',
  新加坡03: '新加坡 03',
};

class Harness {
  options: HarnessOptions;
  stateDir: string;
  dataDir: string;
  certDir: string;
  qrDir: string;
  options_keepState: boolean;
  cleanupOnExit: boolean;
  plainHttp: boolean;
  logicalHttpsPort: number;
  /** 产品内部使用的可信 HTTPS 基址；HTTPS 模式等于 baseUrl，纯 HTTP 模式仅用于链接生成与改写。 */
  productBaseUrl = '';

  dataset: FixtureDataset;
  datasetRound2: FixtureDataset;
  nodeById: Map<string, FixtureNode>;
  round2Latency: Map<string, number>;
  expected: ExpectedOverview;

  runId: string;
  timeTag: string;
  lanIp: string;
  lanIps: string[];
  httpsPort = 0;
  httpPort = 0;
  baseUrl = '';
  certs: CertBundle | null = null;
  caMobileconfig: Buffer | null = null;
  caPem: Buffer | null = null;
  state: HarnessState;
  client: AdminClient;
  fetchStub: ReturnType<typeof createFetchStub>;

  front: ProxyFront | null = null;
  httpHelper: HttpServer | null = null;
  controlServer: HttpServer | null = null;
  controlToken = '';
  appHandle: HarnessApp | null = null;
  stopping = false;
  commandChain: Promise<unknown> = Promise.resolve();

  constructor(options: HarnessOptions) {
    this.options = options;
    this.stateDir = options.stateDir;
    this.dataDir = path.join(options.stateDir, 'data');
    this.certDir = path.join(options.stateDir, 'certs');
    this.qrDir = path.join(options.stateDir, 'qr');
    this.options_keepState = options.keepState;
    this.cleanupOnExit = !options.explicitStateDir && !options.keepState;
    this.plainHttp = options.plainHttp;
    this.logicalHttpsPort = options.port === 0 ? DEFAULT_HTTPS_PORT : options.port;

    this.dataset = safeReadJson<FixtureDataset>(BASE_FIXTURE_FILE);
    const round2Raw = safeReadJson<FixtureDataset>(ROUND2_FIXTURE_FILE);
    this.datasetRound2 = {
      ...round2Raw,
      nodes: this.dataset.nodes,
      sources: this.dataset.sources,
    };
    this.nodeById = new Map(this.dataset.nodes.map((node) => [node.node_id, node]));
    this.round2Latency = new Map(
      (round2Raw.changes ?? []).map((change) => [change.node_id, change.latency_ms]),
    );

    const detected = detectLanIps();
    if (options.lanIpOverride !== undefined) {
      if (!isValidIPv4(options.lanIpOverride)) {
        throw new Error(`--lan-ip 无效：${options.lanIpOverride}`);
      }
      this.lanIp = options.lanIpOverride;
      this.lanIps = [...new Set([options.lanIpOverride, ...detected.all])];
    } else {
      this.lanIp = detected.primary;
      this.lanIps = detected.all;
    }

    const now = new Date();
    this.timeTag = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    this.runId = `${this.timeTag}-${randomBytes(3).toString('hex')}`;
    ensureDirectory(this.stateDir, 0o700);
    ensureDirectory(this.qrDir, 0o700);
    if (!this.plainHttp) {
      ensureDirectory(this.certDir, 0o700);
      this.certs = generateTestCertificates(this.certDir, [this.lanIp, ...this.lanIps], this.runId);
      this.caPem = this.certs.caPem;
      this.caMobileconfig = buildMobileConfig(this.caPem, this.certs.caCn, this.runId);
      writeFileSync(path.join(this.certDir, 'ca.mobileconfig'), this.caMobileconfig, { mode: 0o600 });
    }

    this.fetchStub = createFetchStub(
      Object.fromEntries(
        this.dataset.sources.map((source) => [
          source.url,
          readFileSync(path.join(FIXTURES, source.clash_subscription), 'utf8'),
        ]),
      ),
    );

    // 状态骨架：端口/URL 在监听后回填。
    const adminPassword = `ph-harness-${randomBytes(12).toString('base64url')}`;
    this.state = {
      schemaVersion: 1,
      harness: 'proxyhub-device-harness',
      mode: this.plainHttp ? 'plain-http' : 'https',
      note: this.plainHttp ? PLAIN_HTTP_NOTE : HARNESS_NOTE,
      startedAt: utcNow(),
      updatedAt: utcNow(),
      stateDir: this.stateDir,
      dataDir: this.dataDir,
      lanIp: this.lanIp,
      lanIps: this.lanIps,
      httpsPort: 0,
      httpPort: 0,
      baseUrl: '',
      adminUrl: '',
      adminPassword,
      adminInit: 'pending',
      ca:
        this.plainHttp || this.certs === null
          ? null
          : {
              cn: this.certs.caCn,
              fingerprint256: this.certs.caFingerprint256,
              crtPath: path.join(this.certDir, 'ca.crt'),
              mobileconfigPath: path.join(this.certDir, 'ca.mobileconfig'),
              caHttpUrl: '',
              caHttpsUrl: '',
              profileHttpUrl: '',
              profileHttpsUrl: '',
            },
      urlRewrite: null,
      control: { url: '', token: '' },
      scenario: {
        round: 'round1',
        empty: false,
        ineligibleNodes: [],
        homeLimit: 10,
        appRestarts: 0,
        lastPublishLabel: '未发布',
        lastTaskId: null,
        lastPublishAt: null,
        homeState: null,
        stats: null,
        rankings: {},
        configs: [],
        shadowrocket: [],
        hiddenByLimitCheck: null,
        commandLog: [],
      },
    };
    this.client = new AdminClient('https://placeholder.invalid', null);
    this.expected = computeExpectedOverview(this.dataset, this.datasetRound2, TEMPLATE_SPECS);
  }

  // ---- 生命周期 -----------------------------------------------------------

  async start(): Promise<void> {
    if (this.plainHttp) {
      // 纯 HTTP 测试模式：不生成 CA、不启动 HTTPS；单个 HTTP 反向代理提供全部测试入口。
      this.productBaseUrl = `https://${this.lanIp}:${this.logicalHttpsPort}`;
      const rewriteState: { from: string; to: string } = { from: this.productBaseUrl, to: '' };
      this.front = await startReverseProxy({
        kind: 'http',
        port: this.options.httpPort,
        harnessRoute: (req, res, pathname) => {
          this.handleHarnessRoute(req, res, pathname, false);
        },
        getRewrite: () =>
          rewriteState.to === ''
            ? null
            : { productBaseUrl: rewriteState.from, externalBaseUrl: rewriteState.to },
      });
      this.httpPort = this.front.port;
      this.baseUrl = `http://${this.lanIp}:${this.httpPort}`;
      rewriteState.to = this.baseUrl;
      this.client = new AdminClient(this.baseUrl, null);
    } else {
      const httpHelper = createHttpServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://harness.local').pathname;
        if (this.handleHarnessRoute(req, res, pathname, false)) return;
        if (req.method === 'GET' && (pathname === '/' || pathname === '/admin')) {
          const location = this.baseUrl !== '' ? this.baseUrl : '/__harness/';
          res.writeHead(302, { Location: `${location}/`, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('仅提供 ProxyHub 真机验证测试台 CA 下载；管理首页请通过 HTTPS 访问。\n');
      });
      this.httpHelper = httpHelper;
      this.httpPort = await listenServer(httpHelper, this.options.httpPort, '0.0.0.0');

      if (this.certs === null) throw new Error('HTTPS 模式缺少测试证书');
      this.front = await startReverseProxy({
        kind: 'https',
        port: this.options.port,
        key: this.certs.serverKeyPem,
        cert: this.certs.serverCertPem,
        harnessRoute: (req, res, pathname) => {
          this.handleHarnessRoute(req, res, pathname, true);
        },
      });
      this.httpsPort = this.front.port;
      this.baseUrl = `https://${this.lanIp}:${this.httpsPort}`;
      this.productBaseUrl = this.baseUrl;
      this.client = new AdminClient(this.baseUrl, this.caPem);
    }

    this.updateEndpointState();

    this.controlToken = randomBytes(24).toString('base64url');
    this.controlServer = createHttpServer((req, res) => {
      void this.handleControlHttp(req, res);
    });
    const controlPort = await listenServer(this.controlServer, 0, '127.0.0.1');
    this.state.control = {
      url: `http://127.0.0.1:${controlPort}`,
      token: this.controlToken,
    };

    await this.bootstrapAll();
    this.writeState();
    process.stdout.write(this.renderStartupSummary());
  }

  updateEndpointState(): void {
    const st = this.state;
    st.lanIp = this.lanIp;
    st.lanIps = this.lanIps;
    st.mode = this.plainHttp ? 'plain-http' : 'https';
    st.baseUrl = this.baseUrl;
    st.adminUrl = `${this.baseUrl}/`;
    st.httpPort = this.httpPort;
    if (this.plainHttp) {
      st.httpsPort = 0;
      st.ca = null;
      st.urlRewrite = {
        from: this.productBaseUrl,
        to: this.baseUrl,
        paths: ['/sub/config/', '/api/* (2xx JSON)'],
        note: '仅测试台纯 HTTP 代理层改写：/sub/config/* 200 响应内嵌专属节点 URL 由产品内部可信 HTTPS 基址改写为外部 HTTP 基址；/api/* 2xx JSON 响应体同样替换该基址前缀以便管理界面展示/复制 HTTP 地址；其他 /sub/* 内容逐字节透传；产品代码未修改、未放宽 HTTPS 校验。',
      };
      return;
    }
    st.httpsPort = this.httpsPort;
    st.urlRewrite = null;
    if (this.certs === null) throw new Error('HTTPS 模式缺少测试证书状态');
    if (st.ca === null) {
      st.ca = {
        cn: this.certs.caCn,
        fingerprint256: this.certs.caFingerprint256,
        crtPath: path.join(this.certDir, 'ca.crt'),
        mobileconfigPath: path.join(this.certDir, 'ca.mobileconfig'),
        caHttpUrl: '',
        caHttpsUrl: '',
        profileHttpUrl: '',
        profileHttpsUrl: '',
      };
    }
    st.ca.crtPath = this.certs.caCertPath;
    st.ca.mobileconfigPath = path.join(this.certDir, 'ca.mobileconfig');
    st.ca.caHttpsUrl = `${this.baseUrl}/__harness/ca.crt`;
    st.ca.caHttpUrl = `http://${this.lanIp}:${this.httpPort}/__harness/ca.crt`;
    st.ca.profileHttpsUrl = `${this.baseUrl}/__harness/ca.mobileconfig`;
    st.ca.profileHttpUrl = `http://${this.lanIp}:${this.httpPort}/__harness/ca.mobileconfig`;
  }

  async shutdown(reason: string): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    process.stdout.write(`\n正在停止测试台（${reason}）…\n`);
    await closeServer(this.controlServer as HttpServer | null);
    this.controlServer = null;
    if (this.front !== null) {
      this.front.setTargetPort(null);
      await closeServer(this.front.server);
      this.front = null;
    }
    await closeServer(this.httpHelper);
    this.httpHelper = null;
    if (this.appHandle !== null) {
      try {
        await this.appHandle.app.close();
      } catch {
        // 关闭时忽略残留错误。
      }
      this.appHandle = null;
    }
    if (this.cleanupOnExit) {
      rmSync(this.stateDir, { recursive: true, force: true });
      process.stdout.write(
        `已删除临时状态目录（含${this.plainHttp ? '临时数据' : '临时数据与测试 CA'}）：${this.stateDir}\n`,
      );
    } else {
      process.stdout.write(
        `状态目录已保留：${this.stateDir}\n清理命令：rm -rf '${this.stateDir}'\n` +
          (this.plainHttp
            ? '纯 HTTP 测试模式未生成测试 CA；请移除客户端/设备中的测试配置并恢复备份。\n'
            : '另请按 HARNESS.md 从 iPhone 移除描述文件/信任设置，并从 macOS 钥匙串移除测试 CA（如已信任）。\n'),
      );
    }
  }

  // ---- 测试台专属路由（只存在于脚本层代理） -------------------------------

  handleHarnessRoute(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    secure: boolean,
  ): boolean {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      if (pathname.startsWith('/__harness')) {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('仅支持 GET\n');
        return true;
      }
      return false;
    }
    if (pathname === '/__harness' || pathname === '/__harness/') {
      this.sendHtml(res, this.renderLandingPage(secure), method === 'HEAD');
      return true;
    }
    if (pathname === '/__harness/ca.crt' || pathname === '/__harness/ca.mobileconfig') {
      if (this.plainHttp || this.caPem === null || this.caMobileconfig === null) {
        res.writeHead(404, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end('纯 HTTP 测试模式不生成测试 CA，无需安装描述文件或信任证书。\n');
        return true;
      }
      const isProfile = pathname === '/__harness/ca.mobileconfig';
      const body = isProfile ? this.caMobileconfig : Buffer.from(this.caPem);
      res.writeHead(200, {
        'Content-Type': isProfile ? 'application/x-apple-aspen-config' : 'application/x-x509-ca-cert',
        'Content-Disposition': isProfile
          ? 'attachment; filename="proxyhub-device-harness-ca.mobileconfig"'
          : 'attachment; filename="proxyhub-device-harness-ca.crt"',
        'Content-Length': String(body.length),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return true;
    }
    if (pathname === '/__harness/info') {
      const payload = this.plainHttp
        ? {
            harness: 'proxyhub-device-harness',
            mode: 'plain-http',
            note: '测试台专属信息端点；纯 HTTP 测试模式不生成测试 CA、不启动 HTTPS，仅限临时局域网验证。',
            lanIp: this.lanIp,
            httpsPort: 0,
            httpPort: this.httpPort,
            adminUrl: `${this.baseUrl}/`,
            internalProductBaseUrl: this.productBaseUrl,
            urlRewrite: this.state.urlRewrite,
          }
        : {
            harness: 'proxyhub-device-harness',
            mode: 'https',
            note: '测试台专属信息端点，仅由 verification 脚本层提供；不含令牌。',
            lanIp: this.lanIp,
            httpsPort: this.httpsPort,
            httpPort: this.httpPort,
            adminUrl: `${this.baseUrl}/`,
            caCn: this.certs?.caCn ?? '',
            caFingerprint256: this.certs?.caFingerprint256 ?? '',
            profileHttpUrl: this.state.ca?.profileHttpUrl ?? '',
            profileHttpsUrl: this.state.ca?.profileHttpsUrl ?? '',
          };
      const body = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(body.length),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return true;
    }
    if (pathname.startsWith('/__harness/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('测试台路径不存在\n');
      return true;
    }
    return false;
  }

  renderLandingPage(secure: boolean): string {
    const adminUrl = `${this.baseUrl}/`;
    if (this.plainHttp || this.state.ca === null || this.certs === null) {
      return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ProxyHub 真机验证测试台（纯 HTTP 测试模式）</title>
<style>
body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; margin: 0; padding: 24px; color: #162034; background: #f6f8fb; line-height: 1.65; }
main { max-width: 720px; margin: 0 auto; background: #fff; border-radius: 12px; padding: 24px; box-shadow: 0 2px 16px rgba(22,32,52,.08); }
h1 { font-size: 22px; margin-top: 0; }
a.button { display: inline-block; margin: 8px 0; padding: 10px 16px; border-radius: 8px; background: #162034; color: #fff; text-decoration: none; }
code { background: #eef1f6; padding: 1px 5px; border-radius: 4px; word-break: break-all; }
.warn { color: #8a4b00; background: #fff6e5; padding: 10px 12px; border-radius: 8px; }
</style>
</head>
<body>
<main>
<h1>ProxyHub 真机验证测试台（纯 HTTP 测试模式）</h1>
<p class="warn">仅限临时局域网真机验证，不得用于正式部署。本模式不生成测试 CA、不启动 HTTPS；iPhone/Mac 无需安装描述文件或信任任何证书，直接使用 http:// 地址即可。</p>
<h2>直接访问</h2>
<p>管理地址：<a class="button" href="${escapeHtml(adminUrl)}">${escapeHtml(adminUrl)}</a></p>
<p>管理员测试密码见测试台状态目录 <code>OPERATIONS.md</code>（不在页面展示）。</p>
<p>所有测试入口（/、/sub/*、/api/*、/__harness/*）均由同一 HTTP 反向代理提供。</p>
<p>完整配置与 API JSON 中的内部地址由测试台代理层从 <code>${escapeHtml(this.productBaseUrl)}</code> 改写为 <code>${escapeHtml(this.baseUrl)}</code>；其他 /sub/* 内容不变，产品代码未修改、未放宽 HTTPS 校验。</p>
<p><a href="/__harness/info">测试台信息 JSON</a></p>
</main>
</body>
</html>
`;
    }
    const ca = this.state.ca;
    const certs = this.certs;
    const profileHttp = ca.profileHttpUrl;
    const profileHttps = ca.profileHttpsUrl;
    const fingerprint = certs.caFingerprint256;
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ProxyHub 真机验证测试台</title>
<style>
body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; margin: 0; padding: 24px; color: #162034; background: #f6f8fb; line-height: 1.65; }
main { max-width: 720px; margin: 0 auto; background: #fff; border-radius: 12px; padding: 24px; box-shadow: 0 2px 16px rgba(22,32,52,.08); }
h1 { font-size: 22px; margin-top: 0; }
a.button { display: inline-block; margin: 8px 0; padding: 10px 16px; border-radius: 8px; background: #162034; color: #fff; text-decoration: none; }
code { background: #eef1f6; padding: 1px 5px; border-radius: 4px; word-break: break-all; }
.warn { color: #8a4b00; background: #fff6e5; padding: 10px 12px; border-radius: 8px; }
ol { padding-left: 20px; }
</style>
</head>
<body>
<main>
<h1>ProxyHub 真机验证测试台（临时）</h1>
<p class="warn">这是仅在本次验证期间运行的本地受控实例；测试 CA 通过局域网临时提供，请勿保留在常用设备上。测完请删除描述文件、关闭完全信任并停止测试台。</p>
<h2>1. 在 iPhone 安装并信任测试 CA</h2>
<ol>
<li>保持 iPhone 与 Mac 连接同一 Wi-Fi，用 Safari 打开：<br><code>${escapeHtml(profileHttp)}</code><br>或使用 HTTPS 地址：<code>${escapeHtml(profileHttps)}</code></li>
<li>允许下载描述文件后，打开 设置 → 通用 → VPN 与设备管理，安装「ProxyHub 真机验证测试 CA」描述文件（需输入锁屏密码）。</li>
<li>打开 设置 → 通用 → 关于本机 → 证书信任设置，对「${escapeHtml(certs.caCn)}」开启完全信任。</li>
</ol>
<p>CA 指纹（SHA-256）：<code>${escapeHtml(fingerprint)}</code></p>
<p><a class="button" href="${escapeHtml(profileHttp)}">下载测试 CA 描述文件（.mobileconfig）</a></p>
<p><a href="${escapeHtml(ca.caHttpUrl)}">下载 CA 证书（.crt）</a> · <a href="/__harness/info">测试台信息 JSON</a></p>
<h2>2. 打开管理首页</h2>
<p>管理地址：<a href="${escapeHtml(adminUrl)}">${escapeHtml(adminUrl)}</a>（管理员测试密码见测试台状态目录 <code>OPERATIONS.md</code>，不在页面展示）。</p>
<p>${secure ? '当前通过 HTTPS 测试台入口访问。' : '当前通过仅用于 CA 下载的 HTTP 入口访问；管理首页请使用 HTTPS。'}</p>
</main>
</body>
</html>
`;
  }

  sendHtml(res: ServerResponse, html: string, headOnly: boolean): void {
    const body = Buffer.from(html, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(headOnly ? undefined : body);
  }

  // ---- 应用实例与管理员 CLI -----------------------------------------------

  async initAdminViaCli(): Promise<void> {
    ensureDirectory(this.dataDir, 0o700);
    if (!existsSync(ADMIN_CLI)) {
      throw new Error(
        `未找到管理员 CLI 构建产物：${path.relative(REPO_ROOT, ADMIN_CLI)}。请先执行 pnpm build（或 pnpm --filter @proxyhub/server run build）。`,
      );
    }
    const env: NodeJS.ProcessEnv = { ...process.env, PROXYHUB_DATA_DIR: this.dataDir };
    const result = spawnSync(process.execPath, [ADMIN_CLI, 'init'], {
      env,
      input: `${this.state.adminPassword}\n${this.state.adminPassword}\n`,
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (result.error !== undefined) {
      throw new Error(`管理员 CLI 初始化执行失败：${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(
        `管理员 CLI 初始化失败（退出码 ${String(result.status)}）：${redactSensitiveText(
          `${result.stderr ?? ''}${result.stdout ?? ''}`.trim() || '无输出',
        )}`,
      );
    }
    this.state.adminInit = `${path.relative(REPO_ROOT, ADMIN_CLI)} init（临时数据目录 ${path.relative(this.stateDir, this.dataDir)}）`;
  }

  async createAppInstance(behaviors: Record<string, NodeBehavior>): Promise<HarnessApp> {
    const holder: { delegate: ControlledExecutorHandle | null } = { delegate: null };
    const config: ServerConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: this.dataDir,
      webDir: WEB_DIR,
      publicBaseUrl: this.productBaseUrl,
    };
    const app = await buildApp({
      config,
      sources: {
        fetchSubscription: this.fetchStub.fetcher,
        refreshBeforeTask: true,
      },
      scheduler: {
        executor: {
          run: (context) => {
            if (holder.delegate === null) throw new Error('受控执行器尚未初始化');
            return holder.delegate.executor.run(context);
          },
        },
      },
    });
    holder.delegate = createControlledExecutor(app.storage, behaviors);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === 'string') {
      await app.close();
      throw new Error('应用内部端口获取失败');
    }
    return { app, delegate: holder.delegate, port: address.port };
  }

  computeBehaviors(
    round: 'round1' | 'round2',
    empty: boolean,
    ineligible: Set<string>,
  ): Record<string, NodeBehavior> {
    const out: Record<string, NodeBehavior> = {};
    for (const node of this.dataset.nodes) {
      if (empty) {
        out[node.name] = {
          kind: 'restricted',
          egressIp: exitIpOfNode(node),
          regionCode: regionOfNode(node),
          reason: 'region_unsupported',
          latencyMs: 100,
        };
        continue;
      }
      if (ineligible.has(node.name)) {
        out[node.name] = {
          kind: 'restricted',
          egressIp: exitIpOfNode(node),
          regionCode: regionOfNode(node),
          reason: 'region_unsupported',
          latencyMs: typeof node.latency_ms === 'number' ? node.latency_ms : 100,
        };
        continue;
      }
      const override = round === 'round2' ? this.round2Latency.get(node.node_id) : undefined;
      out[node.name] = behaviorOfNode(node, override);
    }
    return out;
  }

  applyBehaviorsToDelegate(behaviors: Record<string, NodeBehavior>): void {
    if (this.appHandle === null) throw new Error('应用实例尚未启动');
    for (const [name, behavior] of Object.entries(behaviors)) {
      this.appHandle.delegate.setBehavior(name, behavior);
    }
  }

  // ---- 任务与快照 ---------------------------------------------------------

  async waitForIdle(): Promise<void> {
    if (this.appHandle === null) throw new Error('应用实例尚未启动');
    const app = this.appHandle.app;
    await app.scheduler.waitForIdle();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await app.scheduler.waitForIdle();
  }

  async runFullRound(label: string): Promise<{ taskId: string; snapshot: ApiHomeSnapshot }> {
    if (this.appHandle === null) throw new Error('应用实例尚未启动');
    const app = this.appHandle.app;
    const submit = await this.client.post('/api/tasks', { scope: { kind: 'full' } });
    expectStatus(submit, 202, `提交全量检测任务（${label}）`);
    const submitData = (submit.json as ApiSuccess<TaskSubmitResult>).data;
    const taskId = submitData.task?.task.id ?? '';
    if (taskId === '') throw new Error(`全量检测任务未创建（${label}）`);
    await this.waitForIdle();
    const started = Date.now();
    for (;;) {
      const view = app.scheduler.getTaskView(taskId);
      if (view !== null && view.task.status === 'completed') break;
      if (view !== null && (view.task.status === 'failed' || view.task.status === 'cancelled')) {
        throw new Error(`全量检测任务未正常完成（${label}）：${view.task.status}/${view.task.endReason ?? ''}`);
      }
      if (Date.now() - started > 60_000) {
        throw new Error(`等待全量检测任务完成超时（${label}）`);
      }
      await sleep(10);
    }
    await this.waitForIdle();
    const snapshotRes = await this.client.get('/api/home/snapshot');
    expectStatus(snapshotRes, 200, `读取首页快照（${label}）`);
    const snapshot = (snapshotRes.json as ApiSuccess<ApiHomeSnapshot>).data;
    return { taskId, snapshot };
  }

  updateFromSnapshot(snapshot: ApiHomeSnapshot, extras?: { taskId?: string; label?: string }): void {
    const sc = this.state.scenario;
    sc.homeLimit = snapshot.limit;
    sc.homeState = snapshot.state;
    sc.stats = {
      checkedCount: snapshot.stats.checkedCount,
      rankedNodeCount: snapshot.stats.rankedNodeCount,
      regionCount: snapshot.stats.regionCount,
      webAccessibleCount: snapshot.stats.webAccessibleCount,
      webRestrictedCount: snapshot.stats.webRestrictedCount,
      webUnknownCount: snapshot.stats.webUnknownCount,
    };
    const rankings: Record<string, Array<{ name: string; latencyMs: number }>> = {};
    for (const region of snapshot.regions) {
      rankings[region.regionCode] = region.nodes.map((node) => ({
        name: node.name,
        latencyMs: node.latencyMs,
      }));
    }
    sc.rankings = rankings;
    sc.lastPublishAt = snapshot.publishedAt;
    if (extras?.taskId !== undefined) sc.lastTaskId = extras.taskId;
    if (extras?.label !== undefined) sc.lastPublishLabel = extras.label;
  }

  async publishScenario(params: {
    round: 'round1' | 'round2';
    empty: boolean;
    ineligible: string[];
    label: string;
  }): Promise<ApiHomeSnapshot> {
    const behaviors = this.computeBehaviors(
      params.round,
      params.empty,
      new Set(params.ineligible),
    );
    this.applyBehaviorsToDelegate(behaviors);
    const { taskId, snapshot } = await this.runFullRound(params.label);
    this.state.scenario.round = params.round;
    this.state.scenario.empty = params.empty;
    this.state.scenario.ineligibleNodes = [...params.ineligible];
    this.updateFromSnapshot(snapshot, { taskId, label: params.label });
    await this.syncShadowLinks();
    return snapshot;
  }

  async getSnapshot(): Promise<ApiHomeSnapshot> {
    const res = await this.client.get('/api/home/snapshot');
    expectStatus(res, 200, '读取首页快照');
    return (res.json as ApiSuccess<ApiHomeSnapshot>).data;
  }

  // ---- 初始场景 -----------------------------------------------------------

  async bootstrapAll(): Promise<void> {
    await this.initAdminViaCli();
    this.appHandle = await this.createAppInstance(
      this.computeBehaviors('round1', false, new Set()),
    );
    this.front?.setTargetPort(this.appHandle.port);
    await this.client.login(this.state.adminPassword);
    await this.populateScenario();
  }

  async populateScenario(): Promise<void> {
    // 添加三份脱敏 fixtures 来源（内部使用 fetchStub，不访问网络）。
    for (const source of this.dataset.sources) {
      const res = await this.client.post('/api/sources', { name: source.name, url: source.url });
      expectStatus(res, 200, `添加 mock 来源「${source.name}」`);
      await this.waitForIdle();
    }
    this.state.scenario.configs = [];
    this.state.scenario.shadowrocket = [];
    this.state.scenario.hiddenByLimitCheck = null;
    await this.publishScenario({
      round: 'round1',
      empty: false,
      ineligible: [],
      label: 'initial-round1',
    });
    await this.createAllConfigs();
    await this.setHomeLimitInternal(10);

    // 小火箭「仅因上限隐藏仍有效」核对：上限 5 签发 → 上限 1 仍可读取 → 恢复首页上限 10。
    await this.setHomeLimitInternal(5);
    const tokyoScenario = await this.issueShadowLink('东京 03', 'tokyo03', 'initial-round1-limit5');
    await this.setHomeLimitInternal(1);
    const hiddenFetch = await this.client.get(tokyoScenario.current!.url);
    const hiddenSnapshot = await this.getSnapshot();
    const stillInFullRanking = hiddenSnapshot.regions
      .find((region) => region.regionCode.toLowerCase() === 'jp')
      ?.nodes.some((node) => node.name === '东京 03') ?? false;
    this.state.scenario.hiddenByLimitCheck = {
      node: '东京 03',
      issuedAtLimit: 5,
      hiddenAtLimit: 1,
      linkStatus: hiddenFetch.status,
      stillInFullRanking,
      verifiedAt: utcNow(),
    };
    await this.setHomeLimitInternal(10);
    await this.issueShadowLink('新加坡 03', 'singapore03', 'initial-round1');
    await this.syncShadowLinks();
  }

  /**
   * 纯 HTTP 测试模式：把产品基于内部可信 HTTPS 基址生成的地址改写为外部 HTTP 测试入口地址；
   * 仅用于测试台状态/输出与内部请求，产品代码与配置内容仍保持原校验逻辑。
   */
  toExternalUrl(raw: string): string {
    if (!this.plainHttp) return raw;
    if (raw.startsWith(this.productBaseUrl)) {
      return `${this.baseUrl}${raw.slice(this.productBaseUrl.length)}`;
    }
    return raw;
  }

  async createAllConfigs(): Promise<void> {
    const created: ConfigState[] = [];
    for (const spec of CONFIG_SPECS) {
      const template = TEMPLATE_BY_KEY.get(spec.templateKey);
      if (template === undefined) throw new Error(`缺少模板 ${spec.templateKey}`);
      const res = await this.client.post(
        '/api/config-subscriptions',
        {
          name: spec.name,
          client: template.client,
          template: {
            kind: 'upload',
            filename: template.filename,
            content: template.templateBytes.toString('utf8'),
          },
          targetId: template.targetId,
          regionLimit: spec.regionLimit,
        },
        randomUUID(),
      );
      expectStatus(res, 200, `创建配置「${spec.name}」`);
      const data = (res.json as ApiSuccess<ConfigSubscriptionMutationData>).data;
      const config: ConfigSubscriptionApiView = data.config;
      if (config.subscriptionUrl === null || config.providerUrl === null) {
        throw new Error(`配置「${spec.name}」未生成订阅地址`);
      }
      created.push({
        key: spec.key,
        name: spec.name,
        client: template.client,
        template: template.fixturePath,
        targetId: template.targetId,
        regionLimit: spec.regionLimit,
        configId: config.id,
        shortId: config.shortId,
        configUrl: this.toExternalUrl(config.subscriptionUrl),
        providerUrl: this.toExternalUrl(config.providerUrl),
        deleted: false,
        deletedAt: null,
        deletedEvidence: null,
      });
    }
    this.state.scenario.configs = created;
  }

  async setHomeLimitInternal(limit: number): Promise<void> {
    const res = await this.client.put('/api/preferences/home-limit', { limit });
    expectStatus(res, 200, `设置首页上限 ${limit}`);
    const snapshot = await this.getSnapshot();
    this.updateFromSnapshot(snapshot);
    this.state.scenario.homeLimit = snapshot.limit;
  }

  // ---- 小火箭链接与二维码 --------------------------------------------------

  findSnapshotNode(
    snapshot: ApiHomeSnapshot,
    nodeName: string,
  ): { sourceId: string; nodeKey: string; id: string } | null {
    for (const region of snapshot.regions) {
      for (const node of region.nodes) {
        if (node.name === nodeName) {
          const prefix = `${node.sourceId}:`;
          const nodeKey = node.id.startsWith(prefix) ? node.id.slice(prefix.length) : node.id;
          return { sourceId: node.sourceId, nodeKey, id: node.id };
        }
      }
    }
    return null;
  }

  shadowKeyForNode(nodeName: string): string {
    if (nodeName === '东京 03') return 'tokyo03';
    if (nodeName === '新加坡 03') return 'singapore03';
    const node = this.dataset.nodes.find((item) => item.name === nodeName);
    return node === undefined ? `node-${sha256Base64Url(nodeName).slice(0, 8)}` : `node-${node.node_id}`;
  }

  ensureShadowScenario(nodeName: string): ShadowScenarioState {
    const key = this.shadowKeyForNode(nodeName);
    let scenario = this.state.scenario.shadowrocket.find(
      (item) => item.key === key || item.nodeName === nodeName,
    );
    if (scenario === undefined) {
      scenario = {
        key,
        nodeName,
        nodeId: null,
        description:
          nodeName === '东京 03'
            ? '仅上限隐藏 / 主动撤销场景节点（JP 第 3 名）'
            : nodeName === '新加坡 03'
              ? '实际失去资格 / 恢复场景节点（SG 第 3 名）'
              : `单节点场景：${nodeName}`,
        current: null,
        history: [],
      };
      this.state.scenario.shadowrocket.push(scenario);
    }
    return scenario;
  }

  async verifyShadowSubscription(url: string, expectedPayload: string): Promise<void> {
    const res = await this.client.get(url);
    expectStatus(res, 200, '读取小火箭单节点订阅');
    const decoded = Buffer.from(res.text.trim(), 'base64').toString('utf8').trim();
    if (decoded !== expectedPayload) {
      throw new Error('小火箭订阅解码内容与服务端返回的二维码分享链接不一致');
    }
  }

  async issueShadowLink(
    nodeName: string,
    trackKey: string,
    reason: string,
  ): Promise<ShadowScenarioState> {
    const snapshot = await this.getSnapshot();
    const located = this.findSnapshotNode(snapshot, nodeName);
    if (located === null) {
      throw new Error(`节点「${nodeName}」当前不在完整排名中，无法签发小火箭单节点链接`);
    }
    const res = await this.client.post('/api/links/shadowrocket', {
      sourceId: located.sourceId,
      nodeKey: located.nodeKey,
    });
    if (res.status !== 200) {
      throw new Error(`签发小火箭单节点链接「${nodeName}」失败（HTTP ${res.status}）：${apiErrorMessage(res)}`);
    }
    const data = (res.json as ApiSuccess<ShadowrocketExportData>).data;
    if (!data.qrAvailable || data.qrPayload === null) {
      throw new Error(`节点「${nodeName}」当前不可生成二维码导入数据`);
    }
    const externalUrl = this.toExternalUrl(data.url);
    await this.verifyShadowSubscription(externalUrl, data.qrPayload);
    const scenario = this.ensureShadowScenario(nodeName);
    scenario.nodeId = located.id;
    const shortId = data.link.shortId;
    const relQrFile = path.posix.join('qr', `${scenario.key}-${shortId}.png`);
    const qrPath = path.join(this.stateDir, relQrFile);
    const png = renderQrPng(data.qrPayload);
    writeFileSync(qrPath, png, { mode: 0o600 });
    const qrPayloadSha256 = sha256Hex(data.qrPayload);

    const existingCurrent = scenario.current;
    if (
      existingCurrent !== null &&
      existingCurrent.linkId === data.link.id &&
      existingCurrent.valid &&
      data.reused
    ) {
      existingCurrent.qrPayload = data.qrPayload;
      existingCurrent.qrPayloadSha256 = qrPayloadSha256;
      existingCurrent.qrFile = relQrFile;
      existingCurrent.url = externalUrl;
      await this.syncShadowLinks();
      return scenario;
    }
    const entry: ShadowHistoryEntry = {
      linkId: data.link.id,
      shortId,
      url: externalUrl,
      qrPayload: data.qrPayload,
      qrPayloadSha256,
      qrFile: relQrFile,
      issuedAt: utcNow(),
      reason,
      status: 'valid',
      apiStatus: data.link.status,
      valid: true,
      revokedAt: null,
      revokedReason: null,
      httpStatusAfterChange: null,
    };
    scenario.history.push(entry);
    scenario.current = entry;
    await this.syncShadowLinks();
    return scenario;
  }

  async syncShadowLinks(): Promise<void> {
    const res = await this.client.get('/api/links?kind=shadowrocket_node&includeRevoked=true');
    expectStatus(res, 200, '读取小火箭已发链接列表');
    const views = (res.json as ApiSuccess<IssuedLinkApiView[]>).data;
    const byId = new Map(views.map((view) => [view.id, view]));
    for (const scenario of this.state.scenario.shadowrocket) {
      for (const entry of scenario.history) {
        const view = byId.get(entry.linkId);
        if (view === undefined) continue;
        entry.apiStatus = view.status;
        entry.valid = view.valid;
        entry.status = view.valid ? 'valid' : 'revoked';
        entry.revokedAt = view.revokedAt;
        entry.revokedReason = view.revokedReason;
        if (!view.valid && entry.httpStatusAfterChange === null) {
          const oldRes = await this.client.get(entry.url);
          entry.httpStatusAfterChange = oldRes.status;
        }
      }
    }
  }

  resolveNodeName(target: string): string {
    const trimmed = target.trim();
    if (trimmed === '') throw new Error('缺少节点名称（可用：东京 03、新加坡 03，或别名 tokyo03 / singapore03）');
    const alias = NODE_ALIASES[trimmed.toLowerCase()];
    if (alias !== undefined) return alias;
    const exact = this.dataset.nodes.find((node) => node.name === trimmed);
    if (exact !== undefined) return exact.name;
    const lower = trimmed.toLowerCase();
    const scenario = this.state.scenario.shadowrocket.find(
      (item) => item.key.toLowerCase() === lower || item.nodeName.toLowerCase() === lower,
    );
    if (scenario !== undefined) return scenario.nodeName;
    throw new Error(`未识别的节点「${trimmed}」；可用：东京 03、新加坡 03（或别名 tokyo03 / singapore03）`);
  }

  resolveShadowScenario(target: string): ShadowScenarioState {
    const trimmed = target.trim();
    if (trimmed === '') throw new Error('缺少小火箭链接目标（可用：tokyo03、singapore03 或节点名称）');
    const lower = trimmed.toLowerCase();
    const aliasName = NODE_ALIASES[lower];
    const scenario = this.state.scenario.shadowrocket.find((item) => {
      if (item.key.toLowerCase() === lower) return true;
      if (item.nodeName === trimmed) return true;
      if (aliasName !== undefined && item.nodeName === aliasName) return true;
      if (item.current !== null && item.current.shortId.toLowerCase() === lower) return true;
      if (item.current !== null && item.current.linkId === trimmed) return true;
      return item.history.some((entry) => entry.shortId.toLowerCase() === lower || entry.linkId === trimmed);
    });
    if (scenario === undefined) {
      const known = this.state.scenario.shadowrocket
        .map((item) => `${item.key}（${item.nodeName}）`)
        .join('、');
      throw new Error(`未找到小火箭链接目标「${trimmed}」；已知：${known || '暂无（可先执行 reissue <节点>）'}`);
    }
    return scenario;
  }

  // ---- 控制命令 -----------------------------------------------------------

  enqueueCommand<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.commandChain.then(fn, fn);
    this.commandChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async handleControlHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const provided =
        headerValue(req.headers['x-harness-control-token']) ??
        (() => {
          const auth = headerValue(req.headers.authorization);
          if (auth !== null && auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
          return null;
        })();
      if (provided === null || !timingSafeStringEqual(provided, this.controlToken)) {
        sendJson(res, 401, { ok: false, error: '控制令牌无效' });
        return;
      }
      if (req.method === 'GET' && (pathname === '/status' || pathname === '/')) {
        const payload = await this.enqueueCommand(async () => ({
          ok: true,
          state: this.state,
        }));
        sendJson(res, 200, payload);
        return;
      }
      if (req.method === 'POST' && pathname === '/command') {
        const rawBody = await readRequestBody(req);
        let command = '';
        let argText = '';
        const trimmed = rawBody.trim();
        if (trimmed.startsWith('{')) {
          const parsed = JSON.parse(trimmed) as { command?: unknown; args?: unknown; line?: unknown };
          if (typeof parsed.command === 'string') command = parsed.command;
          if (Array.isArray(parsed.args)) {
            argText = parsed.args.map((item) => String(item)).join(' ');
          } else if (typeof parsed.args === 'string') {
            argText = parsed.args;
          } else if (typeof parsed.line === 'string') {
            const tokens = parsed.line.trim().split(/\s+/);
            command = tokens[0] ?? '';
            argText = tokens.slice(1).join(' ');
          }
        } else {
          const tokens = trimmed.split(/\s+/);
          command = tokens[0] ?? '';
          argText = tokens.slice(1).join(' ');
        }
        if (command.trim() === '') {
          sendJson(res, 400, { ok: false, error: '缺少控制命令' });
          return;
        }
        const result = await this.enqueueCommand(() => this.executeCommand(command, argText));
        sendJson(res, 200, result.response);
        if (result.stop === true) {
          setImmediate(() => {
            void this.shutdown('control stop');
          });
        }
        return;
      }
      sendJson(res, 404, { ok: false, error: '控制端点不存在' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, 400, { ok: false, error: message });
    }
  }

  recordCommand(command: string, result: string): void {
    const entry = { at: utcNow(), command, result };
    this.state.scenario.commandLog.push(entry);
    if (this.state.scenario.commandLog.length > 80) {
      this.state.scenario.commandLog.splice(0, this.state.scenario.commandLog.length - 80);
    }
  }

  buildSummary(full: boolean): Record<string, unknown> {
    const sc = this.state.scenario;
    return {
      mode: this.state.mode,
      baseUrl: this.state.baseUrl,
      httpPort: this.state.httpPort,
      httpsPort: this.state.httpsPort,
      round: sc.round,
      empty: sc.empty,
      ineligibleNodes: sc.ineligibleNodes,
      homeLimit: sc.homeLimit,
      homeState: sc.homeState,
      stats: sc.stats,
      lastPublishLabel: sc.lastPublishLabel,
      lastTaskId: sc.lastTaskId,
      lastPublishAt: sc.lastPublishAt,
      appRestarts: sc.appRestarts,
      stateFile: path.join(this.stateDir, STATE_FILE_NAME),
      operationsFile: path.join(this.stateDir, OPERATIONS_FILE_NAME),
      configs: sc.configs.map((cfg) =>
        full
          ? {
              key: cfg.key,
              name: cfg.name,
              client: cfg.client,
              regionLimit: cfg.regionLimit,
              shortId: cfg.shortId,
              status: cfg.deleted ? 'deleted' : 'active',
              configUrl: cfg.configUrl,
              providerUrl: cfg.providerUrl,
              deletedAt: cfg.deletedAt,
              deletedEvidence: cfg.deletedEvidence,
            }
          : {
              key: cfg.key,
              name: cfg.name,
              regionLimit: cfg.regionLimit,
              shortId: cfg.shortId,
              status: cfg.deleted ? 'deleted' : 'active',
            },
      ),
      shadowrocket: sc.shadowrocket.map((scenario) => ({
        key: scenario.key,
        nodeName: scenario.nodeName,
        current: scenario.current
          ? {
              shortId: scenario.current.shortId,
              status: scenario.current.status,
              valid: scenario.current.valid,
              revokedReason: scenario.current.revokedReason,
              httpStatusAfterChange: scenario.current.httpStatusAfterChange,
              ...(full
                ? {
                    url: scenario.current.url,
                    qrFile: path.join(this.stateDir, scenario.current.qrFile),
                    qrPayloadSha256: scenario.current.qrPayloadSha256,
                  }
                : { qrFile: path.join(this.stateDir, scenario.current.qrFile) }),
            }
          : null,
        historyCount: scenario.history.length,
        revokedCount: scenario.history.filter((entry) => !entry.valid).length,
      })),
      control: full
        ? {
            url: this.state.control.url,
            tokenHeader: 'X-Harness-Control-Token',
            tokenHint: '令牌见 state.json 的 control.token（本地临时）',
          }
        : undefined,
    };
  }

  async executeCommand(commandRaw: string, argTextRaw: string): Promise<ControlResult> {
    const command = commandRaw.trim().toLowerCase();
    const argText = argTextRaw.trim();
    let result: ControlResult;

    switch (command) {
      case 'help':
        result = {
          response: {
            ok: true,
            command,
            message: `可用控制命令：${CONTROL_COMMAND_EXAMPLES.join('、')}`,
            summary: this.buildSummary(false),
          },
        };
        break;
      case 'status':
      case 'state':
        result = {
          response: {
            ok: true,
            command: 'status',
            message: `当前状态：排名 ${this.state.scenario.round}，首页上限 ${this.state.scenario.homeLimit}，空结果 ${this.state.scenario.empty ? '是' : '否'}，失去资格节点 ${this.state.scenario.ineligibleNodes.join('、') || '无'}`,
            summary: this.buildSummary(true),
            state: this.state,
          },
        };
        break;
      case 'export':
        this.writeState();
        result = {
          response: {
            ok: true,
            command: 'export',
            message: `已导出 state.json 与操作单：${path.join(this.stateDir, STATE_FILE_NAME)}、${path.join(this.stateDir, OPERATIONS_FILE_NAME)}`,
            summary: this.buildSummary(true),
          },
        };
        break;
      case 'round1':
      case 'round2':
        await this.publishScenario({
          round: command,
          empty: false,
          ineligible: [],
          label: `command-${command}`,
        });
        this.recordCommand(command, `已发布 ${command} 排名`);
        this.writeState();
        result = {
          response: {
            ok: true,
            command,
            message: `已切换到 ${command} 并完成全量发布（清除空结果与失去资格标记）；首页上限 ${this.state.scenario.homeLimit}；可排名节点 ${this.state.scenario.stats?.rankedNodeCount ?? 0}`,
            summary: this.buildSummary(false),
          },
        };
        break;
      case 'empty':
      case 'all-restricted':
        await this.publishScenario({
          round: this.state.scenario.round,
          empty: true,
          ineligible: this.state.scenario.ineligibleNodes,
          label: 'command-empty-all-restricted',
        });
        this.recordCommand('empty', '已发布全拒空结果（published_empty）');
        this.writeState();
        result = {
          response: {
            ok: true,
            command: 'empty',
            message: `已发布全拒空结果：状态 ${this.state.scenario.homeState}，检测 ${this.state.scenario.stats?.checkedCount ?? 0}，可排名 ${this.state.scenario.stats?.rankedNodeCount ?? 0}；已发小火箭链接已按资格变化失效`,
            summary: this.buildSummary(false),
          },
        };
        break;
      case 'limit': {
        if (!/^\d+$/.test(argText)) throw new Error('用法：limit <正整数>');
        const limit = Number(argText);
        if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('首页上限必须为正整数');
        await this.setHomeLimitInternal(limit);
        this.recordCommand(`limit ${limit}`, `首页上限已设为 ${limit}`);
        this.writeState();
        result = {
          response: {
            ok: true,
            command: 'limit',
            message: `首页上限已设为 ${this.state.scenario.homeLimit}（不影响六份配置自身上限）`,
            summary: this.buildSummary(false),
          },
        };
        break;
      }
      case 'delete': {
        const cfg = this.findConfigTarget(argText);
        if (cfg.deleted) {
          result = {
            response: {
              ok: true,
              command: 'delete',
              message: `配置「${cfg.name}」此前已删除（旧地址应保持 404）`,
              summary: this.buildSummary(false),
            },
          };
          break;
        }
        const delRes = await this.client.del(`/api/config-subscriptions/${cfg.configId}`, {});
        expectStatus(delRes, 200, `删除配置「${cfg.name}」`);
        cfg.deleted = true;
        cfg.deletedAt = (delRes.json as ApiSuccess<{ config: { deletedAt: string | null } }>).data.config.deletedAt;
        const cfgRes = await this.client.get(cfg.configUrl);
        const provRes = await this.client.get(cfg.providerUrl);
        cfg.deletedEvidence = {
          configStatus: cfgRes.status,
          configCacheControl: headerValue(cfgRes.headers['cache-control']),
          providerStatus: provRes.status,
          providerCacheControl: headerValue(provRes.headers['cache-control']),
        };
        this.recordCommand(`delete ${cfg.key}`, `已删除「${cfg.name}」；旧地址返回 ${cfgRes.status}/${provRes.status}`);
        this.writeState();
        result = {
          response: {
            ok: true,
            command: 'delete',
            message: `已删除配置「${cfg.name}」；完整配置旧地址 HTTP ${cfgRes.status}、专属节点旧地址 HTTP ${provRes.status}；同模板另一份配置仍可刷新`,
            summary: this.buildSummary(false),
          },
        };
        break;
      }
      case 'revoke': {
        const scenario = this.resolveShadowScenario(argText);
        const current = scenario.current;
        if (current === null) throw new Error(`「${scenario.nodeName}」尚未签发小火箭链接`);
        if (!current.valid) {
          result = {
            response: {
              ok: true,
              command: 'revoke',
              message: `「${scenario.nodeName}」当前链接（短编号 ${current.shortId}）已是撤销状态，旧地址 HTTP ${current.httpStatusAfterChange ?? 404}`,
              summary: this.buildSummary(false),
            },
          };
          break;
        }
        const res = await this.client.post(`/api/links/${current.linkId}/revoke`, {
          reason: 'harness_manual_revoke',
        });
        expectStatus(res, 200, `撤销「${scenario.nodeName}」小火箭链接`);
        const revokeData = (res.json as ApiSuccess<RevokeLinkData>).data;
        await this.syncShadowLinks();
        this.recordCommand(
          `revoke ${scenario.key}`,
          `已撤销「${scenario.nodeName}」短编号 ${current.shortId}；旧地址 HTTP ${current.httpStatusAfterChange ?? '未探测'}`,
        );
        this.writeState();
        result = {
          response: {
            ok: true,
            command: 'revoke',
            message: `已撤销「${scenario.nodeName}」小火箭链接（短编号 ${current.shortId}）；旧地址 HTTP ${current.httpStatusAfterChange ?? 404}；管理链接状态 revoked；重新签发请执行 reissue ${scenario.key}`,
            summary: this.buildSummary(false),
          },
        };
        void revokeData;
        break;
      }
      case 'ineligible': {
        const nodeName = this.resolveNodeName(argText === '' ? '新加坡 03' : argText);
        const next = [...new Set([...this.state.scenario.ineligibleNodes, nodeName])];
        await this.publishScenario({
          round: this.state.scenario.round,
          empty: false,
          ineligible: next,
          label: `command-ineligible-${nodeName}`,
        });
        const scenario = this.state.scenario.shadowrocket.find((item) => item.nodeName === nodeName);
        const current = scenario?.current ?? null;
        this.recordCommand(
          `ineligible ${nodeName}`,
          `已使「${nodeName}」受限并重新发布；旧链接状态 ${current?.status ?? '无'}（${current?.revokedReason ?? '无'}），旧地址 HTTP ${current?.httpStatusAfterChange ?? '未探测'}`,
        );
        this.writeState();
        const replacement = nodeName === '新加坡 03' ? this.expected.sg03Replacement : null;
        result = {
          response: {
            ok: true,
            command: 'ineligible',
            message: `已使节点「${nodeName}」失去资格并重新发布；${scenario?.current ? `其小火箭链接短编号 ${scenario.current.shortId} 状态 ${scenario.current.status}（revokedReason=${scenario.current.revokedReason ?? 'null'}），旧地址 HTTP ${scenario.current.httpStatusAfterChange ?? 404}` : '该节点无已签发小火箭链接'}${replacement ? `；同出口下一候选「${replacement}」接替排名` : ''}。恢复请执行 restore ${this.shadowKeyForNode(nodeName)}`,
            summary: this.buildSummary(false),
          },
        };
        break;
      }
      case 'restore': {
        const nodeName = this.resolveNodeName(argText === '' ? '新加坡 03' : argText);
        if (this.state.scenario.empty) {
          throw new Error('当前为全拒空结果，请先执行 round1 或 round2 恢复排名，再执行 restore');
        }
        if (!this.state.scenario.ineligibleNodes.includes(nodeName)) {
          result = {
            response: {
              ok: true,
              command: 'restore',
              message: `节点「${nodeName}」当前未处于失去资格状态，无需恢复`,
              summary: this.buildSummary(false),
            },
          };
          break;
        }
        const next = this.state.scenario.ineligibleNodes.filter((name) => name !== nodeName);
        await this.publishScenario({
          round: this.state.scenario.round,
          empty: false,
          ineligible: next,
          label: `command-restore-${nodeName}`,
        });
        const scenario = this.state.scenario.shadowrocket.find((item) => item.nodeName === nodeName);
        const current = scenario?.current ?? null;
        this.recordCommand(
          `restore ${nodeName}`,
          `已恢复「${nodeName}」并重新发布；旧链接仍 HTTP ${current?.httpStatusAfterChange ?? '未知'}，需重新签发`,
        );
        this.writeState();
        result = {
          response: {
            ok: true,
            command: 'restore',
            message: `已恢复节点「${nodeName}」资格并重新发布，节点重新进入排名；旧小火箭链接仍为撤销状态（旧地址 HTTP ${current?.httpStatusAfterChange ?? 404}），如需新链接请执行 reissue ${scenario?.key ?? this.shadowKeyForNode(nodeName)}`,
            summary: this.buildSummary(false),
          },
        };
        break;
      }
      case 'reissue':
      case 'issue': {
        const nodeName = this.resolveNodeName(argText);
        const trackKey = this.shadowKeyForNode(nodeName);
        const before = this.state.scenario.shadowrocket.find((item) => item.nodeName === nodeName)?.current ?? null;
        const scenario = await this.issueShadowLink(
          nodeName,
          trackKey,
          before !== null && !before.valid ? 'reissue-after-revoke-or-loss' : 'reissue',
        );
        const current = scenario.current!;
        const reissued = before === null || before.linkId !== current.linkId;
        this.recordCommand(
          `reissue ${nodeName}`,
          reissued
            ? `已签发新链接「${nodeName}」短编号 ${current.shortId}（新二维码 ${current.qrFile}）`
            : `复用当前有效链接「${nodeName}」短编号 ${current.shortId}`,
        );
        this.writeState();
        result = {
          response: {
            ok: true,
            command: reissued ? 'reissue' : 'reuse',
            message: reissued
              ? `已为「${nodeName}」签发新小火箭链接（短编号 ${current.shortId}，新二维码 qr/${path.basename(current.qrFile)}）；旧链接保持失效`
              : `「${nodeName}」已有有效小火箭链接（短编号 ${current.shortId}），已复用并核对二维码内容`,
            summary: this.buildSummary(false),
          },
        };
        break;
      }
      case 'restart': {
        await this.restartApp();
        this.recordCommand('restart', `已重启 ProxyHub 应用实例（累计 ${this.state.scenario.appRestarts} 次）`);
        this.writeState();
        result = {
          response: {
            ok: true,
            command: 'restart',
            message: `已重启 ProxyHub 应用实例（第 ${this.state.scenario.appRestarts} 次）；临时数据、六份配置与小火箭链接保持不变`,
            summary: this.buildSummary(false),
          },
        };
        break;
      }
      case 'reset': {
        await this.resetScenario();
        this.recordCommand('reset', '已清理临时数据并重新构建初始场景（配置与链接令牌全部更新）');
        this.writeState();
        result = {
          response: {
            ok: true,
            command: 'reset',
            message: '已重建初始场景：新的临时数据目录、新的六份配置地址与小火箭链接/二维码；请以最新 state.json 与操作单为准',
            summary: this.buildSummary(false),
          },
        };
        break;
      }
      case 'stop':
      case 'quit':
      case 'shutdown':
        result = {
          response: {
            ok: true,
            command: 'stop',
            message:
              '正在停止测试台；临时状态保留策略见启动目录说明（默认临时目录会在退出时删除，显式 --state-dir 保留供手动清理）',
            summary: this.buildSummary(false),
          },
          stop: true,
        };
        break;
      default:
        throw new Error(`未知控制命令「${commandRaw}」；可用：${CONTROL_COMMAND_EXAMPLES.join('、')}`);
    }
    return result;
  }

  findConfigTarget(target: string): ConfigState {
    const trimmed = target.trim();
    if (trimmed === '') {
      throw new Error(
        `缺少配置目标；可用 key：${this.state.scenario.configs.map((cfg) => cfg.key).join('、')}`,
      );
    }
    const lower = trimmed.toLowerCase();
    const cfg = this.state.scenario.configs.find(
      (item) =>
        item.key.toLowerCase() === lower ||
        item.name === trimmed ||
        item.name.toLowerCase() === lower ||
        item.shortId.toLowerCase() === lower ||
        item.configId === trimmed,
    );
    if (cfg === undefined) {
      throw new Error(
        `未找到配置「${trimmed}」；可用 key：${this.state.scenario.configs.map((item) => item.key).join('、')}`,
      );
    }
    return cfg;
  }

  async restartApp(): Promise<void> {
    if (this.appHandle === null) throw new Error('应用实例尚未启动');
    const old = this.appHandle;
    this.front?.setTargetPort(null);
    await old.app.close();
    this.appHandle = null;
    const behaviors = this.computeBehaviors(
      this.state.scenario.round,
      this.state.scenario.empty,
      new Set(this.state.scenario.ineligibleNodes),
    );
    this.appHandle = await this.createAppInstance(behaviors);
    this.front?.setTargetPort(this.appHandle.port);
    await this.client.login(this.state.adminPassword);
    const snapshot = await this.getSnapshot();
    this.updateFromSnapshot(snapshot);
    this.state.scenario.appRestarts += 1;
    await this.syncShadowLinks();
  }

  async resetScenario(): Promise<void> {
    this.front?.setTargetPort(null);
    if (this.appHandle !== null) {
      await this.appHandle.app.close().catch(() => undefined);
      this.appHandle = null;
    }
    rmSync(this.dataDir, { recursive: true, force: true });
    ensureDirectory(this.dataDir, 0o700);
    rmSync(this.qrDir, { recursive: true, force: true });
    ensureDirectory(this.qrDir, 0o700);
    this.state.scenario = {
      round: 'round1',
      empty: false,
      ineligibleNodes: [],
      homeLimit: 10,
      appRestarts: 0,
      lastPublishLabel: '未发布',
      lastTaskId: null,
      lastPublishAt: null,
      homeState: null,
      stats: null,
      rankings: {},
      configs: [],
      shadowrocket: [],
      hiddenByLimitCheck: null,
      commandLog: [],
    };
    this.state.updatedAt = utcNow();
    await this.bootstrapAll();
  }

  // ---- 状态与操作单落盘 ----------------------------------------------------

  writeState(): void {
    this.state.updatedAt = utcNow();
    const statePath = path.join(this.stateDir, STATE_FILE_NAME);
    const opsPath = path.join(this.stateDir, OPERATIONS_FILE_NAME);
    writeFileSync(statePath, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    writeFileSync(opsPath, this.renderOperationsMarkdown(), { mode: 0o600 });
    try {
      chmodSync(statePath, 0o600);
      chmodSync(opsPath, 0o600);
    } catch {
      // 权限设置尽力而为。
    }
  }

  shadowStatusLines(): string[] {
    const lines: string[] = [];
    const sc = this.state.scenario;
    if (sc.shadowrocket.length === 0) {
      lines.push('（暂无已签发小火箭链接）');
      return lines;
    }
    for (const scenario of sc.shadowrocket) {
      lines.push(`#### [${scenario.key}] ${scenario.nodeName}（${scenario.description}）`);
      if (scenario.current === null) {
        lines.push('- 当前链接：未签发');
      } else {
        const cur = scenario.current;
        lines.push(`- 当前链接短编号：\`${cur.shortId}\` · 状态：\`${cur.status}\`（valid=${cur.valid}${cur.revokedReason ? `，revokedReason=${cur.revokedReason}` : ''}）`);
        lines.push(`- 小火箭单节点订阅地址：\`${cur.url}\``);
        lines.push(
          `- 二维码 PNG：\`${path.join(this.stateDir, cur.qrFile)}\`（内容为服务端返回的 \`qrPayload\` 分享链接，SHA-256 \`${cur.qrPayloadSha256}\`）`,
        );
        if (cur.httpStatusAfterChange !== null) {
          lines.push(`- 变更后旧地址 HTTP 状态：${cur.httpStatusAfterChange}`);
        }
      }
      const older = scenario.history.filter((entry) => entry !== scenario.current);
      if (older.length > 0) {
        lines.push('- 历史记录：');
        for (const old of older) {
          lines.push(
            `  - 短编号 \`${old.shortId}\` · ${old.status}${old.revokedReason ? `（${old.revokedReason}）` : ''} · 旧地址 HTTP ${old.httpStatusAfterChange ?? '未探测'} · 二维码 \`${old.qrFile}\``,
          );
        }
      }
      lines.push('');
    }
    return lines;
  }

  configAddressLines(includeProvider: boolean): string[] {
    const lines: string[] = [];
    for (const cfg of this.state.scenario.configs) {
      const status = cfg.deleted ? `已删除${cfg.deletedAt ? `（${cfg.deletedAt}）` : ''}` : '有效';
      lines.push(
        `#### [${cfg.key}] ${cfg.name}（${cfg.client.toUpperCase()}，上限 ${cfg.regionLimit}，短编号 \`${cfg.shortId}\`，${status}）`,
      );
      lines.push(`- 模板：\`${cfg.template}\` · 目标：\`${cfg.targetId}\``);
      lines.push(`- 完整配置地址：\`${cfg.configUrl}\``);
      if (includeProvider) {
        lines.push(`- 专属节点地址：\`${cfg.providerUrl}\``);
      }
      if (cfg.deleted) {
        lines.push('- 已删除：完整配置与专属节点旧地址应返回 404（no-store），客户端可能保留本地副本/缓存');
      }
      lines.push('');
    }
    return lines;
  }

  expectedLines(): string[] {
    const exp = this.expected;
    const lines: string[] = [];
    const fmt = (map: Record<string, string[]>): string =>
      Object.entries(map)
        .map(([region, names]) => `${region}: ${names.join('、')}`)
        .join('；');
    lines.push('### 第 1 轮（sketch-round）');
    lines.push(`- 12-A 每地区上限 1：${fmt(exp.round1Limit1)}`);
    lines.push(`- 12-A 每地区上限 5：${fmt(exp.round1Limit5)}`);
    lines.push(
      `- 12-A 首页上限 10 时各配置仍按自身上限取值：上限 1 → 4 个节点；上限 5 → 18 个节点（首页 10 仅影响首页展示，地区入选数 ${Object.entries(exp.round1Limit10Counts).map(([r, n]) => `${r} ${n}`).join(' / ')}）`,
    );
    lines.push('### 第 2 轮（sketch-round.round2，前两名延迟互换）');
    lines.push(`- 12-A 每地区上限 1：${fmt(exp.round2Limit1)}`);
    lines.push(`- 12-A 每地区上限 5：${fmt(exp.round2Limit5)}`);
    lines.push(
      `- 12-A 两轮完整配置响应字节保持不变；刷新内嵌专属节点后节点顺序/内容按当轮排名变化（上限 1 4 个节点 / 上限 5 18 个节点）`,
    );
    lines.push('### Clash path、空结果、删除与小火箭');
    lines.push(
      '- 12-B Clash 显式 path（`path: provider/shared-provider.yaml` 原样保留、无路径冲突提示）与省略 path（不补写）各测一遍；切换、离线、在线与手动更新后的节点与本地缓存残留为真机观察项。',
    );
    lines.push(
      `- 12-C 全拒空结果：首页 \`published_empty\`，检测 246、可排名 0、地区 0；保留配置的专属节点返回 200 空列表（Clash \`proxies: []\\n\`，QX 空文本），完整配置 200 且字节不变；小火箭链接 404 且 revokedReason=eligibility_changed`,
    );
    lines.push(
      `- 12-C 删除「Clash 显式上限 5」（\`delete clashExplicit5\`）：该配置完整配置与专属节点旧地址返回 404（no-store）；「Clash 显式上限 1」仍按上限 1 刷新（4 个节点）；其他配置与首页上限不受影响`,
    );
    lines.push(
      `- 12-C 删除「QX 上限 5」（\`delete qx5\`）：该配置两个旧地址 404；「QX 上限 1」仍按上限 1 刷新（4 个节点）`,
    );
    lines.push(
      `- 12-D 小火箭「东京 03」仅上限隐藏：上限 5 签发后改上限 1，链接仍返回 200 且管理链接有效（节点仍在完整排名，不因首页隐藏失去资格）；初始自检结果：链接 HTTP ${this.state.scenario.hiddenByLimitCheck?.linkStatus ?? '未执行'}，仍在完整排名=${String(this.state.scenario.hiddenByLimitCheck?.stillInFullRanking ?? '未知')}`,
    );
    lines.push(
      `- 12-D 小火箭「东京 03」主动撤销：\`revoke tokyo03\` 后旧地址立即 404、改回上限也不复活；\`reissue tokyo03\` 得到新短编号与新二维码（reused=false）`,
    );
    lines.push(
      `- 12-D 小火箭「新加坡 03」失去资格：\`ineligible singapore03\` 后旧地址 404、管理链接 revoked / revokedReason=eligibility_changed；SG 同出口下一候选「${exp.sg03Replacement ?? '（见 fixtures）'}」接替排名；另一节点「东京 03」有效链接不受影响`,
    );
    lines.push(
      `- 12-D 小火箭「新加坡 03」恢复：\`restore singapore03\` 后节点重新进入排名，旧地址仍 404（不自动恢复）；\`reissue singapore03\` 签发新链接与新二维码（reused=false）`,
    );
    lines.push(
      '- 12-E QX 导入上限 1 / 上限 5 两份完整配置，核对 BOM/CRLF/备用 server_remote 行保留与主 server_remote 节点数 4 / 18；两轮刷新、开关、离线/在线、手动更新、删除/空结果与缓存残留；QX 文件验证不能替代客户端实测。',
    );
    lines.push(
      '- 真机观察项：客户端已保存的节点/缓存副本可能不随服务端撤销或空结果自动删除；以设备实际可见结果与脱敏截图记录，不作为 ProxyHub 通过条件。',
    );
    return lines;
  }

  renderOperationsMarkdown(): string {
    const st = this.state;
    const sc = st.scenario;
    const lines: string[] = [];
    lines.push(
      this.plainHttp
        ? '# ProxyHub 真机验证测试台操作单（纯 HTTP 测试模式）'
        : '# ProxyHub 真机验证测试台操作单',
    );
    lines.push('');
    lines.push(`- 生成时间：${utcNow()}`);
    lines.push(`- 状态目录：\`${this.stateDir}\``);
    lines.push(`- 分支 / HEAD：${safeGit(['rev-parse', '--abbrev-ref', 'HEAD'])} / ${safeGit(['rev-parse', 'HEAD'])}`);
    lines.push(`- 数据目录：\`${this.dataDir}\`（临时目录，未写入仓库或真实数据卷）`);
    lines.push(`- 管理员初始化：${st.adminInit}`);
    lines.push(`- **敏感提示**：${st.note}`);
    lines.push('');
    lines.push(this.plainHttp ? '## 1. 实例入口（纯 HTTP 测试模式）' : '## 1. 实例入口与测试 CA');
    lines.push('');
    lines.push(`- 管理首页：\`${st.adminUrl}\``);
    lines.push(`- 管理员测试密码：\`${st.adminPassword}\``);
    lines.push(
      `- 当前场景状态：排名 \`${sc.round}\`，首页上限 \`${sc.homeLimit}\`，空结果 \`${sc.empty ? '是' : '否'}\`，失去资格节点：${sc.ineligibleNodes.length > 0 ? sc.ineligibleNodes.map((n) => `\`${n}\``).join('、') : '无'}，应用重启次数 \`${sc.appRestarts}\``,
    );
    lines.push(
      `- 最近发布：\`${sc.lastPublishLabel}\` · 首页状态 \`${sc.homeState ?? '未知'}\` · 检测 ${sc.stats?.checkedCount ?? '—'} / 可排名 ${sc.stats?.rankedNodeCount ?? '—'} / 地区 ${sc.stats?.regionCount ?? '—'} · 发布时间 ${sc.lastPublishAt ?? '—'}`,
    );
    if (this.plainHttp) {
      lines.push(
        '- 运行模式：**纯 HTTP 测试模式（`--plain-http`）**；仅限本机/局域网临时真机验证，**不得用于正式部署**。未生成/不需要测试 CA，未启动 HTTPS；iPhone/Mac 无需安装描述文件或信任任何证书。',
      );
      lines.push(
        `- 外部入口：\`${st.baseUrl}\`（\`/\`、\`/sub/*\`、\`/api/*\`、\`/__harness/*\` 全部经同一 HTTP 反向代理提供；应用仍只监听 127.0.0.1 随机端口）。`,
      );
      lines.push(
        `- 完整配置与 API 改写规则：产品内部使用可信 HTTPS 基址 \`${st.urlRewrite?.from ?? ''}\` 生成链接（纯 HTTP 模式下不监听 HTTPS）；测试台 HTTP 代理层仅将 \`/sub/config/*\` 的 200 响应体与 \`/api/*\` 的 2xx JSON 响应体中的该基址前缀改写为 \`${st.baseUrl}\`（管理界面展示/复制的地址也为 HTTP）；其他 \`/sub/*\` 响应逐字节透传；产品代码未修改、未放宽 HTTPS 校验。`,
      );
      lines.push(
        '- 管理入口适配（仅测试台 HTTP 代理层）：仅当请求 Origin/Referer 精确等于外部 HTTP 基址时映射为产品内部基址，并移除测试响应 Set-Cookie 的 Secure 属性，使 HTTP 管理入口可用；其他来源（含跨站）原样交由产品校验并拒绝（403）。',
      );
      lines.push(
        '- 无需 CA：iPhone/Mac 直接使用上述 `http://` 地址；测完按 HARNESS.md 清理测试配置与状态目录即可（本模式没有 CA 证书/描述文件需要移除）。',
      );
    } else {
      const ca = st.ca;
      if (ca === null || this.certs === null) throw new Error('HTTPS 模式缺少测试 CA 状态');
      lines.push(`- 测试 CA 名称：\`${ca.cn}\``);
      lines.push(`- 测试 CA 指纹（SHA-256）：\`${ca.fingerprint256}\``);
      lines.push(`- 服务器证书 SAN：\`${this.certs.subjectAltName}\`（运行时探测当前 LAN IP：${st.lanIps.join('、')}）`);
      lines.push(`- iPhone 描述文件（HTTP，首次安装用）：\`${ca.profileHttpUrl}\``);
      lines.push(`- iPhone 描述文件（HTTPS）：\`${ca.profileHttpsUrl}\``);
      lines.push(`- CA 证书下载（HTTPS）：\`${ca.caHttpsUrl}\``);
      lines.push(`- 本地文件：\`${ca.mobileconfigPath}\`、\`${ca.crtPath}\`（可 AirDrop 到 iPhone）`);
      lines.push(
        '- 测试台专属路径 `/__harness/*` 仅在测试台脚本的反向代理层响应（CA 描述文件/证书/信息页），其余请求原样转发正式应用，未放宽产品安全校验。',
      );
      lines.push('');
      lines.push('### iPhone 安装与信任测试 CA');
      lines.push('');
      lines.push('1. iPhone 与 Mac 连接同一 Wi-Fi，用 Safari 打开上面的 HTTP 描述文件地址（或 AirDrop `ca.mobileconfig` 并在 iPhone 上打开）。');
      lines.push('2. 允许下载描述文件；打开 设置 → 通用 → VPN 与设备管理，安装「ProxyHub 真机验证测试 CA」描述文件（需输入锁屏密码）。');
      lines.push('3. 打开 设置 → 通用 → 关于本机 → 证书信任设置，对测试 CA 开启「完全信任」。');
      lines.push('4. 测完在 设置 → 通用 → VPN 与设备管理 移除描述文件，并在 证书信任设置 关闭信任。');
    }
    lines.push('');
    lines.push('## 2. 六份配置地址');
    lines.push('');
    if (this.plainHttp) {
      lines.push('> 纯 HTTP 模式：以下完整配置与专属节点地址均为 `http://`；完整配置响应内嵌的专属节点 URL 已由测试台代理层按 §1 规则改写为 HTTP。');
      lines.push('');
    }
    lines.push(...this.configAddressLines(true));
    lines.push('');
    lines.push('## 3. 小火箭单节点链接与二维码');
    lines.push('');
    lines.push(...this.shadowStatusLines());
    lines.push('');
    lines.push('## 4. 控制命令速查');
    lines.push('');
    lines.push('本地控制端口仅监听 `127.0.0.1`（随机端口 + 随机令牌，令牌见 `state.json` 的 `control`）。推荐使用同脚本控制子命令：');
    lines.push('');
    lines.push('```sh');
    lines.push(`node apps/server/verification/devices/harness.ts control --state-dir '${this.stateDir}' status`);
    lines.push(`node apps/server/verification/devices/harness.ts control --state-dir '${this.stateDir}' <命令> [参数]`);
    lines.push('```');
    lines.push('');
    lines.push('| 命令 | 作用 |');
    lines.push('| --- | --- |');
    lines.push('| `status` / `export` | 打印当前状态 / 刷新并导出 `state.json` 与操作单 |');
    lines.push('| `round1` / `round2` | 切换到第 1 / 2 轮排名并全量发布（清除空结果与失去资格标记） |');
    lines.push('| `empty` | 全部节点明确受限，发布空结果（`published_empty`） |');
    lines.push('| `limit 1` / `limit 5` / `limit 10` | 修改首页个人上限（不影响配置订阅自身上限） |');
    lines.push('| `delete clashExplicit5` / `delete qx5` | 删除指定配置（也支持 key、完整名称或短编号） |');
    lines.push('| `revoke tokyo03` | 主动撤销东京 03 当前小火箭链接（旧地址 404） |');
    lines.push('| `reissue tokyo03` | 重新签发东京 03 链接、生成新二维码（旧链接不复活） |');
    lines.push('| `ineligible singapore03` | 令新加坡 03 受限并重新发布（旧链接因资格变化失效） |');
    lines.push('| `restore singapore03` | 恢复新加坡 03 资格并重新发布（旧链接仍 404，需 reissue） |');
    lines.push('| `reissue singapore03` | 恢复后重新签发新加坡 03 新链接与新二维码 |');
    lines.push('| `restart` | 重启 ProxyHub 应用实例（保留临时数据、配置与链接） |');
    lines.push('| `reset` | 清空临时数据并重建初始场景（新配置地址、新链接） |');
    lines.push('| `stop` | 停止测试台 |');
    lines.push('');
    lines.push('也可直接调用控制端口（令牌从 `state.json` 读取）：');
    lines.push('');
    lines.push('```sh');
    lines.push(
      `curl -s -X POST '${st.control.url}/command' -H 'Content-Type: application/json' -H "X-Harness-Control-Token: <state.json 中的 control.token>" -d '{"command":"round2"}'`,
    );
    lines.push('```');
    lines.push('');
    lines.push('## 5. 预期客户端可见结果（对照 RECORD.md / acceptance 12-A–E）');
    lines.push('');
    lines.push(...this.expectedLines());
    lines.push('');
    lines.push('### 证据分类与验收口径');
    lines.push('');
    lines.push('- 本测试台使用受控执行器与脱敏 fixtures 提供排名，**不验证真实第三方线路或真实 Gemini 页面**。');
    lines.push('- 真机结果只以 Clash / Quantumult X / Shadowrocket 设备上可见内容与脱敏截图为准，不以服务端响应或文件解析冒充真机通过。');
    lines.push('- 客户端旧缓存/已保存副本残留为观察项，不单独作为 ProxyHub 失败条件；请按 HARNESS.md 记录客户端版本、时间、可见节点与截图。');
    if (this.plainHttp) {
      lines.push('- 纯 HTTP 测试模式仅用于按主人要求免装 CA 的临时真机验证，不代表正式部署的传输安全要求；产品代码与既有安全校验未放宽。');
    }
    lines.push('');
    lines.push('## 6. 最近控制命令');
    lines.push('');
    if (sc.commandLog.length === 0) {
      lines.push('（尚无控制命令）');
    } else {
      for (const entry of sc.commandLog.slice(-20)) {
        lines.push(`- ${entry.at} · \`${entry.command}\` · ${entry.result}`);
      }
    }
    lines.push('');
    return lines.join('\n');
  }

  renderStartupSummary(): string {
    const st = this.state;
    const lines: string[] = [];
    lines.push('');
    lines.push(
      this.plainHttp
        ? '================ ProxyHub 真机验证测试台已启动（纯 HTTP 测试模式） ================'
        : '================ ProxyHub 真机验证测试台已启动 ================',
    );
    lines.push(`状态目录：${this.stateDir}`);
    lines.push(`管理首页：${st.adminUrl}`);
    lines.push(`管理员测试密码：${st.adminPassword}`);
    lines.push(`当前场景：排名 ${st.scenario.round} · 首页上限 ${st.scenario.homeLimit} · 空结果 ${st.scenario.empty ? '是' : '否'}`);
    lines.push('');
    if (this.plainHttp) {
      lines.push('【纯 HTTP 测试模式（仅限临时局域网测试，不得用于正式部署）】');
      lines.push('- 不生成/不需要测试 CA，未启动 HTTPS；iPhone/Mac 无需安装描述文件或信任任何证书，直接使用 http:// 地址。');
      lines.push(`- 全部测试入口（/、/sub/*、/api/*、/__harness/*）由 HTTP 反向代理提供：${st.baseUrl}`);
      lines.push(`- 完整配置与 API 改写规则：/sub/config/* 响应内嵌专属节点 URL 与 /api/* 2xx JSON 响应中的内部基址由 ${st.urlRewrite?.from ?? ''} 改写为 ${st.baseUrl}；其他 /sub/* 内容逐字节透传；产品代码未修改、未放宽 HTTPS 校验。`);
    } else {
      const ca = st.ca;
      if (ca === null) throw new Error('HTTPS 模式缺少测试 CA 状态');
      lines.push('【测试 CA 下载与安装】');
      lines.push(`- iPhone 描述文件（HTTP）：${ca.profileHttpUrl}`);
      lines.push(`- iPhone 描述文件（HTTPS）：${ca.profileHttpsUrl}`);
      lines.push(`- CA 证书（HTTPS）：${ca.caHttpsUrl}`);
      lines.push(`- 本地文件：${ca.mobileconfigPath}（可 AirDrop）`);
      lines.push(`- CA 名称/指纹：${ca.cn} / ${ca.fingerprint256}`);
      lines.push('  安装步骤：Safari 打开描述文件地址并允许下载 → 设置 → 通用 → VPN 与设备管理 → 安装描述文件（需锁屏密码）→ 设置 → 通用 → 关于本机 → 证书信任设置 → 对测试 CA 开启完全信任。');
    }
    lines.push('');
    lines.push('【六份完整配置地址】');
    for (const cfg of st.scenario.configs) {
      lines.push(`- [${cfg.key}] ${cfg.name}（${cfg.client.toUpperCase()}，上限 ${cfg.regionLimit}，短编号 ${cfg.shortId}，${cfg.deleted ? '已删除' : '有效'}）`);
      lines.push(`    完整配置：${cfg.configUrl}`);
      lines.push(`    专属节点：${cfg.providerUrl}`);
    }
    lines.push('');
    lines.push('【小火箭单节点链接与二维码 PNG】');
    for (const scenario of st.scenario.shadowrocket) {
      const cur = scenario.current;
      if (cur === null) {
        lines.push(`- [${scenario.key}] ${scenario.nodeName}：未签发`);
        continue;
      }
      lines.push(
        `- [${scenario.key}] ${scenario.nodeName}（短编号 ${cur.shortId}，状态 ${cur.status}${cur.revokedReason ? `/${cur.revokedReason}` : ''}，valid=${cur.valid}）`,
      );
      lines.push(`    单节点订阅地址：${cur.url}`);
      lines.push(`    二维码 PNG：${path.join(this.stateDir, cur.qrFile)}（内容为服务端返回 qrPayload，SHA-256 ${cur.qrPayloadSha256}）`);
      if (cur.httpStatusAfterChange !== null) {
        lines.push(`    旧地址 HTTP 状态：${cur.httpStatusAfterChange}`);
      }
    }
    lines.push('');
    lines.push('【控制命令速查】');
    lines.push(`  node apps/server/verification/devices/harness.ts control --state-dir '${this.stateDir}' status`);
    lines.push('  round1 | round2 | empty | limit 1 | limit 5 | limit 10');
    lines.push('  delete clashExplicit5 | delete qx5');
    lines.push('  revoke tokyo03 | reissue tokyo03');
    lines.push('  ineligible singapore03 | restore singapore03 | reissue singapore03');
    lines.push('  restart | reset | export | stop');
    lines.push('');
    lines.push('【场景预期客户端可见结果（对照 RECORD.md / acceptance 12-A–E）】');
    lines.push(...this.expectedLines().map((line) => `  ${line}`));
    lines.push('');
    lines.push(`操作单：${path.join(this.stateDir, OPERATIONS_FILE_NAME)}`);
    lines.push(`状态文件：${path.join(this.stateDir, STATE_FILE_NAME)}`);
    lines.push(`本地控制端口：${st.control.url}（仅 127.0.0.1，令牌在 state.json）`);
    lines.push('按 Ctrl-C 或执行 control stop 停止测试台。');
    lines.push('==============================================================');
    lines.push('');
    return lines.join('\n');
  }
}

function safeGit(args: string[]): string {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '未知';
  }
}

// ---------------------------------------------------------------------------
// 命令行解析与入口
// ---------------------------------------------------------------------------

interface ParsedServeOptions {
  stateDir?: string;
  port: number;
  httpPort: number;
  lanIp?: string;
  keepState: boolean;
  plainHttp: boolean;
}

interface ParsedControlOptions {
  stateDir: string;
  json: boolean;
  command: string;
  args: string[];
}

const USAGE = `ProxyHub 真机验证测试台

用法：
  node apps/server/verification/devices/harness.ts [选项]
  node apps/server/verification/devices/harness.ts control --state-dir <目录> [--json] <命令> [参数...]

测试台选项：
  --state-dir <目录>   状态目录（默认在系统临时目录新建 proxyhub-device-harness-*，退出时删除）
  --plain-http         纯 HTTP 测试模式：不生成/不需要测试 CA、不启动 HTTPS；仅用 HTTP 反向代理在
                       --http-port 提供全部入口（/、/sub/*、/api/*、/__harness/*），所有地址为
                       http://<LAN-IP>:<http-port>/...；仅限临时真机验证，不得用于正式部署
  --port <端口>        HTTPS 模式对外端口（默认 ${DEFAULT_HTTPS_PORT}，0 表示自动选择）；
                       纯 HTTP 模式不监听此端口，仅作为产品内部 HTTPS 基址端口用于响应体地址改写规则
  --http-port <端口>   HTTPS 模式下为测试 CA 下载的 HTTP 辅助端口（默认 ${DEFAULT_HTTP_PORT}）；
                       纯 HTTP 模式下为完整 HTTP 反向代理端口（默认 ${DEFAULT_HTTP_PORT}，0 表示自动选择）
  --lan-ip <IPv4>      指定首页/证书使用的 LAN IP（默认运行时探测当前非回环 IPv4）
  --keep-state         默认临时目录退出时保留（显式 --state-dir 总是保留，需手动清理）
  --help               显示本帮助

控制子命令：
  control --state-dir <目录> [--json] <命令> [参数...]
  命令：${CONTROL_COMMAND_EXAMPLES.join('、')}
`;

function parseServeArgs(argv: string[]): ParsedServeOptions | 'help' {
  const out: ParsedServeOptions = {
    port: DEFAULT_HTTPS_PORT,
    httpPort: DEFAULT_HTTP_PORT,
    keepState: false,
    plainHttp: false,
  };
  const readValue = (index: number, flag: string): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${flag} 缺少参数值`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') return 'help';
    if (arg === '--state-dir') {
      out.stateDir = path.resolve(readValue(i, arg));
      i += 1;
    } else if (arg.startsWith('--state-dir=')) {
      out.stateDir = path.resolve(arg.slice('--state-dir='.length));
    } else if (arg === '--port') {
      out.port = parsePort(readValue(i, arg), '--port');
      i += 1;
    } else if (arg.startsWith('--port=')) {
      out.port = parsePort(arg.slice('--port='.length), '--port');
    } else if (arg === '--http-port') {
      out.httpPort = parsePort(readValue(i, arg), '--http-port');
      i += 1;
    } else if (arg.startsWith('--http-port=')) {
      out.httpPort = parsePort(arg.slice('--http-port='.length), '--http-port');
    } else if (arg === '--lan-ip') {
      out.lanIp = readValue(i, arg);
      i += 1;
    } else if (arg.startsWith('--lan-ip=')) {
      out.lanIp = arg.slice('--lan-ip='.length);
    } else if (arg === '--keep-state') {
      out.keepState = true;
    } else if (arg === '--plain-http') {
      out.plainHttp = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return out;
}

function parsePort(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} 必须为 0-65535 的整数`);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`${flag} 必须为 0-65535 的整数`);
  }
  return value;
}

function parseControlArgs(argv: string[]): ParsedControlOptions {
  let stateDir: string | undefined;
  let json = false;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--state-dir') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--state-dir 缺少参数值');
      stateDir = path.resolve(value);
      i += 1;
    } else if (arg.startsWith('--state-dir=')) {
      stateDir = path.resolve(arg.slice('--state-dir='.length));
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      throw new Error(USAGE);
    } else {
      rest.push(arg);
    }
  }
  if (stateDir === undefined) throw new Error('control 子命令需要 --state-dir <目录>');
  const command = rest[0];
  if (command === undefined) throw new Error('control 子命令缺少命令名称');
  return { stateDir, json, command, args: rest.slice(1) };
}

async function runControlClient(options: ParsedControlOptions): Promise<number> {
  const statePath = path.join(options.stateDir, STATE_FILE_NAME);
  if (!existsSync(statePath)) {
    process.stderr.write(`找不到测试台状态文件：${statePath}\n`);
    return 1;
  }
  let state: HarnessState;
  try {
    state = safeReadJson<HarnessState>(statePath);
  } catch (error) {
    process.stderr.write(
      `无法解析状态文件：${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  if (state.control === undefined || state.control.url === '' || state.control.token === '') {
    process.stderr.write('状态文件中缺少控制端口信息；测试台可能尚未就绪。\n');
    return 1;
  }
  let response: Response;
  try {
    response = await fetch(`${state.control.url}/command`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Harness-Control-Token': state.control.token,
      },
      body: JSON.stringify({ command: options.command, args: options.args }),
    });
  } catch (error) {
    process.stderr.write(
      `无法连接本地控制端口（测试台是否已停止？）：${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  const text = await response.text();
  let payload: {
    ok?: boolean;
    command?: string;
    message?: string;
    error?: string;
    summary?: unknown;
    state?: unknown;
  };
  try {
    payload = JSON.parse(text) as typeof payload;
  } catch {
    process.stderr.write(`控制端口返回无法解析：${text.slice(0, 300)}\n`);
    return 1;
  }
  if (!response.ok || payload.ok !== true) {
    process.stderr.write(`控制命令失败：${payload.error ?? text.slice(0, 300)}\n`);
    return 1;
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`${payload.message ?? '完成'}\n`);
  if (options.command.toLowerCase() === 'status' || options.command.toLowerCase() === 'export') {
    if (payload.summary !== undefined) {
      process.stdout.write(`${JSON.stringify(payload.summary, null, 2)}\n`);
    }
  }
  return 0;
}

async function runServe(argv: string[]): Promise<void> {
  const parsed = parseServeArgs(argv);
  if (parsed === 'help') {
    process.stdout.write(USAGE);
    return;
  }
  if (!existsSync(path.join(WEB_DIR, 'index.html'))) {
    throw new Error(
      `未找到前端构建产物：${path.relative(REPO_ROOT, path.join(WEB_DIR, 'index.html'))}。请先在仓库根目录执行 pnpm install --frozen-lockfile && pnpm build。`,
    );
  }
  if (!existsSync(ADMIN_CLI)) {
    throw new Error(
      `未找到管理员 CLI 构建产物：${path.relative(REPO_ROOT, ADMIN_CLI)}。请先执行 pnpm build。`,
    );
  }
  if (!parsed.plainHttp && parsed.port !== 0 && parsed.httpPort !== 0 && parsed.port === parsed.httpPort) {
    throw new Error('--port 与 --http-port 不能相同');
  }

  let stateDir: string;
  let explicitStateDir = false;
  if (parsed.stateDir !== undefined) {
    explicitStateDir = true;
    if (existsSync(parsed.stateDir)) {
      const statEntries = readdirSync(parsed.stateDir);
      if (statEntries.length > 0) {
        throw new Error(
          `状态目录已存在且非空：${parsed.stateDir}。请改用新的目录，或确认已清理后再试（避免覆盖旧测试数据）。`,
        );
      }
    } else {
      ensureDirectory(parsed.stateDir, 0o700);
    }
    stateDir = parsed.stateDir;
  } else {
    stateDir = mkdtempSync(path.join(tmpdir(), 'proxyhub-device-harness-'));
    try {
      chmodSync(stateDir, 0o700);
    } catch {
      // 尽力而为。
    }
  }

  let harness: Harness | null = null;
  let exitCode = 0;
  try {
    harness = new Harness({
      stateDir,
      explicitStateDir,
      keepState: parsed.keepState,
      plainHttp: parsed.plainHttp,
      port: parsed.port,
      httpPort: parsed.httpPort,
      ...(parsed.lanIp === undefined ? {} : { lanIpOverride: parsed.lanIp }),
    });
    const onSignal = (signal: NodeJS.Signals): void => {
      if (harness === null) return;
      void harness.shutdown(signal).then(() => {
        process.exitCode = 0;
      });
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    await harness.start();
    // 保持事件循环，直到收到信号或控制 stop。
    await new Promise<void>(() => undefined);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`测试台启动/运行失败：${redactSensitiveText(message)}\n`);
    exitCode = 1;
    if (harness !== null) {
      try {
        await harness.shutdown('startup-error');
      } catch {
        // 清理失败不覆盖原始错误。
      }
    } else {
      // 构造阶段失败（例如证书生成前）也要清理自动临时目录。
      if (!explicitStateDir) {
        rmSync(stateDir, { recursive: true, force: true });
      }
    }
  }
  process.exitCode = exitCode;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'control') {
    const options = parseControlArgs(argv.slice(1));
    const code = await runControlClient(options);
    process.exitCode = code;
    return;
  }
  await runServe(argv);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
