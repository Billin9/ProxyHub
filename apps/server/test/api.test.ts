import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  CONTRACT_VERSION,
  DEFAULT_PORT,
  PUBLISH_STATE_EXAMPLES,
  isRequestId,
  isShortId,
  type ApiFailure,
  type ApiSuccess,
  type HealthData,
  type SampleData,
} from '@proxyhub/contracts';
import { buildApp, SERVER_VERSION } from '../src/app.ts';
import { defaultWebDir, loadConfig, type ServerConfig } from '../src/config.ts';

function makeTempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'proxyhub-server-test-'));
}

interface TestContext {
  root: string;
  dataDir: string;
  webDir: string;
  config: ServerConfig;
  app: FastifyInstance;
}

async function createTestContext(options: { withWeb?: boolean } = {}): Promise<TestContext> {
  const { withWeb = true } = options;
  const root = makeTempDir();
  const dataDir = path.join(root, 'data');
  const webDir = path.join(root, 'web');
  mkdirSync(webDir, { recursive: true });
  if (withWeb) {
    writeFileSync(
      path.join(webDir, 'index.html'),
      '<!doctype html><html lang="zh-CN"><head><title>ProxyHub 测试页</title></head><body><div id="root"></div></body></html>',
    );
    mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    writeFileSync(path.join(webDir, 'assets', 'app-abc123.js'), 'console.log("proxyhub");');
  }
  const config: ServerConfig = { host: '127.0.0.1', port: 0, dataDir, webDir };
  const app = await buildApp({ config });
  return { root, dataDir, webDir, config, app };
}

async function disposeTestContext(context: TestContext): Promise<void> {
  await context.app.close();
  rmSync(context.root, { recursive: true, force: true });
}

test('环境变量与默认监听配置', () => {
  const defaults = loadConfig({});
  assert.equal(defaults.host, '0.0.0.0');
  assert.equal(defaults.port, DEFAULT_PORT);
  assert.equal(defaults.dataDir, path.resolve('./data'));
  assert.equal(defaults.webDir, defaultWebDir());
  assert.equal(defaults.webDir.endsWith(path.join('apps', 'web', 'dist')), true);

  const custom = loadConfig({
    PROXYHUB_HOST: '127.0.0.1',
    PROXYHUB_PORT: '9000',
    PROXYHUB_DATA_DIR: '/tmp/proxyhub-data',
    PROXYHUB_WEB_DIR: '/tmp/proxyhub-web',
  });
  assert.deepEqual(custom, {
    host: '127.0.0.1',
    port: 9000,
    dataDir: path.resolve('/tmp/proxyhub-data'),
    webDir: path.resolve('/tmp/proxyhub-web'),
  });

  for (const raw of ['abc', '0', '65536', '1.5', '-1']) {
    assert.throws(() => loadConfig({ PROXYHUB_PORT: raw }), /PROXYHUB_PORT/);
  }
});

test('启动时创建约定持久化目录与数据库', async () => {
  const context = await createTestContext();
  try {
    for (const sub of ['', 'sources', 'templates', 'mihomo']) {
      const target = sub === '' ? context.dataDir : path.join(context.dataDir, sub);
      assert.equal(existsSync(target), true, target);
      assert.equal(statSync(target).isDirectory(), true, target);
    }
    assert.equal(existsSync(path.join(context.dataDir, 'proxyhub.sqlite')), true, '启动时建库');
    assert.equal(statSync(path.join(context.dataDir, 'proxyhub.sqlite')).isFile(), true);
    assert.equal(context.app.storage.meta.getInstanceId().length > 0, true);
  } finally {
    await disposeTestContext(context);
  }
});

test('GET /api/health 返回统一信封并回显请求标识', async () => {
  const context = await createTestContext();
  try {
    const response = await context.app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');

    const body = response.json() as ApiSuccess<HealthData>;
    assert.equal(isRequestId(body.requestId), true);
    assert.equal(response.headers['x-request-id'], body.requestId);
    assert.equal(body.data.service, 'proxyhub');
    assert.equal(body.data.status, 'ok');
    assert.equal(body.data.version, SERVER_VERSION);
    assert.equal(body.data.contractVersion, CONTRACT_VERSION);
    assert.equal(Number.isNaN(Date.parse(body.data.time)), false);

    const requestId = randomUUID();
    const echoed = await context.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'idempotency-key': requestId },
    });
    assert.equal(echoed.statusCode, 200);
    assert.equal(echoed.headers['x-request-id'], requestId);
    assert.equal((echoed.json() as ApiSuccess<HealthData>).requestId, requestId);
  } finally {
    await disposeTestContext(context);
  }
});

test('无效请求标识被拒绝并返回统一错误信封', async () => {
  const context = await createTestContext();
  try {
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/sample',
      headers: { 'idempotency-key': 'not-a-uuid' },
    });
    assert.equal(response.statusCode, 400);
    const body = response.json() as ApiFailure;
    assert.equal(isRequestId(body.requestId), true);
    assert.equal(response.headers['x-request-id'], body.requestId);
    assert.equal(body.error.code, 'INVALID_REQUEST_ID');
    assert.equal(body.error.message.includes('Idempotency-Key'), true);
    assert.equal('data' in body, false);
  } finally {
    await disposeTestContext(context);
  }
});

test('GET /api/sample 返回契约版本、上限与五组分发状态示例', async () => {
  const context = await createTestContext();
  try {
    const requestId = randomUUID();
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/sample',
      headers: { 'idempotency-key': requestId },
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as ApiSuccess<SampleData>;
    assert.equal(body.requestId, requestId);
    assert.equal(body.data.contractVersion, CONTRACT_VERSION);
    assert.deepEqual(body.data.limits.presets, [1, 3, 5, 10]);
    assert.equal(body.data.limits.default, 5);
    assert.equal(body.data.limits.custom, 'positive_safe_integer');
    assert.equal(isShortId(body.data.shortIdExample), true);
    assert.deepEqual(body.data.distributionExamples, PUBLISH_STATE_EXAMPLES);
    const keys = body.data.distributionExamples.map((item) => item.key);
    for (const state of ['unpublished', 'published_empty', 'carried_over', 'suspended']) {
      assert.equal(keys.includes(state as (typeof keys)[number]), true, state);
    }
  } finally {
    await disposeTestContext(context);
  }
});

test('未知 API 返回 JSON 404，非 API 路由回退到前端页面', async () => {
  const context = await createTestContext();
  try {
    const apiNotFound = await context.app.inject({ method: 'GET', url: '/api/unknown' });
    assert.equal(apiNotFound.statusCode, 404);
    assert.equal(apiNotFound.headers['content-type']?.includes('application/json'), true);
    assert.equal((apiNotFound.json() as ApiFailure).error.code, 'NOT_FOUND');

    const wrongMethod = await context.app.inject({ method: 'POST', url: '/api/health' });
    assert.equal(wrongMethod.statusCode, 404);
    assert.equal((wrongMethod.json() as ApiFailure).error.code, 'NOT_FOUND');

    const root = await context.app.inject({ method: 'GET', url: '/' });
    assert.equal(root.statusCode, 200);
    assert.equal(root.headers['content-type']?.includes('text/html'), true);
    assert.equal(root.headers['cache-control'], 'no-store');
    assert.ok(root.body.includes('ProxyHub 测试页'));

    const spaFallback = await context.app.inject({ method: 'GET', url: '/some/page' });
    assert.equal(spaFallback.statusCode, 200);
    assert.ok(spaFallback.body.includes('ProxyHub 测试页'));

    const asset = await context.app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    assert.equal(asset.statusCode, 200);
    assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');
  } finally {
    await disposeTestContext(context);
  }
});

test('前端尚未构建时仍可读取示例接口并给出构建提示', async () => {
  const context = await createTestContext({ withWeb: false });
  try {
    const health = await context.app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(health.statusCode, 200);

    const page = await context.app.inject({ method: 'GET', url: '/' });
    assert.equal(page.statusCode, 200);
    assert.equal(page.headers['content-type']?.includes('text/html'), true);
    assert.ok(page.body.includes('pnpm build'));
    assert.ok(page.body.includes('/api/sample'));
  } finally {
    await disposeTestContext(context);
  }
});

test('真实监听后可访问页面与示例接口', async () => {
  const context = await createTestContext();
  try {
    const address = await context.app.listen({ host: '127.0.0.1', port: 0 });
    const response = await fetch(`${address}/api/sample`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as ApiSuccess<SampleData>;
    assert.equal(body.data.contractVersion, CONTRACT_VERSION);
    const page = await fetch(`${address}/`);
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes('ProxyHub 测试页'));
  } finally {
    await disposeTestContext(context);
  }
});
