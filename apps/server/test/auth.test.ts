import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, {
  type FastifyInstance,
  type LightMyRequestResponse,
} from 'fastify';
import {
  ADMIN_SESSION_COOKIE_NAME,
  DEFAULT_SESSION_TTL_MS,
  LOGIN_LOCKOUT_SECONDS,
  LOGIN_MAX_FAILURES,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  REMEMBER_LOGIN_MS,
  REMEMBER_LOGIN_SECONDS,
  ROUTES,
  type ApiFailure,
  type ApiSuccess,
  type ChangePasswordData,
  type LogoutData,
  type SessionStatus,
} from '@proxyhub/contracts';
import { buildApp } from '../src/app.ts';
import {
  AuthService,
  DEFAULT_ARGON2ID_PARAMETERS,
  LoginRateLimiter,
  buildClearSessionCookie,
  buildSessionCookie,
  expectedRequestOrigin,
  hashPassword,
  hashSessionToken,
  isAllowedWriteRequest,
  isSessionCookieSecure,
  parseArgon2idHash,
  parseSessionToken,
  passwordPolicyError,
  registerAuthGuard,
  registerAuthRoutes,
  verifyPassword,
} from '../src/auth/index.ts';
import { loadConfig, type ServerConfig } from '../src/config.ts';
import { openStorage } from '../src/storage/index.ts';

const T0 = Date.parse('2026-12-17T00:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const AUTH_ORIGIN = 'https://proxyhub.example.test';
const PASSWORD = 'current-password-1';

interface AuthContextOptions {
  /** 传入时自动初始化该管理密码；不传表示保持未初始化。 */
  password?: string;
  /** 默认使用 HTTPS 访问基址；显式 null 表示不配置基址，由 Host/代理头推导。 */
  publicBaseUrl?: string | null;
  maxLoginFailures?: number;
  lockoutSeconds?: number;
  sessionTtlMs?: number;
  rememberTtlMs?: number;
  now?: number;
  web?: boolean;
}

interface AuthContext {
  root: string;
  dataDir: string;
  config: ServerConfig;
  app: FastifyInstance;
  clock: { now: number };
  close(): Promise<void>;
  restart(): Promise<void>;
}

function makeTempRoot(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

async function createAuthContext(options: AuthContextOptions = {}): Promise<AuthContext> {
  const root = makeTempRoot('proxyhub-auth-test-');
  const dataDir = path.join(root, 'data');
  const webDir = path.join(root, 'web');
  if (options.web !== false) {
    mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><html><body></body></html>');
  }
  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    webDir,
    ...(options.publicBaseUrl === null
      ? {}
      : { publicBaseUrl: options.publicBaseUrl ?? AUTH_ORIGIN }),
  };
  const clock = { now: options.now ?? T0 };
  const build = () =>
    buildApp({
      config,
      auth: {
        now: () => clock.now,
        maxLoginFailures: options.maxLoginFailures,
        lockoutSeconds: options.lockoutSeconds,
        sessionTtlMs: options.sessionTtlMs,
        rememberTtlMs: options.rememberTtlMs,
      },
    });

  let app = await build();
  if (options.password !== undefined) {
    const passwordHash = await hashPassword(options.password);
    app.storage.auth.setAdminCredential({
      passwordHash,
      updatedAt: new Date(clock.now).toISOString(),
    });
  }

  const context: AuthContext = {
    root,
    dataDir,
    config,
    app,
    clock,
    async close() {
      await context.app.close();
      rmSync(root, { recursive: true, force: true });
    },
    async restart() {
      await context.app.close();
      context.app = await build();
    },
  };
  return context;
}

function originHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { origin: AUTH_ORIGIN, ...extra };
}

function cookieFrom(response: LightMyRequestResponse): { pair: string; raw: string } {
  const header = response.headers['set-cookie'];
  assert.ok(header, '响应应包含 Set-Cookie');
  const raw = Array.isArray(header) ? header[0] : header;
  assert.equal(typeof raw, 'string');
  return { pair: raw.split(';')[0] ?? '', raw };
}

async function loginRequest(
  app: FastifyInstance,
  password: string,
  remember: boolean,
  headers: Record<string, string> = originHeaders(),
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: ROUTES.sessions,
    headers,
    payload: { password, remember },
  });
}

async function loginCookie(
  app: FastifyInstance,
  password: string,
  remember = false,
  headers: Record<string, string> = originHeaders(),
): Promise<string> {
  const response = await loginRequest(app, password, remember, headers);
  assert.equal(response.statusCode, 200, response.body);
  return cookieFrom(response).pair;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

test('未初始化时无默认密码且不开放管理操作，初始化后恢复登录', async () => {
  const context = await createAuthContext();
  try {
    const session = await context.app.inject({ method: 'GET', url: ROUTES.session });
    assert.equal(session.statusCode, 200);
    assert.equal(session.headers['cache-control'], 'no-store');
    assert.deepEqual((session.json() as ApiSuccess<SessionStatus>).data, {
      state: 'uninitialized',
    });

    // 任意密码都不能登录（没有默认密码）；空密码作为无效请求拒绝。
    for (const candidate of ['proxyhub-demo', 'admin', 'password']) {
      const response = await loginRequest(context.app, candidate, false);
      assert.equal(response.statusCode, 401, candidate);
      const body = response.json() as ApiFailure;
      assert.equal(body.error.code, 'UNAUTHORIZED');
      assert.equal(response.body.includes(candidate), false, '错误响应不回显提交的密码');
      assert.equal(response.headers['set-cookie'], undefined);
    }
    const empty = await loginRequest(context.app, '', false);
    assert.equal(empty.statusCode, 401);
    assert.equal((empty.json() as ApiFailure).error.code, 'UNAUTHORIZED');
    assert.equal((empty.json() as ApiFailure).error.message, '尚未初始化管理密码');

    const logout = await context.app.inject({
      method: 'DELETE',
      url: ROUTES.currentSession,
      headers: originHeaders(),
    });
    assert.equal(logout.statusCode, 401);
    assert.equal((logout.json() as ApiFailure).error.code, 'UNAUTHORIZED');
    assert.equal(
      ((logout.json() as ApiFailure).error.details as { reason?: string }).reason,
      'uninitialized',
    );

    const change = await context.app.inject({
      method: 'PUT',
      url: ROUTES.password,
      headers: originHeaders(),
      payload: { currentPassword: PASSWORD, newPassword: 'new-password-1' },
    });
    assert.equal(change.statusCode, 401);
    assert.equal(context.app.storage.auth.listAdminSessions({ includeRevoked: true }).length, 0);

    // 宿主机初始化后：未登录状态可登录，只有设置的密码有效。
    const passwordHash = await hashPassword(PASSWORD);
    context.app.storage.auth.setAdminCredential({
      passwordHash,
      updatedAt: iso(context.clock.now),
    });
    const afterInit = await context.app.inject({ method: 'GET', url: ROUTES.session });
    assert.deepEqual((afterInit.json() as ApiSuccess<SessionStatus>).data, {
      state: 'anonymous',
      reason: 'initial',
    });

    const wrong = await loginRequest(context.app, 'proxyhub-demo', false);
    assert.equal(wrong.statusCode, 401);
    const good = await loginRequest(context.app, PASSWORD, false);
    assert.equal(good.statusCode, 200);
    const data = (good.json() as ApiSuccess<SessionStatus>).data;
    assert.equal(data.state, 'authenticated');
    assert.equal(good.body.includes(PASSWORD), false);
    assert.equal(good.body.includes(passwordHash), false);
  } finally {
    await context.close();
  }
});

test('会话 Cookie 属性、未保持与 30 天边界、续期与重启恢复', async () => {
  const context = await createAuthContext({ password: PASSWORD });
  try {
    const app = context.app;

    // 未勾选保持登录：会话 Cookie（无 Max-Age/Expires），服务端 12 小时到期。
    const shortLogin = await loginRequest(app, PASSWORD, false);
    assert.equal(shortLogin.statusCode, 200);
    const shortData = (shortLogin.json() as ApiSuccess<SessionStatus>).data;
    assert.deepEqual(shortData, {
      state: 'authenticated',
      remember: false,
      expiresAt: iso(T0 + DEFAULT_SESSION_TTL_MS),
    });
    const shortCookie = cookieFrom(shortLogin);
    assert.match(shortCookie.pair, /^proxyhub_session=[A-Za-z0-9_-]{43}$/);
    const shortToken = shortCookie.pair.slice(`${ADMIN_SESSION_COOKIE_NAME}=`.length);
    assert.equal(shortLogin.body.includes(shortToken), false);
    for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict']) {
      assert.equal(shortCookie.raw.includes(attribute), true, attribute);
    }
    assert.equal(/Max-Age|Expires/i.test(shortCookie.raw), false, '会话 Cookie 不应带过期时间');

    // 数据库只保存令牌 SHA-256 摘要，不保存明文令牌。
    const storedSessions = app.storage.auth.listAdminSessions();
    assert.equal(storedSessions.length, 1);
    assert.equal(storedSessions[0]?.tokenHash, hashSessionToken(shortToken));
    assert.notEqual(storedSessions[0]?.tokenHash, shortToken);

    const withCookie = await app.inject({
      method: 'GET',
      url: ROUTES.session,
      headers: { cookie: shortCookie.pair },
    });
    assert.deepEqual((withCookie.json() as ApiSuccess<SessionStatus>).data, shortData);

    // 12 小时边界：到期前 1ms 有效，到期瞬间失效并提示 expired。
    context.clock.now = T0 + DEFAULT_SESSION_TTL_MS - 1;
    const beforeExpiry = await app.inject({
      method: 'GET',
      url: ROUTES.session,
      headers: { cookie: shortCookie.pair },
    });
    assert.equal(
      (beforeExpiry.json() as ApiSuccess<SessionStatus>).data.state,
      'authenticated',
    );

    context.clock.now = T0 + DEFAULT_SESSION_TTL_MS;
    const atExpiry = await app.inject({
      method: 'GET',
      url: ROUTES.session,
      headers: { cookie: shortCookie.pair },
    });
    assert.deepEqual((atExpiry.json() as ApiSuccess<SessionStatus>).data, {
      state: 'anonymous',
      reason: 'expired',
    });
    const blockedAfterExpiry = await app.inject({
      method: 'DELETE',
      url: ROUTES.currentSession,
      headers: originHeaders({ cookie: shortCookie.pair }),
    });
    assert.equal(blockedAfterExpiry.statusCode, 401);
    assert.equal(
      ((blockedAfterExpiry.json() as ApiFailure).error.details as { reason?: string }).reason,
      'expired',
    );

    // 勾选保持登录：从登录起固定 30 天，Max-Age=2592000，不随访问续期。
    context.clock.now = T0;
    const rememberedLogin = await loginRequest(app, PASSWORD, true);
    assert.equal(rememberedLogin.statusCode, 200);
    const rememberedData = (rememberedLogin.json() as ApiSuccess<SessionStatus>).data;
    assert.deepEqual(rememberedData, {
      state: 'authenticated',
      remember: true,
      expiresAt: iso(T0 + REMEMBER_LOGIN_MS),
    });
    const rememberedCookie = cookieFrom(rememberedLogin);
    assert.equal(`Max-Age=${REMEMBER_LOGIN_SECONDS}`.length > 0, true);
    assert.equal(
      rememberedCookie.raw.includes(`Max-Age=${REMEMBER_LOGIN_SECONDS}`),
      true,
    );
    for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict']) {
      assert.equal(rememberedCookie.raw.includes(attribute), true, attribute);
    }

    // 30 天边界：访问不续期，到期前 1ms 有效，到期瞬间失效。
    context.clock.now = T0 + REMEMBER_LOGIN_MS - 1;
    const nearThirtyDays = await app.inject({
      method: 'GET',
      url: ROUTES.session,
      headers: { cookie: rememberedCookie.pair },
    });
    assert.equal(
      (nearThirtyDays.json() as ApiSuccess<SessionStatus>).data.state,
      'authenticated',
    );
    // 中途访问后再推进到原 30 天边界，仍然按登录时间到期。
    context.clock.now = T0 + REMEMBER_LOGIN_MS;
    const atThirtyDays = await app.inject({
      method: 'GET',
      url: ROUTES.session,
      headers: { cookie: rememberedCookie.pair },
    });
    assert.deepEqual((atThirtyDays.json() as ApiSuccess<SessionStatus>).data, {
      state: 'anonymous',
      reason: 'expired',
    });

    // 重启后仍保留密码与会话；到期边界按持久化时间计算。
    context.clock.now = T0;
    const persistentCookie = await loginCookie(app, PASSWORD, true);
    context.clock.now = T0 + 2 * DAY_MS;
    await context.restart();
    const afterRestart = await context.app.inject({
      method: 'GET',
      url: ROUTES.session,
      headers: { cookie: persistentCookie },
    });
    assert.equal(
      (afterRestart.json() as ApiSuccess<SessionStatus>).data.state,
      'authenticated',
    );
    context.clock.now = T0 + REMEMBER_LOGIN_MS;
    const expiredAfterRestart = await context.app.inject({
      method: 'GET',
      url: ROUTES.session,
      headers: { cookie: persistentCookie },
    });
    assert.deepEqual((expiredAfterRestart.json() as ApiSuccess<SessionStatus>).data, {
      state: 'anonymous',
      reason: 'expired',
    });
    // 重启后原密码仍有效。
    context.clock.now = T0 + REMEMBER_LOGIN_MS + 1;
    assert.equal((await loginRequest(context.app, PASSWORD, false)).statusCode, 200);
  } finally {
    await context.close();
  }
});

test('保持登录有效期不会超过 30 天', async () => {
  const context = await createAuthContext({ password: PASSWORD, rememberTtlMs: 90 * DAY_MS });
  try {
    const response = await loginRequest(context.app, PASSWORD, true);
    assert.equal(response.statusCode, 200);
    const data = (response.json() as ApiSuccess<SessionStatus>).data;
    assert.equal(data.state, 'authenticated');
    if (data.state === 'authenticated') {
      assert.equal(Date.parse(data.expiresAt) - T0, REMEMBER_LOGIN_MS);
    }
  } finally {
    await context.close();
  }
});

test('连续登录失败限流，冷却后恢复，成功登录清零失败计数', async () => {
  const context = await createAuthContext({
    password: PASSWORD,
    maxLoginFailures: LOGIN_MAX_FAILURES,
    lockoutSeconds: LOGIN_LOCKOUT_SECONDS,
  });
  try {
    const app = context.app;
    for (let attempt = 1; attempt <= LOGIN_MAX_FAILURES - 1; attempt += 1) {
      const response = await loginRequest(app, 'wrong-password-1', false);
      assert.equal(response.statusCode, 401);
      assert.equal(response.body.includes('wrong-password-1'), false);
    }
    const locked = await loginRequest(app, 'wrong-password-1', false);
    assert.equal(locked.statusCode, 429);
    assert.equal(locked.headers['retry-after'], String(LOGIN_LOCKOUT_SECONDS));
    const lockedBody = locked.json() as ApiFailure;
    assert.equal(lockedBody.error.code, 'RATE_LIMITED');
    assert.deepEqual(lockedBody.error.details, { retryAfterSeconds: LOGIN_LOCKOUT_SECONDS });
    assert.equal(lockedBody.error.message.includes('登录尝试过于频繁'), true);
    assert.equal(locked.body.includes('wrong-password-1'), false);

    // 锁定期间即使密码正确也拒绝。
    const duringLock = await loginRequest(app, PASSWORD, false);
    assert.equal(duringLock.statusCode, 429);
    assert.equal(duringLock.headers['retry-after'], String(LOGIN_LOCKOUT_SECONDS));
    assert.equal(context.app.storage.auth.listAdminSessions().length, 0);

    context.clock.now += LOGIN_LOCKOUT_SECONDS * 1000 - 1;
    const almost = await loginRequest(app, PASSWORD, false);
    assert.equal(almost.statusCode, 429);
    assert.equal(almost.headers['retry-after'], '1');
    assert.deepEqual(((almost.json() as ApiFailure).error).details, { retryAfterSeconds: 1 });

    context.clock.now += 1;
    const unlocked = await loginRequest(app, PASSWORD, false);
    assert.equal(unlocked.statusCode, 200);

    // 成功登录清零计数：两次失败 + 成功 + 两次失败不会触发限流。
    assert.equal((await loginRequest(app, 'wrong-password-1', false)).statusCode, 401);
    assert.equal((await loginRequest(app, 'wrong-password-1', false)).statusCode, 401);
    assert.equal((await loginRequest(app, PASSWORD, false)).statusCode, 200);
    assert.equal((await loginRequest(app, 'wrong-password-1', false)).statusCode, 401);
    assert.equal((await loginRequest(app, 'wrong-password-1', false)).statusCode, 401);
    assert.equal((await loginRequest(app, 'wrong-password-1', false)).statusCode, 429);

    // 宿主机重置密码（另一进程更新凭据）后，服务端立即清除进程内限流状态。
    const resetHash = await hashPassword('reset-password-1');
    app.storage.auth.setAdminCredential({
      passwordHash: resetHash,
      updatedAt: iso(context.clock.now + 1),
    });
    const afterReset = await loginRequest(app, 'reset-password-1', false);
    assert.equal(afterReset.statusCode, 200);
  } finally {
    await context.close();
  }
});

test('登录限流按客户端地址隔离且参数校验严格', () => {
  let now = T0;
  const limiter = new LoginRateLimiter({
    maxFailures: 2,
    lockoutSeconds: 10,
    now: () => now,
  });
  assert.deepEqual(limiter.check('a'), { limited: false });
  assert.deepEqual(limiter.recordFailure('a'), { limited: false });
  assert.deepEqual(limiter.recordFailure('a'), { limited: true, retryAfterSeconds: 10 });
  assert.deepEqual(limiter.check('a'), { limited: true, retryAfterSeconds: 10 });
  assert.deepEqual(limiter.check('b'), { limited: false });
  now += 9_500;
  assert.deepEqual(limiter.check('a'), { limited: true, retryAfterSeconds: 1 });
  now += 500;
  assert.deepEqual(limiter.check('a'), { limited: false });
  limiter.recordFailure('a');
  limiter.recordSuccess('a');
  assert.deepEqual(limiter.check('a'), { limited: false });
  assert.throws(() => new LoginRateLimiter({ maxFailures: 0 }), /正整数/);
  assert.throws(() => new LoginRateLimiter({ lockoutSeconds: 0 }), /正整数/);
});

test('退出登录只结束当前会话并清除 Cookie', async () => {
  const context = await createAuthContext({ password: PASSWORD });
  try {
    const app = context.app;
    const cookieA = await loginCookie(app, PASSWORD, false);
    const cookieB = await loginCookie(app, PASSWORD, true);
    assert.equal(app.storage.auth.listAdminSessions().length, 2);

    // 缺少来源或跨站来源的退出请求被拒绝，且不影响会话。
    const missingOrigin = await app.inject({
      method: 'DELETE',
      url: ROUTES.currentSession,
      headers: { cookie: cookieB },
    });
    assert.equal(missingOrigin.statusCode, 403);
    assert.equal((missingOrigin.json() as ApiFailure).error.code, 'CSRF_REJECTED');
    const crossOrigin = await app.inject({
      method: 'DELETE',
      url: ROUTES.currentSession,
      headers: { cookie: cookieB, origin: 'https://evil.example' },
    });
    assert.equal(crossOrigin.statusCode, 403);

    const logoutA = await app.inject({
      method: 'DELETE',
      url: ROUTES.currentSession,
      headers: originHeaders({ cookie: cookieA }),
    });
    assert.equal(logoutA.statusCode, 200);
    assert.deepEqual((logoutA.json() as ApiSuccess<LogoutData>).data, { loggedOut: true });
    const cleared = cookieFrom(logoutA);
    assert.equal(cleared.pair, `${ADMIN_SESSION_COOKIE_NAME}=`);
    for (const attribute of [
      'Path=/',
      'HttpOnly',
      'Secure',
      'SameSite=Strict',
      'Max-Age=0',
      'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    ]) {
      assert.equal(cleared.raw.includes(attribute), true, attribute);
    }
    assert.equal(cleared.raw, buildClearSessionCookie());

    // 当前会话立即失效；另一个会话保持有效。
    const statusA = await app.inject({
      method: 'GET',
      url: ROUTES.session,
      headers: { cookie: cookieA },
    });
    assert.equal((statusA.json() as ApiSuccess<SessionStatus>).data.state, 'anonymous');
    const replayA = await app.inject({
      method: 'DELETE',
      url: ROUTES.currentSession,
      headers: originHeaders({ cookie: cookieA }),
    });
    assert.equal(replayA.statusCode, 401);
    assert.equal(app.storage.auth.listAdminSessions().length, 1);

    const statusB = await app.inject({
      method: 'GET',
      url: ROUTES.session,
      headers: { cookie: cookieB },
    });
    assert.equal((statusB.json() as ApiSuccess<SessionStatus>).data.state, 'authenticated');

    const logoutB = await app.inject({
      method: 'DELETE',
      url: ROUTES.currentSession,
      headers: originHeaders({ cookie: cookieB }),
    });
    assert.equal(logoutB.statusCode, 200);
    assert.equal(app.storage.auth.listAdminSessions().length, 0);

    const anonymousLogout = await app.inject({
      method: 'DELETE',
      url: ROUTES.currentSession,
      headers: originHeaders(),
    });
    assert.equal(anonymousLogout.statusCode, 401);
  } finally {
    await context.close();
  }
});

test('改密需核对当前密码，成功后清除全部会话且不影响订阅与偏好', async () => {
  const context = await createAuthContext({ password: PASSWORD });
  try {
    const app = context.app;
    const t0Iso = iso(T0);
    app.storage.preferences.setHomeRegionLimit({ regionLimit: 7, updatedAt: t0Iso });
    const template = app.storage.templates.createTemplateVersion({
      id: 'tpl-auth',
      client: 'clash',
      filename: 'base.yaml',
      content: 'proxies: []\n',
      createdAt: t0Iso,
    });
    const config = app.storage.configs.createConfigSubscription({
      id: 'cfg-auth',
      name: '日常精简版',
      client: 'clash',
      templateVersionId: template.id,
      replacements: { provider: 'main' },
      regionLimit: 3,
      shortId: 'AAAAAA',
      createdAt: t0Iso,
    });
    const linkToken = randomBytes(32).toString('base64url');
    const link = app.storage.links.issueIssuedLink({
      id: 'link-auth',
      kind: 'quick_provider',
      client: 'clash',
      token: linkToken,
      shortId: 'BBBBBB',
      regionLimit: 3,
      createdAt: t0Iso,
    });
    const taskId = randomUUID();
    app.storage.tasks.createTask({
      id: taskId,
      scope: { kind: 'full' },
      trigger: 'manual_full',
      status: 'queued',
      requestedAt: t0Iso,
      startedAt: null,
      finishedAt: null,
      endReason: null,
      mergedRequestIds: [],
      sourceSnapshots: [],
    });
    app.storage.tasks.startTask({ taskId, startedAt: t0Iso });
    const runningTaskBefore = app.storage.tasks.getTask(taskId);
    assert.equal(runningTaskBefore?.status, 'running');

    const cookieA = await loginCookie(app, PASSWORD, false);
    const cookieB = await loginCookie(app, PASSWORD, true);
    const sessionsBefore = app.storage.auth.listAdminSessions({ includeRevoked: true }).length;
    assert.equal(sessionsBefore, 2);

    const change = (payload: unknown, headers: Record<string, string>) =>
      app.inject({
        method: 'PUT',
        url: ROUTES.password,
        headers,
        payload: payload as Record<string, unknown>,
      });

    // 缺来源/跨站来源拒绝，不会改密。
    assert.equal(
      (await change({ currentPassword: PASSWORD, newPassword: 'new-password-1' }, { cookie: cookieA }))
        .statusCode,
      403,
    );
    assert.equal(
      (
        await change(
          { currentPassword: PASSWORD, newPassword: 'new-password-1' },
          { cookie: cookieA, origin: 'https://evil.example' },
        )
      ).statusCode,
      403,
    );

    // 当前密码错误：401，且所有会话保持有效。
    const wrongCurrent = await change(
      { currentPassword: 'not-current-password', newPassword: 'new-password-1' },
      originHeaders({ cookie: cookieA }),
    );
    assert.equal(wrongCurrent.statusCode, 401);
    assert.equal((wrongCurrent.json() as ApiFailure).error.code, 'UNAUTHORIZED');
    assert.equal((wrongCurrent.json() as ApiFailure).error.message, '当前密码不正确');
    assert.equal(wrongCurrent.body.includes('not-current-password'), false);
    assert.equal(app.storage.auth.listAdminSessions().length, 2);

    // 新密码长度与重复校验：400，且所有会话保持有效。
    const tooShort = await change(
      { currentPassword: PASSWORD, newPassword: 'short' },
      originHeaders({ cookie: cookieA }),
    );
    assert.equal(tooShort.statusCode, 400);
    assert.equal(
      (tooShort.json() as ApiFailure).error.message,
      `新密码至少需要 ${PASSWORD_MIN_LENGTH} 个字符`,
    );
    const tooLong = await change(
      { currentPassword: PASSWORD, newPassword: 'x'.repeat(PASSWORD_MAX_LENGTH + 1) },
      originHeaders({ cookie: cookieA }),
    );
    assert.equal(tooLong.statusCode, 400);
    assert.equal(
      (tooLong.json() as ApiFailure).error.message,
      `新密码不能超过 ${PASSWORD_MAX_LENGTH} 个字符`,
    );
    const same = await change(
      { currentPassword: PASSWORD, newPassword: PASSWORD },
      originHeaders({ cookie: cookieA }),
    );
    assert.equal(same.statusCode, 400);
    assert.equal((same.json() as ApiFailure).error.message, '新密码不能与当前密码相同');
    assert.equal(app.storage.auth.listAdminSessions().length, 2);

    // 正确改密：清除全部会话（含其他设备）、清 Cookie、旧密码失效。
    const newPassword = 'new-password-1';
    const changed = await change(
      { currentPassword: PASSWORD, newPassword },
      originHeaders({ cookie: cookieA }),
    );
    assert.equal(changed.statusCode, 200);
    assert.deepEqual((changed.json() as ApiSuccess<ChangePasswordData>).data, {
      changed: true,
      revokedSessionCount: 2,
    });
    assert.equal(changed.body.includes(PASSWORD), false);
    assert.equal(changed.body.includes(newPassword), false);
    assert.equal(cookieFrom(changed).raw, buildClearSessionCookie());

    for (const cookie of [cookieA, cookieB]) {
      const status = await app.inject({
        method: 'GET',
        url: ROUTES.session,
        headers: { cookie },
      });
      assert.equal((status.json() as ApiSuccess<SessionStatus>).data.state, 'anonymous');
      const denied = await app.inject({
        method: 'DELETE',
        url: ROUTES.currentSession,
        headers: originHeaders({ cookie }),
      });
      assert.equal(denied.statusCode, 401);
    }
    assert.equal(app.storage.auth.listAdminSessions().length, 0);

    const oldLogin = await loginRequest(app, PASSWORD, false);
    assert.equal(oldLogin.statusCode, 401);
    const newLogin = await loginRequest(app, newPassword, false);
    assert.equal(newLogin.statusCode, 200);

    // 日常改密不换发订阅、不改模板/配置/偏好，也不新增链接或撤销记录。
    assert.deepEqual(app.storage.preferences.getHomePreferences(), {
      regionLimit: 7,
      updatedAt: t0Iso,
    });
    assert.deepEqual(app.storage.configs.getConfigSubscription('cfg-auth'), config);
    assert.deepEqual(app.storage.links.getIssuedLink('link-auth'), link);
    assert.equal(app.storage.links.listIssuedLinks({ includeRevoked: true }).length, 1);
    assert.equal(app.storage.links.resolveIssuedLinkByToken(linkToken)?.id, link.id);
    assert.equal(app.storage.links.listRevocationRecords().length, 0);
    assert.deepEqual(app.storage.templates.getTemplateVersion('tpl-auth'), template);
    // 改密不中断或改动正在运行的检测任务。
    assert.deepEqual(app.storage.tasks.getTask(taskId), runningTaskBefore);
  } finally {
    await context.close();
  }
});

test('无管理会话或仅持有订阅令牌时无法执行管理写操作', async () => {
  const context = await createAuthContext({ password: PASSWORD });
  try {
    const app = context.app;
    const subscriptionToken = randomBytes(32).toString('base64url');
    app.storage.links.issueIssuedLink({
      id: 'link-sub-token',
      kind: 'quick_provider',
      client: 'clash',
      token: subscriptionToken,
      shortId: 'CCCCCC',
      regionLimit: 5,
      createdAt: iso(T0),
    });

    const attempts = [
      // 无 Cookie
      app.inject({
        method: 'PUT',
        url: ROUTES.password,
        headers: originHeaders(),
        payload: { currentPassword: PASSWORD, newPassword: 'new-password-1' },
      }),
      app.inject({ method: 'DELETE', url: ROUTES.currentSession, headers: originHeaders() }),
      // 订阅令牌冒充会话 Cookie
      app.inject({
        method: 'PUT',
        url: ROUTES.password,
        headers: originHeaders({ cookie: `${ADMIN_SESSION_COOKIE_NAME}=${subscriptionToken}` }),
        payload: { currentPassword: PASSWORD, newPassword: 'new-password-1' },
      }),
      // 订阅令牌放查询参数
      app.inject({
        method: 'DELETE',
        url: `${ROUTES.currentSession}?token=${subscriptionToken}`,
        headers: originHeaders(),
      }),
      // 订阅令牌放 Authorization 头
      app.inject({
        method: 'PUT',
        url: ROUTES.password,
        headers: originHeaders({ authorization: `Bearer ${subscriptionToken}` }),
        payload: { currentPassword: PASSWORD, newPassword: 'new-password-1' },
      }),
    ];
    for (const response of await Promise.all(attempts)) {
      assert.equal(response.statusCode, 401);
      assert.equal((response.json() as ApiFailure).error.code, 'UNAUTHORIZED');
      assert.equal(response.body.includes(subscriptionToken), false);
    }
    assert.equal(app.storage.auth.listAdminSessions({ includeRevoked: true }).length, 0);
    assert.equal(await verifyPassword(PASSWORD, app.storage.auth.getAdminCredential()?.passwordHash ?? ''), true);

    // 订阅令牌也不能当作管理密码登录。
    const login = await loginRequest(app, subscriptionToken, false);
    assert.equal(login.statusCode, 401);
    assert.equal(login.body.includes(subscriptionToken), false);
  } finally {
    await context.close();
  }
});

test('管理写入校验来源：拒绝跨站、null 与缺失来源，接受同源与访问基址', async () => {
  const context = await createAuthContext({ password: PASSWORD });
  try {
    const app = context.app;
    const attempts: Array<Record<string, string>> = [
      {},
      { origin: 'null' },
      { origin: 'https://evil.example' },
      { origin: 'https://proxyhub.example.test.evil.example' },
      { origin: 'http://proxyhub.example.test' },
      { origin: AUTH_ORIGIN, 'sec-fetch-site': 'cross-site' },
      { referer: 'https://evil.example/login' },
      { referer: 'not-a-url' },
    ];
    for (const headers of attempts) {
      const response = await loginRequest(app, PASSWORD, false, headers);
      assert.equal(response.statusCode, 403, JSON.stringify(headers));
      const body = response.json() as ApiFailure;
      assert.equal(body.error.code, 'CSRF_REJECTED');
      assert.equal(response.headers['set-cookie'], undefined);
      assert.equal(body.error.message, '请求来源校验失败，已拒绝跨站写入');
    }
    assert.equal(app.storage.auth.listAdminSessions({ includeRevoked: true }).length, 0);

    // 访问基址匹配时才放行（请求 Host 与外部基址可以不同，例如反向代理）。
    const ok = await loginRequest(app, PASSWORD, false, {
      host: 'internal:8787',
      origin: AUTH_ORIGIN,
    });
    assert.equal(ok.statusCode, 200);
    // 缺失 Origin 时回退校验 Referer 的 origin。
    const byReferer = await loginRequest(app, PASSWORD, false, {
      referer: `${AUTH_ORIGIN}/login`,
    });
    assert.equal(byReferer.statusCode, 200);

    // 写操作校验覆盖退出与改密；被拒绝的跨站请求不改变状态。
    const cookie = cookieFrom(ok).pair;
    const crossLogout = await app.inject({
      method: 'DELETE',
      url: ROUTES.currentSession,
      headers: { cookie, origin: 'https://evil.example' },
    });
    assert.equal(crossLogout.statusCode, 403);
    const stillActive = await app.inject({
      method: 'GET',
      url: ROUTES.session,
      headers: { cookie },
    });
    assert.equal(
      (stillActive.json() as ApiSuccess<SessionStatus>).data.state,
      'authenticated',
    );
  } finally {
    await context.close();
  }
});

test('未配置访问基址时按 Host/反向代理头推导同源来源', async () => {
  const context = await createAuthContext({ password: PASSWORD, publicBaseUrl: null });
  try {
    const app = context.app;
    const direct = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: { host: 'proxyhub.local:8787', origin: 'http://proxyhub.local:8787' },
      payload: { password: PASSWORD, remember: false },
    });
    assert.equal(direct.statusCode, 200, direct.body);

    const forwarded = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: {
        host: 'internal:8787',
        'x-forwarded-host': 'hub.example.test',
        'x-forwarded-proto': 'https',
        origin: 'https://hub.example.test',
      },
      payload: { password: PASSWORD, remember: false },
    });
    assert.equal(forwarded.statusCode, 200, forwarded.body);

    const wrongScheme = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: {
        host: 'internal:8787',
        'x-forwarded-host': 'hub.example.test',
        'x-forwarded-proto': 'https',
        origin: 'http://hub.example.test',
      },
      payload: { password: PASSWORD, remember: false },
    });
    assert.equal(wrongScheme.statusCode, 403);

    const wrongHost = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: { host: 'proxyhub.local:8787', origin: 'http://other.local:8787' },
      payload: { password: PASSWORD, remember: false },
    });
    assert.equal(wrongHost.statusCode, 403);

    const missing = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: { host: 'proxyhub.local:8787' },
      payload: { password: PASSWORD, remember: false },
    });
    assert.equal(missing.statusCode, 403);
  } finally {
    await context.close();
  }
});

test('鉴权守卫保护管理路由并区分公开接口、未初始化与订阅令牌', async () => {
  const root = makeTempRoot('proxyhub-guard-test-');
  const storage = openStorage(path.join(root, 'data'));
  const passwordHash = await hashPassword(PASSWORD);
  storage.auth.setAdminCredential({ passwordHash, updatedAt: iso(T0) });
  const service = new AuthService({ storage, now: () => T0 });
  const app = Fastify();
  app.decorate('auth', service);
  registerAuthGuard(app, service, { publicBaseUrl: AUTH_ORIGIN });
  registerAuthRoutes(app, service, { publicBaseUrl: AUTH_ORIGIN });
  app.get('/api/protected', async (request) => ({
    requestId: 'test',
    data: { sessionId: request.adminSession?.session.id ?? null },
  }));
  app.post('/api/protected-write', async () => ({ requestId: 'test', data: { ok: true } }));
  app.get('/api/public-read', { config: { public: true } }, async () => ({
    requestId: 'test',
    data: { public: true },
  }));
  try {
    await app.ready();
    const anonymous = await app.inject({ method: 'GET', url: '/api/protected' });
    assert.equal(anonymous.statusCode, 401);
    assert.equal((anonymous.json() as ApiFailure).error.code, 'UNAUTHORIZED');
    assert.equal(
      ((anonymous.json() as ApiFailure).error.details as { reason?: string }).reason,
      'missing',
    );

    const publicRead = await app.inject({ method: 'GET', url: '/api/public-read' });
    assert.equal(publicRead.statusCode, 200);

    const login = await loginRequest(app, PASSWORD, false);
    const cookie = cookieFrom(login).pair;
    const allowed = await app.inject({
      method: 'GET',
      url: '/api/protected',
      headers: { cookie },
    });
    assert.equal(allowed.statusCode, 200);
    assert.notEqual(
      (allowed.json() as ApiSuccess<{ sessionId: string | null }>).data.sessionId,
      null,
    );
    const writeDenied = await app.inject({
      method: 'POST',
      url: '/api/protected-write',
      headers: { cookie },
    });
    assert.equal(writeDenied.statusCode, 403);
    const writeAllowed = await app.inject({
      method: 'POST',
      url: '/api/protected-write',
      headers: originHeaders({ cookie }),
    });
    assert.equal(writeAllowed.statusCode, 200);

    // 订阅令牌不能作为管理会话（Cookie、查询参数或 Authorization 头）。
    const subscriptionToken = randomBytes(32).toString('base64url');
    for (const headers of [
      { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${subscriptionToken}` },
      { authorization: `Bearer ${subscriptionToken}` },
    ]) {
      const denied = await app.inject({
        method: 'GET',
        url: '/api/protected',
        headers,
      });
      assert.equal(denied.statusCode, 401);
      assert.equal(denied.body.includes(subscriptionToken), false);
    }
    const queryDenied = await app.inject({
      method: 'GET',
      url: `/api/protected?token=${subscriptionToken}`,
    });
    assert.equal(queryDenied.statusCode, 401);
  } finally {
    await app.close();
    storage.close();
    // 未初始化实例：受保护路由返回 401 并标明 uninitialized；公开会话状态返回 uninitialized。
    const freshStorage = openStorage(path.join(root, 'fresh'));
    const freshService = new AuthService({ storage: freshStorage, now: () => T0 });
    const freshApp = Fastify();
    freshApp.decorate('auth', freshService);
    registerAuthGuard(freshApp, freshService, { publicBaseUrl: AUTH_ORIGIN });
    registerAuthRoutes(freshApp, freshService, { publicBaseUrl: AUTH_ORIGIN });
    freshApp.get('/api/protected', async () => ({ requestId: 'test', data: {} }));
    freshApp.post('/api/protected', async () => ({ requestId: 'test', data: {} }));
    try {
      await freshApp.ready();
      const status = await freshApp.inject({ method: 'GET', url: ROUTES.session });
      assert.deepEqual((status.json() as ApiSuccess<SessionStatus>).data, {
        state: 'uninitialized',
      });
      const denied = await freshApp.inject({
        method: 'GET',
        url: '/api/protected',
        headers: { origin: AUTH_ORIGIN },
      });
      assert.equal(denied.statusCode, 401);
      assert.equal(
        ((denied.json() as ApiFailure).error.details as { reason?: string }).reason,
        'uninitialized',
      );
      // 未初始化时写操作仍先校验来源。
      const crossWrite = await freshApp.inject({
        method: 'POST',
        url: '/api/protected',
        headers: { origin: 'https://evil.example' },
      });
      assert.equal(crossWrite.statusCode, 403);
      assert.equal((crossWrite.json() as ApiFailure).error.code, 'CSRF_REJECTED');
    } finally {
      await freshApp.close();
      freshStorage.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('Argon2id 加盐哈希格式、随机盐与校验失败处理', async () => {
  const first = await hashPassword('password-for-hash-1');
  const second = await hashPassword('password-for-hash-1');
  assert.match(
    first,
    /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/,
  );
  assert.notEqual(first, second, '相同密码每次应使用不同随机盐');
  assert.equal(first.includes('$argon2id$v=19$m=19456,t=2,p=1$'), true);
  assert.equal(first.includes('password-for-hash-1'), false);

  const parsed = parseArgon2idHash(first);
  assert.ok(parsed);
  assert.equal(parsed.memoryKiB, DEFAULT_ARGON2ID_PARAMETERS.memoryKiB);
  assert.equal(parsed.passes, DEFAULT_ARGON2ID_PARAMETERS.passes);
  assert.equal(parsed.parallelism, DEFAULT_ARGON2ID_PARAMETERS.parallelism);
  assert.equal(parsed.salt.length, DEFAULT_ARGON2ID_PARAMETERS.saltLength);
  assert.equal(parsed.hash.length, DEFAULT_ARGON2ID_PARAMETERS.tagLength);

  assert.equal(await verifyPassword('password-for-hash-1', first), true);
  assert.equal(await verifyPassword('password-for-hash-1', second), true);
  assert.equal(await verifyPassword('wrong-password-1', first), false);
  for (const malformed of [
    '',
    'plain-text-password',
    '$argon2i$v=19$m=19456,t=2,p=1$AAAA$BBBB',
    '$argon2id$v=19$m=1,t=2,p=1$AAAA$BBBB',
    '$argon2id$v=19$m=19456,t=0,p=1$AAAA$BBBB',
    '$argon2id$v=19$m=19456,t=2,p=1$not base64$BBBB',
    '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$BBBB',
  ]) {
    assert.equal(parseArgon2idHash(malformed), null, malformed);
    assert.equal(await verifyPassword('password-for-hash-1', malformed), false, malformed);
  }

  assert.equal(passwordPolicyError('short', '新密码'), `新密码至少需要 ${PASSWORD_MIN_LENGTH} 个字符`);
  assert.equal(
    passwordPolicyError('x'.repeat(PASSWORD_MAX_LENGTH + 1), '新密码'),
    `新密码不能超过 ${PASSWORD_MAX_LENGTH} 个字符`,
  );
  assert.equal(passwordPolicyError('12345678', '新密码'), null);
  assert.equal(passwordPolicyError(null, '管理密码'), '请输入管理密码');
});

test('会话 Cookie 与来源校验纯函数辅助行为', () => {
  assert.equal(parseSessionToken(undefined), null);
  assert.equal(parseSessionToken(''), null);
  assert.equal(parseSessionToken('other=value'), null);
  assert.equal(parseSessionToken(`${ADMIN_SESSION_COOKIE_NAME}=short`), null);
  const token = randomBytes(32).toString('base64url');
  assert.equal(parseSessionToken(`a=1; ${ADMIN_SESSION_COOKIE_NAME}=${token}; b=2`), token);
  assert.equal(
    parseSessionToken(`${ADMIN_SESSION_COOKIE_NAME}=${token}.extra`),
    null,
  );

  assert.equal(
    expectedRequestOrigin(
      { host: 'hub.example.test', 'x-forwarded-proto': 'https' },
      { protocol: 'http' },
    ),
    'https://hub.example.test',
  );
  assert.equal(
    expectedRequestOrigin(
      { host: 'hub.example.test' },
      { publicBaseUrl: 'https://public.example.test/path' },
    ),
    'https://public.example.test',
  );
  assert.equal(isAllowedWriteRequest({ origin: 'https://evil.example', host: 'hub.example.test' }), false);
  assert.equal(
    isAllowedWriteRequest({ origin: 'http://hub.example.test', host: 'hub.example.test' }, { protocol: 'http' }),
    true,
  );
  assert.equal(
    isAllowedWriteRequest({ referer: 'http://hub.example.test/page', host: 'hub.example.test' }, { protocol: 'http' }),
    true,
  );
});

test('会话 Cookie Secure 随访问 scheme 设置，纯 HTTP 部署不设置 Secure', async () => {
  const token = randomBytes(32).toString('base64url');
  // 纯函数：secure 为 false 时省略 Secure，其余属性保持不变。
  const insecure = buildSessionCookie(token, false, false);
  assert.equal(insecure.includes('Secure'), false);
  for (const attribute of ['Path=/', 'HttpOnly', 'SameSite=Strict']) {
    assert.equal(insecure.includes(attribute), true, attribute);
  }
  assert.equal(/Max-Age|Expires/i.test(insecure), false);
  const secureDefault = buildSessionCookie(token, true);
  assert.equal(secureDefault.includes('; Secure;'), true);
  assert.equal(secureDefault.includes(`Max-Age=${REMEMBER_LOGIN_SECONDS}`), true);
  const clearedInsecure = buildClearSessionCookie(false);
  assert.equal(clearedInsecure.includes('Secure'), false);
  assert.equal(clearedInsecure.includes('Max-Age=0'), true);
  assert.equal(clearedInsecure.includes('Expires=Thu, 01 Jan 1970 00:00:00 GMT'), true);

  // scheme 判定：内置 TLS > 访问基址 scheme > 请求协议。
  assert.equal(isSessionCookieSecure({ tlsEnabled: true, publicBaseUrl: 'http://hub.test' }), true);
  assert.equal(isSessionCookieSecure({ publicBaseUrl: 'https://hub.test/prefix' }), true);
  assert.equal(isSessionCookieSecure({ publicBaseUrl: 'http://hub.test:8080' }), false);
  assert.equal(isSessionCookieSecure({ requestProtocol: 'https' }), true);
  assert.equal(isSessionCookieSecure({ requestProtocol: 'http' }), false);
  assert.equal(isSessionCookieSecure({ requestProtocol: null }), false);
  assert.equal(isSessionCookieSecure({ publicBaseUrl: 'not-a-url' }), true);

  // HTTP 访问基址部署：登录、退出与改密响应 Cookie 均不带 Secure。
  const HTTP_ORIGIN = 'http://proxyhub.example.test:8080';
  const httpContext = await createAuthContext({
    password: PASSWORD,
    publicBaseUrl: HTTP_ORIGIN,
  });
  try {
    const login = await loginRequest(httpContext.app, PASSWORD, false, { origin: HTTP_ORIGIN });
    assert.equal(login.statusCode, 200, login.body);
    const loginCookie = cookieFrom(login);
    for (const attribute of ['Path=/', 'HttpOnly', 'SameSite=Strict']) {
      assert.equal(loginCookie.raw.includes(attribute), true, attribute);
    }
    assert.equal(/(?:^|;\s*)Secure(?:;|$)/i.test(loginCookie.raw), false, loginCookie.raw);

    const remembered = await loginRequest(httpContext.app, PASSWORD, true, {
      origin: HTTP_ORIGIN,
    });
    assert.equal(remembered.statusCode, 200, remembered.body);
    const rememberedCookie = cookieFrom(remembered);
    assert.equal(rememberedCookie.raw.includes(`Max-Age=${REMEMBER_LOGIN_SECONDS}`), true);
    assert.equal(/(?:^|;\s*)Secure(?:;|$)/i.test(rememberedCookie.raw), false);

    const status = await httpContext.app.inject({
      method: 'GET',
      url: ROUTES.session,
      headers: { cookie: loginCookie.pair },
    });
    assert.equal(
      (status.json() as ApiSuccess<SessionStatus>).data.state,
      'authenticated',
    );

    const logout = await httpContext.app.inject({
      method: 'DELETE',
      url: ROUTES.currentSession,
      headers: { origin: HTTP_ORIGIN, cookie: loginCookie.pair },
    });
    assert.equal(logout.statusCode, 200, logout.body);
    const cleared = cookieFrom(logout);
    assert.equal(cleared.raw, buildClearSessionCookie(false));
    assert.equal(/(?:^|;\s*)Secure(?:;|$)/i.test(cleared.raw), false);

    const change = await httpContext.app.inject({
      method: 'PUT',
      url: ROUTES.password,
      headers: { origin: HTTP_ORIGIN, cookie: rememberedCookie.pair },
      payload: { currentPassword: PASSWORD, newPassword: 'new-password-1' },
    });
    assert.equal(change.statusCode, 200, change.body);
    assert.equal(cookieFrom(change).raw, buildClearSessionCookie(false));
  } finally {
    await httpContext.close();
  }
});

test('未配置访问基址时 Cookie Secure 按请求协议判断，不信任远端伪造代理头', async () => {
  const context = await createAuthContext({ password: PASSWORD, publicBaseUrl: null });
  try {
    const app = context.app;
    // 直连 HTTP：非 Secure。
    const direct = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: { host: 'proxyhub.local:8787', origin: 'http://proxyhub.local:8787' },
      payload: { password: PASSWORD, remember: false },
    });
    assert.equal(direct.statusCode, 200, direct.body);
    assert.equal(/(?:^|;\s*)Secure(?:;|$)/i.test(cookieFrom(direct).raw), false);

    // 本机回环可信代理转发 X-Forwarded-Proto: https：Cookie 带 Secure。
    const forwarded = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: {
        host: 'internal:8787',
        'x-forwarded-host': 'hub.example.test',
        'x-forwarded-proto': 'https',
        origin: 'https://hub.example.test',
      },
      payload: { password: PASSWORD, remember: false },
    });
    assert.equal(forwarded.statusCode, 200, forwarded.body);
    assert.equal(/(?:^|;\s*)Secure(?:;|$)/i.test(cookieFrom(forwarded).raw), true);

    // 非回环远端客户端伪造 X-Forwarded-Proto: https：不信任，Cookie 仍不带 Secure。
    const spoofed = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      remoteAddress: '203.0.113.10',
      headers: {
        host: 'internal:8787',
        'x-forwarded-host': 'hub.example.test',
        'x-forwarded-proto': 'https',
        origin: 'https://hub.example.test',
      },
      payload: { password: PASSWORD, remember: false },
    });
    assert.equal(spoofed.statusCode, 200, spoofed.body);
    assert.equal(/(?:^|;\s*)Secure(?:;|$)/i.test(cookieFrom(spoofed).raw), false);
  } finally {
    await context.close();
  }
});

test('PROXYHUB_PUBLIC_BASE_URL 配置校验', () => {
  assert.equal(loadConfig({}).publicBaseUrl, undefined);
  assert.equal(
    loadConfig({ PROXYHUB_PUBLIC_BASE_URL: ' https://proxyhub.example.test/ ' }).publicBaseUrl,
    'https://proxyhub.example.test',
  );
  assert.equal(
    loadConfig({ PROXYHUB_PUBLIC_BASE_URL: 'http://127.0.0.1:8787' }).publicBaseUrl,
    'http://127.0.0.1:8787',
  );
  // 默认 HTTP 部署：任意主机、端口与路径前缀均可作为访问基址并规范化。
  assert.equal(
    loadConfig({ PROXYHUB_PUBLIC_BASE_URL: 'http://proxyhub.example.test' }).publicBaseUrl,
    'http://proxyhub.example.test',
  );
  assert.equal(
    loadConfig({ PROXYHUB_PUBLIC_BASE_URL: 'http://ProxyHub.Example.test:8080/prefix/' })
      .publicBaseUrl,
    'http://proxyhub.example.test:8080/prefix',
  );
  for (const invalid of [
    'not a url',
    'ftp://proxyhub.example.test',
    'ws://proxyhub.example.test',
    'javascript:alert(1)',
    'https://user:pass@proxyhub.example.test',
    'http://user:pass@proxyhub.example.test',
    'https://proxyhub.example.test/?x=1',
    'http://proxyhub.example.test/?x=1',
    'https://proxyhub.example.test/#frag',
    'http://proxyhub.example.test/a b',
    'http://proxyhub.example.test//a',
  ]) {
    assert.throws(
      () => loadConfig({ PROXYHUB_PUBLIC_BASE_URL: invalid }),
      /PROXYHUB_PUBLIC_BASE_URL/,
      invalid,
    );
  }
});

test('客户端 IP 失败限流不影响其他地址，鉴权接口响应不缓存', async () => {
  const context = await createAuthContext({ password: PASSWORD });
  try {
    const app = context.app;
    for (let attempt = 0; attempt < LOGIN_MAX_FAILURES; attempt += 1) {
      const wrong = await loginRequest(app, 'wrong-password-1', false);
      if (attempt < LOGIN_MAX_FAILURES - 1) assert.equal(wrong.statusCode, 401);
      else assert.equal(wrong.statusCode, 429);
    }
    const stillLocked = await loginRequest(app, PASSWORD, false);
    assert.equal(stillLocked.statusCode, 429);
    assert.equal(stillLocked.headers['cache-control'], 'no-store');

    // 不同客户端地址不受影响（inject 可模拟远端地址）。
    const otherClient = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: originHeaders(),
      remoteAddress: '203.0.113.10',
      payload: { password: PASSWORD, remember: false },
    });
    assert.equal(otherClient.statusCode, 200);
    assert.equal(otherClient.headers['cache-control'], 'no-store');

    const sessionResponse = await app.inject({ method: 'GET', url: ROUTES.session });
    assert.equal(sessionResponse.headers['cache-control'], 'no-store');
    const loginResponse = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: originHeaders(),
      payload: { password: PASSWORD, remember: false },
    });
    assert.equal(loginResponse.headers['cache-control'], 'no-store');
  } finally {
    await context.close();
  }
});

test('非法登录请求内容返回 400 且不生成会话', async () => {
  const context = await createAuthContext({ password: PASSWORD });
  try {
    const app = context.app;
    for (const payload of [
      {},
      { password: 123 },
      { password: PASSWORD, remember: 'yes' },
      { password: 'x'.repeat(PASSWORD_MAX_LENGTH + 1), remember: false },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: ROUTES.sessions,
        headers: originHeaders(),
        payload: payload as Record<string, unknown>,
      });
      assert.equal(response.statusCode, 400, JSON.stringify(payload));
      assert.equal((response.json() as ApiFailure).error.code, 'INVALID_REQUEST');
      assert.equal(response.body.includes(PASSWORD), false);
    }
    // 非法 JSON 不回显请求内容，并使用固定中文提示。
    const malformed = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: originHeaders({ 'content-type': 'application/json' }),
      payload: '{"password":"secret-in-malformed-json"',
    });
    assert.equal(malformed.statusCode, 400);
    assert.equal((malformed.json() as ApiFailure).error.message, '请求体不是有效的 JSON');
    assert.equal(malformed.body.includes('secret-in-malformed-json'), false);
    assert.equal(app.storage.auth.listAdminSessions({ includeRevoked: true }).length, 0);
  } finally {
    await context.close();
  }
});

test('真实监听下通过 Cookie 登录、读取会话并退出', async () => {
  const context = await createAuthContext({ password: PASSWORD });
  try {
    const address = await context.app.listen({ host: '127.0.0.1', port: 0 });
    const loginResponse = await fetch(`${address}${ROUTES.sessions}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: AUTH_ORIGIN },
      body: JSON.stringify({ password: PASSWORD, remember: false }),
    });
    assert.equal(loginResponse.status, 200);
    const setCookie = loginResponse.headers.get('set-cookie');
    assert.ok(setCookie);
    const cookiePair = setCookie.split(';')[0] ?? '';
    const statusResponse = await fetch(`${address}${ROUTES.session}`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(statusResponse.status, 200);
    const statusBody = (await statusResponse.json()) as ApiSuccess<SessionStatus>;
    assert.equal(statusBody.data.state, 'authenticated');
    const logoutResponse = await fetch(`${address}${ROUTES.currentSession}`, {
      method: 'DELETE',
      headers: { cookie: cookiePair, origin: AUTH_ORIGIN },
    });
    assert.equal(logoutResponse.status, 200);
  } finally {
    await context.close();
  }
});
