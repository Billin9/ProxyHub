import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  ROUTES,
  isShortId,
  type ApiFailure,
  type ApiSuccess,
  type IssuedLinkApiView,
  type QuickLinkIssueData,
  type RevokeLinkData,
  type ShadowrocketExportData,
} from '@proxyhub/contracts';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth/index.ts';
import type { ServerConfig } from '../src/config.ts';
import {
  collectEligibleNodesFromBatch,
  reconcileShadowrocketLinksWithEligibility,
  revokeShadowrocketLinksForNodes,
} from '../src/links/index.ts';
import type { ProxyHubStorage, RawNode } from '../src/storage/index.ts';
import { T0, T1, T2, T3, T4, T5 } from './storage-test-helpers.ts';
import {
  BASE_URL,
  createSourceWithNodes,
  decodeBase64Text,
  makeRawNode,
  publishRegions,
} from './links-test-helpers.ts';

const ADMIN_PASSWORD = 'ph21-admin-password';
const CLASH_TEMPLATE =
  '﻿mixed-port: 7890\r\nproxy-providers:\r\n  main:\r\n    type: http\r\n    url: "https://old.example.invalid/clash/main.yaml?token=old-secret"\r\n    interval: 3600\r\n';
const CLASH_OLD_URL = 'https://old.example.invalid/clash/main.yaml?token=old-secret';
const QX_TEMPLATE =
  '[server_remote]\nhttps://old.example.invalid/qx/single?token=old-qx-secret, tag=主力线路, update-interval=86400, enabled=true\n[policy]\nstatic = PROXY, resource-tag-regex=^主力线路$\n';
const QX_OLD_URL = 'https://old.example.invalid/qx/single?token=old-qx-secret';

let passwordHashPromise: Promise<string> | null = null;
function adminPasswordHash(): Promise<string> {
  if (passwordHashPromise === null) passwordHashPromise = hashPassword(ADMIN_PASSWORD);
  return passwordHashPromise;
}

interface Context {
  root: string;
  app: FastifyInstance;
  cookie: string;
  headers: Record<string, string>;
  dispose(): Promise<void>;
}

async function createContext(
  options: { initialize?: boolean; baseUrl?: string | null } = {},
): Promise<Context> {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-links-management-http-'));
  const dataDir = path.join(root, 'data');
  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    webDir: path.join(root, 'web'),
    ...(options.baseUrl === null
      ? {}
      : { publicBaseUrl: options.baseUrl ?? BASE_URL }),
  };
  const app = await buildApp({ config });
  if (options.initialize !== false) {
    app.storage.auth.setAdminCredential({
      passwordHash: await adminPasswordHash(),
      updatedAt: T0,
    });
  }
  const writeHeaders: Record<string, string> =
    options.baseUrl === null
      ? { host: 'proxyhub.local:8787', origin: 'http://proxyhub.local:8787' }
      : { origin: options.baseUrl ?? BASE_URL };
  let cookie = '';
  let headers: Record<string, string> = {};
  if (options.initialize !== false) {
    const login = await app.inject({
      method: 'POST',
      url: ROUTES.sessions,
      headers: { ...writeHeaders, 'content-type': 'application/json' },
      payload: { password: ADMIN_PASSWORD, remember: false },
    });
    assert.equal(login.statusCode, 200, login.body);
    const setCookie = login.headers['set-cookie'];
    const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    assert.ok(raw, '登录响应应包含 Set-Cookie');
    cookie = raw.split(';')[0] ?? '';
    headers = { ...writeHeaders, cookie, 'content-type': 'application/json' };
  }
  return {
    root,
    app,
    cookie,
    headers,
    async dispose() {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function seedFixture(storage: ProxyHubStorage): void {
  createSourceWithNodes(storage, 'src-jp', '日本线路', [
    makeRawNode('jp-1', '东京 01'),
    makeRawNode('jp-2', '东京 02'),
    makeRawNode('jp-3', '东京 03', { protocol: 'trojan' }),
    makeRawNode('jp-4', '东京 04'),
    makeRawNode('jp-plugin', '插件节点', {
      extra: {
        plugin: 'v2ray-plugin',
        'plugin-opts': { mode: 'websocket', tls: true },
      },
    }),
  ]);
  createSourceWithNodes(storage, 'src-us', '美国线路', [
    makeRawNode('us-1', '洛杉矶 01'),
    makeRawNode('us-2', '洛杉矶 02'),
  ]);
  publishRegions(storage, 'batch-1', [
    {
      regionCode: 'jp',
      nodes: [
        { sourceId: 'src-jp', nodeKey: 'jp-1', name: '东京 01', latencyMs: 20 },
        { sourceId: 'src-jp', nodeKey: 'jp-2', name: '东京 02', latencyMs: 30 },
        { sourceId: 'src-jp', nodeKey: 'jp-3', name: '东京 03', latencyMs: 40 },
        { sourceId: 'src-jp', nodeKey: 'jp-4', name: '东京 04', latencyMs: 50 },
        { sourceId: 'src-jp', nodeKey: 'jp-plugin', name: '插件节点', latencyMs: 60 },
      ],
    },
    {
      regionCode: 'us',
      nodes: [
        { sourceId: 'src-us', nodeKey: 'us-1', name: '洛杉矶 01', latencyMs: 80 },
        { sourceId: 'src-us', nodeKey: 'us-2', name: '洛杉矶 02', latencyMs: 90 },
      ],
    },
  ]);
}

function seedTemplates(app: FastifyInstance): void {
  app.storage.templates.createTemplateVersion({
    id: 'tpl-clash',
    client: 'clash',
    filename: 'base.yaml',
    content: CLASH_TEMPLATE,
    createdAt: T0,
  });
  app.storage.templates.createTemplateVersion({
    id: 'tpl-qx',
    client: 'qx',
    filename: 'base.conf',
    content: QX_TEMPLATE,
    createdAt: T0,
  });
}

function byteSpanReplacements(text: string, url: string) {
  const buffer = Buffer.from(text, 'utf8');
  const start = buffer.indexOf(Buffer.from(url, 'utf8'));
  assert.ok(start >= 0);
  return { target: 'main', byteSpan: { start, length: Buffer.byteLength(url, 'utf8') } };
}

function requestPath(url: string): string {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

function expectNoStore(response: { headers: Record<string, unknown> }): void {
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['pragma'], 'no-cache');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
}

async function postQuick(
  context: Context,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) {
  return context.app.inject({
    method: 'POST',
    url: ROUTES.linksQuick,
    headers: { ...context.headers, ...extraHeaders },
    payload: body as object,
  });
}

async function issueQuick(
  context: Context,
  body: { client: 'clash' | 'qx'; regionLimit?: number },
): Promise<QuickLinkIssueData> {
  const response = await postQuick(context, body);
  assert.equal(response.statusCode, 200, response.body);
  const parsed = response.json() as ApiSuccess<QuickLinkIssueData>;
  return parsed.data;
}

async function issueShadowrocket(
  context: Context,
  body: { sourceId: string; nodeKey: string },
  extraHeaders: Record<string, string> = {},
): Promise<ShadowrocketExportData> {
  const response = await context.app.inject({
    method: 'POST',
    url: ROUTES.linksShadowrocket,
    headers: { ...context.headers, ...extraHeaders },
    payload: body,
  });
  assert.equal(response.statusCode, 200, response.body);
  const parsed = response.json() as ApiSuccess<ShadowrocketExportData>;
  return parsed.data;
}

async function listLinks(
  context: Context,
  query = '',
): Promise<IssuedLinkApiView[]> {
  const response = await context.app.inject({
    method: 'GET',
    url: `${ROUTES.links}${query}`,
    headers: { cookie: context.cookie },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers['cache-control'], 'no-store');
  return (response.json() as ApiSuccess<IssuedLinkApiView[]>).data;
}

async function revokeLink(
  context: Context,
  linkId: string,
): Promise<RevokeLinkData> {
  const response = await context.app.inject({
    method: 'POST',
    url: `${ROUTES.links}/${linkId}/revoke`,
    headers: context.headers,
    payload: {},
  });
  assert.equal(response.statusCode, 200, response.body);
  return (response.json() as ApiSuccess<RevokeLinkData>).data;
}

async function fetchSubscription(context: Context, url: string) {
  return context.app.inject({ method: 'GET', url: requestPath(url) });
}

test('管理端分发接口受管理员会话与来源校验保护，错误使用统一信封', async () => {
  const uninitialized = await createContext({ initialize: false });
  try {
    const quick = await uninitialized.app.inject({
      method: 'POST',
      url: ROUTES.linksQuick,
      headers: { origin: BASE_URL, 'content-type': 'application/json' },
      payload: { client: 'clash' },
    });
    assert.equal(quick.statusCode, 401);
    assert.equal(quick.headers['cache-control'], 'no-store');
    const failure = quick.json() as ApiFailure;
    assert.equal(failure.error.code, 'UNAUTHORIZED');
    assert.equal((failure.error.details as { reason?: string } | undefined)?.reason, 'uninitialized');

    const list = await uninitialized.app.inject({ method: 'GET', url: ROUTES.links });
    assert.equal(list.statusCode, 401);
    assert.equal((list.json() as ApiFailure).error.code, 'UNAUTHORIZED');
    assert.equal(
      (await uninitialized.app.inject({ method: 'GET', url: ROUTES.linksQuick })).statusCode,
      404,
    );
  } finally {
    await uninitialized.dispose();
  }

  const context = await createContext();
  try {
    const { app } = context;
    seedFixture(app.storage);
    const requestId = randomUUID();

    // 缺少 Origin / 跨站 Origin 的写请求被拒绝，且不产生链接。
    const noOrigin = await app.inject({
      method: 'POST',
      url: ROUTES.linksQuick,
      headers: { cookie: context.cookie, 'content-type': 'application/json' },
      payload: { client: 'clash' },
    });
    assert.equal(noOrigin.statusCode, 403);
    assert.equal((noOrigin.json() as ApiFailure).error.code, 'CSRF_REJECTED');
    const crossSite = await app.inject({
      method: 'POST',
      url: ROUTES.linksQuick,
      headers: {
        cookie: context.cookie,
        origin: 'https://evil.example.com',
        'content-type': 'application/json',
      },
      payload: { client: 'clash' },
    });
    assert.equal(crossSite.statusCode, 403);
    assert.equal((crossSite.json() as ApiFailure).error.code, 'CSRF_REJECTED');
    assert.equal((await listLinks(context)).length, 0);

    // 未携带有效请求标识头以外的参数错误返回统一信封。
    const invalidClient = await postQuick(context, { client: 'shadowrocket' });
    assert.equal(invalidClient.statusCode, 400);
    const invalidClientBody = invalidClient.json() as ApiFailure;
    assert.equal(invalidClientBody.error.code, 'INVALID_REQUEST');
    assert.equal(invalidClientBody.requestId, invalidClient.headers['x-request-id']);

    const invalidLimit = await postQuick(context, { client: 'clash', regionLimit: 0 });
    assert.equal(invalidLimit.statusCode, 400);
    assert.equal((invalidLimit.json() as ApiFailure).error.code, 'INVALID_LIMIT');
    const fractionalLimit = await postQuick(context, { client: 'clash', regionLimit: 1.5 });
    assert.equal(fractionalLimit.statusCode, 400);
    assert.equal((fractionalLimit.json() as ApiFailure).error.code, 'INVALID_LIMIT');

    const invalidShadowrocket = await app.inject({
      method: 'POST',
      url: ROUTES.linksShadowrocket,
      headers: context.headers,
      payload: { sourceId: 'src-jp' },
    });
    assert.equal(invalidShadowrocket.statusCode, 400);
    assert.equal((invalidShadowrocket.json() as ApiFailure).error.code, 'INVALID_REQUEST');

    const unknownRevoke = await app.inject({
      method: 'POST',
      url: `${ROUTES.links}/${randomUUID()}/revoke`,
      headers: context.headers,
      payload: {},
    });
    assert.equal(unknownRevoke.statusCode, 404);
    assert.equal((unknownRevoke.json() as ApiFailure).error.code, 'NOT_FOUND');

    // 请求标识头无效仍按全局约定返回 INVALID_REQUEST_ID。
    const badRequestId = await postQuick(context, { client: 'clash' }, {
      'idempotency-key': 'not-a-uuid',
    });
    assert.equal(badRequestId.statusCode, 400);
    assert.equal((badRequestId.json() as ApiFailure).error.code, 'INVALID_REQUEST_ID');

    // 订阅令牌不能作为管理会话访问管理接口。
    const quick = await issueQuick(context, { client: 'clash', regionLimit: 1 });
    const token = new URL(quick.url).pathname.split('/').pop() ?? '';
    const tokenAccess = await app.inject({
      method: 'GET',
      url: `${ROUTES.links}?token=${token}`,
      headers: { cookie: `proxyhub_session=${token}`, authorization: `Bearer ${token}` },
    });
    assert.equal(tokenAccess.statusCode, 401);
    assert.equal(tokenAccess.body.includes(token), false);
    assert.equal(tokenAccess.headers['set-cookie'], undefined);

    // 未配置 HTTPS 基址时签发返回 BASE_URL_REQUIRED，只读列表仍可用。
    const noBase = await createContext({ baseUrl: null });
    try {
      seedFixture(noBase.app.storage);
      const quickFailure = await noBase.app.inject({
        method: 'POST',
        url: ROUTES.linksQuick,
        headers: noBase.headers,
        payload: { client: 'clash', regionLimit: 1 },
      });
      assert.equal(quickFailure.statusCode, 503);
      assert.equal((quickFailure.json() as ApiFailure).error.code, 'BASE_URL_REQUIRED');
      const rocketFailure = await noBase.app.inject({
        method: 'POST',
        url: ROUTES.linksShadowrocket,
        headers: noBase.headers,
        payload: { sourceId: 'src-jp', nodeKey: 'jp-1' },
      });
      assert.equal(rocketFailure.statusCode, 503);
      assert.equal((rocketFailure.json() as ApiFailure).error.code, 'BASE_URL_REQUIRED');
      const list = await noBase.app.inject({
        method: 'GET',
        url: ROUTES.links,
        headers: { cookie: noBase.cookie },
      });
      assert.equal(list.statusCode, 200);
      assert.deepEqual((list.json() as ApiSuccess<IssuedLinkApiView[]>).data, []);
    } finally {
      await noBase.dispose();
    }
    assert.equal(requestId.length > 0, true);
  } finally {
    await context.dispose();
  }
});

test('快捷地址 1→5→1 复用、Clash/QX 按绑定上限覆盖全部地区且不触发重新检测', async () => {
  const context = await createContext();
  try {
    const { app } = context;
    seedFixture(app.storage);
    app.storage.preferences.setHomeRegionLimit({ regionLimit: 1, updatedAt: T0 });
    const tasksBefore = app.storage.tasks.listTasks().length;
    const distributionBefore = JSON.stringify(app.storage.publishing.getDistribution());

    const clashOne = await issueQuick(context, { client: 'clash' });
    assert.equal(clashOne.reused, false);
    assert.equal(clashOne.replayed, false);
    assert.equal(clashOne.link.kind, 'quick_provider');
    assert.equal(clashOne.link.client, 'clash');
    assert.equal(clashOne.link.regionLimit, 1);
    assert.equal(clashOne.link.status, 'valid');
    assert.equal(clashOne.link.valid, true);
    assert.equal(isShortId(clashOne.link.shortId), true);
    assert.equal(clashOne.url, clashOne.link.url);
    assert.equal(clashOne.url.startsWith(`${BASE_URL}/sub/clash/`), true);
    assert.equal('token' in clashOne.link, false);

    const oneResponse = await fetchSubscription(context, clashOne.url);
    assert.equal(oneResponse.statusCode, 200);
    expectNoStore(oneResponse);
    assert.equal(oneResponse.headers['content-type'], 'text/yaml; charset=utf-8');
    assert.equal(oneResponse.body.includes('东京 01'), true);
    assert.equal(oneResponse.body.includes('洛杉矶 01'), true);
    assert.equal(oneResponse.body.includes('东京 02'), false);
    assert.equal(oneResponse.body.includes('洛杉矶 02'), false);

    // 重复复制复用有效地址。
    const clashOneAgain = await issueQuick(context, { client: 'clash' });
    assert.equal(clashOneAgain.reused, true);
    assert.equal(clashOneAgain.link.id, clashOne.link.id);
    assert.equal(clashOneAgain.url, clashOne.url);
    assert.equal(clashOneAgain.link.shortId, clashOne.link.shortId);

    // 首页上限改为 5：得到新地址，每个地区取前 5 个（全部地区均覆盖）。
    app.storage.preferences.setHomeRegionLimit({ regionLimit: 5, updatedAt: T1 });
    const clashFive = await issueQuick(context, { client: 'clash' });
    assert.equal(clashFive.reused, false);
    assert.notEqual(clashFive.link.id, clashOne.link.id);
    assert.equal(clashFive.link.regionLimit, 5);
    const fiveResponse = await fetchSubscription(context, clashFive.url);
    assert.equal(fiveResponse.statusCode, 200);
    for (const name of ['东京 01', '东京 02', '东京 03', '东京 04', '插件节点', '洛杉矶 01', '洛杉矶 02']) {
      assert.equal(fiveResponse.body.includes(name), true, name);
    }
    assert.equal(fiveResponse.body.split('\n  - name:').length - 1, 7);

    // 改回 1：再次得到最初的地址。
    app.storage.preferences.setHomeRegionLimit({ regionLimit: 1, updatedAt: T2 });
    const clashBack = await issueQuick(context, { client: 'clash' });
    assert.equal(clashBack.reused, true);
    assert.equal(clashBack.link.id, clashOne.link.id);
    assert.equal(clashBack.url, clashOne.url);
    assert.equal(clashBack.link.regionLimit, 1);

    // QX Server Remote 独立签发、按绑定上限返回全部地区节点行。
    const qxTwo = await issueQuick(context, { client: 'qx', regionLimit: 2 });
    assert.equal(qxTwo.link.kind, 'quick_server_remote');
    assert.equal(qxTwo.link.client, 'qx');
    assert.equal(qxTwo.url.startsWith(`${BASE_URL}/sub/qx/`), true);
    assert.notEqual(qxTwo.url, clashOne.url);
    const qxResponse = await fetchSubscription(context, qxTwo.url);
    assert.equal(qxResponse.statusCode, 200);
    expectNoStore(qxResponse);
    assert.equal(qxResponse.headers['content-type'], 'text/plain; charset=utf-8');
    const qxLines = qxResponse.body.trim().split('\n');
    assert.equal(qxLines.length, 4);
    assert.equal(qxLines.some((line) => line.includes('tag=东京 02')), true);
    assert.equal(qxLines.some((line) => line.includes('tag=东京 03')), false);
    assert.equal(qxLines.some((line) => line.includes('tag=洛杉矶 02')), true);
    const qxAgain = await issueQuick(context, { client: 'qx', regionLimit: 2 });
    assert.equal(qxAgain.reused, true);
    assert.equal(qxAgain.link.id, qxTwo.link.id);

    // 查询参数不能改变上限或客户端。
    const tampered = await fetchSubscription(
      context,
      `${qxTwo.url}?limit=10&regionLimit=10&client=clash`,
    );
    assert.equal(tampered.statusCode, 200);
    assert.equal(tampered.body, qxResponse.body);

    // 幂等请求标识：相同内容重放同一地址；不同内容 409。
    const idemKey = randomUUID();
    const idemBody = { client: 'clash', regionLimit: 3 };
    const idemResponse = await postQuick(context, idemBody, { 'idempotency-key': idemKey });
    assert.equal(idemResponse.statusCode, 200);
    const idemData = (idemResponse.json() as ApiSuccess<QuickLinkIssueData>).data;
    assert.equal(idemData.link.regionLimit, 3);
    const replayResponse = await postQuick(context, idemBody, { 'idempotency-key': idemKey });
    assert.equal(replayResponse.statusCode, 200);
    const replayData = (replayResponse.json() as ApiSuccess<QuickLinkIssueData>).data;
    assert.equal(replayData.replayed, true);
    assert.equal(replayData.link.id, idemData.link.id);
    assert.equal(replayData.url, idemData.url);
    const conflictResponse = await postQuick(
      context,
      { client: 'clash', regionLimit: 10 },
      { 'idempotency-key': idemKey },
    );
    assert.equal(conflictResponse.statusCode, 409);
    assert.equal((conflictResponse.json() as ApiFailure).error.code, 'REQUEST_ID_CONFLICT');

    // 撤销后旧地址失效；相同请求标识迟到重试返回原撤销记录且不重建；新请求生成新地址。
    const revoked = await revokeLink(context, idemData.link.id);
    assert.equal(revoked.link.status, 'revoked');
    assert.equal(revoked.alreadyRevoked, false);
    assert.deepEqual(revoked.revokedLinkIds, [idemData.link.id]);
    const lateReplay = await postQuick(context, idemBody, { 'idempotency-key': idemKey });
    assert.equal(lateReplay.statusCode, 200);
    const lateData = (lateReplay.json() as ApiSuccess<QuickLinkIssueData>).data;
    assert.equal(lateData.replayed, true);
    assert.equal(lateData.link.id, idemData.link.id);
    assert.equal(lateData.link.status, 'revoked');
    assert.equal((await fetchSubscription(context, idemData.url)).statusCode, 404);
    const fresh = await issueQuick(context, { client: 'clash', regionLimit: 3 });
    assert.equal(fresh.reused, false);
    assert.notEqual(fresh.link.id, idemData.link.id);
    assert.notEqual(fresh.url, idemData.url);
    assert.equal((await fetchSubscription(context, fresh.url)).statusCode, 200);
    assert.equal((await fetchSubscription(context, idemData.url)).statusCode, 404);

    // 读取与复制都不触发重新检测：任务与发布批次保持不变。
    assert.equal(app.storage.tasks.listTasks().length, tasksBefore);
    assert.equal(JSON.stringify(app.storage.publishing.getDistribution()), distributionBefore);
  } finally {
    await context.dispose();
  }
});

test('小火箭单节点订阅与二维码：首页 5→1 后第 3 名仍可管理，撤销永久失效且不兼容禁用', async () => {
  const context = await createContext();
  try {
    const { app } = context;
    seedFixture(app.storage);
    app.storage.preferences.setHomeRegionLimit({ regionLimit: 5, updatedAt: T0 });

    const issued = await issueShadowrocket(context, { sourceId: 'src-jp', nodeKey: 'jp-3' });
    assert.equal(issued.link.kind, 'shadowrocket_node');
    assert.equal(issued.link.client, 'shadowrocket');
    assert.equal(issued.link.regionLimit, null);
    assert.equal(issued.link.sourceId, 'src-jp');
    assert.equal(issued.link.sourceName, '日本线路');
    assert.equal(issued.link.nodeKey, 'jp-3');
    assert.equal(issued.link.nodeName, '东京 03');
    assert.equal(issued.link.status, 'valid');
    assert.equal(issued.link.valid, true);
    assert.equal(isShortId(issued.link.shortId), true);
    assert.equal(issued.link.node?.rank, 3);
    assert.equal(issued.link.node?.regionCode, 'jp');
    assert.equal(issued.url.startsWith(`${BASE_URL}/sub/rocket/`), true);
    assert.equal(issued.reused, false);
    assert.equal(issued.qrAvailable, true);
    assert.equal(issued.qrUnavailableReason, null);
    assert.ok(issued.qrPayload);
    assert.equal(issued.qrPayload.startsWith('trojan://'), true);
    assert.equal(issued.qrPayload.includes('jp-3.example.com'), true);
    assert.equal(issued.qrPayload.includes(new URL(issued.url).pathname.split('/').pop() ?? ''), false);
    assert.equal(issued.qrPayload.includes('/sub/'), false);

    const rocketResponse = await fetchSubscription(context, issued.url);
    assert.equal(rocketResponse.statusCode, 200);
    expectNoStore(rocketResponse);
    assert.equal(rocketResponse.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(decodeBase64Text(rocketResponse.body).trim(), issued.qrPayload);

    // 重复生成复用同一地址与短编号。
    const again = await issueShadowrocket(context, { sourceId: 'src-jp', nodeKey: 'jp-3' });
    assert.equal(again.reused, true);
    assert.equal(again.link.id, issued.link.id);
    assert.equal(again.url, issued.url);
    assert.equal(again.link.shortId, issued.link.shortId);
    assert.equal(again.qrPayload, issued.qrPayload);

    // 首页上限从 5 改为 1：第 3 名仍有效、仍可在管理链接中查看和读取。
    app.storage.preferences.setHomeRegionLimit({ regionLimit: 1, updatedAt: T1 });
    const listedAtOne = await listLinks(context, '?kind=shadowrocket_node');
    assert.equal(listedAtOne.length, 1);
    assert.equal(listedAtOne[0]?.id, issued.link.id);
    assert.equal(listedAtOne[0]?.shortId, issued.link.shortId);
    assert.equal(listedAtOne[0]?.status, 'valid');
    assert.equal(listedAtOne[0]?.node?.rank, 3);
    assert.equal(listedAtOne[0]?.nodeName, '东京 03');
    assert.equal((await fetchSubscription(context, issued.url)).statusCode, 200);

    // 按记录标识撤销：旧地址永久失效，列表不可见但历史可查；改回 5 也不复活。
    const revoked = await revokeLink(context, issued.link.id);
    assert.equal(revoked.link.status, 'revoked');
    assert.equal(revoked.link.valid, false);
    assert.equal(revoked.link.revokedAt !== null, true);
    assert.equal(revoked.link.shortId, issued.link.shortId);
    assert.deepEqual(revoked.revokedLinkIds, [issued.link.id]);
    assert.equal(revoked.alreadyRevoked, false);
    const revokedSubscription = await fetchSubscription(context, issued.url);
    assert.equal(revokedSubscription.statusCode, 404);
    expectNoStore(revokedSubscription);
    assert.equal((revokedSubscription.json() as ApiFailure).error.code, 'NOT_FOUND');
    assert.equal(revokedSubscription.body.includes(issued.link.shortId), false);
    assert.equal((await listLinks(context, '?kind=shadowrocket_node')).length, 0);
    const history = await listLinks(context, '?kind=shadowrocket_node&includeRevoked=true');
    assert.equal(history.length, 1);
    assert.equal(history[0]?.id, issued.link.id);
    assert.equal(history[0]?.status, 'revoked');
    assert.equal(history[0]?.valid, false);
    const repeatRevoke = await revokeLink(context, issued.link.id);
    assert.equal(repeatRevoke.alreadyRevoked, true);
    assert.deepEqual(repeatRevoke.revokedLinkIds, []);
    assert.equal(repeatRevoke.link.revokedAt, revoked.link.revokedAt);
    app.storage.preferences.setHomeRegionLimit({ regionLimit: 5, updatedAt: T2 });
    assert.equal((await fetchSubscription(context, issued.url)).statusCode, 404);
    assert.equal((await listLinks(context, '?kind=shadowrocket_node')).length, 0);

    // 撤销后再次签发必须生成新地址，旧地址不复活。
    const regenerated = await issueShadowrocket(context, { sourceId: 'src-jp', nodeKey: 'jp-3' });
    assert.equal(regenerated.reused, false);
    assert.notEqual(regenerated.link.id, issued.link.id);
    assert.notEqual(regenerated.url, issued.url);
    assert.notEqual(regenerated.link.shortId, issued.link.shortId);
    assert.equal((await fetchSubscription(context, issued.url)).statusCode, 404);
    assert.equal((await fetchSubscription(context, regenerated.url)).statusCode, 200);

    // 小火箭不兼容节点禁用签发，不生成链接，并返回禁用原因。
    const unsupported = await app.inject({
      method: 'POST',
      url: ROUTES.linksShadowrocket,
      headers: context.headers,
      payload: { sourceId: 'src-jp', nodeKey: 'jp-plugin' },
    });
    assert.equal(unsupported.statusCode, 409);
    const unsupportedBody = unsupported.json() as ApiFailure;
    assert.equal(unsupportedBody.error.code, 'SHADOWROCKET_UNSUPPORTED');
    assert.equal(
      (unsupportedBody.error.details as { disabledReason?: { code?: string } } | undefined)
        ?.disabledReason?.code,
      'parameter_unsupported',
    );
    const allLinks = await listLinks(context, '?includeRevoked=true');
    assert.equal(allLinks.some((item) => item.nodeKey === 'jp-plugin'), false);

    // 不在排名中或不存在的来源/节点不可发放链接。
    const notEligible = await app.inject({
      method: 'POST',
      url: ROUTES.linksShadowrocket,
      headers: context.headers,
      payload: { sourceId: 'src-jp', nodeKey: 'missing-node' },
    });
    assert.equal(notEligible.statusCode, 409);
    assert.equal((notEligible.json() as ApiFailure).error.code, 'NODE_NOT_ELIGIBLE');
    const missingSource = await app.inject({
      method: 'POST',
      url: ROUTES.linksShadowrocket,
      headers: context.headers,
      payload: { sourceId: 'src-missing', nodeKey: 'jp-1' },
    });
    assert.equal(missingSource.statusCode, 404);
    assert.equal((missingSource.json() as ApiFailure).error.code, 'NOT_FOUND');
  } finally {
    await context.dispose();
  }
});

test('小火箭失去资格或连接身份变化后旧地址永久失效，A→B→A 需重新生成', async () => {
  const context = await createContext();
  try {
    const { app } = context;
    const storage = app.storage;
    seedFixture(storage);

    // 失去资格：新发布批次不再包含 jp-4，同一事务撤销其单节点链接。
    const jp4 = await issueShadowrocket(context, { sourceId: 'src-jp', nodeKey: 'jp-4' });
    const jp2 = await issueShadowrocket(context, { sourceId: 'src-jp', nodeKey: 'jp-2' });
    const batch2 = publishRegions(storage, 'batch-2', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-jp', nodeKey: 'jp-1', name: '东京 01', latencyMs: 20 },
          { sourceId: 'src-jp', nodeKey: 'jp-2', name: '东京 02', latencyMs: 30 },
          { sourceId: 'src-jp', nodeKey: 'jp-3', name: '东京 03', latencyMs: 40 },
        ],
      },
    ]);
    storage.transaction((tx) => {
      reconcileShadowrocketLinksWithEligibility(tx, {
        eligibleNodes: collectEligibleNodesFromBatch(batch2.batch),
        reason: 'eligibility_changed',
        revokedAt: T2,
      });
    });
    assert.equal((await fetchSubscription(context, jp4.url)).statusCode, 404);
    const validAfterDrop = await listLinks(context, '?kind=shadowrocket_node');
    assert.equal(validAfterDrop.some((item) => item.id === jp4.link.id), false);
    assert.equal(validAfterDrop.some((item) => item.id === jp2.link.id), true);
    const jp4History = await listLinks(context, '?kind=shadowrocket_node&includeRevoked=true');
    assert.equal(jp4History.find((item) => item.id === jp4.link.id)?.status, 'revoked');

    // 再次入选（A→B→A）：旧地址不恢复，必须重新生成。
    publishRegions(storage, 'batch-3', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-jp', nodeKey: 'jp-4', name: '东京 04', latencyMs: 50 },
        ],
      },
    ]);
    assert.equal((await fetchSubscription(context, jp4.url)).statusCode, 404);
    const jp4New = await issueShadowrocket(context, { sourceId: 'src-jp', nodeKey: 'jp-4' });
    assert.equal(jp4New.reused, false);
    assert.notEqual(jp4New.link.id, jp4.link.id);
    assert.notEqual(jp4New.url, jp4.url);
    assert.equal((await fetchSubscription(context, jp4.url)).statusCode, 404);
    assert.equal((await fetchSubscription(context, jp4New.url)).statusCode, 200);

    // 连接参数变化视为新节点：旧 nodeKey 的链接撤销，旧节点不再可签发。
    const nextNodes: RawNode[] = [
      makeRawNode('jp-1', '东京 01'),
      makeRawNode('jp-2-v2', '东京 02 新参数', { server: 'jp-2-new.example.com', port: 8443 }),
      makeRawNode('jp-3', '东京 03', { protocol: 'trojan' }),
      makeRawNode('jp-4', '东京 04'),
    ];
    storage.transaction((tx) => {
      tx.sources.replaceSourceList({
        sourceId: 'src-jp',
        expectedListVersion: 1,
        fetchedAt: T5,
        storedAt: T5,
        nodes: nextNodes,
      });
      revokeShadowrocketLinksForNodes(tx, {
        nodes: [{ sourceId: 'src-jp', nodeKey: 'jp-2' }],
        reason: 'source_changed',
        revokedAt: T5,
      });
    });
    publishRegions(storage, 'batch-4', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-jp', listVersion: 2, nodeKey: 'jp-1', name: '东京 01', latencyMs: 20 },
          {
            sourceId: 'src-jp',
            listVersion: 2,
            nodeKey: 'jp-2-v2',
            name: '东京 02 新参数',
            latencyMs: 35,
          },
        ],
      },
    ]);
    assert.equal((await fetchSubscription(context, jp2.url)).statusCode, 404);
    const jp2History = await listLinks(context, '?includeRevoked=true&sourceId=src-jp');
    assert.equal(jp2History.find((item) => item.id === jp2.link.id)?.status, 'revoked');
    const oldNode = await app.inject({
      method: 'POST',
      url: ROUTES.linksShadowrocket,
      headers: context.headers,
      payload: { sourceId: 'src-jp', nodeKey: 'jp-2' },
    });
    assert.equal(oldNode.statusCode, 409);
    assert.equal((oldNode.json() as ApiFailure).error.code, 'NODE_NOT_ELIGIBLE');
    const newNode = await issueShadowrocket(context, { sourceId: 'src-jp', nodeKey: 'jp-2-v2' });
    assert.notEqual(newNode.link.id, jp2.link.id);
    assert.notEqual(newNode.url, jp2.url);
    assert.equal((await fetchSubscription(context, newNode.url)).statusCode, 200);
    assert.equal(
      decodeBase64Text((await fetchSubscription(context, newNode.url)).body).includes(
        'jp-2-new.example.com',
      ),
      true,
    );
  } finally {
    await context.dispose();
  }
});

test('专属节点地址独立读取、列表核实资格、跨资源拒绝、撤销可见性、暂停与空结果', async () => {
  const context = await createContext();
  try {
    const { app } = context;
    const storage = app.storage;
    seedFixture(storage);
    seedTemplates(app);
    storage.preferences.setHomeRegionLimit({ regionLimit: 5, updatedAt: T0 });

    const service = app.linkService;
    const clashOne = service.createConfigSubscriptionWithLinks({
      name: '每地区 1 个',
      client: 'clash',
      templateVersionId: 'tpl-clash',
      replacements: byteSpanReplacements(CLASH_TEMPLATE, CLASH_OLD_URL),
      regionLimit: 1,
      createdAt: T0,
    });
    const clashFive = service.createConfigSubscriptionWithLinks({
      name: '每地区 5 个',
      client: 'clash',
      templateVersionId: 'tpl-clash',
      replacements: byteSpanReplacements(CLASH_TEMPLATE, CLASH_OLD_URL),
      regionLimit: 5,
      createdAt: T1,
    });
    const qxTwo = service.createConfigSubscriptionWithLinks({
      name: 'QX 每地区 2 个',
      client: 'qx',
      templateVersionId: 'tpl-qx',
      replacements: byteSpanReplacements(QX_TEMPLATE, QX_OLD_URL),
      regionLimit: 2,
      createdAt: T2,
    });
    assert.equal(new Set([
      clashOne.config.shortId,
      clashOne.subscriptionLink.shortId,
      clashOne.providerLink.shortId,
      clashFive.config.shortId,
      clashFive.subscriptionLink.shortId,
      clashFive.providerLink.shortId,
      qxTwo.config.shortId,
      qxTwo.subscriptionLink.shortId,
      qxTwo.providerLink.shortId,
    ]).size, 9);

    // 完整配置逐字节只替换目标地址，引用各自专属节点地址；专属地址可独立读取并按上限返回。
    const fullOne = await fetchSubscription(context, clashOne.subscriptionUrl);
    assert.equal(fullOne.statusCode, 200);
    expectNoStore(fullOne);
    assert.equal(fullOne.rawPayload[0], 0xef);
    assert.equal(fullOne.body.includes(clashOne.providerUrl), true);
    assert.equal(fullOne.body.includes(clashFive.providerUrl), false);
    assert.equal(fullOne.body.includes('old.example.invalid'), false);
    const fullFive = await fetchSubscription(context, clashFive.subscriptionUrl);
    assert.equal(fullFive.body.includes(clashFive.providerUrl), true);
    assert.equal(fullFive.body.includes(clashOne.providerUrl), false);

    const providerOne = await fetchSubscription(context, clashOne.providerUrl);
    assert.equal(providerOne.statusCode, 200);
    expectNoStore(providerOne);
    assert.equal(providerOne.body.includes('东京 01'), true);
    assert.equal(providerOne.body.includes('洛杉矶 01'), true);
    assert.equal(providerOne.body.includes('东京 02'), false);
    assert.equal(providerOne.body.includes('洛杉矶 02'), false);
    assert.equal(providerOne.body.includes('插件节点'), false);

    const providerFive = await fetchSubscription(context, clashFive.providerUrl);
    assert.equal(providerFive.statusCode, 200);
    assert.equal(providerFive.body.split('\n  - name:').length - 1, 7);
    assert.equal(providerFive.body.includes('插件节点'), true);

    const qxProvider = await fetchSubscription(context, qxTwo.providerUrl);
    assert.equal(qxProvider.statusCode, 200);
    assert.equal(qxProvider.body.trim().split('\n').length, 4);
    const qxFull = await fetchSubscription(context, qxTwo.subscriptionUrl);
    assert.equal(qxFull.statusCode, 200);
    assert.equal(qxFull.body.includes(qxTwo.providerUrl), true);

    // 快捷与小火箭链接一起纳入批量列表。
    const quick = await issueQuick(context, { client: 'clash', regionLimit: 5 });
    const rocket = await issueShadowrocket(context, { sourceId: 'src-jp', nodeKey: 'jp-4' });

    const validLinks = await listLinks(context);
    assert.equal(validLinks.length, 8);
    assert.equal(new Set(validLinks.map((item) => item.shortId)).size, validLinks.length);
    const shortIds = validLinks.map((item) => item.shortId);
    assert.equal(new Set(shortIds).size, shortIds.length);
    for (const view of validLinks) {
      assert.equal(isShortId(view.shortId), true);
      assert.equal(view.valid, true);
      assert.equal(view.status, 'valid');
      assert.equal('token' in view, false);
      assert.equal(view.url !== null, true);
    }
    const providerView = validLinks.find((item) => item.id === clashOne.providerLink.id);
    assert.equal(providerView?.kind, 'config_provider');
    assert.equal(providerView?.config?.name, '每地区 1 个');
    assert.equal(providerView?.config?.regionLimit, 1);
    assert.equal(providerView?.url, clashOne.providerUrl);
    assert.equal(providerView?.configSubscriptionId, clashOne.config.id);
    const configView = validLinks.find((item) => item.id === clashOne.subscriptionLink.id);
    assert.equal(configView?.kind, 'config_subscription');
    assert.equal(configView?.shortId, clashOne.subscriptionLink.shortId);

    // 列表筛选：按类型、客户端、配置与来源；不读取首页上限。
    assert.equal((await listLinks(context, '?kind=config_provider')).length, 3);
    assert.equal((await listLinks(context, '?client=qx')).length, 2);
    assert.equal(
      (await listLinks(context, `?configSubscriptionId=${clashOne.config.id}`)).length,
      2,
    );
    assert.equal(
      (await listLinks(context, '?sourceId=src-jp')).length,
      1,
    );
    storage.preferences.setHomeRegionLimit({ regionLimit: 1, updatedAt: T3 });
    assert.deepEqual(
      (await listLinks(context)).map((item) => item.id),
      validLinks.map((item) => item.id),
    );
    const listInvalidQuery = await app.inject({
      method: 'GET',
      url: `${ROUTES.links}?includeRevoked=maybe`,
      headers: { cookie: context.cookie },
    });
    assert.equal(listInvalidQuery.statusCode, 400);
    assert.equal((listInvalidQuery.json() as ApiFailure).error.code, 'INVALID_REQUEST');

    // 跨资源读取统一 404，不泄露令牌或资源是否存在；查询参数无法越权。
    const tokenOf = (url: string) => new URL(url).pathname.split('/').pop() ?? '';
    const pathToken = (path: string) => path.split('/').pop() ?? '';
    const crossChecks = [
      `/sub/config/${tokenOf(clashOne.providerUrl)}`,
      `/sub/provider/${tokenOf(clashOne.subscriptionUrl)}`,
      `/sub/clash/${tokenOf(clashOne.subscriptionUrl)}`,
      `/sub/qx/${tokenOf(clashOne.providerUrl)}`,
      `/sub/rocket/${tokenOf(quick.url)}`,
      `/sub/clash/${tokenOf(qxTwo.providerUrl)}`,
    ];
    for (const path of crossChecks) {
      const response = await app.inject({ method: 'GET', url: path });
      assert.equal(response.statusCode, 404, path);
      expectNoStore(response);
      assert.equal(response.body.includes(pathToken(path)), false);
      assert.equal(response.headers['set-cookie'], undefined);
    }

    // 短编号只用于区分同名记录，不能作为撤销凭据或查找键。
    const byShortId = await app.inject({
      method: 'POST',
      url: `${ROUTES.links}/${clashOne.subscriptionLink.shortId}/revoke`,
      headers: context.headers,
      payload: {},
    });
    assert.equal(byShortId.statusCode, 404);
    assert.equal((byShortId.json() as ApiFailure).error.code, 'NOT_FOUND');
    assert.equal((await fetchSubscription(context, clashOne.subscriptionUrl)).statusCode, 200);

    // 撤销完整配置链接：仅该配置的完整配置与专属节点地址失效，其他配置与快捷/小火箭不受影响。
    const revoked = await revokeLink(context, clashOne.subscriptionLink.id);
    assert.equal(revoked.link.kind, 'config_subscription');
    assert.equal(revoked.link.status, 'revoked');
    assert.equal(revoked.alreadyRevoked, false);
    assert.deepEqual(
      [...revoked.revokedLinkIds].sort(),
      [clashOne.subscriptionLink.id, clashOne.providerLink.id].sort(),
    );
    assert.equal((await fetchSubscription(context, clashOne.subscriptionUrl)).statusCode, 404);
    assert.equal((await fetchSubscription(context, clashOne.providerUrl)).statusCode, 404);
    assert.equal((await fetchSubscription(context, clashFive.subscriptionUrl)).statusCode, 200);
    assert.equal((await fetchSubscription(context, clashFive.providerUrl)).statusCode, 200);
    assert.equal((await fetchSubscription(context, qxTwo.subscriptionUrl)).statusCode, 200);
    assert.equal((await fetchSubscription(context, quick.url)).statusCode, 200);
    assert.equal((await fetchSubscription(context, rocket.url)).statusCode, 200);

    // 撤销可见性：默认列表排除，includeRevoked 保留记录与状态。
    const afterRevoke = await listLinks(context);
    assert.equal(afterRevoke.length, 6);
    assert.equal(afterRevoke.some((item) => item.id === clashOne.subscriptionLink.id), false);
    assert.equal(afterRevoke.some((item) => item.id === clashOne.providerLink.id), false);
    const withRevoked = await listLinks(context, '?includeRevoked=true');
    assert.equal(withRevoked.length, 8);
    assert.equal(
      withRevoked.find((item) => item.id === clashOne.subscriptionLink.id)?.status,
      'revoked',
    );
    assert.equal(
      withRevoked.find((item) => item.id === clashOne.providerLink.id)?.status,
      'revoked',
    );

    // 暂停分发：受影响订阅读取 503、默认有效列表排除，解除后恢复未撤销地址。
    const suspend = (
      suspension: Parameters<typeof storage.publishing.updateSuspension>[0]['suspension'],
    ) =>
      storage.publishing.updateSuspension({
        suspension,
        expectedGeneration: storage.publishing.getDistribution().generation,
        updatedAt: T4,
      });
    suspend({
      scope: { kind: 'all' },
      reason: 'state_unverified',
      message: '状态核对中',
      since: T4,
    });
    const suspendedQuick = await fetchSubscription(context, quick.url);
    assert.equal(suspendedQuick.statusCode, 503);
    expectNoStore(suspendedQuick);
    assert.equal((suspendedQuick.json() as ApiFailure).error.code, 'DISTRIBUTION_SUSPENDED');
    assert.equal((await fetchSubscription(context, clashFive.subscriptionUrl)).statusCode, 503);
    assert.equal((await listLinks(context)).length, 0);
    const suspendedHistory = await listLinks(context, '?includeRevoked=true');
    assert.equal(
      suspendedHistory.find((item) => item.id === quick.link.id)?.status,
      'suspended',
    );
    assert.equal(
      suspendedHistory.find((item) => item.id === quick.link.id)?.valid,
      false,
    );
    assert.equal(
      suspendedHistory.find((item) => item.id === clashOne.subscriptionLink.id)?.status,
      'revoked',
    );
    suspend({
      scope: { kind: 'resources', resourceIds: [quick.link.id] },
      reason: 'revocation_unverified',
      message: '该链接无法核实撤销结果',
      since: T4,
    });
    assert.equal((await fetchSubscription(context, quick.url)).statusCode, 503);
    assert.equal((await fetchSubscription(context, rocket.url)).statusCode, 200);
    assert.equal((await fetchSubscription(context, clashFive.subscriptionUrl)).statusCode, 200);
    assert.equal((await listLinks(context)).some((item) => item.id === quick.link.id), false);
    suspend(null);
    assert.equal((await fetchSubscription(context, quick.url)).statusCode, 200);
    assert.equal((await listLinks(context)).length, 6);

    // 已发布空结果：Clash 输出空 proxies、QX 输出空文本，完整配置仍引用专属地址；
    // 节点失去资格后小火箭旧地址失效且默认列表不可见。
    publishRegions(storage, 'batch-empty', [], {
      decision: 'all_rejected',
      generatedAt: T5,
    });
    const emptyClash = await fetchSubscription(context, quick.url);
    assert.equal(emptyClash.statusCode, 200);
    expectNoStore(emptyClash);
    assert.equal(emptyClash.body, 'proxies: []\n');
    const emptyQx = await fetchSubscription(context, qxTwo.providerUrl);
    assert.equal(emptyQx.statusCode, 200);
    assert.equal(emptyQx.body, '');
    const emptyFull = await fetchSubscription(context, clashFive.subscriptionUrl);
    assert.equal(emptyFull.statusCode, 200);
    assert.equal(emptyFull.body.includes(clashFive.providerUrl), true);
    const rocketAfterEmpty = await fetchSubscription(context, rocket.url);
    assert.equal(rocketAfterEmpty.statusCode, 404);
    assert.equal((rocketAfterEmpty.json() as ApiFailure).error.code, 'NOT_FOUND');
    const listAfterEmpty = await listLinks(context);
    assert.equal(listAfterEmpty.some((item) => item.id === rocket.link.id), false);
    assert.equal(listAfterEmpty.some((item) => item.id === quick.link.id), true);
    const rocketHistory = await listLinks(context, '?includeRevoked=true');
    assert.equal(
      rocketHistory.find((item) => item.id === rocket.link.id)?.status,
      'node_ineligible',
    );
    // 空结果下快捷地址复用与读取仍然工作，且不触发重新检测。
    const tasksAfterEmpty = storage.tasks.listTasks().length;
    const quickReused = await issueQuick(context, { client: 'clash', regionLimit: 5 });
    assert.equal(quickReused.reused, true);
    assert.equal(quickReused.link.id, quick.link.id);
    assert.equal((await fetchSubscription(context, quickReused.url)).body, 'proxies: []\n');
    assert.equal(storage.tasks.listTasks().length, tasksAfterEmpty);
  } finally {
    await context.dispose();
  }
});
