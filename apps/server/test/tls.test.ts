import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IncomingHttpHeaders } from 'node:http';
import {
  ROUTES,
  type ApiSuccess,
  type QuickLinkIssueData,
  type SessionStatus,
} from '@proxyhub/contracts';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth/index.ts';
import { loadConfig } from '../src/config.ts';
import {
  createSourceWithNodes,
  makeRawNode,
  publishRegions,
} from './links-test-helpers.ts';
import { T0 } from './storage-test-helpers.ts';

const ADMIN_PASSWORD = 'current-password-1';

function generateSelfSignedCertificate(dir: string): {
  certPath: string;
  keyPath: string;
  certPem: string;
} {
  const certPath = path.join(dir, 'cert.pem');
  const keyPath = path.join(dir, 'key.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000 },
  );
  return { certPath, keyPath, certPem: readFileSync(certPath, 'utf8') };
}

async function getFreePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function prepareAppPaths(root: string): { dataDir: string; webDir: string } {
  const dataDir = path.join(root, 'data');
  const webDir = path.join(root, 'web');
  mkdirSync(webDir, { recursive: true });
  return { dataDir, webDir };
}

function seedPublishedNode(app: Awaited<ReturnType<typeof buildApp>>): void {
  createSourceWithNodes(app.storage, 'src-jp', '日本线路', [makeRawNode('jp-1', '东京 01')]);
  publishRegions(app.storage, 'batch-1', [
    {
      regionCode: 'jp',
      nodes: [{ sourceId: 'src-jp', nodeKey: 'jp-1', name: '东京 01', latencyMs: 20 }],
    },
  ]);
}

interface SimpleResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function httpsRequest(options: {
  port: number;
  path: string;
  ca: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<SimpleResponse> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: {
          ...(options.body === undefined
            ? {}
            : {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(options.body)),
              }),
          ...(options.headers ?? {}),
        },
        ca: options.ca,
        servername: 'localhost',
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    request.on('error', reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

function headerRaw(value: string | string[] | undefined): string {
  assert.ok(value !== undefined, '响应应包含目标响应头');
  const raw = Array.isArray(value) ? value[0] : value;
  assert.equal(typeof raw, 'string');
  return raw;
}

test('TLS 环境变量成对校验、文件读取与格式校验（默认无 TLS 为 HTTP）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-tls-config-'));
  try {
    assert.equal(loadConfig({}).tls, undefined);
    assert.equal('tls' in loadConfig({}), false);
    assert.equal(
      loadConfig({ PROXYHUB_TLS_CERT_PATH: '  ', PROXYHUB_TLS_KEY_PATH: '' }).tls,
      undefined,
    );

    const { certPath, keyPath } = generateSelfSignedCertificate(root);
    const other = path.join(root, 'other');
    mkdirSync(other, { recursive: true });
    const second = generateSelfSignedCertificate(other);

    // 只设置其中一个 → 启动失败（不回落 HTTP）。
    assert.throws(
      () => loadConfig({ PROXYHUB_TLS_CERT_PATH: certPath }),
      /PROXYHUB_TLS_CERT_PATH.*PROXYHUB_TLS_KEY_PATH.*必须同时设置/,
    );
    assert.throws(
      () => loadConfig({ PROXYHUB_TLS_KEY_PATH: keyPath }),
      /PROXYHUB_TLS_CERT_PATH.*PROXYHUB_TLS_KEY_PATH.*必须同时设置/,
    );

    // 文件不存在/不可读 → 明确报错。
    assert.throws(
      () =>
        loadConfig({
          PROXYHUB_TLS_CERT_PATH: path.join(root, 'missing-cert.pem'),
          PROXYHUB_TLS_KEY_PATH: keyPath,
        }),
      /TLS 证书链文件无法读取.*PROXYHUB_TLS_CERT_PATH/,
    );
    assert.throws(
      () =>
        loadConfig({
          PROXYHUB_TLS_CERT_PATH: certPath,
          PROXYHUB_TLS_KEY_PATH: path.join(root, 'missing-key.pem'),
        }),
      /TLS 私钥文件无法读取.*PROXYHUB_TLS_KEY_PATH/,
    );

    // 格式非法或证书与私钥不匹配 → 启动失败。
    const badCertPath = path.join(root, 'bad-cert.pem');
    const badKeyPath = path.join(root, 'bad-key.pem');
    writeFileSync(badCertPath, 'not a certificate');
    writeFileSync(badKeyPath, 'not a private key');
    assert.throws(
      () =>
        loadConfig({
          PROXYHUB_TLS_CERT_PATH: badCertPath,
          PROXYHUB_TLS_KEY_PATH: badKeyPath,
        }),
      /TLS 证书或私钥格式无效/,
    );
    assert.throws(
      () =>
        loadConfig({
          PROXYHUB_TLS_CERT_PATH: certPath,
          PROXYHUB_TLS_KEY_PATH: second.keyPath,
        }),
      /TLS 证书或私钥格式无效/,
    );

    // 正常读取证书链与私钥，并规范化 HTTPS 访问基址。
    const config = loadConfig({
      PROXYHUB_TLS_CERT_PATH: certPath,
      PROXYHUB_TLS_KEY_PATH: keyPath,
      PROXYHUB_PUBLIC_BASE_URL: ' https://Hub.Example.test:8443/prefix/ ',
    });
    assert.ok(config.tls);
    assert.equal(config.tls.certPath, certPath);
    assert.equal(config.tls.keyPath, keyPath);
    assert.equal(config.tls.cert, readFileSync(certPath, 'utf8'));
    assert.equal(config.tls.key, readFileSync(keyPath, 'utf8'));
    assert.equal(config.publicBaseUrl, 'https://hub.example.test:8443/prefix');

    // 启用内置 HTTPS 时不允许 http:// 访问基址。
    assert.throws(
      () =>
        loadConfig({
          PROXYHUB_TLS_CERT_PATH: certPath,
          PROXYHUB_TLS_KEY_PATH: keyPath,
          PROXYHUB_PUBLIC_BASE_URL: 'http://hub.example.test:8080',
        }),
      /PROXYHUB_PUBLIC_BASE_URL.*https:\/\//,
    );
    // 启用内置 HTTPS 但未配置访问基址仍可启动（链接签发保持 BASE_URL_REQUIRED）。
    const tlsWithoutBase = loadConfig({
      PROXYHUB_TLS_CERT_PATH: certPath,
      PROXYHUB_TLS_KEY_PATH: keyPath,
    });
    assert.ok(tlsWithoutBase.tls);
    assert.equal(tlsWithoutBase.publicBaseUrl, undefined);
    // 未启用 TLS 但配置 https:// 访问基址仍允许（外部反向代理终止 TLS）。
    const proxyConfig = loadConfig({
      PROXYHUB_PUBLIC_BASE_URL: 'https://proxyhub.example.test',
    });
    assert.equal(proxyConfig.tls, undefined);
    assert.equal(proxyConfig.publicBaseUrl, 'https://proxyhub.example.test');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('默认无 TLS 时启动明文 HTTP，登录 Cookie 非 Secure 并签发 HTTP 订阅链接', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-http-start-'));
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  try {
    const { dataDir, webDir } = prepareAppPaths(root);
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const config = loadConfig({
      PROXYHUB_HOST: '127.0.0.1',
      PROXYHUB_PORT: String(port),
      PROXYHUB_DATA_DIR: dataDir,
      PROXYHUB_WEB_DIR: webDir,
      PROXYHUB_PUBLIC_BASE_URL: baseUrl,
    });
    assert.equal(config.tls, undefined);
    app = await buildApp({ config });
    seedPublishedNode(app);
    app.storage.auth.setAdminCredential({
      passwordHash: await hashPassword(ADMIN_PASSWORD),
      updatedAt: new Date(T0).toISOString(),
    });
    const address = await app.listen({ host: '127.0.0.1', port });
    assert.equal(address, baseUrl);

    const health = await fetch(`${address}${ROUTES.health}`);
    assert.equal(health.status, 200);

    const login = await fetch(`${address}${ROUTES.sessions}`, {
      method: 'POST',
      headers: { origin: baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PASSWORD, remember: false }),
    });
    assert.equal(login.status, 200);
    const rawCookie = headerRaw(login.headers.getSetCookie()[0]);
    for (const attribute of ['Path=/', 'HttpOnly', 'SameSite=Strict']) {
      assert.equal(rawCookie.includes(attribute), true, attribute);
    }
    assert.equal(/(?:^|;\s*)Secure(?:;|$)/i.test(rawCookie), false, rawCookie);
    const cookiePair = rawCookie.split(';')[0] ?? '';

    const session = await fetch(`${address}${ROUTES.session}`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(session.status, 200);
    const sessionBody = (await session.json()) as ApiSuccess<SessionStatus>;
    assert.equal(sessionBody.data.state, 'authenticated');

    const quick = await fetch(`${address}${ROUTES.linksQuick}`, {
      method: 'POST',
      headers: {
        origin: baseUrl,
        cookie: cookiePair,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ client: 'clash', regionLimit: 1 }),
    });
    assert.equal(quick.status, 200);
    const quickBody = (await quick.json()) as ApiSuccess<QuickLinkIssueData>;
    assert.equal(quickBody.data.url.startsWith(`${baseUrl}/sub/clash/`), true, quickBody.data.url);
    assert.equal(new URL(quickBody.data.url).origin, baseUrl);
    const subscription = await fetch(quickBody.data.url);
    assert.equal(subscription.status, 200);
    assert.equal((await subscription.text()).includes('东京 01'), true);

    const logout = await fetch(`${address}${ROUTES.currentSession}`, {
      method: 'DELETE',
      headers: { origin: baseUrl, cookie: cookiePair },
    });
    assert.equal(logout.status, 200);
    const cleared = headerRaw(logout.headers.getSetCookie()[0]);
    assert.equal(/(?:^|;\s*)Secure(?:;|$)/i.test(cleared), false, cleared);
  } finally {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('配置 TLS 证书路径后以 HTTPS 监听，健康检查 200 且会话 Cookie 带 Secure', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-https-start-'));
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  try {
    const { certPath, keyPath, certPem } = generateSelfSignedCertificate(root);
    const { dataDir, webDir } = prepareAppPaths(root);
    const port = await getFreePort();
    const baseUrl = `https://127.0.0.1:${port}`;
    const config = loadConfig({
      PROXYHUB_HOST: '127.0.0.1',
      PROXYHUB_PORT: String(port),
      PROXYHUB_DATA_DIR: dataDir,
      PROXYHUB_WEB_DIR: webDir,
      PROXYHUB_PUBLIC_BASE_URL: baseUrl,
      PROXYHUB_TLS_CERT_PATH: certPath,
      PROXYHUB_TLS_KEY_PATH: keyPath,
    });
    assert.ok(config.tls);
    app = await buildApp({ config });
    seedPublishedNode(app);
    app.storage.auth.setAdminCredential({
      passwordHash: await hashPassword(ADMIN_PASSWORD),
      updatedAt: new Date(T0).toISOString(),
    });
    const address = await app.listen({ host: '127.0.0.1', port });
    assert.equal(address, baseUrl);

    const health = await httpsRequest({ port, path: ROUTES.health, ca: certPem });
    assert.equal(health.status, 200);

    const login = await httpsRequest({
      port,
      path: ROUTES.sessions,
      ca: certPem,
      method: 'POST',
      headers: { origin: baseUrl },
      body: JSON.stringify({ password: ADMIN_PASSWORD, remember: false }),
    });
    assert.equal(login.status, 200, login.body);
    const rawCookie = headerRaw(login.headers['set-cookie']);
    for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict']) {
      assert.equal(rawCookie.includes(attribute), true, attribute);
    }
    const cookiePair = rawCookie.split(';')[0] ?? '';

    const session = await httpsRequest({
      port,
      path: ROUTES.session,
      ca: certPem,
      headers: { cookie: cookiePair },
    });
    assert.equal(session.status, 200);
    assert.equal(
      (JSON.parse(session.body) as ApiSuccess<SessionStatus>).data.state,
      'authenticated',
    );

    const logout = await httpsRequest({
      port,
      path: ROUTES.currentSession,
      ca: certPem,
      method: 'DELETE',
      headers: { origin: baseUrl, cookie: cookiePair },
    });
    assert.equal(logout.status, 200);
    const cleared = headerRaw(logout.headers['set-cookie']);
    for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Max-Age=0']) {
      assert.equal(cleared.includes(attribute), true, attribute);
    }
  } finally {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
