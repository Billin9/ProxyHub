import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  ROUTES,
  isShortId,
  type ApiFailure,
  type ApiSuccess,
  type ApiTemplateCatalog,
  type ApiTemplatePreview,
  type ConfigSubscriptionApiView,
  type ConfigSubscriptionDeleteData,
  type ConfigSubscriptionMutationData,
} from '@proxyhub/contracts';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth/index.ts';
import type { ServerConfig } from '../src/config.ts';
import type { ProxyHubStorage } from '../src/storage/index.ts';
import { T0 } from './storage-test-helpers.ts';
import {
  BASE_URL,
  createSourceWithNodes,
  makeRawNode,
  publishRegions,
} from './links-test-helpers.ts';

const FIXTURES = path.resolve(import.meta.dirname, '..', '..', '..', 'fixtures', 'templates');
const ADMIN_PASSWORD = 'ph22-admin-password';

let passwordHashPromise: Promise<string> | null = null;
function adminPasswordHash(): Promise<string> {
  if (passwordHashPromise === null) passwordHashPromise = hashPassword(ADMIN_PASSWORD);
  return passwordHashPromise;
}

function fixtureBytes(relativePath: string): Buffer {
  return readFileSync(path.join(FIXTURES, relativePath));
}

interface Context {
  root: string;
  dataDir: string;
  app: FastifyInstance;
  headers: Record<string, string>;
  dispose(): Promise<void>;
}

async function openApp(
  root: string,
  baseUrl: string | null,
  options: { initialize?: boolean } = {},
): Promise<FastifyInstance> {
  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    dataDir: path.join(root, 'data'),
    webDir: path.join(root, 'web'),
    ...(baseUrl === null ? {} : { publicBaseUrl: baseUrl }),
  };
  const app = await buildApp({ config });
  if (options.initialize !== false) {
    app.storage.auth.setAdminCredential({
      passwordHash: await adminPasswordHash(),
      updatedAt: T0,
    });
  }
  return app;
}

async function loginHeaders(
  app: FastifyInstance,
  baseUrl: string | null,
): Promise<Record<string, string>> {
  const writeHeaders: Record<string, string> =
    baseUrl === null
      ? { host: 'proxyhub.local:8787', origin: 'http://proxyhub.local:8787' }
      : { origin: baseUrl };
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
  const cookie = raw.split(';')[0] ?? '';
  return { ...writeHeaders, cookie, 'content-type': 'application/json' };
}

async function createContext(
  options: { baseUrl?: string | null } = {},
): Promise<Context> {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-configs-http-'));
  const baseUrl = options.baseUrl === undefined ? BASE_URL : options.baseUrl;
  const app = await openApp(root, baseUrl);
  const headers = await loginHeaders(app, baseUrl);
  return {
    root,
    dataDir: path.join(root, 'data'),
    app,
    headers,
    async dispose() {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function withRequestId(
  headers: Record<string, string>,
  requestId?: string,
): Record<string, string> {
  return requestId === undefined
    ? headers
    : { ...headers, 'idempotency-key': requestId };
}

async function postJson<T>(
  context: Context,
  url: string,
  payload: unknown,
  requestId?: string,
  headersOverride?: Record<string, string>,
): Promise<{ statusCode: number; body: ApiSuccess<T> | ApiFailure; headers: Record<string, unknown> }> {
  const response = await context.app.inject({
    method: 'POST',
    url,
    headers: withRequestId(headersOverride ?? context.headers, requestId),
    payload: payload as Record<string, unknown>,
  });
  return {
    statusCode: response.statusCode,
    body: response.json() as ApiSuccess<T> | ApiFailure,
    headers: response.headers as Record<string, unknown>,
  };
}

async function getJson<T>(
  context: Context,
  url: string,
  headersOverride?: Record<string, string>,
): Promise<{ statusCode: number; body: ApiSuccess<T> | ApiFailure; headers: Record<string, unknown> }> {
  const response = await context.app.inject({
    method: 'GET',
    url,
    headers: headersOverride ?? context.headers,
  });
  return {
    statusCode: response.statusCode,
    body: response.json() as ApiSuccess<T> | ApiFailure,
    headers: response.headers as Record<string, unknown>,
  };
}

async function deleteJson<T>(
  context: Context,
  url: string,
  payload: unknown,
  requestId?: string,
): Promise<{ statusCode: number; body: ApiSuccess<T> | ApiFailure }> {
  const response = await context.app.inject({
    method: 'DELETE',
    url,
    headers: withRequestId(context.headers, requestId),
    payload: payload as Record<string, unknown>,
  });
  return {
    statusCode: response.statusCode,
    body: response.json() as ApiSuccess<T> | ApiFailure,
  };
}

async function fetchSubscription(
  context: Context,
  url: string,
): Promise<{ statusCode: number; body: string; headers: Record<string, unknown> }> {
  const response = await context.app.inject({ method: 'GET', url });
  return {
    statusCode: response.statusCode,
    body: response.body,
    headers: response.headers as Record<string, unknown>,
  };
}

function expectSuccess<T>(
  result: { statusCode: number; body: ApiSuccess<T> | ApiFailure },
  status = 200,
): T {
  assert.equal(result.statusCode, status, JSON.stringify(result.body));
  assert.equal('data' in result.body, true, JSON.stringify(result.body));
  return (result.body as ApiSuccess<T>).data;
}

function expectFailure(
  result: { statusCode: number; body: ApiSuccess<unknown> | ApiFailure },
  status: number,
  code: string,
): ApiFailure['error'] {
  assert.equal(result.statusCode, status, JSON.stringify(result.body));
  assert.equal('error' in result.body, true, JSON.stringify(result.body));
  const failure = result.body as ApiFailure;
  assert.equal(failure.error.code, code, JSON.stringify(failure));
  return failure.error;
}

function createUploadPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name: '日常精简版',
    client: 'clash',
    template: {
      kind: 'upload',
      filename: 'multi-provider.yaml',
      content: fixtureBytes('clash/multi-provider.yaml').toString('utf8'),
    },
    targetId: 'daily',
    regionLimit: 1,
    ...overrides,
  };
}

function tokenFromUrl(url: string, kind: 'config' | 'provider'): string {
  const prefix = `${BASE_URL}/sub/${kind}/`;
  assert.equal(url.startsWith(prefix), true, url);
  const token = url.slice(prefix.length);
  assert.equal(/^[A-Za-z0-9_-]{43}$/.test(token), true, token);
  return token;
}

function seedPublishedNodes(storage: ProxyHubStorage, batchId = 'batch-1'): void {
  createSourceWithNodes(storage, 'src-jp', '日本线路', [
    makeRawNode('jp-1', '东京 01'),
    makeRawNode('jp-2', '东京 02'),
    makeRawNode('jp-3', '东京 03'),
  ]);
  createSourceWithNodes(storage, 'src-us', '美国线路', [
    makeRawNode('us-1', '洛杉矶 01'),
    makeRawNode('us-2', '洛杉矶 02'),
    makeRawNode('us-3', '洛杉矶 03'),
  ]);
  publishRegions(storage, batchId, [
    {
      regionCode: 'jp',
      nodes: [
        { sourceId: 'src-jp', nodeKey: 'jp-1', name: '东京 01', egressIp: '203.0.113.11', latencyMs: 20 },
        { sourceId: 'src-jp', nodeKey: 'jp-2', name: '东京 02', egressIp: '203.0.113.12', latencyMs: 30 },
        { sourceId: 'src-jp', nodeKey: 'jp-3', name: '东京 03', egressIp: '203.0.113.13', latencyMs: 40 },
      ],
    },
    {
      regionCode: 'us',
      nodes: [
        { sourceId: 'src-us', nodeKey: 'us-1', name: '洛杉矶 01', egressIp: '203.0.113.21', latencyMs: 50 },
        { sourceId: 'src-us', nodeKey: 'us-2', name: '洛杉矶 02', egressIp: '203.0.113.22', latencyMs: 60 },
        { sourceId: 'src-us', nodeKey: 'us-3', name: '洛杉矶 03', egressIp: '203.0.113.23', latencyMs: 70 },
      ],
    },
  ]);
}

test('模板目录、脱敏预览与四类阻止保存原因（验收 03 / 11）', async () => {
  const context = await createContext();
  try {
    // 初始目录为空。
    const empty = expectSuccess<ApiTemplateCatalog>(await getJson(context, ROUTES.templates));
    assert.deepEqual(empty, { clash: { templates: [] }, qx: { templates: [] } });
    assert.equal((await getJson(context, ROUTES.templates)).headers['cache-control'], 'no-store');

    // 上传预览：多项 Clash 不自动选中，仅含脱敏信息，不访问外部资源。
    const multiContent = fixtureBytes('clash/multi-provider.yaml').toString('utf8');
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('预览不应访问外部资源');
    }) as typeof fetch;
    let previewResponse: { statusCode: number; body: ApiSuccess<ApiTemplatePreview> | ApiFailure };
    try {
      previewResponse = await postJson<ApiTemplatePreview>(context, ROUTES.templatesPreview, {
        kind: 'upload',
        client: 'clash',
        filename: 'multi-provider.yaml',
        content: multiContent,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    const preview = expectSuccess<ApiTemplatePreview>(previewResponse);
    assert.equal(fetchCalls, 0);
    assert.equal(preview.format, 'clash');
    assert.equal(preview.version.templateVersionId, null);
    assert.equal(preview.version.filename, 'multi-provider.yaml');
    assert.equal(preview.version.sha256.length, 64);
    assert.equal(preview.selectionMode, 'multi_select');
    assert.equal(preview.autoSelectedTargetId, null);
    assert.equal(preview.selectedTargetId, null);
    assert.equal(preview.selectedTarget, null);
    assert.deepEqual(
      preview.targets.map((target) => target.targetId),
      ['daily', 'backup'],
    );
    assert.equal(preview.targets[0]?.label, 'daily');
    assert.equal(preview.targets[0]?.maskedDomain, 'subs.proxyhub-fixture.invalid/***');
    assert.equal(preview.sourceCount, 3);
    assert.equal(preview.preservedSourceCount, 2);
    assert.equal(preview.targetCount, 2);
    assert.equal(preview.preservedTargetCount, 1);
    const serialized = JSON.stringify(preview);
    assert.equal(serialized.includes('fixture-multi-daily-001'), false);
    assert.equal(serialized.includes('https://'), false);
    assert.equal(serialized.includes('local-static'), false);
    assert.equal(serialized.includes('path'), false);

    // 指定 targetId 单选预览。
    const selected = expectSuccess<ApiTemplatePreview>(
      await postJson(context, ROUTES.templatesPreview, {
        kind: 'upload',
        client: 'clash',
        filename: 'multi-provider.yaml',
        content: multiContent,
        targetId: 'backup',
      }),
    );
    assert.equal(selected.selectedTargetId, 'backup');
    assert.equal(selected.selectedTarget?.label, 'backup');
    assert.equal(selected.targets.length, 2);

    // 未知替换项。
    const unknownTarget = expectFailure(
      await postJson(context, ROUTES.templatesPreview, {
        kind: 'upload',
        client: 'clash',
        filename: 'multi-provider.yaml',
        content: multiContent,
        targetId: 'missing',
      }),
      400,
      'INVALID_REQUEST',
    );
    assert.equal((unknownTarget.details as { reason?: string }).reason, 'unknown_target');

    // DNS 共享引用不影响单项自动选中。
    const auto = expectSuccess<ApiTemplatePreview>(
      await postJson(context, ROUTES.templatesPreview, {
        kind: 'upload',
        client: 'clash',
        filename: 'dns-shared-reference.yaml',
        content: fixtureBytes('clash/dns-shared-reference.yaml').toString('utf8'),
      }),
    );
    assert.equal(auto.selectionMode, 'auto_select');
    assert.equal(auto.autoSelectedTargetId, 'main');
    assert.equal(auto.selectedTargetId, 'main');
    assert.equal(auto.selectedTarget?.maskedDomain, 'subs.proxyhub-fixture.invalid/***');

    // QX 按原文件物理行号区分同域名目标。
    const qxPreview = expectSuccess<ApiTemplatePreview>(
      await postJson(context, ROUTES.templatesPreview, {
        kind: 'upload',
        client: 'qx',
        filename: 'multi-remote-same-domain.conf',
        content: fixtureBytes('qx/multi-remote-same-domain.conf').toString('utf8'),
      }),
    );
    assert.equal(qxPreview.format, 'qx');
    assert.deepEqual(
      qxPreview.targets.map((target) => target.targetId),
      ['line:15', 'line:16', 'line:17', 'line:18'],
    );
    assert.equal(qxPreview.targets[0]?.label, '主力线路 · 第 15 行');
    assert.equal(qxPreview.targets[1]?.label, '（无标签） · 第 16 行');
    assert.equal(qxPreview.targets[0]?.maskedDomain, 'subs.proxyhub-fixture.invalid/***');
    assert.equal(serialized.includes('secret'), false);
    assert.equal(qxPreview.selectedTargetId, null);

    // 四类阻止保存原因；错误不泄露模板原文或凭据。
    const rejects: Array<[string, string, string]> = [
      ['reject-no-target.yaml', 'clash', 'no_target'],
      ['reject-duplicate-key.yaml', 'clash', 'duplicate_key'],
      ['reject-shared-reference.yaml', 'clash', 'shared_reference_ambiguity'],
      ['reject-sensitive-headers.yaml', 'clash', 'sensitive_headers'],
      ['reject-no-target.conf', 'qx', 'no_target'],
      ['reject-duplicate-key.conf', 'qx', 'duplicate_key'],
    ];
    for (const [file, client, reason] of rejects) {
      const error = expectFailure(
        await postJson(context, ROUTES.templatesPreview, {
          kind: 'upload',
          client,
          filename: file,
          content: fixtureBytes(`${client}/${file}`).toString('utf8'),
        }),
        400,
        'INVALID_REQUEST',
      );
      assert.equal((error.details as { reason?: string }).reason, reason, file);
      assert.equal(error.message.includes('https://'), false);
      assert.equal(error.message.includes('fixture-'), false);
    }

    // 大于默认 JSON 请求体上限（1 MiB）但不超过模板上限的模板可正常预览；超过 4 MiB 被拒绝。
    const singleContent = fixtureBytes('clash/single-provider.yaml').toString('utf8');
    const largeContent = `# ${'a'.repeat(1_200_000)}\n${singleContent}`;
    const largePreview = expectSuccess<ApiTemplatePreview>(
      await postJson(context, ROUTES.templatesPreview, {
        kind: 'upload',
        client: 'clash',
        filename: 'large.yaml',
        content: largeContent,
      }),
    );
    assert.equal(largePreview.sizeBytes, Buffer.byteLength(largeContent, 'utf8'));
    assert.equal(largePreview.selectedTargetId, 'main');
    const oversizedError = expectFailure(
      await postJson(context, ROUTES.templatesPreview, {
        kind: 'upload',
        client: 'clash',
        filename: 'too-large.yaml',
        content: `# ${'a'.repeat(4 * 1024 * 1024 + 1)}\n${singleContent}`,
      }),
      400,
      'INVALID_REQUEST',
    );
    assert.equal((oversizedError.details as { reason?: string }).reason, 'too_large');

    // 预览不保存任何模板；目录仍为空。
    const catalogAfterPreview = expectSuccess<ApiTemplateCatalog>(
      await getJson(context, ROUTES.templates),
    );
    assert.deepEqual(catalogAfterPreview, { clash: { templates: [] }, qx: { templates: [] } });
    assert.equal(context.app.storage.templates.listTemplateVersions().length, 0);
  } finally {
    await context.dispose();
  }
});

test('命名订阅增删改查、模板按客户端复用、模板保真与同名上限 1/5（验收 03 / 07 / 11 / 12）', async () => {
  const context = await createContext();
  try {
    const { app } = context;
    const templateBytes = fixtureBytes('clash/fidelity-bom-crlf.yaml');
    const templateContent = templateBytes.toString('utf8');
    const oldPrimaryUrl =
      'https://subs.proxyhub-fixture.invalid/clash/fidelity-primary.yaml?token=fixture-fidelity-primary';

    // 第一次上传模板并创建每地区上限 1 的配置。
    const createdOne = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson<ConfigSubscriptionMutationData>(
        context,
        ROUTES.configSubscriptions,
        {
          name: '  日常精简版  ',
          client: 'clash',
          template: { kind: 'upload', filename: '日常使用.yaml', content: templateContent },
          targetId: 'primary',
          regionLimit: 1,
        },
        randomUUID(),
      ),
      200,
    );
    assert.equal(createdOne.replayed, false);
    const first = createdOne.config;
    assert.equal(first.name, '日常精简版');
    assert.equal(first.client, 'clash');
    assert.equal(first.regionLimit, 1);
    assert.equal(first.template.filename, '日常使用.yaml');
    assert.equal(first.template.sha256.length, 64);
    assert.equal(first.target?.targetId, 'primary');
    assert.equal(first.target?.label, 'primary');
    assert.equal(first.target?.line, 13);
    assert.equal(isShortId(first.shortId), true);
    assert.ok(first.subscriptionUrl);
    assert.ok(first.providerUrl);

    // 模板目录：按客户端分组，上传后立刻可在同一客户端复用。
    const catalog = expectSuccess<ApiTemplateCatalog>(
      await getJson(context, ROUTES.templates),
    );
    assert.equal(catalog.clash.templates.length, 1);
    assert.equal(catalog.qx.templates.length, 0);
    const storedTemplate = catalog.clash.templates[0]!;
    assert.equal(storedTemplate.templateVersionId, first.templateVersionId);
    assert.equal(storedTemplate.filename, '日常使用.yaml');
    assert.equal(storedTemplate.preview.selectionMode, 'multi_select');
    assert.equal(storedTemplate.preview.selectedTargetId, null);

    // 配额内再次保存同一客户端时，可省略模板与替换项并复用该客户端最近模板和选择。
    const reusedLast = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        { name: '复用上次模板', client: 'clash', regionLimit: 3 },
        randomUUID(),
      ),
    ).config;
    assert.equal(reusedLast.templateVersionId, first.templateVersionId);
    assert.equal(reusedLast.template.filename, '日常使用.yaml');
    assert.equal(reusedLast.target?.targetId, 'primary');
    assert.equal(app.storage.templates.listTemplateVersions().length, 1);
    assert.equal(app.storage.links.listIssuedLinks({ includeRevoked: true }).length, 4);
    // 清理这条额外记录，后文继续以 first / second 两份同名配置为主。
    expectSuccess<ConfigSubscriptionDeleteData>(
      await deleteJson(
        context,
        `${ROUTES.configSubscriptions}/${reusedLast.id}`,
        {},
        randomUUID(),
      ),
    );

    // 已保存模板预览带版本信息与脱敏内容。
    const storedPreview = expectSuccess<ApiTemplatePreview>(
      await postJson(context, ROUTES.templatesPreview, {
        kind: 'stored',
        client: 'clash',
        templateVersionId: storedTemplate.templateVersionId,
        targetId: 'backup',
      }),
    );
    assert.equal(storedPreview.version.templateVersionId, first.templateVersionId);
    assert.equal(storedPreview.version.filename, '日常使用.yaml');
    assert.equal(storedPreview.selectedTargetId, 'backup');
    assert.equal(JSON.stringify(storedPreview).includes('fixture-fidelity-backup'), false);

    // 同模板同名再保存上限 5：复用已保存模板版本，不新增模板版本。
    const createdFive = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        {
          name: '日常精简版',
          client: 'clash',
          template: { kind: 'stored', templateVersionId: storedTemplate.templateVersionId },
          targetId: 'primary',
          regionLimit: 5,
        },
        randomUUID(),
      ),
    );
    const second = createdFive.config;
    assert.equal(second.name, '日常精简版');
    assert.equal(second.templateVersionId, first.templateVersionId);
    assert.equal(second.regionLimit, 5);
    assert.notEqual(second.id, first.id);
    assert.notEqual(second.shortId, first.shortId);
    assert.notEqual(second.subscriptionUrl, first.subscriptionUrl);
    assert.notEqual(second.providerUrl, first.providerUrl);
    assert.notEqual(second.subscriptionUrl, second.providerUrl);
    assert.equal(app.storage.templates.listTemplateVersions().length, 1);

    // 短编号与四个地址均可区分且互不泄漏。
    const allShortIds = [
      first.shortId,
      second.shortId,
      first.links.subscription?.shortId,
      first.links.provider?.shortId,
      second.links.subscription?.shortId,
      second.links.provider?.shortId,
    ];
    assert.equal(allShortIds.every((value) => typeof value === 'string' && isShortId(value)), true);
    assert.equal(new Set(allShortIds).size, allShortIds.length);
    const fourUrls = [
      first.subscriptionUrl!,
      first.providerUrl!,
      second.subscriptionUrl!,
      second.providerUrl!,
    ];
    assert.equal(new Set(fourUrls).size, 4);
    assert.equal(fourUrls.some((url) => /\/(?:sub)\/(?:config|provider)\//.test(url)), true);
    tokenFromUrl(first.subscriptionUrl!, 'config');
    tokenFromUrl(first.providerUrl!, 'provider');
    tokenFromUrl(second.subscriptionUrl!, 'config');
    tokenFromUrl(second.providerUrl!, 'provider');
    assert.equal(first.subscriptionUrl!.includes(first.shortId), false);

    // 列表按创建时间倒序（新建置顶），详情可按 id 读取。
    const list = expectSuccess<ConfigSubscriptionApiView[]>(
      await getJson(context, ROUTES.configSubscriptions),
    );
    assert.deepEqual(
      list.map((item) => item.id),
      [second.id, first.id],
    );
    const detail = expectSuccess<ConfigSubscriptionApiView>(
      await getJson(context, `${ROUTES.configSubscriptions}/${first.id}`),
    );
    assert.equal(detail.id, first.id);
    assert.equal(detail.subscriptionUrl, first.subscriptionUrl);

    // QX 模板按客户端独立，不影响 Clash 目录与配置。
    const qxCreated = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        {
          name: 'QX 测试',
          client: 'qx',
          template: {
            kind: 'upload',
            filename: 'qx.conf',
            content: fixtureBytes('qx/fidelity-bom-crlf.conf').toString('utf8'),
          },
          targetId: 'line:13',
          regionLimit: 2,
        },
        randomUUID(),
      ),
    );
    const catalogAfterQx = expectSuccess<ApiTemplateCatalog>(
      await getJson(context, ROUTES.templates),
    );
    assert.equal(catalogAfterQx.clash.templates.length, 1);
    assert.equal(catalogAfterQx.qx.templates.length, 1);
    assert.equal(catalogAfterQx.qx.templates[0]?.templateVersionId, qxCreated.config.templateVersionId);
    assert.equal(catalogAfterQx.clash.templates[0]?.templateVersionId, first.templateVersionId);

    // 完整配置逐字保真：仅选中 URL 字节变化（BOM、CRLF、注释、引号、path 原样保留）。
    const fullConfig = await fetchSubscription(context, first.subscriptionUrl!);
    assert.equal(fullConfig.statusCode, 200, fullConfig.body);
    assert.equal(fullConfig.headers['content-type'], 'text/yaml; charset=utf-8');
    assert.equal(fullConfig.headers['cache-control'], 'no-store');
    assert.equal(fullConfig.headers['pragma'], 'no-cache');
    assert.equal(fullConfig.headers['x-content-type-options'], 'nosniff');
    const expectedClash = Buffer.from(
      templateContent.replace(oldPrimaryUrl, first.providerUrl!),
      'utf8',
    );
    assert.deepEqual(Buffer.from(fullConfig.body), expectedClash);
    assert.equal(fullConfig.body.includes('fixture-fidelity-primary'), false);
    assert.equal(fullConfig.body.includes('fixture-fidelity-backup'), true);
    assert.equal(fullConfig.body.includes('proxy-groups'), true);

    // QX 完整配置：只替换选中行的 URL，其余参数与注释原样保留。
    const qxTemplate = fixtureBytes('qx/fidelity-bom-crlf.conf').toString('utf8');
    const qxOldUrl =
      'https://subs.proxyhub-fixture.invalid/qx/fidelity-primary.snippet?token=fixture-qx-fidelity-primary&opt=1';
    const qxFull = await fetchSubscription(context, qxCreated.config.subscriptionUrl!);
    assert.equal(qxFull.statusCode, 200, qxFull.body);
    assert.equal(qxFull.headers['content-type'], 'text/plain; charset=utf-8');
    assert.deepEqual(
      Buffer.from(qxFull.body),
      Buffer.from(qxTemplate.replace(qxOldUrl, qxCreated.config.providerUrl!), 'utf8'),
    );
    assert.equal(qxFull.body.includes('fixture-qx-fidelity-backup'), true);
    assert.equal(qxFull.body.includes('enabled=true'), true);

    // 跨资源令牌隔离：完整配置令牌不能读取专属节点，反之亦然。
    const configToken = tokenFromUrl(first.subscriptionUrl!, 'config');
    const providerToken = tokenFromUrl(first.providerUrl!, 'provider');
    assert.equal((await fetchSubscription(context, `/sub/provider/${configToken}`)).statusCode, 404);
    assert.equal((await fetchSubscription(context, `/sub/config/${providerToken}`)).statusCode, 404);
    assert.equal((await fetchSubscription(context, `/sub/clash/${configToken}`)).statusCode, 404);

    // 更换模板只作用于新订阅：旧配置仍使用原模板版本与原内容。
    const travelCreated = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        {
          name: '出差使用',
          client: 'clash',
          template: {
            kind: 'upload',
            filename: 'path-explicit.yaml',
            content: fixtureBytes('clash/path-explicit.yaml').toString('utf8'),
          },
          targetId: 'main',
          regionLimit: 3,
        },
        randomUUID(),
      ),
    );
    const catalogAfterTravel = expectSuccess<ApiTemplateCatalog>(
      await getJson(context, ROUTES.templates),
    );
    assert.equal(catalogAfterTravel.clash.templates.length, 2);
    assert.equal(
      catalogAfterTravel.clash.templates[0]?.templateVersionId,
      travelCreated.config.templateVersionId,
    );
    const firstAfterTemplateChange = expectSuccess<ConfigSubscriptionApiView>(
      await getJson(context, `${ROUTES.configSubscriptions}/${first.id}`),
    );
    assert.equal(firstAfterTemplateChange.templateVersionId, first.templateVersionId);
    assert.equal(firstAfterTemplateChange.subscriptionUrl, first.subscriptionUrl);
    const unchangedFull = await fetchSubscription(context, first.subscriptionUrl!);
    assert.deepEqual(Buffer.from(unchangedFull.body), expectedClash);
    assert.equal(unchangedFull.body.includes(travelCreated.config.providerUrl!), false);

    // 未配置访问基址时不能创建（503 BASE_URL_REQUIRED），且不落盘任何模板/配置/链接/幂等记录。
    const noBaseRoot = mkdtempSync(path.join(tmpdir(), 'proxyhub-configs-nobase-'));
    try {
      const noBaseApp = await openApp(noBaseRoot, null);
      try {
        const headers = await loginHeaders(noBaseApp, null);
        const requestId = randomUUID();
        const response = await noBaseApp.inject({
          method: 'POST',
          url: ROUTES.configSubscriptions,
          headers: { ...headers, 'idempotency-key': requestId },
          payload: {
            name: '无基址',
            client: 'clash',
            template: { kind: 'upload', filename: 'multi-provider.yaml', content: templateContent },
            targetId: 'primary',
            regionLimit: 1,
          },
        });
        assert.equal(response.statusCode, 503, response.body);
        assert.equal((response.json() as ApiFailure).error.code, 'BASE_URL_REQUIRED');
        assert.equal(noBaseApp.storage.templates.listTemplateVersions().length, 0);
        assert.equal(noBaseApp.storage.configs.listConfigSubscriptions({ includeDeleted: true }).length, 0);
        assert.equal(noBaseApp.storage.links.listIssuedLinks({ includeRevoked: true }).length, 0);
        assert.equal(
          noBaseApp.storage.idempotency.getIdempotencyRecord({
            requestId,
            method: 'POST',
            path: '/api/config-subscriptions',
          }),
          null,
        );
        const templateDir = path.join(noBaseRoot, 'data', 'templates');
        assert.deepEqual(readdirSync(path.join(noBaseRoot, 'data', 'templates')), []);
        assert.equal(templateDir.length > 0, true);
      } finally {
        await noBaseApp.close();
      }
    } finally {
      rmSync(noBaseRoot, { recursive: true, force: true });
    }
  } finally {
    await context.dispose();
  }
});

test('独立刷新专属节点列表、首页上限 10 与重启保持原配置（验收 05 / 07 / 12）', async () => {
  const context = await createContext();
  try {
    const { app } = context;
    seedPublishedNodes(app.storage, 'batch-1');

    const configOne = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        {
          name: '日常精简版',
          client: 'clash',
          template: {
            kind: 'upload',
            filename: 'multi-provider.yaml',
            content: fixtureBytes('clash/multi-provider.yaml').toString('utf8'),
          },
          targetId: 'daily',
          regionLimit: 1,
        },
        randomUUID(),
      ),
    ).config;
    const configFive = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        {
          name: '日常完整版',
          client: 'clash',
          template: { kind: 'stored', templateVersionId: configOne.templateVersionId },
          targetId: 'daily',
          regionLimit: 5,
        },
        randomUUID(),
      ),
    ).config;

    const providerOneBefore = await fetchSubscription(context, configOne.providerUrl!);
    assert.equal(providerOneBefore.statusCode, 200);
    assert.equal(providerOneBefore.body.includes('东京 01'), true);
    assert.equal(providerOneBefore.body.includes('东京 02'), false);
    assert.equal(providerOneBefore.body.includes('洛杉矶 01'), true);
    assert.equal(providerOneBefore.body.includes('洛杉矶 02'), false);

    const providerFiveBefore = await fetchSubscription(context, configFive.providerUrl!);
    assert.equal(providerFiveBefore.statusCode, 200);
    assert.equal(providerFiveBefore.body.includes('东京 01'), true);
    assert.equal(providerFiveBefore.body.includes('东京 02'), true);
    assert.equal(providerFiveBefore.body.includes('东京 03'), true);
    assert.equal(providerFiveBefore.body.includes('洛杉矶 03'), true);

    const fullOneBefore = await fetchSubscription(context, configOne.subscriptionUrl!);
    const fullFiveBefore = await fetchSubscription(context, configFive.subscriptionUrl!);
    assert.equal(fullOneBefore.statusCode, 200);
    assert.equal(fullFiveBefore.statusCode, 200);
    assert.equal(fullOneBefore.body.includes(configOne.providerUrl!), true);
    assert.equal(fullFiveBefore.body.includes(configFive.providerUrl!), true);
    assert.equal(fullOneBefore.body.includes(configFive.providerUrl!), false);

    // 首页调到 10，不改变任何已保存配置及其专属节点上限。
    app.storage.preferences.setHomeRegionLimit({ regionLimit: 10, updatedAt: T0 });
    const listAfterHomeTen = expectSuccess<ConfigSubscriptionApiView[]>(
      await getJson(context, ROUTES.configSubscriptions),
    );
    assert.deepEqual(
      listAfterHomeTen.map((item) => [item.id, item.regionLimit]).sort(),
      [
        [configOne.id, 1],
        [configFive.id, 5],
      ].sort(),
    );
    const providerOneAfterTen = await fetchSubscription(context, configOne.providerUrl!);
    assert.equal(providerOneAfterTen.body, providerOneBefore.body);
    const providerFiveAfterTen = await fetchSubscription(context, configFive.providerUrl!);
    assert.equal(providerFiveAfterTen.body, providerFiveBefore.body);

    // 新排名同步改变各自专属节点列表（分别按 1 和 5 取值），不增加检测次数。
    const tasksBefore = app.storage.tasks.listTasks().length;
    publishRegions(app.storage, 'batch-2', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-jp', nodeKey: 'jp-3', name: '东京 03', egressIp: '203.0.113.13', latencyMs: 10 },
          { sourceId: 'src-jp', nodeKey: 'jp-1', name: '东京 01', egressIp: '203.0.113.11', latencyMs: 25 },
          { sourceId: 'src-jp', nodeKey: 'jp-2', name: '东京 02', egressIp: '203.0.113.12', latencyMs: 35 },
        ],
      },
      {
        regionCode: 'us',
        nodes: [
          { sourceId: 'src-us', nodeKey: 'us-2', name: '洛杉矶 02', egressIp: '203.0.113.22', latencyMs: 15 },
          { sourceId: 'src-us', nodeKey: 'us-1', name: '洛杉矶 01', egressIp: '203.0.113.21', latencyMs: 30 },
          { sourceId: 'src-us', nodeKey: 'us-3', name: '洛杉矶 03', egressIp: '203.0.113.23', latencyMs: 45 },
        ],
      },
    ]);
    const providerOneNew = await fetchSubscription(context, configOne.providerUrl!);
    assert.equal(providerOneNew.statusCode, 200);
    const oneNames = providerOneNew.body; // Clash YAML
    assert.equal(oneNames.includes('东京 03'), true);
    assert.equal(oneNames.includes('东京 01'), false);
    assert.equal(oneNames.includes('洛杉矶 02'), true);
    assert.equal(oneNames.includes('洛杉矶 01'), false);
    const providerFiveNew = await fetchSubscription(context, configFive.providerUrl!);
    assert.equal(providerFiveNew.statusCode, 200);
    assert.equal(providerFiveNew.body.includes('东京 03'), true);
    assert.equal(providerFiveNew.body.includes('东京 01'), true);
    assert.equal(providerFiveNew.body.includes('东京 02'), true);
    assert.equal(providerFiveNew.body.includes('洛杉矶 02'), true);
    assert.equal(providerFiveNew.body.includes('洛杉矶 03'), true);

    // 完整配置内容与地址不变（仍指向专属节点地址）。
    const fullOneAfter = await fetchSubscription(context, configOne.subscriptionUrl!);
    const fullFiveAfter = await fetchSubscription(context, configFive.subscriptionUrl!);
    assert.equal(fullOneAfter.body, fullOneBefore.body);
    assert.equal(fullFiveAfter.body, fullFiveBefore.body);
    assert.equal(app.storage.tasks.listTasks().length, tasksBefore);
    assert.equal(app.storage.preferences.getHomePreferences().regionLimit, 10);

    // 重启后原配置、短编号与四个地址保持可读取。
    await app.close();
    const reopened = await openApp(context.root, BASE_URL, { initialize: false });
    context.app = reopened;
    context.headers = await loginHeaders(reopened, BASE_URL);
    const listAfterRestart = expectSuccess<ConfigSubscriptionApiView[]>(
      await getJson(context, ROUTES.configSubscriptions),
    );
    const oneAfterRestart = listAfterRestart.find((item) => item.id === configOne.id);
    const fiveAfterRestart = listAfterRestart.find((item) => item.id === configFive.id);
    assert.ok(oneAfterRestart);
    assert.ok(fiveAfterRestart);
    assert.equal(oneAfterRestart.shortId, configOne.shortId);
    assert.equal(oneAfterRestart.subscriptionUrl, configOne.subscriptionUrl);
    assert.equal(oneAfterRestart.providerUrl, configOne.providerUrl);
    assert.equal(oneAfterRestart.regionLimit, 1);
    assert.equal(fiveAfterRestart.shortId, configFive.shortId);
    assert.equal(fiveAfterRestart.subscriptionUrl, configFive.subscriptionUrl);
    assert.equal(fiveAfterRestart.providerUrl, configFive.providerUrl);
    assert.equal(fiveAfterRestart.regionLimit, 5);
    assert.equal(
      (await fetchSubscription(context, configOne.subscriptionUrl!)).body,
      fullOneBefore.body,
    );
    assert.equal(
      (await fetchSubscription(context, configFive.providerUrl!)).body,
      providerFiveNew.body,
    );
    assert.equal(reopened.storage.preferences.getHomePreferences().regionLimit, 10);
  } finally {
    await context.dispose();
  }
});

test('改名保留地址、删除只撤销选中配置及专属地址、多标签首页偏好与同名独立（验收 07 / 10 / 11 / 12）', async () => {
  const context = await createContext();
  try {
    const { app } = context;
    seedPublishedNodes(app.storage, 'batch-1');
    const templateContent = fixtureBytes('clash/multi-provider.yaml').toString('utf8');

    const createRequestIdOne = randomUUID();
    const createBodyOne = {
      name: '同名配置',
      client: 'clash',
      template: { kind: 'upload', filename: 'multi-provider.yaml', content: templateContent },
      targetId: 'daily',
      regionLimit: 1,
    };
    const createdOne = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(context, ROUTES.configSubscriptions, createBodyOne, createRequestIdOne),
    );
    const createdTwo = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        {
          name: '同名配置',
          client: 'clash',
          template: { kind: 'stored', templateVersionId: createdOne.config.templateVersionId },
          targetId: 'daily',
          regionLimit: 5,
        },
        randomUUID(),
      ),
    );
    const first = createdOne.config;
    const second = createdTwo.config;
    assert.notEqual(first.shortId, second.shortId);
    assert.notEqual(first.id, second.id);

    // 快捷地址作为对照：删除配置不得影响快捷地址。
    const quick = expectSuccess<{ link: { id: string; url: string } }>(
      await postJson(
        context,
        ROUTES.linksQuick,
        { client: 'clash', regionLimit: 1 },
        randomUUID(),
      ),
    );
    assert.equal((await fetchSubscription(context, quick.link.url)).statusCode, 200);

    // 复制失败重试同一地址：重复读取不生成新令牌。
    const linkCountBefore = app.storage.links.listIssuedLinks({ includeRevoked: true }).length;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const detail = expectSuccess<ConfigSubscriptionApiView>(
        await getJson(context, `${ROUTES.configSubscriptions}/${first.id}`),
      );
      assert.equal(detail.subscriptionUrl, first.subscriptionUrl);
      assert.equal(detail.providerUrl, first.providerUrl);
      assert.equal(detail.shortId, first.shortId);
    }
    assert.equal(
      app.storage.links.listIssuedLinks({ includeRevoked: true }).length,
      linkCountBefore,
    );

    // 改名只改显示名称，保留短编号、四个地址与完整配置内容。
    const fullBeforeRename = await fetchSubscription(context, first.subscriptionUrl!);
    const renameRequestId = randomUUID();
    const renamed = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        `${ROUTES.configSubscriptions}/${first.id}/rename`,
        { name: '  已改名  ' },
        renameRequestId,
      ),
    );
    assert.equal(renamed.replayed, false);
    assert.equal(renamed.config.name, '已改名');
    assert.equal(renamed.config.shortId, first.shortId);
    assert.equal(renamed.config.subscriptionUrl, first.subscriptionUrl);
    assert.equal(renamed.config.providerUrl, first.providerUrl);
    assert.equal(renamed.config.regionLimit, 1);
    assert.equal(
      (await fetchSubscription(context, first.subscriptionUrl!)).body,
      fullBeforeRename.body,
    );

    // 相同操作标识重放返回同一结果；不同内容冲突；空白/超长/控制字符名称被拒绝。
    const renameReplay = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        `${ROUTES.configSubscriptions}/${first.id}/rename`,
        { name: '已改名' },
        renameRequestId,
      ),
    );
    assert.equal(renameReplay.replayed, true);
    assert.equal(renameReplay.config.id, first.id);
    expectFailure(
      await postJson(
        context,
        `${ROUTES.configSubscriptions}/${first.id}/rename`,
        { name: '另一个名称' },
        renameRequestId,
      ),
      409,
      'REQUEST_ID_CONFLICT',
    );
    for (const badName of ['   ', '名'.repeat(61), '坏\u0007名']) {
      expectFailure(
        await postJson(
          context,
          `${ROUTES.configSubscriptions}/${first.id}/rename`,
          { name: badName },
          randomUUID(),
        ),
        400,
        'INVALID_REQUEST',
      );
    }
    // 长度边界：1 个与 60 个字符均可。
    const maxName = '甲'.repeat(60);
    const renamedMax = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        `${ROUTES.configSubscriptions}/${second.id}/rename`,
        { name: maxName },
        randomUUID(),
      ),
    );
    assert.equal(renamedMax.config.name, maxName);
    const renamedSingle = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        `${ROUTES.configSubscriptions}/${second.id}/rename`,
        { name: '乙' },
        randomUUID(),
      ),
    );
    assert.equal(renamedSingle.config.name, '乙');

    // 另一标签页修改首页偏好，不覆盖新记录、不改变已有配置上限。
    app.storage.preferences.setHomeRegionLimit({ regionLimit: 10, updatedAt: T0 });
    const createdThird = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        {
          name: '另一标签页新增',
          client: 'clash',
          template: { kind: 'stored', templateVersionId: first.templateVersionId },
          targetId: 'daily',
          regionLimit: 10,
        },
        randomUUID(),
      ),
    ).config;
    app.storage.preferences.setHomeRegionLimit({ regionLimit: 3, updatedAt: T0 });
    const listBeforeDelete = expectSuccess<ConfigSubscriptionApiView[]>(
      await getJson(context, ROUTES.configSubscriptions),
    );
    assert.deepEqual(
      listBeforeDelete.map((item) => item.id).sort(),
      [first.id, second.id, createdThird.id].sort(),
    );
    assert.equal(listBeforeDelete.find((item) => item.id === first.id)?.regionLimit, 1);
    assert.equal(listBeforeDelete.find((item) => item.id === second.id)?.regionLimit, 5);
    assert.equal(listBeforeDelete.find((item) => item.id === createdThird.id)?.regionLimit, 10);

    // 删除选中配置：只撤销该配置与专属节点地址，其他配置与快捷地址继续可用。
    const otherProviderBefore = await fetchSubscription(context, second.providerUrl!);
    const otherFullBefore = await fetchSubscription(context, second.subscriptionUrl!);
    const deleteRequestId = randomUUID();
    const deletion = expectSuccess<ConfigSubscriptionDeleteData>(
      await deleteJson<ConfigSubscriptionDeleteData>(
        context,
        `${ROUTES.configSubscriptions}/${first.id}`,
        { reason: 'user_deleted' },
        deleteRequestId,
      ),
    );
    assert.equal(deletion.alreadyDeleted, false);
    assert.equal(deletion.replayed, false);
    assert.equal(deletion.config.id, first.id);
    assert.notEqual(deletion.config.deletedAt, null);
    assert.deepEqual(
      deletion.revokedLinkIds.slice().sort(),
      [first.links.subscription!.id, first.links.provider!.id].sort(),
    );
    assert.equal((await fetchSubscription(context, first.subscriptionUrl!)).statusCode, 404);
    assert.equal((await fetchSubscription(context, first.providerUrl!)).statusCode, 404);
    assert.equal((await fetchSubscription(context, second.subscriptionUrl!)).statusCode, 200);
    assert.equal((await fetchSubscription(context, second.providerUrl!)).statusCode, 200);
    assert.equal((await fetchSubscription(context, second.subscriptionUrl!)).body, otherFullBefore.body);
    assert.equal((await fetchSubscription(context, second.providerUrl!)).body, otherProviderBefore.body);
    assert.equal((await fetchSubscription(context, quick.link.url)).statusCode, 200);
    assert.equal(
      (await getJson(context, `${ROUTES.configSubscriptions}/${first.id}`)).statusCode,
      404,
    );
    assert.equal(
      expectFailure(
        await postJson(
          context,
          `${ROUTES.configSubscriptions}/${first.id}/rename`,
          { name: '已删除改名' },
          randomUUID(),
        ),
        410,
        'RESOURCE_REVOKED',
      ).code,
      'RESOURCE_REVOKED',
    );

    // 已发链接列表中记录失效状态，但不泄露令牌字段。
    const revokedLinks = expectSuccess<
      Array<{
        id: string;
        kind: string;
        status: string;
        valid: boolean;
        url: string | null;
        configSubscriptionId: string | null;
      }>
    >(await getJson(context, `${ROUTES.links}?configSubscriptionId=${first.id}&includeRevoked=true`));
    assert.equal(revokedLinks.length, 2);
    assert.equal(revokedLinks.every((link) => link.status === 'revoked' && !link.valid), true);
    assert.equal('token' in (revokedLinks[0] as Record<string, unknown>), false);

    // 重复删除（不同操作标识）幂等且不产生新撤销；相同标识重放返回首次结果。
    const revokedCountBefore = app.storage.links
      .listRevocationRecords({ resourceType: 'issued_link' })
      .length;
    const deleteReplay = expectSuccess<ConfigSubscriptionDeleteData>(
      await deleteJson<ConfigSubscriptionDeleteData>(
        context,
        `${ROUTES.configSubscriptions}/${first.id}`,
        { reason: 'user_deleted' },
        deleteRequestId,
      ),
    );
    assert.equal(deleteReplay.replayed, true);
    assert.equal(deleteReplay.alreadyDeleted, false);
    assert.deepEqual(deleteReplay.revokedLinkIds, deletion.revokedLinkIds);
    const deleteAgain = expectSuccess<ConfigSubscriptionDeleteData>(
      await deleteJson<ConfigSubscriptionDeleteData>(
        context,
        `${ROUTES.configSubscriptions}/${first.id}`,
        {},
        randomUUID(),
      ),
    );
    assert.equal(deleteAgain.alreadyDeleted, true);
    assert.equal(deleteAgain.replayed, false);
    assert.deepEqual(deleteAgain.revokedLinkIds, []);
    assert.equal(
      app.storage.links.listRevocationRecords({ resourceType: 'issued_link' }).length,
      revokedCountBefore,
    );

    // 删除后迟到重试：相同操作标识与请求内容返回 410，不重建配置、模板或令牌。
    const configCountBeforeLate = app.storage.configs.listConfigSubscriptions({
      includeDeleted: true,
    }).length;
    const templateCountBeforeLate = app.storage.templates.listTemplateVersions().length;
    const linkCountBeforeLate = app.storage.links.listIssuedLinks({ includeRevoked: true }).length;
    expectFailure(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        createBodyOne,
        createRequestIdOne,
      ),
      410,
      'RESOURCE_REVOKED',
    );
    assert.equal(
      app.storage.configs.listConfigSubscriptions({ includeDeleted: true }).length,
      configCountBeforeLate,
    );
    assert.equal(
      app.storage.templates.listTemplateVersions().length,
      templateCountBeforeLate,
    );
    assert.equal(
      app.storage.links.listIssuedLinks({ includeRevoked: true }).length,
      linkCountBeforeLate,
    );
    assert.notEqual(app.storage.configs.getConfigSubscription(first.id)?.deletedAt, null);
    assert.equal((await fetchSubscription(context, first.subscriptionUrl!)).statusCode, 404);
    assert.equal((await fetchSubscription(context, first.providerUrl!)).statusCode, 404);

    // 删除后另一标签页改首页偏好，新记录保留、已删除记录不复活。
    app.storage.preferences.setHomeRegionLimit({ regionLimit: 10, updatedAt: T0 });
    const listAfterPrefChange = expectSuccess<ConfigSubscriptionApiView[]>(
      await getJson(context, ROUTES.configSubscriptions),
    );
    assert.deepEqual(
      listAfterPrefChange.map((item) => item.id).sort(),
      [second.id, createdThird.id].sort(),
    );
    assert.equal(listAfterPrefChange.some((item) => item.id === first.id), false);
    assert.equal(listAfterPrefChange.find((item) => item.id === second.id)?.regionLimit, 5);
    assert.equal(listAfterPrefChange.find((item) => item.id === createdThird.id)?.regionLimit, 10);
    assert.equal(app.storage.configs.listConfigSubscriptions().length, 2);
    assert.notEqual(app.storage.configs.getConfigSubscription(first.id)?.deletedAt, null);

    // 同名同模板重建得到新标识、新短编号与新地址；旧地址继续失效。
    const recreated = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        {
          name: '同名配置',
          client: 'clash',
          template: { kind: 'stored', templateVersionId: first.templateVersionId },
          targetId: 'daily',
          regionLimit: 1,
        },
        randomUUID(),
      ),
    ).config;
    assert.notEqual(recreated.id, first.id);
    assert.notEqual(recreated.shortId, first.shortId);
    assert.notEqual(recreated.subscriptionUrl, first.subscriptionUrl);
    assert.notEqual(recreated.providerUrl, first.providerUrl);
    assert.equal((await fetchSubscription(context, recreated.subscriptionUrl!)).statusCode, 200);
    assert.equal((await fetchSubscription(context, first.subscriptionUrl!)).statusCode, 404);

    // 取消删除由客户端处理：不调用删除时保持原样（此处校验未知/未选中记录不受影响）。
    assert.equal(
      (await fetchSubscription(context, second.subscriptionUrl!)).statusCode,
      200,
    );
    expectFailure(
      await deleteJson(context, `${ROUTES.configSubscriptions}/missing-id`, {}, randomUUID()),
      404,
      'NOT_FOUND',
    );
  } finally {
    await context.dispose();
  }
});

test('创建幂等、超时核对、并发重复提交与原子回滚（验收 01 / 10 / 11）', async () => {
  const context = await createContext();
  try {
    const { app } = context;
    const templateContent = fixtureBytes('clash/multi-provider.yaml').toString('utf8');
    const requestId = randomUUID();
    const body = {
      name: '幂等配置',
      client: 'clash',
      template: { kind: 'upload', filename: 'multi-provider.yaml', content: templateContent },
      targetId: 'daily',
      regionLimit: 3,
    };

    const firstResponse = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(context, ROUTES.configSubscriptions, body, requestId),
    );
    assert.equal(firstResponse.replayed, false);
    assert.equal(app.storage.configs.listConfigSubscriptions({ includeDeleted: true }).length, 1);
    assert.equal(app.storage.links.listIssuedLinks({ includeRevoked: true }).length, 2);
    assert.equal(app.storage.templates.listTemplateVersions().length, 1);
    const templateFilesBefore = readdirSync(path.join(context.dataDir, 'templates')).length;
    assert.equal(templateFilesBefore, 1);

    // 模拟提交后丢失响应：使用同一操作标识与请求内容核对，只得到同一记录。
    const replay = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(context, ROUTES.configSubscriptions, body, requestId),
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.config.id, firstResponse.config.id);
    assert.equal(replay.config.shortId, firstResponse.config.shortId);
    assert.equal(replay.config.subscriptionUrl, firstResponse.config.subscriptionUrl);
    assert.equal(replay.config.providerUrl, firstResponse.config.providerUrl);
    assert.equal(replay.config.links.subscription?.id, firstResponse.config.links.subscription?.id);
    assert.equal(replay.config.links.provider?.id, firstResponse.config.links.provider?.id);
    assert.equal(app.storage.configs.listConfigSubscriptions({ includeDeleted: true }).length, 1);
    assert.equal(app.storage.links.listIssuedLinks({ includeRevoked: true }).length, 2);
    assert.equal(app.storage.templates.listTemplateVersions().length, 1);
    assert.equal(readdirSync(path.join(context.dataDir, 'templates')).length, templateFilesBefore);

    // 相同操作标识不同请求内容冲突，不产生第二条记录或模板。
    expectFailure(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        { ...body, regionLimit: 5 },
        requestId,
      ),
      409,
      'REQUEST_ID_CONFLICT',
    );
    expectFailure(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        { ...body, name: '另一个名字' },
        requestId,
      ),
      409,
      'REQUEST_ID_CONFLICT',
    );
    assert.equal(app.storage.configs.listConfigSubscriptions({ includeDeleted: true }).length, 1);
    assert.equal(app.storage.templates.listTemplateVersions().length, 1);

    // 并发重复提交：只产生一条记录。
    const concurrentRequestId = randomUUID();
    const concurrentResults = await Promise.all([
      postJson<ConfigSubscriptionMutationData>(
        context,
        ROUTES.configSubscriptions,
        { ...body, name: '并发配置' },
        concurrentRequestId,
      ),
      postJson<ConfigSubscriptionMutationData>(
        context,
        ROUTES.configSubscriptions,
        { ...body, name: '并发配置' },
        concurrentRequestId,
      ),
    ]);
    const concurrentData = concurrentResults.map((result) =>
      expectSuccess<ConfigSubscriptionMutationData>(result),
    );
    assert.equal(concurrentData[0]!.config.id, concurrentData[1]!.config.id);
    assert.equal(
      concurrentData.filter((item) => item.replayed === false).length +
        concurrentData.filter((item) => item.replayed === true).length,
      2,
    );
    assert.equal(app.storage.configs.listConfigSubscriptions({ includeDeleted: true }).length, 2);
    assert.equal(app.storage.links.listIssuedLinks({ includeRevoked: true }).length, 4);

    // 请求标识格式无效由统一中间件拒绝。
    expectFailure(
      await postJson(context, ROUTES.configSubscriptions, body, 'not-a-uuid'),
      400,
      'INVALID_REQUEST_ID',
    );
  } finally {
    await context.dispose();
  }
});

test('名称、上限、模板参数校验与错误不泄露敏感内容（验收 03 / 11）', async () => {
  const context = await createContext();
  try {
    const { app } = context;
    const templateContent = fixtureBytes('clash/multi-provider.yaml').toString('utf8');
    const baseBody = {
      name: '校验配置',
      client: 'clash',
      template: { kind: 'upload', filename: 'multi-provider.yaml', content: templateContent },
      targetId: 'daily',
      regionLimit: 1,
    };

    // 空白名称、超长名称、控制字符。
    for (const badName of ['', '   ', '名'.repeat(61), '名\u0000字', 123]) {
      expectFailure(
        await postJson(context, ROUTES.configSubscriptions, { ...baseBody, name: badName }, randomUUID()),
        400,
        'INVALID_REQUEST',
      );
    }
    // 1 个字符与 60 个字符边界可保存（名称去首尾空格）。
    const single = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        { ...baseBody, name: ' 甲 ', targetId: 'daily' },
        randomUUID(),
      ),
    );
    assert.equal(single.config.name, '甲');
    const maxLength = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        {
          ...baseBody,
          name: ` ${'乙'.repeat(60)} `,
          template: { kind: 'stored', templateVersionId: single.config.templateVersionId },
        },
        randomUUID(),
      ),
    );
    assert.equal(maxLength.config.name, '乙'.repeat(60));

    // 无效上限：0、负数、小数、字符串、空、溢出。
    for (const badLimit of [0, -1, 1.5, '5', null, Number.MAX_SAFE_INTEGER + 1, 1e309]) {
      const error = expectFailure(
        await postJson(
          context,
          ROUTES.configSubscriptions,
          { ...baseBody, regionLimit: badLimit },
          randomUUID(),
        ),
        400,
        'INVALID_LIMIT',
      );
      assert.equal(error.code, 'INVALID_LIMIT');
    }
    expectFailure(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        { ...baseBody, regionLimit: undefined },
        randomUUID(),
      ),
      400,
      'INVALID_LIMIT',
    );

    // 客户端、模板与替换项错误。
    expectFailure(
      await postJson(context, ROUTES.configSubscriptions, { ...baseBody, client: 'singbox' }, randomUUID()),
      400,
      'INVALID_REQUEST',
    );
    const noTemplate = expectFailure(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        { name: '缺少模板', client: 'qx', regionLimit: 1 },
        randomUUID(),
      ),
      400,
      'INVALID_REQUEST',
    );
    assert.equal((noTemplate.details as { reason?: string }).reason, 'template_required');
    expectFailure(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        { ...baseBody, template: { kind: 'stored', templateVersionId: 'missing-template' } },
        randomUUID(),
      ),
      404,
      'NOT_FOUND',
    );
    expectFailure(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        {
          ...baseBody,
          client: 'qx',
          template: { kind: 'stored', templateVersionId: single.config.templateVersionId },
        },
        randomUUID(),
      ),
      400,
      'INVALID_REQUEST',
    );
    // 多项未选择替换项 -> target_required；未知替换项 -> unknown_target。
    const targetMissing = expectFailure(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        { ...baseBody, template: { kind: 'stored', templateVersionId: single.config.templateVersionId }, targetId: undefined },
        randomUUID(),
      ),
      400,
      'INVALID_REQUEST',
    );
    assert.equal((targetMissing.details as { reason?: string }).reason, 'target_required');
    const targetUnknown = expectFailure(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        { ...baseBody, template: { kind: 'stored', templateVersionId: single.config.templateVersionId }, targetId: 'nope' },
        randomUUID(),
      ),
      400,
      'INVALID_REQUEST',
    );
    assert.equal((targetUnknown.details as { reason?: string }).reason, 'unknown_target');

    // 无效模板阻止保存；不创建模板版本、配置或链接。
    const versionsBefore = app.storage.templates.listTemplateVersions().length;
    const configsBefore = app.storage.configs.listConfigSubscriptions({ includeDeleted: true }).length;
    const linksBefore = app.storage.links.listIssuedLinks({ includeRevoked: true }).length;
    for (const [file, reason] of [
      ['reject-no-target.yaml', 'no_target'],
      ['reject-duplicate-key.yaml', 'duplicate_key'],
      ['reject-shared-reference.yaml', 'shared_reference_ambiguity'],
      ['reject-sensitive-headers.yaml', 'sensitive_headers'],
    ] as const) {
      const error = expectFailure(
        await postJson(
          context,
          ROUTES.configSubscriptions,
          {
            ...baseBody,
            template: {
              kind: 'upload',
              filename: file,
              content: fixtureBytes(`clash/${file}`).toString('utf8'),
            },
          },
          randomUUID(),
        ),
        400,
        'INVALID_REQUEST',
      );
      assert.equal((error.details as { reason?: string }).reason, reason);
      assert.equal(error.message.includes('https://'), false);
      assert.equal(error.message.includes('fixture-'), false);
    }
    assert.equal(app.storage.templates.listTemplateVersions().length, versionsBefore);
    assert.equal(
      app.storage.configs.listConfigSubscriptions({ includeDeleted: true }).length,
      configsBefore,
    );
    assert.equal(
      app.storage.links.listIssuedLinks({ includeRevoked: true }).length,
      linksBefore,
    );

    // DNS 共享引用模板可保存，省略 targetId 时自动选中唯一 HTTP 集合。
    const dnsTemplate = fixtureBytes('clash/dns-shared-reference.yaml').toString('utf8');
    const autoCreated = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(
        context,
        ROUTES.configSubscriptions,
        {
          name: '自动选中',
          client: 'clash',
          template: {
            kind: 'upload',
            filename: 'dns-shared-reference.yaml',
            content: dnsTemplate,
          },
          regionLimit: 1,
        },
        randomUUID(),
      ),
    );
    assert.equal(autoCreated.config.target?.targetId, 'main');
    assert.deepEqual(autoCreated.config.replacements, { targetId: 'main' });
    assert.ok(autoCreated.config.subscriptionUrl);
    assert.ok(autoCreated.config.providerUrl);
    const rendered = await fetchSubscription(context, autoCreated.config.subscriptionUrl);
    assert.equal(rendered.statusCode, 200);
    assert.equal(
      rendered.body,
      dnsTemplate.replace(
        'https://subs.proxyhub-fixture.invalid/clash/dns-fixture.yaml',
        autoCreated.config.providerUrl,
      ),
    );
  } finally {
    await context.dispose();
  }
});

test('模板与配置订阅管理接口受管理员会话与跨站来源校验保护（验收 10）', async () => {
  const context = await createContext();
  try {
    const { app } = context;
    const anonymousHeaders = { 'content-type': 'application/json' };
    const readRoutes: string[] = [
      ROUTES.templates,
      ROUTES.configSubscriptions,
      `${ROUTES.configSubscriptions}/missing-id`,
    ];
    for (const url of readRoutes) {
      const response = await app.inject({ method: 'GET', url, headers: anonymousHeaders });
      assert.equal(response.statusCode, 401, url);
      assert.equal((response.json() as ApiFailure).error.code, 'UNAUTHORIZED');
    }
    const previewResponse = await app.inject({
      method: 'POST',
      url: ROUTES.templatesPreview,
      headers: { ...anonymousHeaders, origin: BASE_URL },
      payload: { kind: 'upload', client: 'clash', filename: 'x.yaml', content: 'x' },
    });
    assert.equal(previewResponse.statusCode, 401);
    assert.equal((previewResponse.json() as ApiFailure).error.code, 'UNAUTHORIZED');

    const createBody = createUploadPayload();
    const noOriginHeaders = { ...context.headers };
    delete noOriginHeaders['origin'];
    const csrfCreate = await app.inject({
      method: 'POST',
      url: ROUTES.configSubscriptions,
      headers: noOriginHeaders,
      payload: createBody,
    });
    assert.equal(csrfCreate.statusCode, 403);
    assert.equal((csrfCreate.json() as ApiFailure).error.code, 'CSRF_REJECTED');
    assert.equal(app.storage.configs.listConfigSubscriptions({ includeDeleted: true }).length, 0);

    const crossOrigin = await app.inject({
      method: 'POST',
      url: ROUTES.configSubscriptions,
      headers: { ...context.headers, origin: 'https://evil.example.com' },
      payload: createBody,
    });
    assert.equal(crossOrigin.statusCode, 403);
    assert.equal((crossOrigin.json() as ApiFailure).error.code, 'CSRF_REJECTED');

    const crossOriginDelete = await app.inject({
      method: 'DELETE',
      url: `${ROUTES.configSubscriptions}/missing-id`,
      headers: { ...context.headers, origin: 'https://evil.example.com' },
      payload: {},
    });
    assert.equal(crossOriginDelete.statusCode, 403);
    assert.equal((crossOriginDelete.json() as ApiFailure).error.code, 'CSRF_REJECTED');

    // 管理员登录后可正常创建；响应不缓存；错误与日志不回显令牌或模板凭据。
    const created = expectSuccess<ConfigSubscriptionMutationData>(
      await postJson(context, ROUTES.configSubscriptions, createBody, randomUUID()),
    );
    const token = tokenFromUrl(created.config.subscriptionUrl!, 'config');
    const listResponse = await getJson<ConfigSubscriptionApiView[]>(
      context,
      ROUTES.configSubscriptions,
    );
    assert.equal(listResponse.headers['cache-control'], 'no-store');
    assert.equal(listResponse.statusCode, 200);
    const responseToken = tokenFromUrl(
      expectSuccess<ConfigSubscriptionApiView[]>(listResponse)[0]!.subscriptionUrl!,
      'config',
    );
    assert.equal(responseToken, token);
    const serializedLinks = JSON.stringify(expectSuccess<ConfigSubscriptionApiView[]>(listResponse));
    assert.equal(serializedLinks.includes('"token"'), false);

    // 订阅令牌不能作为管理会话读取管理接口。
    const withSubCookie = await app.inject({
      method: 'GET',
      url: ROUTES.configSubscriptions,
      headers: { cookie: `proxyhub_session=${token}` },
    });
    assert.equal(withSubCookie.statusCode, 401);
    assert.equal((withSubCookie.json() as ApiFailure).error.code, 'UNAUTHORIZED');
  } finally {
    await context.dispose();
  }
});
