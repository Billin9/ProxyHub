import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import type { ServerConfig } from '../src/config.ts';
import type { RawNode } from '../src/storage/index.ts';
import { LinkService, redactSensitiveUrl } from '../src/links/index.ts';
import { T0, T1, T2, T3, T4, T5 } from './storage-test-helpers.ts';
import {
  createSourceWithNodes,
  decodeBase64Text,
  makeRawNode,
  publishRegions,
} from './links-test-helpers.ts';

interface AppContext {
  root: string;
  dataDir: string;
  webDir: string;
  config: ServerConfig;
  app: FastifyInstance;
  logs: string[];
}

async function createAppContext(options: {
  baseUrl?: string;
  withWeb?: boolean;
  logger?: boolean;
} = {}): Promise<AppContext> {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-links-http-'));
  const dataDir = path.join(root, 'data');
  const webDir = path.join(root, 'web');
  mkdirSync(webDir, { recursive: true });
  writeFileSync(
    path.join(webDir, 'index.html'),
    '<!doctype html><html lang="zh-CN"><head><title>ProxyHub 测试页</title></head><body><div id="root"></div></body></html>',
  );
  mkdirSync(path.join(webDir, 'assets'), { recursive: true });
  writeFileSync(path.join(webDir, 'assets', 'app-abc123.js'), 'console.log("proxyhub");');
  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    webDir,
    ...(options.baseUrl === undefined ? {} : { publicBaseUrl: options.baseUrl }),
  };
  const logs: string[] = [];
  const app = await buildApp({
    config,
    logger: options.logger ?? false,
    ...(options.logger
      ? {
          loggerStream: {
            write(chunk: string) {
              logs.push(chunk);
            },
          },
        }
      : {}),
  });
  return { root, dataDir, webDir, config, app, logs };
}

async function disposeAppContext(context: AppContext): Promise<void> {
  await context.app.close();
  rmSync(context.root, { recursive: true, force: true });
}

function requestPath(url: string): string {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

const CLASH_TEMPLATE =
  '﻿mixed-port: 7890\r\nproxy-providers:\r\n  main:\r\n    type: http\r\n    url: "https://old.example.invalid/clash/main.yaml?token=old-secret"\r\n    interval: 3600\r\n';
const CLASH_OLD_URL =
  'https://old.example.invalid/clash/main.yaml?token=old-secret';
const QX_TEMPLATE =
  '[server_remote]\nhttps://old.example.invalid/qx/single?token=old-qx-secret, tag=主力线路, update-interval=86400, enabled=true\n[policy]\nstatic=ProxyHub, proxy\n';
const QX_OLD_URL = 'https://old.example.invalid/qx/single?token=old-qx-secret';

function byteSpanReplacements(text: string, url: string) {
  const buffer = Buffer.from(text, 'utf8');
  const start = buffer.indexOf(Buffer.from(url, 'utf8'));
  assert.ok(start >= 0);
  return {
    target: 'main',
    byteSpan: { start, length: Buffer.byteLength(url, 'utf8') },
  };
}

interface SeededFixture {
  jpNodes: RawNode[];
}

function seedFixture(app: FastifyInstance): SeededFixture {
  const storage = app.storage;
  const jpNodes = [
    makeRawNode('jp-1', '东京 01'),
    makeRawNode('jp-2', '东京 02'),
    makeRawNode('jp-3', '东京 03', { protocol: 'trojan' }),
  ];
  createSourceWithNodes(storage, 'src-jp', '日本线路', jpNodes);
  createSourceWithNodes(storage, 'src-us', '美国线路', [makeRawNode('us-1', '洛杉矶 01')]);
  publishRegions(storage, 'batch-1', [
    {
      regionCode: 'jp',
      nodes: [
        { sourceId: 'src-jp', nodeKey: 'jp-1', name: '东京 01', latencyMs: 20 },
        { sourceId: 'src-jp', nodeKey: 'jp-2', name: '东京 02', latencyMs: 30 },
        { sourceId: 'src-jp', nodeKey: 'jp-3', name: '东京 03', latencyMs: 40 },
      ],
    },
    {
      regionCode: 'us',
      nodes: [{ sourceId: 'src-us', nodeKey: 'us-1', name: '洛杉矶 01', latencyMs: 80 }],
    },
  ]);
  storage.templates.createTemplateVersion({
    id: 'tpl-clash',
    client: 'clash',
    filename: 'base.yaml',
    content: CLASH_TEMPLATE,
    createdAt: T0,
  });
  storage.templates.createTemplateVersion({
    id: 'tpl-qx',
    client: 'qx',
    filename: 'base.conf',
    content: QX_TEMPLATE,
    createdAt: T0,
  });
  storage.preferences.setHomeRegionLimit({ regionLimit: 10, updatedAt: T0 });
  return { jpNodes };
}

function expectNoStore(response: { headers: Record<string, unknown> }): void {
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['pragma'], 'no-cache');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
}

test('四类订阅读取、查询参数无法越权、跨资源隔离与响应禁止缓存', async () => {
  const context = await createAppContext({ baseUrl: 'https://proxyhub.example.com' });
  try {
    const { app } = context;
    seedFixture(app);
    const service = app.linkService;

    const quickClash = service.issueQuickLink({ client: 'clash', regionLimit: 1, createdAt: T0 });
    const quickClashFive = service.issueQuickLink({
      client: 'clash',
      regionLimit: 5,
      createdAt: T0,
    });
    const quickQx = service.issueQuickLink({ client: 'qx', regionLimit: 2, createdAt: T0 });
    const configClash = service.createConfigSubscriptionWithLinks({
      name: '每地区 1 个',
      client: 'clash',
      templateVersionId: 'tpl-clash',
      replacements: byteSpanReplacements(CLASH_TEMPLATE, CLASH_OLD_URL),
      regionLimit: 1,
      createdAt: T0,
    });
    const configQx = service.createConfigSubscriptionWithLinks({
      name: 'QX 完整配置',
      client: 'qx',
      templateVersionId: 'tpl-qx',
      replacements: byteSpanReplacements(QX_TEMPLATE, QX_OLD_URL),
      regionLimit: 2,
      createdAt: T0,
    });
    const nodeLink = service.issueShadowrocketLink({
      sourceId: 'src-jp',
      nodeKey: 'jp-3',
      createdAt: T0,
    });

    // 快捷 Clash Provider：按令牌绑定的上限（1）返回；查询参数无法改变上限或客户端。
    const quickPath = requestPath(quickClash.url);
    const clashSuccess = await app.inject({ method: 'GET', url: quickPath });
    assert.equal(clashSuccess.statusCode, 200);
    expectNoStore(clashSuccess);
    assert.equal(clashSuccess.headers['content-type'], 'text/yaml; charset=utf-8');
    assert.equal(clashSuccess.headers['set-cookie'], undefined);
    const clashBody = clashSuccess.body;
    assert.equal(clashBody.includes('东京 01'), true);
    assert.equal(clashBody.includes('东京 02'), false);
    assert.equal(clashBody.includes('洛杉矶 01'), true);
    assert.equal(clashBody.startsWith('proxies:'), true);

    const tampered = await app.inject({
      method: 'GET',
      url: `${quickPath}?limit=10&regionLimit=10&client=qx&token=other`,
    });
    assert.equal(tampered.statusCode, 200);
    assert.equal(tampered.body, clashBody);

    const fivePath = requestPath(quickClashFive.url);
    const fiveResponse = await app.inject({ method: 'GET', url: fivePath });
    assert.equal(fiveResponse.statusCode, 200);
    assert.equal(fiveResponse.body.includes('东京 02'), true);
    assert.equal(fiveResponse.body.includes('东京 03'), true);

    // 快捷 QX Server Remote：按令牌绑定的上限（2）与客户端返回。
    const qxResponse = await app.inject({ method: 'GET', url: requestPath(quickQx.url) });
    assert.equal(qxResponse.statusCode, 200);
    expectNoStore(qxResponse);
    assert.equal(qxResponse.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(qxResponse.body.trim().split('\n').length, 3);
    assert.equal(qxResponse.body.includes('tag=东京 02'), true);
    assert.equal(qxResponse.body.includes('tag=东京 03'), false);

    // 专属节点订阅与完整配置。
    const providerResponse = await app.inject({
      method: 'GET',
      url: requestPath(configClash.providerUrl),
    });
    assert.equal(providerResponse.statusCode, 200);
    expectNoStore(providerResponse);
    assert.equal(providerResponse.body.includes('东京 01'), true);
    assert.equal(providerResponse.body.includes('东京 02'), false);

    const fullClashResponse = await app.inject({
      method: 'GET',
      url: requestPath(configClash.subscriptionUrl),
    });
    assert.equal(fullClashResponse.statusCode, 200);
    expectNoStore(fullClashResponse);
    assert.equal(fullClashResponse.headers['content-type'], 'text/yaml; charset=utf-8');
    assert.equal(fullClashResponse.rawPayload[0], 0xef);
    assert.equal(fullClashResponse.rawPayload[1], 0xbb);
    assert.equal(fullClashResponse.rawPayload[2], 0xbf);
    assert.equal(fullClashResponse.body.includes(configClash.providerUrl), true);
    assert.equal(fullClashResponse.body.includes('old.example.invalid'), false);
    assert.equal(fullClashResponse.body.includes('interval: 3600'), true);

    // QX 完整配置：仅替换目标 URL 字节，其余行逐字保留。
    const fullQxResponse = await app.inject({
      method: 'GET',
      url: requestPath(configQx.subscriptionUrl),
    });
    assert.equal(fullQxResponse.statusCode, 200);
    expectNoStore(fullQxResponse);
    assert.equal(fullQxResponse.headers['content-type'], 'text/plain; charset=utf-8');
    const expectedQx = Buffer.from(
      QX_TEMPLATE.replace(QX_OLD_URL, configQx.providerUrl),
      'utf8',
    );
    assert.deepEqual(Buffer.from(fullQxResponse.body, 'utf8'), expectedQx);
    const qxProviderResponse = await app.inject({
      method: 'GET',
      url: requestPath(configQx.providerUrl),
    });
    assert.equal(qxProviderResponse.statusCode, 200);
    assert.equal(qxProviderResponse.body.trim().split('\n').length, 3);

    // Shadowrocket 单节点订阅内容。
    const rocketResponse = await app.inject({ method: 'GET', url: requestPath(nodeLink.url) });
    assert.equal(rocketResponse.statusCode, 200);
    expectNoStore(rocketResponse);
    assert.equal(rocketResponse.headers['content-type'], 'text/plain; charset=utf-8');
    const decoded = decodeBase64Text(rocketResponse.body);
    assert.equal(decoded.startsWith('trojan://'), true);
    assert.equal(decodeURIComponent(decoded).includes('东京 03'), true);

    // 跨资源读取与未知令牌统一 404，不泄露令牌或内容。
    const crossChecks: Array<[string, string]> = [
      [`/sub/qx/${quickClash.link.token}`, quickClash.link.token],
      [`/sub/clash/${quickQx.link.token}`, quickQx.link.token],
      [`/sub/provider/${configClash.subscriptionLink.token}`, configClash.subscriptionLink.token],
      [`/sub/config/${configClash.providerLink.token}`, configClash.providerLink.token],
      [`/sub/clash/${nodeLink.link.token}`, nodeLink.link.token],
      [`/sub/rocket/${quickClash.link.token}`, quickClash.link.token],
      [`/sub/clash/${'A'.repeat(43)}`, 'A'.repeat(43)],
    ];
    for (const [url, token] of crossChecks) {
      const response = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 404, url);
      expectNoStore(response);
      assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
      const body = response.json() as { error?: { code?: string; message?: string } };
      assert.equal(body.error?.code, 'NOT_FOUND');
      assert.equal(JSON.stringify(body).includes(token), false);
    }

    // 仅 GET/HEAD 读取；写方法与未知订阅路径不回落前端页面。
    const postAttempt = await app.inject({ method: 'POST', url: quickPath });
    assert.equal(postAttempt.statusCode, 404);
    expectNoStore(postAttempt);
    assert.equal(postAttempt.body.includes('proxies:'), false);
    const unknownSubPath = await app.inject({
      method: 'GET',
      url: `/sub/unknown/${quickClash.link.token}`,
    });
    assert.equal(unknownSubPath.statusCode, 404);
    expectNoStore(unknownSubPath);
    assert.equal(unknownSubPath.body.includes('ProxyHub 测试页'), false);

    // 订阅令牌不能访问或影响管理接口。
    for (const url of [
      `/api/health?token=${quickClash.link.token}`,
      `/api/links/${quickClash.link.token}`,
      `/api/links?token=${quickClash.link.token}`,
    ]) {
      const response = await app.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${quickClash.link.token}` },
      });
      assert.equal(response.headers['set-cookie'], undefined);
      assert.equal(response.body.includes(quickClash.link.token), false);
      if (url.startsWith('/api/links')) {
        // 管理端链接接口受管理员会话保护：无会话 Cookie 返回 401；未知子路径 404。
        assert.equal(response.statusCode, url.startsWith('/api/links?') ? 401 : 404);
        assert.equal(response.headers['cache-control'], 'no-store');
        const body = response.json() as { error?: { code?: string }; data?: unknown };
        assert.equal('data' in body, false);
        if (url.startsWith('/api/links?')) assert.equal(body.error?.code, 'UNAUTHORIZED');
      } else {
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers['cache-control'], 'no-store');
        const body = response.json() as { data?: Record<string, unknown> };
        assert.deepEqual(Object.keys(body.data ?? {}).sort(), [
          'contractVersion',
          'service',
          'status',
          'time',
          'version',
        ]);
      }
    }

    // 后台改密不影响有效订阅刷新。
    app.storage.auth.setAdminCredential({
      passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$test-hash-value',
      updatedAt: T1,
    });
    assert.equal((await app.inject({ method: 'GET', url: quickPath })).statusCode, 200);
    assert.equal(
      (await app.inject({ method: 'GET', url: requestPath(nodeLink.url) })).statusCode,
      200,
    );

    // 撤销立即生效：旧地址失效，其他地址与快捷上限不受影响；改回上限不复活。
    service.revokeLink({ linkId: quickClash.link.id, revokedAt: T2 });
    const revokedResponse = await app.inject({ method: 'GET', url: quickPath });
    assert.equal(revokedResponse.statusCode, 404);
    expectNoStore(revokedResponse);
    assert.equal(revokedResponse.body.includes('proxies:'), false);
    assert.equal((await app.inject({ method: 'GET', url: fivePath })).statusCode, 200);
    assert.equal(
      (await app.inject({ method: 'GET', url: requestPath(quickQx.url) })).statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: requestPath(nodeLink.url) })).statusCode,
      200,
    );
    assert.equal((await app.inject({ method: 'GET', url: quickPath })).statusCode, 404);

    // 撤销完整配置链接：完整配置与专属节点地址同时失效，其他配置不受影响。
    service.revokeLink({ linkId: configClash.subscriptionLink.id, revokedAt: T3 });
    assert.equal(
      (await app.inject({ method: 'GET', url: requestPath(configClash.subscriptionUrl) })).statusCode,
      404,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: requestPath(configClash.providerUrl) })).statusCode,
      404,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: requestPath(configQx.subscriptionUrl) })).statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: requestPath(configQx.providerUrl) })).statusCode,
      200,
    );

    // 暂停分发：受影响地址返回 503 且禁止缓存，解除后恢复。
    const suspend = (suspension: Parameters<typeof app.storage.publishing.updateSuspension>[0]['suspension']) =>
      app.storage.publishing.updateSuspension({
        suspension,
        expectedGeneration: app.storage.publishing.getDistribution().generation,
        updatedAt: T4,
      });
    suspend({
      scope: { kind: 'all' },
      reason: 'state_unverified',
      message: '状态核对中',
      since: T4,
    });
    const suspended = await app.inject({ method: 'GET', url: requestPath(quickQx.url) });
    assert.equal(suspended.statusCode, 503);
    expectNoStore(suspended);
    const suspendedBody = suspended.json() as { error?: { code?: string } };
    assert.equal(suspendedBody.error?.code, 'DISTRIBUTION_SUSPENDED');
    suspend(null);
    assert.equal(
      (await app.inject({ method: 'GET', url: requestPath(quickQx.url) })).statusCode,
      200,
    );

    // 缺少可识别模板替换范围时拒绝输出完整配置，不回显原模板内容。
    const unrenderable = service.createConfigSubscriptionWithLinks({
      name: '无替换范围',
      client: 'clash',
      templateVersionId: 'tpl-clash',
      replacements: { target: 'main' },
      regionLimit: 1,
      createdAt: T4,
    });
    const unrenderableResponse = await app.inject({
      method: 'GET',
      url: requestPath(unrenderable.subscriptionUrl),
    });
    assert.equal(unrenderableResponse.statusCode, 503);
    expectNoStore(unrenderableResponse);
    assert.equal(unrenderableResponse.body.includes('old.example.invalid'), false);
    assert.equal(unrenderableResponse.body.includes(unrenderable.subscriptionLink.token), false);
  } finally {
    await disposeAppContext(context);
  }
});

test('重启后有效地址仍可读取与再次复制，撤销记录永久生效', async () => {
  const context = await createAppContext({ baseUrl: 'https://proxyhub.example.com' });
  try {
    seedFixture(context.app);
    const service = context.app.linkService;
    const requestId = randomUUID();
    const quick = service.issueQuickLink({
      client: 'clash',
      regionLimit: 1,
      requestId,
      createdAt: T0,
    });
    const config = service.createConfigSubscriptionWithLinks({
      name: '重启配置',
      client: 'clash',
      templateVersionId: 'tpl-clash',
      replacements: byteSpanReplacements(CLASH_TEMPLATE, CLASH_OLD_URL),
      regionLimit: 1,
      createdAt: T0,
    });
    const node = service.issueShadowrocketLink({
      sourceId: 'src-jp',
      nodeKey: 'jp-2',
      createdAt: T0,
    });
    await context.app.close();

    // 使用原数据目录重建应用：有效地址继续可用，快捷地址仍复用原令牌。
    const recreated = await buildApp({ config: context.config });
    try {
      const recreatedService = recreated.linkService;
      const copied = recreatedService.issueQuickLink({ client: 'clash', regionLimit: 1 });
      assert.equal(copied.reused, true);
      assert.equal(copied.url, quick.url);
      const replay = recreatedService.issueQuickLink({
        client: 'clash',
        regionLimit: 1,
        requestId,
      });
      assert.equal(replay.replayed, true);
      assert.equal(replay.link.id, quick.link.id);

      for (const url of [
        quick.url,
        config.subscriptionUrl,
        config.providerUrl,
        node.url,
      ]) {
        const response = await recreated.inject({ method: 'GET', url: requestPath(url) });
        assert.equal(response.statusCode, 200, url);
      }

      // 撤销后再次重启：旧地址持续失效，其他地址不受影响，重新复制得到新地址。
      recreatedService.revokeLink({ linkId: quick.link.id, revokedAt: T5 });
      await recreated.close();

      const reopened = await buildApp({ config: context.config });
      try {
        const reopenedService = reopened.linkService;
        const oldResponse = await reopened.inject({ method: 'GET', url: requestPath(quick.url) });
        assert.equal(oldResponse.statusCode, 404);
        assert.equal(
          (await reopened.inject({ method: 'GET', url: requestPath(config.subscriptionUrl) }))
            .statusCode,
          200,
        );
        assert.equal(
          (await reopened.inject({ method: 'GET', url: requestPath(node.url) })).statusCode,
          200,
        );
        const fresh = reopenedService.issueQuickLink({ client: 'clash', regionLimit: 1 });
        assert.equal(fresh.reused, false);
        assert.notEqual(fresh.link.token, quick.link.token);
        assert.equal(
          (await reopened.inject({ method: 'GET', url: requestPath(quick.url) })).statusCode,
          404,
        );
        assert.equal(
          (await reopened.inject({ method: 'GET', url: requestPath(fresh.url) })).statusCode,
          200,
        );
      } finally {
        await reopened.close();
      }
    } finally {
      try {
        await recreated.close();
      } catch {
        // 已关闭时忽略。
      }
    }
  } finally {
    await disposeAppContext(context);
  }
});

test('基址路径前缀同时支持保留或剥离前缀的订阅路由，服务日志隐藏链接与令牌', async () => {
  const context = await createAppContext({
    baseUrl: 'https://proxyhub.example.com/prefix/',
    logger: true,
  });
  try {
    const { app, logs } = context;
    seedFixture(app);
    const service = app.linkService;
    const quick = service.issueQuickLink({ client: 'clash', regionLimit: 1, createdAt: T0 });
    const node = service.issueShadowrocketLink({
      sourceId: 'src-jp',
      nodeKey: 'jp-1',
      createdAt: T0,
    });
    assert.equal(quick.url.startsWith('https://proxyhub.example.com/prefix/sub/clash/'), true);
    const prefixedPath = requestPath(quick.url);
    const strippedPath = `/sub/clash/${quick.link.token}`;

    const withPrefix = await app.inject({ method: 'GET', url: prefixedPath });
    assert.equal(withPrefix.statusCode, 200);
    expectNoStore(withPrefix);
    const withoutPrefix = await app.inject({ method: 'GET', url: strippedPath });
    assert.equal(withoutPrefix.statusCode, 200);
    assert.equal(withoutPrefix.body, withPrefix.body);

    const missing = await app.inject({
      method: 'GET',
      url: `/prefix/sub/unknown/${node.link.token}`,
    });
    assert.equal(missing.statusCode, 404);
    expectNoStore(missing);
    assert.equal(missing.body.includes('ProxyHub 测试页'), false);

    // 带查询令牌的读取与错误路径都会进入日志，但日志中不得出现令牌或完整链接。
    await app.inject({
      method: 'GET',
      url: `${prefixedPath}?token=query-secret-value&regionLimit=9`,
    });
    await app.inject({
      method: 'GET',
      url: `/sub/qx/${quick.link.token}`,
    });
    await app.inject({ method: 'GET', url: requestPath(node.url) });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const logText = logs.join('\n');
    assert.ok(logText.length > 0, '应产生请求日志');
    for (const secret of [
      quick.link.token,
      node.link.token,
      'query-secret-value',
    ]) {
      assert.equal(logText.includes(secret), false, `日志泄露敏感值 ${secret}`);
    }
    assert.ok(logText.includes('/sub/clash/[REDACTED]'), '订阅路径令牌应被脱敏');
    assert.equal(logText.includes('token=query-secret-value'), false);
    assert.equal(redactSensitiveUrl(prefixedPath).includes(quick.link.token), false);
    assert.equal(
      redactSensitiveUrl(`${prefixedPath}?token=abc&limit=5`).includes('abc'),
      false,
    );
  } finally {
    await disposeAppContext(context);
  }
});

test('未配置基址时服务仍可启动，已有订阅地址可读取且不泄露令牌', async () => {
  const context = await createAppContext();
  try {
    const { app } = context;
    seedFixture(app);
    // 直接通过存储层签发一条自定义令牌的快捷链接，确认路由不依赖基址配置即可读取。
    app.storage.links.issueIssuedLink({
      id: 'legacy-link',
      kind: 'quick_provider',
      client: 'clash',
      token: 'legacy-token-value',
      shortId: 'K7M2QX',
      regionLimit: 1,
      createdAt: T0,
    });
    const response = await app.inject({
      method: 'GET',
      url: '/sub/clash/legacy-token-value',
    });
    assert.equal(response.statusCode, 200);
    expectNoStore(response);
    assert.equal(response.body.includes('东京 01'), true);
    const linkService = new LinkService(app.storage);
    assert.equal(linkService.trustedBaseUrl, null);
  } finally {
    await disposeAppContext(context);
  }
});

test('默认 HTTP 基址（含端口与路径前缀）正常生成并分发订阅链接', async () => {
  const context = await createAppContext({ baseUrl: 'http://192.168.1.10:8080/proxyhub/' });
  try {
    const { app } = context;
    seedFixture(app);
    assert.equal(app.linkService.trustedBaseUrl, 'http://192.168.1.10:8080/proxyhub');
    app.storage.links.issueIssuedLink({
      id: 'http-legacy-link',
      kind: 'quick_provider',
      client: 'clash',
      token: 'http-token-value',
      shortId: 'M8N3RZ',
      regionLimit: 1,
      createdAt: T0,
    });
    const response = await app.inject({
      method: 'GET',
      url: '/proxyhub/sub/clash/http-token-value',
    });
    assert.equal(response.statusCode, 200);
    expectNoStore(response);
    assert.equal(response.body.includes('东京 01'), true);

    const issued = app.linkService.issueQuickLink({ client: 'clash', regionLimit: 1 });
    assert.equal(issued.url, `http://192.168.1.10:8080/proxyhub/sub/clash/${issued.link.token}`);
    for (const url of [issued.url, issued.url.replace('/proxyhub', '')]) {
      const served = await app.inject({ method: 'GET', url: requestPath(url) });
      assert.equal(served.statusCode, 200);
      expectNoStore(served);
    }

    // 管理写入来源校验接受该 HTTP 基址：匹配 Origin 的公开登录请求进入业务处理（未初始化返回 401）。
    const login = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { origin: 'http://192.168.1.10:8080', 'content-type': 'application/json' },
      payload: { password: 'test-password-1', remember: false },
    });
    assert.equal(login.statusCode, 401);
    const crossSite = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      payload: { password: 'test-password-1', remember: false },
    });
    assert.equal(crossSite.statusCode, 403);
  } finally {
    await disposeAppContext(context);
  }
});
