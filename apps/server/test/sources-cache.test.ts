import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { StorageError, createNodeStorageFs } from '../src/storage/index.ts';
import {
  failure,
  parseSubscriptionText,
  subscriptionError,
  type ParsedSubscription,
  type SubscriptionResult,
} from '../src/subscription/index.ts';
import { buildRawNodes, type SourceOperationResult } from '../src/sources/index.ts';
import {
  createFetchMap,
  createSourceTestContext,
  fixtureSubscription,
  issueNodeLink,
  parseFixture,
  parseResponse,
  SUBSCRIPTIONS,
  type FetchRoute,
} from './sources-test-helpers.ts';
import {
  T1,
  T2,
  T3,
  T4,
  T5,
  T6,
  T7,
  T8,
  createFaultFs,
  makeBatch,
  makePublishedNode,
  withRawDb,
} from './storage-test-helpers.ts';

const T9 = '2026-12-17T09:00:00.000Z';
const T10 = '2026-12-17T20:00:00.000Z';
const NEXT_DAY_0300 = '2026-12-18T03:00:10+08:00';
const NEXT_DAY_0300_UTC = '2026-12-17T19:00:10.000Z';

function resolveRoute(route: FetchRoute, url: string) {
  return typeof route === 'function' ? route(url) : route;
}

function nodeByName(nodes: readonly { name: string; nodeKey: string }[], name: string) {
  const found = nodes.find((node) => node.name === name);
  assert.ok(found, `缺少节点：${name}`);
  return found;
}

test('200 条完整缓存：过期/超时/空清单/解析不完整/写入失败后仍复测全部 200 条，重启跨 03:00 后恢复，有效新清单撤下消失节点', async () => {
  const urlA = 'https://cache.proxyhub-fixture.invalid/sub/200.yaml';
  const urlB = 'https://other.proxyhub-fixture.invalid/sub/update-b.yaml';
  let routeA: FetchRoute = parseFixture('normal-200.yaml');
  let routeB: FetchRoute = parseFixture('update-b.yaml');
  const fetcher = async (url: string) => {
    if (url === urlA) return await resolveRoute(routeA, url);
    if (url === urlB) return await resolveRoute(routeB, url);
    return { ok: false as const, error: { code: 'invalid_url' as const, message: '订阅链接无效' } };
  };
  let failWrites = false;
  const fault = createFaultFs(
    (filePath) => failWrites && filePath.includes(`${path.sep}sources${path.sep}`),
  );
  const ctx = createSourceTestContext({ fs: fault.fs, fetchSubscription: fetcher });
  try {
    ctx.setClock(T1);
    const addedA = await ctx.service.addSource({ id: 'src-cache-200', name: '缓存线路', url: urlA });
    assert.equal(addedA.cachedNodeCount, 200);
    ctx.setClock(T2);
    const addedB = await ctx.service.addSource({ id: 'src-other', name: '其他线路', url: urlB });
    assert.equal(addedB.cachedNodeCount, 3);
    assert.equal(ctx.triggers.length, 2);

    const cachedV1 = ctx.service.getCachedList('src-cache-200')!;
    assert.equal(cachedV1.nodes.length, 200);
    const jp25Key = nodeByName(cachedV1.nodes, 'JP 缓存线路 25').nodeKey;
    const usUnknownKey = nodeByName(cachedV1.nodes, '西雅图 无法确认 01').nodeKey;
    const jp01Key = nodeByName(cachedV1.nodes, 'JP 缓存线路 01').nodeKey;
    const sgRestricted = nodeByName(cachedV1.nodes, '狮城 受限 01');
    const linkJp25 = issueNodeLink(ctx.storage, 'src-cache-200', jp25Key, { id: 'link-jp25' });
    const linkUsUnknown = issueNodeLink(ctx.storage, 'src-cache-200', usUnknownKey, {
      id: 'link-us-unknown',
    });
    const linkJp01 = issueNodeLink(ctx.storage, 'src-cache-200', jp01Key, { id: 'link-jp01' });
    const linkSgRestricted = issueNodeLink(ctx.storage, 'src-cache-200', sgRestricted.nodeKey, {
      id: 'link-sg-restricted',
    });

    // 模拟 200 条中仅 18 条入选并发布；缓存仍保留全部 200 条。
    const selectedNodes = cachedV1.nodes.slice(0, 18).map((node, index) =>
      makePublishedNode('src-cache-200', 1, node.nodeKey, {
        name: node.name,
        egressIp: `192.0.2.${index + 1}`,
        regionCode: 'jp',
        latencyMs: 30 + index,
        confirmedAt: T1,
      }),
    );
    ctx.storage.publishing.commitPublishBatch({
      expectedGeneration: 0,
      batch: makeBatch({
        id: 'batch-18',
        taskId: 'task-200',
        decision: 'published_new',
        generatedAt: T2,
        publishedAt: T2,
        regions: [{ regionCode: 'jp', nodes: selectedNodes }],
      }),
    });
    const publishedBefore = ctx.storage.publishing.getDistribution().status.activeBatch;
    assert.equal(publishedBefore?.regions[0]?.nodes.length, 18);

    const metaBefore = ctx.service.getSourceListMetadata('src-cache-200')!;
    assert.equal(metaBefore.nodeCount, 200);
    const filesDirA = path.join(ctx.dataDir, 'sources', 'src-cache-200');
    assert.equal(createNodeStorageFs().listFilesRecursive(filesDirA).length, 1);

    // 5 类失败 + 写入失败：逐源失败保留全部 200 条缓存、成功时间与已发布内容，其他源不变。
    const failureRuns: Array<{
      clock: string;
      route: FetchRoute;
      code: string;
      messagePart: string;
    }> = [
      {
        clock: T3,
        route: failure(subscriptionError('http_error', { status: 403 })),
        code: 'http_error',
        messagePart: 'HTTP 403',
      },
      {
        clock: T4,
        route: failure(subscriptionError('timeout', { timeoutMs: 30_000 })),
        code: 'timeout',
        messagePart: '超时',
      },
      { clock: T5, route: parseResponse('empty.yaml'), code: 'empty_list', messagePart: '为空' },
      {
        clock: T6,
        route: parseResponse('incomplete.yaml'),
        code: 'incomplete_node',
        messagePart: '缺少必填字段',
      },
      { clock: T7, route: parseResponse('corrupt.yaml'), code: 'invalid_yaml', messagePart: 'YAML' },
    ];

    for (const run of failureRuns) {
      routeA = run.route;
      ctx.setClock(run.clock);
      const triggerCountBefore: number = ctx.triggers.length;
      const otherBefore = ctx.service.getSource('src-other');
      const result = await ctx.service.refreshSource('src-cache-200');
      assert.equal(result.operation, 'refresh');
      assert.equal(result.fetched, false, run.code);
      assert.equal(result.failure?.code, run.code, run.code);
      assert.equal(result.failure?.message.includes(run.messagePart), true, run.code);
      assert.equal(result.cacheAvailable, true, run.code);
      assert.equal(result.cachedNodeCount, 200, run.code);
      assert.equal(result.usingCache, true, run.code);
      assert.equal(result.versionChange.changed, false, run.code);
      assert.equal(result.versionChange.nextListVersion, 1, run.code);
      assert.equal(result.versionChange.removedNodeKeys.length, 0, run.code);
      assert.equal(result.versionChange.withdrawal, null, run.code);
      assert.equal(result.revokedSingleNodeLinkIds.length, 0, run.code);
      assert.equal(result.requiresRegeneration, false, run.code);
      assert.equal(result.requiresReprobe, true, run.code);
      assert.equal(result.message.includes('正在使用缓存复测'), true, run.code);
      assert.equal(result.message.includes('200 个节点'), true, run.code);
      assert.deepEqual(result.detection, {
        sourceId: 'src-cache-200',
        trigger: 'manual_single',
        scope: { kind: 'sources', sourceIds: ['src-cache-200'] },
        reason: 'source_refresh_failed',
        listVersion: 1,
        nodeCount: 200,
        useCachedListAsIs: true,
        requestedAt: run.clock,
      });
      assert.equal(ctx.triggers.length, triggerCountBefore + 1);
      assert.equal(ctx.service.getSource('src-cache-200')?.listVersion, 1);
      assert.equal(ctx.service.getSource('src-cache-200')?.fetchStatus.state, 'failed_using_cache');
      assert.equal(ctx.service.getSource('src-cache-200')?.fetchStatus.usingCache, true);
      assert.equal(ctx.service.getSource('src-cache-200')?.fetchStatus.lastSuccessAt, T1);
      assert.equal(ctx.service.getSource('src-cache-200')?.fetchStatus.lastAttemptAt, run.clock);
      const metaNow = ctx.service.getSourceListMetadata('src-cache-200')!;
      assert.equal(metaNow.sha256, metaBefore.sha256);
      assert.equal(metaNow.nodeCount, 200);
      const listNow = ctx.service.getCachedList('src-cache-200')!;
      assert.equal(listNow.nodes.length, 200);
      assert.equal(listNow.nodes.some((node) => node.name === '狮城 受限 01'), true);
      assert.equal(createNodeStorageFs().listFilesRecursive(filesDirA).length, 1);
      assert.deepEqual(ctx.service.getSource('src-other'), otherBefore);
      assert.deepEqual(
        ctx.storage.publishing.getDistribution().status.activeBatch,
        publishedBefore,
      );
    }

    // 写入失败（文件系统）：保留旧缓存并继续用缓存复测 200 条，不留下半成品文件。
    routeA = parseFixture('normal-200.yaml');
    failWrites = true;
    ctx.setClock(T8);
    const failedWritesBefore = fault.state.failedWrites;
    const triggersBeforeWriteFailure = ctx.triggers.length;
    const writeFailed = await ctx.service.refreshSource('src-cache-200');
    failWrites = false;
    assert.equal(fault.state.failedWrites > failedWritesBefore, true);
    assert.equal(writeFailed.fetched, false);
    assert.equal(writeFailed.failure?.code, 'storage_write_failed');
    assert.equal(writeFailed.failure?.message.includes('写入原始节点清单失败'), true);
    assert.equal(writeFailed.cacheAvailable, true);
    assert.equal(writeFailed.cachedNodeCount, 200);
    assert.equal(writeFailed.usingCache, true);
    assert.equal(writeFailed.versionChange.changed, false);
    assert.equal(writeFailed.versionChange.nextListVersion, 1);
    assert.equal(writeFailed.versionChange.withdrawal, null);
    assert.equal(writeFailed.requiresReprobe, true);
    assert.equal(writeFailed.message.includes('正在使用缓存复测'), true);
    assert.deepEqual(writeFailed.detection, {
      sourceId: 'src-cache-200',
      trigger: 'manual_single',
      scope: { kind: 'sources', sourceIds: ['src-cache-200'] },
      reason: 'source_refresh_failed',
      listVersion: 1,
      nodeCount: 200,
      useCachedListAsIs: true,
      requestedAt: T8,
    });
    assert.equal(ctx.triggers.length, triggersBeforeWriteFailure + 1);
    assert.equal(ctx.service.getSource('src-cache-200')?.fetchStatus.state, 'failed_using_cache');
    assert.equal(ctx.service.getSource('src-cache-200')?.fetchStatus.lastSuccessAt, T1);
    assert.equal(ctx.service.getSourceListMetadata('src-cache-200')?.sha256, metaBefore.sha256);
    assert.equal(ctx.service.getCachedList('src-cache-200')?.nodes.length, 200);
    assert.equal(createNodeStorageFs().listFilesRecursive(filesDirA).length, 1);
    assert.deepEqual(
      ctx.storage.publishing.getDistribution().status.activeBatch,
      publishedBefore,
    );

    // 其他来源独立刷新成功，不影响失败来源的拉取时间、缓存与状态。
    routeB = parseFixture('update-b-v2.yaml');
    ctx.setClock(T9);
    const sourceABeforeB = ctx.service.getSource('src-cache-200');
    const triggersBeforeB = ctx.triggers.length;
    const refreshedB = await ctx.service.refreshSource('src-other');
    assert.equal(refreshedB.fetched, true);
    assert.equal(refreshedB.failure, null);
    assert.equal(refreshedB.source?.listVersion, 2);
    assert.equal(refreshedB.source?.fetchStatus.state, 'ok');
    assert.equal(refreshedB.source?.fetchStatus.lastSuccessAt, T9);
    assert.equal(refreshedB.cachedNodeCount, 2);
    assert.equal(refreshedB.versionChange.removedNodeKeys.length, 2);
    assert.equal(refreshedB.detection?.reason, 'source_refreshed');
    assert.equal(refreshedB.detection?.listVersion, 2);
    assert.equal(ctx.triggers.length, triggersBeforeB + 1);
    assert.deepEqual(ctx.service.getSource('src-cache-200'), sourceABeforeB);
    assert.equal(ctx.service.getSourceListMetadata('src-cache-200')?.sha256, metaBefore.sha256);

    // 重启后恢复：完整 200 条缓存、版本 1、失败状态与成功时间保持；次日 03:00（UTC+8）仍按 200 条触发复测。
    ctx.reopen();
    const restoredSource = ctx.service.getSource('src-cache-200');
    assert.equal(restoredSource?.listVersion, 1);
    assert.equal(restoredSource?.enabled, true);
    assert.equal(restoredSource?.fetchStatus.state, 'failed_using_cache');
    assert.equal(restoredSource?.fetchStatus.lastSuccessAt, T1);
    assert.equal(restoredSource?.fetchStatus.error?.code, 'storage_write_failed');
    const snapshot = ctx.service.getDetectionSnapshot('src-cache-200');
    assert.deepEqual(snapshot?.snapshot, {
      sourceId: 'src-cache-200',
      listVersion: 1,
      enabled: true,
    });
    assert.equal(snapshot?.nodes.length, 200);
    assert.equal(snapshot?.list?.sha256, metaBefore.sha256);
    assert.equal(
      snapshot?.nodes.some((node) => node.name === '狮城 受限 01'),
      true,
      '原先落选的节点仍在原始清单中供下次复测',
    );

    routeA = failure(subscriptionError('http_error', { status: 403 }));
    ctx.setClock(NEXT_DAY_0300);
    const triggersBeforeNextDay = ctx.triggers.length;
    const nextDay = await ctx.service.refreshSource('src-cache-200');
    assert.equal(nextDay.fetched, false);
    assert.equal(nextDay.cachedNodeCount, 200);
    assert.equal(nextDay.detection?.nodeCount, 200);
    assert.equal(nextDay.detection?.listVersion, 1);
    assert.equal(nextDay.detection?.useCachedListAsIs, true);
    assert.equal(nextDay.detection?.requestedAt, NEXT_DAY_0300_UTC);
    assert.equal(ctx.triggers.length, triggersBeforeNextDay + 1);
    assert.equal(ctx.service.getSource('src-cache-200')?.fetchStatus.lastSuccessAt, T1);
    assert.equal(ctx.service.getCachedList('src-cache-200')?.nodes.length, 200);

    // 恢复有效非空新清单：199 条替换成功，消失节点及时撤下并撤销对应旧单节点链接。
    routeA = parseFixture('normal-200-v2.yaml');
    ctx.setClock(T10);
    const triggersBeforeReplace = ctx.triggers.length;
    const replaced = await ctx.service.refreshSource('src-cache-200');
    assert.equal(replaced.fetched, true);
    assert.equal(replaced.failure, null);
    assert.equal(replaced.source?.listVersion, 2);
    assert.equal(replaced.source?.fetchStatus.state, 'ok');
    assert.equal(replaced.source?.fetchStatus.lastSuccessAt, T10);
    assert.equal(replaced.cachedNodeCount, 199);
    assert.equal(replaced.versionChange.previousListVersion, 1);
    assert.equal(replaced.versionChange.nextListVersion, 2);
    assert.equal(replaced.versionChange.changed, true);
    assert.deepEqual(
      [...replaced.versionChange.removedNodeKeys].sort(),
      [jp25Key, usUnknownKey].sort(),
    );
    const expectedV2 = buildRawNodes('src-cache-200', fixtureSubscription('normal-200-v2.yaml'));
    const de21Key = nodeByName(expectedV2, '法兰克福 缓存线路 21').nodeKey;
    assert.deepEqual(replaced.versionChange.addedNodeKeys, [de21Key]);
    assert.equal(replaced.versionChange.withdrawal?.reason, 'list_replaced');
    assert.equal(replaced.versionChange.withdrawal?.allNodes, false);
    assert.deepEqual(
      [...replaced.versionChange.withdrawal!.nodeKeys].sort(),
      [jp25Key, usUnknownKey].sort(),
    );
    assert.deepEqual(
      [...replaced.revokedSingleNodeLinkIds].sort(),
      [linkJp25, linkUsUnknown].sort(),
    );
    assert.equal(replaced.affectedSingleNodeCount, 2);
    assert.equal(replaced.requiresRegeneration, true);
    assert.deepEqual(replaced.detection, {
      sourceId: 'src-cache-200',
      trigger: 'manual_single',
      scope: { kind: 'sources', sourceIds: ['src-cache-200'] },
      reason: 'source_refreshed',
      listVersion: 2,
      nodeCount: 199,
      useCachedListAsIs: true,
      requestedAt: T10,
    });
    assert.equal(ctx.triggers.length, triggersBeforeReplace + 1);
    const newList = ctx.service.getCachedList('src-cache-200')!;
    assert.equal(newList.nodes.length, 199);
    assert.equal(newList.nodes.some((node) => node.name === 'JP 缓存线路 25'), false);
    assert.equal(newList.nodes.some((node) => node.name === '西雅图 无法确认 01'), false);
    assert.equal(newList.nodes.some((node) => node.name === '法兰克福 缓存线路 21'), true);
    assert.equal(ctx.storage.links.getIssuedLink(linkJp25)?.revokedAt, T10);
    assert.equal(ctx.storage.links.getIssuedLink(linkUsUnknown)?.revokedAt, T10);
    assert.equal(ctx.storage.links.getIssuedLink(linkJp01)?.revokedAt, null);
    assert.equal(ctx.storage.links.getIssuedLink(linkSgRestricted)?.revokedAt, null);
    assert.equal(createNodeStorageFs().listFilesRecursive(filesDirA).length, 1);
    assert.equal(ctx.service.getSourceListMetadata('src-cache-200')?.sha256 !== metaBefore.sha256, true);
    // 本模块不改动已发布批次；由 PH20 在同一事务中依据撤下范围处理。
    assert.deepEqual(
      ctx.storage.publishing.getDistribution().status.activeBatch,
      publishedBefore,
    );
  } finally {
    ctx.dispose();
  }
});

test('首次拉取失败且无缓存明确提示并跳过；重复失败仍无缓存；数据库写入失败仍用旧缓存触发复测', async () => {
  const urlA = 'https://cache.proxyhub-fixture.invalid/sub/200.yaml';
  const urlTimeout = 'https://cache.proxyhub-fixture.invalid/sub/timeout';
  const urlEmpty = 'https://cache.proxyhub-fixture.invalid/sub/empty';
  const routes: Record<string, FetchRoute> = {
    [urlTimeout]: failure(subscriptionError('timeout', { timeoutMs: 30_000 })),
    [urlEmpty]: parseResponse('empty.yaml'),
    [urlA]: parseFixture('normal-200.yaml'),
  };
  const ctx = createSourceTestContext({
    fetchSubscription: createFetchMap(routes),
    generateId: () => 'src-generated-1',
  });
  try {
    ctx.setClock(T1);
    const added = await ctx.service.addSource({ name: '首次失败', url: urlTimeout });
    assert.equal(added.sourceId, 'src-generated-1');
    assert.equal(added.fetched, false);
    assert.equal(added.failure?.code, 'timeout');
    assert.equal(added.failure?.message.includes('超时'), true);
    assert.equal(added.source?.listVersion, 0);
    assert.equal(added.source?.fetchStatus.state, 'failed_no_cache');
    assert.equal(added.source?.fetchStatus.usingCache, false);
    assert.equal(added.source?.fetchStatus.lastSuccessAt, null);
    assert.equal(added.source?.fetchStatus.lastAttemptAt, T1);
    assert.equal(added.cacheAvailable, false);
    assert.equal(added.cachedNodeCount, 0);
    assert.equal(added.usingCache, false);
    assert.equal(added.detection, null);
    assert.equal(added.message.includes('暂无可用缓存'), true);
    assert.equal(added.message.includes('跳过'), true);
    assert.equal(ctx.triggers.length, 0);
    assert.equal(ctx.service.getCachedList('src-generated-1'), null);

    // 持续失败不清空（也无缓存可清空），仍明确提示暂无可用缓存并跳过。
    ctx.setClock(T2);
    const refreshed = await ctx.service.refreshSource('src-generated-1');
    assert.equal(refreshed.fetched, false);
    assert.equal(refreshed.failure?.code, 'timeout');
    assert.equal(refreshed.cacheAvailable, false);
    assert.equal(refreshed.cachedNodeCount, 0);
    assert.equal(refreshed.usingCache, false);
    assert.equal(refreshed.detection, null);
    assert.equal(refreshed.message.includes('暂无可用缓存'), true);
    assert.equal(refreshed.message.includes('跳过'), true);
    assert.equal(ctx.service.getSource('src-generated-1')?.fetchStatus.state, 'failed_no_cache');
    assert.equal(ctx.triggers.length, 0);

    const addedEmpty = await ctx.service.addSource({
      id: 'src-empty',
      name: '空清单',
      url: urlEmpty,
    });
    assert.equal(addedEmpty.failure?.code, 'empty_list');
    assert.equal(addedEmpty.source?.fetchStatus.state, 'failed_no_cache');
    assert.equal(addedEmpty.message.includes('暂无可用缓存'), true);
    assert.equal(addedEmpty.detection, null);
    assert.equal(ctx.triggers.length, 0);

    // 数据库写入失败（触发器模拟写满）：文件回滚清理、旧 200 条缓存保留并触发缓存复测。
    ctx.setClock(T3);
    await ctx.service.addSource({ id: 'src-db-fail', name: '数据库写入失败', url: urlA });
    assert.equal(ctx.service.getCachedList('src-db-fail')?.nodes.length, 200);
    const metaBefore = ctx.service.getSourceListMetadata('src-db-fail')!;
    const sourceBefore = ctx.service.getSource('src-db-fail')!;
    const filesDir = path.join(ctx.dataDir, 'sources', 'src-db-fail');
    const triggersBefore = ctx.triggers.length;

    withRawDb(ctx.dataDir, (db) => {
      db.exec(`
        CREATE TRIGGER fail_sources_update_ph12
        BEFORE UPDATE ON sources
        BEGIN
          SELECT RAISE(ABORT, '模拟磁盘写满');
        END;
      `);
    });
    let dbWriteFailed: SourceOperationResult;
    try {
      routes[urlA] = parseFixture('normal-200-v2.yaml');
      ctx.setClock(T4);
      dbWriteFailed = await ctx.service.refreshSource('src-db-fail');
    } finally {
      withRawDb(ctx.dataDir, (db) => {
        db.exec('DROP TRIGGER IF EXISTS fail_sources_update_ph12');
      });
    }
    assert.equal(dbWriteFailed.fetched, false);
    assert.equal(dbWriteFailed.failure?.code, 'storage_write_failed');
    assert.equal(dbWriteFailed.cacheAvailable, true);
    assert.equal(dbWriteFailed.cachedNodeCount, 200);
    assert.equal(dbWriteFailed.requiresReprobe, true);
    assert.equal(dbWriteFailed.message.includes('正在使用缓存复测'), true);
    assert.deepEqual(dbWriteFailed.detection, {
      sourceId: 'src-db-fail',
      trigger: 'manual_single',
      scope: { kind: 'sources', sourceIds: ['src-db-fail'] },
      reason: 'source_refresh_failed',
      listVersion: 1,
      nodeCount: 200,
      useCachedListAsIs: true,
      requestedAt: T4,
    });
    assert.equal(ctx.triggers.length, triggersBefore + 1);
    const sourceAfter = ctx.service.getSource('src-db-fail')!;
    assert.equal(sourceAfter.listVersion, sourceBefore.listVersion);
    assert.equal(sourceAfter.fetchStatus.lastSuccessAt, sourceBefore.fetchStatus.lastSuccessAt);
    assert.equal(ctx.service.getSourceListMetadata('src-db-fail')?.sha256, metaBefore.sha256);
    assert.equal(ctx.service.getCachedList('src-db-fail')?.nodes.length, 200);
    assert.equal(createNodeStorageFs().listFilesRecursive(filesDir).length, 1);
  } finally {
    ctx.dispose();
  }
});

test('换链写入失败保留原链接、缓存与成功时间，恢复后可重试成功', async () => {
  const urlOld = 'https://cache.proxyhub-fixture.invalid/sub/200.yaml';
  const urlNew = 'https://cache.proxyhub-fixture.invalid/sub/200-v2.yaml';
  const routes: Record<string, FetchRoute> = {
    [urlOld]: parseFixture('normal-200.yaml'),
    [urlNew]: parseFixture('normal-200-v2.yaml'),
  };
  let failWrites = false;
  const fault = createFaultFs(
    (filePath) => failWrites && filePath.includes(`${path.sep}sources${path.sep}`),
  );
  const ctx = createSourceTestContext({ fs: fault.fs, fetchSubscription: createFetchMap(routes) });
  try {
    ctx.setClock(T1);
    await ctx.service.addSource({ id: 'src-200', name: '缓存线路', url: urlOld });
    const metaBefore = ctx.service.getSourceListMetadata('src-200')!;
    const filesDir = path.join(ctx.dataDir, 'sources', 'src-200');
    const triggersBefore = ctx.triggers.length;

    failWrites = true;
    ctx.setClock(T2);
    const failed = await ctx.service.editSource({ sourceId: 'src-200', name: '新名称', url: urlNew });
    failWrites = false;
    assert.equal(failed.operation, 'change_link');
    assert.equal(failed.fetched, false);
    assert.equal(failed.failure?.code, 'storage_write_failed');
    assert.equal(failed.source?.url, urlOld);
    assert.equal(failed.source?.name, '缓存线路');
    assert.equal(failed.source?.listVersion, 1);
    assert.equal(failed.source?.fetchStatus.state, 'failed_using_cache');
    assert.equal(failed.source?.fetchStatus.lastSuccessAt, T1);
    assert.equal(failed.cachedNodeCount, 200);
    assert.equal(failed.usingCache, true);
    assert.equal(failed.versionChange.changed, false);
    assert.equal(failed.versionChange.nextListVersion, 1);
    assert.equal(failed.versionChange.withdrawal, null);
    assert.equal(failed.detection, null);
    assert.equal(failed.message.includes('未切换'), true);
    assert.equal(failed.message.includes('已保留原链接和缓存'), true);
    assert.deepEqual(ctx.service.getSourceListMetadata('src-200'), metaBefore);
    assert.equal(ctx.service.getCachedList('src-200')?.nodes.length, 200);
    assert.equal(createNodeStorageFs().listFilesRecursive(filesDir).length, 1);
    assert.equal(ctx.triggers.length, triggersBefore);

    ctx.setClock(T3);
    const retried = await ctx.service.editSource({ sourceId: 'src-200', name: '新名称', url: urlNew });
    assert.equal(retried.fetched, true);
    assert.equal(retried.failure, null);
    assert.equal(retried.source?.url, urlNew);
    assert.equal(retried.source?.name, '新名称');
    assert.equal(retried.source?.listVersion, 2);
    assert.equal(retried.source?.fetchStatus.state, 'ok');
    assert.equal(retried.source?.fetchStatus.lastSuccessAt, T3);
    assert.equal(retried.cachedNodeCount, 199);
    assert.equal(retried.versionChange.changed, true);
    assert.equal(retried.versionChange.removedNodeKeys.length, 2);
    assert.equal(retried.versionChange.addedNodeKeys.length, 1);
    assert.equal(retried.detection?.reason, 'source_link_changed');
    assert.equal(ctx.triggers.length, triggersBefore + 1);
    assert.equal(createNodeStorageFs().listFilesRecursive(filesDir).length, 1);
  } finally {
    ctx.dispose();
  }
});

test('旧任务不能写回：拉取期间来源被停用或清单版本已变化时拒绝写入', async () => {
  const url = 'https://sources.proxyhub-fixture.invalid/sub/8c7e.yaml';
  const deferreds: Array<{ promise: Promise<void>; release: () => void }> = [];
  let fetchMode: 'immediate' | 'deferred' = 'immediate';
  const parsed = parseFixture('normal-8c7e.yaml');
  const fetcher = async () => {
    if (fetchMode === 'immediate') return parsed;
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    deferreds.push({ promise, release });
    await promise;
    return parsed;
  };
  const ctx = createSourceTestContext({ fetchSubscription: fetcher });
  try {
    ctx.setClock(T1);
    await ctx.service.addSource({ id: 'src-a', name: '来源 A', url });
    assert.equal(ctx.triggers.length, 1);

    // 停用期间旧拉取结果不能写回。
    fetchMode = 'deferred';
    deferreds.length = 0;
    ctx.setClock(T2);
    const pendingRefresh = ctx.service.refreshSource('src-a');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const firstDeferred = deferreds.shift();
    if (!firstDeferred) throw new Error('拉取应已开始');
    ctx.service.disableSource('src-a');
    firstDeferred.release();
    await assert.rejects(pendingRefresh, (error: unknown) => {
      assert.equal(error instanceof StorageError, true);
      assert.equal((error as StorageError).code, 'SOURCE_DISABLED');
      return true;
    });
    assert.equal(ctx.service.getSource('src-a')?.enabled, false);
    assert.equal(ctx.service.getSource('src-a')?.listVersion, 1);
    assert.equal(ctx.service.getCachedList('src-a')?.nodes.length, 8);
    assert.equal(ctx.triggers.length, 1);

    // 重新启用后，两个并发拉取：先完成者写入版本 2，迟到者因版本冲突被拒收。
    ctx.service.enableSource('src-a');
    assert.equal(ctx.triggers.length, 2);
    fetchMode = 'deferred';
    deferreds.length = 0;
    ctx.setClock(T3);
    const staleRefresh = ctx.service.refreshSource('src-a');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const staleDeferred = deferreds.shift();
    if (!staleDeferred) throw new Error('旧拉取应已开始');
    fetchMode = 'immediate';
    ctx.setClock(T4);
    const newer = await ctx.service.refreshSource('src-a');
    assert.equal(newer.fetched, true);
    assert.equal(newer.source?.listVersion, 2);

    fetchMode = 'deferred';
    staleDeferred.release();
    await assert.rejects(staleRefresh, (error: unknown) => {
      assert.equal(error instanceof StorageError, true);
      assert.equal((error as StorageError).code, 'VERSION_CONFLICT');
      return true;
    });
    assert.equal(ctx.service.getSource('src-a')?.listVersion, 2);
    assert.equal(ctx.service.getSource('src-a')?.fetchStatus.lastSuccessAt, T4);
    assert.equal(ctx.service.getCachedList('src-a')?.nodes.length, 8);
  } finally {
    ctx.dispose();
  }
});

test('连接参数重复的清单按同源确定性去重：保留最后一条，导入成功且缓存/版本语义不变', async () => {
  const url = 'https://sources.proxyhub-fixture.invalid/sub/8c7e.yaml';
  const urlDuplicate = 'https://sources.proxyhub-fixture.invalid/sub/duplicate.yaml';
  const base = fixtureSubscription('normal-8c7e.yaml');
  const duplicate: SubscriptionResult<ParsedSubscription> = {
    ok: true,
    value: {
      ...base,
      nodes: [
        // 模拟真实 provider：前部为流量/到期占位项，最后一条才是实际节点（连接参数相同、名称不同）。
        { ...base.nodes[0]!, index: 0, name: '流量信息占位' },
        { ...base.nodes[0]!, index: 1, name: '到期信息占位' },
        { ...base.nodes[0]!, index: 2, name: base.nodes[0]!.name },
        ...base.nodes.slice(1).map((node, offset) => ({ ...node, index: offset + 3 })),
      ],
    },
  };
  const routes: Record<string, FetchRoute> = {
    [url]: parseFixture('normal-8c7e.yaml'),
    [urlDuplicate]: duplicate,
  };
  const ctx = createSourceTestContext({ fetchSubscription: createFetchMap(routes) });
  try {
    ctx.setClock(T1);
    await ctx.service.addSource({ id: 'src-dup', name: '重复清单', url });
    const metaBefore = ctx.service.getSourceListMetadata('src-dup')!;
    assert.equal(metaBefore.nodeCount, 8);

    const addedDuplicate = await ctx.service.addSource({
      id: 'src-dup-new',
      name: '首次重复清单',
      url: urlDuplicate,
    });
    assert.equal(addedDuplicate.fetched, true);
    assert.equal(addedDuplicate.failure, null);
    assert.equal(addedDuplicate.source?.fetchStatus.state, 'ok');
    assert.equal(addedDuplicate.cachedNodeCount, 8);
    assert.equal(addedDuplicate.detection?.nodeCount, 8);
    assert.equal(addedDuplicate.message.includes('保存 8 个节点'), true);
    const addedMeta = ctx.service.getSourceListMetadata('src-dup-new')!;
    assert.equal(addedMeta.nodeCount, 8);
    const addedNodes = ctx.service.getCachedList('src-dup-new')!.nodes;
    assert.equal(addedNodes.length, 8);
    assert.equal(addedNodes[0]?.name, base.nodes[0]!.name, '重复连接身份保留最后一条（实际节点名）');
    const expectedBaseNodes = buildRawNodes('src-dup-new', fixtureSubscription('normal-8c7e.yaml'));
    assert.equal(addedNodes[0]?.nodeKey, expectedBaseNodes[0]!.nodeKey, '去重不改变单节点身份摘要');
    assert.equal(addedNodes.some((node) => node.name.includes('占位')), false);

    routes[url] = duplicate;
    ctx.setClock(T2);
    const refreshed = await ctx.service.refreshSource('src-dup');
    assert.equal(refreshed.fetched, true);
    assert.equal(refreshed.failure, null);
    assert.equal(refreshed.cacheAvailable, true);
    assert.equal(refreshed.cachedNodeCount, 8);
    assert.equal(refreshed.usingCache, false);
    assert.equal(refreshed.versionChange.changed, true);
    assert.equal(refreshed.versionChange.nextListVersion, 2);
    assert.equal(refreshed.versionChange.removedNodeKeys.length, 0);
    assert.equal(refreshed.versionChange.addedNodeKeys.length, 0);
    assert.equal(refreshed.detection?.nodeCount, 8);
    assert.equal(refreshed.message.includes('8 个节点'), true);
    assert.equal(ctx.service.getSourceListMetadata('src-dup')?.nodeCount, 8);
    assert.equal(ctx.service.getCachedList('src-dup')?.nodes.length, 8);
    assert.equal(ctx.service.getCachedList('src-dup')?.nodes[0]?.name, base.nodes[0]!.name);
    assert.equal(ctx.service.getSource('src-dup')?.fetchStatus.lastSuccessAt, T2);
  } finally {
    ctx.dispose();
  }
});

test('AnyTLS 来源构建：字符串端口规范化、连接参数参与身份且改名不变', () => {
  const build = (proxyLines: string[]) => {
    const parsed = parseSubscriptionText(
      ['proxies:', ...proxyLines.map((line) => `  - ${line}`)].join('\n'),
    );
    assert.equal(parsed.ok, true, parsed.ok ? '' : JSON.stringify(parsed.error));
    if (!parsed.ok) throw new Error('unreachable');
    return buildRawNodes('src-anytls-source', parsed.value);
  };
  const baseLines = [
    'name: 香港 AnyTLS 01',
    'type: anytls',
    'server: edge-anytls.proxyhub-fixture.invalid',
    'port: "443"',
    'password: fixture-anytls-password-not-real',
    'sni: edge-anytls.proxyhub-fixture.invalid',
    'skip-cert-verify: true',
    'udp: true',
    'client-fingerprint: chrome',
  ];
  const nodes = build([baseLines.join('\n    ')]);
  assert.equal(nodes.length, 1);
  const node = nodes[0]!;
  assert.equal(node.port, 443);
  assert.equal(node.connection['port'], 443);
  assert.equal(node.connection['password'], 'fixture-anytls-password-not-real');
  assert.equal(node.connection['sni'], 'edge-anytls.proxyhub-fixture.invalid');
  assert.equal(node.connection['skip-cert-verify'], true);
  assert.equal(node.connection['udp'], true);
  assert.equal(node.connection['client-fingerprint'], 'chrome');

  const renamedWithNumericPort = build([
    baseLines
      .map((line) =>
        line.startsWith('name:')
          ? 'name: 改过的显示名'
          : line === 'port: "443"'
            ? 'port: 443'
            : line,
      )
      .join('\n    '),
  ]);
  assert.equal(renamedWithNumericPort[0]?.nodeKey, node.nodeKey, '改名与端口字符串形式保持身份');

  const changedPassword = build([
    baseLines
      .map((line) =>
        line.startsWith('password:') ? 'password: fixture-other-password-not-real' : line,
      )
      .join('\n    '),
  ]);
  assert.notEqual(changedPassword[0]?.nodeKey, node.nodeKey, 'AnyTLS password 变化形成新身份');
  const changedSni = build([
    baseLines
      .map((line) =>
        line.startsWith('sni:') ? 'sni: edge-anytls-2.proxyhub-fixture.invalid' : line,
      )
      .join('\n    '),
  ]);
  assert.notEqual(changedSni[0]?.nodeKey, node.nodeKey, 'AnyTLS sni 变化形成新身份');
});

test('同源重复连接保留最后一条并按末次出现排序，跨源相同连接保持独立', () => {
  const base = fixtureSubscription('normal-8c7e.yaml');
  const connA = base.nodes[0]!;
  const connB = base.nodes[1]!;
  const connC = base.nodes[2]!;
  const subscription: ParsedSubscription = {
    ...base,
    nodes: [
      { ...connA, index: 0, name: 'A 占位' },
      { ...connB, index: 1, name: 'B' },
      { ...connA, index: 2, name: 'A 实际节点' },
      { ...connC, index: 3, name: 'C' },
      { ...connB, index: 4, name: 'B 实际节点' },
    ],
  };
  const sameSource = buildRawNodes('src-dedupe', subscription);
  assert.deepEqual(
    sameSource.map((node) => node.name),
    ['A 实际节点', 'C', 'B 实际节点'],
    '重复连接身份保留最后一条，结果顺序按最后出现位置',
  );
  assert.equal(sameSource.length, 3);
  assert.equal(new Set(sameSource.map((node) => node.nodeKey)).size, 3);
  assert.deepEqual(
    buildRawNodes('src-dedupe', subscription).map((node) => node.nodeKey),
    sameSource.map((node) => node.nodeKey),
    '同源去重与身份摘要必须确定性',
  );

  const otherSource = buildRawNodes('src-other-dedupe', subscription);
  assert.equal(otherSource.length, 3, '跨源同名连接不互相去重');
  assert.deepEqual(
    otherSource.map((node) => node.name),
    sameSource.map((node) => node.name),
  );
  const keysBySource = new Map<string, Set<string>>();
  for (const sourceId of ['src-dedupe', 'src-other-dedupe']) {
    keysBySource.set(
      sourceId,
      new Set(buildRawNodes(sourceId, subscription).map((node) => node.nodeKey)),
    );
  }
  for (const key of keysBySource.get('src-dedupe')!) {
    assert.equal(keysBySource.get('src-other-dedupe')!.has(key), false, 'nodeKey 含来源 ID，跨源保持独立');
  }
});
