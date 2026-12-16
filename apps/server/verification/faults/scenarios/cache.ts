import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { ROUTES, type ApiSourceActionResult, type ApiSourceItem } from '@proxyhub/contracts';
import {
  CheckList,
  FaultEnv,
  applyNodeOverride,
  behaviorFromDatasetNode,
  behaviorsFromDatasetNodes,
  corruptRoute,
  createRouteStub,
  emptyRoute,
  httpErrorRoute,
  incompleteRoute,
  listFilesRecursive,
  loadDataset,
  nodeKeyByName,
  readFixtureText,
  sanitizeText,
  timeoutRoute,
  type DatasetNode,
  type PublishStateSnapshot,
  type ScenarioResult,
} from '../lib.ts';
import { createNodeStorageFs, openStorage, type StorageFs } from '../../../src/storage/index.ts';
import { SourceService } from '../../../src/sources/index.ts';

interface Source200Dataset {
  nodes: DatasetNode[];
  expected_counts: {
    candidates: number;
    accessible: number;
    restricted: number;
    unknown: number;
    unlocated: number;
    exit_ip_changed: number;
    delay_failed: number;
    duplicate_exit: number;
    ranked_exits: number;
    regions_ranked: Record<string, number>;
  };
  cache_reprobe_example: {
    overrides: Array<{ node_id: string; override: Record<string, unknown> }>;
  };
}

interface Source200V2Dataset {
  nodes: DatasetNode[];
  expected_counts: {
    candidates: number;
    accessible: number;
    restricted: number;
    unknown: number;
    ranked_exits: number;
    regions_ranked: Record<string, number>;
  };
  changes_from_v1: {
    removed_node_ids: string[];
    added_node_ids: string[];
  };
}

const URL_MAIN = 'https://cache.proxyhub-fixture.invalid/sub/200.yaml';
const URL_MIRROR = 'https://mirror.proxyhub-fixture.invalid/sub/200-v2.yaml';
const SOURCE_NAME = '缓存线路';
const BASELINE_AT = '2026-12-16T18:50:00.000Z'; // 2026-12-17 02:50 UTC+8
const RESTART_AT = '2026-12-16T18:59:50.000Z'; // 2026-12-17 02:59:50 UTC+8
const CROSS_0300_AT = '2026-12-16T19:00:10.000Z'; // 2026-12-17 03:00:10 UTC+8
const BAD_MIRROR_URL = 'https://bad-mirror.proxyhub-fixture.invalid/sub/200.yaml';

function latestTask(env: FaultEnv) {
  const tasks = env.app.storage.tasks.listTasks();
  return tasks[tasks.length - 1] ?? null;
}

function regionNodeNames(snapshot: PublishStateSnapshot, regionCode: string): string[] {
  const region = snapshot.regions.find((item) => item.regionCode === regionCode);
  return region?.nodes.map((node) => node.name) ?? [];
}

function regionCounts(snapshot: PublishStateSnapshot): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const region of snapshot.regions) counts[region.regionCode] = region.nodes.length;
  return counts;
}

function sourceItem(items: readonly ApiSourceItem[], sourceId: string): ApiSourceItem {
  const item = items.find((entry) => entry.id === sourceId);
  if (!item) throw new Error(`来源列表缺少 ${sourceId}`);
  return item;
}

function allPublishedNodes(snapshot: PublishStateSnapshot): string[] {
  return snapshot.regions.flatMap((region) => region.nodes.map((node) => node.name));
}

async function verifyFileLayerWriteFull(checks: CheckList): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-ph25-cache-fs-'));
  const dataDir = path.join(root, 'data');
  const realFs = createNodeStorageFs();
  let failWrites = false;
  let failedWrites = 0;
  const fs: StorageFs = {
    ensureDir(dir) {
      realFs.ensureDir(dir);
    },
    writeAtomic(filePath, data) {
      if (failWrites && filePath.includes(`${path.sep}sources${path.sep}`)) {
        failedWrites += 1;
        const error = new Error('ENOSPC: no space left on device（模拟磁盘写满）');
        (error as NodeJS.ErrnoException).code = 'ENOSPC';
        throw error;
      }
      realFs.writeAtomic(filePath, data);
    },
    readText: (filePath) => realFs.readText(filePath),
    readBytes: (filePath) => realFs.readBytes(filePath),
    removeFile: (filePath) => realFs.removeFile(filePath),
    removeDirRecursive: (dir) => realFs.removeDirRecursive(dir),
    exists: (filePath) => realFs.exists(filePath),
    listFilesRecursive: (dir) => realFs.listFilesRecursive(dir),
  };
  const storage = openStorage(dataDir, { fs });
  const url = 'https://fs-full.proxyhub-fixture.invalid/sub/200.yaml';
  const route = createRouteStub({
    [url]: readFixtureText('sources/subscriptions/normal-200.yaml'),
  });
  try {
    const service = new SourceService({ storage, fetchSubscription: route.fetcher });
    const added = await service.addSource({ id: 'src-fs-full', name: '写满测试来源', url });
    const before = service.getSource('src-fs-full');
    const metaBefore = service.getSourceListMetadata('src-fs-full');
    const dirA = path.join(dataDir, 'sources', 'src-fs-full');
    const filesBefore = listFilesRecursive(dirA).length;
    route.set(url, readFixtureText('sources/subscriptions/normal-200-v2.yaml'));
    failWrites = true;
    const failed = await service.refreshSource('src-fs-full');
    failWrites = false;
    const after = service.getSource('src-fs-full');
    const metaAfter = service.getSourceListMetadata('src-fs-full');
    const filesAfter = listFilesRecursive(dirA);
    checks.truthy(
      '04-D-fs-full',
      '文件写入失败（模拟磁盘写满）：保留旧缓存并继续用缓存触发复测',
      'fetch 失败 code=storage_write_failed，listVersion=1，缓存 200 条且哈希不变，未留下半成品文件',
      failed.fetched === false &&
        failed.failure?.code === 'storage_write_failed' &&
        failed.cacheAvailable === true &&
        failed.cachedNodeCount === 200 &&
        failed.requiresReprobe === true &&
        after?.listVersion === 1 &&
        metaAfter?.nodeCount === 200 &&
        metaAfter?.sha256 === metaBefore?.sha256 &&
        filesAfter.length === filesBefore &&
        filesAfter.every((file) => !file.includes('.tmp-')),
      `failure=${failed.failure?.code} version=${after?.listVersion} nodes=${metaAfter?.nodeCount} shaEqual=${metaAfter?.sha256 === metaBefore?.sha256} filesBefore=${filesBefore} filesAfter=${filesAfter.length}`,
      { addedNodes: added.cachedNodeCount, failedWrites, filesAfter: filesAfter.map((f) => path.basename(f)) },
    );
    // 写满解除后重试成功，无残留旧版本文件。
    const retried = await service.refreshSource('src-fs-full');
    const finalFiles = listFilesRecursive(dirA);
    checks.truthy(
      '04-D-fs-recover',
      '写满解除后重试成功，缓存整份替换为 199 条且只保留一个清单文件',
      'fetched=true，listVersion=2，缓存 199 条，目录内仅 1 个清单文件',
      retried.fetched === true &&
        retried.source?.listVersion === 2 &&
        retried.cachedNodeCount === 199 &&
        finalFiles.length === 1,
      `fetched=${retried.fetched} version=${retried.source?.listVersion} nodes=${retried.cachedNodeCount} files=${finalFiles.length}`,
    );
  } finally {
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runCacheScenario(): Promise<ScenarioResult> {
  const checks = new CheckList();
  const states: PublishStateSnapshot[] = [];
  const dataset = loadDataset<Source200Dataset>('source-200.json');
  const datasetV2 = loadDataset<Source200V2Dataset>('source-200-v2.json');
  const env = new FaultEnv({
    routes: {
      [URL_MAIN]: readFixtureText('sources/subscriptions/normal-200.yaml'),
      [URL_MIRROR]: readFixtureText('sources/subscriptions/normal-200-v2.yaml'),
      [BAD_MIRROR_URL]: readFixtureText('sources/subscriptions/normal-200.yaml'),
    },
    behaviors: behaviorsFromDatasetNodes(dataset.nodes),
  });
  env.log({ action: 'scenario-start', scenario: '04-cache-fallback', dataDirKind: 'temp' });
  try {
    await env.start({ startAt: BASELINE_AT });
    await env.login();

    // ------------------------- 04-B 首次导入 200 条 -------------------------
    const addResult = await env.api<ApiSourceActionResult>('POST', ROUTES.sources, {
      name: SOURCE_NAME,
      url: URL_MAIN,
    });
    await env.waitIdle();
    if (addResult.status !== 200 || addResult.data?.source == null) {
      throw new Error(`添加来源失败：HTTP ${addResult.status} ${addResult.body}`);
    }
    const sourceId = addResult.data.source.id;
    env.log({ action: 'source-added', sourceId, name: SOURCE_NAME, cachedNodes: 200, at: BASELINE_AT });

    const sourceAfterAdd = sourceItem(await env.sources(), sourceId);
    const baseline = await env.captureState('baseline-200-published');
    states.push(baseline);
    const baselineOutcomes =
      env.app.storage.publishRecords.listTaskCandidateOutcomes(env.executor.runs[0]?.taskId ?? '');
    const outcomeCounts: Record<string, number> = {};
    for (const outcome of baselineOutcomes) {
      outcomeCounts[outcome.outcome] = (outcomeCounts[outcome.outcome] ?? 0) + 1;
    }
    checks.truthy(
      '04-B-import-200',
      '首次导入 200 条：保存原始清单并完成首轮检测与发布',
      'nodeCount=200, listVersion=1, syncState=ok；检测 200、可访问 120、受限 50、未知 30、排名 90（JP25/SG25/US20/DE20）',
      sourceAfterAdd.nodeCount === 200 &&
        sourceAfterAdd.listVersion === 1 &&
        sourceAfterAdd.syncState === 'ok' &&
        env.executor.runs.length === 1 &&
        env.executor.runs[0]?.nodes.length === 200 &&
        baseline.distributionState === 'published' &&
        baseline.regions.length === 4 &&
        regionCounts(baseline)['jp'] === 25 &&
        regionCounts(baseline)['sg'] === 25 &&
        regionCounts(baseline)['us'] === 20 &&
        regionCounts(baseline)['de'] === 20 &&
        allPublishedNodes(baseline).length === 90,
      `nodes=${sourceAfterAdd.nodeCount} version=${sourceAfterAdd.listVersion} sync=${sourceAfterAdd.syncState} probed=${env.executor.runs[0]?.nodes.length} state=${baseline.distributionState} regions=${JSON.stringify(regionCounts(baseline))}`,
      { outcomeCounts, homeStats: baseline.homeStats },
    );
    checks.equal(
      '04-B-baseline-outcomes',
      '首轮候选最终结果分布与 fixture 预期一致',
      {
        published: 90,
        duplicate_egress: 23,
        web_restricted: 50,
        web_unknown: 30,
        egress_changed: 4,
        latency_failed: 2,
        region_unknown: 1,
      },
      {
        published: outcomeCounts['published'] ?? 0,
        duplicate_egress: outcomeCounts['duplicate_egress'] ?? 0,
        web_restricted: outcomeCounts['web_restricted'] ?? 0,
        web_unknown: outcomeCounts['web_unknown'] ?? 0,
        egress_changed: outcomeCounts['egress_changed'] ?? 0,
        latency_failed: outcomeCounts['latency_failed'] ?? 0,
        region_unknown: outcomeCounts['region_unknown'] ?? 0,
      },
    );
    const restrictedOutcome = baselineOutcomes.find(
      (outcome) => outcome.nodeName === '狮城 受限 01',
    );
    checks.truthy(
      '04-B-original-rejected',
      '原落选节点在首轮明确受限且不在发布排名中',
      '狮城 受限 01：outcome=web_restricted，未出现在任何地区排名',
      restrictedOutcome?.outcome === 'web_restricted' &&
        !allPublishedNodes(baseline).includes('狮城 受限 01'),
      `outcome=${restrictedOutcome?.outcome ?? 'missing'} inRanking=${allPublishedNodes(baseline).includes('狮城 受限 01')}`,
    );

    // 签发快捷地址与小火箭链接（后续用于核对失效/保留与持久化）。
    const quickClash = await env.issueQuick('clash', 5);
    const quickQx = await env.issueQuick('qx', 5);
    const jp25Key = nodeKeyByName(env.app.storage, sourceId, 'JP 缓存线路 25');
    const rocketJp25 = await env.issueShadowrocket(sourceId, jp25Key);
    await env.trackLinksFromApi();
    const baselineWithLinks = await env.captureState('baseline-with-links');
    checks.truthy(
      '04-C-pre-links',
      '首轮可签发快捷与小火箭地址，读取返回 200',
      'Clash/QX 快捷地址与 JP 缓存线路 25 小火箭地址均 200',
      baselineWithLinks.links.every((link) => link.httpStatus === 200),
      baselineWithLinks.links
        .map((link) => `${link.key}=${link.httpStatus}`)
        .join(', '),
      baselineWithLinks.links,
    );

    const metaBeforeExpire = env.app.storage.sources.getSourceListMetadata(sourceId);
    const filesDirA = path.join(env.dataDir, 'sources', sourceId);
    const filesBeforeExpire = listFilesRecursive(filesDirA).length;
    const lastSuccessBaseline = sourceAfterAdd.lastSuccessAt;
    const baselinePublishedAt = baseline.publishedAt;

    // 使订阅失效，同时按 cache_reprobe_example 覆盖原落选节点（狮城 受限 01 本轮通过）。
    env.routeStub.set(URL_MAIN, httpErrorRoute(403));
    const reprobeBehaviors = new Map(env.executor.behaviors);
    const restrictedNode = dataset.nodes.find((node) => node.name === '狮城 受限 01');
    const reprobeOverride = dataset.cache_reprobe_example.overrides.find(
      (item) => item.node_id === 'cache-sg-restricted-01',
    );
    if (restrictedNode === undefined || reprobeOverride === undefined) {
      throw new Error('source-200.json 缺少 cache_reprobe_example 数据');
    }
    reprobeBehaviors.set(
      restrictedNode.name,
      behaviorFromDatasetNode(applyNodeOverride(restrictedNode, reprobeOverride.override)),
    );
    env.executor.setBehaviors(reprobeBehaviors);
    env.log({
      action: 'source-expired',
      sourceId,
      route: 'expired-403',
      overrideNode: '狮城 受限 01',
      note: '使订阅失效并模拟重启后跨 03:00',
    });

    // ------------------------- 重启并跨 03:00（UTC+8） -------------------------
    await env.restart({ startAt: RESTART_AT });
    await env.login();
    const nextScheduled = env.app.scheduler.getNextScheduledAt();
    checks.truthy(
      '04-B-restart-schedule',
      '重启后调度器从 02:59:50（UTC+8）安排下一次 03:00 全量检测',
      'nextScheduledAt=2026-12-16T19:00:00.000Z（2026-12-17 03:00 UTC+8）',
      nextScheduled === '2026-12-16T19:00:00.000Z',
      `nextScheduled=${nextScheduled}`,
    );
    const before0300 = await env.captureState('restart-before-0300');
    checks.truthy(
      '04-B-restart-before-0300',
      '重启后未到 03:00 前：来源缓存与已发布内容仍可用，未提前触发新一轮',
      '来源 200 条、原发布时间与 90 个排名节点保持，任务数仍为 1',
      before0300.regions.length === 4 &&
        allPublishedNodes(before0300).length === 90 &&
        before0300.publishedAt === baselinePublishedAt &&
        before0300.fetchStatus[0]?.nodeCount === 200 &&
        env.app.storage.tasks.listTasks().length === 1,
      `publishedAt=${before0300.publishedAt} ranked=${allPublishedNodes(before0300).length} tasks=${env.app.storage.tasks.listTasks().length}`,
      before0300.fetchStatus,
    );

    await env.advanceTo(CROSS_0300_AT);
    const after0300 = await env.captureState('crossed-0300-cache-reprobe');
    states.push(after0300);
    const tasksAfter0300 = env.app.storage.tasks.listTasks();
    const scheduledTask = tasksAfter0300[tasksAfter0300.length - 1];
    const scheduledProbes = scheduledTask ? env.app.storage.tasks.getProbeRecords(scheduledTask.id) : [];
    const scheduledSource = after0300.fetchStatus.find((item) => item.sourceId === sourceId);
    const homeAfter0300 = await env.homeSnapshot();
    const metaAfter0300 = env.app.storage.sources.getSourceListMetadata(sourceId);
    const sgRanked = regionNodeNames(after0300, 'sg');
    checks.truthy(
      '04-B-cross-0300-200',
      '订阅失效后跨 03:00 定时任务仍用缓存复测全部 200 条，原落选节点重新入选',
      '定时任务 normal 完成、覆盖全部 200 条；来源成功时间不变；发布时间更新；可访问 121、受限 49、排名 91，SG 含「狮城 受限 01」',
      scheduledTask !== undefined &&
        scheduledTask.trigger === 'scheduled_full' &&
        scheduledTask.status === 'completed' &&
        scheduledTask.endReason === 'normal' &&
        scheduledTask.scope.kind === 'full' &&
        scheduledProbes.length === 200 &&
        env.executor.runs[env.executor.runs.length - 1]?.nodes.length === 200 &&
        scheduledSource?.state === 'failed_using_cache' &&
        scheduledSource?.lastSuccessAt === lastSuccessBaseline &&
        scheduledSource?.errorCode === 'http_error' &&
        scheduledSource?.nodeCount === 200 &&
        after0300.publishedAt !== baselinePublishedAt &&
        after0300.publishedAt === scheduledTask.finishedAt &&
        after0300.regions.length === 4 &&
        allPublishedNodes(after0300).length === 91 &&
        sgRanked.includes('狮城 受限 01') &&
        metaAfter0300?.sha256 === metaBeforeExpire?.sha256 &&
        metaAfter0300?.nodeCount === 200,
      `task=${scheduledTask?.trigger}/${scheduledTask?.status}/${scheduledTask?.endReason} probes=${scheduledProbes.length} source=${scheduledSource?.state}/${scheduledSource?.lastSuccessAt}/${scheduledSource?.errorCode} publishedAt=${after0300.publishedAt} ranked=${allPublishedNodes(after0300).length} sgContains=${sgRanked.includes('狮城 受限 01')}`,
      {
        homeState: homeAfter0300.state,
        homeStats: homeAfter0300.stats,
        cacheRetest: homeAfter0300.cacheRetest,
        source: scheduledSource,
        sgTop: sgRanked.slice(0, 3),
      },
    );
    checks.truthy(
      '04-B-use-cache-fields',
      '来源行显示失败原因与「正在使用缓存」，成功时间不变而仅发布时间更新',
      'syncState=failed_using_cache，syncMessage 含「HTTP 403」与「正在使用缓存」；lastSuccessAt 保持 02:50 时间；publishedAt 为 03:00 轮时间',
      sourceItem(await env.sources(), sourceId).syncMessage.includes('正在使用缓存') &&
        sourceItem(await env.sources(), sourceId).syncMessage.includes('403') &&
        scheduledSource?.lastSuccessAt === lastSuccessBaseline &&
        after0300.publishedAt !== lastSuccessBaseline &&
        homeAfter0300.cacheRetest?.passed === true &&
        homeAfter0300.cacheRetest?.sourceIds.includes(sourceId) === true,
      `syncMessage=${sourceItem(await env.sources(), sourceId).syncMessage} cacheRetest=${JSON.stringify(homeAfter0300.cacheRetest)}`,
    );
    const after0300Links = after0300.links;
    checks.truthy(
      '04-B-links-valid-after-cache',
      '使用缓存发布后原快捷地址与小火箭地址继续有效',
      'quickClash/quickQx/rocket JP25 均 200',
      after0300Links.every((link) => link.httpStatus === 200),
      after0300Links.map((link) => `${link.key}=${link.httpStatus}`).join(', '),
    );

    // ------------------------- 空列表/损坏/不完整/超时 -------------------------
    const failureClasses: Array<{
      id: string;
      route: string | ReturnType<typeof httpErrorRoute>;
      code: string;
      messagePart: string;
    }> = [
      { id: 'empty', route: emptyRoute(), code: 'empty_list', messagePart: '为空' },
      { id: 'corrupt', route: corruptRoute(), code: 'invalid_yaml', messagePart: 'YAML' },
      { id: 'incomplete', route: incompleteRoute(), code: 'incomplete_node', messagePart: '缺少必填字段' },
      { id: 'timeout', route: timeoutRoute(), code: 'timeout', messagePart: '超时' },
    ];
    for (const failureClass of failureClasses) {
      env.routeStub.set(URL_MAIN, failureClass.route);
      await env.advanceBy(60_000);
      const clockAt = env.nowIso();
      const beforeSource = env.app.storage.sources.getSource(sourceId);
      const beforeMeta = env.app.storage.sources.getSourceListMetadata(sourceId);
      const push = await env.api<unknown>('POST', `${ROUTES.sources}/${sourceId}/refresh`, {});
      await env.waitIdle();
      const afterSource = env.app.storage.sources.getSource(sourceId);
      const afterMeta = env.app.storage.sources.getSourceListMetadata(sourceId);
      const task = latestTask(env);
      const probes = task ? env.app.storage.tasks.getProbeRecords(task.id) : [];
      const afterState = await env.captureState(`failure-${failureClass.id}`);
      const filesCount = listFilesRecursive(filesDirA).length;
      checks.truthy(
        `04-D-${failureClass.id}`,
        `拉取返回 ${failureClass.id}：整源拒收，保留 200 条缓存与成功时间，并继续复测全部 200 条`,
        `refresh 提交 202；fetchStatus=${failureClass.code}；缓存哈希/成功时间/文件数不变；任务复测 200 条且 normal；发布时间更新`,
        push.status === 202 &&
          afterSource?.fetchStatus.state === 'failed_using_cache' &&
          afterSource.fetchStatus.error?.code === failureClass.code &&
          afterSource.fetchStatus.lastSuccessAt === beforeSource?.fetchStatus.lastSuccessAt &&
          afterSource.fetchStatus.error?.message.includes(failureClass.messagePart) === true &&
          afterSource.listVersion === 1 &&
          afterMeta?.sha256 === beforeMeta?.sha256 &&
          afterMeta?.nodeCount === 200 &&
          filesCount === filesBeforeExpire &&
          task !== null &&
          task.scope.kind === 'sources' &&
          task.status === 'completed' &&
          task.endReason === 'normal' &&
          probes.length === 200 &&
          afterState.publishedAt === clockAt,
        `http=${push.status} error=${afterSource?.fetchStatus.error?.code} lastSuccessSame=${afterSource?.fetchStatus.lastSuccessAt === beforeSource?.fetchStatus.lastSuccessAt} shaSame=${afterMeta?.sha256 === beforeMeta?.sha256} files=${filesCount} probes=${probes.length} publishedAt=${afterState.publishedAt}/${clockAt}`,
        { code: afterSource?.fetchStatus.error?.code, message: afterSource?.fetchStatus.error?.message },
      );
      states.push(afterState);
    }

    // ------------------------- 写满（数据库写入失败）-------------------------
    {
      const { withRawDb } = await import('../../../test/storage-test-helpers.ts');
      withRawDb(env.dataDir, (db) => {
        db.exec(
          "CREATE TRIGGER ph25_fail_source_list BEFORE INSERT ON source_lists BEGIN SELECT RAISE(ABORT, '模拟磁盘写满'); END;",
        );
      });
      env.routeStub.set(URL_MAIN, readFixtureText('sources/subscriptions/normal-200-v2.yaml'));
      await env.advanceBy(60_000);
      const clockAt = env.nowIso();
      const beforeSource = env.app.storage.sources.getSource(sourceId);
      const beforeMeta = env.app.storage.sources.getSourceListMetadata(sourceId);
      const beforeFiles = listFilesRecursive(filesDirA).length;
      const push = await env.api<unknown>('POST', `${ROUTES.sources}/${sourceId}/refresh`, {});
      await env.waitIdle();
      const afterSource = env.app.storage.sources.getSource(sourceId);
      const afterMeta = env.app.storage.sources.getSourceListMetadata(sourceId);
      const afterFiles = listFilesRecursive(filesDirA);
      withRawDb(env.dataDir, (db) => {
        db.exec('DROP TRIGGER IF EXISTS ph25_fail_source_list;');
      });
      const task = latestTask(env);
      const probes = task ? env.app.storage.tasks.getProbeRecords(task.id) : [];
      const afterState = await env.captureState('write-full-db');
      checks.truthy(
        '04-D-write-full',
        '写满（数据库写入失败）：保留旧 200 条缓存、原链接与成功时间，用缓存复测，不留下半成品文件',
        '错误码 storage_write_failed；listVersion=1；缓存哈希不变；目录文件数不变；任务复测 200 条；发布时间更新',
        push.status === 202 &&
          afterSource?.fetchStatus.state === 'failed_using_cache' &&
          afterSource.fetchStatus.error?.code === 'storage_write_failed' &&
          afterSource.fetchStatus.lastSuccessAt === beforeSource?.fetchStatus.lastSuccessAt &&
          afterSource.listVersion === 1 &&
          afterMeta?.sha256 === beforeMeta?.sha256 &&
          afterMeta?.nodeCount === 200 &&
          afterFiles.length === beforeFiles &&
          afterFiles.every((file) => !file.includes('.tmp-')) &&
          probes.length === 200 &&
          afterState.publishedAt === clockAt &&
          afterState.links.every((link) => link.httpStatus === 200),
        `http=${push.status} error=${afterSource?.fetchStatus.error?.code} version=${afterSource?.listVersion} shaSame=${afterMeta?.sha256 === beforeMeta?.sha256} files=${afterFiles.length}/${beforeFiles} probes=${probes.length} publishedAt=${afterState.publishedAt}`,
        { message: afterSource?.fetchStatus.error?.message, files: afterFiles.map((f) => path.basename(f)) },
      );
      states.push(afterState);
      env.routeStub.set(URL_MAIN, readFixtureText('sources/subscriptions/normal-200.yaml'));
      // 恢复为旧版本内容，避免影响后续换链测试语义。
      env.log({ action: 'write-full-simulated', via: 'sqlite-trigger', sourceId });
    }

    // ------------------------- 换链失败 -------------------------
    env.routeStub.set(URL_MIRROR, httpErrorRoute(404));
    for (const [index, failure] of [
      { id: 'http-404', route: httpErrorRoute(404), part: '404' },
      { id: 'corrupt', route: corruptRoute(), part: 'YAML' },
    ].entries()) {
      env.routeStub.set(URL_MIRROR, failure.route);
      await env.advanceBy(60_000);
      const beforeSource = env.app.storage.sources.getSource(sourceId);
      const beforeMeta = env.app.storage.sources.getSourceListMetadata(sourceId);
      const beforePublishedAt = (await env.homeSnapshot()).publishedAt;
      const edit = await env.api<ApiSourceActionResult>('PUT', `${ROUTES.sources}/${sourceId}`, {
        name: SOURCE_NAME,
        url: URL_MIRROR,
      });
      const afterSource = env.app.storage.sources.getSource(sourceId);
      const afterMeta = env.app.storage.sources.getSourceListMetadata(sourceId);
      const afterState = await env.captureState(`change-link-fail-${failure.id}`);
      checks.truthy(
        `04-C-change-link-fail-${failure.id}`,
        `换链失败（${failure.id}）：提示未切换，保留原链接、缓存与原成功时间`,
        `ok=false，message 含「未切换」；url 仍为原地址；listVersion=1；缓存哈希与成功时间不变；发布时间不变`,
        index >= 0 &&
          edit.status === 200 &&
          edit.data?.ok === false &&
          edit.data.message.includes('未切换') &&
          edit.data.message.includes(failure.part) === true &&
          afterSource?.url === URL_MAIN &&
          afterSource.listVersion === 1 &&
          afterSource.fetchStatus.lastSuccessAt === beforeSource?.fetchStatus.lastSuccessAt &&
          afterMeta?.sha256 === beforeMeta?.sha256 &&
          afterState.publishedAt === beforePublishedAt,
        `http=${edit.status} ok=${edit.data?.ok} msg=${edit.data?.message} urlSame=${afterSource?.url === URL_MAIN} version=${afterSource?.listVersion}`,
      );
    }

    // ------------------------- 有效新清单替换（199 条撤下消失项）-------------------------
    env.executor.setBehaviors(behaviorsFromDatasetNodes(datasetV2.nodes));
    env.routeStub.set(URL_MIRROR, readFixtureText('sources/subscriptions/normal-200-v2.yaml'));
    await env.advanceBy(60_000);
    const replaceAt = env.nowIso();
    const editValid = await env.api<ApiSourceActionResult>('PUT', `${ROUTES.sources}/${sourceId}`, {
      name: SOURCE_NAME,
      url: URL_MIRROR,
    });
    await env.waitIdle();
    const afterReplace = await env.captureState('valid-v2-replaced');
    states.push(afterReplace);
    const sourceAfterReplace = sourceItem(await env.sources(), sourceId);
    const v2Meta = env.app.storage.sources.getSourceListMetadata(sourceId);
    const jpNames = regionNodeNames(afterReplace, 'jp');
    const deNames = regionNodeNames(afterReplace, 'de');
    const v2Nodes = v2Meta?.nodeCount === 199;
    const filesAfterReplace = listFilesRecursive(filesDirA).length;
    const rocketJp25After = afterReplace.links.find((link) => link.shortId === rocketJp25.shortId);
    checks.truthy(
      '04-C-valid-new-list',
      '有效非空新清单替换成功：199 条入缓存，消失项及时撤下并撤销旧小火箭链接，新增节点可用',
      'listVersion=2、nodeCount=199、syncState=ok；JP=24、SG=25、US=20、DE=21；旧 JP 缓存线路 25 链接 404；新增「法兰克福 缓存线路 21」在 DE 且可签发新链接',
      editValid.status === 200 &&
        editValid.data?.ok === true &&
        sourceAfterReplace.listVersion === 2 &&
        sourceAfterReplace.nodeCount === 199 &&
        sourceAfterReplace.syncState === 'ok' &&
        sourceAfterReplace.lastSuccessAt === replaceAt &&
        v2Nodes === true &&
        afterReplace.regions.length === 4 &&
        regionCounts(afterReplace)['jp'] === 24 &&
        regionCounts(afterReplace)['sg'] === 25 &&
        regionCounts(afterReplace)['us'] === 20 &&
        regionCounts(afterReplace)['de'] === 21 &&
        !jpNames.includes('JP 缓存线路 25') &&
        deNames.includes('法兰克福 缓存线路 21') &&
        allPublishedNodes(afterReplace).length === 90 &&
        rocketJp25After?.httpStatus === 404 &&
        filesAfterReplace === 1,
      `http=${editValid.status} ok=${editValid.data?.ok} version=${sourceAfterReplace.listVersion} nodes=${sourceAfterReplace.nodeCount} regions=${JSON.stringify(regionCounts(afterReplace))} jpHasRemoved=${jpNames.includes('JP 缓存线路 25')} deHasAdded=${deNames.includes('法兰克福 缓存线路 21')} jp25Link=${rocketJp25After?.httpStatus} files=${filesAfterReplace}`,
      { message: editValid.data?.message, removed: datasetV2.changes_from_v1.removed_node_ids, added: datasetV2.changes_from_v1.added_node_ids },
    );
    const de21Key = nodeKeyByName(env.app.storage, sourceId, '法兰克福 缓存线路 21');
    const rocketDe21 = await env.issueShadowrocket(sourceId, de21Key);
    const rocketDe21Read = await env.page(rocketDe21.url);
    checks.truthy(
      '04-C-added-node-link',
      '新清单新增并合格的节点可签发小火箭地址且读取成功',
      '法兰克福 缓存线路 21 小火箭地址 HTTP 200',
      rocketDe21Read.status === 200 && rocketDe21Read.body.trim().length > 0,
      `http=${rocketDe21Read.status}`,
    );

    // ------------------------- 停用 / 重新启用 -------------------------
    await env.advanceBy(60_000);
    const disableAt = env.nowIso();
    const disableRes = await env.api<ApiSourceActionResult>(
      'POST',
      `${ROUTES.sources}/${sourceId}/enabled`,
      { enabled: false },
    );
    const afterDisable = await env.captureState('source-disabled');
    states.push(afterDisable);
    const disabledSource = env.app.storage.sources.getSource(sourceId);
    const disabledMeta = env.app.storage.sources.getSourceListMetadata(sourceId);
    const refreshWhileDisabled = await env.api<unknown>('POST', `${ROUTES.sources}/${sourceId}/refresh`, {});
    checks.truthy(
      '04-F-disable',
      '停用来源：保留缓存与版本但停止检测和分发，快捷地址返回空内容，小火箭链接失效',
      'enabled=false，缓存仍 199 条与版本 2；发布为 0 个地区；quick 链接 200 空内容、小火箭 404；刷新接口 409 且不新增任务',
      disableRes.status === 200 &&
        disableRes.data?.ok === true &&
        disabledSource?.enabled === false &&
        disabledMeta?.nodeCount === 199 &&
        disabledSource.listVersion === 2 &&
        afterDisable.regions.length === 0 &&
        allPublishedNodes(afterDisable).length === 0 &&
        afterDisable.publishedAt === disableAt &&
        afterDisable.links.find((link) => link.kind === 'shadowrocket_node')?.httpStatus === 404 &&
        afterDisable.links.filter((link) => link.kind.startsWith('quick_')).every((link) => link.httpStatus === 200) &&
        refreshWhileDisabled.status === 409,
      `http=${disableRes.status} enabled=${disabledSource?.enabled} cached=${disabledMeta?.nodeCount} regions=${afterDisable.regions.length} publishedAt=${afterDisable.publishedAt}/${disableAt} refreshHTTP=${refreshWhileDisabled.status} files=${listFilesRecursive(filesDirA).length}`,
      { disableMessage: disableRes.data?.message, links: afterDisable.links },
    );

    // 重新启用：用门闩确认“复测通过前不得分发”。
    let releaseGate: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    env.executor.setOptions({
      beforeRun: async () => {
        await gate;
      },
    });
    env.routeStub.set(URL_MIRROR, readFixtureText('sources/subscriptions/normal-200-v2.yaml'));
    await env.advanceBy(60_000);
    const enableRes = await env.api<ApiSourceActionResult>(
      'POST',
      `${ROUTES.sources}/${sourceId}/enabled`,
      { enabled: true },
    );
    // 等待调度器进入运行中（执行器被门闩挂起）。
    for (let i = 0; i < 100; i += 1) {
      const current = env.app.scheduler.getCurrentStatus();
      if (current.running !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const duringEnable = await env.captureState('source-enabled-before-reprobe');
    const duringRunning = env.app.scheduler.getCurrentStatus().running;
    const enabledSourceDuring = env.app.storage.sources.getSource(sourceId);
    const enabledMetaDuring = env.app.storage.sources.getSourceListMetadata(sourceId);
    if (releaseGate !== null) (releaseGate as () => void)();
    await env.waitIdle();
    env.executor.setOptions({ beforeRun: undefined });
    const afterEnable = await env.captureState('source-reenabled-reprobed');
    states.push(afterEnable);
    const enabledSourceAfter = env.app.storage.sources.getSource(sourceId);
    checks.truthy(
      '04-F-enable',
      '重新启用：保留缓存、复测通过先不分发，完成后恢复分发；旧小火箭链接不复活',
      '启用后任务运行中发布仍为 0；完成后正常发布 199 条清单对应排名；旧 JP 缓存线路 25 链接仍 404；快捷地址恢复返回节点',
      enableRes.status === 200 &&
        enableRes.data?.ok === true &&
        enabledSourceDuring?.enabled === true &&
        enabledMetaDuring?.nodeCount === 199 &&
        duringRunning !== null &&
        duringRunning.task.status === 'running' &&
        duringRunning.task.scope.kind === 'sources' &&
        duringEnable.regions.length === 0 &&
        allPublishedNodes(duringEnable).length === 0 &&
        afterEnable.distributionState === 'published' &&
        afterEnable.regions.length === 4 &&
        allPublishedNodes(afterEnable).length === 90 &&
        enabledSourceAfter?.enabled === true &&
        afterEnable.links.find((link) => link.shortId === rocketJp25.shortId)?.httpStatus === 404 &&
        afterEnable.links
          .filter((link) => link.kind === 'quick_provider' || link.kind === 'quick_server_remote')
          .every((link) => link.httpStatus === 200),
      `enableHTTP=${enableRes.status} duringState=${duringEnable.distributionState} duringRegions=${duringEnable.regions.length} afterState=${afterEnable.distributionState} afterRegions=${afterEnable.regions.length} jp25=${afterEnable.links.find((l) => l.shortId === rocketJp25.shortId)?.httpStatus} version=${enabledSourceAfter?.listVersion}`,
      { enableMessage: enableRes.data?.message, duringRunningTask: duringRunning?.task.id },
    );

    // ------------------------- 删除来源（最后一条）-------------------------
    await env.advanceBy(60_000);
    const deleteAt = env.nowIso();
    const deleteRes = await env.api<ApiSourceActionResult>(
      'DELETE',
      `${ROUTES.sources}/${sourceId}`,
      { reason: 'user_deleted' },
    );
    const afterDelete = await env.captureState('source-deleted');
    states.push(afterDelete);
    const remainingSources = await env.sources();
    const cacheDirExists = listFilesRecursive(filesDirA).length > 0;
    const homeAfterDelete = await env.homeSnapshot();
    checks.truthy(
      '04-F-delete-last',
      '删除最后一条来源：清除缓存并立即清空发布结果，引导添加订阅源',
      '来源列表为空、缓存文件移除、发布地区 0、首页回到未发布引导（no_sources）且发布时间更新、不推荐可用订阅',
      deleteRes.status === 200 &&
        deleteRes.data?.ok === true &&
        remainingSources.length === 0 &&
        cacheDirExists === false &&
        afterDelete.regions.length === 0 &&
        afterDelete.distributionState === 'unpublished' &&
        homeAfterDelete.state === 'unpublished' &&
        homeAfterDelete.unpublishedReason === 'no_sources' &&
        afterDelete.publishedAt === deleteAt &&
        afterDelete.links.every((link) => link.httpStatus === 200 || link.httpStatus === 404),
      `http=${deleteRes.status} sources=${remainingSources.length} cacheFiles=${cacheDirExists ? 'present' : 'removed'} state=${afterDelete.distributionState} publishedAt=${afterDelete.publishedAt}/${deleteAt} unpublishedReason=${homeAfterDelete.unpublishedReason}`,
      { deleteMessage: deleteRes.data?.message, home: { state: homeAfterDelete.state, unpublishedReason: homeAfterDelete.unpublishedReason, stats: homeAfterDelete.stats } },
    );

    // ------------------------- 文件层写满补充 -------------------------
    await verifyFileLayerWriteFull(checks);
  } catch (error) {
    checks.add(
      '04-scenario-error',
      '场景执行异常',
      '完整执行 04 场景',
      error instanceof Error ? error.message : String(error),
      false,
    );
    return {
      id: '04-cache-fallback',
      title: '故障回退：200 条缓存、重启跨 03:00、换链失败、写满、停用与删除',
      acceptanceGroups: ['04', '13'],
      checks: checks.items,
      states,
      error: error instanceof Error ? `${error.stack ?? error.message}` : String(error),
    };
  } finally {
    await env.dispose();
  }

  const sanitizedLines = env.logs.map((line) => sanitizeText(line));
  const redactedLines = sanitizedLines.filter((line) => line.includes('[REDACTED]'));
  const sanitizedLogSample = [
    ...sanitizedLines.slice(0, 3),
    ...redactedLines.slice(0, 8),
  ].map((line) => line.slice(0, 300));
  return {
    id: '04-cache-fallback',
    title: '故障回退：200 条缓存、重启跨 03:00、换链失败、写满、停用与删除',
    acceptanceGroups: ['04', '13'],
    checks: checks.items,
    states,
    tables: { operationLog: env.operationLog, sanitizedLogSample, redactedLogLines: sanitizedLines.filter((line) => line.includes('[REDACTED]')).length },
    notes: [
      '首轮基线 120 可访问/50 受限/30 未知/90 排名；失效后用缓存复测覆盖全部 200 条，原落选节点「狮城 受限 01」通过后重新入选（121/49/30、91 排名）。',
      '写满通过 SQLite 触发器（整库写失败）与注入 StorageFs ENOSPC（清单文件写失败）两种方式模拟；未做真实磁盘耗尽。',
      '删除最后来源后状态为 published_empty，快捷地址返回 200 空内容（符合服务端不远程清除设备副本的约定）。',
    ],
  };
}
