import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { openStorage, createNodeStorageFs, type StorageFs } from '../../../src/storage/index.ts';
import { SourceService } from '../../../src/sources/index.ts';
import { PublishingService } from '../../../src/publishing/index.ts';
import { RecoveryService } from '../../../src/recovery/index.ts';
import { DetectionScheduler, type TaskExecutionResult } from '../../../src/scheduling/index.ts';
import { parseSubscriptionText } from '../../../src/subscription/index.ts';
import {
  makeProbeRecord,
  type NodeBehavior,
} from '../lib.ts';

const mode = process.env['PH25_WORKER_MODE'] ?? '';
const dataDir = process.env['PH25_DATA_DIR'] ?? '';

function requireEnv(key: string): string {
  const value = process.env[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`缺少环境变量 ${key}`);
  }
  return value;
}

function killSelf(): never {
  process.kill(process.pid, 'SIGKILL');
  // 理论上不会执行到这里。
  throw new Error('SIGKILL 未生效');
}

function installKillerFs(modeName: 'before-write' | 'after-rename'): StorageFs {
  const real = createNodeStorageFs();
  const isSourceListWrite = (filePath: string) =>
    filePath.includes(`${path.sep}sources${path.sep}`) && filePath.endsWith('.json');
  return {
    ensureDir: (dir) => real.ensureDir(dir),
    writeAtomic(filePath, data) {
      if (isSourceListWrite(filePath)) {
        if (modeName === 'before-write') killSelf();
        real.writeAtomic(filePath, data);
        if (modeName === 'after-rename') killSelf();
        return;
      }
      real.writeAtomic(filePath, data);
    },
    readText: (filePath) => real.readText(filePath),
    readBytes: (filePath) => real.readBytes(filePath),
    removeFile: (filePath) => real.removeFile(filePath),
    removeDirRecursive: (dir) => real.removeDirRecursive(dir),
    exists: (filePath) => real.exists(filePath),
    listFilesRecursive: (dir) => real.listFilesRecursive(dir),
  };
}

async function sourceListWriteKill(kind: 'before-write' | 'after-rename'): Promise<void> {
  const sourceId = requireEnv('PH25_SOURCE_ID');
  const fixture = requireEnv('PH25_FIXTURE');
  const fixturePath = path.isAbsolute(fixture) ? fixture : path.join(process.cwd(), fixture);
  const text = readFileSync(fixturePath, 'utf8');
  const storage = openStorage(dataDir, { fs: installKillerFs(kind) });
  const publishing = new PublishingService({ storage });
  const service = new SourceService({
    storage,
    fetchSubscription: async () => {
      const parsed = parseSubscriptionText(text);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      return { ok: true, value: parsed.value };
    },
    transactionHook: publishing.createSourceTransactionHook(),
  });
  const source = storage.sources.getSource(sourceId);
  if (!source) throw new Error(`来源不存在：${sourceId}`);
  await service.refreshSource(sourceId);
  // 到达此处说明未触发断电注入，作为错误退出。
  process.stderr.write('断电点未触发\n');
  process.exit(3);
}

function publishInsideTxKill(): void {
  const linkId = process.env['PH25_LINK_ID'];
  const at = process.env['PH25_AT'] ?? new Date().toISOString();
  const storage = openStorage(dataDir);
  const dist = storage.publishing.getDistribution();
  const prev = dist.status.activeBatch;
  if (prev === null || prev.regions.length === 0 || prev.regions[0]!.nodes.length === 0) {
    throw new Error('缺少活动发布批次，无法构造断电发布事务');
  }
  const region = prev.regions[0]!;
  const node = region.nodes[0]!;
  const batch = {
    ...prev,
    id: 'ph25-crash-batch',
    generatedAt: at,
    publishedAt: at,
    decision: 'published_new' as const,
    stats: { ...prev.stats, rankedNodeCount: 1, regionCount: 1 },
    regions: [
      {
        regionCode: region.regionCode,
        nodes: [{ ...node, latencyMs: node.latencyMs + 1 }],
      },
    ],
    carryOver: null,
  };
  try {
    storage.transaction((tx) => {
      tx.publishing.commitPublishBatch({
        expectedGeneration: dist.generation,
        batch,
        updatedAt: at,
      });
      if (linkId !== undefined && linkId.length > 0) {
        tx.links.revokeIssuedLink({ id: linkId, revokedAt: at, reason: 'power_loss_test' });
      }
      killSelf();
    });
  } finally {
    storage.close();
  }
}

function revokeInsideTxKill(): void {
  const linkId = requireEnv('PH25_LINK_ID');
  const at = process.env['PH25_AT'] ?? new Date().toISOString();
  const storage = openStorage(dataDir);
  try {
    storage.transaction((tx) => {
      tx.links.revokeIssuedLink({ id: linkId, revokedAt: at, reason: 'power_loss_test' });
      killSelf();
    });
  } finally {
    storage.close();
  }
}

function reissueMidTxKill(): void {
  const passwordHash = requireEnv('PH25_NEW_PASSWORD_HASH');
  const at = process.env['PH25_AT'] ?? new Date().toISOString();
  const storage = openStorage(dataDir);
  let tokenCalls = 0;
  try {
    const service = new RecoveryService(storage, {
      now: () => at,
      ids: {
        token: () => {
          tokenCalls += 1;
          if (tokenCalls >= 2) killSelf();
          return randomBytes(32).toString('base64url');
        },
      },
    });
    service.reissueAfterConfirm({ newPasswordHash: passwordHash });
  } finally {
    storage.close();
  }
}

async function publishAfterTaskBeforePublishKill(): Promise<void> {
  const storage = openStorage(dataDir);
  const sourceIds = storage.sources.listSources().filter((source) => source.enabled).map((source) => source.id);
  const scheduler = new DetectionScheduler({
    storage,
    executor: {
      run(context): TaskExecutionResult {
        const task = context.task;
        const observedAt = context.now();
        for (const snapshot of task.sourceSnapshots) {
          if (!snapshot.enabled || snapshot.listVersion < 1) continue;
          const list = storage.sources.getSourceListVersion(snapshot.sourceId, snapshot.listVersion);
          const records = list.nodes.map((raw, index) => {
            const behavior: NodeBehavior = {
              kind: 'accessible',
              egressIp: `203.0.113.${120 + index}`,
              regionCode: 'jp',
              latencyMs: 20 + index,
            };
            return makeProbeRecord(snapshot.sourceId, snapshot.listVersion, raw, behavior, observedAt);
          });
          context.recordProbeResults({
            sourceId: snapshot.sourceId,
            listVersion: snapshot.listVersion,
            records,
          });
        }
        return { endReason: 'normal' };
      },
    },
    schedule: { hour: 3, minute: 0, utcOffsetMinutes: 480 },
    onTaskFinished: () => {
      // 任务已正常完成并持久化，但在发布提交之前模拟断电。
      killSelf();
    },
  });
  scheduler.start();
  const request = scheduler.requestFull({ trigger: 'manual_full' });
  if (request.task === null) throw new Error('未能创建全量任务');
  await scheduler.waitForIdle();
  process.stderr.write(`任务未触发断电点（来源 ${sourceIds.length}）\n`);
  process.exit(3);
}

async function main(): Promise<void> {
  if (dataDir.length === 0) throw new Error('缺少 PH25_DATA_DIR');
  switch (mode) {
    case 'source-list-before-write-kill':
      await sourceListWriteKill('before-write');
      break;
    case 'source-list-after-rename-kill':
      await sourceListWriteKill('after-rename');
      break;
    case 'publish-inside-tx-kill':
      publishInsideTxKill();
      break;
    case 'revoke-inside-tx-kill':
      revokeInsideTxKill();
      break;
    case 'reissue-mid-tx-kill':
      reissueMidTxKill();
      break;
    case 'publish-after-task-before-publish-kill':
      await publishAfterTaskBeforePublishKill();
      break;
    default:
      throw new Error(`未知断电模式：${mode}`);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
