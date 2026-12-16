import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createNodeStorageFs,
  openStorage,
  StorageError,
  type CarryOverSummary,
  type DetectionTask,
  type PublishBatch,
  type PublishBatchDecision,
  type PublishedNode,
  type PublishedRegion,
  type RecordProbeInput,
  type RoundStats,
  type StorageErrorCode,
  type StorageFs,
  type TaskScope,
  type ProxyHubStorage,
  type RawNode,
  type NodeAssessment,
  type EgressObservation,
  type LatencyObservation,
  type RankingEligibility,
  type WebVerdict,
  type NonSelectedReason,
} from '../src/storage/index.ts';

export const T0 = '2026-12-17T00:00:00.000Z';
export const T1 = '2026-12-17T01:00:00.000Z';
export const T2 = '2026-12-17T02:00:00.000Z';
export const T3 = '2026-12-17T03:00:00.000Z';
export const T4 = '2026-12-17T04:00:00.000Z';
export const T5 = '2026-12-17T05:00:00.000Z';
export const T6 = '2026-12-17T06:00:00.000Z';
export const T7 = '2026-12-17T07:00:00.000Z';
export const T8 = '2026-12-17T08:00:00.000Z';

export interface TempStorage {
  root: string;
  dataDir: string;
  storage: ProxyHubStorage;
  dispose(): void;
}

export function createTempStorage(options: { fs?: StorageFs } = {}): TempStorage {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-storage-test-'));
  const dataDir = path.join(root, 'data');
  const storage = openStorage(dataDir, options);
  let disposed = false;
  return {
    root,
    dataDir,
    storage,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      try {
        storage.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

export function sampleNodes(version: number, count = 2): RawNode[] {
  const nodes: RawNode[] = [];
  for (let index = 0; index < count; index += 1) {
    const protocol = index % 2 === 0 ? 'ss' : 'trojan';
    const server = `edge-${version}-${index}.example.com`;
    nodes.push({
      nodeKey: `node-${version}-${index}`,
      name: `节点 ${version}-${index}`,
      protocol,
      server,
      port: 443 + index,
      connection: {
        name: `节点 ${version}-${index}`,
        type: protocol,
        server,
        port: 443 + index,
        password: 'connection-secret-password',
        cipher: 'aes-128-gcm',
        sni: `tls-${version}-${index}.example.org`,
        'ws-opts': {
          path: `/ws/${version}/${index}`,
          headers: { Host: `origin-${version}-${index}.example.org` },
        },
      },
    });
  }
  return nodes;
}

export function expectStorageError(fn: () => unknown, code: StorageErrorCode): StorageError {
  try {
    fn();
  } catch (error) {
    assert.equal(error instanceof StorageError, true, `期望 StorageError，实际为 ${String(error)}`);
    const storageError = error as StorageError;
    assert.equal(storageError.code, code, `期望错误码 ${code}，实际 ${storageError.code}：${storageError.message}`);
    return storageError;
  }
  assert.fail(`期望抛出 StorageError(${code})`);
}

export function withRawDb<T>(dataDir: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path.join(dataDir, 'proxyhub.sqlite'), { timeout: 5000 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function createFaultFs(shouldFail: (filePath: string) => boolean): {
  fs: StorageFs;
  state: { writeAttempts: number; failedWrites: number };
} {
  const real = createNodeStorageFs();
  const state = { writeAttempts: 0, failedWrites: 0 };
  const fs: StorageFs = {
    ensureDir(dir) {
      real.ensureDir(dir);
    },
    writeAtomic(filePath, data) {
      state.writeAttempts += 1;
      if (shouldFail(filePath)) {
        state.failedWrites += 1;
        throw new Error('模拟磁盘写入失败');
      }
      real.writeAtomic(filePath, data);
    },
    readText(filePath) {
      return real.readText(filePath);
    },
    readBytes(filePath) {
      return real.readBytes(filePath);
    },
    removeFile(filePath) {
      real.removeFile(filePath);
    },
    removeDirRecursive(dir) {
      real.removeDirRecursive(dir);
    },
    exists(filePath) {
      return real.exists(filePath);
    },
    listFilesRecursive(dir) {
      return real.listFilesRecursive(dir);
    },
  };
  return { fs, state };
}

export function makeDetectionTask(input: {
  id?: string;
  sourceId: string;
  listVersion: number;
  enabled?: boolean;
  requestedAt?: string;
  trigger?: DetectionTask['trigger'];
  scope?: TaskScope;
  mergedRequestIds?: string[];
}): DetectionTask {
  return {
    id: input.id ?? `task-${randomUUID()}`,
    scope: input.scope ?? { kind: 'full' },
    trigger: input.trigger ?? 'manual_full',
    status: 'queued',
    requestedAt: input.requestedAt ?? T0,
    startedAt: null,
    finishedAt: null,
    endReason: null,
    mergedRequestIds: input.mergedRequestIds ?? [],
    sourceSnapshots: [
      {
        sourceId: input.sourceId,
        listVersion: input.listVersion,
        enabled: input.enabled ?? true,
      },
    ],
  };
}

function makeAssessment(
  sourceId: string,
  listVersion: number,
  nodeKey: string,
  nodeName: string,
  web: WebVerdict | null,
  egress: EgressObservation,
  latency: LatencyObservation,
  eligibility: RankingEligibility,
): NodeAssessment {
  return {
    node: { sourceId, nodeKey, listVersion },
    nodeName,
    web,
    egress,
    latency,
    eligibility,
  };
}

export function eligibleProbe(
  sourceId: string,
  listVersion: number,
  nodeKey: string,
  options: {
    nodeName?: string;
    regionCode?: string;
    egressIp?: string;
    latencyMs?: number;
    observedAt?: string;
    nonSelectedReason?: NonSelectedReason | null;
  } = {},
): RecordProbeInput {
  const observedAt = options.observedAt ?? T1;
  const egressIp = options.egressIp ?? '192.0.2.10';
  const regionCode = options.regionCode ?? 'jp';
  const latencyMs = options.latencyMs ?? 45;
  return {
    assessment: makeAssessment(
      sourceId,
      listVersion,
      nodeKey,
      options.nodeName ?? nodeKey,
      { kind: 'accessible', reason: null, observedAt },
      { state: 'observed', beforeIp: egressIp, afterIp: egressIp, regionCode },
      { state: 'measured', ms: latencyMs },
      { state: 'eligible' },
    ),
    observedAt,
    nonSelectedReason: options.nonSelectedReason ?? null,
  };
}

export function egressChangedProbe(
  sourceId: string,
  listVersion: number,
  nodeKey: string,
  options: { observedAt?: string } = {},
): RecordProbeInput {
  const observedAt = options.observedAt ?? T1;
  return {
    assessment: makeAssessment(
      sourceId,
      listVersion,
      nodeKey,
      nodeKey,
      { kind: 'accessible', reason: null, observedAt },
      {
        state: 'observed',
        beforeIp: '198.51.100.1',
        afterIp: '198.51.100.2',
        regionCode: 'us',
      },
      { state: 'measured', ms: 60 },
      { state: 'unconfirmed', reason: 'egress_changed' },
    ),
    observedAt,
    nonSelectedReason: null,
  };
}

export function restrictedProbe(
  sourceId: string,
  listVersion: number,
  nodeKey: string,
  options: { observedAt?: string; nonSelectedReason?: NonSelectedReason | null } = {},
): RecordProbeInput {
  const observedAt = options.observedAt ?? T1;
  return {
    assessment: makeAssessment(
      sourceId,
      listVersion,
      nodeKey,
      nodeKey,
      { kind: 'restricted', reason: 'region_unsupported', observedAt },
      { state: 'not_observed' },
      { state: 'not_observed' },
      { state: 'unconfirmed', reason: 'egress_unverifiable' },
    ),
    observedAt,
    nonSelectedReason: options.nonSelectedReason ?? 'web_restricted',
  };
}

export function protocolIncompatibleProbe(
  sourceId: string,
  listVersion: number,
  nodeKey: string,
): RecordProbeInput {
  return {
    assessment: makeAssessment(
      sourceId,
      listVersion,
      nodeKey,
      nodeKey,
      null,
      { state: 'not_observed' },
      { state: 'not_observed' },
      { state: 'ineligible', reason: 'protocol_incompatible' },
    ),
    observedAt: T1,
    nonSelectedReason: 'protocol_incompatible',
  };
}

export function makePublishedNode(
  sourceId: string,
  listVersion: number,
  nodeKey: string,
  options: {
    name?: string;
    egressIp?: string;
    regionCode?: string;
    latencyMs?: number;
    origin?: PublishedNode['origin'];
    confirmedAt?: string;
  } = {},
): PublishedNode {
  return {
    node: { sourceId, nodeKey, listVersion },
    name: options.name ?? nodeKey,
    egressIp: options.egressIp ?? '192.0.2.10',
    regionCode: options.regionCode ?? 'jp',
    latencyMs: options.latencyMs ?? 45,
    origin: options.origin ?? 'current_round',
    confirmedAt: options.confirmedAt ?? T0,
  };
}

export function makeBatch(input: {
  id: string;
  taskId?: string;
  decision?: PublishBatchDecision;
  generatedAt?: string;
  publishedAt?: string | null;
  scope?: TaskScope;
  stats?: Partial<RoundStats>;
  regions?: PublishedRegion[];
  carryOver?: CarryOverSummary | null;
}): PublishBatch {
  const decision = input.decision ?? 'published_new';
  const regions = input.regions ?? [
    {
      regionCode: 'jp',
      nodes: [makePublishedNode('src-a', 1, 'node-1-0')],
    },
  ];
  const rankedNodeCount = regions.reduce((total, region) => total + region.nodes.length, 0);
  const isPublishDecision = decision === 'published_new' || decision === 'all_rejected';
  const publishedAt =
    'publishedAt' in input
      ? (input.publishedAt ?? null)
      : isPublishDecision
        ? (input.generatedAt ?? T0)
        : null;
  const stats: RoundStats = {
    checkedCount: 10,
    webAccessibleCount: 5,
    webRestrictedCount: 3,
    webUnknownCount: 2,
    rankedNodeCount,
    regionCount: regions.length,
    ...input.stats,
  };
  return {
    id: input.id,
    taskId: input.taskId ?? 'task-1',
    scope: input.scope ?? { kind: 'full' },
    decision,
    generatedAt: input.generatedAt ?? T0,
    publishedAt,
    stats,
    regions,
    carryOver: input.carryOver ?? null,
  };
}

export function randomShortId(): string {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  let result = '';
  for (let index = 0; index < 6; index += 1) {
    result += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return result;
}

export function randomToken(prefix = 'token'): string {
  return `${prefix}-${randomUUID().replaceAll('-', '')}`;
}
