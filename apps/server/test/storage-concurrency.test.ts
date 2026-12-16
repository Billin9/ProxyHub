import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createNodeStorageFs, openStorage } from '../src/storage/index.ts';
import {
  T0,
  T2,
  T4,
  createTempStorage,
  expectStorageError,
  makeBatch,
  makePublishedNode,
  sampleNodes,
} from './storage-test-helpers.ts';

interface WorkerResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runWorker(
  code: string,
  env: Record<string, string>,
  timeoutMs = 20000,
): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', code], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`子进程超时：${stderr || stdout}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (codeValue) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: codeValue ?? -1, stdout, stderr });
    });
  });
}

const SOURCE_WRITER_CODE = `
const { openStorage } = await import(process.env.STORAGE_MODULE_URL);
const storage = openStorage(process.env.DATA_DIR);
const workerId = process.env.WORKER_ID;
const iterations = Number(process.env.ITERATIONS);
let successes = 0;
let attempts = 0;
try {
  while (successes < iterations) {
    attempts += 1;
    if (attempts > 1000) throw new Error('源码写入重试次数过多');
    const source = storage.sources.getSource('src-conc');
    const targetVersion = source.listVersion + 1;
    const nodeKey = 'v' + targetVersion + '-w' + workerId + '-' + successes;
    try {
      storage.sources.replaceSourceList({
        sourceId: 'src-conc',
        expectedListVersion: source.listVersion,
        fetchedAt: new Date().toISOString(),
        nodes: [{
          nodeKey,
          name: '节点 ' + nodeKey,
          protocol: 'ss',
          server: nodeKey + '.example.com',
          port: 443,
          connection: {
            server: nodeKey + '.example.com',
            port: 443,
            password: 'connection-secret-password',
          },
        }],
      });
      successes += 1;
    } catch (error) {
      if (error && error.code === 'VERSION_CONFLICT') continue;
      throw error;
    }
  }
  console.log(JSON.stringify({ workerId, successes, attempts }));
} finally {
  storage.close();
}
`;

const PUBLISH_WRITER_CODE = `
const { openStorage } = await import(process.env.STORAGE_MODULE_URL);
const storage = openStorage(process.env.DATA_DIR);
const workerId = process.env.WORKER_ID;
const iterations = Number(process.env.ITERATIONS);
let successes = 0;
let attempts = 0;
try {
  while (successes < iterations) {
    attempts += 1;
    if (attempts > 1000) throw new Error('发布重试次数过多');
    const snapshot = storage.publishing.getDistribution();
    const now = new Date().toISOString();
    const batchId = 'batch-w' + workerId + '-' + successes;
    try {
      storage.publishing.commitPublishBatch({
        expectedGeneration: snapshot.generation,
        updatedAt: now,
        batch: {
          id: batchId,
          taskId: 'task-w' + workerId + '-' + successes,
          scope: { kind: 'full' },
          decision: 'published_new',
          generatedAt: now,
          publishedAt: now,
          stats: {
            checkedCount: 1,
            webAccessibleCount: 1,
            webRestrictedCount: 0,
            webUnknownCount: 0,
            rankedNodeCount: 1,
            regionCount: 1,
          },
          regions: [{
            regionCode: 'jp',
            nodes: [{
              node: { sourceId: 'src-conc', nodeKey: 'candidate-1', listVersion: 1 },
              name: '候选节点',
              egressIp: '192.0.2.20',
              regionCode: 'jp',
              latencyMs: 42,
              origin: 'current_round',
              confirmedAt: now,
            }],
          }],
          carryOver: null,
        },
      });
      successes += 1;
    } catch (error) {
      if (error && error.code === 'VERSION_CONFLICT') continue;
      throw error;
    }
  }
  console.log(JSON.stringify({ workerId, successes, attempts }));
} finally {
  storage.close();
}
`;

const READER_CODE = `
import { existsSync } from 'node:fs';
const { openStorage } = await import(process.env.STORAGE_MODULE_URL);
const storage = openStorage(process.env.DATA_DIR);
const stopFile = process.env.STOP_FILE;
let reads = 0;
let listReads = 0;
let distReads = 0;
let maxListVersion = 0;
let maxGeneration = 0;
try {
  for (;;) {
    reads += 1;
    const list = storage.sources.getSourceList('src-conc');
    if (list) {
      listReads += 1;
      if (list.nodes.length === 0 || list.nodes.length !== list.nodeCount) {
        throw new Error('读到不完整节点清单');
      }
      if (!list.nodes.every((node) => node.nodeKey.startsWith('v' + list.listVersion + '-'))) {
        throw new Error('读到版本混合的节点清单');
      }
      if (list.listVersion > maxListVersion) maxListVersion = list.listVersion;
    }

    const snapshot = storage.publishing.getDistribution();
    distReads += 1;
    if (snapshot.generation > maxGeneration) maxGeneration = snapshot.generation;
    const batch = snapshot.status.activeBatch;
    if (batch) {
      const nodeCount = batch.regions.reduce((total, region) => total + region.nodes.length, 0);
      if (batch.stats.rankedNodeCount !== nodeCount || batch.stats.regionCount !== batch.regions.length) {
        throw new Error('读到不完整发布批次');
      }
      if (!batch.id.startsWith('batch-w') || batch.publishedAt === null) {
        throw new Error('读到不一致发布批次');
      }
    }

    if (existsSync(stopFile) && reads >= 10) break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  console.log(JSON.stringify({ reads, listReads, distReads, maxListVersion, maxGeneration }));
} finally {
  storage.close();
}
`;

test('多进程并发写清单与发布：读者只见完整版本，旧任务不能覆盖新状态', async () => {
  const temp = createTempStorage();
  try {
    const { storage, dataDir, root } = temp;
    storage.sources.createSource({
      id: 'src-conc',
      name: '并发来源',
      url: 'https://conc.example.com/sub',
      createdAt: T0,
    });
    const moduleUrl = pathToFileURL(
      path.resolve(import.meta.dirname, '..', 'src', 'storage', 'index.ts'),
    ).href;
    const baseEnv = { STORAGE_MODULE_URL: moduleUrl, DATA_DIR: dataDir };
    const stopFile = path.join(root, 'reader-stop');

    const readerPromise = runWorker(READER_CODE, { ...baseEnv, STOP_FILE: stopFile });
    const writerResults = await Promise.all([
      runWorker(SOURCE_WRITER_CODE, { ...baseEnv, WORKER_ID: 'a', ITERATIONS: '6' }),
      runWorker(SOURCE_WRITER_CODE, { ...baseEnv, WORKER_ID: 'b', ITERATIONS: '6' }),
      runWorker(PUBLISH_WRITER_CODE, { ...baseEnv, WORKER_ID: 'a', ITERATIONS: '5' }),
      runWorker(PUBLISH_WRITER_CODE, { ...baseEnv, WORKER_ID: 'b', ITERATIONS: '5' }),
    ]);
    const expectedSuccesses = [6, 6, 5, 5];
    for (let index = 0; index < writerResults.length; index += 1) {
      const result = writerResults[index];
      assert.notEqual(result, undefined);
      assert.equal(
        result?.code,
        0,
        `写入子进程失败：stdout=${result?.stdout} stderr=${result?.stderr}`,
      );
      const parsed = JSON.parse(result?.stdout.trim().split('\n').pop() ?? '{}') as {
        successes?: number;
      };
      assert.equal(parsed.successes, expectedSuccesses[index]);
    }

    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    writeFileSync(stopFile, 'stop');
    const readerResult = await readerPromise;
    assert.equal(
      readerResult.code,
      0,
      `读取子进程失败：stdout=${readerResult.stdout} stderr=${readerResult.stderr}`,
    );
    const readerStats = JSON.parse(readerResult.stdout.trim()) as {
      reads: number;
      listReads: number;
      distReads: number;
      maxListVersion: number;
      maxGeneration: number;
    };
    assert.equal(readerStats.distReads >= 10, true);
    assert.equal(readerStats.listReads >= 1, true);
    assert.equal(readerStats.maxListVersion, 12);
    assert.equal(readerStats.maxGeneration, 10);

    // 最终状态：12 次清单替换、10 次发布全部成功且只保留当前清单文件。
    const finalSource = storage.sources.getSource('src-conc');
    assert.equal(finalSource?.listVersion, 12);
    const finalList = storage.sources.getSourceList('src-conc');
    assert.equal(finalList?.listVersion, 12);
    assert.equal(finalList?.nodes.length, 1);
    assert.equal(finalList?.nodes[0]?.nodeKey.startsWith('v12-'), true);
    assert.equal(
      createNodeStorageFs().listFilesRecursive(path.join(dataDir, 'sources', 'src-conc')).length,
      1,
    );

    const finalDistribution = storage.publishing.getDistribution();
    assert.equal(finalDistribution.generation, 10);
    assert.equal(finalDistribution.status.state, 'published');
    assert.equal(finalDistribution.status.activeBatch?.id.startsWith('batch-w'), true);
    assert.equal(storage.publishing.listPublishBatches().length, 10);

    // 旧任务（旧清单版本/旧分发版本）不能覆盖新状态。
    expectStorageError(
      () =>
        storage.sources.replaceSourceList({
          sourceId: 'src-conc',
          expectedListVersion: 1,
          fetchedAt: T4,
          nodes: sampleNodes(99, 1),
        }),
      'VERSION_CONFLICT',
    );
    expectStorageError(
      () =>
        storage.publishing.commitPublishBatch({
          expectedGeneration: 1,
          batch: makeBatch({
            id: 'batch-stale-after-concurrency',
            regions: [
              {
                regionCode: 'jp',
                nodes: [makePublishedNode('src-conc', 1, 'stale-node')],
              },
            ],
          }),
        }),
      'VERSION_CONFLICT',
    );
    assert.equal(storage.sources.getSource('src-conc')?.listVersion, 12);
    assert.deepEqual(storage.sources.getSourceList('src-conc')?.nodes, finalList?.nodes);
    assert.equal(storage.publishing.getDistribution().generation, 10);
    assert.equal(storage.publishing.getPublishBatch('batch-stale-after-concurrency'), null);
  } finally {
    temp.dispose();
  }
});

test('同数据卷 WAL 副本恢复与多连接过期写入拒绝', () => {
  const temp = createTempStorage();
  const copyRoot = mkdtempSync(path.join(tmpdir(), 'proxyhub-storage-wal-copy-'));
  const copyDataDir = path.join(copyRoot, 'data');
  try {
    const { storage, dataDir } = temp;
    storage.sources.createSource({
      id: 'src-wal',
      name: 'WAL 来源',
      url: 'https://wal.example.com/sub',
      createdAt: T0,
    });
    storage.sources.replaceSourceList({
      sourceId: 'src-wal',
      expectedListVersion: 0,
      fetchedAt: T2,
      storedAt: T2,
      nodes: sampleNodes(1, 2),
    });
    storage.preferences.setHomeRegionLimit({ regionLimit: 10, updatedAt: T2 });
    const batch = makeBatch({
      id: 'batch-wal',
      generatedAt: T2,
      publishedAt: T2,
      regions: [
        {
          regionCode: 'jp',
          nodes: [makePublishedNode('src-wal', 1, 'node-1-0', { confirmedAt: T2 })],
        },
      ],
    });
    storage.publishing.commitPublishBatch({
      expectedGeneration: 0,
      batch,
      updatedAt: T2,
    });

    // 数据连接仍打开时复制整个数据卷（含 WAL），模拟进程异常终止后的恢复。
    cpSync(dataDir, copyDataDir, { recursive: true });
    const restored = openStorage(copyDataDir);
    try {
      assert.equal(restored.sources.getSource('src-wal')?.listVersion, 1);
      assert.deepEqual(restored.sources.getSourceList('src-wal')?.nodes, sampleNodes(1, 2));
      assert.deepEqual(restored.preferences.getHomePreferences(), {
        regionLimit: 10,
        updatedAt: T2,
      });
      const restoredDistribution = restored.publishing.getDistribution();
      assert.equal(restoredDistribution.generation, 1);
      assert.deepEqual(restoredDistribution.status.activeBatch, batch);
    } finally {
      restored.close();
    }

    // 第二个连接读取旧版本后，第一个连接提交新版本，旧任务写入被拒。
    const second = openStorage(dataDir);
    try {
      assert.equal(second.sources.getSource('src-wal')?.listVersion, 1);
      storage.sources.replaceSourceList({
        sourceId: 'src-wal',
        expectedListVersion: 1,
        fetchedAt: T4,
        storedAt: T4,
        nodes: sampleNodes(2, 2),
      });
      expectStorageError(
        () =>
          second.sources.replaceSourceList({
            sourceId: 'src-wal',
            expectedListVersion: 1,
            fetchedAt: T4,
            nodes: sampleNodes(9, 1),
          }),
        'VERSION_CONFLICT',
      );
      assert.equal(second.sources.getSource('src-wal')?.listVersion, 2);
      assert.deepEqual(second.sources.getSourceList('src-wal')?.nodes, sampleNodes(2, 2));
    } finally {
      second.close();
    }
  } finally {
    rmSync(copyRoot, { recursive: true, force: true });
    temp.dispose();
  }
});
