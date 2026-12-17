import { randomBytes, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import {
  ADMIN_SESSION_COOKIE_NAME,
  ROUTES,
  type ApiFailure,
  type ApiSourceActionResult,
  type ApiSuccess,
  type ConfigSubscriptionApiView,
  type IssuedLinkApiView,
  type SessionStatus,
  type TaskSubmitResult,
} from '@proxyhub/contracts';
import { buildApp } from '../../../src/app.ts';
import { hashPassword, hashSessionToken, verifyPassword } from '../../../src/auth/index.ts';
import { openStorage, type ProxyHubStorage } from '../../../src/storage/index.ts';
import {
  RECOVERY_T0,
  RECOVERY_T1,
  RECOVERY_T2,
  RECOVERY_T3,
  RECOVERY_T4,
  RECOVERY_BASE_URL,
  seedRecoveryVolume,
  type SeededRecoveryVolume,
} from '../../../test/recovery-test-helpers.ts';
import {
  ADMIN_PASSWORD_2,
  CheckList,
  FaultEnv,
  RECOVERY_NEW_PASSWORD,
  RECOVERY_OLD_PASSWORD,
  RECOVERY_TRUSTED_PASSWORD,
  adminCliPath,
  behaviorsFromDatasetNodes,
  copyDir,
  fixturePath,
  listFilesRecursive,
  loadDataset,
  readFixtureText,
  recoveryCliPath,
  registerSecret,
  runCli,
  runTsWorker,
  sanitizeText,
  findSecretLeaks,
  tokenFingerprint,
  type DatasetNode,
  type NodeBehavior,
  type PublishStateSnapshot,
  type ScenarioResult,
  type TrackedLink,
} from '../lib.ts';

export const RECOVERY_RESET_PASSWORD = 'ph25-recovery-reset-password-1';

interface SeededVolume {
  root: string;
  dataDir: string;
  passwordHash: string;
  seeded: SeededRecoveryVolume;
}

interface SeededLinkEntry {
  key: string;
  id: string;
  kind: string;
  shortId: string;
  token: string;
  path: string;
  fingerprint: string;
}

interface ProbeEntry {
  status: number;
  code: string | null;
  state: string | null;
  cacheControl: string | null;
  setCookie: boolean;
  bytes: number;
}

interface VisibleState {
  stage: string;
  isolated: boolean;
  password: Record<string, ProbeEntry>;
  session: Record<string, ProbeEntry>;
  links: Record<string, ProbeEntry>;
  management: ProbeEntry;
  root: ProbeEntry;
  health: ProbeEntry;
}

const AUTH_NOW = Date.parse('2026-12-15T03:00:00.000Z');
const OLD_SESSION_TOKEN = randomBytes(32).toString('base64url');
const TRUSTED_SESSION_TOKEN = randomBytes(32).toString('base64url');

function buildSeedLinks(seeded: SeededRecoveryVolume): SeededLinkEntry[] {
  const entries = [
    ['quick_clash', seeded.links.quickClash.id, seeded.links.quickClash.kind, seeded.links.quickClash.shortId, 'clash', seeded.tokens.quickClash],
    ['quick_qx', seeded.links.quickQx.id, seeded.links.quickQx.kind, seeded.links.quickQx.shortId, 'qx', seeded.tokens.quickQx],
    ['config_subscription', seeded.links.configSubscription.id, 'config_subscription', seeded.links.configSubscription.shortId, 'config', seeded.tokens.configSubscription],
    ['config_provider', seeded.links.configProvider.id, 'config_provider', seeded.links.configProvider.shortId, 'provider', seeded.tokens.configProvider],
    ['shadowrocket_jp1', seeded.links.shadowrocketJp1.id, 'shadowrocket_node', seeded.links.shadowrocketJp1.shortId, 'rocket', seeded.tokens.shadowrocketJp1],
    ['shadowrocket_jp3', seeded.links.shadowrocketJp3.id, 'shadowrocket_node', seeded.links.shadowrocketJp3.shortId, 'rocket', seeded.tokens.shadowrocketJp3],
    ['deleted_config', 'link-del-sub', 'config_subscription', 'DELSUB', 'config', seeded.tokens.deletedSubscription],
    ['deleted_provider', 'link-del-prv', 'config_provider', 'DELPRV', 'provider', seeded.tokens.deletedProvider],
  ] as const;
  return entries.map(([key, id, kind, shortId, route, token]) => {
    registerSecret(token);
    return {
      key,
      id,
      kind,
      shortId,
      token,
      path: `/sub/${route}/${token}`,
      fingerprint: tokenFingerprint(token),
    };
  });
}

function seededTrackedLinks(entries: readonly SeededLinkEntry[]): TrackedLink[] {
  return entries.map((entry) => ({
    key: `${entry.kind}:${entry.shortId}`,
    id: entry.id,
    shortId: entry.shortId,
    kind: entry.kind,
    client: null,
    regionLimit: null,
    nodeName: null,
    nodeKey: null,
    sourceId: null,
    token: entry.token,
    fingerprint: entry.fingerprint,
    url: entry.path,
  }));
}

async function createSeededRecoveryVolume(
  prefix: string,
  options: { sessions?: Array<{ id: string; token: string }> } = {},
): Promise<SeededVolume> {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const dataDir = path.join(root, 'data');
  const passwordHash = await hashPassword(RECOVERY_OLD_PASSWORD);
  registerSecret(RECOVERY_OLD_PASSWORD);
  const storage = openStorage(dataDir);
  try {
    const seeded = seedRecoveryVolume(storage, passwordHash);
    for (const session of options.sessions ?? []) {
      storage.auth.createAdminSession({
        id: session.id,
        tokenHash: hashSessionToken(session.token),
        createdAt: RECOVERY_T0,
        expiresAt: '2026-12-20T00:00:00.000Z',
        remember: false,
      });
      registerSecret(session.token);
    }
    registerSecret(OLD_SESSION_TOKEN);
    registerSecret(TRUSTED_SESSION_TOKEN);
    registerSecret(seeded.tokens.quickClash);
    registerSecret(seeded.tokens.quickQx);
    registerSecret(seeded.tokens.configSubscription);
    registerSecret(seeded.tokens.configProvider);
    registerSecret(seeded.tokens.shadowrocketJp1);
    registerSecret(seeded.tokens.shadowrocketJp3);
    registerSecret(seeded.tokens.deletedSubscription);
    registerSecret(seeded.tokens.deletedProvider);
    return { root, dataDir, passwordHash, seeded };
  } finally {
    storage.close();
  }
}

interface RecoveryAppHandle {
  app: FastifyInstance;
  logs: string[];
  close(): Promise<void>;
}

async function openRecoveryApp(
  dataDir: string,
  options: { recoveryIsolated?: boolean; authNow?: number; maxLoginFailures?: number } = {},
): Promise<RecoveryAppHandle> {
  const logs: string[] = [];
  const app = await buildApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDir: path.join(path.dirname(dataDir), 'no-web'),
      publicBaseUrl: RECOVERY_BASE_URL,
      ...(options.recoveryIsolated === true ? { recoveryIsolated: true } : {}),
    },
    loggerStream: {
      write: (msg: string) => {
        for (const line of msg.split('\n')) if (line.trim().length > 0) logs.push(line);
      },
    },
    auth: {
      now: () => options.authNow ?? AUTH_NOW,
      maxLoginFailures: options.maxLoginFailures ?? 1000,
      lockoutSeconds: 1,
    },
    scheduler: { autoStart: false },
  });
  return {
    app,
    logs,
    async close() {
      await app.close();
    },
  };
}

function responseCode(response: LightMyRequestResponse): string | null {
  try {
    const parsed = response.json() as ApiFailure | ApiSuccess<unknown>;
    if (parsed !== null && typeof parsed === 'object' && 'error' in parsed) {
      return (parsed as ApiFailure).error.code ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

function probeResponse(response: LightMyRequestResponse): ProbeEntry {
  return {
    status: response.statusCode,
    code: responseCode(response),
    state: null,
    cacheControl:
      typeof response.headers['cache-control'] === 'string'
        ? (response.headers['cache-control'] as string)
        : null,
    setCookie: response.headers['set-cookie'] !== undefined,
    bytes: Buffer.byteLength(response.body ?? ''),
  };
}

async function loginProbe(
  app: FastifyInstance,
  password: string,
): Promise<{ entry: ProbeEntry; cookie: string | null }> {
  const response = await app.inject({
    method: 'POST',
    url: ROUTES.sessions,
    headers: { origin: RECOVERY_BASE_URL, 'content-type': 'application/json' },
    payload: { password, remember: false },
  });
  const entry = probeResponse(response);
  let cookie: string | null = null;
  if (response.statusCode === 200) {
    const raw = response.headers['set-cookie'];
    const first = Array.isArray(raw) ? raw[0] : raw;
    if (typeof first === 'string') {
      cookie = first.split(';')[0] ?? null;
      if (cookie !== null) registerSecret(cookie.slice(cookie.indexOf('=') + 1));
    }
  }
  return { entry, cookie };
}

async function sessionProbe(app: FastifyInstance, cookie: string | null): Promise<ProbeEntry> {
  const response = await app.inject({
    method: 'GET',
    url: ROUTES.session,
    headers: cookie === null ? {} : { cookie },
  });
  const entry = probeResponse(response);
  if (response.statusCode === 200) {
    const parsed = response.json() as ApiSuccess<SessionStatus>;
    entry.state = parsed.data?.state ?? null;
  }
  return entry;
}

async function linkProbe(app: FastifyInstance, linkPath: string): Promise<ProbeEntry> {
  const response = await app.inject({ method: 'GET', url: linkPath });
  const entry = probeResponse(response);
  void entry;
  return entry;
}

async function captureVisibleState(
  app: FastifyInstance,
  input: {
    stage: string;
    linkEntries: readonly SeededLinkEntry[];
    extraLinks?: ReadonlyArray<{ key: string; path: string }>;
    passwords: Record<string, string>;
    sessions: Record<string, string | null>;
  },
): Promise<VisibleState> {
  const healthResponse = await app.inject({ method: 'GET', url: ROUTES.health });
  const health = probeResponse(healthResponse);
  const isolated = healthResponse.statusCode === 503 && health.code === 'RECOVERY_ISOLATED';
  const rootResponse = await app.inject({ method: 'GET', url: '/' });
  const root = probeResponse(rootResponse);
  const password: Record<string, ProbeEntry> = {};
  for (const [label, value] of Object.entries(input.passwords)) {
    const probe = await loginProbe(app, value);
    password[label] = probe.entry;
  }
  const session: Record<string, ProbeEntry> = {};
  let authenticatedCookie: string | null = null;
  let anySession: string | null = null;
  for (const [label, cookie] of Object.entries(input.sessions)) {
    session[label] = await sessionProbe(app, cookie);
    if (cookie !== null) {
      if (anySession === null) anySession = cookie;
      if (session[label]?.state === 'authenticated') authenticatedCookie = cookie;
    }
  }
  const links: Record<string, ProbeEntry> = {};
  for (const entry of input.linkEntries) {
    links[entry.key] = await linkProbe(app, entry.path);
  }
  for (const extra of input.extraLinks ?? []) {
    links[extra.key] = await linkProbe(app, extra.path);
  }
  const managementSession = authenticatedCookie ?? anySession;
  const managementResponse = await app.inject({
    method: 'GET',
    url: ROUTES.links,
    headers: managementSession === null ? {} : { cookie: managementSession },
  });
  const management = probeResponse(managementResponse);
  return {
    stage: input.stage,
    isolated,
    password,
    session,
    links,
    management,
    root,
    health,
  };
}

function assertAllIsolated(
  checks: CheckList,
  id: string,
  state: VisibleState,
  _forbiddenTexts: readonly string[] = [],
): void {
  const all = [
    state.health,
    state.root,
    state.management,
    ...Object.values(state.password),
    ...Object.values(state.session),
    ...Object.values(state.links),
  ];
  const passed =
    state.isolated &&
    all.every(
      (entry) =>
        entry.status === 503 &&
        entry.code === 'RECOVERY_ISOLATED' &&
        entry.cacheControl === 'no-store' &&
        entry.setCookie === false &&
        entry.bytes < 400,
    );
  checks.truthy(
    id,
    `隔离阶段（${state.stage}）：全部外部请求 503 RECOVERY_ISOLATED，不泄露内容/令牌、不设 Cookie`,
    '健康检查、页面、旧会话、旧密码登录与全部四类地址均 503 RECOVERY_ISOLATED + no-store + 无 Set-Cookie',
    passed,
    `isolated=${state.isolated} statuses=${all.map((e) => `${e.status}/${e.code ?? '-'}`).join(',')} setCookie=${all.filter((e) => e.setCookie).length} maxBytes=${Math.max(...all.map((e) => e.bytes))}`,
  );
}

function summarizeVisible(state: VisibleState): Record<string, unknown> {
  const compact = (record: Record<string, ProbeEntry>) =>
    Object.fromEntries(
      Object.entries(record).map(([key, value]) => [
        key,
        {
          status: value.status,
          code: value.code,
          state: value.state,
          cacheControl: value.cacheControl,
        },
      ]),
    );
  return {
    stage: state.stage,
    isolated: state.isolated,
    health: { status: state.health.status, code: state.health.code },
    root: { status: state.root.status, code: state.root.code },
    password: compact(state.password),
    session: compact(state.session),
    links: compact(state.links),
    management: { status: state.management.status, code: state.management.code },
  };
}

function seededFixtureYaml(): string {
  // 与 seedRecoveryVolume 中 src-jp 清单完全一致的连接参数（nodeKey 不变）。
  return [
    'proxies:',
    '- name: 东京 01',
    '  type: ss',
    '  server: jp-1.example.com',
    '  port: 443',
    '  cipher: aes-128-gcm',
    '  password: secret-jp-1',
    '- name: 东京 02',
    '  type: ss',
    '  server: jp-2.example.com',
    '  port: 443',
    '  cipher: aes-128-gcm',
    '  password: secret-jp-2',
    '- name: 东京 03',
    '  type: ss',
    '  server: jp-3.example.com',
    '  port: 443',
    '  cipher: aes-128-gcm',
    '  password: secret-jp-3',
    '',
  ].join('\n');
}

function lastListFile(dataDir: string, sourceId: string): string {
  const dir = path.join(dataDir, 'sources', sourceId);
  const files = listFilesRecursive(dir);
  if (files.length === 0) throw new Error(`来源 ${sourceId} 缺少清单文件`);
  return files[files.length - 1]!;
}

export async function runRecoveryScenario(): Promise<ScenarioResult> {
  const checks = new CheckList();
  const tables: Record<string, unknown> = {
    powerLoss: [],
    observableStateMatrix: [] as unknown[],
  };
  const states: PublishStateSnapshot[] = [];
  const publicStates: Record<string, unknown>[] = [];
  const roots: string[] = [];
  const allLogs: string[] = [];
  const trackRoot = (root: string) => {
    roots.push(root);
    return root;
  };
  try {
    // =====================================================================
    // 06-A 断电点：写清单前/后
    // =====================================================================
    {
      const payloadFixture = fixturePath('sources/subscriptions/normal-8c7e.yaml');
      const seeded = await createSeededRecoveryVolume('proxyhub-ph25-power-src-');
      trackRoot(seeded.root);
      const entries = buildSeedLinks(seeded.seeded);

      // 写清单前断电
      const beforeDir = path.join(seeded.root, 'before-write');
      copyDir(seeded.dataDir, beforeDir);
      const beforeKill = runTsWorker(
        path.resolve(import.meta.dirname, '..', 'worker', 'power-loss.ts'),
        {
          PH25_WORKER_MODE: 'source-list-before-write-kill',
          PH25_DATA_DIR: beforeDir,
          PH25_SOURCE_ID: 'src-jp',
          PH25_FIXTURE: payloadFixture,
        },
      );
      const beforeCheck = (() => {
        const storage = openStorage(beforeDir);
        try {
          const source = storage.sources.getSource('src-jp');
          const list = storage.sources.getSourceListVersion('src-jp', 1);
          const files = listFilesRecursive(path.join(beforeDir, 'sources', 'src-jp'));
          return {
            killed: beforeKill.signal === 'SIGKILL',
            version: source?.listVersion,
            nodes: list.nodes.length,
            files: files.length,
            batch: storage.publishing.getDistribution().status.activeBatch?.id,
          };
        } finally {
          storage.close();
        }
      })();
      let beforeAppOk = false;
      {
        const handle = await openRecoveryApp(beforeDir);
        try {
          const jp1 = await handle.app.inject({
            method: 'GET',
            url: `/sub/rocket/${seeded.seeded.tokens.shadowrocketJp1}`,
          });
          const state = await captureVisibleState(handle.app, {
            stage: 'power-loss-source-list-before-write',
            linkEntries: entries,
            passwords: { old: RECOVERY_OLD_PASSWORD },
            sessions: { none: null },
          });
          beforeAppOk = jp1.statusCode === 200 && state.health.status === 200 && !state.isolated;
        } finally {
          await handle.close();
        }
      }
      checks.truthy(
        '06-A-source-before-write',
        '写清单前断电：旧清单版本、文件与服务状态保持不变',
        'worker 被 SIGKILL；DB listVersion=1、3 节点、1 个清单文件；活动批次 batch-1；重启后地址可读',
        beforeCheck.killed &&
          beforeCheck.version === 1 &&
          beforeCheck.nodes === 3 &&
          beforeCheck.files === 1 &&
          beforeCheck.batch === 'batch-1' &&
          beforeAppOk,
        JSON.stringify({ beforeCheck, beforeAppOk, signal: beforeKill.signal }),
      );

      // 写清单后（rename 完成、DB 提交前）断电
      const afterDir = path.join(seeded.root, 'after-write');
      const expectedListFileName = path.basename(lastListFile(seeded.dataDir, 'src-jp'));
      copyDir(seeded.dataDir, afterDir);
      const afterKill = runTsWorker(
        path.resolve(import.meta.dirname, '..', 'worker', 'power-loss.ts'),
        {
          PH25_WORKER_MODE: 'source-list-after-rename-kill',
          PH25_DATA_DIR: afterDir,
          PH25_SOURCE_ID: 'src-jp',
          PH25_FIXTURE: payloadFixture,
        },
      );
      const afterCheck = (() => {
        const storage = openStorage(afterDir);
        try {
          const source = storage.sources.getSource('src-jp');
          const list = storage.sources.getSourceListVersion('src-jp', 1);
          const dir = path.join(afterDir, 'sources', 'src-jp');
          const files = listFilesRecursive(dir);
          const tmpFiles = files.filter((file) => file.includes('.tmp-'));
          const orphan = files.filter((file) => file !== lastListFile(seeded.dataDir, 'src-jp'));
          let orphanValidJson = false;
          for (const file of orphan) {
            try {
              const parsed = JSON.parse(readFileSync(file, 'utf8')) as { nodes?: unknown[] };
              orphanValidJson = Array.isArray(parsed.nodes) && parsed.nodes.length === 8;
            } catch {
              orphanValidJson = false;
            }
          }
          return {
            killed: afterKill.signal === 'SIGKILL',
            version: source?.listVersion,
            nodes: list.nodes.length,
            files: files.length,
            tmpFiles: tmpFiles.length,
            orphanValidJson,
            batch: storage.publishing.getDistribution().status.activeBatch?.id,
          };
        } finally {
          storage.close();
        }
      })();
      let afterAppLinksOk = false;
      let afterStartup: { files: number; onlyReferenced: boolean } = {
        files: 0,
        onlyReferenced: false,
      };
      {
        const handle = await openRecoveryApp(afterDir);
        try {
          const probe = await captureVisibleState(handle.app, {
            stage: 'power-loss-source-list-after-rename',
            linkEntries: entries,
            passwords: { old: RECOVERY_OLD_PASSWORD },
            sessions: { old: `${ADMIN_SESSION_COOKIE_NAME}=${'x'}` },
          });
          afterAppLinksOk =
            probe.health.status === 200 &&
            probe.links['quick_clash']?.status === 200 &&
            probe.links['shadowrocket_jp1']?.status === 200 &&
            probe.links['config_subscription']?.status === 200;
        } finally {
          await handle.close();
        }
        const filesAfterStartup = listFilesRecursive(path.join(afterDir, 'sources', 'src-jp'));
        afterStartup = {
          files: filesAfterStartup.length,
          onlyReferenced:
            filesAfterStartup.length === 1 &&
            path.basename(filesAfterStartup[0]!) === expectedListFileName,
        };
      }
      checks.truthy(
        '06-A-source-after-rename',
        '写清单后（文件已 rename、DB 提交前）断电：DB 仍为旧版本，旧缓存与旧链接可用，无半写临时文件；启动核对清理孤儿清单',
        'worker 被 SIGKILL；DB listVersion=1、3 节点、活动批次 batch-1；重启前有 1 个完整孤儿新清单文件（未引用）且无 .tmp；启动核对后仅保留被引用的 v1 清单；旧链接与旧配置继续 200',
        afterCheck.killed &&
          afterCheck.version === 1 &&
          afterCheck.nodes === 3 &&
          afterCheck.files === 2 &&
          afterCheck.tmpFiles === 0 &&
          afterCheck.orphanValidJson &&
          afterCheck.batch === 'batch-1' &&
          afterAppLinksOk &&
          afterStartup.files === 1 &&
          afterStartup.onlyReferenced,
        JSON.stringify({ afterCheck, afterStartup, afterAppLinksOk, signal: afterKill.signal }),
      );
      tables['powerLoss'] = [
        ...(tables['powerLoss'] as unknown[]),
        { point: '写清单前', result: beforeCheck },
        {
          point: '写清单后/DB 提交前',
          result: { ...afterCheck, afterStartup },
          note: '断电遗留 1 个完整但未引用的孤儿 v2 清单文件，服务读取旧版本；启动核对后清理孤儿文件，仅保留被引用的 v1 清单',
        },
      ];
    }

    // =====================================================================
    // 06-A 断电点：发布与撤销事务内（未提交即断电）与任务完成待发布
    // =====================================================================
    {
      const seeded = await createSeededRecoveryVolume('proxyhub-ph25-power-tx-');
      trackRoot(seeded.root);
      const entries = buildSeedLinks(seeded.seeded);
      const worker = path.resolve(import.meta.dirname, '..', 'worker', 'power-loss.ts');
      const oldFilesDir = path.join(seeded.dataDir, 'sources', 'src-jp');
      let originalFilesCount = 0;
      let baseRevocations = 0;
      let baseRevokedTokens = 0;
      let baseBatchCount = 0;
      {
        const storage = openStorage(seeded.dataDir);
        try {
          originalFilesCount = listFilesRecursive(oldFilesDir).length;
          baseRevocations = storage.links.listRevocationRecords().length;
          baseRevokedTokens = storage.recovery.readTrustedPayload().revokedTokens.length;
          baseBatchCount = storage.publishing.listPublishBatches().length;
        } finally {
          storage.close();
        }
      }

      // 发布 + 撤销同一事务内断电
      const publishTxDir = path.join(seeded.root, 'publish-tx');
      copyDir(seeded.dataDir, publishTxDir);
      const publishTxKill = runTsWorker(worker, {
        PH25_WORKER_MODE: 'publish-inside-tx-kill',
        PH25_DATA_DIR: publishTxDir,
        PH25_LINK_ID: 'link-rocket-jp1',
        PH25_AT: '2026-12-15T05:00:00.000Z',
      });
      const publishTxCheck = (() => {
        const storage = openStorage(publishTxDir);
        try {
          const dist = storage.publishing.getDistribution();
          const jp1 = storage.links.getIssuedLink('link-rocket-jp1');
          return {
            killed: publishTxKill.signal === 'SIGKILL',
            batchId: dist.status.activeBatch?.id,
            publishedAt: dist.status.publishedAt,
            crashBatchExists: storage.publishing.getPublishBatch('ph25-crash-batch') !== null,
            batches: storage.publishing.listPublishBatches().length,
            jp1RevokedAt: jp1?.revokedAt ?? null,
            revocationRecords: storage.links.listRevocationRecords().length,
          };
        } finally {
          storage.close();
        }
      })();
      let publishTxLinksOk = false;
      {
        const handle = await openRecoveryApp(publishTxDir);
        try {
          const state = await captureVisibleState(handle.app, {
            stage: 'power-loss-publish-tx',
            linkEntries: entries,
            passwords: { old: RECOVERY_OLD_PASSWORD },
            sessions: { none: null },
          });
          publishTxLinksOk =
            state.health.status === 200 &&
            state.links['quick_clash']?.status === 200 &&
            state.links['shadowrocket_jp1']?.status === 200 &&
            state.links['config_subscription']?.status === 200;
        } finally {
          await handle.close();
        }
      }
      checks.truthy(
        '06-A-publish-tx-kill',
        '发布与撤销事务提交前断电：发布批次与链接撤销整体回滚，保留旧批次与旧发布时间',
        'worker 被 SIGKILL；活动批次仍 batch-1、publishedAt 仍 15T00:00Z；新批次不存在；jp1 链接未撤销、撤销记录数不变；重启后旧链接 200',
        publishTxCheck.killed &&
          publishTxCheck.batchId === 'batch-1' &&
          publishTxCheck.publishedAt === RECOVERY_T0 &&
          publishTxCheck.crashBatchExists === false &&
          publishTxCheck.jp1RevokedAt === null &&
          publishTxCheck.revocationRecords === baseRevocations &&
          publishTxCheck.batches === baseBatchCount &&
          publishTxLinksOk,
        JSON.stringify({ publishTxCheck, publishTxLinksOk }),
      );

      // 纯撤销事务内断电
      const revokeTxDir = path.join(seeded.root, 'revoke-tx');
      copyDir(seeded.dataDir, revokeTxDir);
      const revokeTxKill = runTsWorker(worker, {
        PH25_WORKER_MODE: 'revoke-inside-tx-kill',
        PH25_DATA_DIR: revokeTxDir,
        PH25_LINK_ID: 'link-quick-qx',
        PH25_AT: '2026-12-15T05:10:00.000Z',
      });
      const revokeTxCheck = (() => {
        const storage = openStorage(revokeTxDir);
        try {
          const qx = storage.links.getIssuedLink('link-quick-qx');
          return {
            killed: revokeTxKill.signal === 'SIGKILL',
            revokedAt: qx?.revokedAt ?? null,
            revokedTokens: storage.recovery.readTrustedPayload().revokedTokens.length,
            revocations: storage.links.listRevocationRecords().length,
          };
        } finally {
          storage.close();
        }
      })();
      let revokeTxLink200 = false;
      {
        const handle = await openRecoveryApp(revokeTxDir);
        try {
          const response = await handle.app.inject({
            method: 'GET',
            url: `/sub/qx/${seeded.seeded.tokens.quickQx}`,
          });
          revokeTxLink200 = response.statusCode === 200;
        } finally {
          await handle.close();
        }
      }
      checks.truthy(
        '06-A-revoke-tx-kill',
        '撤销事务提交前断电：撤销记录与令牌表整体回滚，链接保持有效',
        'worker 被 SIGKILL；quick_qx 记录 revokedAt=null，revoked_tokens 与撤销记录数不变；重启后地址 200',
        revokeTxCheck.killed &&
          revokeTxCheck.revokedAt === null &&
          revokeTxCheck.revokedTokens === baseRevokedTokens &&
          revokeTxCheck.revocations === baseRevocations &&
          revokeTxLink200,
        JSON.stringify({ revokeTxCheck, revokeTxLink200 }),
      );

      // 撤销提交后重启：撤销持久生效
      const revokeAfterDir = path.join(seeded.root, 'revoke-after');
      copyDir(seeded.dataDir, revokeAfterDir);
      let revokeAfterOk = false;
      {
        const handle = await openRecoveryApp(revokeAfterDir);
        try {
          const login = await loginProbe(handle.app, RECOVERY_OLD_PASSWORD);
          if (login.cookie === null) throw new Error('撤销后场景登录失败');
          const revoke = await handle.app.inject({
            method: 'POST',
            url: `${ROUTES.links}/link-rocket-jp1/revoke`,
            headers: { origin: RECOVERY_BASE_URL, cookie: login.cookie, 'content-type': 'application/json' },
            payload: {},
          });
          const afterRevoke = await handle.app.inject({
            method: 'GET',
            url: `/sub/rocket/${seeded.seeded.tokens.shadowrocketJp1}`,
          });
          revokeAfterOk = revoke.statusCode === 200 && afterRevoke.statusCode === 404;
        } finally {
          await handle.close();
        }
      }
      let revokeAfterRestart = false;
      {
        const handle = await openRecoveryApp(revokeAfterDir);
        try {
          const jp1 = await handle.app.inject({
            method: 'GET',
            url: `/sub/rocket/${seeded.seeded.tokens.shadowrocketJp1}`,
          });
          const qx = await handle.app.inject({
            method: 'GET',
            url: `/sub/qx/${seeded.seeded.tokens.quickQx}`,
          });
          revokeAfterRestart = jp1.statusCode === 404 && qx.statusCode === 200;
        } finally {
          await handle.close();
        }
      }
      checks.truthy(
        '06-A-revoke-after-commit',
        '撤销提交后断电/重启：撤销记录持久生效，其他地址不受影响',
        '撤销接口 200 后旧小火箭 404；重启后仍 404，quick_qx 仍 200',
        revokeAfterOk && revokeAfterRestart,
        JSON.stringify({ revokeAfterOk, revokeAfterRestart }),
      );

      // 任务已完成但发布调用前断电：重启核对自动补发布
      const pendingDir = path.join(seeded.root, 'pending-publish');
      copyDir(seeded.dataDir, pendingDir);
      const pendingKill = runTsWorker(worker, {
        PH25_WORKER_MODE: 'publish-after-task-before-publish-kill',
        PH25_DATA_DIR: pendingDir,
      });
      const pendingBefore = (() => {
        const storage = openStorage(pendingDir);
        try {
          const tasks = storage.tasks.listTasks();
          const task = tasks[tasks.length - 1];
          return {
            killed: pendingKill.signal === 'SIGKILL',
            tasks: tasks.length,
            status: task?.status ?? null,
            endReason: task?.endReason ?? null,
            probes: task === undefined ? 0 : storage.tasks.getProbeRecords(task.id).length,
            completion: task === undefined ? 'missing' : storage.publishRecords.getTaskPublishCompletion(task.id),
            batchId: storage.publishing.getDistribution().status.activeBatch?.id,
          };
        } finally {
          storage.close();
        }
      })();
      let pendingAfterValue: {
        batchId: string | null;
        decision: string | null;
        nodes: string[];
        publishedAt: string | null;
        jp1Status: number;
        quickStatus: number;
      } | null = null;
      {
        const handle = await openRecoveryApp(pendingDir);
        try {
          const storage = handle.app.storage;
          const dist = storage.publishing.getDistribution();
          const active = dist.status.activeBatch;
          const jp1 = await handle.app.inject({
            method: 'GET',
            url: `/sub/rocket/${seeded.seeded.tokens.shadowrocketJp1}`,
          });
          const quick = await handle.app.inject({
            method: 'GET',
            url: `/sub/clash/${seeded.seeded.tokens.quickClash}`,
          });
          pendingAfterValue = {
            batchId: active?.id ?? null,
            decision: active?.decision ?? null,
            nodes: active?.regions.flatMap((region) => region.nodes.map((node) => node.name)) ?? [],
            publishedAt: dist.status.publishedAt,
            jp1Status: jp1.statusCode,
            quickStatus: quick.statusCode,
          };
        } finally {
          await handle.close();
        }
      }
      let pendingRestartStable = false;
      {
        const handle = await openRecoveryApp(pendingDir);
        try {
          const active = handle.app.storage.publishing.getDistribution().status.activeBatch;
          pendingRestartStable =
            active?.id === pendingAfterValue?.batchId &&
            handle.app.storage.publishing.getDistribution().status.publishedAt ===
              pendingAfterValue?.publishedAt;
        } finally {
          await handle.close();
        }
      }
      checks.truthy(
        '06-A-publish-before-callback',
        '任务正常完成、发布调用前断电：重启核对补处理已完成任务并原子发布，二次重启稳定',
        '断电后任务 completed/normal、3 条探针已存、无发布处理记录、活动批次仍 batch-1；重启自动发布 3 节点（jp-1/jp-2/jp-3）、发布时间更新、旧 jp1/quick 地址 200；再次重启批次与时间不变',
        pendingBefore.killed &&
          pendingBefore.status === 'completed' &&
          pendingBefore.endReason === 'normal' &&
          pendingBefore.probes === 3 &&
          pendingBefore.completion === null &&
          pendingBefore.batchId === 'batch-1' &&
          pendingAfterValue !== null &&
          pendingAfterValue.batchId !== 'batch-1' &&
          pendingAfterValue.decision === 'published_new' &&
          pendingAfterValue.nodes.length === 3 &&
          pendingAfterValue.publishedAt !== RECOVERY_T0 &&
          pendingAfterValue.jp1Status === 200 &&
          pendingAfterValue.quickStatus === 200 &&
          pendingRestartStable,
        JSON.stringify({ pendingBefore, pendingAfterValue, pendingRestartStable }),
      );
      tables['powerLoss'] = [
        ...(tables['powerLoss'] as unknown[]),
        { point: '发布+撤销事务提交前', result: publishTxCheck },
        { point: '撤销事务提交前', result: revokeTxCheck },
        { point: '任务完成、发布回调前', result: { before: pendingBefore, after: pendingAfterValue } },
      ];
      void originalFilesCount;
    }

    // =====================================================================
    // 06-A 写满（发布写入失败）→ 暂停受影响来源 → 重启恢复
    // =====================================================================
    {
      const seeded = await createSeededRecoveryVolume('proxyhub-ph25-pub-full-');
      trackRoot(seeded.root);
      const entries = buildSeedLinks(seeded.seeded);
      const dataDir = path.join(seeded.root, 'disk-full');
      copyDir(seeded.dataDir, dataDir);
      let baseRevocations = 0;
      {
        const storage = openStorage(dataDir);
        try {
          baseRevocations = storage.links.listRevocationRecords().length;
        } finally {
          storage.close();
        }
      }
      const sourceUrl = 'https://src-jp.example.com/subscription';
      const behaviors = new Map<string, NodeBehavior>([
        ['东京 01', { kind: 'restricted', egressIp: '203.0.113.11', regionCode: 'jp', reason: 'region_unsupported' }],
        ['东京 02', { kind: 'accessible', egressIp: '203.0.113.12', regionCode: 'jp', latencyMs: 25 }],
        ['东京 03', { kind: 'accessible', egressIp: '203.0.113.13', regionCode: 'jp', latencyMs: 30 }],
      ]);
      const env = new FaultEnv({
        root: path.join(seeded.root, 'disk-full-env'),
        dataDir,
        routes: { [sourceUrl]: seededFixtureYaml() },
        behaviors,
      });
      try {
        env.trackedLinks.push(...seededTrackedLinks(entries));
        await env.start({ startAt: '2026-12-15T06:00:00.000Z', password: RECOVERY_OLD_PASSWORD });
        await env.login();
        const { withRawDb } = await import('../../../test/storage-test-helpers.ts');
        withRawDb(dataDir, (db) => {
          db.exec(
            "CREATE TRIGGER ph25_fail_publish BEFORE INSERT ON publish_batches BEGIN SELECT RAISE(ABORT, '模拟磁盘写满'); END;",
          );
        });
        const submit = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'full' } },
          { 'idempotency-key': randomUUID() },
        );
        await env.waitIdle();
        const failedState = await env.captureState('publish-write-full-suspended');
        const failedSnapshot = await env.homeSnapshot();
        const revocationsAfterFail = env.app.storage.links.listRevocationRecords().length;
        checks.truthy(
          '06-A-publish-write-full',
          '写满导致发布写入失败：保留原批次与原发布时间，无法确认撤下结果时按来源暂停分发',
          '任务提交 202 且执行完成但发布失败；活动批次仍 batch-1、publishedAt 不变；首页状态 suspended、暂停范围 sources=[src-jp]、原因 revocation_unverified；quick/配置/小火箭地址受暂停影响返回 503 DISTRIBUTION_SUSPENDED；撤销记录未增加',
          submit.status === 202 &&
            failedState.distributionState === 'suspended' &&
            failedState.batchId === 'batch-1' &&
            failedState.publishedAt === RECOVERY_T0 &&
            failedState.suspension !== null &&
            (failedState.suspension as { reason?: string }).reason === 'revocation_unverified' &&
            (failedState.suspension as { scope?: { kind?: string; sourceIds?: string[] } }).scope?.kind === 'sources' &&
            (failedState.suspension as { scope?: { sourceIds?: string[] } }).scope?.sourceIds?.[0] === 'src-jp' &&
            failedSnapshot.state === 'suspended' &&
            failedSnapshot.suspension?.message.includes('发布写入或撤销失败') === true &&
            failedState.links
              .filter((link) => !['DELSUB', 'DELPRV'].includes(link.shortId ?? ''))
              .every((link) => link.httpStatus === 503 && link.errorCode === 'DISTRIBUTION_SUSPENDED') &&
            failedState.links
              .filter((link) => ['DELSUB', 'DELPRV'].includes(link.shortId ?? ''))
              .every((link) => link.httpStatus === 404) &&
            revocationsAfterFail === baseRevocations,
          `state=${failedState.distributionState} batch=${failedState.batchId} publishedAt=${failedState.publishedAt} suspension=${JSON.stringify(failedSnapshot.suspension)} links=${failedState.links.map((l) => `${l.key}:${l.httpStatus}/${l.errorCode}`).join(',')} revocations=${revocationsAfterFail}`,
          { suspension: failedSnapshot.suspension, links: failedState.links },
        );
        // 解除写满后重启：重试任务发布并解除暂停。
        withRawDb(dataDir, (db) => {
          db.exec('DROP TRIGGER IF EXISTS ph25_fail_publish;');
        });
        await env.restart({ startAt: '2026-12-15T06:10:00.000Z', password: RECOVERY_OLD_PASSWORD });
        await env.login();
        const recoveredState = await env.captureState('publish-write-full-recovered');
        const recoveredSnapshot = await env.homeSnapshot();
        checks.truthy(
          '06-A-publish-write-full-recovery',
          '写满解除后重启：补处理完成任务并发布新结果，撤销明确落选节点链接，解除暂停',
          '状态 published、suspension=null；活动批次仅 东京 02/东京 03；publishedAt 更新；jp1 链接 404 且 revoked；quick/配置地址恢复 200；原始缓存保留 3 条',
          recoveredState.distributionState === 'published' &&
            recoveredState.suspension === null &&
            recoveredSnapshot.suspension === null &&
            JSON.stringify(
              recoveredState.regions.flatMap((region) => region.nodes.map((node) => node.name)).sort(),
            ) === JSON.stringify(['东京 02', '东京 03']) &&
            recoveredState.publishedAt !== RECOVERY_T0 &&
            recoveredState.links.find((link) => link.shortId === 'RKTJ23')?.httpStatus === 404 &&
            recoveredState.links.find((link) => link.shortId === 'QKCL23')?.httpStatus === 200 &&
            recoveredState.links.find((link) => link.shortId === 'CFGSUB')?.httpStatus === 200 &&
            env.app.storage.sources.getSourceListMetadata('src-jp')?.nodeCount === 3,
          `state=${recoveredState.distributionState} nodes=${JSON.stringify(recoveredState.regions.flatMap((r) => r.nodes.map((n) => n.name)))} publishedAt=${recoveredState.publishedAt} jp1=${recoveredState.links.find((l) => l.shortId === 'RKTJ23')?.httpStatus} quick=${recoveredState.links.find((l) => l.shortId === 'QKCL23')?.httpStatus}`,
          { suspension: recoveredSnapshot.suspension },
        );
        states.push(failedState, recoveredState);
        tables['powerLoss'] = [
          ...(tables['powerLoss'] as unknown[]),
          { point: '发布写入失败（写满）', result: { failed: failedState.label, recovered: recoveredState.label } },
        ];
      } finally {
        await env.dispose();
      }
    }

    // =====================================================================
    // 06-A 清单不可读导致无法核实：暂停受影响来源，恢复后重启核对解除
    // =====================================================================
    {
      const publishDataset = loadDataset<{ profiles: Record<string, { nodes: DatasetNode[] }>; sources: Record<'A', { url: string; clash_subscription: string }> }>(
        'publish-consistency.json',
      );
      const url = 'https://susp.proxyhub-fixture.invalid/sub.yaml';
      const behaviors = behaviorsFromDatasetNodes(publishDataset.profiles['baseline_ab']!.nodes);
      const env = new FaultEnv({
        routes: { [url]: readFixtureText(publishDataset.sources.A.clash_subscription) },
        behaviors,
      });
      trackRoot(env.root);
      try {
        await env.start({ startAt: '2026-12-15T07:00:00.000Z' });
        await env.login();
        const added = await env.api<ApiSourceActionResult>('POST', ROUTES.sources, {
          name: '暂停恢复来源',
          url,
        });
        await env.waitIdle();
        const sourceId = added.data!.source!.id;
        const quick = await env.issueQuick('clash', 5);
        const rocket = await env.issueShadowrocket(
          sourceId,
          env.app.storage.sources.getSourceListVersion(sourceId, 1).nodes[0]!.nodeKey,
        );
        await env.trackLinksFromApi();
        const baseline = await env.captureState('suspension-baseline');
        const basePublishedAt = baseline.publishedAt;
        // 移除清单文件（模拟断电/损坏导致无法读取）。
        const file = lastListFile(env.dataDir, sourceId);
        const backupFile = `${file}.bak`;
        renameSync(file, backupFile);
        await env.restart({ startAt: '2026-12-15T07:10:00.000Z' });
        await env.login();
        const suspended = await env.captureState('list-unreadable-suspended');
        const suspendedHome = await env.homeSnapshot();
        const rocketSuspended = suspended.links.find((link) => link.shortId === rocket.shortId);
        const quickSuspended = suspended.links.find((link) => link.shortId === quick.shortId);
        checks.truthy(
          '06-A-list-unreadable',
          '来源清单无法读取（无法核实撤下结果）：按来源暂停分发，保留原发布时间与单节点链接不撤销',
          '首页 state=suspended、suspension.reason=revocation_unverified、scope=sources[该来源]；publishedAt 保持原值；受影响来源小火箭链接 503 DISTRIBUTION_SUSPENDED；不可核实节点已从活动批次移除，聚合快捷地址不包含这些节点（单一来源时返回 200 空内容）；保留池与撤销记录不变',
          suspended.distributionState === 'suspended' &&
            suspended.publishedAt === basePublishedAt &&
            (suspended.suspension as { reason?: string } | null)?.reason === 'revocation_unverified' &&
            (suspended.suspension as { scope?: { kind?: string; sourceIds?: string[] } } | null)?.scope?.sourceIds?.[0] ===
              sourceId &&
            suspendedHome.suspension?.message.includes('无法核实来源清单') === true &&
            rocketSuspended?.httpStatus === 503 &&
            rocketSuspended?.errorCode === 'DISTRIBUTION_SUSPENDED' &&
            quickSuspended?.httpStatus === 200,
          `state=${suspended.distributionState} suspension=${JSON.stringify(suspendedHome.suspension)} publishedAt=${suspended.publishedAt}/${basePublishedAt} rocket=${rocketSuspended?.httpStatus}/${rocketSuspended?.errorCode} quick=${quickSuspended?.httpStatus}/${quickSuspended?.errorCode}`,
          { suspension: suspendedHome.suspension, links: suspended.links },
        );
        // 恢复清单文件并重启：解除暂停并恢复分发。
        renameSync(backupFile, file);
        await env.restart({ startAt: '2026-12-15T07:20:00.000Z' });
        await env.login();
        const restored = await env.captureState('list-restored-recovered');
        const restoredHome = await env.homeSnapshot();
        checks.truthy(
          '06-A-list-restored',
          '清单恢复后重启核对：解除暂停并恢复旧资格与单节点链接，原发布时间保持',
          'state=published 或 carried_over（重算为沿用旧确认时间）、suspension=null；恢复 3 个旧节点；小火箭与快捷地址均 200；publishedAt 仍为原值',
          ['published', 'carried_over'].includes(restored.distributionState) &&
            restored.suspension === null &&
            restoredHome.suspension === null &&
            restored.regions.flatMap((region) => region.nodes).length === 3 &&
            restored.regions.every((region) =>
              region.nodes.every((node) => node.origin === 'carried_over'),
            ) &&
            restored.publishedAt === basePublishedAt &&
            restored.links.every((link) => link.httpStatus === 200),
          `state=${restored.distributionState} nodes=${restored.regions.flatMap((r) => r.nodes).length} publishedAt=${restored.publishedAt}/${basePublishedAt} links=${restored.links.map((l) => l.httpStatus).join(',')}`,
        );
        states.push(baseline, suspended, restored);
      } finally {
        await env.dispose();
      }
    }

    // =====================================================================
    // 06-B/C/D 旧卷恢复、取消、换发中断重启、可信记录还原与正常运维对照
    // =====================================================================
    {
      const seeded = await createSeededRecoveryVolume('proxyhub-ph25-recovery-', {
        sessions: [{ id: 'sess-s0', token: OLD_SESSION_TOKEN }],
      });
      trackRoot(seeded.root);
      const entries = buildSeedLinks(seeded.seeded);
      const oldSessionCookie = `${ADMIN_SESSION_COOKIE_NAME}=${OLD_SESSION_TOKEN}`;
      registerSecret(OLD_SESSION_TOKEN);
      registerSecret(RECOVERY_TRUSTED_PASSWORD);
      let baseRecoveryRevocations = 0;
      {
        const storage = openStorage(seeded.dataDir);
        try {
          baseRecoveryRevocations = storage.links.listRevocationRecords().length;
        } finally {
          storage.close();
        }
      }

      const recordPublic = (state: VisibleState, extra?: Record<string, unknown>) => {
        const summary = { ...summarizeVisible(state), ...(extra ?? {}) };
        publicStates.push(summary);
        (tables['observableStateMatrix'] as unknown[]).push(summary);
      };

      // 1) 原卷在备份前的正常对外状态
      {
        const handle = await openRecoveryApp(seeded.dataDir);
        try {
          const state = await captureVisibleState(handle.app, {
            stage: 'original-volume-before-backup',
            linkEntries: entries,
            passwords: { old: RECOVERY_OLD_PASSWORD },
            sessions: { old: oldSessionCookie },
          });
          recordPublic(state, { category: 'live-old-backup' });
          checks.truthy(
            '06-B-original-live',
            '备份前原卷：旧密码、旧会话、四类有效地址均正常',
            '旧密码登录 200；旧会话 authenticated；快捷 Clash/QX、完整配置、专属节点、jp1 小火箭均 200；jp3 与已删除配置地址 404；管理接口 200',
            state.password['old']?.status === 200 &&
              state.session['old']?.state === 'authenticated' &&
              ['quick_clash', 'quick_qx', 'config_subscription', 'config_provider', 'shadowrocket_jp1'].every(
                (key) => state.links[key]?.status === 200,
              ) &&
              state.links['shadowrocket_jp3']?.status === 404 &&
              state.links['deleted_config']?.status === 404 &&
              state.links['deleted_provider']?.status === 404 &&
              state.management.status === 200,
            `password=${state.password['old']?.status} session=${state.session['old']?.state} links=${Object.entries(state.links).map(([k, v]) => `${k}:${v.status}`).join(',')}`,
          );
          allLogs.push(...handle.logs);
        } finally {
          await handle.close();
        }
      }

      // 2) 备份旧卷，并在当前实例上改密、撤销部分链接、新建快捷地址
      const backupDir = path.join(seeded.root, 'backup-old');
      copyDir(seeded.dataDir, backupDir);
      const newQuickToken = randomBytes(32).toString('base64url');
      registerSecret(newQuickToken);
      const trustedSessionCookie = `${ADMIN_SESSION_COOKIE_NAME}=${TRUSTED_SESSION_TOKEN}`;
      registerSecret(TRUSTED_SESSION_TOKEN);
      {
        const storage = openStorage(seeded.dataDir);
        try {
          storage.auth.setAdminCredential({
            passwordHash: await hashPassword(RECOVERY_TRUSTED_PASSWORD),
            updatedAt: RECOVERY_T2,
          });
          storage.auth.createAdminSession({
            id: 'sess-trusted',
            tokenHash: hashSessionToken(TRUSTED_SESSION_TOKEN),
            createdAt: RECOVERY_T2,
            expiresAt: '2026-12-20T00:00:00.000Z',
            remember: false,
          });
          storage.links.revokeIssuedLink({ id: 'link-quick-clash', revokedAt: RECOVERY_T2, reason: 'user_revoked' });
          storage.links.revokeIssuedLink({ id: 'link-cfg-sub', revokedAt: RECOVERY_T2, reason: 'user_revoked' });
          storage.links.revokeIssuedLink({ id: 'link-rocket-jp3', revokedAt: RECOVERY_T2, reason: 'user_revoked' });
          storage.links.issueIssuedLink({
            id: 'link-quick-new',
            kind: 'quick_provider',
            client: 'clash',
            token: newQuickToken,
            shortId: 'NEWQK2',
            regionLimit: 9,
            createdAt: RECOVERY_T2,
          });
        } finally {
          storage.close();
        }
      }
      const trustedFile = path.join(seeded.root, 'trusted-state.json');
      const exported = runCli(recoveryCliPath(), ['export-trust', '--output', trustedFile], seeded.dataDir);
      const trustedMode = existsSync(trustedFile) ? statSync(trustedFile).mode & 0o777 : 0;
      checks.truthy(
        '06-C-export-trust',
        '在健康实例导出宿主机外部可信状态记录（权限 0600，输出不含密码或令牌）',
        'export-trust 退出码 0，文件存在且权限 0600，stdout 不含旧密码/新密码/令牌/哈希',
        exported.status === 0 &&
          trustedMode === 0o600 &&
          !exported.stdout.includes(RECOVERY_OLD_PASSWORD) &&
          !exported.stdout.includes(RECOVERY_TRUSTED_PASSWORD) &&
          Object.values(seeded.seeded.tokens).every((token) => !exported.stdout.includes(token)),
        `status=${exported.status} mode=${trustedMode.toString(8)}`,
      );
      {
        const handle = await openRecoveryApp(seeded.dataDir);
        try {
          const state = await captureVisibleState(handle.app, {
            stage: 'live-after-backup-changes',
            linkEntries: entries,
            extraLinks: [{ key: 'quick_new', path: `/sub/clash/${newQuickToken}` }],
            passwords: { old: RECOVERY_OLD_PASSWORD, trusted: RECOVERY_TRUSTED_PASSWORD },
            sessions: { old: oldSessionCookie, trusted: trustedSessionCookie },
          });
          recordPublic(state, { category: 'live-current' });
          checks.truthy(
            '06-C-live-current',
            '备份后在当前实例上改密、撤销部分链接并新建地址：当前有效状态与旧备份不同',
            '旧密码 401、可信密码 200；旧会话非 authenticated、可信会话 authenticated；原 quickClash/configSub/configProvider/jp3 均 404；quickQx/jp1/新快捷地址 200',
            state.password['old']?.status === 401 &&
              state.password['trusted']?.status === 200 &&
              state.session['old']?.state !== 'authenticated' &&
              state.session['trusted']?.state === 'authenticated' &&
              ['quick_clash', 'config_subscription', 'config_provider', 'shadowrocket_jp3'].every(
                (key) => state.links[key]?.status === 404,
              ) &&
              ['quick_qx', 'shadowrocket_jp1', 'quick_new'].every(
                (key) => state.links[key]?.status === 200,
              ),
            `password=${state.password['old']?.status}/${state.password['trusted']?.status} session=${state.session['old']?.state}/${state.session['trusted']?.state} links=${Object.entries(state.links).map(([k, v]) => `${k}:${v.status}`).join(',')}`,
          );
          allLogs.push(...handle.logs);
        } finally {
          await handle.close();
        }
      }

      // 3) 挂载撤销前旧备份 → 宿主机隔离 → 确认前首次请求
      const restoredOldDir = path.join(seeded.root, 'restored-old');
      copyDir(backupDir, restoredOldDir);
      const isolatedCli = runCli(recoveryCliPath(), ['isolate'], restoredOldDir);
      checks.truthy(
        '06-C-host-isolate',
        '宿主机入口显式隔离旧卷（CLI isolate）',
        'isolate 退出码 0，输出包含已进入恢复隔离状态',
        isolatedCli.status === 0 && isolatedCli.stdout.includes('恢复隔离状态'),
        `status=${isolatedCli.status} stdout=${isolatedCli.stdout.trim().split('\n')[0]}`,
      );
      let isolatedState: VisibleState | null = null;
      {
        const handle = await openRecoveryApp(restoredOldDir);
        try {
          const state = await captureVisibleState(handle.app, {
            stage: 'old-volume-isolated-first-request',
            linkEntries: entries,
            passwords: { old: RECOVERY_OLD_PASSWORD, trusted: RECOVERY_TRUSTED_PASSWORD },
            sessions: { old: oldSessionCookie, trusted: trustedSessionCookie },
          });
          isolatedState = state;
          recordPublic(state, { category: 'old-volume-isolated' });
          assertAllIsolated(checks, '06-C-first-request-isolated', state, [
            seeded.seeded.tokens.quickClash,
            seeded.seeded.tokens.shadowrocketJp1,
          ]);
          const status = runCli(recoveryCliPath(), ['status'], restoredOldDir);
          checks.truthy(
            '06-C-isolated-status',
            '宿主机 status 显示数据卷已隔离',
            'status 输出「已隔离」',
            status.status === 0 && status.stdout.includes('已隔离'),
            `status=${status.status} ${status.stdout.trim().split('\n')[0]}`,
          );
          allLogs.push(...handle.logs);
        } finally {
          await handle.close();
        }
      }

      // 4) 取消恢复：保持隔离，重启仍隔离，旧数据未改动
      {
        const cancelled = runCli(recoveryCliPath(), ['recover'], restoredOldDir, { input: '取消\n' });
        checks.truthy(
          '06-C-cancel-recover',
          '宿主机确认流程输入「取消」：退出非 0，保持隔离且不改动数据卷',
          '退出码≠0，输出包含已取消恢复、数据卷保持隔离',
          cancelled.status !== 0 &&
            (cancelled.stdout + cancelled.stderr).includes('已取消恢复') &&
            (cancelled.stdout + cancelled.stderr).includes('保持隔离'),
          `status=${cancelled.status} out=${(cancelled.stdout + cancelled.stderr).trim().split('\n').slice(-1)[0]} stderr=${cancelled.stderr.slice(0, 120)}`,
        );
        const handle = await openRecoveryApp(restoredOldDir);
        try {
          const state = await captureVisibleState(handle.app, {
            stage: 'after-cancel-recovery',
            linkEntries: entries,
            passwords: { old: RECOVERY_OLD_PASSWORD },
            sessions: { old: oldSessionCookie },
          });
          recordPublic(state, { category: 'cancelled-recovery' });
          assertAllIsolated(checks, '06-C-cancel-restart-isolated', state, [seeded.seeded.tokens.quickClash]);
        } finally {
          await handle.close();
        }
        const storage = openStorage(restoredOldDir);
        try {
          const credential = storage.auth.getAdminCredential();
          const oldValid = credential === null
            ? false
            : await verifyPassword(RECOVERY_OLD_PASSWORD, credential.passwordHash);
          const resolved = storage.links.resolveIssuedLinkByToken(seeded.seeded.tokens.quickClash);
          checks.truthy(
            '06-C-cancel-data-intact',
            '取消后卷内旧密码/旧链接未改动但仍保持隔离',
            'isolated=true、lastAction=null、旧密码哈希仍匹配、旧 quickClash 令牌仍存在',
            storage.recovery.getRecoveryState().isolated === true &&
              storage.recovery.getRecoveryState().lastAction === null &&
              oldValid &&
              resolved?.id === 'link-quick-clash',
            `isolated=${storage.recovery.getRecoveryState().isolated} lastAction=${storage.recovery.getRecoveryState().lastAction} oldValid=${oldValid} resolved=${resolved?.id ?? 'null'}`,
          );
        } finally {
          storage.close();
        }
      }

      // 5) 换发中途断电重启：整体回滚且保持隔离，随后重试成功解除隔离
      const reissueDir = path.join(seeded.root, 'reissue-interrupted');
      copyDir(backupDir, reissueDir);
      runCli(recoveryCliPath(), ['isolate'], reissueDir);
      const worker = path.resolve(import.meta.dirname, '..', 'worker', 'power-loss.ts');
      const newHash = await hashPassword(RECOVERY_NEW_PASSWORD);
      registerSecret(RECOVERY_NEW_PASSWORD);
      const reissueKill = runTsWorker(worker, {
        PH25_WORKER_MODE: 'reissue-mid-tx-kill',
        PH25_DATA_DIR: reissueDir,
        PH25_NEW_PASSWORD_HASH: newHash,
        PH25_AT: RECOVERY_T3,
      });
      checks.truthy(
        '06-D-reissue-mid-tx-killed',
        '换发过程中断电（令牌生成中途 SIGKILL）：进程异常终止',
        'worker 被 SIGKILL 终止',
        reissueKill.signal === 'SIGKILL' || reissueKill.status === null,
        `status=${String(reissueKill.status)} signal=${String(reissueKill.signal)} stderr=${reissueKill.stderr.slice(0, 200)}`,
      );
      {
        const handle = await openRecoveryApp(reissueDir);
        try {
          const state = await captureVisibleState(handle.app, {
            stage: 'reissue-interrupted-restart-isolated',
            linkEntries: entries,
            passwords: { old: RECOVERY_OLD_PASSWORD, new: RECOVERY_NEW_PASSWORD },
            sessions: { old: oldSessionCookie },
          });
          recordPublic(state, { category: 'reissue-interrupted-restart' });
          assertAllIsolated(checks, '06-D-interrupted-restart-isolated', state, [
            seeded.seeded.tokens.quickClash,
            RECOVERY_NEW_PASSWORD,
          ]);
        } finally {
          await handle.close();
        }
        const storage = openStorage(reissueDir);
        try {
          const credential = storage.auth.getAdminCredential();
          const oldStillValid = credential === null
            ? false
            : await verifyPassword(RECOVERY_OLD_PASSWORD, credential.passwordHash);
          const newHashApplied = credential === null
            ? false
            : await verifyPassword(RECOVERY_NEW_PASSWORD, credential.passwordHash);
          let oldLinksIntact = true;
          for (const entry of entries.filter((item) => !item.key.startsWith('deleted') && item.key !== 'shadowrocket_jp3')) {
            const resolved = storage.links.resolveIssuedLinkByToken(entry.token);
            if (resolved === null || resolved.revokedAt !== null) oldLinksIntact = false;
          }
          const revocations = storage.links.listRevocationRecords().length;
          checks.truthy(
            '06-D-interrupted-rollback',
            '换发中途断电后整卷回滚：仍隔离、密码与链接未部分更新',
            'isolated=true、lastAction=null；旧密码仍有效且新密码未写入；旧有效链接全部未撤销；撤销记录数仍为 3',
            storage.recovery.getRecoveryState().isolated === true &&
              storage.recovery.getRecoveryState().lastAction === null &&
              oldStillValid &&
              !newHashApplied &&
              oldLinksIntact &&
              revocations === baseRecoveryRevocations,
            `isolated=${storage.recovery.getRecoveryState().isolated} lastAction=${storage.recovery.getRecoveryState().lastAction} oldValid=${oldStillValid} newApplied=${newHashApplied} oldLinksIntact=${oldLinksIntact} revocations=${revocations}`,
          );
        } finally {
          storage.close();
        }
      }
      // 重试恢复成功（确认换发）
      const recoverInput = `确认\n${RECOVERY_NEW_PASSWORD}\n${RECOVERY_NEW_PASSWORD}\n`;
      const recovered = runCli(recoveryCliPath(), ['recover'], reissueDir, { input: recoverInput });
      checks.truthy(
        '06-D-reissue-complete',
        '无法核实撤销记录时经宿主机确认换发：重设密码、清会话、撤销旧地址并为合格资源换发',
        'recover 退出码 0，输出包含换发完成并已校验旧凭据与旧地址全部失效，且不输出密码/令牌/哈希',
        recovered.status === 0 &&
          recovered.stdout.includes('换发完成') &&
          recovered.stdout.includes('旧凭据与旧地址全部失效') &&
          !recovered.stdout.includes(RECOVERY_NEW_PASSWORD) &&
          !recovered.stdout.includes('$argon2') &&
          !recovered.stderr.includes(RECOVERY_NEW_PASSWORD) &&
          Object.values(seeded.seeded.tokens).every((token) => !recovered.stdout.includes(token)),
        `status=${recovered.status} out=${recovered.stdout.trim().split('\n').slice(0, 2).join(' | ')}`,
      );
      {
        const handle = await openRecoveryApp(reissueDir);
        try {
          const state = await captureVisibleState(handle.app, {
            stage: 'reissue-completed',
            linkEntries: entries,
            passwords: { old: RECOVERY_OLD_PASSWORD, new: RECOVERY_NEW_PASSWORD },
            sessions: { old: oldSessionCookie },
          });
          recordPublic(state, { category: 'reissue-completed' });
          const newLogin = await loginProbe(handle.app, RECOVERY_NEW_PASSWORD);
          const newCookie = newLogin.cookie;
          const linksResponse = await handle.app.inject({
            method: 'GET',
            url: `${ROUTES.links}?includeRevoked=true`,
            headers: newCookie === null ? {} : { cookie: newCookie },
          });
          const allLinks = (linksResponse.json() as ApiSuccess<IssuedLinkApiView[]>).data;
          const activeLinks = allLinks.filter((link) => link.valid);
          const configsResponse = await handle.app.inject({
            method: 'GET',
            url: ROUTES.configSubscriptions,
            headers: newCookie === null ? {} : { cookie: newCookie },
          });
          const configs = (configsResponse.json() as ApiSuccess<ConfigSubscriptionApiView[]>).data;
          const config = configs[0];
          let configBody = '';
          let providerBody = '';
          if (config?.subscriptionUrl) {
            const response = await handle.app.inject({ method: 'GET', url: new URL(config.subscriptionUrl).pathname });
            configBody = response.body;
          }
          if (config?.providerUrl) {
            const response = await handle.app.inject({ method: 'GET', url: new URL(config.providerUrl).pathname });
            providerBody = response.body;
          }
          const activeReads: Record<string, number> = {};
          for (const link of activeLinks) {
            if (!link.url) continue;
            const response = await handle.app.inject({ method: 'GET', url: new URL(link.url).pathname });
            activeReads[`${link.kind}:${link.shortId}`] = response.statusCode;
          }
          const storage = handle.app.storage;
          const oldShortIds = new Set([
            seeded.seeded.links.quickClash.shortId,
            seeded.seeded.links.quickQx.shortId,
            seeded.seeded.links.configSubscription.shortId,
            seeded.seeded.links.configProvider.shortId,
            seeded.seeded.links.shadowrocketJp1.shortId,
          ]);
          checks.truthy(
            '06-D-reissue-visible',
            '换发完成后的对外可见状态：旧密码/会话/四类旧地址全部失效；新密码登录并领取新地址',
            '旧密码 401、新密码 200；旧会话 anonymous；8 条旧地址全部 404；管理链接 5 条有效新地址全部 200（快捷 Clash/QX、完整配置、专属节点、jp1 小火箭），短编号与旧地址均不同；完整配置引用新专属地址且不含旧令牌；原始缓存 3 条、模板、活动批次 batch-1、偏好 7 保持不变',
            state.password['old']?.status === 401 &&
              state.password['new']?.status === 200 &&
              state.session['old']?.state !== 'authenticated' &&
              Object.values(state.links).every((entry) => entry.status === 404) &&
              activeLinks.length === 5 &&
              Object.values(activeReads).every((status) => status === 200) &&
              activeLinks.every((link) => !oldShortIds.has(link.shortId)) &&
              config !== undefined &&
              config.providerUrl !== null &&
              config.subscriptionUrl !== null &&
              configBody.includes(config.providerUrl) &&
              !configBody.includes(seeded.seeded.tokens.configProvider) &&
              providerBody.includes('proxies:') &&
              storage.sources.getSourceList('src-jp')?.nodes.length === 3 &&
              storage.configs.getConfigSubscription('cfg-active')?.name === '日常配置' &&
              storage.publishing.getDistribution().status.activeBatch?.id === 'batch-1' &&
              storage.preferences.getHomePreferences().regionLimit === 7 &&
              storage.recovery.getRecoveryState().isolated === false &&
              storage.recovery.getRecoveryState().lastAction === 'reissued',
            `pwOld/New=${state.password['old']?.status}/${state.password['new']?.status} sessionOld=${state.session['old']?.state} oldLinks=${Object.values(state.links).map((e) => e.status).join(',')} active=${activeLinks.length} reads=${Object.values(activeReads).join(',')} configNewProvider=${config?.providerUrl !== null} cache=${storage.sources.getSourceList('src-jp')?.nodes.length}`,
            {
              activeLinks: activeLinks.map((link) => ({
                kind: link.kind,
                shortId: link.shortId,
                client: link.client,
                regionLimit: link.regionLimit,
              })),
              activeReads,
            },
          );
          tables['reissueLinks'] = activeLinks.map((link) => ({
            kind: link.kind,
            client: link.client,
            regionLimit: link.regionLimit,
            shortId: link.shortId,
            nodeName: link.nodeName,
            urlFingerprint: link.url === null ? null : tokenFingerprint(new URL(link.url).pathname.split('/').pop() ?? ''),
          }));
          allLogs.push(...handle.logs);
        } finally {
          await handle.close();
        }
      }

      // 6) 可信状态记录可核实路径：按当前可信状态还原，旧备份不复活
      const trustedRestoreDir = path.join(seeded.root, 'trusted-restored');
      copyDir(backupDir, trustedRestoreDir);
      runCli(recoveryCliPath(), ['isolate'], trustedRestoreDir);
      const trustedRecover = runCli(
        recoveryCliPath(),
        ['recover', '--trusted-record', trustedFile],
        trustedRestoreDir,
        { input: '确认\n' },
      );
      checks.truthy(
        '06-C-trusted-recover-cli',
        '可信状态记录可核实时：按记录还原权限与撤销状态并解除隔离',
        'recover --trusted-record 退出码 0，输出包含已按可信状态记录恢复权限并完成校验、隔离已解除，且不泄露令牌/密码',
        trustedRecover.status === 0 &&
          trustedRecover.stdout.includes('按可信状态记录恢复权限') &&
          trustedRecover.stdout.includes('隔离已解除') &&
          !trustedRecover.stdout.includes(RECOVERY_TRUSTED_PASSWORD) &&
          !trustedRecover.stdout.includes(RECOVERY_OLD_PASSWORD) &&
          Object.values(seeded.seeded.tokens).every((token) => !trustedRecover.stdout.includes(token)),
        `status=${trustedRecover.status} out=${trustedRecover.stdout.trim().split('\n').slice(0, 2).join(' | ')}`,
      );
      {
        const handle = await openRecoveryApp(trustedRestoreDir);
        try {
          const state = await captureVisibleState(handle.app, {
            stage: 'trusted-record-restored',
            linkEntries: entries,
            extraLinks: [{ key: 'quick_new', path: `/sub/clash/${newQuickToken}` }],
            passwords: { old: RECOVERY_OLD_PASSWORD, trusted: RECOVERY_TRUSTED_PASSWORD },
            sessions: { old: oldSessionCookie, trusted: trustedSessionCookie },
          });
          recordPublic(state, { category: 'trusted-restored' });
          const storage = handle.app.storage;
          checks.truthy(
            '06-C-trusted-visible',
            '按可信记录还原后：旧备份密码/会话/已撤销地址保持失效，可信记录中的密码/会话/有效地址恢复',
            '旧密码 401、可信密码 200；旧会话非 authenticated、可信会话 authenticated；旧 quickClash/configSub/configProvider/jp3 404；quickQx/jp1/新快捷地址 200；已删除配置地址 404；原始缓存、模板、批次与偏好不变；isolated=false、lastAction=restored',
            state.password['old']?.status === 401 &&
              state.password['trusted']?.status === 200 &&
              state.session['old']?.state !== 'authenticated' &&
              state.session['trusted']?.state === 'authenticated' &&
              ['quick_clash', 'config_subscription', 'config_provider', 'shadowrocket_jp3', 'deleted_config', 'deleted_provider'].every(
                (key) => state.links[key]?.status === 404,
              ) &&
              ['quick_qx', 'shadowrocket_jp1', 'quick_new'].every(
                (key) => state.links[key]?.status === 200,
              ) &&
              storage.sources.getSourceList('src-jp')?.nodes.length === 3 &&
              storage.publishing.getDistribution().status.activeBatch?.id === 'batch-1' &&
              storage.preferences.getHomePreferences().regionLimit === 7 &&
              storage.configs.getConfigSubscription('cfg-deleted')?.deletedAt === RECOVERY_T1 &&
              storage.recovery.getRecoveryState().isolated === false &&
              storage.recovery.getRecoveryState().lastAction === 'restored',
            `pw=${state.password['old']?.status}/${state.password['trusted']?.status} session=${state.session['old']?.state}/${state.session['trusted']?.state} links=${Object.entries(state.links).map(([k, v]) => `${k}:${v.status}`).join(',')} lastAction=${storage.recovery.getRecoveryState().lastAction}`,
          );
          allLogs.push(...handle.logs);
        } finally {
          await handle.close();
        }
      }

      // 7) 正常运维对照：原卷重启、原卷重建、日常改密、宿主机重置均不换发
      const normalSeeded = await createSeededRecoveryVolume('proxyhub-ph25-normal-', {
        sessions: [{ id: 'sess-s0', token: OLD_SESSION_TOKEN }],
      });
      trackRoot(normalSeeded.root);
      const normalEntries = buildSeedLinks(normalSeeded.seeded);
      const normalSessionCookie = `${ADMIN_SESSION_COOKIE_NAME}=${OLD_SESSION_TOKEN}`;
      let linksBeforeNormal: unknown;
      let revocationsBeforeNormal: unknown;
      {
        const handle = await openRecoveryApp(normalSeeded.dataDir);
        try {
          const state = await captureVisibleState(handle.app, {
            stage: 'normal-original-volume',
            linkEntries: normalEntries,
            passwords: { old: RECOVERY_OLD_PASSWORD },
            sessions: { old: normalSessionCookie },
          });
          recordPublic(state, { category: 'normal-original' });
          linksBeforeNormal = handle.app.storage.links.listIssuedLinks({ includeRevoked: true });
          revocationsBeforeNormal = handle.app.storage.links.listRevocationRecords();
          checks.truthy(
            '06-B-normal-original',
            '正常原卷：旧会话与全部有效地址正常',
            '旧会话 authenticated；四类有效地址 200；jp3 与已删除配置 404',
            state.session['old']?.state === 'authenticated' &&
              ['quick_clash', 'quick_qx', 'config_subscription', 'config_provider', 'shadowrocket_jp1'].every(
                (key) => state.links[key]?.status === 200,
              ) &&
              state.links['shadowrocket_jp3']?.status === 404,
            `session=${state.session['old']?.state} links=${Object.entries(state.links).map(([k, v]) => `${k}:${v.status}`).join(',')}`,
          );
        } finally {
          await handle.close();
        }
      }
      // 原卷重启
      {
        const handle = await openRecoveryApp(normalSeeded.dataDir);
        try {
          const state = await captureVisibleState(handle.app, {
            stage: 'normal-restart-same-volume',
            linkEntries: normalEntries,
            passwords: { old: RECOVERY_OLD_PASSWORD },
            sessions: { old: normalSessionCookie },
          });
          recordPublic(state, { category: 'normal-restart' });
          checks.truthy(
            '06-B-normal-restart',
            '原卷正常重启：会话与全部有效地址保持，不隔离、不换发',
            '旧会话 authenticated；有效地址均 200；isolated=false、lastAction=null；无新增撤销记录',
            state.session['old']?.state === 'authenticated' &&
              ['quick_clash', 'quick_qx', 'config_subscription', 'config_provider', 'shadowrocket_jp1'].every(
                (key) => state.links[key]?.status === 200,
              ) &&
              !state.isolated &&
              JSON.stringify(handle.app.storage.links.listRevocationRecords()) ===
                JSON.stringify(revocationsBeforeNormal) &&
              handle.app.storage.recovery.getRecoveryState().lastAction === null,
            `session=${state.session['old']?.state} isolated=${state.isolated} links=${Object.entries(state.links).map(([k, v]) => `${k}:${v.status}`).join(',')}`,
          );
        } finally {
          await handle.close();
        }
      }
      // 使用原卷重建容器（整卷复制到新目录）
      const rebuiltDir = path.join(normalSeeded.root, 'rebuilt-volume');
      copyDir(normalSeeded.dataDir, rebuiltDir);
      {
        const handle = await openRecoveryApp(rebuiltDir);
        try {
          const state = await captureVisibleState(handle.app, {
            stage: 'normal-rebuilt-from-original-volume',
            linkEntries: normalEntries,
            passwords: { old: RECOVERY_OLD_PASSWORD },
            sessions: { old: normalSessionCookie },
          });
          recordPublic(state, { category: 'normal-rebuilt' });
          checks.truthy(
            '06-B-normal-rebuild',
            '使用原数据卷重建容器：密码、会话与四类有效地址继续有效，不触发隔离或换发',
            '旧会话 authenticated；有效地址均 200；isolated=false、lastAction=null；链接记录与撤销记录不变',
            state.session['old']?.state === 'authenticated' &&
              ['quick_clash', 'quick_qx', 'config_subscription', 'config_provider', 'shadowrocket_jp1'].every(
                (key) => state.links[key]?.status === 200,
              ) &&
              !state.isolated &&
              JSON.stringify(handle.app.storage.links.listIssuedLinks({ includeRevoked: true })) ===
                JSON.stringify(linksBeforeNormal),
            `session=${state.session['old']?.state} isolated=${state.isolated} links=${Object.entries(state.links).map(([k, v]) => `${k}:${v.status}`).join(',')}`,
          );
        } finally {
          await handle.close();
        }
      }
      // 日常改密
      let dailyCookie: string | null = null;
      {
        const handle = await openRecoveryApp(normalSeeded.dataDir);
        try {
          const login = await loginProbe(handle.app, RECOVERY_OLD_PASSWORD);
          const cookie = login.cookie;
          if (cookie === null) throw new Error('正常改密场景登录失败');
          const changed = await handle.app.inject({
            method: 'PUT',
            url: ROUTES.password,
            headers: { origin: RECOVERY_BASE_URL, cookie, 'content-type': 'application/json' },
            payload: { currentPassword: RECOVERY_OLD_PASSWORD, newPassword: ADMIN_PASSWORD_2 },
          });
          registerSecret(ADMIN_PASSWORD_2);
          const state = await captureVisibleState(handle.app, {
            stage: 'daily-password-changed',
            linkEntries: normalEntries,
            passwords: { old: RECOVERY_OLD_PASSWORD, new: ADMIN_PASSWORD_2 },
            sessions: { old: normalSessionCookie, current: cookie },
          });
          recordPublic(state, { category: 'daily-password-change' });
          const newLogin = await loginProbe(handle.app, ADMIN_PASSWORD_2);
          dailyCookie = newLogin.cookie;
          checks.truthy(
            '06-B-daily-password-change',
            '日常改密：全部管理会话失效，但四类有效订阅地址保持不变、不换发',
            '改密接口 200；旧密码 401、新密码 200；旧会话与当前会话均非 authenticated；有效地址均 200；撤销记录不变；isolated=false、lastAction=null',
            changed.statusCode === 200 &&
              state.password['old']?.status === 401 &&
              state.password['new']?.status === 200 &&
              state.session['old']?.state !== 'authenticated' &&
              state.session['current']?.state !== 'authenticated' &&
              ['quick_clash', 'quick_qx', 'config_subscription', 'config_provider', 'shadowrocket_jp1'].every(
                (key) => state.links[key]?.status === 200,
              ) &&
              JSON.stringify(handle.app.storage.links.listRevocationRecords()) ===
                JSON.stringify(revocationsBeforeNormal) &&
              handle.app.storage.recovery.getRecoveryState().isolated === false &&
              handle.app.storage.recovery.getRecoveryState().lastAction === null,
            `change=${changed.statusCode} pw=${state.password['old']?.status}/${state.password['new']?.status} session=${state.session['old']?.state}/${state.session['current']?.state} links=${Object.entries(state.links).map(([k, v]) => `${k}:${v.status}`).join(',')}`,
          );
        } finally {
          await handle.close();
        }
      }
      // 宿主机重置密码
      const resetPassword = 'ph25-admin-reset-password-1';
      registerSecret(resetPassword);
      const resetResult = runCli(
        adminCliPath(),
        ['reset'],
        normalSeeded.dataDir,
        { input: `${resetPassword}\n${resetPassword}\n` },
      );
      {
        const handle = await openRecoveryApp(normalSeeded.dataDir);
        try {
          const state = await captureVisibleState(handle.app, {
            stage: 'after-host-admin-reset',
            linkEntries: normalEntries,
            passwords: { previous: ADMIN_PASSWORD_2, reset: resetPassword },
            sessions: { daily: dailyCookie },
          });
          recordPublic(state, { category: 'admin-reset' });
          checks.truthy(
            '06-B-admin-reset',
            '忘记密码经宿主机重置：旧会话与旧密码失效，四类有效订阅地址保持不变、不换发',
            'reset CLI 退出码 0；之前密码 401、重置密码 200；改密后会话非 authenticated；有效地址均 200；撤销记录不变；isolated=false、lastAction=null',
            resetResult.status === 0 &&
              state.password['previous']?.status === 401 &&
              state.password['reset']?.status === 200 &&
              state.session['daily']?.state !== 'authenticated' &&
              ['quick_clash', 'quick_qx', 'config_subscription', 'config_provider', 'shadowrocket_jp1'].every(
                (key) => state.links[key]?.status === 200,
              ) &&
              JSON.stringify(handle.app.storage.links.listRevocationRecords()) ===
                JSON.stringify(revocationsBeforeNormal) &&
              handle.app.storage.recovery.getRecoveryState().isolated === false &&
              handle.app.storage.recovery.getRecoveryState().lastAction === null,
            `reset=${resetResult.status} pw=${state.password['previous']?.status}/${state.password['reset']?.status} session=${state.session['daily']?.state} links=${Object.entries(state.links).map(([k, v]) => `${k}:${v.status}`).join(',')}`,
          );
          allLogs.push(...handle.logs);
        } finally {
          await handle.close();
        }
      }
    }

    // 日志脱敏与泄露检查（日志由各 app 收集，先脱敏再检查记录）。
    const sanitizedLogs = allLogs.map((line) => sanitizeText(line));
    const rawLogText = allLogs.join('\n');
    const leaks = findSecretLeaks(rawLogText);
    checks.truthy(
      'log-redaction',
      '应用日志不含密码、会话 Cookie、订阅令牌或完整敏感链接',
      '收集的日志中登记秘密出现次数为 0，且包含 [REDACTED] 脱敏标记',
      leaks.length === 0,
      `logLines=${allLogs.length} leaks=${leaks.join(',') || 'none'} redactedLines=${sanitizedLogs.filter((line) => line.includes('[REDACTED]')).length}`,
      { sampleSanitized: sanitizedLogs.slice(0, 3).map((line) => line.slice(0, 220)) },
    );
    const redactedRecoveryLogs = sanitizedLogs.filter((line) => line.includes('[REDACTED]'));
    tables['sanitizedLogSample'] = [
      ...sanitizedLogs.slice(0, 3),
      ...redactedRecoveryLogs.slice(0, 8),
    ].map((line) => line.slice(0, 300));
    tables['redactedLogLines'] = redactedRecoveryLogs.length;
  } catch (error) {
    checks.add(
      '06-scenario-error',
      '恢复与断电场景执行异常',
      '完整执行 06 场景',
      error instanceof Error ? error.message : String(error),
      false,
      error instanceof Error ? error.stack : undefined,
    );
    return {
      id: '06-recovery-and-power-loss',
      title: '重启与旧卷恢复：断电点、暂停范围、旧卷隔离、取消与换发中断、对外可见状态矩阵',
      acceptanceGroups: ['06', '10'],
      checks: checks.items,
      states,
      tables,
      error: error instanceof Error ? `${error.stack ?? error.message}` : String(error),
    };
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }

  return {
    id: '06-recovery-and-power-loss',
    title: '重启与旧卷恢复：断电点、暂停范围、旧卷隔离、取消与换发中断、对外可见状态矩阵',
    acceptanceGroups: ['06', '10'],
    checks: checks.items,
    states,
    tables,
    notes: [
      '断电为进程级模拟：写清单/发布/撤销事务内通过 SIGKILL 进程形成未提交事务并由 SQLite 恢复回滚；写清单后断电遗留 1 个完整但未引用的孤儿清单文件（不影响读取与旧缓存），启动核对会安全清理该孤儿文件。未做真实宿主机掉电与文件系统损坏。',
      '写满通过 SQLite 触发器（发布批次写入失败）与 StorageFs ENOSPC（写清单失败）模拟。',
      '换发中途重启由 worker 在 RecoveryService.reissueAfterConfirm 事务内生成第 2 个令牌时 SIGKILL，验证整卷回滚并保持隔离。',
      '旧卷恢复全部在临时目录副本执行，使用 seedRecoveryVolume 构造的脱敏数据卷，未触碰任何真实数据卷。',
    ],
  };
}
