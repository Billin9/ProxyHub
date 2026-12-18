import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CURRENT_SCHEMA_VERSION,
  migrateStorage,
  openStorage,
  createNodeStorageFs,
  type RawNode,
} from '../src/storage/index.ts';
import {
  T0,
  T1,
  T2,
  T3,
  T4,
  T5,
  T6,
  T7,
  T8,
  createFaultFs,
  createTempStorage,
  egressChangedProbe,
  eligibleProbe,
  expectStorageError,
  makeBatch,
  makeDetectionTask,
  makePublishedNode,
  protocolIncompatibleProbe,
  restrictedProbe,
  sampleNodes,
  withRawDb,
} from './storage-test-helpers.ts';

const EXPECTED_TABLES = [
  'admin_credentials',
  'admin_sessions',
  'config_subscriptions',
  'detection_tasks',
  'distribution_state',
  'home_preferences',
  'idempotency_records',
  'issued_links',
  'meta',
  'probe_records',
  'publish_batches',
  'publish_candidate_outcomes',
  'recovery_state',
  'revocation_records',
  'revoked_tokens',
  'schema_migrations',
  'source_eligible_records',
  'source_lists',
  'sources',
  'task_candidates',
  'task_publish_completions',
  'task_requests',
  'template_versions',
];

test('建库、升级入口、版本检查与实例标识', () => {
  const temp = createTempStorage();
  try {
    assert.deepEqual(temp.storage.migration.applied, [
      '1:initial-storage-schema',
      '2:admin-session-remember',
      '3:scheduling-task-requests',
      '4:publishing-records',
      '5:recovery-isolation',
      '6:probe-diagnostics',
      '7:latency-prefilter-outcome',
    ]);
    assert.equal(temp.storage.migration.fromVersion, 0);
    assert.equal(temp.storage.migration.toVersion, CURRENT_SCHEMA_VERSION);
    assert.equal(existsSync(temp.storage.databaseFile), true);
    for (const sub of ['sources', 'templates', 'mihomo']) {
      assert.equal(existsSync(path.join(temp.dataDir, sub)), true, sub);
    }

    const tables = withRawDb(temp.dataDir, (db) =>
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row) => String(row.name)),
    );
    for (const table of EXPECTED_TABLES) {
      assert.equal(tables.includes(table), true, `缺少表 ${table}`);
    }

    const instanceId = temp.storage.meta.getInstanceId();
    assert.equal(instanceId.length > 0, true);
    temp.storage.close();

    // 独立建库入口可创建新数据卷。
    const freshDir = path.join(temp.root, 'fresh-data');
    const freshMigration = migrateStorage(freshDir);
    assert.deepEqual(freshMigration, {
      fromVersion: 0,
      toVersion: CURRENT_SCHEMA_VERSION,
      applied: [
        '1:initial-storage-schema',
        '2:admin-session-remember',
        '3:scheduling-task-requests',
        '4:publishing-records',
        '5:recovery-isolation',
        '6:probe-diagnostics',
        '7:latency-prefilter-outcome',
      ],
    });
    const freshStorage = openStorage(freshDir);
    try {
      assert.deepEqual(freshStorage.migration.applied, []);
      assert.equal(freshStorage.sources.listSources().length, 0);
    } finally {
      freshStorage.close();
    }

    const secondMigration = migrateStorage(temp.dataDir);
    assert.deepEqual(secondMigration, {
      fromVersion: CURRENT_SCHEMA_VERSION,
      toVersion: CURRENT_SCHEMA_VERSION,
      applied: [],
    });

    const reopened = openStorage(temp.dataDir);
    try {
      assert.deepEqual(reopened.migration.applied, []);
      assert.equal(reopened.meta.getInstanceId(), instanceId);
    } finally {
      reopened.close();
    }

    // 模拟未来版本数据库：拒绝启动，避免降级破坏数据。
    withRawDb(temp.dataDir, (db) => {
      db.exec('PRAGMA user_version = 999');
    });
    expectStorageError(() => openStorage(temp.dataDir), 'SCHEMA_TOO_NEW');
  } finally {
    temp.dispose();
  }
});

test('来源身份、原始清单、拉取时间、换链与缓存保留', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-storage-source-'));
  const dataDir = path.join(root, 'data');
  let storage = openStorage(dataDir);
  try {
    const originalUrl = 'https://user:url-secret@sub.example.com/s?token=url-token';
    const source = storage.sources.createSource({
      id: 'src-a',
      name: '主力线路',
      url: originalUrl,
      createdAt: T0,
    });
    assert.equal(source.listVersion, 0);
    assert.equal(source.enabled, true);
    assert.deepEqual(source.fetchStatus, {
      state: 'never_fetched',
      usingCache: false,
      lastAttemptAt: null,
      lastSuccessAt: null,
      error: null,
    });
    assert.equal(storage.sources.getSourceList('src-a'), null);
    assert.equal(storage.sources.getSourceListMetadata('src-a'), null);

    const failedNoCache = storage.sources.recordFetchFailure({
      sourceId: 'src-a',
      expectedListVersion: 0,
      attemptAt: T1,
      error: { code: 'FETCH_TIMEOUT', message: '拉取超时' },
    });
    assert.equal(failedNoCache.listVersion, 0);
    assert.equal(failedNoCache.fetchStatus.state, 'failed_no_cache');
    assert.equal(failedNoCache.fetchStatus.usingCache, false);
    assert.equal(failedNoCache.fetchStatus.lastAttemptAt, T1);
    assert.equal(failedNoCache.fetchStatus.lastSuccessAt, null);
    assert.deepEqual(failedNoCache.fetchStatus.error, {
      code: 'FETCH_TIMEOUT',
      message: '拉取超时',
    });

    const nodesV1 = sampleNodes(1, 3);
    const replacedV1 = storage.sources.replaceSourceList({
      sourceId: 'src-a',
      expectedListVersion: 0,
      fetchedAt: T2,
      storedAt: T2,
      nodes: nodesV1,
    });
    assert.equal(replacedV1.previousListVersion, 0);
    assert.equal(replacedV1.source.listVersion, 1);
    assert.equal(replacedV1.source.fetchStatus.state, 'ok');
    assert.equal(replacedV1.source.fetchStatus.usingCache, false);
    assert.equal(replacedV1.source.fetchStatus.lastAttemptAt, T2);
    assert.equal(replacedV1.source.fetchStatus.lastSuccessAt, T2);
    assert.equal(replacedV1.source.fetchStatus.error, null);
    assert.deepEqual(replacedV1.list, {
      sourceId: 'src-a',
      listVersion: 1,
      fetchedAt: T2,
      storedAt: T2,
      nodeCount: 3,
      sha256: replacedV1.list.sha256,
      byteLength: replacedV1.list.byteLength,
    });
    assert.equal(replacedV1.list.sha256.length, 64);
    assert.equal(replacedV1.list.byteLength > 0, true);

    const fs = createNodeStorageFs();
    const sourceDir = path.join(dataDir, 'sources', 'src-a');
    assert.equal(fs.listFilesRecursive(sourceDir).length, 1);
    const listV1 = storage.sources.getSourceList('src-a');
    assert.notEqual(listV1, null);
    assert.deepEqual(listV1?.nodes, nodesV1);
    assert.deepEqual(listV1?.nodes[0]?.server, 'edge-1-0.example.com');
    assert.deepEqual(listV1?.nodes[0]?.connection, nodesV1[0]?.connection);

    // 仅改名/停用不改变身份、版本、清单和拉取时间。
    const renamed = storage.sources.updateSourceName({
      sourceId: 'src-a',
      name: '  主力线路-改名  ',
      updatedAt: T2,
    });
    assert.equal(renamed.name, '主力线路-改名');
    assert.equal(renamed.url, originalUrl);
    assert.equal(renamed.listVersion, 1);
    assert.equal(renamed.fetchStatus.lastSuccessAt, T2);
    assert.deepEqual(storage.sources.getSourceList('src-a')?.nodes, nodesV1);

    const disabled = storage.sources.setSourceEnabled({
      sourceId: 'src-a',
      enabled: false,
      updatedAt: T3,
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.listVersion, 1);
    assert.equal(disabled.fetchStatus.lastSuccessAt, T2);
    assert.deepEqual(storage.sources.getSourceList('src-a')?.nodes, nodesV1);

    expectStorageError(
      () =>
        storage.sources.replaceSourceList({
          sourceId: 'src-a',
          expectedListVersion: 1,
          fetchedAt: T3,
          nodes: sampleNodes(9, 1),
        }),
      'SOURCE_DISABLED',
    );
    expectStorageError(
      () =>
        storage.sources.recordFetchFailure({
          sourceId: 'src-a',
          expectedListVersion: 1,
          attemptAt: T3,
          error: { code: 'FETCH_TIMEOUT', message: '超时' },
        }),
      'SOURCE_DISABLED',
    );
    assert.equal(storage.sources.getSource('src-a')?.listVersion, 1);
    assert.deepEqual(storage.sources.getSourceList('src-a')?.nodes, nodesV1);

    storage.sources.setSourceEnabled({ sourceId: 'src-a', enabled: true, updatedAt: T3 });

    // 换链与新版清单在同一事务生效；旧清单文件清理。
    const newUrl = 'https://new.example.com/sub?token=new-url-token';
    const nodesV2 = sampleNodes(2, 2);
    const replacedV2 = storage.sources.replaceSourceList({
      sourceId: 'src-a',
      expectedListVersion: 1,
      expectedUrl: originalUrl,
      newUrl,
      fetchedAt: T3,
      storedAt: T3,
      nodes: nodesV2,
    });
    assert.equal(replacedV2.previousListVersion, 1);
    assert.equal(replacedV2.source.listVersion, 2);
    assert.equal(replacedV2.source.url, newUrl);
    assert.equal(replacedV2.source.fetchStatus.lastSuccessAt, T3);
    assert.deepEqual(storage.sources.getSourceList('src-a')?.nodes, nodesV2);
    assert.equal(fs.listFilesRecursive(sourceDir).length, 1);

    // 已有缓存时拉取失败：保留缓存与上次成功时间。
    const failedUsingCache = storage.sources.recordFetchFailure({
      sourceId: 'src-a',
      expectedListVersion: 2,
      attemptAt: T4,
      error: { code: 'FETCH_HTTP_500', message: '服务器错误' },
    });
    assert.equal(failedUsingCache.listVersion, 2);
    assert.equal(failedUsingCache.fetchStatus.state, 'failed_using_cache');
    assert.equal(failedUsingCache.fetchStatus.usingCache, true);
    assert.equal(failedUsingCache.fetchStatus.lastAttemptAt, T4);
    assert.equal(failedUsingCache.fetchStatus.lastSuccessAt, T3);
    assert.equal(failedUsingCache.fetchStatus.error?.code, 'FETCH_HTTP_500');

    // 过期版本/过期链接/早于最近尝试的失败均被拒收。
    expectStorageError(
      () =>
        storage.sources.replaceSourceList({
          sourceId: 'src-a',
          expectedListVersion: 1,
          fetchedAt: T4,
          nodes: sampleNodes(8, 1),
        }),
      'VERSION_CONFLICT',
    );
    expectStorageError(
      () =>
        storage.sources.replaceSourceList({
          sourceId: 'src-a',
          expectedListVersion: 2,
          expectedUrl: originalUrl,
          fetchedAt: T4,
          nodes: sampleNodes(8, 1),
        }),
      'VERSION_CONFLICT',
    );
    expectStorageError(
      () =>
        storage.sources.recordFetchFailure({
          sourceId: 'src-a',
          expectedListVersion: 1,
          attemptAt: T5,
          error: { code: 'FETCH_TIMEOUT', message: '超时' },
        }),
      'VERSION_CONFLICT',
    );
    expectStorageError(
      () =>
        storage.sources.recordFetchFailure({
          sourceId: 'src-a',
          expectedListVersion: 2,
          attemptAt: T1,
          error: { code: 'FETCH_TIMEOUT', message: '超时' },
        }),
      'VERSION_CONFLICT',
    );

    // 无效清单整源拒收，旧缓存、版本与拉取时间不变。
    const bareNode = sampleNodes(3, 1)[0] as RawNode;
    const invalidNodes: unknown[] = [
      [],
      [{ ...bareNode, nodeKey: '' }],
      [
        { ...bareNode, nodeKey: 'dup-key' },
        { ...bareNode, nodeKey: 'dup-key', name: '另一个' },
      ],
      [{ ...bareNode, connection: 'invalid' }],
      [{ ...bareNode, port: 0 }],
      [{ ...bareNode, port: 65536 }],
      [{ ...bareNode, server: '   ' }],
      [{ ...bareNode, name: '' }],
      [{ ...bareNode, protocol: '' }],
    ];
    for (const nodes of invalidNodes) {
      expectStorageError(
        () =>
          storage.sources.replaceSourceList({
            sourceId: 'src-a',
            expectedListVersion: 2,
            fetchedAt: T4,
            nodes: nodes as RawNode[],
          }),
        'VALIDATION_ERROR',
      );
    }
    expectStorageError(
      () =>
        storage.sources.replaceSourceList({
          sourceId: 'src-a',
          expectedListVersion: 2,
          fetchedAt: 'not-a-time',
          nodes: sampleNodes(3, 1),
        }),
      'VALIDATION_ERROR',
    );
    const afterInvalid = storage.sources.getSource('src-a');
    assert.equal(afterInvalid?.listVersion, 2);
    assert.equal(afterInvalid?.fetchStatus.state, 'failed_using_cache');
    assert.equal(afterInvalid?.fetchStatus.lastSuccessAt, T3);
    assert.equal(afterInvalid?.fetchStatus.lastAttemptAt, T4);
    assert.deepEqual(storage.sources.getSourceList('src-a')?.nodes, nodesV2);
    assert.equal(fs.listFilesRecursive(sourceDir).length, 1);

    // 同数据卷重启后恢复来源、缓存和拉取状态。
    storage.close();
    storage = openStorage(dataDir);
    const restoredSource = storage.sources.getSource('src-a');
    assert.deepEqual(restoredSource, afterInvalid);
    const restoredList = storage.sources.getSourceList('src-a');
    assert.deepEqual(restoredList?.nodes, nodesV2);
    assert.equal(restoredList?.listVersion, 2);

    // 删除只清除该源缓存，其他来源不受影响。
    storage.sources.createSource({ id: 'src-b', name: '备用线路', url: 'https://b.example.com/sub', createdAt: T0 });
    storage.sources.replaceSourceList({
      sourceId: 'src-b',
      expectedListVersion: 0,
      fetchedAt: T2,
      storedAt: T2,
      nodes: sampleNodes(5, 2),
    });
    const deleted = storage.sources.deleteSource({
      sourceId: 'src-a',
      revokedAt: T5,
      reason: 'user_deleted',
    });
    assert.equal(deleted.deleted, true);
    assert.equal(storage.sources.getSource('src-a'), null);
    assert.equal(storage.sources.getSourceList('src-a'), null);
    assert.equal(existsSync(sourceDir), false);
    assert.equal(storage.sources.getSource('src-b')?.listVersion, 1);
    assert.deepEqual(storage.sources.getSourceList('src-b')?.nodes, sampleNodes(5, 2));
    assert.equal(storage.sources.deleteSource({ sourceId: 'src-a', revokedAt: T6 }).deleted, false);
  } finally {
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('模拟文件写入失败与数据库写入失败时保留旧清单', () => {
  let failWrites = false;
  const fault = createFaultFs((filePath) => failWrites && filePath.includes(`${path.sep}sources${path.sep}`));
  const templateFault = createFaultFs((filePath) => failWrites && filePath.includes(`${path.sep}templates${path.sep}`));
  const combinedFs = {
    ...templateFault.fs,
    writeAtomic(filePath: string, data: string | Uint8Array) {
      if (filePath.includes(`${path.sep}sources${path.sep}`)) {
        fault.fs.writeAtomic(filePath, data);
        return;
      }
      templateFault.fs.writeAtomic(filePath, data);
    },
    listFilesRecursive(dir: string) {
      return templateFault.fs.listFilesRecursive(dir);
    },
    readBytes(filePath: string) {
      return templateFault.fs.readBytes(filePath);
    },
    readText(filePath: string) {
      return templateFault.fs.readText(filePath);
    },
    exists(filePath: string) {
      return templateFault.fs.exists(filePath);
    },
  };
  const temp = createTempStorage({ fs: combinedFs });
  try {
    const { storage, dataDir } = temp;
    storage.sources.createSource({
      id: 'src-write',
      name: '写入测试',
      url: 'https://write.example.com/sub',
      createdAt: T0,
    });
    storage.sources.replaceSourceList({
      sourceId: 'src-write',
      expectedListVersion: 0,
      fetchedAt: T2,
      storedAt: T2,
      nodes: sampleNodes(1, 2),
    });

    // 文件写入失败：版本、链接、时间和缓存不变。
    failWrites = true;
    const beforeWriteFail = storage.sources.getSource('src-write');
    expectStorageError(
      () =>
        storage.sources.replaceSourceList({
          sourceId: 'src-write',
          expectedListVersion: 1,
          fetchedAt: T3,
          newUrl: 'https://switched.example.com/sub',
          nodes: sampleNodes(2, 2),
        }),
      'STORAGE_WRITE_FAILED',
    );
    assert.equal(fault.state.failedWrites >= 1, true);
    assert.deepEqual(storage.sources.getSource('src-write'), beforeWriteFail);
    assert.deepEqual(storage.sources.getSourceList('src-write')?.nodes, sampleNodes(1, 2));
    const sourceFiles = createNodeStorageFs().listFilesRecursive(path.join(dataDir, 'sources', 'src-write'));
    assert.equal(sourceFiles.length, 1);

    // 模板文件写入失败：无记录、无残留。
    expectStorageError(
      () =>
        storage.templates.createTemplateVersion({
          id: 'tpl-write-fail',
          client: 'clash',
          filename: 'fail.yaml',
          content: 'proxies: []\n',
          createdAt: T3,
        }),
      'STORAGE_WRITE_FAILED',
    );
    assert.equal(templateFault.state.failedWrites >= 1, true);
    assert.equal(storage.templates.getTemplateVersion('tpl-write-fail'), null);
    assert.equal(
      createNodeStorageFs().listFilesRecursive(path.join(dataDir, 'templates')).length,
      0,
    );

    failWrites = false;
    const replaced = storage.sources.replaceSourceList({
      sourceId: 'src-write',
      expectedListVersion: 1,
      fetchedAt: T3,
      storedAt: T3,
      nodes: sampleNodes(2, 2),
    });
    assert.equal(replaced.source.listVersion, 2);

    // 数据库写入失败（触发器模拟写满）：文件写入后事务回滚并清理新文件。
    withRawDb(dataDir, (db) => {
      db.exec(`
        CREATE TRIGGER fail_sources_update
        BEFORE UPDATE ON sources
        BEGIN
          SELECT RAISE(ABORT, '模拟磁盘写满');
        END;
      `);
    });
    try {
      expectStorageError(
        () =>
          storage.sources.replaceSourceList({
            sourceId: 'src-write',
            expectedListVersion: 2,
            fetchedAt: T4,
            storedAt: T4,
            nodes: sampleNodes(3, 2),
          }),
        'STORAGE_WRITE_FAILED',
      );
    } finally {
      withRawDb(dataDir, (db) => {
        db.exec('DROP TRIGGER fail_sources_update');
      });
    }
    const afterDbFail = storage.sources.getSource('src-write');
    assert.equal(afterDbFail?.listVersion, 2);
    assert.equal(afterDbFail?.fetchStatus.lastSuccessAt, T3);
    assert.deepEqual(storage.sources.getSourceList('src-write')?.nodes, sampleNodes(2, 2));
    assert.equal(
      createNodeStorageFs().listFilesRecursive(path.join(dataDir, 'sources', 'src-write')).length,
      1,
    );

    // 模板数据库写入失败：回滚并删除已写入的模板文件。
    withRawDb(dataDir, (db) => {
      db.exec(`
        CREATE TRIGGER fail_template_insert
        BEFORE INSERT ON template_versions
        BEGIN
          SELECT RAISE(ABORT, '模拟磁盘写满');
        END;
      `);
    });
    try {
      expectStorageError(
        () =>
          storage.templates.createTemplateVersion({
            id: 'tpl-db-fail',
            client: 'qx',
            filename: 'fail.conf',
            content: 'template-secret-content\n',
            createdAt: T4,
          }),
        'STORAGE_WRITE_FAILED',
      );
    } finally {
      withRawDb(dataDir, (db) => {
        db.exec('DROP TRIGGER fail_template_insert');
      });
    }
    assert.equal(storage.templates.getTemplateVersion('tpl-db-fail'), null);
    assert.equal(
      createNodeStorageFs().listFilesRecursive(path.join(dataDir, 'templates')).length,
      0,
    );
  } finally {
    temp.dispose();
  }
});

test('已有探测与发布结果升级后保留原记录，历史诊断保持为空', () => {
  const temp = createTempStorage();
  const { storage } = temp;
  try {
    storage.sources.createSource({ id: 'src-old', name: '旧来源', url: 'https://old.example.com/sub', createdAt: T0 });
    storage.sources.replaceSourceList({
      sourceId: 'src-old', expectedListVersion: 0, fetchedAt: T0, nodes: sampleNodes(1, 1),
    });
    storage.tasks.createTask(makeDetectionTask({ id: 'old', sourceId: 'src-old', listVersion: 1, requestedAt: T0 }));
    storage.tasks.startTask({ taskId: 'old', startedAt: T1 });
    storage.tasks.recordProbeResults({
      taskId: 'old', sourceId: 'src-old', listVersion: 1, records: [eligibleProbe('src-old', 1, 'node-1-0')],
    });
    const probes = storage.tasks.getProbeRecords('old');
    const candidates = storage.tasks.getTaskCandidates('old');
    storage.publishRecords.replaceTaskCandidateOutcomes('old', [{
      taskId: 'old', sourceId: 'src-old', listVersion: 1, nodeKey: 'node-1-0',
      nodeName: '旧节点', outcome: 'published', egressIp: '203.0.113.40',
      regionCode: 'jp', latencyMs: 200, confirmedAt: T1, origin: 'current_round', recordedAt: T1,
    }]);
    const outcomes = storage.publishRecords.listTaskCandidateOutcomes('old');
    storage.close();
    // 仅在临时夹具中还原没有诊断列的旧库。
    withRawDb(temp.dataDir, (db) => db.exec(`
      ALTER TABLE probe_records DROP COLUMN diagnostics_json;
      DELETE FROM schema_migrations WHERE version >= 6;
      PRAGMA user_version = 5;
    `));
    const upgraded = openStorage(temp.dataDir);
    try {
      assert.deepEqual(upgraded.migration.applied, ['6:probe-diagnostics', '7:latency-prefilter-outcome']);
      assert.deepEqual(upgraded.tasks.getProbeRecords('old'), probes);
      assert.deepEqual(upgraded.tasks.getTaskCandidates('old'), candidates);
      assert.deepEqual(upgraded.publishRecords.listTaskCandidateOutcomes('old'), outcomes);
    } finally {
      upgraded.close();
    }
  } finally {
    temp.dispose();
  }
});

test('探测记录、去重前候选与旧任务隔离', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-storage-probe-'));
  const dataDir = path.join(root, 'data');
  let storage = openStorage(dataDir);
  try {
    storage.sources.createSource({
      id: 'src-a',
      name: '来源 A',
      url: 'https://a.example.com/sub',
      createdAt: T0,
    });
    storage.sources.replaceSourceList({
      sourceId: 'src-a',
      expectedListVersion: 0,
      fetchedAt: T0,
      storedAt: T0,
      nodes: sampleNodes(1, 4),
    });

    const task1 = storage.tasks.createTask(
      makeDetectionTask({
        id: 'task-1',
        sourceId: 'src-a',
        listVersion: 1,
        requestedAt: T0,
        mergedRequestIds: ['req-merged-1'],
      }),
    );
    assert.equal(task1.status, 'queued');
    assert.deepEqual(storage.tasks.listUnfinishedTasks().map((task) => task.id), ['task-1']);

    const started = storage.tasks.startTask({ taskId: 'task-1', startedAt: T1 });
    assert.equal(started.status, 'running');
    assert.equal(started.startedAt, T1);

    const task2 = storage.tasks.createTask(
      makeDetectionTask({
        id: 'task-2',
        sourceId: 'src-a',
        listVersion: 1,
        requestedAt: T1,
        scope: { kind: 'sources', sourceIds: ['src-a'] },
        trigger: 'manual_single',
      }),
    );
    assert.equal(task2.status, 'queued');
    expectStorageError(() => storage.tasks.startTask({ taskId: 'task-2', startedAt: T1 }), 'TASK_RUNNING');

    const recorded = storage.tasks.recordProbeResults({
      taskId: 'task-1',
      sourceId: 'src-a',
      listVersion: 1,
      recordedAt: T1,
      records: [
        eligibleProbe('src-a', 1, 'node-1-0', {
          nodeName: '节点一',
          regionCode: 'jp',
          egressIp: '192.0.2.10',
          latencyMs: 40,
          observedAt: T1,
        }),
        egressChangedProbe('src-a', 1, 'node-1-1', { observedAt: T1 }),
        restrictedProbe('src-a', 1, 'node-1-2', { observedAt: T1 }),
        protocolIncompatibleProbe('src-a', 1, 'node-1-3'),
      ],
    });
    assert.deepEqual(recorded, { probeCount: 4, candidateCount: 1 });

    const probes = storage.tasks.getProbeRecords('task-1');
    assert.equal(probes.length, 4);
    assert.deepEqual(
      probes.map((probe) => probe.nodeKey),
      ['node-1-0', 'node-1-1', 'node-1-2', 'node-1-3'],
    );
    const probe0 = probes[0];
    assert.equal(probe0?.web?.kind, 'accessible');
    assert.deepEqual(probe0?.egress, {
      state: 'observed',
      beforeIp: '192.0.2.10',
      afterIp: '192.0.2.10',
      regionCode: 'jp',
    });
    assert.deepEqual(probe0?.latency, { state: 'measured', ms: 40 });
    assert.deepEqual(probe0?.eligibility, { state: 'eligible' });
    assert.equal(probe0?.nonSelectedReason, null);
    assert.equal(probes[1]?.eligibility.state, 'unconfirmed');
    assert.equal(
      probes[1]?.eligibility.state === 'unconfirmed' ? probes[1]?.eligibility.reason : null,
      'egress_changed',
    );
    assert.equal(probes[2]?.web?.kind, 'restricted');
    assert.equal(probes[2]?.nonSelectedReason, 'web_restricted');
    assert.equal(probes[3]?.web, null);
    assert.deepEqual(probes[3]?.eligibility, {
      state: 'ineligible',
      reason: 'protocol_incompatible',
    });
    assert.equal(probes[3]?.nonSelectedReason, 'protocol_incompatible');

    const candidates = storage.tasks.getTaskCandidates('task-1');
    assert.deepEqual(candidates, [
      {
        taskId: 'task-1',
        node: { sourceId: 'src-a', nodeKey: 'node-1-0', listVersion: 1 },
        name: '节点一',
        egressIp: '192.0.2.10',
        regionCode: 'jp',
        latencyMs: 40,
        confirmedAt: T1,
      },
    ]);

    // 重复节点、未知节点、与任务类型不一致的观测均整批拒收。
    expectStorageError(
      () =>
        storage.tasks.recordProbeResults({
          taskId: 'task-1',
          sourceId: 'src-a',
          listVersion: 1,
          records: [eligibleProbe('src-a', 1, 'node-1-0')],
        }),
      'ALREADY_EXISTS',
    );
    expectStorageError(
      () =>
        storage.tasks.recordProbeResults({
          taskId: 'task-1',
          sourceId: 'src-a',
          listVersion: 1,
          records: [eligibleProbe('src-a', 1, 'node-not-in-list')],
        }),
      'VALIDATION_ERROR',
    );
    const badEligibility = eligibleProbe('src-a', 1, 'node-1-1');
    assert.notEqual(badEligibility.assessment, null);
    badEligibility.assessment.egress = {
      state: 'observed',
      beforeIp: '198.51.100.1',
      afterIp: '198.51.100.2',
      regionCode: 'us',
    };
    expectStorageError(
      () =>
        storage.tasks.recordProbeResults({
          taskId: 'task-1',
          sourceId: 'src-a',
          listVersion: 1,
          records: [badEligibility],
        }),
      'VALIDATION_ERROR',
    );
    expectStorageError(
      () =>
        storage.tasks.recordProbeResults({
          taskId: 'task-1',
          sourceId: 'src-a',
          listVersion: 2,
          records: [eligibleProbe('src-a', 2, 'node-2-0')],
        }),
      'VERSION_CONFLICT',
    );
    assert.equal(storage.tasks.getProbeRecords('task-1').length, 4);

    const finished = storage.tasks.finishTask({
      taskId: 'task-1',
      finishedAt: T2,
      endReason: 'normal',
    });
    assert.equal(finished.status, 'completed');
    assert.equal(finished.endReason, 'normal');
    assert.equal(finished.finishedAt, T2);
    expectStorageError(
      () =>
        storage.tasks.recordProbeResults({
          taskId: 'task-1',
          sourceId: 'src-a',
          listVersion: 1,
          records: [protocolIncompatibleProbe('src-a', 1, 'node-1-1')],
        }),
      'TASK_CLOSED',
    );

    // 清单替换后，旧版本任务的结果不能写回。
    storage.tasks.startTask({ taskId: 'task-2', startedAt: T2 });
    storage.sources.replaceSourceList({
      sourceId: 'src-a',
      expectedListVersion: 1,
      fetchedAt: T3,
      storedAt: T3,
      nodes: sampleNodes(2, 2),
    });
    expectStorageError(
      () =>
        storage.tasks.recordProbeResults({
          taskId: 'task-2',
          sourceId: 'src-a',
          listVersion: 1,
          records: [eligibleProbe('src-a', 1, 'node-1-0')],
        }),
      'VERSION_CONFLICT',
    );
    storage.tasks.finishTask({ taskId: 'task-2', finishedAt: T3, endReason: 'timeout' });

    // 停用来源后拒收结果，重新启用后可写；旧任务候选仍保留。
    storage.tasks.createTask(
      makeDetectionTask({
        id: 'task-3',
        sourceId: 'src-a',
        listVersion: 2,
        requestedAt: T4,
        trigger: 'scheduled_full',
      }),
    );
    storage.tasks.startTask({ taskId: 'task-3', startedAt: T4 });
    storage.sources.setSourceEnabled({ sourceId: 'src-a', enabled: false, updatedAt: T4 });
    expectStorageError(
      () =>
        storage.tasks.recordProbeResults({
          taskId: 'task-3',
          sourceId: 'src-a',
          listVersion: 2,
          records: [eligibleProbe('src-a', 2, 'node-2-0')],
        }),
      'STATE_CONFLICT',
    );
    storage.sources.setSourceEnabled({ sourceId: 'src-a', enabled: true, updatedAt: T4 });
    storage.tasks.recordProbeResults({
      taskId: 'task-3',
      sourceId: 'src-a',
      listVersion: 2,
      recordedAt: T4,
      records: [
        eligibleProbe('src-a', 2, 'node-2-0', {
          nodeName: '新节点零',
          regionCode: 'us',
          egressIp: '203.0.113.5',
          latencyMs: 80,
          observedAt: T4,
        }),
      ],
    });
    assert.equal(storage.tasks.getTaskCandidates('task-3').length, 1);
    assert.equal(storage.tasks.getTaskCandidates('task-1').length, 1);
    storage.tasks.finishTask({ taskId: 'task-3', finishedAt: T4, endReason: 'normal' });

    // 探测写入中途数据库失败：整批回滚，不留下部分记录或候选。
    storage.tasks.createTask(
      makeDetectionTask({
        id: 'task-4',
        sourceId: 'src-a',
        listVersion: 2,
        requestedAt: T5,
        trigger: 'manual_full',
      }),
    );
    storage.tasks.startTask({ taskId: 'task-4', startedAt: T5 });
    withRawDb(dataDir, (db) => {
      db.exec(`
        CREATE TRIGGER fail_probe_second
        BEFORE INSERT ON probe_records
        WHEN NEW.node_key = 'node-2-1'
        BEGIN
          SELECT RAISE(ABORT, '模拟磁盘写满');
        END;
      `);
    });
    try {
      expectStorageError(
        () =>
          storage.tasks.recordProbeResults({
            taskId: 'task-4',
            sourceId: 'src-a',
            listVersion: 2,
            recordedAt: T5,
            records: [
              eligibleProbe('src-a', 2, 'node-2-0', { regionCode: 'jp', observedAt: T5 }),
              eligibleProbe('src-a', 2, 'node-2-1', { regionCode: 'us', observedAt: T5 }),
            ],
          }),
        'STORAGE_WRITE_FAILED',
      );
    } finally {
      withRawDb(dataDir, (db) => {
        db.exec('DROP TRIGGER fail_probe_second');
      });
    }
    assert.equal(storage.tasks.getProbeRecords('task-4').length, 0);
    assert.equal(storage.tasks.getTaskCandidates('task-4').length, 0);
    const retry = storage.tasks.recordProbeResults({
      taskId: 'task-4',
      sourceId: 'src-a',
      listVersion: 2,
      recordedAt: T5,
      records: [
        eligibleProbe('src-a', 2, 'node-2-0', { regionCode: 'jp', observedAt: T5 }),
        eligibleProbe('src-a', 2, 'node-2-1', { regionCode: 'us', observedAt: T5 }),
      ],
    });
    assert.deepEqual(retry, { probeCount: 2, candidateCount: 2 });
    storage.tasks.finishTask({ taskId: 'task-4', finishedAt: T5, endReason: 'normal' });

    storage.tasks.createTask(
      makeDetectionTask({
        id: 'task-5',
        sourceId: 'src-a',
        listVersion: 2,
        requestedAt: T6,
        trigger: 'scheduled_full',
      }),
    );

    // 重启后任务、探测记录与候选恢复。
    storage.close();
    storage = openStorage(dataDir);
    assert.equal(storage.tasks.listTasks().length, 5);
    assert.deepEqual(storage.tasks.listUnfinishedTasks().map((task) => task.id), ['task-5']);
    assert.equal(storage.tasks.getProbeRecords('task-1').length, 4);
    assert.equal(storage.tasks.getTaskCandidates('task-1').length, 1);
    assert.equal(storage.tasks.getTaskCandidates('task-3')[0]?.regionCode, 'us');
    assert.equal(storage.tasks.getProbeRecords('task-4').length, 2);
  } finally {
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('发布批次、回退决定、暂停分发与 CAS 防旧任务覆盖', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-storage-publish-'));
  const dataDir = path.join(root, 'data');
  let storage = openStorage(dataDir);
  try {
    const initial = storage.publishing.getDistribution();
    assert.equal(initial.generation, 0);
    assert.deepEqual(initial.status, {
      state: 'unpublished',
      activeBatch: null,
      publishedAt: null,
      suspension: null,
      runningTaskId: null,
    });

    const batch1 = makeBatch({
      id: 'batch-1',
      generatedAt: T0,
      publishedAt: T0,
      regions: [
        {
          regionCode: 'jp',
          nodes: [makePublishedNode('src-a', 1, 'node-1-0', { confirmedAt: T0 })],
        },
      ],
    });
    const committed1 = storage.publishing.commitPublishBatch({
      expectedGeneration: 0,
      batch: batch1,
      updatedAt: T0,
    });
    assert.equal(committed1.generation, 1);
    assert.equal(committed1.status.state, 'published');
    assert.equal(committed1.status.publishedAt, T0);
    assert.deepEqual(committed1.status.activeBatch, batch1);
    assert.deepEqual(storage.publishing.getPublishBatch('batch-1'), batch1);
    assert.equal(storage.publishing.listPublishBatches().length, 1);

    // 相同期望版本的旧任务被拒，不落盘批次也不改变状态。
    expectStorageError(
      () =>
        storage.publishing.commitPublishBatch({
          expectedGeneration: 0,
          batch: makeBatch({ id: 'batch-stale', generatedAt: T1, publishedAt: T1 }),
        }),
      'VERSION_CONFLICT',
    );
    assert.equal(storage.publishing.getPublishBatch('batch-stale'), null);
    assert.equal(storage.publishing.getDistribution().generation, 1);

    // 沿用旧版：批次 publishedAt 为 null，分发状态保留原发布时间。
    const carriedBatch = makeBatch({
      id: 'batch-carry',
      decision: 'all_unknown',
      generatedAt: T4,
      regions: [
        {
          regionCode: 'jp',
          nodes: [
            makePublishedNode('src-a', 1, 'node-1-0', {
              origin: 'carried_over',
              confirmedAt: T0,
            }),
          ],
        },
      ],
      carryOver: {
        count: 1,
        sourceIds: ['src-a'],
        earliestConfirmedAt: T0,
        reasons: ['all_unknown'],
      },
    });
    const committedCarry = storage.publishing.commitPublishBatch({
      expectedGeneration: 1,
      batch: carriedBatch,
      updatedAt: T4,
    });
    assert.equal(committedCarry.generation, 2);
    assert.equal(committedCarry.status.state, 'carried_over');
    assert.equal(committedCarry.status.publishedAt, T0);
    assert.deepEqual(committedCarry.status.activeBatch, carriedBatch);

    // 全部明确落选：发布空结果并更新时间。
    const emptyBatch = makeBatch({
      id: 'batch-empty',
      decision: 'all_rejected',
      generatedAt: T5,
      publishedAt: T5,
      regions: [],
      stats: { checkedCount: 3, webAccessibleCount: 0, webRestrictedCount: 3, webUnknownCount: 0 },
    });
    const committedEmpty = storage.publishing.commitPublishBatch({
      expectedGeneration: 2,
      batch: emptyBatch,
      updatedAt: T5,
    });
    assert.equal(committedEmpty.generation, 3);
    assert.equal(committedEmpty.status.state, 'published_empty');
    assert.equal(committedEmpty.status.publishedAt, T5);
    assert.deepEqual(committedEmpty.status.activeBatch, emptyBatch);

    // 批次结构校验。
    expectStorageError(
      () =>
        storage.publishing.commitPublishBatch({
          expectedGeneration: 3,
          batch: makeBatch({ id: 'bad-published-at', publishedAt: null }),
        }),
      'VALIDATION_ERROR',
    );
    expectStorageError(
      () =>
        storage.publishing.commitPublishBatch({
          expectedGeneration: 3,
          batch: makeBatch({ id: 'bad-carry-time', decision: 'all_unknown', publishedAt: T0 }),
        }),
      'VALIDATION_ERROR',
    );
    expectStorageError(
      () =>
        storage.publishing.commitPublishBatch({
          expectedGeneration: 3,
          batch: makeBatch({ id: 'bad-stats', stats: { rankedNodeCount: 99 } }),
        }),
      'VALIDATION_ERROR',
    );
    expectStorageError(
      () =>
        storage.publishing.commitPublishBatch({
          expectedGeneration: 3,
          batch: makeBatch({
            id: 'bad-region',
            regions: [
              {
                regionCode: 'JP',
                nodes: [makePublishedNode('src-a', 1, 'node-1-0', { regionCode: 'JP' })],
              },
            ],
          }),
        }),
      'VALIDATION_ERROR',
    );
    expectStorageError(
      () =>
        storage.publishing.commitPublishBatch({
          expectedGeneration: 3,
          batch: makeBatch({
            id: 'bad-carry',
            decision: 'all_unknown',
            carryOver: {
              count: 1,
              sourceIds: ['src-a'],
              earliestConfirmedAt: T0,
              reasons: ['bad_reason' as never],
            },
          }),
        }),
      'VALIDATION_ERROR',
    );

    // 暂停分发持久化，旧版本写入被拒；发布不会自动解除暂停。
    const suspension = {
      scope: { kind: 'sources' as const, sourceIds: ['src-a'] },
      reason: 'revocation_unverified' as const,
      message: '写入中断，无法确认失效项已撤下，已暂停受影响分发。',
      since: T6,
    };
    const suspended = storage.publishing.updateSuspension({
      expectedGeneration: 3,
      suspension,
      updatedAt: T6,
    });
    assert.equal(suspended.generation, 4);
    assert.equal(suspended.status.state, 'suspended');
    assert.deepEqual(suspended.status.suspension, suspension);
    assert.equal(suspended.status.publishedAt, T5);

    expectStorageError(
      () =>
        storage.publishing.updateSuspension({
          expectedGeneration: 3,
          suspension: null,
        }),
      'VERSION_CONFLICT',
    );
    expectStorageError(
      () =>
        storage.publishing.updateSuspension({
          expectedGeneration: 4,
          suspension: {
            scope: { kind: 'all' },
            reason: 'bad_reason' as never,
            message: 'x',
            since: T6,
          },
        }),
      'VALIDATION_ERROR',
    );

    const batch4 = makeBatch({
      id: 'batch-4',
      taskId: 'task-1',
      generatedAt: T7,
      publishedAt: T7,
      regions: [
        {
          regionCode: 'us',
          nodes: [
            makePublishedNode('src-a', 2, 'node-2-0', {
              regionCode: 'us',
              egressIp: '203.0.113.5',
              latencyMs: 80,
              confirmedAt: T7,
            }),
          ],
        },
      ],
    });
    const committed4 = storage.publishing.commitPublishBatch({
      expectedGeneration: 4,
      batch: batch4,
      updatedAt: T7,
    });
    assert.equal(committed4.generation, 5);
    assert.equal(committed4.status.state, 'suspended');
    assert.deepEqual(committed4.status.suspension, suspension);
    assert.equal(committed4.status.publishedAt, T7);
    assert.deepEqual(committed4.status.activeBatch, batch4);

    const resumed = storage.publishing.updateSuspension({
      expectedGeneration: 5,
      suspension: null,
      updatedAt: T7,
    });
    assert.equal(resumed.generation, 6);
    assert.equal(resumed.status.state, 'published');
    assert.equal(resumed.status.suspension, null);

    // 运行中任务标记与发布结束时自动清除。
    const running = storage.publishing.setRunningTask({
      taskId: 'task-1',
      expectedGeneration: 6,
      updatedAt: T7,
    });
    assert.equal(running.generation, 7);
    assert.equal(running.status.runningTaskId, 'task-1');
    expectStorageError(
      () =>
        storage.publishing.setRunningTask({
          taskId: null,
          expectedGeneration: 6,
        }),
      'VERSION_CONFLICT',
    );
    const batch5 = makeBatch({
      id: 'batch-5',
      taskId: 'task-1',
      generatedAt: T8,
      publishedAt: T8,
    });
    const committed5 = storage.publishing.commitPublishBatch({
      expectedGeneration: 7,
      batch: batch5,
      updatedAt: T8,
    });
    assert.equal(committed5.generation, 8);
    assert.equal(committed5.status.runningTaskId, null);

    // 写入失败时批次插入与状态更新整体回滚。
    const beforeFailure = storage.publishing.getDistribution();
    const batchesBeforeFailure = storage.publishing.listPublishBatches().length;
    withRawDb(dataDir, (db) => {
      db.exec(`
        CREATE TRIGGER fail_distribution_update
        BEFORE UPDATE ON distribution_state
        BEGIN
          SELECT RAISE(ABORT, '模拟磁盘写满');
        END;
      `);
    });
    try {
      expectStorageError(
        () =>
          storage.publishing.commitPublishBatch({
            expectedGeneration: 8,
            batch: makeBatch({ id: 'batch-fail', generatedAt: T8, publishedAt: T8 }),
          }),
        'STORAGE_WRITE_FAILED',
      );
    } finally {
      withRawDb(dataDir, (db) => {
        db.exec('DROP TRIGGER fail_distribution_update');
      });
    }
    assert.deepEqual(storage.publishing.getDistribution(), beforeFailure);
    assert.equal(storage.publishing.getPublishBatch('batch-fail'), null);
    assert.equal(storage.publishing.listPublishBatches().length, batchesBeforeFailure);

    // 重启后发布版本、发布时间、暂停信息与运行任务恢复。
    const suspensionAgain = storage.publishing.updateSuspension({
      expectedGeneration: 8,
      suspension: {
        scope: { kind: 'all' },
        reason: 'state_unverified',
        message: '状态待核对，已暂停分发。',
        since: T8,
      },
      updatedAt: T8,
    });
    assert.equal(suspensionAgain.generation, 9);
    storage.publishing.setRunningTask({
      taskId: 'task-2',
      expectedGeneration: 9,
      updatedAt: T8,
    });
    storage.close();
    storage = openStorage(dataDir);
    const restored = storage.publishing.getDistribution();
    assert.equal(restored.generation, 10);
    assert.equal(restored.status.state, 'suspended');
    assert.equal(restored.status.runningTaskId, 'task-2');
    assert.equal(restored.status.activeBatch?.id, 'batch-5');
    assert.equal(restored.status.suspension?.reason, 'state_unverified');
    const allBatches = storage.publishing.listPublishBatches();
    assert.deepEqual(
      allBatches.map((batch) => batch.id),
      ['batch-5', 'batch-4', 'batch-empty', 'batch-carry', 'batch-1'],
    );
    assert.deepEqual(
      storage.publishing.listPublishBatches({ limit: 2 }).map((batch) => batch.id),
      ['batch-5', 'batch-4'],
    );
    assert.equal(storage.publishing.getPublishBatch('missing-batch'), null);
  } finally {
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('短事务接口、保存点、异步回调拒绝与网络探测期间无写锁', async () => {
  const temp = createTempStorage();
  try {
    const { storage, dataDir } = temp;
    storage.sources.createSource({
      id: 'src-tx',
      name: '事务测试',
      url: 'https://tx.example.com/sub',
      createdAt: T0,
    });
    storage.sources.replaceSourceList({
      sourceId: 'src-tx',
      expectedListVersion: 0,
      fetchedAt: T0,
      storedAt: T0,
      nodes: sampleNodes(1, 2),
    });
    const template = storage.templates.createTemplateVersion({
      id: 'tpl-tx',
      client: 'clash',
      filename: 'base.yaml',
      content: 'proxies: []\n',
      createdAt: T0,
    });

    // 跨实体事务抛出后全部回滚（含模板文件清理）。
    expectStorageError(
      () =>
        storage.transaction((tx) => {
          tx.templates.createTemplateVersion({
            id: 'tpl-rollback',
            client: 'qx',
            filename: 'rollback.conf',
            content: 'rollback-secret\n',
            createdAt: T1,
          });
          tx.configs.createConfigSubscription({
            id: 'cfg-rollback',
            name: '回滚配置',
            client: 'clash',
            templateVersionId: template.id,
            replacements: { provider: 'main' },
            regionLimit: 5,
            shortId: 'K7M2QX',
            createdAt: T1,
          });
          tx.links.issueIssuedLink({
            id: 'link-rollback',
            kind: 'config_provider',
            client: 'clash',
            token: 'rollback-token-1234567890',
            shortId: 'Q3W4E5',
            regionLimit: 5,
            configSubscriptionId: 'cfg-rollback',
            createdAt: T1,
          });
          tx.idempotency.saveIdempotencyRecord({
            requestId: 'req-rollback',
            method: 'POST',
            path: '/api/config-subscriptions',
            requestHash: 'hash-1',
            responseStatus: 201,
            response: { id: 'cfg-rollback' },
            resourceType: 'config_subscription',
            resourceId: 'cfg-rollback',
            createdAt: T1,
          });
          tx.preferences.setHomeRegionLimit({ regionLimit: 7, updatedAt: T1 });
          throw new Error('模拟事务中断');
        }),
      'STORAGE_WRITE_FAILED',
    );
    assert.equal(storage.templates.getTemplateVersion('tpl-rollback'), null);
    assert.equal(
      createNodeStorageFs().listFilesRecursive(path.join(dataDir, 'templates')).length,
      1,
    );
    assert.equal(storage.configs.getConfigSubscription('cfg-rollback'), null);
    assert.equal(storage.links.listIssuedLinks({ includeRevoked: true }).length, 0);
    assert.equal(
      storage.idempotency.getIdempotencyRecord({
        requestId: 'req-rollback',
        method: 'POST',
        path: '/api/config-subscriptions',
      }),
      null,
    );
    assert.deepEqual(storage.preferences.getHomePreferences(), {
      regionLimit: 5,
      updatedAt: null,
    });

    // 内层保存点回滚不影响外层事务提交。
    storage.transaction((tx) => {
      tx.preferences.setHomeRegionLimit({ regionLimit: 7, updatedAt: T2 });
      try {
        tx.transaction((inner) => {
          inner.preferences.setHomeRegionLimit({ regionLimit: 9, updatedAt: T2 });
          throw new Error('内层失败');
        });
      } catch (error) {
        assert.equal(error instanceof Error, true);
        assert.equal((error as { code?: string }).code, 'STORAGE_WRITE_FAILED');
      }
    });
    assert.deepEqual(storage.preferences.getHomePreferences(), {
      regionLimit: 7,
      updatedAt: T2,
    });

    // 异步事务回调被拒绝，避免网络探测期间持有写锁。
    expectStorageError(() => storage.transaction(() => Promise.resolve(1)), 'STATE_CONFLICT');
    expectStorageError(() => storage.read(() => Promise.resolve(1)), 'STATE_CONFLICT');

    // 模拟探测等待：任务保持运行状态但未持有写锁，另一连接可正常写入。
    storage.tasks.createTask(
      makeDetectionTask({
        id: 'task-probe-lock',
        sourceId: 'src-tx',
        listVersion: 1,
        requestedAt: T2,
      }),
    );
    storage.tasks.startTask({ taskId: 'task-probe-lock', startedAt: T2 });
    const second = openStorage(dataDir);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      second.preferences.setHomeRegionLimit({ regionLimit: 10, updatedAt: T3 });
      second.sources.updateSourceName({ sourceId: 'src-tx', name: '探测期间更新', updatedAt: T3 });
      withRawDb(dataDir, (db) => {
        db.exec('BEGIN IMMEDIATE');
        db.exec('COMMIT');
      });
    } finally {
      second.close();
    }
    const recorded = storage.tasks.recordProbeResults({
      taskId: 'task-probe-lock',
      sourceId: 'src-tx',
      listVersion: 1,
      recordedAt: T3,
      records: [eligibleProbe('src-tx', 1, 'node-1-0', { observedAt: T3 })],
    });
    assert.deepEqual(recorded, { probeCount: 1, candidateCount: 1 });
    assert.equal(storage.preferences.getHomePreferences().regionLimit, 10);
    assert.equal(storage.sources.getSource('src-tx')?.name, '探测期间更新');
  } finally {
    temp.dispose();
  }
});

test('凭据不进入日志与错误消息，原始连接字段完整保留', () => {
  const temp = createTempStorage();
  const secrets = [
    'URL-SECRET-PASSWORD-1',
    'URL-SECRET-TOKEN-2',
    'NODE-CRED-SECRET-3',
    'TEMPLATE-CRED-SECRET-4',
    'SESSION-SECRET-HASH-5',
    'PASSWORD-HASH-SECRET-6',
    'LINK-TOKEN-SECRET-7',
    'IDEMPOTENCY-SECRET-8',
  ];
  const captured: string[] = [];
  const saved = {
    log: console.log,
    error: console.error,
    warn: console.warn,
    info: console.info,
  };
  const capture = (...args: unknown[]): void => {
    captured.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  };
  console.log = capture;
  console.error = capture;
  console.warn = capture;
  console.info = capture;
  try {
    const { storage } = temp;
    const secretUrl = `https://alice:${secrets[0]}@sub.example.test/feed?token=${secrets[1]}`;
    storage.sources.createSource({
      id: 'src-secret',
      name: '凭据测试',
      url: secretUrl,
      createdAt: T0,
    });
    const node: RawNode = {
      nodeKey: 'secret-node',
      name: '机密节点',
      protocol: 'trojan',
      server: 'original-domain.example.com',
      port: 8443,
      connection: {
        name: '机密节点',
        type: 'trojan',
        server: 'original-domain.example.com',
        port: 8443,
        password: secrets[2],
        sni: 'sni.example.com',
        'client-fingerprint': 'chrome',
        udp: true,
      },
    };
    storage.sources.replaceSourceList({
      sourceId: 'src-secret',
      expectedListVersion: 0,
      fetchedAt: T2,
      storedAt: T2,
      nodes: [node],
    });
    const storedList = storage.sources.getSourceList('src-secret');
    assert.equal(storedList?.nodes[0]?.server, 'original-domain.example.com');
    assert.equal(storedList?.nodes[0]?.port, 8443);
    assert.deepEqual(storedList?.nodes[0]?.connection, node.connection);

    const template = storage.templates.createTemplateVersion({
      id: 'tpl-secret',
      client: 'clash',
      filename: 'secret.yaml',
      content: `proxies:\n  - password: ${secrets[3]}\n`,
      createdAt: T2,
    });
    storage.configs.createConfigSubscription({
      id: 'cfg-secret',
      name: '凭据配置',
      client: 'clash',
      templateVersionId: template.id,
      replacements: { provider: 'main' },
      regionLimit: 5,
      shortId: 'K7M2QX',
      createdAt: T2,
    });
    storage.links.issueIssuedLink({
      id: 'link-secret',
      kind: 'config_provider',
      client: 'clash',
      token: secrets[6],
      shortId: 'Q3W4E5',
      regionLimit: 5,
      configSubscriptionId: 'cfg-secret',
      createdAt: T2,
    });
    storage.auth.createAdminSession({
      id: 'session-secret',
      tokenHash: secrets[4],
      createdAt: T2,
      expiresAt: T5,
    });
    storage.auth.setAdminCredential({
      passwordHash: `$argon2id$v=19$m=65536,t=3,p=4$${secrets[5]}`,
      updatedAt: T2,
    });
    storage.idempotency.saveIdempotencyRecord({
      requestId: 'req-secret',
      method: 'POST',
      path: '/api/config-subscriptions',
      requestHash: 'hash-secret',
      responseStatus: 201,
      response: { note: secrets[7] },
      createdAt: T2,
    });

    // 校验失败与数据库失败的错误消息同样不包含凭据。
    const validationError = expectStorageError(
      () =>
        storage.sources.createSource({
          id: 'src-secret-2',
          name: '   ',
          url: secretUrl,
          createdAt: T2,
        }),
      'VALIDATION_ERROR',
    );
    const dbError = (() => {
      withRawDb(temp.dataDir, (db) => {
        db.exec(`
          CREATE TRIGGER fail_secret_update
          BEFORE UPDATE ON sources
          BEGIN
            SELECT RAISE(ABORT, '模拟失败');
          END;
        `);
      });
      try {
        return expectStorageError(
          () =>
            storage.sources.replaceSourceList({
              sourceId: 'src-secret',
              expectedListVersion: 1,
              newUrl: secretUrl,
              fetchedAt: T3,
              nodes: [node],
            }),
          'STORAGE_WRITE_FAILED',
        );
      } finally {
        withRawDb(temp.dataDir, (db) => {
          db.exec('DROP TRIGGER fail_secret_update');
        });
      }
    })();

    const allOutput = `${captured.join('\n')}\n${validationError.message}\n${dbError.message}`;
    for (const secret of secrets) {
      assert.equal(allOutput.includes(secret), false, `日志或错误泄露了 ${secret}`);
    }
    assert.equal(storage.sources.getSourceList('src-secret')?.nodes[0]?.server, 'original-domain.example.com');
  } finally {
    console.log = saved.log;
    console.error = saved.error;
    console.warn = saved.warn;
    console.info = saved.info;
    temp.dispose();
  }
});
