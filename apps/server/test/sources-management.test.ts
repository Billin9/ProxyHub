import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { StorageError, createNodeStorageFs, type StorageErrorCode } from '../src/storage/index.ts';
import { failure, subscriptionError } from '../src/subscription/index.ts';
import { parseClashSubscription } from '../src/nodes/index.ts';
import {
  buildRawNodes,
  type SourceTransactionContext,
} from '../src/sources/index.ts';
import {
  createFetchMap,
  createSourceTestContext,
  fixtureSubscription,
  issueNodeLink,
  issueQuickLink,
  parseFixture,
  parseResponse,
  SUBSCRIPTIONS,
  type FetchRoute,
} from './sources-test-helpers.ts';
import { parseSimpleYaml } from './helpers/simple-yaml.ts';
import {
  T1,
  T2,
  T3,
  T4,
  T5,
  T6,
  T7,
  expectStorageError,
  makeBatch,
  makePublishedNode,
} from './storage-test-helpers.ts';

async function expectRejectsStorageError(
  fn: () => Promise<unknown>,
  code: StorageErrorCode,
): Promise<void> {
  await assert.rejects(fn, (error: unknown) => {
    assert.equal(error instanceof StorageError, true, `期望 StorageError，实际 ${String(error)}`);
    assert.equal((error as StorageError).code, code);
    return true;
  });
}

function nodeByName(nodes: readonly { name: string; nodeKey: string }[], name: string) {
  const found = nodes.find((node) => node.name === name);
  assert.ok(found, `缺少节点：${name}`);
  return found;
}

test('添加即拉取并保存完整原始清单，节点身份与 PH06 一致，仅改名保留身份与缓存', async () => {
  const url = 'https://cache.proxyhub-fixture.invalid/sub/200.yaml';
  const parsed = parseFixture('normal-200.yaml');
  assert.equal(parsed.ok, true);
  let fetchCalls = 0;
  const baseFetcher = createFetchMap({ [url]: parsed });
  const ctx = createSourceTestContext({
    fetchSubscription: async (target) => {
      fetchCalls += 1;
      return baseFetcher(target);
    },
  });
  try {
    ctx.setClock(T1);
    const added = await ctx.service.addSource({
      id: 'src-200',
      name: '  缓存线路  ',
      url: `  ${url}  `,
    });
    assert.equal(added.operation, 'add');
    assert.equal(added.sourceId, 'src-200');
    assert.equal(added.source?.name, '缓存线路');
    assert.equal(added.source?.url, url);
    assert.equal(added.source?.listVersion, 1);
    assert.equal(added.source?.fetchStatus.state, 'ok');
    assert.equal(added.source?.fetchStatus.lastSuccessAt, T1);
    assert.equal(added.previousSource, null);
    assert.equal(added.fetched, true);
    assert.equal(added.failure, null);
    assert.equal(added.versionChange.previousListVersion, 0);
    assert.equal(added.versionChange.nextListVersion, 1);
    assert.equal(added.versionChange.changed, true);
    assert.equal(added.versionChange.removedNodeKeys.length, 0);
    assert.equal(added.versionChange.addedNodeKeys.length, 200);
    assert.equal(added.versionChange.withdrawal, null);
    assert.equal(added.requiresReprobe, true);
    assert.equal(added.cacheAvailable, true);
    assert.equal(added.cachedNodeCount, 200);
    assert.equal(added.usingCache, false);
    assert.equal(added.detectionError, null);
    assert.deepEqual(added.detection, {
      sourceId: 'src-200',
      trigger: 'manual_single',
      scope: { kind: 'sources', sourceIds: ['src-200'] },
      reason: 'source_added',
      listVersion: 1,
      nodeCount: 200,
      useCachedListAsIs: true,
      requestedAt: T1,
    });
    assert.equal(ctx.triggers.length, 1);
    assert.deepEqual(ctx.triggers[0], added.detection);
    assert.equal(fetchCalls, 1);

    const cached = ctx.service.getCachedList('src-200');
    assert.equal(cached?.listVersion, 1);
    assert.equal(cached?.nodes.length, 200);
    assert.equal(cached?.fetchedAt, T1);
    const firstNode = cached!.nodes[0]!;
    assert.equal(firstNode.name, 'JP 缓存线路 01');
    assert.equal(firstNode.protocol, 'ss');
    assert.equal(firstNode.server, 'edge-cache-jp-rank-01.proxyhub-fixture.invalid');
    assert.equal(firstNode.port, 23000);
    assert.match(firstNode.nodeKey, /^[0-9a-f]{64}$/);
    assert.equal(firstNode.connection['type'], 'ss');
    assert.equal(firstNode.connection['server'], firstNode.server);
    assert.equal(firstNode.connection['port'], firstNode.port);
    assert.equal(firstNode.connection['cipher'], 'aes-128-gcm');
    assert.equal(typeof firstNode.connection['password'], 'string');
    assert.equal('name' in firstNode.connection, false);

    // 与 PH06 parseClashSubscription 计算的 node key 完全一致。
    const yamlDoc = parseSimpleYaml(readFileSync(path.join(SUBSCRIPTIONS, 'normal-200.yaml'), 'utf8'));
    const ph06 = parseClashSubscription('src-200', yamlDoc);
    assert.equal(ph06.ok, true);
    if (ph06.ok) {
      assert.equal(ph06.nodes.length, 200);
      assert.deepEqual(
        new Set(ph06.nodes.map((node) => node.nodeKey)),
        new Set(cached!.nodes.map((node) => node.nodeKey)),
      );
    }

    // 仅改名：来源身份、清单版本、缓存、成功时间、已发单节点链接均保留，且不拉取、不触发检测。
    const keepLinkId = issueNodeLink(ctx.storage, 'src-200', firstNode.nodeKey, { id: 'link-keep' });
    const metadataBefore = ctx.service.getSourceListMetadata('src-200');
    ctx.setClock(T2);
    const renamed = await ctx.service.editSource({
      sourceId: 'src-200',
      name: '缓存线路改名',
      url,
    });
    assert.equal(renamed.operation, 'rename');
    assert.equal(renamed.source?.id, 'src-200');
    assert.equal(renamed.source?.name, '缓存线路改名');
    assert.equal(renamed.source?.url, url);
    assert.equal(renamed.source?.listVersion, 1);
    assert.equal(renamed.source?.fetchStatus.state, 'ok');
    assert.equal(renamed.source?.fetchStatus.lastSuccessAt, T1);
    assert.equal(renamed.fetched, false);
    assert.equal(renamed.failure, null);
    assert.equal(renamed.versionChange.changed, false);
    assert.equal(renamed.versionChange.removedNodeKeys.length, 0);
    assert.equal(renamed.detection, null);
    assert.equal(renamed.message.includes('保持不变'), true);
    assert.equal(fetchCalls, 1);
    assert.equal(ctx.triggers.length, 1);
    assert.deepEqual(ctx.service.getSourceListMetadata('src-200'), metadataBefore);
    assert.deepEqual(ctx.service.getCachedList('src-200')?.nodes, cached!.nodes);
    assert.equal(ctx.storage.links.getIssuedLink(keepLinkId)?.revokedAt, null);
    assert.equal(
      createNodeStorageFs().listFilesRecursive(path.join(ctx.dataDir, 'sources', 'src-200')).length,
      1,
    );
  } finally {
    ctx.dispose();
  }
});

test('换链：有效新清单原子切换并撤销消失节点链接；失败保留原链接、缓存与成功时间', async () => {
  const oldUrl = 'https://cache.proxyhub-fixture.invalid/sub/200.yaml';
  const goodUrl = 'https://cache.proxyhub-fixture.invalid/sub/200-v2.yaml';
  const otherUrl = 'https://other.proxyhub-fixture.invalid/sub/8c7e.yaml';
  const bad403 = 'https://cache.proxyhub-fixture.invalid/sub/expired';
  const badTimeout = 'https://cache.proxyhub-fixture.invalid/sub/timeout';
  const badEmpty = 'https://cache.proxyhub-fixture.invalid/sub/empty';
  const badIncomplete = 'https://cache.proxyhub-fixture.invalid/sub/incomplete';
  const badCorrupt = 'https://cache.proxyhub-fixture.invalid/sub/corrupt';

  const routes: Record<string, FetchRoute> = {
    [oldUrl]: parseFixture('normal-200.yaml'),
    [goodUrl]: parseFixture('normal-200-v2.yaml'),
    [otherUrl]: parseFixture('normal-8c7e.yaml'),
    [bad403]: failure(subscriptionError('http_error', { status: 403 })),
    [badTimeout]: failure(subscriptionError('timeout', { timeoutMs: 30_000 })),
    [badEmpty]: parseResponse('empty.yaml'),
    [badIncomplete]: parseResponse('incomplete.yaml'),
    [badCorrupt]: parseResponse('corrupt.yaml'),
  };
  const ctx = createSourceTestContext({ fetchSubscription: createFetchMap(routes) });
  try {
    ctx.setClock(T1);
    await ctx.service.addSource({ id: 'src-200', name: '缓存线路', url: oldUrl });
    await ctx.service.addSource({ id: 'src-other', name: '其他线路', url: otherUrl });
    assert.equal(ctx.triggers.length, 2);

    const cachedV1 = ctx.service.getCachedList('src-200')!;
    const jp25Key = nodeByName(cachedV1.nodes, 'JP 缓存线路 25').nodeKey;
    const usUnknownKey = nodeByName(cachedV1.nodes, '西雅图 无法确认 01').nodeKey;
    const jp01Key = nodeByName(cachedV1.nodes, 'JP 缓存线路 01').nodeKey;
    const linkJp25 = issueNodeLink(ctx.storage, 'src-200', jp25Key, { id: 'link-jp25' });
    const linkUsUnknown = issueNodeLink(ctx.storage, 'src-200', usUnknownKey, { id: 'link-us-unknown' });
    const linkJp01 = issueNodeLink(ctx.storage, 'src-200', jp01Key, { id: 'link-jp01' });
    const otherCached = ctx.service.getCachedList('src-other')!;
    const linkOther = issueNodeLink(ctx.storage, 'src-other', otherCached.nodes[0]!.nodeKey, {
      id: 'link-other',
    });
    const metaBefore = ctx.service.getSourceListMetadata('src-200')!;

    // 未验证新清单时的保守预览：当前 3 个有效单节点链接均视为可能受影响。
    ctx.setClock(T2);
    const conservative = ctx.service.previewSourceImpact({
      sourceId: 'src-200',
      action: 'change_link',
    });
    assert.equal(conservative.exact, false);
    assert.equal(conservative.affectedSingleNodeCount, 3);
    assert.deepEqual(
      [...conservative.affectedSingleNodeLinkIds].sort(),
      [linkJp01, linkJp25, linkUsUnknown].sort(),
    );
    assert.equal(conservative.requiresRegeneration, true);
    assert.equal(conservative.removedNodeKeys.length, 0);
    assert.equal(conservative.message.includes('重新生成'), true);

    // 换链验证预览：拉取并校验候选清单，但不修改存储。
    const preview = await ctx.service.previewChangeLink({ sourceId: 'src-200', newUrl: goodUrl });
    assert.equal(preview.ok, true);
    assert.equal(preview.failure, null);
    assert.equal(preview.nextNodeCount, 199);
    const gap = preview.preview!;
    assert.equal(gap.exact, true);
    assert.equal(gap.action, 'change_link');
    assert.equal(gap.currentListVersion, 1);
    assert.equal(gap.nextListVersion, 2);
    const v2Nodes = buildRawNodes('src-200', fixtureSubscription('normal-200-v2.yaml'));
    assert.equal(v2Nodes.length, 199);
    const de21Key = nodeByName(v2Nodes, '法兰克福 缓存线路 21').nodeKey;
    assert.deepEqual(
      [...gap.removedNodeKeys].sort(),
      [jp25Key, usUnknownKey].sort(),
    );
    assert.deepEqual(gap.addedNodeKeys, [de21Key]);
    assert.equal(gap.affectedSingleNodeCount, 2);
    assert.deepEqual(
      [...gap.affectedSingleNodeLinkIds].sort(),
      [linkJp25, linkUsUnknown].sort(),
    );
    assert.equal(gap.requiresRegeneration, true);
    assert.equal(gap.message.includes('2 个已发单节点链接'), true);
    assert.equal(gap.message.includes('重新生成'), true);
    // 预览不改变来源、缓存、链接与触发记录。
    assert.equal(ctx.service.getSource('src-200')?.url, oldUrl);
    assert.equal(ctx.service.getSource('src-200')?.listVersion, 1);
    assert.deepEqual(ctx.service.getSourceListMetadata('src-200'), metaBefore);
    assert.equal(ctx.triggers.length, 2);
    assert.equal(ctx.storage.links.getIssuedLink(linkJp25)?.revokedAt, null);

    // 确认换链：同一短事务内切换链接、替换清单、版本 +1、撤销消失节点链接并触发检测。
    const changed = await ctx.service.editSource({
      sourceId: 'src-200',
      name: '缓存线路新',
      url: goodUrl,
    });
    assert.equal(changed.operation, 'change_link');
    assert.equal(changed.fetched, true);
    assert.equal(changed.failure, null);
    assert.equal(changed.source?.url, goodUrl);
    assert.equal(changed.source?.name, '缓存线路新');
    assert.equal(changed.source?.listVersion, 2);
    assert.equal(changed.source?.fetchStatus.state, 'ok');
    assert.equal(changed.source?.fetchStatus.lastSuccessAt, T2);
    assert.equal(changed.previousSource?.url, oldUrl);
    assert.equal(changed.versionChange.previousListVersion, 1);
    assert.equal(changed.versionChange.nextListVersion, 2);
    assert.equal(changed.versionChange.changed, true);
    assert.deepEqual(
      [...changed.versionChange.removedNodeKeys].sort(),
      [jp25Key, usUnknownKey].sort(),
    );
    assert.equal(changed.versionChange.addedNodeKeys.length, 1);
    assert.deepEqual(changed.versionChange.addedNodeKeys, [de21Key]);
    assert.equal(changed.versionChange.withdrawal?.reason, 'list_replaced');
    assert.equal(changed.versionChange.withdrawal?.allNodes, false);
    assert.equal(changed.versionChange.withdrawal?.previousListVersion, 1);
    assert.deepEqual(
      changed.versionChange.withdrawal?.nodeKeys.slice().sort(),
      [jp25Key, usUnknownKey].sort(),
    );
    assert.deepEqual(
      changed.versionChange.withdrawal?.nodeRefs.map((ref) => ref.nodeKey).sort(),
      [jp25Key, usUnknownKey].sort(),
    );
    assert.deepEqual(
      [...changed.revokedSingleNodeLinkIds].sort(),
      [linkJp25, linkUsUnknown].sort(),
    );
    assert.equal(changed.affectedSingleNodeCount, 2);
    assert.equal(changed.requiresRegeneration, true);
    assert.equal(changed.requiresReprobe, true);
    assert.equal(changed.cachedNodeCount, 199);
    assert.deepEqual(changed.detection, {
      sourceId: 'src-200',
      trigger: 'manual_single',
      scope: { kind: 'sources', sourceIds: ['src-200'] },
      reason: 'source_link_changed',
      listVersion: 2,
      nodeCount: 199,
      useCachedListAsIs: true,
      requestedAt: T2,
    });
    assert.equal(ctx.triggers.length, 3);
    assert.deepEqual(ctx.triggers[2], changed.detection);

    const newCached = ctx.service.getCachedList('src-200')!;
    assert.equal(newCached.nodes.length, 199);
    assert.equal(nodeByName(newCached.nodes, '法兰克福 缓存线路 21').name, '法兰克福 缓存线路 21');
    assert.equal(newCached.nodes.some((node) => node.name === 'JP 缓存线路 25'), false);
    assert.equal(newCached.nodes.some((node) => node.name === '西雅图 无法确认 01'), false);
    assert.equal(
      ctx.storage.links.getIssuedLink(linkJp25)?.revokedAt,
      T2,
    );
    assert.equal(ctx.storage.links.resolveIssuedLinkByToken(
      ctx.storage.links.getIssuedLink(linkJp25)!.token,
    ), null);
    assert.equal(ctx.storage.links.isTokenRevoked(ctx.storage.links.getIssuedLink(linkUsUnknown)!.token), true);
    assert.notEqual(ctx.storage.links.getIssuedLink(linkJp01)?.revokedAt, T2);
    assert.equal(ctx.storage.links.getIssuedLink(linkJp01)?.revokedAt, null);
    assert.equal(ctx.storage.links.getIssuedLink(linkOther)?.revokedAt, null);
    assert.equal(
      createNodeStorageFs().listFilesRecursive(path.join(ctx.dataDir, 'sources', 'src-200')).length,
      1,
    );

    // 链接未变化的预览。
    const samePreview = await ctx.service.previewChangeLink({ sourceId: 'src-200', newUrl: goodUrl });
    assert.equal(samePreview.ok, true);
    assert.equal(samePreview.preview?.exact, true);
    assert.equal(samePreview.preview?.affectedSingleNodeCount, 0);
    assert.equal(samePreview.preview?.nextListVersion, 2);
    assert.equal(samePreview.message.includes('链接未变化'), true);

    // 换链失败的各种原因：均未切换，保留原链接、200→199 缓存、成功时间与有效链接。
    const failureCases: Array<{ url: string; code: string; messagePart: string }> = [
      { url: bad403, code: 'http_error', messagePart: 'HTTP 403' },
      { url: badTimeout, code: 'timeout', messagePart: '超时' },
      { url: badEmpty, code: 'empty_list', messagePart: '为空' },
      { url: badIncomplete, code: 'incomplete_node', messagePart: '缺少必填字段' },
      { url: badCorrupt, code: 'invalid_yaml', messagePart: 'YAML' },
    ];
    const beforeFailMeta = ctx.service.getSourceListMetadata('src-200')!;
    const triggersBeforeFail = ctx.triggers.length;
    for (let index = 0; index < failureCases.length; index += 1) {
      const item = failureCases[index]!;
      ctx.setClock([T3, T4, T5, T6, T7][index]!);
      const failed = await ctx.service.editSource({
        sourceId: 'src-200',
        name: '不应生效的名称',
        url: item.url,
      });
      assert.equal(failed.operation, 'change_link');
      assert.equal(failed.fetched, false, item.url);
      assert.equal(failed.failure?.code, item.code, item.url);
      assert.equal(failed.failure?.message.includes(item.messagePart), true, item.url);
      assert.equal(failed.source?.url, goodUrl);
      assert.equal(failed.source?.name, '缓存线路新');
      assert.equal(failed.source?.listVersion, 2);
      assert.equal(failed.source?.fetchStatus.lastSuccessAt, T2);
      assert.equal(failed.source?.fetchStatus.state, 'failed_using_cache');
      assert.equal(failed.source?.fetchStatus.usingCache, true);
      assert.equal(failed.cacheAvailable, true);
      assert.equal(failed.cachedNodeCount, 199);
      assert.equal(failed.usingCache, true);
      assert.equal(failed.versionChange.changed, false);
      assert.equal(failed.versionChange.nextListVersion, 2);
      assert.equal(failed.versionChange.removedNodeKeys.length, 0);
      assert.equal(failed.versionChange.withdrawal, null);
      assert.equal(failed.revokedSingleNodeLinkIds.length, 0);
      assert.equal(failed.requiresRegeneration, false);
      assert.equal(failed.detection, null);
      assert.equal(failed.message.includes('未切换'), true);
      assert.equal(failed.message.includes('已保留原链接和缓存'), true);
      assert.deepEqual(ctx.service.getSourceListMetadata('src-200'), beforeFailMeta);
      assert.equal(ctx.service.getCachedList('src-200')?.nodes.length, 199);
      assert.equal(ctx.triggers.length, triggersBeforeFail);
      assert.equal(ctx.storage.links.getIssuedLink(linkJp01)?.revokedAt, null);
      assert.equal(
        createNodeStorageFs().listFilesRecursive(path.join(ctx.dataDir, 'sources', 'src-200')).length,
        1,
      );
    }

    // 预览失败的候选链接：不改动来源状态。
    const failureBeforePreview = ctx.service.getSource('src-200');
    const badPreview = await ctx.service.previewChangeLink({ sourceId: 'src-200', newUrl: bad403 });
    assert.equal(badPreview.ok, false);
    assert.equal(badPreview.preview, null);
    assert.equal(badPreview.failure?.code, 'http_error');
    assert.equal(badPreview.message.includes('未切换'), true);
    assert.deepEqual(ctx.service.getSource('src-200'), failureBeforePreview);
  } finally {
    ctx.dispose();
  }
});

test('影响预览与停用、重新启用、删除：撤销单节点链接且其他来源独立', async () => {
  const urlA = 'https://sources.proxyhub-fixture.invalid/sub/update-a.yaml';
  const urlB = 'https://sources.proxyhub-fixture.invalid/sub/update-b.yaml';
  const routes: Record<string, FetchRoute> = {
    [urlA]: parseFixture('update-a.yaml'),
    [urlB]: parseFixture('update-b.yaml'),
  };
  const ctx = createSourceTestContext({ fetchSubscription: createFetchMap(routes) });
  try {
    ctx.setClock(T1);
    await ctx.service.addSource({ id: 'src-a', name: '多来源 A', url: urlA });
    ctx.setClock(T2);
    await ctx.service.addSource({ id: 'src-b', name: '多来源 B', url: urlB });
    assert.equal(ctx.triggers.length, 2);

    const cachedA = ctx.service.getCachedList('src-a')!;
    const cachedB = ctx.service.getCachedList('src-b')!;
    assert.equal(cachedA.nodes.length, 4);
    assert.equal(cachedB.nodes.length, 3);
    const keyA0 = cachedA.nodes[0]!.nodeKey;
    const keyA1 = cachedA.nodes[1]!.nodeKey;
    const linkA0 = issueNodeLink(ctx.storage, 'src-a', keyA0, { id: 'link-a0' });
    const linkA1 = issueNodeLink(ctx.storage, 'src-a', keyA1, { id: 'link-a1' });
    const linkARevoked = issueNodeLink(ctx.storage, 'src-a', keyA0, { id: 'link-a-revoked' });
    ctx.storage.links.revokeIssuedLink({ id: linkARevoked, revokedAt: T1, reason: 'user_revoked' });
    const linkB0 = issueNodeLink(ctx.storage, 'src-b', cachedB.nodes[0]!.nodeKey, { id: 'link-b0' });
    const quickLink = issueQuickLink(ctx.storage, 'link-quick');

    // 预览停用：只读，统计有效单节点链接与撤下范围。
    ctx.setClock(T3);
    const disablePreview = ctx.service.previewSourceImpact({ sourceId: 'src-a', action: 'disable' });
    assert.equal(disablePreview.exact, true);
    assert.equal(disablePreview.action, 'disable');
    assert.equal(disablePreview.currentListVersion, 1);
    assert.equal(disablePreview.currentNodeCount, 4);
    assert.equal(disablePreview.nextListVersion, 1);
    assert.deepEqual(
      disablePreview.removedNodeKeys.slice().sort(),
      cachedA.nodes.map((node) => node.nodeKey).sort(),
    );
    assert.equal(disablePreview.affectedSingleNodeCount, 2);
    assert.deepEqual(
      [...disablePreview.affectedSingleNodeLinkIds].sort(),
      [linkA0, linkA1].sort(),
    );
    assert.equal(disablePreview.publishedNodeCount, 0);
    assert.equal(disablePreview.affectedPublishedNodeCount, 0);
    assert.equal(disablePreview.requiresRegeneration, true);
    assert.equal(disablePreview.message.includes('2 个已发单节点链接'), true);
    assert.equal(disablePreview.message.includes('重新生成'), true);
    assert.equal(disablePreview.message.includes('保留 4 个缓存节点'), true);
    assert.equal(ctx.service.getSource('src-a')?.enabled, true);
    assert.equal(ctx.storage.links.getIssuedLink(linkA0)?.revokedAt, null);
    assert.equal(ctx.triggers.length, 2);

    // 确认停用：保留缓存与版本，撤销该来源全部有效单节点链接，输出撤下范围。
    let disableHookContext: SourceTransactionContext | null = null;
    const disabled = ctx.service.disableSource('src-a', {
      transactionHook: (_tx, context) => {
        disableHookContext = context;
      },
    });
    assert.equal(disabled.operation, 'disable');
    assert.equal(disabled.source?.enabled, false);
    assert.equal(disabled.source?.listVersion, 1);
    assert.equal(disabled.source?.fetchStatus.lastSuccessAt, T1);
    assert.equal(disabled.cacheAvailable, true);
    assert.equal(disabled.cachedNodeCount, 4);
    assert.equal(disabled.fetched, false);
    assert.equal(disabled.failure, null);
    assert.equal(disabled.detection, null);
    assert.equal(disabled.requiresReprobe, false);
    assert.equal(disabled.affectedSingleNodeCount, 2);
    assert.deepEqual(
      [...disabled.revokedSingleNodeLinkIds].sort(),
      [linkA0, linkA1].sort(),
    );
    assert.equal(disabled.requiresRegeneration, true);
    assert.equal(disabled.versionChange.changed, false);
    assert.equal(disabled.versionChange.removedNodeKeys.length, 0);
    assert.equal(disabled.versionChange.withdrawal?.reason, 'source_disabled');
    assert.equal(disabled.versionChange.withdrawal?.allNodes, true);
    assert.equal(disabled.versionChange.withdrawal?.previousListVersion, 1);
    assert.equal(disabled.versionChange.withdrawal?.nodeKeys.length, 4);
    assert.equal(disabled.versionChange.withdrawal?.nodeRefs.length, 4);
    assert.equal(disabled.message.includes('已停用'), true);
    assert.equal(disableHookContext !== null, true);
    assert.equal(disableHookContext!.result.operation, 'disable');
    assert.equal(disableHookContext!.versionChange.withdrawal?.reason, 'source_disabled');
    assert.equal(ctx.triggers.length, 2);

    assert.equal(ctx.storage.links.getIssuedLink(linkA0)?.revokedAt, T3);
    assert.equal(ctx.storage.links.getIssuedLink(linkA0)?.revokedReason, 'source_disabled');
    assert.equal(ctx.storage.links.getIssuedLink(linkA1)?.revokedAt, T3);
    assert.equal(ctx.storage.links.getIssuedLink(linkARevoked)?.revokedAt, T1);
    assert.equal(ctx.storage.links.resolveIssuedLinkByToken(
      ctx.storage.links.getIssuedLink(linkA0)!.token,
    ), null);
    assert.equal(ctx.storage.links.getIssuedLink(linkB0)?.revokedAt, null);
    assert.equal(ctx.storage.links.getIssuedLink(quickLink)?.revokedAt, null);
    assert.equal(ctx.service.getCachedList('src-a')?.nodes.length, 4);
    assert.equal(
      createNodeStorageFs().listFilesRecursive(path.join(ctx.dataDir, 'sources', 'src-a')).length,
      1,
    );

    // 重复停用幂等；已停用时不能换链。
    const disableAgain = ctx.service.disableSource('src-a');
    assert.equal(disableAgain.affectedSingleNodeCount, 0);
    assert.equal(disableAgain.versionChange.withdrawal, null);
    assert.equal(disableAgain.message.includes('已处于停用'), true);
    const disablePreviewAgain = ctx.service.previewSourceImpact({
      sourceId: 'src-a',
      action: 'disable',
    });
    assert.equal(disablePreviewAgain.affectedSingleNodeCount, 0);
    assert.equal(disablePreviewAgain.requiresRegeneration, false);
    assert.equal(disablePreviewAgain.message.includes('已处于停用'), true);
    await expectRejectsStorageError(
      () => ctx.service.editSource({ sourceId: 'src-a', name: 'A', url: urlB }),
      'SOURCE_DISABLED',
    );

    // 重新启用：保留缓存与版本，先复测，输出旧发布内容撤下范围，旧链接不复活。
    ctx.setClock(T4);
    let enableHookCalled = false;
    const enabled = await ctx.service.enableSource('src-a', {
      transactionHook: (_tx, context) => {
        enableHookCalled = true;
        assert.equal(context.result.operation, 'enable');
      },
    });
    assert.equal(enableHookCalled, true);
    assert.equal(enabled.operation, 'enable');
    assert.equal(enabled.source?.enabled, true);
    assert.equal(enabled.source?.listVersion, 1);
    assert.equal(enabled.cacheAvailable, true);
    assert.equal(enabled.cachedNodeCount, 4);
    assert.equal(enabled.requiresReprobe, true);
    assert.equal(enabled.affectedSingleNodeCount, 0);
    assert.equal(enabled.versionChange.changed, false);
    assert.equal(enabled.versionChange.withdrawal?.reason, 'source_reenabled');
    assert.equal(enabled.versionChange.withdrawal?.allNodes, true);
    assert.equal(enabled.versionChange.withdrawal?.nodeKeys.length, 4);
    assert.deepEqual(enabled.detection, {
      sourceId: 'src-a',
      trigger: 'manual_single',
      scope: { kind: 'sources', sourceIds: ['src-a'] },
      reason: 'source_enabled',
      listVersion: 1,
      nodeCount: 4,
      useCachedListAsIs: false,
      requestedAt: T4,
    });
    assert.equal(ctx.triggers.length, 3);
    assert.equal(enabled.message.includes('先复测'), true);
    assert.equal(enabled.message.includes('缓存保留 4 个节点'), true);
    assert.equal(ctx.storage.links.getIssuedLink(linkA0)?.revokedAt, T3);
    assert.equal(ctx.storage.links.resolveIssuedLinkByToken(
      ctx.storage.links.getIssuedLink(linkA0)!.token,
    ), null);
    assert.equal(ctx.service.getCachedList('src-a')?.nodes.length, 4);

    // 重复启用幂等，不再触发复测。
    const enabledAgain = await ctx.service.enableSource('src-a');
    assert.equal(enabledAgain.requiresReprobe, false);
    assert.equal(enabledAgain.detection, null);
    assert.equal(ctx.triggers.length, 3);

    // 预览删除 B：取消删除即不调用删除接口，状态保持不变。
    ctx.setClock(T5);
    const deletePreview = ctx.service.previewSourceImpact({ sourceId: 'src-b', action: 'delete' });
    assert.equal(deletePreview.exact, true);
    assert.equal(deletePreview.action, 'delete');
    assert.equal(deletePreview.nextListVersion, null);
    assert.equal(deletePreview.currentNodeCount, 3);
    assert.equal(deletePreview.removedNodeKeys.length, 3);
    assert.equal(deletePreview.affectedSingleNodeCount, 1);
    assert.deepEqual(deletePreview.affectedSingleNodeLinkIds, [linkB0]);
    assert.equal(deletePreview.requiresRegeneration, true);
    assert.equal(deletePreview.message.includes('清除该来源的 3 个本地缓存节点'), true);
    assert.equal(deletePreview.message.includes('1 个已发单节点链接'), true);
    assert.equal(deletePreview.message.includes('重新生成'), true);
    assert.equal(deletePreview.message.includes('其他来源不受影响'), true);
    assert.equal(ctx.service.getSource('src-b')?.enabled, true);
    assert.equal(ctx.service.getCachedList('src-b')?.nodes.length, 3);
    assert.equal(ctx.storage.links.getIssuedLink(linkB0)?.revokedAt, null);

    // 确认删除 B：仅清除 B 的缓存与链接，A、快捷链接均不受影响。
    let deleteHookContext: SourceTransactionContext | null = null;
    const deleted = ctx.service.deleteSource('src-b', {
      transactionHook: (_tx, context) => {
        deleteHookContext = context;
      },
    });
    assert.equal(deleteHookContext !== null, true);
    assert.equal(deleteHookContext!.previousSource?.id, 'src-b');
    assert.equal(deleteHookContext!.source, null);
    assert.equal(deleteHookContext!.versionChange.withdrawal?.reason, 'source_deleted');
    assert.equal(deleted.operation, 'delete');
    assert.equal(deleted.source, null);
    assert.equal(deleted.previousSource?.id, 'src-b');
    assert.equal(deleted.versionChange.previousListVersion, 1);
    assert.equal(deleted.versionChange.nextListVersion, null);
    assert.equal(deleted.versionChange.changed, true);
    assert.equal(deleted.versionChange.removedNodeKeys.length, 3);
    assert.equal(deleted.versionChange.withdrawal?.reason, 'source_deleted');
    assert.equal(deleted.versionChange.withdrawal?.allNodes, true);
    assert.equal(deleted.versionChange.withdrawal?.nodeKeys.length, 3);
    assert.equal(deleted.affectedSingleNodeCount, 1);
    assert.deepEqual(deleted.revokedSingleNodeLinkIds, [linkB0]);
    assert.equal(deleted.requiresRegeneration, true);
    assert.equal(deleted.cacheAvailable, false);
    assert.equal(deleted.cachedNodeCount, 0);
    assert.equal(deleted.detection, null);
    assert.equal(deleted.message.includes('已删除'), true);
    assert.equal(deleted.message.includes('3 个本地缓存节点'), true);
    assert.equal(ctx.service.getSource('src-b'), null);
    assert.equal(ctx.service.getCachedList('src-b'), null);
    assert.equal(existsSync(path.join(ctx.dataDir, 'sources', 'src-b')), false);
    assert.equal(ctx.storage.links.getIssuedLink(linkB0)?.revokedAt, T5);
    assert.equal(ctx.storage.links.resolveIssuedLinkByToken(
      ctx.storage.links.getIssuedLink(linkB0)!.token,
    ), null);
    assert.equal(ctx.storage.links.getIssuedLink(quickLink)?.revokedAt, null);
    assert.equal(ctx.service.getSource('src-a')?.enabled, true);
    assert.equal(ctx.service.getCachedList('src-a')?.nodes.length, 4);
    assert.equal(
      createNodeStorageFs().listFilesRecursive(path.join(ctx.dataDir, 'sources', 'src-a')).length,
      1,
    );
    assert.equal(ctx.triggers.length, 3);

    expectStorageError(
      () => ctx.service.previewSourceImpact({ sourceId: 'src-b', action: 'delete' }),
      'NOT_FOUND',
    );
    expectStorageError(() => ctx.service.deleteSource('src-b'), 'NOT_FOUND');
    await expectRejectsStorageError(
      () => ctx.service.previewChangeLink({ sourceId: 'src-b', newUrl: urlA }),
      'NOT_FOUND',
    );
  } finally {
    ctx.dispose();
  }
});

test('同事务钩子处理已发布内容：删除最后来源清空发布结果；钩子失败整体回滚', async () => {
  const urlA = 'https://sources.proxyhub-fixture.invalid/sub/update-a.yaml';
  const urlB = 'https://sources.proxyhub-fixture.invalid/sub/update-b.yaml';
  const urlC = 'https://sources.proxyhub-fixture.invalid/sub/update-c.yaml';
  const urlNew = 'https://sources.proxyhub-fixture.invalid/sub/8c7e.yaml';
  const routes: Record<string, FetchRoute> = {
    [urlA]: parseFixture('update-a.yaml'),
    [urlB]: parseFixture('update-b.yaml'),
    [urlC]: parseFixture('update-c.yaml'),
    [urlNew]: parseFixture('normal-8c7e.yaml'),
  };
  const ctx = createSourceTestContext({ fetchSubscription: createFetchMap(routes) });
  try {
    ctx.setClock(T1);
    await ctx.service.addSource({ id: 'src-a', name: '来源 A', url: urlA });
    const cachedA = ctx.service.getCachedList('src-a')!;
    const linkA = issueNodeLink(ctx.storage, 'src-a', cachedA.nodes[0]!.nodeKey, { id: 'link-a' });
    const publishedBatch = makeBatch({
      id: 'batch-a',
      taskId: 'task-a',
      decision: 'published_new',
      generatedAt: T1,
      publishedAt: T1,
      regions: [
        {
          regionCode: 'jp',
          nodes: [
            makePublishedNode('src-a', 1, cachedA.nodes[0]!.nodeKey, {
              egressIp: '203.0.113.201',
              regionCode: 'jp',
              latencyMs: 50,
            }),
          ],
        },
      ],
    });
    ctx.storage.publishing.commitPublishBatch({ expectedGeneration: 0, batch: publishedBatch });
    assert.equal(ctx.storage.publishing.getDistribution().status.state, 'published');

    const previewDelete = ctx.service.previewSourceImpact({ sourceId: 'src-a', action: 'delete' });
    assert.equal(previewDelete.publishedNodeCount, 1);
    assert.equal(previewDelete.affectedPublishedNodeCount, 1);
    assert.equal(previewDelete.affectedSingleNodeCount, 1);

    // 删除最后来源时，PH20 在同一事务内提交空结果批次；钩子看到待撤下范围。
    ctx.setClock(T2);
    let hookSawWithdrawal: number | null = null;
    const deleted = ctx.service.deleteSource('src-a', {
      transactionHook: (tx, context) => {
        hookSawWithdrawal = context.versionChange.withdrawal?.nodeKeys.length ?? null;
        assert.equal(context.previousSource?.id, 'src-a');
        assert.equal(context.source, null);
        const dist = tx.publishing.getDistribution();
        const emptyBatch = makeBatch({
          id: 'batch-empty',
          taskId: 'task-delete',
          decision: 'all_rejected',
          generatedAt: T2,
          publishedAt: T2,
          regions: [],
          stats: {
            checkedCount: 0,
            webAccessibleCount: 0,
            webRestrictedCount: 0,
            webUnknownCount: 0,
            rankedNodeCount: 0,
            regionCount: 0,
          },
        });
        tx.publishing.commitPublishBatch({
          expectedGeneration: dist.generation,
          batch: emptyBatch,
        });
      },
    });
    assert.equal(deleted.operation, 'delete');
    assert.equal(hookSawWithdrawal, 4);
    const distribution = ctx.storage.publishing.getDistribution().status;
    assert.equal(distribution.state, 'published_empty');
    assert.equal(distribution.activeBatch?.id, 'batch-empty');
    assert.equal(distribution.publishedAt, T2);
    assert.equal(ctx.service.getSource('src-a'), null);
    assert.equal(ctx.storage.links.getIssuedLink(linkA)?.revokedAt, T2);

    // 钩子失败：停用变更整体回滚（启用状态、缓存、链接、触发均保持）。
    ctx.setClock(T3);
    await ctx.service.addSource({ id: 'src-b', name: '来源 B', url: urlB });
    const cachedB = ctx.service.getCachedList('src-b')!;
    const linkB = issueNodeLink(ctx.storage, 'src-b', cachedB.nodes[0]!.nodeKey, { id: 'link-b' });
    const metaB = ctx.service.getSourceListMetadata('src-b');
    const triggersBefore = ctx.triggers.length;
    await assert.rejects(
      async () =>
        ctx.service.disableSource('src-b', {
          transactionHook: () => {
            throw new Error('模拟发布内容处理失败');
          },
        }),
      (error: unknown) => {
        assert.equal(error instanceof StorageError, true);
        assert.equal((error as StorageError).code, 'STORAGE_WRITE_FAILED');
        return true;
      },
    );
    assert.equal(ctx.service.getSource('src-b')?.enabled, true);
    assert.equal(ctx.service.getSource('src-b')?.listVersion, 1);
    assert.deepEqual(ctx.service.getSourceListMetadata('src-b'), metaB);
    assert.equal(ctx.service.getCachedList('src-b')?.nodes.length, 3);
    assert.equal(ctx.storage.links.getIssuedLink(linkB)?.revokedAt, null);
    assert.equal(ctx.triggers.length, triggersBefore);
    assert.equal(
      createNodeStorageFs().listFilesRecursive(path.join(ctx.dataDir, 'sources', 'src-b')).length,
      1,
    );

    // 钩子失败：换链的文件写入、清单替换、链接撤销与名称修改全部回滚。
    ctx.setClock(T4);
    await ctx.service.addSource({ id: 'src-c', name: '来源 C', url: urlC });
    const cachedC = ctx.service.getCachedList('src-c')!;
    const linkC = issueNodeLink(ctx.storage, 'src-c', cachedC.nodes[0]!.nodeKey, { id: 'link-c' });
    const sourceCBefore = ctx.service.getSource('src-c')!;
    const metaCBefore = ctx.service.getSourceListMetadata('src-c')!;
    const triggersBeforeChange = ctx.triggers.length;
    ctx.setClock(T5);
    await assert.rejects(
      async () =>
        ctx.service.editSource(
          { sourceId: 'src-c', name: '不应提交的新名称', url: urlNew },
          {
            transactionHook: () => {
              throw new Error('模拟换链后的发布处理失败');
            },
          },
        ),
      (error: unknown) => {
        assert.equal(error instanceof StorageError, true);
        assert.equal((error as StorageError).code, 'STORAGE_WRITE_FAILED');
        return true;
      },
    );
    assert.deepEqual(ctx.service.getSource('src-c'), sourceCBefore);
    assert.deepEqual(ctx.service.getSourceListMetadata('src-c'), metaCBefore);
    assert.deepEqual(ctx.service.getCachedList('src-c')?.nodes, cachedC.nodes);
    assert.equal(ctx.storage.links.getIssuedLink(linkC)?.revokedAt, null);
    assert.equal(ctx.triggers.length, triggersBeforeChange);
    assert.equal(
      createNodeStorageFs().listFilesRecursive(path.join(ctx.dataDir, 'sources', 'src-c')).length,
      1,
    );
  } finally {
    ctx.dispose();
  }
});

test('检测请求处理器失败不撤销已提交的来源变更，并记录 detectionError', async () => {
  const url = 'https://sources.proxyhub-fixture.invalid/sub/8c7e.yaml';
  const ctx = createSourceTestContext({
    fetchSubscription: createFetchMap({ [url]: parseFixture('normal-8c7e.yaml') }),
    onDetectionRequest: async () => {
      throw new Error('调度队列不可用');
    },
  });
  try {
    ctx.setClock(T1);
    const added = await ctx.service.addSource({ id: 'src-a', name: '来源 A', url });
    assert.equal(added.fetched, true);
    assert.equal(added.detection !== null, true);
    assert.equal(added.detectionError, '触发检测任务失败');
    assert.equal(ctx.service.getSource('src-a')?.listVersion, 1);
    assert.equal(ctx.service.getCachedList('src-a')?.nodes.length, 8);
  } finally {
    ctx.dispose();
  }
});

test('输入校验：非 HTTPS/无效链接与空名称被拒绝且不创建来源', async () => {
  const ctx = createSourceTestContext();
  try {
    for (const bad of [
      'http://example.com/sub',
      'not-a-url',
      'ftp://example.com/sub',
      '   ',
      'https://',
    ]) {
      await expectRejectsStorageError(
        () => ctx.service.addSource({ id: 'src-bad', name: '名称', url: bad }),
        'VALIDATION_ERROR',
      );
    }
    await expectRejectsStorageError(
      () => ctx.service.addSource({ id: 'src-bad', name: '   ', url: 'https://example.com/sub' }),
      'VALIDATION_ERROR',
    );
    assert.equal(ctx.service.getSource('src-bad'), null);
    assert.equal(ctx.triggers.length, 0);
  } finally {
    ctx.dispose();
  }
});
