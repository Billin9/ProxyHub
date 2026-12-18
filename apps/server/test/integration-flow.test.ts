import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  ROUTES,
  type ApiChangeLinkPreviewResult,
  type ApiFailure,
  type ApiHomeSnapshot,
  type ApiSourceActionResult,
  type ApiSourceItem,
  type ApiSuccess,
  type ApiSourceUpdateTask,
  type ConfigSubscriptionDeleteData,
  type ConfigSubscriptionMutationData,
  type IssuedLinkApiView,
  type QuickLinkIssueData,
  type ShadowrocketExportData,
  type TaskListData,
  type TaskSubmitResult,
} from '@proxyhub/contracts';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth/index.ts';
import type { ServerConfig } from '../src/config.ts';
import {
  createControlledExecutor,
  createFetchStub,
  type NodeBehavior,
} from './helpers/flow-test-helpers.ts';
import type { TaskExecutor } from '../src/scheduling/index.ts';

const BASE_URL = 'https://hub.example.test';
const PASSWORD = 'flow-password-1';
const FIXTURES = path.resolve(import.meta.dirname, '..', '..', '..', 'fixtures');

const SOURCE_A_URL = 'https://a.sources.test/sub.yaml';
const SOURCE_B_URL = 'https://b.sources.test/sub.yaml';

const SOURCE_A_YAML = `proxies:
- name: A 东京
  type: ss
  server: edge-a1.example.com
  port: 21001
  cipher: aes-128-gcm
  password: fixture-a1
- name: A 大阪
  type: ss
  server: edge-a2.example.com
  port: 21002
  cipher: aes-128-gcm
  password: fixture-a2
- name: A 受限
  type: ss
  server: edge-a3.example.com
  port: 21003
  cipher: aes-128-gcm
  password: fixture-a3
`;

const SOURCE_B_YAML = `proxies:
- name: B 共享
  type: ss
  server: edge-b1.example.com
  port: 22001
  cipher: aes-128-gcm
  password: fixture-b1
- name: B 新加坡
  type: ss
  server: edge-b2.example.com
  port: 22002
  cipher: aes-128-gcm
  password: fixture-b2
`;

const BEHAVIORS: Record<string, NodeBehavior> = {
  'A 东京': { kind: 'accessible', egressIp: '203.0.113.10', regionCode: 'jp', latencyMs: 40 },
  'A 大阪': { kind: 'accessible', egressIp: '203.0.113.11', regionCode: 'jp', latencyMs: 50 },
  'A 受限': { kind: 'restricted', egressIp: '203.0.113.12', regionCode: 'jp', latencyMs: 30 },
  'B 共享': { kind: 'accessible', egressIp: '203.0.113.10', regionCode: 'jp', latencyMs: 35 },
  'B 新加坡': { kind: 'accessible', egressIp: '203.0.113.20', regionCode: 'sg', latencyMs: 60 },
};

interface Context {
  root: string;
  dataDir: string;
  app: FastifyInstance;
  headers: Record<string, string>;
  fetchStub: ReturnType<typeof createFetchStub>;
  controlled: ReturnType<typeof createControlledExecutor>;
  dispose(): Promise<void>;
}

async function loginContext(ctx: Context): Promise<void> {
  const login = await ctx.app.inject({
    method: 'POST',
    url: ROUTES.sessions,
    headers: { origin: BASE_URL, 'content-type': 'application/json' },
    payload: { password: PASSWORD, remember: false },
  });
  assert.equal(login.statusCode, 200, login.body);
  const setCookie = login.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.equal(typeof raw, 'string');
  ctx.headers = {
    origin: BASE_URL,
    cookie: (raw as string).split(';')[0] ?? '',
    'content-type': 'application/json',
  };
}

async function createContext(
  options: {
    initialize?: boolean;
    fetchResponses?: Record<string, string>;
    behaviors?: Record<string, NodeBehavior>;
  } = {},
): Promise<Context> {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-flow-'));
  const dataDir = path.join(root, 'data');
  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    webDir: path.join(root, 'web'),
    publicBaseUrl: BASE_URL,
  };
  const fetchStub = createFetchStub(
    options.fetchResponses ?? {
      [SOURCE_A_URL]: SOURCE_A_YAML,
      [SOURCE_B_URL]: SOURCE_B_YAML,
    },
  );
  let delegate: ReturnType<typeof createControlledExecutor> | null = null;
  const app = await buildApp({
    config,
    sources: {
      fetchSubscription: fetchStub.fetcher,
      refreshBeforeTask: true,
    },
    scheduler: {
      executor: {
        run: (context) => {
          if (delegate === null) throw new Error('受控执行器尚未初始化');
          return delegate.executor.run(context);
        },
      },
    },
  });
  delegate = createControlledExecutor(app.storage, options.behaviors ?? BEHAVIORS);
  const controlled = delegate;
  const ctx: Context = {
    root,
    dataDir,
    app,
    headers: {},
    fetchStub,
    controlled,
    async dispose() {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  if (options.initialize !== false) {
    app.storage.auth.setAdminCredential({
      passwordHash: await hashPassword(PASSWORD),
      updatedAt: new Date().toISOString(),
    });
    await loginContext(ctx);
  }
  return ctx;
}

async function hasAdmin(app: FastifyInstance): Promise<boolean> {
  return app.storage.auth.getAdminCredential() !== null;
}

async function getJson<T>(
  ctx: Context,
  url: string,
  headers: Record<string, string> = ctx.headers,
): Promise<{ status: number; data: T; headers: Record<string, unknown> }> {
  const response = await ctx.app.inject({ method: 'GET', url, headers });
  assert.equal(response.statusCode, 200, response.body);
  return {
    status: response.statusCode,
    data: (response.json() as ApiSuccess<T>).data,
    headers: response.headers as Record<string, unknown>,
  };
}

async function sendJson<T>(
  ctx: Context,
  method: 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; data: T; body: unknown; headers: Record<string, unknown> }> {
  const response = await ctx.app.inject({
    method,
    url,
    headers: { ...ctx.headers, ...extraHeaders },
    payload: payload as Record<string, unknown>,
  });
  return {
    status: response.statusCode,
    data: (response.json() as ApiSuccess<T>).data,
    body: response.json(),
    headers: response.headers as Record<string, unknown>,
  };
}

async function waitIdle(ctx: Context): Promise<void> {
  await ctx.app.scheduler.waitForIdle();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await ctx.app.scheduler.waitForIdle();
}

async function waitForTask(ctx: Context, taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const view = ctx.app.scheduler.getTaskView(taskId);
    if (view !== null && view.task.status === 'completed') return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('等待任务完成超时');
}

async function fetchSubscription(ctx: Context, url: string): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  const parsed = new URL(url);
  const response = await ctx.app.inject({
    method: 'GET',
    url: `${parsed.pathname}${parsed.search}`,
  });
  return {
    status: response.statusCode,
    body: response.body,
    headers: response.headers as Record<string, unknown>,
  };
}

function countProxies(yaml: string): number {
  return yaml.split('\n').filter((line) => line.trimStart().startsWith('- name: ')).length;
}

test('首轮联调：两份受控订阅、首版发布、筛选与分发地址（同轮结果不新增探测）', async () => {
  const ctx = await createContext({ initialize: false });
  try {
    // 未初始化与登录
    const sessionBefore = await ctx.app.inject({ method: 'GET', url: ROUTES.session });
    assert.equal(sessionBefore.statusCode, 200);
    assert.deepEqual((sessionBefore.json() as ApiSuccess<{ state: string }>).data, {
      state: 'uninitialized',
    });
    ctx.app.storage.auth.setAdminCredential({
      passwordHash: await hashPassword(PASSWORD),
      updatedAt: new Date().toISOString(),
    });
    await loginContext(ctx);

    // 页面添加两份受控订阅（添加即拉取并触发首源检测）
    const addA = await sendJson<ApiSourceActionResult>(ctx, 'POST', ROUTES.sources, {
      name: '主线路',
      url: SOURCE_A_URL,
    });
    assert.equal(addA.status, 200, JSON.stringify(addA.body));
    assert.equal(addA.data.ok, true);
    assert.equal(addA.data.source?.nodeCount, 3);
    assert.equal(addA.data.source?.syncState, 'ok');
    assert.equal(ctx.fetchStub.counts.get(SOURCE_A_URL), 1, '添加只拉取一次');
    await waitIdle(ctx);
    const firstTaskId = ctx.app.storage.tasks.listTasks()[0]?.id;
    assert.ok(firstTaskId);
    await waitForTask(ctx, firstTaskId);
    const afterAddA = await ctx.app.storage.tasks.listTasks();
    assert.equal(afterAddA.length, 1);

    const addB = await sendJson<ApiSourceActionResult>(ctx, 'POST', ROUTES.sources, {
      name: '备用线路',
      url: SOURCE_B_URL,
    });
    assert.equal(addB.status, 200, JSON.stringify(addB.body));
    assert.equal(addB.data.ok, true);
    assert.equal(addB.data.source?.nodeCount, 2);
    assert.equal(ctx.fetchStub.counts.get(SOURCE_B_URL), 1, '添加只拉取一次');
    await waitIdle(ctx);

    const summariesAfterAdd = (await getJson<ApiHomeSnapshot>(ctx, ROUTES.homeSnapshot)).data;
    const secondTaskId = summariesAfterAdd.resultTaskId!;
    assert.notEqual(secondTaskId, firstTaskId);
    assert.ok(summariesAfterAdd.carryOver);
    assert.ok(ctx.app.storage.publishRecords.listTaskCandidateOutcomes(secondTaskId).some(
      (item) => item.sourceId === addA.data.source?.id &&
        (item.outcome === 'carried_over' || item.outcome === 'withdrawn'),
    ));
    assert.deepEqual(summariesAfterAdd.sourceSummaries.map((item) => [
      item.sourceId, item.checkedAt, item.checkedCount, item.qualifiedCount, item.otherUnqualifiedCount,
    ]), [
      [addA.data.source?.id, ctx.app.storage.tasks.getTask(firstTaskId)?.finishedAt, 3, 2, 0],
      [addB.data.source?.id, ctx.app.storage.tasks.getTask(secondTaskId)?.finishedAt, 2, 2, 0],
    ]);

    // 手动全量：逐源刷新并逐节点检测；仅一次拉取/源
    const beforeFullFetches = new Map(ctx.fetchStub.counts);
    const runsBeforeFull = ctx.controlled.stats.runs.length;
    const fullSubmit = await sendJson<TaskSubmitResult>(ctx, 'POST', ROUTES.tasks, {
      scope: { kind: 'full' },
    });
    assert.equal(fullSubmit.status, 202, JSON.stringify(fullSubmit.body));
    const fullTaskId = fullSubmit.data.task?.task.id;
    assert.ok(fullTaskId);
    await waitIdle(ctx);
    await waitForTask(ctx, fullTaskId);
    assert.equal(ctx.fetchStub.counts.get(SOURCE_A_URL), (beforeFullFetches.get(SOURCE_A_URL) ?? 0) + 1);
    assert.equal(ctx.fetchStub.counts.get(SOURCE_B_URL), (beforeFullFetches.get(SOURCE_B_URL) ?? 0) + 1);
    assert.equal(ctx.controlled.stats.runs.length, runsBeforeFull + 1);
    const fullRun = ctx.controlled.stats.runs[ctx.controlled.stats.runs.length - 1]!;
    assert.equal(fullRun.scope.kind, 'full');
    assert.equal(fullRun.nodes.length, 5);
    assert.deepEqual([...fullRun.nodes].sort(), ['A 东京', 'A 大阪', 'A 受限', 'B 共享', 'B 新加坡'].sort());

    // 任务状态可反复读取，关闭重开仍得到同一任务
    const taskView = await getJson<unknown>(ctx, `${ROUTES.tasks}/${fullTaskId}`);
    assert.equal((taskView.data as { task: { id: string; endReason: string } }).task.id, fullTaskId);
    assert.equal((taskView.data as { task: { endReason: string } }).task.endReason, 'normal');
    const taskList = await getJson<TaskListData>(ctx, ROUTES.tasks);
    assert.equal(taskList.data.tasks[0]?.task.id, fullTaskId);
    assert.equal(taskList.data.tasks[0]?.task.scope.kind, 'full');

    // 来源列表包含同步状态、版本信息与最近任务
    const sources = await getJson<ApiSourceItem[]>(ctx, ROUTES.sources);
    assert.equal(sources.data.length, 2);
    const itemA = sources.data.find((item) => item.name === '主线路');
    assert.ok(itemA);
    assert.equal(itemA.nodeCount, 3);
    assert.equal(itemA.updateTask?.status, 'completed');
    const updateA = await getJson<ApiSourceUpdateTask | null>(
      ctx,
      `${ROUTES.sources}/${itemA.id}/update-task`,
    );
    assert.equal(updateA.data?.status, 'completed');

    // 首页快照：完整排名、统计与未入选原因
    const snap1 = await getJson<ApiHomeSnapshot>(ctx, ROUTES.homeSnapshot);
    assert.equal(snap1.data.state, 'published');
    assert.equal(snap1.data.prefilterMaxLatencyMs, 1000);
    assert.equal(snap1.data.resultTaskId, fullTaskId);
    assert.equal(snap1.data.limit, 5);
    assert.equal(snap1.data.scope.kind, 'full');
    assert.equal(snap1.data.stats.checkedCount, 5);
    assert.equal(snap1.data.stats.webAccessibleCount, 4);
    assert.equal(snap1.data.stats.webRestrictedCount, 1);
    assert.equal(snap1.data.stats.rankedNodeCount, 3);
    assert.equal(snap1.data.stats.duplicateEgressCount, 1);
    assert.deepEqual(snap1.data.sourceSummaries.map((item) => [
      item.nodeCount, item.qualifiedCount, item.geminiFailedCount, item.otherUnqualifiedCount,
    ]), [[3, 1, 1, 1], [2, 2, 0, 0]]);
    assert.equal(snap1.data.regions.length, 2);
    const jp = snap1.data.regions.find((region) => region.regionCode === 'jp');
    const sg = snap1.data.regions.find((region) => region.regionCode === 'sg');
    assert.ok(jp && sg);
    assert.deepEqual(jp.nodes.map((node) => [node.name, node.latencyMs]), [
      ['B 共享', 35],
      ['A 大阪', 50],
    ]);
    assert.equal(jp.rejected.restricted, 1);
    assert.equal(jp.rejected.duplicate, 1);
    assert.deepEqual(sg.nodes.map((node) => node.name), ['B 新加坡']);
    assert.equal(snap1.data.publishedAt !== null, true);

    // 首页上限调整只写偏好，不拉取/不探测，不影响完整排名
    const taskCountBefore = ctx.app.storage.tasks.listTasks().length;
    const fetchBefore = ctx.fetchStub.totalCount();
    const runsBefore = ctx.controlled.stats.runs.length;
    const limitUpdate = await sendJson<{ limit: number }>(ctx, 'PUT', ROUTES.homeLimit, {
      limit: 10,
    });
    assert.equal(limitUpdate.data.limit, 10);
    for (const bad of [0, -1, 1.5, '5', null]) {
      const badRes = await sendJson<{ limit: number }>(ctx, 'PUT', ROUTES.homeLimit, {
        limit: bad,
      });
      assert.equal(badRes.status, 400);
      assert.equal((badRes.body as ApiFailure).error.code, 'INVALID_LIMIT');
    }
    const snap2 = await getJson<ApiHomeSnapshot>(ctx, ROUTES.homeSnapshot);
    assert.equal(snap2.data.limit, 10);
    assert.equal(snap2.data.resultTaskId, fullTaskId);
    assert.deepEqual(snap2.data.sourceSummaries, snap1.data.sourceSummaries);
    assert.equal(snap2.data.regions.find((r) => r.regionCode === 'jp')?.nodes.length, 2);
    assert.equal(ctx.app.storage.tasks.listTasks().length, taskCountBefore);
    assert.equal(ctx.fetchStub.totalCount(), fetchBefore);
    assert.equal(ctx.controlled.stats.runs.length, runsBefore);

    // 快捷地址：按客户端与上限复用，1→5→1 回到原地址；订阅读取不新增探测
    const quick1 = await sendJson<QuickLinkIssueData>(ctx, 'POST', ROUTES.linksQuick, {
      client: 'clash',
      regionLimit: 1,
    });
    assert.equal(quick1.status, 200, JSON.stringify(quick1.body));
    assert.equal(quick1.data.url.startsWith(`${BASE_URL}/sub/clash/`), true);
    const quick1Body = await fetchSubscription(ctx, quick1.data.url);
    assert.equal(quick1Body.status, 200);
    assert.equal(quick1Body.headers['cache-control'], 'no-store');
    assert.equal(countProxies(quick1Body.body), 2, '上限 1：JP 与 SG 各 1 个');
    assert.equal(quick1Body.body.includes('B 共享'), true);
    assert.equal(quick1Body.body.includes('B 新加坡'), true);

    const quick5 = await sendJson<QuickLinkIssueData>(ctx, 'POST', ROUTES.linksQuick, {
      client: 'clash',
      regionLimit: 5,
    });
    assert.notEqual(quick5.data.url, quick1.data.url);
    const quick5Body = await fetchSubscription(ctx, quick5.data.url);
    assert.equal(countProxies(quick5Body.body), 3);

    const quick1Again = await sendJson<QuickLinkIssueData>(ctx, 'POST', ROUTES.linksQuick, {
      client: 'clash',
      regionLimit: 1,
    });
    assert.equal(quick1Again.data.url, quick1.data.url);
    assert.equal(quick1Again.data.reused, true);
    assert.equal(quick1Again.data.link.shortId, quick1.data.link.shortId);

    const quick10 = await sendJson<QuickLinkIssueData>(ctx, 'POST', ROUTES.linksQuick, {
      client: 'clash',
    });
    assert.equal(quick10.data.link.regionLimit, 10);
    const quick10Body = await fetchSubscription(ctx, quick10.data.url);
    assert.equal(countProxies(quick10Body.body), 3);

    const quickQx = await sendJson<QuickLinkIssueData>(ctx, 'POST', ROUTES.linksQuick, {
      client: 'qx',
      regionLimit: 1,
    });
    assert.equal(quickQx.data.url.startsWith(`${BASE_URL}/sub/qx/`), true);
    const qxBody = await fetchSubscription(ctx, quickQx.data.url);
    assert.equal(qxBody.status, 200);
    assert.equal(qxBody.body.trim().split('\n').length, 2);

    // 命名配置：同模板创建上限 1 与 5 两份，地址独立，不受首页 10 影响
    const template = readFileSync(
      path.join(FIXTURES, 'templates', 'clash', 'single-provider.yaml'),
      'utf8',
    );
    const preview = await sendJson<{ selectionMode: string; selectedTargetId: string }>(
      ctx,
      'POST',
      ROUTES.templatesPreview,
      {
        kind: 'upload',
        client: 'clash',
        filename: '日常使用.yaml',
        content: template,
      },
    );
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.data.selectionMode, 'auto_select');
    assert.equal(preview.data.selectedTargetId, 'main');

    const created1 = await sendJson<ConfigSubscriptionMutationData>(
      ctx,
      'POST',
      ROUTES.configSubscriptions,
      {
        name: '日常精简版',
        client: 'clash',
        template: { kind: 'upload', filename: '日常使用.yaml', content: template },
        targetId: 'main',
        regionLimit: 1,
      },
      { 'idempotency-key': '11111111-1111-4111-8111-111111111111' },
    );
    assert.equal(created1.status, 200, JSON.stringify(created1.body));
    const config1 = created1.data.config;
    assert.ok(config1.subscriptionUrl && config1.providerUrl);
    const created2 = await sendJson<ConfigSubscriptionMutationData>(
      ctx,
      'POST',
      ROUTES.configSubscriptions,
      {
        name: '日常完整版',
        client: 'clash',
        template: { kind: 'stored', templateVersionId: config1.templateVersionId },
        targetId: 'main',
        regionLimit: 5,
      },
      { 'idempotency-key': '22222222-2222-4222-8222-222222222222' },
    );
    assert.equal(created2.status, 200, JSON.stringify(created2.body));
    const config2 = created2.data.config;
    assert.notEqual(config1.id, config2.id);
    assert.notEqual(config1.shortId, config2.shortId);
    assert.notEqual(config1.providerUrl, config2.providerUrl);
    assert.notEqual(config1.subscriptionUrl, config2.subscriptionUrl);

    const provider1 = await fetchSubscription(ctx, config1.providerUrl!);
    const provider2 = await fetchSubscription(ctx, config2.providerUrl!);
    assert.equal(provider1.status, 200);
    assert.equal(countProxies(provider1.body), 2, '配置上限 1：JP/SG 各 1');
    assert.equal(countProxies(provider2.body), 3, '配置上限 5：全部 3 个');

    // 首页上限改到 10 后，两份配置仍按原上限返回
    await sendJson(ctx, 'PUT', ROUTES.homeLimit, { limit: 10 });
    assert.equal(countProxies((await fetchSubscription(ctx, config1.providerUrl!)).body), 2);
    assert.equal(countProxies((await fetchSubscription(ctx, config2.providerUrl!)).body), 3);

    // 完整配置仅替换选中 URL，其余字节原样保留
    const full1 = await fetchSubscription(ctx, config1.subscriptionUrl!);
    const full2 = await fetchSubscription(ctx, config2.subscriptionUrl!);
    assert.equal(full1.status, 200);
    assert.equal(full1.body.includes(config1.providerUrl!), true);
    assert.equal(full1.body.includes(config2.providerUrl!), false);
    assert.equal(full2.body.includes(config2.providerUrl!), true);
    assert.equal(full2.body.includes(config1.providerUrl!), false);
    const templateLines = template.split('\n');
    const full1Lines = full1.body.split('\n');
    assert.equal(full1Lines.length, templateLines.length);
    const diffLines = full1Lines.filter((line, index) => line !== templateLines[index]);
    assert.equal(diffLines.length, 1);
    assert.equal(templateLines.some((line) => line.includes('# ProxyHub 脱敏 Clash 模板')), true);
    assert.equal(full1.body.includes('# ProxyHub 脱敏 Clash 模板'), true);

    // 小火箭链接与二维码（同一节点复用，二维码内容与订阅读取一致）
    const nodeForExport = snap1.data.regions.find((r) => r.regionCode === 'jp')!.nodes[0]!;
    const [sourceId, nodeKey] = nodeForExport.id.split(':');
    const rocket = await sendJson<ShadowrocketExportData>(ctx, 'POST', ROUTES.linksShadowrocket, {
      sourceId,
      nodeKey,
    });
    assert.equal(rocket.status, 200, JSON.stringify(rocket.body));
    assert.equal(rocket.data.qrAvailable, true);
    assert.ok(rocket.data.qrPayload?.startsWith('ss://'));
    assert.equal(rocket.data.url.startsWith(`${BASE_URL}/sub/rocket/`), true);
    const rocketAgain = await sendJson<ShadowrocketExportData>(
      ctx,
      'POST',
      ROUTES.linksShadowrocket,
      { sourceId, nodeKey },
    );
    assert.equal(rocketAgain.data.url, rocket.data.url);
    assert.equal(rocketAgain.data.reused, true);
    const rocketBody = await fetchSubscription(ctx, rocket.data.url);
    assert.equal(rocketBody.status, 200);
    const decodedUri = Buffer.from(rocketBody.body.trim(), 'base64').toString('utf8').trim();
    assert.equal(decodedUri, rocket.data.qrPayload);
    const shadowrocketLinks = await getJson<IssuedLinkApiView[]>(
      ctx,
      `${ROUTES.links}?kind=shadowrocket_node`,
    );
    assert.equal(shadowrocketLinks.data.length, 1);
    assert.equal(shadowrocketLinks.data[0]?.valid, true);

    // 全部复制与订阅读取均未新增任务、拉取或探测
    assert.equal(ctx.app.storage.tasks.listTasks().length, taskCountBefore);
    assert.equal(ctx.fetchStub.totalCount(), fetchBefore);
    assert.equal(ctx.controlled.stats.runs.length, runsBefore);

    // 撤销快捷地址后旧地址永久失效，重新复制生成新地址
    const revoke = await sendJson<{ revokedLinkIds: string[]; alreadyRevoked: boolean }>(
      ctx,
      'POST',
      `${ROUTES.links}/${quick1.data.link.id}/revoke`,
      {},
    );
    assert.equal(revoke.status, 200, JSON.stringify(revoke.body));
    assert.equal(revoke.data.revokedLinkIds.length, 1);
    const revokedRead = await fetchSubscription(ctx, quick1.data.url);
    assert.equal(revokedRead.status, 404);
    assert.equal(revokedRead.headers['cache-control'], 'no-store');
    const quick1New = await sendJson<QuickLinkIssueData>(ctx, 'POST', ROUTES.linksQuick, {
      client: 'clash',
      regionLimit: 1,
    });
    assert.notEqual(quick1New.data.url, quick1.data.url);
    assert.notEqual(quick1New.data.link.shortId, quick1.data.link.shortId);

    // 删除配置：仅选中配置及其专属地址失效
    const deleted = await sendJson<ConfigSubscriptionDeleteData>(
      ctx,
      'DELETE',
      `${ROUTES.configSubscriptions}/${config1.id}`,
      { reason: 'user_deleted' },
    );
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal(deleted.data.revokedLinkIds.length, 2);
    assert.equal((await fetchSubscription(ctx, config1.subscriptionUrl!)).status, 404);
    assert.equal((await fetchSubscription(ctx, config1.providerUrl!)).status, 404);
    assert.equal((await fetchSubscription(ctx, config2.providerUrl!)).status, 200);
  } finally {
    await ctx.dispose();
  }
});

test('单源立即更新失败保留缓存并复测；换链失败不切换；停用/启用与影响预览', async () => {
  const ctx = await createContext();
  try {
    await sendJson<ApiSourceActionResult>(ctx, 'POST', ROUTES.sources, {
      name: '线路一',
      url: SOURCE_A_URL,
    });
    await sendJson<ApiSourceActionResult>(ctx, 'POST', ROUTES.sources, {
      name: '线路二',
      url: SOURCE_B_URL,
    });
    await waitIdle(ctx);
    const sources = await getJson<ApiSourceItem[]>(ctx, ROUTES.sources);
    const a = sources.data.find((item) => item.name === '线路一')!;
    const b = sources.data.find((item) => item.name === '线路二')!;
    const versionBefore = ctx.app.storage.sources.getSource(a.id)!.listVersion;
    const lastSuccessBefore = ctx.app.storage.sources.getSource(a.id)!.fetchStatus.lastSuccessAt;

    // 单源更新：只拉取并复测该源；更新完成可读取
    ctx.fetchStub.resetCounts();
    const updateSubmitted = await sendJson<ApiSourceUpdateTask>(
      ctx,
      'POST',
      `${ROUTES.sources}/${a.id}/refresh`,
      {},
    );
    assert.equal(updateSubmitted.status, 202, JSON.stringify(updateSubmitted.body));
    await waitIdle(ctx);
    await waitForTask(ctx, updateSubmitted.data.id);
    assert.equal(ctx.fetchStub.counts.get(SOURCE_A_URL), 1);
    assert.equal(ctx.fetchStub.counts.get(SOURCE_B_URL) ?? 0, 0);
    const lastRun = ctx.controlled.stats.runs[ctx.controlled.stats.runs.length - 1]!;
    assert.equal(lastRun.scope.kind, 'sources');
    assert.deepEqual(lastRun.sourceIds, [a.id]);
    const afterRefresh = ctx.app.storage.sources.getSource(a.id)!;
    assert.equal(afterRefresh.listVersion, versionBefore + 1);
    const taskAfter = await getJson<ApiSourceUpdateTask | null>(
      ctx,
      `${ROUTES.sources}/${a.id}/update-task`,
    );
    assert.equal(taskAfter.data?.status, 'completed');
    assert.equal(taskAfter.data?.outcome, 'updated');
    const itemsAfter = await getJson<ApiSourceItem[]>(ctx, ROUTES.sources);
    assert.equal(itemsAfter.data.find((item) => item.id === a.id)?.updateTask?.status, 'completed');

    // 拉取失败：保留缓存版本与成功时间，使用缓存复测
    ctx.fetchStub.responses.set(SOURCE_A_URL, {
      code: 'http_error',
      message: '订阅源返回了错误状态',
      details: { status: 403 },
    });
    const failedRefresh = await sendJson<ApiSourceUpdateTask>(
      ctx,
      'POST',
      `${ROUTES.sources}/${a.id}/refresh`,
      {},
    );
    await waitIdle(ctx);
    await waitForTask(ctx, failedRefresh.data.id);
    const failedSource = ctx.app.storage.sources.getSource(a.id)!;
    assert.equal(failedSource.listVersion, versionBefore + 1);
    assert.equal(failedSource.fetchStatus.lastSuccessAt, afterRefresh.fetchStatus.lastSuccessAt);
    assert.equal(failedSource.fetchStatus.state, 'failed_using_cache');
    const failedItem = (await getJson<ApiSourceItem[]>(ctx, ROUTES.sources)).data.find(
      (item) => item.id === a.id,
    )!;
    assert.equal(failedItem.syncState, 'failed_using_cache');
    assert.equal(failedItem.syncMessage.includes('正在使用缓存'), true);
    assert.equal(failedItem.updateTask?.outcome, 'failed_using_cache');
    assert.equal(ctx.controlled.stats.runs[ctx.controlled.stats.runs.length - 1]?.sourceIds[0], a.id);
    const homeAfterCache = await getJson<ApiHomeSnapshot>(ctx, ROUTES.homeSnapshot);
    assert.equal(homeAfterCache.data.cacheRetest?.sourceIds.includes(a.id), true);
    // 恢复有效内容
    ctx.fetchStub.responses.set(SOURCE_A_URL, SOURCE_A_YAML);

    // 换链失败：不切换，返回 ok=false 且保留原链接/缓存
    const changeFail = await sendJson<ApiChangeLinkPreviewResult>(
      ctx,
      'POST',
      `${ROUTES.sources}/${a.id}/change-link-preview`,
      { url: 'https://broken.sources.test/sub.yaml' },
    );
    assert.equal(changeFail.status, 200);
    assert.equal(changeFail.data.ok, false);
    assert.equal(changeFail.data.preview, null);
    const editFail = await sendJson<ApiSourceActionResult>(ctx, 'PUT', `${ROUTES.sources}/${a.id}`, {
      name: '线路一',
      url: 'https://broken.sources.test/sub.yaml',
    });
    assert.equal(editFail.status, 200, JSON.stringify(editFail.body));
    assert.equal(editFail.data.ok, false);
    assert.equal(ctx.app.storage.sources.getSource(a.id)!.url, SOURCE_A_URL);
    assert.equal(ctx.app.storage.sources.getSource(a.id)!.listVersion, versionBefore + 1);

    // 仅改名保留身份、版本与缓存
    const renamed = await sendJson<ApiSourceActionResult>(
      ctx,
      'PUT',
      `${ROUTES.sources}/${a.id}`,
      { name: '线路一（改）', url: SOURCE_A_URL },
    );
    assert.equal(renamed.data.ok, true);
    assert.equal(renamed.data.source?.name, '线路一（改）');
    assert.equal(ctx.app.storage.sources.getSource(a.id)!.listVersion, versionBefore + 1);
    assert.equal(ctx.app.storage.sources.getSource(a.id)!.fetchStatus.lastSuccessAt, lastSuccessBefore ? afterRefresh.fetchStatus.lastSuccessAt : afterRefresh.fetchStatus.lastSuccessAt);

    // 删除预览与停用/启用
    const delPreview = await sendJson<{ message: string; action: string }>(
      ctx,
      'POST',
      `${ROUTES.sources}/${b.id}/impact-preview`,
      { action: 'delete' },
    );
    assert.equal(delPreview.data.action, 'delete');
    assert.equal(delPreview.data.message.includes('删除'), true);
    const disabled = await sendJson<ApiSourceActionResult>(
      ctx,
      'POST',
      `${ROUTES.sources}/${b.id}/enabled`,
      { enabled: false },
    );
    assert.equal(disabled.data.source?.enabled, false);
    const disabledRefresh = await sendJson<unknown>(
      ctx,
      'POST',
      `${ROUTES.sources}/${b.id}/refresh`,
      {},
    );
    assert.equal(disabledRefresh.status, 409);
    ctx.fetchStub.resetCounts();
    const enabled = await sendJson<ApiSourceActionResult>(
      ctx,
      'POST',
      `${ROUTES.sources}/${b.id}/enabled`,
      { enabled: true },
    );
    assert.equal(enabled.data.source?.enabled, true);
    await waitIdle(ctx);
    assert.equal(ctx.fetchStub.counts.get(SOURCE_B_URL), 1, '重新启用后先刷新复测');

    // 删除来源：仅清除该来源
    const removed = await sendJson<ApiSourceActionResult>(
      ctx,
      'DELETE',
      `${ROUTES.sources}/${b.id}`,
      {},
    );
    assert.equal(removed.data.ok, true);
    assert.equal(removed.data.source, null);
    const listAfterDelete = await getJson<ApiSourceItem[]>(ctx, ROUTES.sources);
    assert.deepEqual(listAfterDelete.data.map((item) => item.id), [a.id]);

    // 停用最后一源后首页回到「全部停用」引导状态
    const disabledLast = await sendJson<ApiSourceActionResult>(
      ctx,
      'POST',
      `${ROUTES.sources}/${a.id}/enabled`,
      { enabled: false },
    );
    assert.equal(disabledLast.data.ok, true);
    const disabledHome = await getJson<ApiHomeSnapshot>(ctx, ROUTES.homeSnapshot);
    assert.equal(disabledHome.data.state, 'unpublished');
    assert.equal(disabledHome.data.unpublishedReason, 'all_disabled');
    assert.equal(disabledHome.data.regions.length, 0);
    assert.deepEqual(disabledHome.data.sourceSummaries.map((item) => [
      item.sourceId, item.enabled, item.nodeCount, item.checkedCount,
    ]), [[a.id, false, 3, 3]]);

    // 删除最后一源后发布结果归零并引导添加来源
    const removedLast = await sendJson<ApiSourceActionResult>(
      ctx,
      'DELETE',
      `${ROUTES.sources}/${a.id}`,
      {},
    );
    assert.equal(removedLast.data.ok, true);
    const emptyHome = await getJson<ApiHomeSnapshot>(ctx, ROUTES.homeSnapshot);
    assert.equal(emptyHome.data.state, 'unpublished');
    assert.equal(emptyHome.data.unpublishedReason, 'no_sources');
    assert.equal(emptyHome.data.regions.length, 0);
  } finally {
    await ctx.dispose();
  }
});

test('任务进度延迟期间可重开查询，完成后重启实例仍可读取', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-flow-restart-'));
  const dataDir = path.join(root, 'data');
  const fetchStub = createFetchStub({
    [SOURCE_A_URL]: SOURCE_A_YAML,
    [SOURCE_B_URL]: SOURCE_B_YAML,
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = false;
  const base = createControlledExecutor({} as never, BEHAVIORS);
  const slowExecutor: TaskExecutor = {
    async run(context) {
      entered = true;
      await gate;
      return base.executor.run(context);
    },
  };
  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    webDir: path.join(root, 'web'),
    publicBaseUrl: BASE_URL,
  };
  // 受控执行器需要 storage；等待 app 创建后用闭包注入
  let delegate = base;
  const app = await buildApp({
    config,
    home: { prefilterMaxLatencyMs: 750 },
    sources: { fetchSubscription: fetchStub.fetcher, refreshBeforeTask: true },
    scheduler: {
      executor: {
        async run(context) {
          entered = true;
          await gate;
          const storage = app.storage;
          void storage;
          return delegate.executor.run(context);
        },
      },
    },
  });
  delegate = createControlledExecutor(app.storage, BEHAVIORS);
  app.storage.auth.setAdminCredential({
    passwordHash: await hashPassword(PASSWORD),
    updatedAt: new Date().toISOString(),
  });
  const login = () => app.inject({
    method: 'POST',
    url: ROUTES.sessions,
    headers: { origin: BASE_URL, 'content-type': 'application/json' },
    payload: { password: PASSWORD, remember: false },
  });
  try {
    const loginRes = await login();
    const cookieHeader = loginRes.headers['set-cookie'];
    const cookie = (Array.isArray(cookieHeader) ? cookieHeader[0]! : String(cookieHeader)).split(';')[0]!;
    const headers = { origin: BASE_URL, cookie, 'content-type': 'application/json' };
    const add = await app.inject({
      method: 'POST',
      url: ROUTES.sources,
      headers,
      payload: { name: '慢任务线路', url: SOURCE_A_URL },
    });
    assert.equal(add.statusCode, 200, add.body);
    const sourceId = (add.json() as ApiSuccess<ApiSourceActionResult>).data.source!.id;
    // 任务可能在 prepare 阶段；等待执行器进入
    for (let i = 0; i < 200 && !entered; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(entered, true, '任务应进入运行中');
    const running = await app.inject({ method: 'GET', url: ROUTES.tasksCurrent, headers });
    assert.equal(running.statusCode, 200);
    const current = (running.json() as ApiSuccess<{ running: { task: { id: string; status: string } } | null }>).data;
    assert.equal(current.running?.task.status, 'running');
    const taskId = current.running!.task.id;
    const homeWhileRunning = await app.inject({ method: 'GET', url: ROUTES.homeSnapshot, headers });
    assert.equal(homeWhileRunning.statusCode, 200, homeWhileRunning.body);
    const home = (homeWhileRunning.json() as ApiSuccess<ApiHomeSnapshot>).data;
    assert.equal(home.prefilterMaxLatencyMs, 750);
    assert.deepEqual(home.sourceSummaries, [{
      sourceId, sourceName: '慢任务线路', enabled: true, nodeCount: 3, checkedAt: null,
      checkedCount: 0, qualifiedCount: 0, latencyFailedCount: 0, latencyOverThresholdCount: 0,
      geminiFailedCount: 0, otherUnqualifiedCount: 0,
    }]);

    // 关闭弹窗再打开：来源列表与任务接口仍返回同一任务
    const sourceListWhileRunning = await app.inject({ method: 'GET', url: ROUTES.sources, headers });
    const runningSource = (sourceListWhileRunning.json() as ApiSuccess<ApiSourceItem[]>).data[0]!;
    assert.equal(runningSource.updateTask?.id, taskId);
    assert.equal(runningSource.updateTask?.status, 'running');
    const taskWhileRunning = await app.inject({
      method: 'GET',
      url: `${ROUTES.tasks}/${taskId}`,
      headers,
    });
    assert.equal((taskWhileRunning.json() as ApiSuccess<{ task: { id: string } }>).data.task.id, taskId);

    release();
    await app.scheduler.waitForIdle();
    const completed = await app.inject({
      method: 'GET',
      url: `${ROUTES.sources}/${sourceId}/update-task`,
      headers,
    });
    assert.equal((completed.json() as ApiSuccess<ApiSourceUpdateTask>).data.status, 'completed');
    const homeBefore = await app.inject({ method: 'GET', url: ROUTES.homeSnapshot, headers });
    assert.equal((homeBefore.json() as ApiSuccess<ApiHomeSnapshot>).data.regions.length, 1);
    await app.close();

    // 使用同一数据卷重建应用，任务记录、来源缓存与首页快照恢复
    const reopened = await buildApp({
      config,
      sources: { fetchSubscription: fetchStub.fetcher, refreshBeforeTask: true },
      scheduler: { executor: createControlledExecutor({} as never, BEHAVIORS).executor },
    });
    try {
      const reopenedSources = await reopened.inject({
        method: 'GET',
        url: ROUTES.sources,
        headers,
      });
      // 会话持久化：同一 Cookie 仍有效
      assert.equal(reopenedSources.statusCode, 200, reopenedSources.body);
      const items = (reopenedSources.json() as ApiSuccess<ApiSourceItem[]>).data;
      assert.equal(items[0]?.updateTask?.status, 'completed');
      assert.equal(items[0]?.nodeCount, 3);
      const reopenedHome = await reopened.inject({
        method: 'GET',
        url: ROUTES.homeSnapshot,
        headers,
      });
      assert.equal(reopenedHome.statusCode, 200);
      assert.equal((reopenedHome.json() as ApiSuccess<ApiHomeSnapshot>).data.regions.length, 1);
    } finally {
      await reopened.close();
    }
  } finally {
    await app.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test('首页统计口径：网页访问结论与排名资格分开计数，且每条候选只计一个最终原因', async () => {
  const url = 'https://stats.sources.test/mixed.yaml';
  const nodeNames = [
    '正常 JP1',
    '正常 JP2',
    '重复 JP',
    '出口变化 JP',
    '延迟失败 JP',
    '地区未知',
    '受限 JP',
    '网页未知 JP',
    '协议不兼容',
    '转换异常',
    '出口不可核实',
  ];
  const yaml = `proxies:\n${nodeNames
    .map(
      (name, index) =>
        `- name: ${name}\n  type: ss\n  server: edge-${index}.stats.test\n  port: ${23000 + index}\n  cipher: aes-128-gcm\n  password: fixture-pass-${index}`,
    )
    .join('\n')}\n`;
  const behaviors: Record<string, NodeBehavior> = {
    '正常 JP1': { kind: 'accessible', egressIp: '203.0.113.1', regionCode: 'jp', latencyMs: 50 },
    '正常 JP2': { kind: 'accessible', egressIp: '203.0.113.2', regionCode: 'jp', latencyMs: 60 },
    '重复 JP': { kind: 'accessible', egressIp: '203.0.113.1', regionCode: 'jp', latencyMs: 40 },
    '出口变化 JP': {
      kind: 'egress_changed',
      beforeIp: '203.0.113.3',
      afterIp: '203.0.113.4',
      regionCode: 'jp',
      latencyMs: 55,
    },
    '延迟失败 JP': { kind: 'latency_failed', egressIp: '203.0.113.5', regionCode: 'jp' },
    '地区未知': { kind: 'region_unknown', egressIp: '203.0.113.6', latencyMs: 70 },
    '受限 JP': { kind: 'restricted', egressIp: '203.0.113.7', regionCode: 'jp', latencyMs: 30 },
    '网页未知 JP': { kind: 'unknown', egressIp: '203.0.113.8', regionCode: 'jp', reason: 'captcha' },
    '协议不兼容': { kind: 'protocol_incompatible' },
    '转换异常': { kind: 'conversion_error' },
    '出口不可核实': { kind: 'egress_unverifiable' },
  };
  const ctx = await createContext({ fetchResponses: { [url]: yaml }, behaviors });
  try {
    const added = await sendJson<ApiSourceActionResult>(ctx, 'POST', ROUTES.sources, {
      name: '统计线路',
      url,
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    await waitIdle(ctx);
    const submitted = await sendJson<TaskSubmitResult>(ctx, 'POST', ROUTES.tasks, {
      scope: { kind: 'full' },
    });
    assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
    await waitIdle(ctx);
    const snapshot = await getJson<ApiHomeSnapshot>(ctx, ROUTES.homeSnapshot);
    assert.deepEqual(snapshot.data.sourceSummaries, [{
      sourceId: added.data.source!.id, sourceName: '统计线路', enabled: true, nodeCount: 11,
      checkedAt: ctx.app.storage.tasks.getTask(submitted.data.task!.task.id)!.finishedAt,
      checkedCount: 11, qualifiedCount: 2, latencyFailedCount: 1, latencyOverThresholdCount: 0,
      geminiFailedCount: 2, otherUnqualifiedCount: 6,
    }]);
    assert.deepEqual(snapshot.data.stats, {
      checkedCount: 11,
      // 网页可访问 7：正常/重复/出口变化/延迟失败/地区未知/出口不可核实均保留网页通过结论
      webAccessibleCount: 7,
      webRestrictedCount: 1,
      // 暂时无法确认 2：网页未知与转换异常；协议不兼容单列且不计入网页三类
      webUnknownCount: 2,
      unlocatedCount: 1,
      egressUnverifiableCount: 1,
      egressChangedCount: 1,
      latencyOverThresholdCount: 0,
      latencyFailedCount: 1,
      conversionErrorCount: 1,
      protocolIncompatibleCount: 1,
      duplicateEgressCount: 1,
      rankedNodeCount: 2,
      regionCount: 1,
    });
    assert.equal(
      snapshot.data.stats.webAccessibleCount +
        snapshot.data.stats.webRestrictedCount +
        snapshot.data.stats.webUnknownCount +
        snapshot.data.stats.protocolIncompatibleCount,
      snapshot.data.stats.checkedCount,
    );
    assert.equal(snapshot.data.regions.length, 1);
    const jp = snapshot.data.regions[0]!;
    assert.equal(jp.regionCode, 'jp');
    assert.deepEqual(
      jp.nodes.map((node) => [node.name, node.latencyMs]),
      [
        ['重复 JP', 40],
        ['正常 JP2', 60],
      ],
    );
    assert.deepEqual(jp.rejected, {
      restricted: 1,
      unknown: 1,
      egressUnverifiable: 0,
      egressChanged: 1,
      latencyOverThreshold: 0,
      latencyFailed: 1,
      conversionError: 0,
      duplicate: 1,
    });
  } finally {
    await ctx.dispose();
  }
});

test('首页统计口径：草图样例 246 检测 = 154 可访问 + 59 受限 + 33 无法确认，原因计数逐候选互斥', async () => {
  interface SketchNode {
    name: string;
    exit_ip: string;
    exit_ip_before?: string | null;
    exit_ip_after?: string | null;
    exit_geo: string | null;
    latency_ms: number | null;
    latency_error: string | null;
    gemini: { verdict: 'accessible' | 'restricted' | 'unknown'; unknown_reason?: string };
    expected: { reason: string | null };
  }
  interface SketchFixture {
    sources: Array<{ name: string; url: string; clash_subscription: string }>;
    nodes: SketchNode[];
    expected_round: {
      summary: {
        regions: Record<
          string,
          {
            candidates: number;
            ranked: number;
            by_reason: Record<string, number>;
          }
        >;
      };
    };
  }
  const fixture = JSON.parse(
    readFileSync(path.join(FIXTURES, 'datasets', 'sketch-round.json'), 'utf8'),
  ) as SketchFixture;
  const fetchResponses: Record<string, string> = {};
  for (const source of fixture.sources) {
    fetchResponses[source.url] = readFileSync(
      path.join(FIXTURES, source.clash_subscription),
      'utf8',
    );
  }
  type UnknownReason = Extract<NodeBehavior, { kind: 'unknown' }>['reason'];
  const unknownReason = (raw: string | undefined): UnknownReason => {
    if (raw === 'timeout' || raw === 'captcha' || raw === 'login_intercept') return raw;
    return 'page';
  };
  const behaviors: Record<string, NodeBehavior> = {};
  for (const node of fixture.nodes) {
    const region = node.exit_geo === null ? null : node.exit_geo.toLowerCase();
    const latencyMs = node.latency_ms ?? 100;
    if (node.gemini.verdict === 'restricted') {
      behaviors[node.name] = {
        kind: 'restricted',
        egressIp: node.exit_ip,
        regionCode: region,
        latencyMs,
      };
      continue;
    }
    if (node.gemini.verdict === 'unknown') {
      behaviors[node.name] = {
        kind: 'unknown',
        egressIp: node.exit_ip,
        regionCode: region,
        reason: unknownReason(node.gemini.unknown_reason),
      };
      continue;
    }
    const before = node.exit_ip_before ?? node.exit_ip;
    const after = node.exit_ip_after ?? node.exit_ip;
    if (node.expected.reason === 'exit_ip_changed' && before !== after && region !== null) {
      behaviors[node.name] = {
        kind: 'egress_changed',
        beforeIp: before,
        afterIp: after,
        regionCode: region,
        latencyMs,
      };
      continue;
    }
    if (node.expected.reason === 'delay_failed' && region !== null) {
      behaviors[node.name] = {
        kind: 'latency_failed',
        egressIp: node.exit_ip,
        regionCode: region,
      };
      continue;
    }
    if (node.expected.reason === 'exit_geo_unknown' || region === null) {
      behaviors[node.name] = {
        kind: 'region_unknown',
        egressIp: node.exit_ip,
        latencyMs,
      };
      continue;
    }
    behaviors[node.name] = {
      kind: 'accessible',
      egressIp: node.exit_ip,
      regionCode: region,
      latencyMs,
    };
  }

  const ctx = await createContext({ fetchResponses, behaviors });
  try {
    for (const source of fixture.sources) {
      const added = await sendJson<ApiSourceActionResult>(ctx, 'POST', ROUTES.sources, {
        name: source.name,
        url: source.url,
      });
      assert.equal(added.status, 200, JSON.stringify(added.body));
      await waitIdle(ctx);
    }
    const submitted = await sendJson<TaskSubmitResult>(ctx, 'POST', ROUTES.tasks, {
      scope: { kind: 'full' },
    });
    assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
    await waitIdle(ctx);
    const snapshot = await getJson<ApiHomeSnapshot>(ctx, ROUTES.homeSnapshot);
    assert.deepEqual(snapshot.data.stats, {
      checkedCount: 246,
      webAccessibleCount: 154,
      webRestrictedCount: 59,
      webUnknownCount: 33,
      unlocatedCount: 1,
      egressUnverifiableCount: 0,
      egressChangedCount: 6,
      latencyOverThresholdCount: 0,
      latencyFailedCount: 4,
      conversionErrorCount: 0,
      protocolIncompatibleCount: 0,
      duplicateEgressCount: 85,
      rankedNodeCount: 58,
      regionCount: 4,
    });
    assert.equal(
      snapshot.data.stats.webAccessibleCount +
        snapshot.data.stats.webRestrictedCount +
        snapshot.data.stats.webUnknownCount,
      snapshot.data.stats.checkedCount,
    );
    const expectedRegions = fixture.expected_round.summary.regions;
    assert.deepEqual(
      snapshot.data.regions.map((region) => region.regionCode.toUpperCase()).sort(),
      ['DE', 'JP', 'SG', 'US'],
    );
    let candidateTotal = 0;
    for (const code of ['JP', 'SG', 'US', 'DE']) {
      const expected = expectedRegions[code]!;
      const region = snapshot.data.regions.find(
        (item) => item.regionCode.toUpperCase() === code,
      );
      assert.ok(region, `缺少地区 ${code}`);
      assert.equal(region.nodes.length, expected.ranked);
      assert.deepEqual(region.rejected, {
        restricted: expected.by_reason['gemini_restricted'] ?? 0,
        unknown: expected.by_reason['gemini_unknown'] ?? 0,
        egressUnverifiable: expected.by_reason['exit_ip_unverified'] ?? 0,
        egressChanged: expected.by_reason['exit_ip_changed'] ?? 0,
        latencyOverThreshold: 0,
        latencyFailed: expected.by_reason['delay_failed'] ?? 0,
        conversionError: 0,
        duplicate: expected.by_reason['duplicate_exit'] ?? 0,
      });
      const rejectedTotal = Object.values(region.rejected).reduce((sum, count) => sum + count, 0);
      assert.equal(region.nodes.length + rejectedTotal, expected.candidates);
      candidateTotal += region.nodes.length + rejectedTotal;
    }
    assert.equal(candidateTotal + snapshot.data.stats.unlocatedCount, 246);
  } finally {
    await ctx.dispose();
  }
});
