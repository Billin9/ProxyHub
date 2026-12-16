import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ROUTES,
  type ApiSuccess,
  type SessionStatus,
} from '@proxyhub/contracts';
import { buildApp } from '../src/app.ts';
import { verifyPassword } from '../src/auth/index.ts';
import { openStorage } from '../src/storage/index.ts';

const T0 = Date.parse('2026-12-17T00:00:00.000Z');
const T1 = Date.parse('2026-12-18T00:00:00.000Z');
const ORIGIN = 'https://proxyhub.example.test';

function cliPath(): string {
  return path.resolve(import.meta.dirname, '..', 'dist', 'admin-cli.js');
}

function makeTempRoot(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function runCli(
  args: string[],
  dataDir: string,
  input?: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [cliPath(), ...args], {
    input: input ?? '',
    encoding: 'utf8',
    env: { ...process.env, PROXYHUB_DATA_DIR: dataDir },
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function cookieFromSetCookie(setCookie: string | string[] | undefined): string {
  assert.ok(setCookie);
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.equal(typeof raw, 'string');
  return raw.split(';')[0] ?? '';
}

test('CLI init：首次以 Argon2id 加盐哈希设置密码，拒绝重复初始化与不安全输入', async () => {
  const root = makeTempRoot('proxyhub-cli-init-');
  const dataDir = path.join(root, 'data');
  const password = 'first-password-1';
  try {
    const init = runCli(['init'], dataDir, `${password}\n${password}\n`);
    assert.equal(init.status, 0, init.stderr);
    assert.equal(init.stdout.includes('管理密码已初始化'), true);
    assert.equal(init.stdout.includes(password), false);
    assert.equal(init.stderr.includes(password), false);
    assert.equal(init.stdout.includes('$argon2id'), false);

    const storage = openStorage(dataDir);
    let storedHash = '';
    try {
      const credential = storage.auth.getAdminCredential();
      assert.ok(credential);
      storedHash = credential.passwordHash;
      assert.match(storedHash, /^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$/);
      assert.notEqual(storedHash, password);
      assert.equal(storedHash.includes(password), false);
      assert.equal(await verifyPassword(password, storedHash), true);
      assert.equal(await verifyPassword('wrong-password-1', storedHash), false);
      assert.equal(storage.auth.listAdminSessions({ includeRevoked: true }).length, 0);
    } finally {
      storage.close();
    }

    // 已初始化时再次 init 拒绝且不改动原密码。
    const second = runCli(['init'], dataDir, 'other-password-2\nother-password-2\n');
    assert.notEqual(second.status, 0);
    assert.equal(second.stderr.includes('管理密码已设置'), true);
    assert.equal(second.stderr.includes('other-password-2'), false);
    const check = openStorage(dataDir);
    try {
      assert.equal(check.auth.getAdminCredential()?.passwordHash, storedHash);
    } finally {
      check.close();
    }

    // 密码确认不一致、过短、空输入、多余行都拒绝且不创建凭据。
    for (const [input, expected] of [
      ['password-one-1\npassword-two-2\n', '两次输入的密码不一致'],
      ['short\nshort\n', '至少需要 8 个字符'],
      ['', '未读取到管理密码'],
      ['password-one-1\npassword-two-2\nthird-line\n', '标准输入格式无效'],
    ] as const) {
      const badDir = path.join(root, `bad-${Buffer.from(input).toString('hex') || 'empty'}`);
      const result = runCli(['init'], badDir, input);
      assert.notEqual(result.status, 0, input);
      assert.equal(result.stderr.includes(expected), true, `${input}: ${result.stderr}`);
      assert.equal(result.stderr.includes('password-one-1'), false);
      const badStorage = openStorage(badDir);
      try {
        assert.equal(badStorage.auth.getAdminCredential(), null);
      } finally {
        badStorage.close();
      }
    }

    // 非交互自动化可只提供一行密码（无需确认行）。
    const singleDir = path.join(root, 'single');
    const single = runCli(['init-password'], singleDir, 'single-line-password\n');
    assert.equal(single.status, 0, single.stderr);
    const singleStorage = openStorage(singleDir);
    try {
      const hash = singleStorage.auth.getAdminCredential()?.passwordHash ?? '';
      assert.equal(await verifyPassword('single-line-password', hash), true);
    } finally {
      singleStorage.close();
    }

    // 用法与未初始化重置。
    assert.equal(runCli([], dataDir).status, 2);
    assert.equal(runCli(['unknown-command'], dataDir).status, 2);
    const uninitReset = runCli(['reset'], path.join(root, 'uninit'), 'new-password-1\nnew-password-1\n');
    assert.notEqual(uninitReset.status, 0);
    assert.equal(uninitReset.stderr.includes('尚未初始化管理密码'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI reset：重置密码并清除全部会话，保留订阅链接、配置与偏好', async () => {
  const root = makeTempRoot('proxyhub-cli-reset-');
  const dataDir = path.join(root, 'data');
  const oldPassword = 'old-password-1';
  const newPassword = 'new-password-1';
  try {
    const init = runCli(['init'], dataDir, `${oldPassword}\n${oldPassword}\n`);
    assert.equal(init.status, 0, init.stderr);

    const storage = openStorage(dataDir);
    try {
      storage.preferences.setHomeRegionLimit({ regionLimit: 7, updatedAt: iso(T0) });
      const template = storage.templates.createTemplateVersion({
        id: 'tpl-cli',
        client: 'clash',
        filename: 'base.yaml',
        content: 'proxies: []\n',
        createdAt: iso(T0),
      });
      const config = storage.configs.createConfigSubscription({
        id: 'cfg-cli',
        name: '保留配置',
        client: 'clash',
        templateVersionId: template.id,
        replacements: { provider: 'main' },
        regionLimit: 3,
        shortId: 'AAAAAA',
        createdAt: iso(T0),
      });
      const link = storage.links.issueIssuedLink({
        id: 'link-cli',
        kind: 'quick_provider',
        client: 'clash',
        token: 'cli-quick-token-0001',
        shortId: 'BBBBBB',
        regionLimit: 3,
        createdAt: iso(T0),
      });
      storage.auth.createAdminSession({
        id: 'sess-cli-1',
        tokenHash: 'cli-session-hash-1',
        createdAt: iso(T0),
        expiresAt: iso(T1 + 30 * 24 * 3600 * 1000),
        remember: true,
      });
      storage.auth.createAdminSession({
        id: 'sess-cli-2',
        tokenHash: 'cli-session-hash-2',
        createdAt: iso(T0),
        expiresAt: iso(T1),
        remember: false,
      });
      assert.equal(storage.auth.listAdminSessions().length, 2);
      assert.equal(storage.auth.listAdminSessions({ includeRevoked: true }).length, 2);
    } finally {
      storage.close();
    }

    const reset = runCli(['reset'], dataDir, `${newPassword}\n${newPassword}\n`);
    assert.equal(reset.status, 0, reset.stderr);
    assert.equal(reset.stdout.includes('已清除 2 个管理会话'), true, reset.stdout);
    assert.equal(reset.stdout.includes(oldPassword), false);
    assert.equal(reset.stdout.includes(newPassword), false);
    assert.equal(reset.stdout.includes('$argon2id'), false);

    const reopened = openStorage(dataDir);
    try {
      const hash = reopened.auth.getAdminCredential()?.passwordHash ?? '';
      assert.equal(await verifyPassword(oldPassword, hash), false);
      assert.equal(await verifyPassword(newPassword, hash), true);
      assert.equal(reopened.auth.listAdminSessions().length, 0);
      const allSessions = reopened.auth.listAdminSessions({ includeRevoked: true });
      assert.equal(allSessions.length, 2);
      for (const session of allSessions) {
        assert.notEqual(session.revokedAt, null);
      }

      // 订阅、模板、配置与偏好保持不变。
      assert.deepEqual(reopened.preferences.getHomePreferences(), {
        regionLimit: 7,
        updatedAt: iso(T0),
      });
      assert.equal(reopened.links.resolveIssuedLinkByToken('cli-quick-token-0001')?.id, 'link-cli');
      assert.equal(reopened.links.listIssuedLinks({ includeRevoked: true }).length, 1);
      assert.equal(reopened.links.listRevocationRecords().length, 0);
      assert.equal(reopened.configs.getConfigSubscription('cfg-cli')?.deletedAt, null);
      assert.equal(reopened.templates.getTemplateVersion('tpl-cli')?.id, 'tpl-cli');
    } finally {
      reopened.close();
    }

    // 再次 reset 时已无活跃会话，但仍允许更新密码。
    const resetAgain = runCli(['reset'], dataDir, `${newPassword}\n${newPassword}\n`);
    assert.equal(resetAgain.status, 0, resetAgain.stderr);
    assert.equal(resetAgain.stdout.includes('已清除 0 个管理会话'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('运行中的服务无需重启即可感知 CLI 初始化与重置', async () => {
  const root = makeTempRoot('proxyhub-cli-live-');
  const dataDir = path.join(root, 'data');
  const clock = { now: T0 };
  const app = await buildApp({
    config: { host: '127.0.0.1', port: 0, dataDir, webDir: path.join(root, 'web'), publicBaseUrl: ORIGIN },
    auth: { now: () => clock.now },
  });
  try {
    const before = await app.inject({ method: 'GET', url: ROUTES.session });
    assert.deepEqual((before.json() as ApiSuccess<SessionStatus>).data, { state: 'uninitialized' });

    const init = runCli(['init'], dataDir, 'live-password-1\nlive-password-1\n');
    assert.equal(init.status, 0, init.stderr);

    const afterInit = await app.inject({ method: 'GET', url: ROUTES.session });
    assert.deepEqual((afterInit.json() as ApiSuccess<SessionStatus>).data, {
      state: 'anonymous',
      reason: 'initial',
    });
    const login = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: { origin: ORIGIN },
      payload: { password: 'live-password-1', remember: true },
    });
    assert.equal(login.statusCode, 200, login.body);
    const cookie = cookieFromSetCookie(login.headers['set-cookie']);

    // 另一会话（模拟第二台设备）。
    const login2 = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: { origin: ORIGIN },
      payload: { password: 'live-password-1', remember: false },
    });
    assert.equal(login2.statusCode, 200);
    const cookie2 = cookieFromSetCookie(login2.headers['set-cookie']);

    const reset = runCli(['reset'], dataDir, 'live-new-password-1\nlive-new-password-1\n');
    assert.equal(reset.status, 0, reset.stderr);
    assert.equal(reset.stdout.includes('已清除 2 个管理会话'), true, reset.stdout);

    // 运行中的服务立即拒绝旧会话与旧密码，接受新密码。
    for (const oldCookie of [cookie, cookie2]) {
      const denied = await app.inject({
        method: 'DELETE',
        url: ROUTES.currentSession,
        headers: { origin: ORIGIN, cookie: oldCookie },
      });
      assert.equal(denied.statusCode, 401);
    }
    const oldLogin = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: { origin: ORIGIN },
      payload: { password: 'live-password-1', remember: false },
    });
    assert.equal(oldLogin.statusCode, 401);
    const newLogin = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: { origin: ORIGIN },
      payload: { password: 'live-new-password-1', remember: false },
    });
    assert.equal(newLogin.statusCode, 200, newLogin.body);
    const status = await app.inject({
      method: 'GET',
      url: ROUTES.session,
      headers: { cookie: cookieFromSetCookie(newLogin.headers['set-cookie']) },
    });
    assert.equal((status.json() as ApiSuccess<SessionStatus>).data.state, 'authenticated');
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI 重置生效后清除进程内登录限流状态', async () => {
  const root = makeTempRoot('proxyhub-cli-ratelimit-');
  const dataDir = path.join(root, 'data');
  try {
    const init = runCli(['init'], dataDir, 'limit-password-1\nlimit-password-1\n');
    assert.equal(init.status, 0, init.stderr);
    const app = await buildApp({
      config: { host: '127.0.0.1', port: 0, dataDir, webDir: path.join(root, 'web'), publicBaseUrl: ORIGIN },
      auth: { now: () => T0 },
    });
    try {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const response = await app.inject({
          method: 'POST',
          url: ROUTES.sessions,
          headers: { origin: ORIGIN },
          payload: { password: 'wrong-password-1', remember: false },
        });
        assert.equal(response.statusCode, attempt < 3 ? 401 : 429);
      }
      const reset = runCli(['reset'], dataDir, 'fresh-password-1\nfresh-password-1\n');
      assert.equal(reset.status, 0, reset.stderr);
      const login = await app.inject({
        method: 'POST',
        url: ROUTES.sessions,
        headers: { origin: ORIGIN },
        payload: { password: 'fresh-password-1', remember: false },
      });
      assert.equal(login.statusCode, 200, login.body);
      // 仅用于确认存储中摘要可校验。
      const storage = openStorage(dataDir);
      try {
        assert.equal(
          await verifyPassword('fresh-password-1', storage.auth.getAdminCredential()?.passwordHash ?? ''),
          true,
        );
      } finally {
        storage.close();
      }
    } finally {
      await app.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
