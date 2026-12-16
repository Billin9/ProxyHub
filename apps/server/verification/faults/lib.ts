import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import {
  ADMIN_SESSION_COOKIE_NAME,
  ROUTES,
  type ApiFailure,
  type ApiHomeSnapshot,
  type ApiSourceActionResult,
  type ApiSourceItem,
  type ApiSuccess,
  type ConfigSubscriptionApiView,
  type IssuedLinkApiView,
  type SessionStatus,
  type TaskSubmitResult,
} from '@proxyhub/contracts';
import { buildApp } from '../../src/app.ts';
import { hashPassword, hashSessionToken } from '../../src/auth/index.ts';
import {
  ManualClock,
  type TaskExecutionResult,
  type TaskExecutor,
  type TaskExecutorContext,
} from '../../src/scheduling/index.ts';
import type {
  ProxyHubStorage,
  RawNode,
  RecordProbeInput,
} from '../../src/storage/index.ts';
import {
  parseSubscriptionText,
  subscriptionError,
  type ParsedSubscription,
  type SubscriptionError,
  type SubscriptionResult,
} from '../../src/subscription/index.ts';
import type { NodeAssessment, NonSelectedReason, RankingEligibility, WebVerdict } from '@proxyhub/contracts';

/** 仓库根目录（apps/server/verification/faults/lib.ts → 上溯 4 层）。 */
export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');
export const FIXTURES_ROOT = path.join(REPO_ROOT, 'fixtures');
export const BASE_URL = 'https://hub.example.test';
export const ADMIN_PASSWORD = 'ph25-admin-password-1';
export const ADMIN_PASSWORD_2 = 'ph25-admin-password-2';
export const RECOVERY_OLD_PASSWORD = 'ph25-recovery-old-password-1';
export const RECOVERY_NEW_PASSWORD = 'ph25-recovery-new-password-1';
export const RECOVERY_TRUSTED_PASSWORD = 'ph25-recovery-trusted-password-1';

// ---------------------------------------------------------------------------
// 敏感信息登记与脱敏
// ---------------------------------------------------------------------------

const registeredSecrets = new Set<string>();

export function registerSecret(value: string | null | undefined): void {
  if (typeof value !== 'string') return;
  if (value.length < 8) return;
  registeredSecrets.add(value);
}

export function knownSecrets(): string[] {
  return [...registeredSecrets].sort((a, b) => b.length - a.length);
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function tokenFingerprint(token: string): string {
  return sha256Hex(token).slice(0, 12);
}

/** 把已知密码、令牌、Cookie 与通用订阅路径替换为 [REDACTED]。 */
export function sanitizeText(input: string): string {
  let output = input;
  for (const secret of knownSecrets()) {
    if (output.includes(secret)) output = output.split(secret).join('[REDACTED]');
  }
  output = output.replace(
    /(\/sub\/(?:clash|qx|config|provider|rocket)\/)[A-Za-z0-9_-]{16,}/g,
    '$1[REDACTED]',
  );
  output = output.replace(
    /([?&](?:token|password|currentPassword|newPassword|session)=)[^&\s"'#]+/gi,
    '$1[REDACTED]',
  );
  output = output.replace(
    new RegExp(`(${ADMIN_SESSION_COOKIE_NAME}=)[^;\\s"']+`, 'g'),
    '$1[REDACTED]',
  );
  return output;
}

/** 在给定文本中查找是否出现任何已登记秘密（用于日志/记录泄露检查）。 */
export function findSecretLeaks(text: string): string[] {
  const hits: string[] = [];
  for (const secret of knownSecrets()) {
    if (text.includes(secret)) hits.push(`secret(len=${secret.length},fp=${tokenFingerprint(secret)})`);
  }
  return hits;
}

export function extractTokenFromUrl(url: string): string | null {
  const match = /\/sub\/(?:clash|qx|config|provider|rocket)\/([A-Za-z0-9_-]+)/.exec(url);
  if (!match) return null;
  const token = match[1] ?? null;
  if (token !== null) registerSecret(token);
  return token;
}

// ---------------------------------------------------------------------------
// 夹具与数据集行为
// ---------------------------------------------------------------------------

export function fixturePath(...parts: string[]): string {
  return path.join(FIXTURES_ROOT, ...parts);
}

export function readFixtureText(relativePath: string): string {
  return readFileSync(fixturePath(relativePath), 'utf8');
}

export function fixtureSha256(relativePath: string): string {
  return sha256Hex(readFileSync(fixturePath(relativePath)));
}

export function loadDataset<T = Record<string, unknown>>(fileName: string): T {
  return JSON.parse(readFixtureText(path.join('datasets', fileName))) as T;
}

export function routeFromFixture(relativePath: string): string {
  return readFixtureText(relativePath);
}

export function httpErrorRoute(status: number): SubscriptionError {
  return subscriptionError('http_error', { status });
}

export function timeoutRoute(): SubscriptionError {
  return subscriptionError('timeout', { timeoutMs: 30_000 });
}

export function emptyRoute(): string {
  return readFixtureText('sources/responses/empty.yaml');
}

export function corruptRoute(): string {
  return readFixtureText('sources/responses/corrupt.yaml');
}

export function incompleteRoute(): string {
  return readFixtureText('sources/responses/incomplete.yaml');
}

export type NodeBehavior =
  | {
      kind: 'accessible';
      egressIp: string;
      regionCode: string | null;
      latencyMs: number;
      beforeIp?: string;
      afterIp?: string;
    }
  | {
      kind: 'restricted';
      egressIp: string;
      regionCode: string | null;
      reason?: 'region_unsupported' | 'service_unavailable';
      latencyMs?: number;
    }
  | {
      kind: 'unknown';
      egressIp: string;
      regionCode: string | null;
      reason?:
        | 'timeout'
        | 'captcha'
        | 'login_intercept'
        | 'blank_page'
        | 'load_failed'
        | 'unrecognized_question_ui';
    }
  | {
      kind: 'egress_changed';
      beforeIp: string;
      afterIp: string;
      regionCode: string;
      latencyMs: number;
    }
  | { kind: 'region_unknown'; egressIp: string; latencyMs: number }
  | { kind: 'latency_failed'; egressIp: string; regionCode: string }
  | { kind: 'protocol_incompatible' };

export interface DatasetNode {
  node_id?: string;
  name: string;
  protocol?: string;
  server?: string;
  port?: number;
  exit_ip?: string | null;
  exit_ip_before?: string | null;
  exit_ip_after?: string | null;
  exit_geo?: string | null;
  latency_ms?: number | null;
  latency_error?: string | null;
  static_compatible?: boolean;
  gemini?: {
    verdict?: string | null;
    unknown_reason?: string | null;
    reason?: string | null;
  } | null;
  expected?: {
    accessibility?: string;
    reason?: string | null;
  } | null;
}

function mapUnknownReason(raw: string | null | undefined): NonNullable<
  Extract<NodeBehavior, { kind: 'unknown' }>['reason']
> {
  switch (raw) {
    case 'timeout':
      return 'timeout';
    case 'captcha':
      return 'captcha';
    case 'login_intercept':
      return 'login_intercept';
    case 'blank':
    case 'blank_page':
      return 'blank_page';
    case 'load_failed':
    case 'failed':
      return 'load_failed';
    default:
      return 'unrecognized_question_ui';
  }
}

function lowerRegion(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length !== 2 || !/^[A-Za-z]{2}$/.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

/** 从数据集节点（可含覆盖）推导可交给模拟执行器的行为。 */
export function behaviorFromDatasetNode(node: DatasetNode): NodeBehavior {
  if (node.static_compatible === false) return { kind: 'protocol_incompatible' };
  const exitIp =
    (typeof node.exit_ip_after === 'string' && node.exit_ip_after.length > 0
      ? node.exit_ip_after
      : null) ??
    (typeof node.exit_ip === 'string' && node.exit_ip.length > 0 ? node.exit_ip : null) ??
    '203.0.113.250';
  const regionCode = lowerRegion(node.exit_geo);
  const verdict = node.gemini?.verdict ?? node.expected?.accessibility ?? 'accessible';
  if (verdict === 'restricted') {
    return {
      kind: 'restricted',
      egressIp: exitIp,
      regionCode,
      ...(node.gemini?.reason === 'service_unavailable'
        ? { reason: 'service_unavailable' as const }
        : { reason: 'region_unsupported' as const }),
    };
  }
  if (verdict === 'unknown' || verdict === 'not_probed') {
    return {
      kind: 'unknown',
      egressIp: exitIp,
      regionCode,
      reason: mapUnknownReason(node.gemini?.unknown_reason ?? node.expected?.reason ?? null),
    };
  }
  const before =
    typeof node.exit_ip_before === 'string' && node.exit_ip_before.length > 0
      ? node.exit_ip_before
      : exitIp;
  const after =
    typeof node.exit_ip_after === 'string' && node.exit_ip_after.length > 0
      ? node.exit_ip_after
      : exitIp;
  if (before !== after) {
    return {
      kind: 'egress_changed',
      beforeIp: before,
      afterIp: after,
      regionCode: regionCode ?? 'jp',
      latencyMs: typeof node.latency_ms === 'number' ? node.latency_ms : 50,
    };
  }
  if (node.latency_error !== null && node.latency_error !== undefined) {
    return { kind: 'latency_failed', egressIp: exitIp, regionCode: regionCode ?? 'jp' };
  }
  if (typeof node.latency_ms !== 'number') {
    return { kind: 'latency_failed', egressIp: exitIp, regionCode: regionCode ?? 'jp' };
  }
  if (regionCode === null) {
    return { kind: 'region_unknown', egressIp: exitIp, latencyMs: node.latency_ms };
  }
  return {
    kind: 'accessible',
    egressIp: exitIp,
    regionCode,
    latencyMs: node.latency_ms,
    ...(before !== after ? { beforeIp: before, afterIp: after } : {}),
  };
}

export function applyNodeOverride(node: DatasetNode, override: Record<string, unknown>): DatasetNode {
  const merged: Record<string, unknown> = { ...(node as unknown as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    if (key === 'gemini' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      merged['gemini'] = {
        ...((node.gemini as Record<string, unknown> | null | undefined) ?? {}),
        ...(value as Record<string, unknown>),
      };
    } else {
      merged[key] = value;
    }
  }
  return merged as unknown as DatasetNode;
}

export function behaviorsFromDatasetNodes(
  nodes: readonly DatasetNode[],
  overrides:
    | Record<string, Record<string, unknown>>
    | ReadonlyArray<{ node_id: string; override: Record<string, unknown> }>
    | undefined = undefined,
): Map<string, NodeBehavior> {
  const overrideById = new Map<string, Record<string, unknown>>();
  if (Array.isArray(overrides)) {
    for (const item of overrides) overrideById.set(item.node_id, item.override);
  } else if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) overrideById.set(key, value);
  }
  const behaviors = new Map<string, NodeBehavior>();
  for (const node of nodes) {
    const id = node.node_id ?? node.name;
    const override = overrideById.get(id ?? '') ?? (overrideById.has(node.name) ? overrideById.get(node.name) : undefined);
    const effective = override === undefined ? node : applyNodeOverride(node, override);
    behaviors.set(effective.name, behaviorFromDatasetNode(effective));
  }
  return behaviors;
}

export function mergeBehaviors(
  ...maps: ReadonlyArray<ReadonlyMap<string, NodeBehavior>>
): Map<string, NodeBehavior> {
  const merged = new Map<string, NodeBehavior>();
  for (const map of maps) for (const [key, value] of map) merged.set(key, value);
  return merged;
}

// ---------------------------------------------------------------------------
// 带路由计数与动态切换的订阅拉取桩
// ---------------------------------------------------------------------------

export interface RouteStub {
  fetcher: (url: string) => Promise<SubscriptionResult<ParsedSubscription>>;
  counts: Map<string, number>;
  routes: Map<string, string | SubscriptionError>;
  set(url: string, value: string | SubscriptionError): void;
  count(url: string): number;
  totalCount(): number;
  resetCounts(): void;
}

export function createRouteStub(
  initial: Record<string, string | SubscriptionError> = {},
): RouteStub {
  const counts = new Map<string, number>();
  const routes = new Map<string, string | SubscriptionError>(Object.entries(initial));
  const fetcher: RouteStub['fetcher'] = async (url) => {
    counts.set(url, (counts.get(url) ?? 0) + 1);
    const value = routes.get(url);
    if (value === undefined) return { ok: false, error: subscriptionError('network_error') };
    if (typeof value !== 'string') return { ok: false, error: value };
    const parsed = parseSubscriptionText(value);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    return { ok: true, value: parsed.value };
  };
  return {
    fetcher,
    counts,
    routes,
    set(url, value) {
      routes.set(url, value);
    },
    count(url) {
      return counts.get(url) ?? 0;
    },
    totalCount() {
      let total = 0;
      for (const count of counts.values()) total += count;
      return total;
    },
    resetCounts() {
      counts.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// 数据集驱动模拟执行器
// ---------------------------------------------------------------------------

export interface ExecutorRunRecord {
  taskId: string;
  scope: { kind: 'full' } | { kind: 'sources'; sourceIds: string[] };
  sourceIds: string[];
  listVersions: Record<string, number>;
  nodes: string[];
  startedAt: string;
  finishedAt: string;
}

export function makeProbeRecord(
  sourceId: string,
  listVersion: number,
  raw: RawNode,
  behavior: NodeBehavior,
  observedAt: string,
): RecordProbeInput {
  const node = { sourceId, nodeKey: raw.nodeKey, listVersion };
  const base = { node, nodeName: raw.name };
  if (behavior.kind === 'protocol_incompatible') {
    return {
      assessment: {
        ...base,
        web: null,
        egress: { state: 'not_observed' },
        latency: { state: 'not_observed' },
        eligibility: { state: 'ineligible', reason: 'protocol_incompatible' },
      },
      observedAt,
      nonSelectedReason: 'protocol_incompatible',
    };
  }
  if (behavior.kind === 'restricted' || behavior.kind === 'unknown') {
    const web: WebVerdict =
      behavior.kind === 'restricted'
        ? {
            kind: 'restricted',
            reason: behavior.reason ?? 'region_unsupported',
            observedAt,
          }
        : {
            kind: 'unknown',
            reason: behavior.reason ?? 'unrecognized_question_ui',
            observedAt,
          };
    const egress = {
      state: 'observed' as const,
      beforeIp: behavior.egressIp,
      afterIp: behavior.egressIp,
      regionCode: behavior.regionCode,
    };
    const latency =
      behavior.kind === 'restricted' && behavior.latencyMs !== undefined
        ? ({ state: 'measured', ms: behavior.latencyMs } as const)
        : ({ state: 'failed' } as const);
    const eligibility: RankingEligibility = {
      state: 'unconfirmed',
      reason: 'egress_unverifiable',
    };
    return {
      assessment: { ...base, web, egress, latency, eligibility },
      observedAt,
      nonSelectedReason: behavior.kind === 'restricted' ? 'web_restricted' : 'web_unknown',
    };
  }
  if (behavior.kind === 'egress_changed') {
    return {
      assessment: {
        ...base,
        web: { kind: 'accessible', reason: null, observedAt },
        egress: {
          state: 'observed',
          beforeIp: behavior.beforeIp,
          afterIp: behavior.afterIp,
          regionCode: behavior.regionCode,
        },
        latency: { state: 'measured', ms: behavior.latencyMs },
        eligibility: { state: 'unconfirmed', reason: 'egress_changed' },
      },
      observedAt,
      nonSelectedReason: 'egress_changed',
    };
  }
  if (behavior.kind === 'region_unknown') {
    return {
      assessment: {
        ...base,
        web: { kind: 'accessible', reason: null, observedAt },
        egress: {
          state: 'observed',
          beforeIp: behavior.egressIp,
          afterIp: behavior.egressIp,
          regionCode: null,
        },
        latency: { state: 'measured', ms: behavior.latencyMs },
        eligibility: { state: 'unconfirmed', reason: 'region_unknown' },
      },
      observedAt,
      nonSelectedReason: 'region_unknown',
    };
  }
  if (behavior.kind === 'latency_failed') {
    return {
      assessment: {
        ...base,
        web: { kind: 'accessible', reason: null, observedAt },
        egress: {
          state: 'observed',
          beforeIp: behavior.egressIp,
          afterIp: behavior.egressIp,
          regionCode: behavior.regionCode,
        },
        latency: { state: 'failed' },
        eligibility: { state: 'unconfirmed', reason: 'latency_failed' },
      },
      observedAt,
      nonSelectedReason: 'latency_failed',
    };
  }
  const beforeIp = behavior.beforeIp ?? behavior.egressIp;
  const afterIp = behavior.afterIp ?? behavior.egressIp;
  const eligibility: RankingEligibility =
    behavior.regionCode === null
      ? { state: 'unconfirmed', reason: 'region_unknown' }
      : { state: 'eligible' };
  const nonSelectedReason: NonSelectedReason | null =
    behavior.regionCode === null ? 'region_unknown' : null;
  const assessment: NodeAssessment = {
    ...base,
    web: { kind: 'accessible', reason: null, observedAt },
    egress: { state: 'observed', beforeIp, afterIp, regionCode: behavior.regionCode },
    latency: { state: 'measured', ms: behavior.latencyMs },
    eligibility,
  };
  return { assessment, observedAt, nonSelectedReason };
}

export interface DatasetExecutorOptions {
  behaviors?: Map<string, NodeBehavior>;
  /** 每次 run 前的钩子（可等待门闩制造排队/运行中状态）。 */
  beforeRun?: (context: TaskExecutorContext) => Promise<void> | void;
  /** 完全接管一次 run（用于部分写入、迟到回包、中断等故障注入）。 */
  customRun?: (
    context: TaskExecutorContext,
    executor: DatasetExecutor,
  ) => Promise<TaskExecutionResult> | TaskExecutionResult;
  /** 每个节点的附加行为（用于 2,000 候选的部分超时等）。 */
  behaviorForNode?: (
    name: string,
    raw: RawNode,
    index: number,
    context: TaskExecutorContext,
  ) => NodeBehavior | undefined;
}

export class DatasetExecutor implements TaskExecutor {
  behaviors: Map<string, NodeBehavior>;
  readonly runs: ExecutorRunRecord[] = [];
  options: DatasetExecutorOptions;
  private storage: ProxyHubStorage | null = null;

  constructor(options: DatasetExecutorOptions = {}) {
    this.options = options;
    this.behaviors = options.behaviors ?? new Map();
  }

  bindStorage(storage: ProxyHubStorage): void {
    this.storage = storage;
  }

  setBehaviors(behaviors: Map<string, NodeBehavior>): void {
    this.behaviors = behaviors;
  }

  setOptions(options: Partial<DatasetExecutorOptions>): void {
    this.options = { ...this.options, ...options };
  }

  boundStorage(): ProxyHubStorage {
    if (this.storage === null) throw new Error('DatasetExecutor 尚未绑定存储');
    return this.storage;
  }

  behaviorFor(raw: RawNode, index: number, context: TaskExecutorContext): NodeBehavior {
    const override = this.options.behaviorForNode?.(raw.name, raw, index, context);
    if (override !== undefined) return override;
    return (
      this.behaviors.get(raw.name) ??
      ({
        kind: 'accessible',
        egressIp: `203.0.113.${(20 + index) % 200}`,
        regionCode: 'jp',
        latencyMs: 50 + index,
      } satisfies NodeBehavior)
    );
  }

  buildRecordsForSource(
    sourceId: string,
    listVersion: number,
    nodes: readonly RawNode[],
    context: TaskExecutorContext,
  ): { records: RecordProbeInput[]; names: string[] } {
    const observedAt = context.now();
    const records: RecordProbeInput[] = [];
    const names: string[] = [];
    nodes.forEach((raw, index) => {
      names.push(raw.name);
      const behavior = this.behaviorFor(raw, index, context);
      records.push(makeProbeRecord(sourceId, listVersion, raw, behavior, observedAt));
    });
    return { records, names };
  }

  async runStandard(context: TaskExecutorContext): Promise<TaskExecutionResult> {
    const storage = this.boundStorage();
    if (this.options.beforeRun !== undefined) await this.options.beforeRun(context);
    const task = context.task;
    const startedAt = context.now();
    const nodes: string[] = [];
    const listVersions: Record<string, number> = {};
    for (const snapshot of task.sourceSnapshots) {
      if (!snapshot.enabled || snapshot.listVersion < 1) continue;
      let list;
      try {
        list = storage.sources.getSourceListVersion(snapshot.sourceId, snapshot.listVersion);
      } catch {
        continue;
      }
      listVersions[snapshot.sourceId] = snapshot.listVersion;
      const built = this.buildRecordsForSource(
        snapshot.sourceId,
        snapshot.listVersion,
        list.nodes,
        context,
      );
      nodes.push(...built.names);
      if (built.records.length > 0) {
        context.recordProbeResults({
          sourceId: snapshot.sourceId,
          listVersion: snapshot.listVersion,
          records: built.records,
        });
      }
    }
    this.runs.push({
      taskId: task.id,
      scope: task.scope,
      sourceIds: task.sourceSnapshots.map((item) => item.sourceId),
      listVersions,
      nodes,
      startedAt,
      finishedAt: context.now(),
    });
    return { endReason: 'normal' };
  }

  async run(context: TaskExecutorContext): Promise<TaskExecutionResult> {
    if (this.options.customRun !== undefined) {
      return await this.options.customRun(context, this);
    }
    return await this.runStandard(context);
  }
}

// ---------------------------------------------------------------------------
// 应用环境（隔离数据目录 + 虚拟时钟 + HTTP 注入）
// ---------------------------------------------------------------------------

export interface StartOptions {
  /** 虚拟时钟起点；默认 new Date()。 */
  startAt?: string | number | Date;
  roundTimeoutMs?: number;
  itemTimeoutMs?: number;
  recoveryIsolated?: boolean;
  autoStart?: boolean;
  publicBaseUrl?: string;
  /** 若为 false，不自动初始化管理员密码。 */
  initAdmin?: boolean;
  password?: string;
  /** 覆盖认证虚拟时钟；默认与调度虚拟时钟一致。 */
  authNow?: () => number;
  /** 登录失败阈值（验证脚本默认放宽，限流专项保持默认）。 */
  maxLoginFailures?: number;
  /** 覆盖登录锁定秒数。 */
  lockoutSeconds?: number;
  /** 使用外部执行器（默认使用 DatasetExecutor）。 */
  executor?: TaskExecutor;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, unknown>;
  body: string;
  json: unknown;
}

export interface PublishStateSnapshot {
  label: string;
  at: string;
  distributionState: string;
  publishedAt: string | null;
  batchVersion: number | null;
  batchId: string | null;
  decision: string | null;
  scope: unknown;
  batchStats: unknown;
  regions: Array<{
    regionCode: string;
    nodes: Array<{
      name: string;
      sourceId: string;
      nodeKey: string;
      origin: string;
      confirmedAt: string;
      latencyMs: number;
      egressIp: string;
    }>;
  }>;
  carryOver: unknown;
  suspension: unknown;
  links: Array<{
    key: string;
    shortId: string | null;
    kind: string;
    fingerprint: string | null;
    httpStatus: number;
    errorCode: string | null;
    status: string | null;
    valid: boolean;
  }>;
  fetchStatus: Array<{
    sourceId: string;
    apiSyncState: string;
    syncMessage: string;
    state: string;
    listVersion: number;
    lastSuccessAt: string | null;
    lastAttemptAt: string | null;
    nodeCount: number | null;
    errorCode: string | null;
  }>;
  homeStats: unknown;
  cacheRetest: unknown;
}

export interface TrackedLink {
  key: string;
  id: string | null;
  shortId: string | null;
  kind: string;
  client: string | null;
  regionLimit: number | null;
  nodeName: string | null;
  nodeKey: string | null;
  sourceId: string | null;
  token: string;
  fingerprint: string;
  url: string;
}

export class FaultEnv {
  readonly root: string;
  readonly dataDir: string;
  readonly logs: string[] = [];
  readonly operationLog: Array<Record<string, unknown>> = [];
  readonly trackedLinks: TrackedLink[] = [];
  readonly routeStub: RouteStub;
  readonly executor: DatasetExecutor;
  readonly authClock: { now: () => number };

  app!: FastifyInstance;
  clock!: ManualClock;
  cookie: string | null = null;
  password = ADMIN_PASSWORD;
  private active = false;

  constructor(options: { root?: string; dataDir?: string; routes?: Record<string, string | SubscriptionError>; behaviors?: Map<string, NodeBehavior> } = {}) {
    this.root = options.root ?? mkdtempSync(path.join(tmpdir(), 'proxyhub-ph25-'));
    this.dataDir = options.dataDir ?? path.join(this.root, 'data');
    this.routeStub = createRouteStub(options.routes ?? {});
    this.executor = new DatasetExecutor({ behaviors: options.behaviors ?? new Map() });
    let authNow = () => Date.now();
    this.authClock = { now: () => authNow() };
    this._resetAuthNow = () => {};
    registerSecret(ADMIN_PASSWORD);
    registerSecret(ADMIN_PASSWORD_2);
    registerSecret(RECOVERY_OLD_PASSWORD);
    registerSecret(RECOVERY_NEW_PASSWORD);
    registerSecret(RECOVERY_TRUSTED_PASSWORD);
  }

  private _resetAuthNow: () => void;

  log(entry: Record<string, unknown>): void {
    this.operationLog.push({ at: new Date(this.clock?.now?.() ?? Date.now()).toISOString(), ...entry });
  }

  async start(options: StartOptions = {}): Promise<FastifyInstance> {
    if (this.active) await this.close();
    const startMs =
      options.startAt === undefined
        ? Date.now()
        : typeof options.startAt === 'number'
          ? options.startAt
          : new Date(options.startAt).getTime();
    this.clock = new ManualClock(startMs);
    this.authClock.now = options.authNow ?? (() => this.clock.now());
    const password = options.password ?? this.password;
    this.password = password;
    registerSecret(password);
    const executor: TaskExecutor = options.executor ?? this.executor;
    const app = await buildApp({
      config: {
        host: '127.0.0.1',
        port: 0,
        dataDir: this.dataDir,
        webDir: path.join(this.root, 'no-web'),
        publicBaseUrl: options.publicBaseUrl ?? BASE_URL,
        ...(options.recoveryIsolated === true ? { recoveryIsolated: true } : {}),
      },
      loggerStream: {
        write: (msg: string) => {
          for (const line of msg.split('\n')) {
            if (line.trim().length > 0) this.logs.push(line);
          }
        },
      },
      auth: {
        now: () => this.authClock.now(),
        ...(options.maxLoginFailures !== undefined
          ? { maxLoginFailures: options.maxLoginFailures }
          : {}),
        ...(options.lockoutSeconds !== undefined
          ? { lockoutSeconds: options.lockoutSeconds }
          : {}),
      },
      scheduler: {
        clock: this.clock,
        executor,
        ...(options.roundTimeoutMs !== undefined ? { roundTimeoutMs: options.roundTimeoutMs } : {}),
        ...(options.itemTimeoutMs !== undefined ? { itemTimeoutMs: options.itemTimeoutMs } : {}),
        ...(options.autoStart === false ? { autoStart: false } : {}),
      },
      sources: {
        fetchSubscription: (url: string) => this.routeStub.fetcher(url),
        refreshBeforeTask: true,
        now: () => this.clock.nowIso(),
      },
    });
    this.app = app;
    this.active = true;
    if (options.executor === undefined) this.executor.bindStorage(app.storage);
    if (options.initAdmin !== false) {
      const existing = app.storage.auth.getAdminCredential();
      if (existing === null) {
        app.storage.auth.setAdminCredential({
          passwordHash: await hashPassword(password),
          updatedAt: this.clock.nowIso(),
        });
      }
    }
    this.cookie = null;
    return app;
  }

  async close(): Promise<void> {
    if (!this.active) return;
    this.active = false;
    try {
      await this.app.close();
    } catch {
      // 忽略重复关闭。
    }
  }

  async dispose(): Promise<void> {
    await this.close();
    rmSync(this.root, { recursive: true, force: true });
  }

  /** 关闭并重启（同一数据目录），可选择新的虚拟时钟与执行器。 */
  async restart(options: StartOptions = {}): Promise<FastifyInstance> {
    await this.close();
    return await this.start(options);
  }

  async login(password = this.password, remember = false): Promise<string> {
    const response = await this.app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: { origin: BASE_URL, 'content-type': 'application/json' },
      payload: { password, remember },
    });
    if (response.statusCode !== 200) {
      throw new Error(`管理员登录失败：HTTP ${response.statusCode} ${response.body}`);
    }
    const rawSetCookie = response.headers['set-cookie'];
    const first = Array.isArray(rawSetCookie) ? rawSetCookie[0] : rawSetCookie;
    if (typeof first !== 'string') throw new Error('登录响应缺少 Set-Cookie');
    const cookie = first.split(';')[0] ?? '';
    const token = cookie.slice(cookie.indexOf('=') + 1);
    registerSecret(token);
    this.cookie = cookie;
    return cookie;
  }

  inject(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD',
    url: string,
    payload?: unknown,
    extraHeaders: Record<string, string> = {},
    options: { auth?: boolean; cookie?: string | null } = {},
  ): Promise<LightMyRequestResponse> {
    const useAuth = options.auth !== false;
    const cookie = options.cookie === undefined ? this.cookie : options.cookie;
    const headers: Record<string, string> = {
      ...(useAuth && cookie !== null ? { cookie } : {}),
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      ...((method === 'POST' || method === 'PUT' || method === 'DELETE') && useAuth
        ? { origin: BASE_URL }
        : {}),
      ...extraHeaders,
    };
    const request: InjectOptions = {
      method,
      url,
      headers,
      ...(payload !== undefined ? { payload: payload as InjectOptions['payload'] } : {}),
    };
    return this.app.inject(request);
  }

  async api<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ status: number; data: T | null; body: string; json: unknown; headers: Record<string, unknown> }> {
    const response = await this.inject(method, url, payload, extraHeaders);
    let json: unknown = null;
    try {
      json = response.json();
    } catch {
      json = null;
    }
    const envelope = json as ApiSuccess<T> | ApiFailure | null;
    const data =
      envelope !== null && typeof envelope === 'object' && 'data' in envelope
        ? (envelope.data as T)
        : null;
    return {
      status: response.statusCode,
      data,
      body: response.body,
      json,
      headers: response.headers as Record<string, unknown>,
    };
  }

  async getJson<T>(url: string): Promise<T> {
    const result = await this.api<T>('GET', url);
    if (result.status !== 200 || result.data === null) {
      throw new Error(`GET ${url} 失败：HTTP ${result.status} ${result.body}`);
    }
    return result.data;
  }

  async page(url: string, headers: Record<string, string> = {}, cookie: string | null = null): Promise<HttpResponse> {
    const response = await this.app.inject({
      method: 'GET',
      url,
      headers: { ...(cookie !== null ? { cookie } : {}), ...headers },
    });
    let json: unknown = null;
    try {
      json = response.json();
    } catch {
      json = null;
    }
    return {
      status: response.statusCode,
      headers: response.headers as Record<string, unknown>,
      body: response.body,
      json,
    };
  }

  /** 等待调度器空闲（含准备阶段与当前运行任务）。 */
  async waitIdle(): Promise<void> {
    await this.app.scheduler.waitForIdle();
    for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    await this.app.scheduler.waitForIdle();
  }

  async advanceTo(iso: string | number | Date): Promise<void> {
    await this.clock.advanceTo(iso);
    await this.waitIdle();
  }

  async advanceBy(ms: number): Promise<void> {
    await this.clock.advanceBy(ms);
    await this.waitIdle();
  }

  nowIso(): string {
    return this.clock.nowIso();
  }

  homeSnapshot(): Promise<ApiHomeSnapshot> {
    return this.getJson<ApiHomeSnapshot>(ROUTES.homeSnapshot);
  }

  sources(): Promise<ApiSourceItem[]> {
    return this.getJson<ApiSourceItem[]>(ROUTES.sources);
  }

  links(includeRevoked = true): Promise<IssuedLinkApiView[]> {
    const query = includeRevoked ? '?includeRevoked=true' : '';
    return this.getJson<IssuedLinkApiView[]>(`${ROUTES.links}${query}`);
  }

  configs(): Promise<ConfigSubscriptionApiView[]> {
    return this.getJson<ConfigSubscriptionApiView[]>(ROUTES.configSubscriptions);
  }

  async tasks(): Promise<unknown> {
    return await this.getJson<unknown>(ROUTES.tasks);
  }

  /** 从链接管理 API 获取链接并登记为跟踪对象（按记录 ID 去重）。 */
  async trackLinksFromApi(
    filter?: (view: IssuedLinkApiView) => boolean,
  ): Promise<TrackedLink[]> {
    const views = await this.links(true);
    const added: TrackedLink[] = [];
    for (const view of views) {
      if (filter !== undefined && !filter(view)) continue;
      const existing = this.trackedLinks.find((item) => item.id === view.id);
      if (existing !== undefined) continue;
      if (view.url === null) continue;
      const token = extractTokenFromUrl(view.url);
      if (token === null) continue;
      const tracked: TrackedLink = {
        key: `${view.kind}:${view.shortId}`,
        id: view.id,
        shortId: view.shortId,
        kind: view.kind,
        client: view.client,
        regionLimit: view.regionLimit,
        nodeName: view.nodeName,
        nodeKey: view.nodeKey,
        sourceId: view.sourceId,
        token,
        fingerprint: tokenFingerprint(token),
        url: view.url,
      };
      this.trackedLinks.push(tracked);
      added.push(tracked);
    }
    return added;
  }

  async issueQuick(client: 'clash' | 'qx', regionLimit: number, requestId?: string): Promise<TrackedLink> {
    const result = await this.api<{
      link: IssuedLinkApiView;
      url: string;
      reused: boolean;
      replayed: boolean;
    }>('POST', ROUTES.linksQuick, { client, regionLimit }, requestId === undefined ? {} : { 'idempotency-key': requestId });
    if (result.status !== 200 || result.data === null) {
      throw new Error(`签发快捷地址失败：HTTP ${result.status} ${result.body}`);
    }
    return this.trackLinkFromView(result.data.link);
  }

  async issueShadowrocket(sourceId: string, nodeKey: string, requestId?: string): Promise<TrackedLink> {
    const result = await this.api<{
      link: IssuedLinkApiView;
      url: string;
      qrPayload: string;
      reused: boolean;
      replayed: boolean;
    }>(
      'POST',
      ROUTES.linksShadowrocket,
      { sourceId, nodeKey },
      requestId === undefined ? {} : { 'idempotency-key': requestId },
    );
    if (result.status !== 200 || result.data === null) {
      throw new Error(`签发小火箭链接失败：HTTP ${result.status} ${result.body}`);
    }
    return this.trackLinkFromView(result.data.link);
  }

  trackLinkFromView(view: IssuedLinkApiView): TrackedLink {
    const url = view.url;
    if (url === null) throw new Error('链接地址为空，无法跟踪');
    const token = extractTokenFromUrl(url);
    if (token === null) throw new Error('无法从链接地址解析令牌');
    const existing = this.trackedLinks.find((item) => item.id === view.id);
    if (existing !== undefined) return existing;
    const tracked: TrackedLink = {
      key: `${view.kind}:${view.shortId}`,
      id: view.id,
      shortId: view.shortId,
      kind: view.kind,
      client: view.client,
      regionLimit: view.regionLimit,
      nodeName: view.nodeName,
      nodeKey: view.nodeKey,
      sourceId: view.sourceId,
      token,
      fingerprint: tokenFingerprint(token),
      url,
    };
    this.trackedLinks.push(tracked);
    return tracked;
  }

  async probeLinks(
    links: readonly TrackedLink[] = this.trackedLinks,
    views?: readonly IssuedLinkApiView[],
  ): Promise<PublishStateSnapshot['links']> {
    const viewByShort = new Map((views ?? []).map((view) => [view.shortId, view]));
    const out: PublishStateSnapshot['links'] = [];
    for (const link of links) {
      const response = await this.app.inject({ method: 'GET', url: link.url });
      let errorCode: string | null = null;
      try {
        const parsed = response.json() as ApiFailure;
        if (parsed?.error?.code) errorCode = parsed.error.code;
      } catch {
        errorCode = null;
      }
      const view = viewByShort.get(link.shortId ?? '');
      out.push({
        key: link.key,
        shortId: link.shortId,
        kind: link.kind,
        fingerprint: link.fingerprint,
        httpStatus: response.statusCode,
        errorCode,
        status: view?.status ?? null,
        valid: view?.valid ?? response.statusCode === 200,
      });
    }
    return out;
  }

  /** 捕获当前“对外可见状态”：分发批次、发布时间、链接响应与来源同步状态。 */
  async captureState(
    label: string,
    options: { links?: readonly TrackedLink[]; includeViews?: boolean } = {},
  ): Promise<PublishStateSnapshot> {
    const snapshot = await this.homeSnapshot();
    const views = await this.links(true);
    const batches = this.app.storage.publishing.listPublishBatches();
    const activeBatch = this.app.storage.publishing.getDistribution().status.activeBatch;
    const activeIndex = activeBatch === null
      ? -1
      : batches.findIndex((batch) => batch.id === activeBatch.id);
    const sourceItems = await this.sources();
    const links = await this.probeLinks(options.links ?? this.trackedLinks, views);
    return {
      label,
      at: this.clock.nowIso(),
      distributionState: snapshot.state,
      publishedAt: snapshot.publishedAt,
      batchVersion: activeIndex >= 0 ? batches.length - activeIndex : null,
      batchId: activeBatch?.id ?? null,
      decision: activeBatch?.decision ?? null,
      scope: activeBatch?.scope ?? null,
      batchStats: activeBatch?.stats ?? null,
      regions: (activeBatch?.regions ?? []).map((region) => ({
        regionCode: region.regionCode,
        nodes: region.nodes.map((node) => ({
          name: node.name,
          sourceId: node.node.sourceId,
          nodeKey: node.node.nodeKey,
          origin: node.origin,
          confirmedAt: node.confirmedAt,
          latencyMs: node.latencyMs,
          egressIp: node.egressIp,
        })),
      })),
      carryOver: activeBatch?.carryOver ?? null,
      suspension: snapshot.suspension,
      links,
      fetchStatus: sourceItems.map((item) => {
        const record = this.app.storage.sources.getSource(item.id);
        return {
          sourceId: item.id,
          apiSyncState: item.syncState,
          syncMessage: item.syncMessage,
          state: record?.fetchStatus.state ?? item.syncState,
          listVersion: item.listVersion,
          lastSuccessAt: item.lastSuccessAt,
          lastAttemptAt: record?.fetchStatus.lastAttemptAt ?? null,
          nodeCount: item.nodeCount,
          errorCode: record?.fetchStatus.error?.code ?? null,
        };
      }),
      homeStats: snapshot.stats,
      cacheRetest: snapshot.cacheRetest,
    };
  }
}

// ---------------------------------------------------------------------------
// 检查记录
// ---------------------------------------------------------------------------

export interface CheckItem {
  id: string;
  title: string;
  expected: string;
  actual: string;
  passed: boolean;
  evidence?: unknown;
}

export class CheckList {
  readonly items: CheckItem[] = [];

  add(
    id: string,
    title: string,
    expected: string,
    actual: string,
    passed: boolean,
    evidence?: unknown,
  ): void {
    this.items.push({
      id,
      title,
      expected,
      actual,
      passed,
      ...(evidence === undefined ? {} : { evidence }),
    });
  }

  equal(id: string, title: string, expected: unknown, actual: unknown, evidence?: unknown): void {
    const passed = isDeepStrictEqual(expected, actual);
    this.add(
      id,
      title,
      JSON.stringify(expected),
      JSON.stringify(actual),
      passed,
      evidence,
    );
  }

  truthy(
    id: string,
    title: string,
    expected: string,
    condition: boolean,
    actual: string,
    evidence?: unknown,
  ): void {
    this.add(id, title, expected, actual, condition, evidence);
  }
}

export interface ScenarioResult {
  id: string;
  title: string;
  acceptanceGroups: string[];
  checks: CheckItem[];
  states?: PublishStateSnapshot[];
  tables?: Record<string, unknown>;
  notes?: string[];
  defects?: Array<Record<string, unknown>>;
  error?: string;
}

export function summarizeScenario(scenario: ScenarioResult): {
  passed: number;
  failed: number;
  total: number;
} {
  const passed = scenario.checks.filter((item) => item.passed).length;
  const total = scenario.checks.length;
  return { passed, failed: total - passed, total };
}

// ---------------------------------------------------------------------------
// 进程 / 文件 / SQLite 故障辅助
// ---------------------------------------------------------------------------

export interface CliResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export function runCli(
  cliPath: string,
  args: string[],
  dataDir: string,
  options: { input?: string; env?: Record<string, string | undefined>; timeoutMs?: number } = {},
): CliResult {
  const env: NodeJS.ProcessEnv = { ...process.env, PROXYHUB_DATA_DIR: dataDir };
  delete env.PROXYHUB_RECOVERY_ISOLATED;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    input: options.input ?? '',
    encoding: 'utf8',
    env,
    timeout: options.timeoutMs ?? 60_000,
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export function runTsWorker(
  scriptPath: string,
  env: Record<string, string>,
  timeoutMs = 60_000,
): CliResult {
  const result = spawnSync(process.execPath, [scriptPath], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: timeoutMs,
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export function recoveryCliPath(): string {
  return path.join(REPO_ROOT, 'apps', 'server', 'dist', 'recovery-cli.js');
}

export function adminCliPath(): string {
  return path.join(REPO_ROOT, 'apps', 'server', 'dist', 'admin-cli.js');
}

export function copyDir(source: string, destination: string): void {
  cpSync(source, destination, { recursive: true });
}

export function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFilesRecursive(full));
    else if (entry.isFile()) files.push(full);
  }
  return files.sort();
}

export function dirStats(dir: string): { files: number; bytes: number; names: string[] } {
  const files = listFilesRecursive(dir);
  let bytes = 0;
  for (const file of files) bytes += statSync(file).size;
  return {
    files: files.length,
    bytes,
    names: files.map((file) => path.relative(dir, file)),
  };
}

export function rawNodeCountInStorage(storage: ProxyHubStorage, sourceId: string): number {
  const source = storage.sources.getSource(sourceId);
  if (!source || source.listVersion < 1) return 0;
  return storage.sources.getSourceListVersion(sourceId, source.listVersion).nodes.length;
}

export function nodeKeyByName(storage: ProxyHubStorage, sourceId: string, name: string): string {
  const source = storage.sources.getSource(sourceId);
  if (!source) throw new Error(`缺少来源 ${sourceId}`);
  const list = storage.sources.getSourceListVersion(sourceId, source.listVersion);
  const found = list.nodes.find((node) => node.name === name);
  if (!found) throw new Error(`来源 ${sourceId} 中缺少节点 ${name}`);
  return found.nodeKey;
}

export function sessionCookieFrom(response: LightMyRequestResponse): string {
  const raw = response.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== 'string') throw new Error('响应缺少 Set-Cookie');
  const cookie = first.split(';')[0] ?? '';
  const token = cookie.slice(cookie.indexOf('=') + 1);
  registerSecret(token);
  return cookie;
}

export async function sessionState(
  app: FastifyInstance,
  cookie: string | null,
): Promise<SessionStatus> {
  const response = await app.inject({
    method: 'GET',
    url: ROUTES.session,
    headers: cookie === null ? {} : { cookie },
  });
  if (response.statusCode !== 200) {
    return { state: 'anonymous' } as SessionStatus;
  }
  return (response.json() as ApiSuccess<SessionStatus>).data;
}

export function hashTokenForTest(token: string): string {
  return hashSessionToken(token);
}

export { ADMIN_SESSION_COOKIE_NAME };
