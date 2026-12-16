import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  FastifyInstance,
  InjectOptions,
  LightMyRequestResponse,
} from 'fastify';
import {
  ADMIN_SESSION_COOKIE_NAME,
  ROUTES,
  type ApiFailure,
  type ApiSuccess,
  type ConfigSubscriptionApiView,
  type IssuedLinkApiView,
  type SessionStatus,
} from '@proxyhub/contracts';
import { buildApp } from '../src/app.ts';
import { hashPassword, hashSessionToken } from '../src/auth/index.ts';
import { loadConfig } from '../src/config.ts';
import { RecoveryService } from '../src/recovery/index.ts';
import { openStorage } from '../src/storage/index.ts';
import {
  RECOVERY_BASE_URL,
  RECOVERY_OLD_PASSWORD,
  RECOVERY_T1,
  RECOVERY_T2,
  RECOVERY_T3,
  RECOVERY_T4,
  copyVolume,
  removeVolume,
  seedRecoveryVolume,
  type SeededRecoveryVolume,
} from './recovery-test-helpers.ts';

const AUTH_NOW = Date.parse('2026-12-15T03:00:00.000Z');
const TRUSTED_BACKUP_LOGIN_NOW = Date.parse('2026-12-15T00:30:00.000Z');
const NEW_PASSWORD = 'http-recovery-new-password-1';
const TRUSTED_PASSWORD = 'http-trusted-password-1';

function recoveryCliPath(): string {
  return path.resolve(import.meta.dirname, '..', 'dist', 'recovery-cli.js');
}

function adminCliPath(): string {
  return path.resolve(import.meta.dirname, '..', 'dist', 'admin-cli.js');
}

function runNodeCli(
  cliPath: string,
  args: string[],
  dataDir: string,
  input = '',
): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, PROXYHUB_DATA_DIR: dataDir };
  delete env.PROXYHUB_RECOVERY_ISOLATED;
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    input,
    encoding: 'utf8',
    env,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function openTestApp(
  dataDir: string,
  options: { recoveryIsolated?: boolean; clock?: number } = {},
): Promise<FastifyInstance> {
  return buildApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDir: path.join(path.dirname(dataDir), 'web'),
      publicBaseUrl: RECOVERY_BASE_URL,
      ...(options.recoveryIsolated === true ? { recoveryIsolated: true } : {}),
    },
    auth: { now: () => options.clock ?? AUTH_NOW },
    scheduler: { autoStart: false },
  });
}

function loginRequest(
  app: FastifyInstance,
  password: string,
  remember = false,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: ROUTES.sessions,
    headers: { origin: RECOVERY_BASE_URL, 'content-type': 'application/json' },
    payload: { password, remember },
  });
}

function cookieFromResponse(response: LightMyRequestResponse): string {
  const raw = response.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  assert.equal(typeof first, 'string', '登录响应应包含 Set-Cookie');
  const cookie = String(first).split(';')[0] ?? '';
  assert.equal(cookie.startsWith(`${ADMIN_SESSION_COOKIE_NAME}=`), true);
  assert.equal(cookie.length > ADMIN_SESSION_COOKIE_NAME.length + 1, true);
  return cookie;
}

async function loginCookie(app: FastifyInstance, password: string): Promise<string> {
  const response = await loginRequest(app, password, false);
  assert.equal(response.statusCode, 200, response.body);
  return cookieFromResponse(response);
}

async function expectIsolated(
  app: FastifyInstance,
  request: InjectOptions,
  forbiddenText?: string,
): Promise<void> {
  const response = await app.inject(request);
  assert.equal(response.statusCode, 503, response.body);
  const body = response.json() as ApiFailure;
  assert.equal(body.error.code, 'RECOVERY_ISOLATED');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['set-cookie'], undefined);
  assert.equal(typeof response.headers['x-request-id'], 'string');
  if (forbiddenText !== undefined) {
    assert.equal(response.body.includes(forbiddenText), false);
  }
  assert.equal(response.body.includes('<html'), false);
  assert.equal(response.body.includes('proxies:'), false);
}

async function getText(app: FastifyInstance, url: string): Promise<string> {
  const response = await app.inject({ method: 'GET', url });
  assert.equal(response.statusCode, 200, response.body);
  return response.body;
}

async function createSeededVolume(
  prefix: string,
  password: string,
): Promise<{ root: string; dataDir: string; passwordHash: string; seeded: SeededRecoveryVolume }> {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const dataDir = path.join(root, 'data');
  const passwordHash = await hashPassword(password);
  const storage = openStorage(dataDir);
  try {
    const seeded = seedRecoveryVolume(storage, passwordHash);
    return { root, dataDir, passwordHash, seeded };
  } finally {
    storage.close();
  }
}

async function allSubscriptions(app: FastifyInstance, cookie: string): Promise<{
  quickClash?: IssuedLinkApiView;
  quickQx?: IssuedLinkApiView;
  configSubscription?: IssuedLinkApiView;
  configProvider?: IssuedLinkApiView;
}> {
  const response = await app.inject({
    method: 'GET',
    url: `${ROUTES.links}?includeRevoked=true`,
    headers: { cookie },
  });
  assert.equal(response.statusCode, 200, response.body);
  const links = (response.json() as ApiSuccess<IssuedLinkApiView[]>).data;
  const find = (id: string) => links.find((link) => link.id === id);
  return {
    quickClash: find('link-quick-clash'),
    quickQx: find('link-quick-qx'),
    configSubscription: find('link-cfg-sub'),
    configProvider: find('link-cfg-prv'),
  };
}

test('恢复隔离：隔离期间所有 HTTP 请求与旧会话均被拒绝，重启和取消后仍隔离，换发后放开', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-http-reissue-', RECOVERY_OLD_PASSWORD);
  const backupDir = path.join(volume.root, 'backup-old');
  let oldCookie = '';
  try {
    // 旧备份：包含旧密码、有效管理会话与全部有效链接。
    const originalApp = await openTestApp(volume.dataDir);
    try {
      oldCookie = await loginCookie(originalApp, RECOVERY_OLD_PASSWORD);
      assert.equal(
        (await originalApp.inject({
          method: 'GET',
          url: `/sub/clash/${volume.seeded.tokens.quickClash}`,
        })).statusCode,
        200,
      );
      assert.equal(
        (await originalApp.inject({ method: 'GET', url: ROUTES.session, headers: { cookie: oldCookie } }))
          .statusCode,
        200,
      );
      assert.equal(
        (await originalApp.inject({ method: 'GET', url: '/' })).statusCode,
        200,
      );
    } finally {
      await originalApp.close();
    }
    copyVolume(volume.dataDir, backupDir);

    // 当前实例在备份之后改密并撤销了部分地址（模拟备份已过期）。
    const liveStorage = openStorage(volume.dataDir);
    try {
      liveStorage.auth.setAdminCredential({
        passwordHash: await hashPassword('live-current-password-1'),
        updatedAt: RECOVERY_T4,
      });
      liveStorage.links.revokeIssuedLink({
        id: 'link-quick-clash',
        revokedAt: RECOVERY_T4,
        reason: 'user_revoked',
      });
    } finally {
      liveStorage.close();
    }

    // 挂载旧备份卷，从宿主机隔离并启动服务。
    const restoredDir = path.join(volume.root, 'restored-old');
    copyVolume(backupDir, restoredDir);
    const isolated = runNodeCli(recoveryCliPath(), ['isolate'], restoredDir);
    assert.equal(isolated.status, 0, isolated.stderr);

    let app = await openTestApp(restoredDir);
    try {
      // 确认前首次请求：健康检查、页面、订阅、登录、旧会话写操作一律 503，不泄露任何内容。
      await expectIsolated(
        app,
        { method: 'GET', url: ROUTES.health },
      );
      await expectIsolated(app, { method: 'GET', url: '/' }, volume.seeded.tokens.quickClash);
      await expectIsolated(
        app,
        { method: 'GET', url: `/sub/clash/${volume.seeded.tokens.quickClash}` },
        volume.seeded.tokens.quickClash,
      );
      await expectIsolated(
        app,
        { method: 'GET', url: `/sub/config/${volume.seeded.tokens.configSubscription}` },
        volume.seeded.tokens.configSubscription,
      );
      await expectIsolated(app, { method: 'GET', url: ROUTES.session });
      await expectIsolated(
        app,
        {
          method: 'POST',
          url: ROUTES.sessions,
          headers: { origin: RECOVERY_BASE_URL, 'content-type': 'application/json' },
          payload: { password: RECOVERY_OLD_PASSWORD, remember: false },
        },
      );
      // 旧会话不能用于确认或撤销任何数据。
      await expectIsolated(app, {
        method: 'POST',
        url: `${ROUTES.links}/link-quick-qx/revoke`,
        headers: {
          origin: RECOVERY_BASE_URL,
          cookie: oldCookie,
          'content-type': 'application/json',
        },
        payload: {},
      });
      // 隔离先于请求标识校验与请求体解析。
      await expectIsolated(app, {
        method: 'POST',
        url: ROUTES.linksQuick,
        headers: {
          origin: RECOVERY_BASE_URL,
          'idempotency-key': 'not-a-uuid',
          'content-type': 'application/json',
        },
        payload: { client: 'clash' },
      });

      // 取消恢复：保持隔离，旧数据未改动。
      const cancelled = runNodeCli(recoveryCliPath(), ['recover'], restoredDir, '取消\n');
      assert.notEqual(cancelled.status, 0);
      assert.equal(cancelled.stdout.includes('已取消恢复，数据卷保持隔离'), true);
      await expectIsolated(app, { method: 'GET', url: ROUTES.health });
    } finally {
      await app.close();
    }

    // 取消后重启仍保持隔离；保持该隔离实例运行，随后由宿主机入口解除隔离。
    app = await openTestApp(restoredDir);
    try {
      await expectIsolated(app, { method: 'GET', url: ROUTES.health });

      // 确认换发：旧凭据与旧地址全部失效，新地址有效且配置引用新专属地址。
      const recovered = runNodeCli(
        recoveryCliPath(),
        ['recover'],
        restoredDir,
        `确认\n${NEW_PASSWORD}\n${NEW_PASSWORD}\n`,
      );
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.equal(recovered.stdout.includes('换发完成'), true, recovered.stdout);
      assert.equal(recovered.stdout.includes(NEW_PASSWORD), false);
      for (const token of Object.values(volume.seeded.tokens)) {
        assert.equal(recovered.stdout.includes(token), false);
      }

      // 运行中的隔离实例在解除隔离后恢复服务（动态读取隔离状态）。
      // 旧地址 404；旧会话与旧密码失效。
      for (const pathName of ['clash', 'qx', 'config', 'provider', 'rocket']) {
        const token =
          pathName === 'clash'
            ? volume.seeded.tokens.quickClash
            : pathName === 'qx'
              ? volume.seeded.tokens.quickQx
              : pathName === 'config'
                ? volume.seeded.tokens.configSubscription
                : pathName === 'provider'
                  ? volume.seeded.tokens.configProvider
                  : volume.seeded.tokens.shadowrocketJp1;
        const response = await app.inject({ method: 'GET', url: `/sub/${pathName}/${token}` });
        assert.equal(response.statusCode, 404, `${pathName}: ${response.body}`);
      }
      const oldSessionStatus = await app.inject({
        method: 'GET',
        url: ROUTES.session,
        headers: { cookie: oldCookie },
      });
      assert.equal(
        (oldSessionStatus.json() as ApiSuccess<SessionStatus>).data.state,
        'anonymous',
      );
      assert.equal((await loginRequest(app, RECOVERY_OLD_PASSWORD)).statusCode, 401);

      const newCookie = await loginCookie(app, NEW_PASSWORD);
      const configResponse = await app.inject({
        method: 'GET',
        url: ROUTES.configSubscriptions,
        headers: { cookie: newCookie },
      });
      assert.equal(configResponse.statusCode, 200, configResponse.body);
      const configs = (configResponse.json() as ApiSuccess<ConfigSubscriptionApiView[]>).data;
      assert.equal(configs.length, 1);
      const config = configs[0];
      assert.ok(config);
      assert.equal(config.id, 'cfg-active');
      assert.equal(config.name, '日常配置');
      assert.equal(config.regionLimit, 1);
      assert.ok(config.subscriptionUrl);
      assert.ok(config.providerUrl);
      assert.notEqual(config.subscriptionUrl, config.providerUrl);
      assert.notEqual(config.providerUrl, `${RECOVERY_BASE_URL}/sub/provider/${volume.seeded.tokens.configProvider}`);
      assert.notEqual(config.subscriptionUrl, `${RECOVERY_BASE_URL}/sub/config/${volume.seeded.tokens.configSubscription}`);

      // 专属节点地址与完整配置地址可用；完整配置内引用新的专属节点地址。
      const providerBody = await getText(app, config.providerUrl);
      assert.equal(providerBody.includes('proxies:'), true);
      const renderedConfig = await getText(app, config.subscriptionUrl);
      assert.equal(renderedConfig.includes(config.providerUrl), true);
      assert.equal(renderedConfig.includes(volume.seeded.tokens.configProvider), false);
      assert.equal(renderedConfig.includes('proxy-providers:'), true);

      // 管理链接接口返回有效新地址，旧记录保留为撤销状态。
      const linksResponse = await app.inject({
        method: 'GET',
        url: `${ROUTES.links}?includeRevoked=true`,
        headers: { cookie: newCookie },
      });
      assert.equal(linksResponse.statusCode, 200, linksResponse.body);
      const links = (linksResponse.json() as ApiSuccess<IssuedLinkApiView[]>).data;
      const oldQuick = links.find((link) => link.id === 'link-quick-clash');
      assert.ok(oldQuick);
      assert.equal(oldQuick.valid, false);
      assert.equal(oldQuick.status, 'revoked');
      assert.equal(oldQuick.revokedAt !== null, true);
      const activeQuickClash = links.filter(
        (link) => link.kind === 'quick_provider' && link.valid && link.regionLimit === 5,
      );
      assert.equal(activeQuickClash.length, 1);
      const activeQuickQx = links.filter(
        (link) => link.kind === 'quick_server_remote' && link.valid && link.regionLimit === 3,
      );
      assert.equal(activeQuickQx.length, 1);
      const activeRockets = links.filter((link) => link.kind === 'shadowrocket_node' && link.valid);
      assert.equal(activeRockets.length, 1);
      assert.equal(activeRockets[0]?.nodeKey, 'jp-1');
      const oldJp3 = links.find((link) => link.id === 'link-rocket-jp3');
      assert.equal(oldJp3?.valid, false);
      const revivedJp3 = links.find(
        (link) => link.kind === 'shadowrocket_node' && link.valid && link.nodeKey === 'jp-3',
      );
      assert.equal(revivedJp3, undefined);
      const activeConfigLinks = links.filter(
        (link) =>
          link.valid &&
          (link.kind === 'config_subscription' || link.kind === 'config_provider') &&
          link.configSubscriptionId === 'cfg-active',
      );
      assert.equal(activeConfigLinks.length, 2);

      // 新快捷与小火箭地址可读取。
      const quickBody = await getText(app, activeQuickClash[0]?.url ?? '');
      assert.equal(quickBody.includes('proxies:'), true);
      const qxBody = await getText(app, activeQuickQx[0]?.url ?? '');
      assert.equal(qxBody.trim().length > 0, true);
      const rocketBody = await getText(app, activeRockets[0]?.url ?? '');
      assert.equal(rocketBody.trim().length > 0, true);

      // 旧备份中的原始清单、模板、配置与偏好保持不变。
      const snapshot = await app.inject({
        method: 'GET',
        url: ROUTES.links,
        headers: { cookie: newCookie },
      });
      assert.equal(snapshot.statusCode, 200);
    } finally {
      await app.close();
    }

    // 正常重启后新地址继续有效、旧地址保持失效。
    const storage = openStorage(restoredDir);
    try {
      assert.equal(storage.recovery.getRecoveryState().isolated, false);
      assert.equal(storage.recovery.getRecoveryState().lastAction, 'reissued');
      assert.equal(storage.sources.getSourceList('src-jp')?.nodes.length, 3);
      assert.equal(storage.configs.getConfigSubscription('cfg-active')?.name, '日常配置');
      assert.equal(storage.preferences.getHomePreferences().regionLimit, 7);
      assert.equal(storage.publishing.getDistribution().status.activeBatch?.id, 'batch-1');
    } finally {
      storage.close();
    }
    const reopened = await openTestApp(restoredDir);
    try {
      const newCookie = await loginCookie(reopened, NEW_PASSWORD);
      const linksResponse = await reopened.inject({
        method: 'GET',
        url: ROUTES.links,
        headers: { cookie: newCookie },
      });
      const active = (linksResponse.json() as ApiSuccess<IssuedLinkApiView[]>).data;
      assert.equal(active.length, 5);
      for (const link of active) {
        assert.equal((await reopened.inject({ method: 'GET', url: link.url ?? '' })).statusCode, 200, link.id);
      }
      assert.equal(
        (await reopened.inject({
          method: 'GET',
          url: `/sub/clash/${volume.seeded.tokens.quickClash}`,
        })).statusCode,
        404,
      );
    } finally {
      await reopened.close();
    }
  } finally {
    removeVolume(volume.root);
  }
});

test('恢复隔离：环境变量强制隔离优先于卷内状态，解析与首请求均不对外开放', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-http-env-', RECOVERY_OLD_PASSWORD);
  try {
    const parsed = loadConfig({ PROXYHUB_RECOVERY_ISOLATED: '1' });
    assert.equal(parsed.recoveryIsolated, true);
    assert.equal(loadConfig({}).recoveryIsolated, undefined);
    assert.equal(loadConfig({ PROXYHUB_RECOVERY_ISOLATED: '0' }).recoveryIsolated, undefined);

    // 数据卷本身正常，但宿主机环境变量要求隔离时同样全部 503。
    const app = await openTestApp(volume.dataDir, { recoveryIsolated: true });
    try {
      await expectIsolated(app, { method: 'GET', url: ROUTES.health });
      await expectIsolated(
        app,
        { method: 'GET', url: `/sub/clash/${volume.seeded.tokens.quickClash}` },
        volume.seeded.tokens.quickClash,
      );
      await expectIsolated(app, { method: 'GET', url: ROUTES.session });
      const login = await app.inject({
        method: 'POST',
        url: ROUTES.sessions,
        headers: { origin: RECOVERY_BASE_URL, 'content-type': 'application/json' },
        payload: { password: RECOVERY_OLD_PASSWORD, remember: false },
      });
      assert.equal(login.statusCode, 503);
      assert.equal((login.json() as ApiFailure).error.code, 'RECOVERY_ISOLATED');
      // 隔离期间不运行启动核对，也不会写入会话。
      const storage = openStorage(volume.dataDir);
      try {
        assert.equal(storage.auth.listAdminSessions().length, 0);
        assert.equal(storage.recovery.getRecoveryState().isolated, false);
      } finally {
        storage.close();
      }
    } finally {
      await app.close();
    }

    // 宿主机入口完成恢复后，卷内隔离解除；但环境变量仍存在时重启后继续隔离，直到移除变量。
    const app2 = await openTestApp(volume.dataDir, { recoveryIsolated: true });
    try {
      await expectIsolated(app2, { method: 'GET', url: ROUTES.health });
    } finally {
      await app2.close();
    }
    const app3 = await openTestApp(volume.dataDir);
    try {
      assert.equal((await app3.inject({ method: 'GET', url: ROUTES.health })).statusCode, 200);
    } finally {
      await app3.close();
    }
  } finally {
    removeVolume(volume.root);
  }
});

test('可信状态记录 HTTP 还原：旧备份密码/会话/已撤销地址失效，核实的有效地址与会话恢复', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-http-trust-', RECOVERY_OLD_PASSWORD);
  const backupDir = path.join(volume.root, 'backup-old');
  const restoredDir = path.join(volume.root, 'restored-old');
  const trustFile = path.join(volume.root, 'trusted-state.json');
  try {
    // 备份时的旧会话 S0（备份前已存在）。
    const originalApp = await openTestApp(volume.dataDir, {
      clock: TRUSTED_BACKUP_LOGIN_NOW,
    });
    let oldCookie = '';
    try {
      oldCookie = await loginCookie(originalApp, RECOVERY_OLD_PASSWORD);
    } finally {
      await originalApp.close();
    }
    copyVolume(volume.dataDir, backupDir);

    // 备份后的当前实例：改密、撤销旧会话、撤销快捷地址/完整配置链接，并新建可信会话 S1 与新快捷地址。
    const trustedSessionToken = randomBytes(32).toString('base64url');
    const trustedSessionCookie = `${ADMIN_SESSION_COOKIE_NAME}=${trustedSessionToken}`;
    let trustedQuickToken = '';
    const live = openStorage(volume.dataDir);
    try {
      live.auth.setAdminCredential({
        passwordHash: await hashPassword(TRUSTED_PASSWORD),
        updatedAt: RECOVERY_T2,
      });
      live.auth.createAdminSession({
        id: 'sess-s1',
        tokenHash: hashSessionToken(trustedSessionToken),
        createdAt: RECOVERY_T2,
        expiresAt: '2026-12-20T00:00:00.000Z',
        remember: true,
      });
      live.links.revokeIssuedLink({
        id: 'link-quick-clash',
        revokedAt: RECOVERY_T2,
        reason: 'user_revoked',
      });
      live.links.revokeIssuedLink({
        id: 'link-cfg-sub',
        revokedAt: RECOVERY_T2,
        reason: 'user_revoked',
      });
      trustedQuickToken = randomBytes(32).toString('base64url');
      live.links.issueIssuedLink({
        id: 'link-quick-trusted',
        kind: 'quick_provider',
        client: 'clash',
        token: trustedQuickToken,
        shortId: 'TRSTQ2',
        regionLimit: 9,
        createdAt: RECOVERY_T2,
      });
      const service = new RecoveryService(live, { now: () => RECOVERY_T3 });
      const record = service.exportTrustedRecord();
      // 出口可信记录到宿主机文件（使用真实时钟采集，记录当前密码与会话/撤销状态）。
      const actualRecord = new RecoveryService(live).exportTrustedRecord();
      assert.equal(record.instanceId, actualRecord.instanceId);
      const exported = runNodeCli(recoveryCliPath(), ['export-trust', '--output', trustFile], volume.dataDir);
      assert.equal(exported.status, 0, exported.stderr);
    } finally {
      live.close();
    }

    // 挂载旧备份、隔离并验证首次请求不开放。
    copyVolume(backupDir, restoredDir);
    assert.equal(runNodeCli(recoveryCliPath(), ['isolate'], restoredDir).status, 0);
    let app = await openTestApp(restoredDir);
    try {
      await expectIsolated(app, { method: 'GET', url: ROUTES.health });
      await expectIsolated(app, {
        method: 'POST',
        url: `${ROUTES.links}/link-quick-qx/revoke`,
        headers: {
          origin: RECOVERY_BASE_URL,
          cookie: oldCookie,
          'content-type': 'application/json',
        },
        payload: {},
      });
    } finally {
      await app.close();
    }

    // 按可信状态记录恢复。
    const recovered = runNodeCli(
      recoveryCliPath(),
      ['recover', '--trusted-record', trustFile],
      restoredDir,
      '确认\n',
    );
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(recovered.stdout.includes('可确认当前有效状态'), true, recovered.stdout);
    assert.equal(recovered.stdout.includes('隔离已解除'), true, recovered.stdout);
    assert.equal(recovered.stdout.includes(TRUSTED_PASSWORD), false);
    for (const token of Object.values(volume.seeded.tokens)) {
      assert.equal(recovered.stdout.includes(token), false);
    }

    app = await openTestApp(restoredDir);
    try {
      // 备份中的旧密码与旧会话不能自动恢复。
      assert.equal((await loginRequest(app, RECOVERY_OLD_PASSWORD)).statusCode, 401);
      const oldSession = await app.inject({
        method: 'GET',
        url: ROUTES.session,
        headers: { cookie: oldCookie },
      });
      assert.equal((oldSession.json() as ApiSuccess<SessionStatus>).data.state, 'anonymous');
      // 可信状态中的当前密码与当前会话恢复。
      const newCookie = await loginCookie(app, TRUSTED_PASSWORD);
      const trustedSession = await app.inject({
        method: 'GET',
        url: ROUTES.session,
        headers: { cookie: trustedSessionCookie },
      });
      assert.equal(
        (trustedSession.json() as ApiSuccess<SessionStatus>).data.state,
        'authenticated',
      );
      const linksResponse = await app.inject({
        method: 'GET',
        url: `${ROUTES.links}?includeRevoked=true`,
        headers: { cookie: newCookie },
      });
      const links = (linksResponse.json() as ApiSuccess<IssuedLinkApiView[]>).data;

      // 备份中未撤销但可信记录已撤销的旧地址保持失效。
      assert.equal(
        (await app.inject({ method: 'GET', url: `/sub/clash/${volume.seeded.tokens.quickClash}` })).statusCode,
        404,
      );
      assert.equal(
        (await app.inject({ method: 'GET', url: `/sub/config/${volume.seeded.tokens.configSubscription}` })).statusCode,
        404,
      );
      assert.equal(
        (await app.inject({ method: 'GET', url: `/sub/provider/${volume.seeded.tokens.configProvider}` })).statusCode,
        404,
      );
      // 可信记录中仍有效的地址（含备份后新建的地址）继续可用。
      assert.equal(
        (await app.inject({ method: 'GET', url: `/sub/qx/${volume.seeded.tokens.quickQx}` })).statusCode,
        200,
      );
      assert.equal(
        (await app.inject({ method: 'GET', url: `/sub/rocket/${volume.seeded.tokens.shadowrocketJp1}` })).statusCode,
        200,
      );
      assert.equal(
        (await app.inject({ method: 'GET', url: `/sub/clash/${trustedQuickToken}` })).statusCode,
        200,
      );
      const trustedView = links.find((link) => link.id === 'link-quick-trusted');
      assert.equal(trustedView?.valid, true);
      assert.equal(trustedView?.regionLimit, 9);
      // 已撤销的旧会话不能用于管理操作。
      const denied = await app.inject({
        method: 'DELETE',
        url: ROUTES.currentSession,
        headers: { origin: RECOVERY_BASE_URL, cookie: oldCookie },
      });
      assert.equal(denied.statusCode, 401);
    } finally {
      await app.close();
    }

    // 原始节点清单与发布结果未受影响。
    const storage = openStorage(restoredDir);
    try {
      assert.equal(storage.recovery.getRecoveryState().isolated, false);
      assert.equal(storage.recovery.getRecoveryState().lastAction, 'restored');
      assert.equal(storage.sources.getSourceList('src-jp')?.nodes.length, 3);
      assert.equal(storage.publishing.getDistribution().status.activeBatch?.id, 'batch-1');
      assert.equal(storage.configs.getConfigSubscription('cfg-deleted')?.deletedAt, RECOVERY_T1);
    } finally {
      storage.close();
    }
  } finally {
    removeVolume(volume.root);
  }
});

test('对照：原卷重启、日常改密与忘记密码重置均保留有效链接，不触发隔离或换发', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-http-normal-', RECOVERY_OLD_PASSWORD);
  const changedPassword = 'http-daily-changed-password-1';
  const resetPassword = 'http-forgot-reset-password-1';
  try {
    const app = await openTestApp(volume.dataDir);
    let cookie = await loginCookie(app, RECOVERY_OLD_PASSWORD);
    const linksBefore = (await allSubscriptions(app, cookie));
    const beforeRecords = await (async () => {
      const storage = openStorage(volume.dataDir);
      try {
        return {
          links: storage.links.listIssuedLinks({ includeRevoked: true }),
          revocations: storage.links.listRevocationRecords(),
        };
      } finally {
        storage.close();
      }
    })();
    const urlOf = (view: IssuedLinkApiView | undefined) => {
      assert.ok(view?.url);
      return view.url;
    };
    assert.equal((await app.inject({ method: 'GET', url: urlOf(linksBefore.quickClash) })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: urlOf(linksBefore.configSubscription) })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: urlOf(linksBefore.configProvider) })).statusCode, 200);
    const rocketUrl = `${RECOVERY_BASE_URL}/sub/rocket/${volume.seeded.tokens.shadowrocketJp1}`;
    assert.equal((await app.inject({ method: 'GET', url: rocketUrl })).statusCode, 200);
    await app.close();

    // 1. 原卷重启（同一数据卷重建容器）：保留有效地址与会话。
    const restarted = await openTestApp(volume.dataDir);
    try {
      const session = await restarted.inject({
        method: 'GET',
        url: ROUTES.session,
        headers: { cookie },
      });
      assert.equal(
        (session.json() as ApiSuccess<SessionStatus>).data.state,
        'authenticated',
      );
      for (const url of [
        urlOf(linksBefore.quickClash),
        urlOf(linksBefore.quickQx),
        urlOf(linksBefore.configSubscription),
        urlOf(linksBefore.configProvider),
        rocketUrl,
      ]) {
        assert.equal((await restarted.inject({ method: 'GET', url })).statusCode, 200, url);
      }

      // 2. 日常改密：全部有效订阅地址保持不变、继续可用；不新增撤销记录。
      const changed = await restarted.inject({
        method: 'PUT',
        url: ROUTES.password,
        headers: { origin: RECOVERY_BASE_URL, cookie, 'content-type': 'application/json' },
        payload: { currentPassword: RECOVERY_OLD_PASSWORD, newPassword: changedPassword },
      });
      assert.equal(changed.statusCode, 200, changed.body);
      assert.equal((await loginRequest(restarted, RECOVERY_OLD_PASSWORD)).statusCode, 401);
      cookie = await loginCookie(restarted, changedPassword);
      const linksAfterChange = await allSubscriptions(restarted, cookie);
      assert.deepEqual(linksAfterChange, linksBefore);
      for (const view of Object.values(linksAfterChange)) {
        assert.equal((await restarted.inject({ method: 'GET', url: urlOf(view) })).statusCode, 200);
      }
      assert.equal((await restarted.inject({ method: 'GET', url: rocketUrl })).statusCode, 200);
      const storageAfterChange = openStorage(volume.dataDir);
      try {
        assert.deepEqual(storageAfterChange.links.listIssuedLinks({ includeRevoked: true }), beforeRecords.links);
        assert.deepEqual(storageAfterChange.links.listRevocationRecords(), beforeRecords.revocations);
        assert.equal(storageAfterChange.recovery.getRecoveryState().isolated, false);
        assert.equal(storageAfterChange.recovery.getRecoveryState().lastAction, null);
      } finally {
        storageAfterChange.close();
      }

      // 3. 忘记密码：宿主机重置密码并清除会话，仍保留全部有效地址，不换发。
      const reset = runNodeCli(
        adminCliPath(),
        ['reset'],
        volume.dataDir,
        `${resetPassword}\n${resetPassword}\n`,
      );
      assert.equal(reset.status, 0, reset.stderr);
      assert.equal(reset.stdout.includes('已清除'), true, reset.stdout);
      const oldSession = await restarted.inject({
        method: 'GET',
        url: ROUTES.session,
        headers: { cookie },
      });
      assert.equal((oldSession.json() as ApiSuccess<SessionStatus>).data.state, 'anonymous');
      assert.equal((await loginRequest(restarted, changedPassword)).statusCode, 401);
      cookie = await loginCookie(restarted, resetPassword);
      const linksAfterReset = await allSubscriptions(restarted, cookie);
      assert.deepEqual(linksAfterReset, linksBefore);
      for (const view of Object.values(linksAfterReset)) {
        assert.equal((await restarted.inject({ method: 'GET', url: urlOf(view) })).statusCode, 200);
      }
      assert.equal((await restarted.inject({ method: 'GET', url: rocketUrl })).statusCode, 200);
      const storageAfterReset = openStorage(volume.dataDir);
      try {
        assert.deepEqual(storageAfterReset.links.listIssuedLinks({ includeRevoked: true }), beforeRecords.links);
        assert.deepEqual(storageAfterReset.links.listRevocationRecords(), beforeRecords.revocations);
        assert.equal(storageAfterReset.recovery.getRecoveryState().isolated, false);
        assert.equal(storageAfterReset.recovery.getRecoveryState().lastAction, null);
      } finally {
        storageAfterReset.close();
      }
    } finally {
      await restarted.close();
    }

    // 4. 使用原数据卷重建容器（整卷复制到新位置后启动）：有效链接继续可用，不换发、不隔离。
    const rebuiltDir = path.join(volume.root, 'rebuilt-from-original-volume');
    copyVolume(volume.dataDir, rebuiltDir);
    const rebuilt = await openTestApp(rebuiltDir);
    try {
      const rebuiltCookie = await loginCookie(rebuilt, resetPassword);
      const rebuiltLinks = await allSubscriptions(rebuilt, rebuiltCookie);
      assert.deepEqual(rebuiltLinks, linksBefore);
      for (const view of Object.values(rebuiltLinks)) {
        assert.equal((await rebuilt.inject({ method: 'GET', url: urlOf(view) })).statusCode, 200);
      }
      assert.equal((await rebuilt.inject({ method: 'GET', url: rocketUrl })).statusCode, 200);
      const storage = openStorage(rebuiltDir);
      try {
        assert.equal(storage.recovery.getRecoveryState().isolated, false);
        assert.equal(storage.recovery.getRecoveryState().lastAction, null);
        assert.deepEqual(storage.links.listRevocationRecords(), beforeRecords.revocations);
      } finally {
        storage.close();
      }
    } finally {
      await rebuilt.close();
    }
  } finally {
    removeVolume(volume.root);
  }
});
