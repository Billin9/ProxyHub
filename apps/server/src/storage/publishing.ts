import {
  countRankedNodes,
  deriveDistributionState,
  type CarryOverReason,
  type CarryOverSummary,
  type DistributionStatus,
  type NodeRef,
  type PublishBatch,
  type PublishBatchDecision,
  type PublishedNode,
  type PublishedRegion,
  type RoundStats,
  type SuspensionInfo,
  type SuspensionScope,
  type TaskScope,
} from '@proxyhub/contracts';
import type { StorageCore } from './core.ts';
import {
  type Row,
  rowInt,
  rowNullableString,
  rowString,
} from './database.ts';
import { StorageError } from './errors.ts';
import type {
  CommitPublishBatchInput,
  CommitPublishResult,
  DistributionSnapshot,
  SetRunningTaskInput,
  UpdateSuspensionInput,
} from './types.ts';
import {
  assertInteger,
  assertSafeId,
  assertTrimmedNonEmptyString,
  corruptError,
  normalizeIso,
  nowIso,
  parseJson,
  stringifyJson,
  validationError,
} from './validation.ts';

const DECISIONS: readonly PublishBatchDecision[] = [
  'interrupted',
  'all_unknown',
  'published_new',
  'all_rejected',
  'pruned_and_carried',
];
const CARRY_REASONS: readonly CarryOverReason[] = [
  'all_unknown',
  'interrupted',
  'pruned_mixed',
  'out_of_scope',
];
const SUSPENSION_REASONS = ['revocation_unverified', 'state_unverified'] as const;
const ORIGINS = ['current_round', 'carried_over'] as const;

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function validateBatchScope(value: unknown): TaskScope {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('发布范围格式无效');
  }
  const record = value as Record<string, unknown>;
  if (record.kind === 'full') return { kind: 'full' };
  if (record.kind === 'sources') {
    if (!Array.isArray(record.sourceIds) || record.sourceIds.length === 0) {
      throw validationError('发布来源范围不能为空');
    }
    const seen = new Set<string>();
    const sourceIds: string[] = [];
    for (const item of record.sourceIds) {
      const sourceId = assertSafeId(item, '来源标识');
      if (seen.has(sourceId)) throw validationError('发布来源范围不能重复');
      seen.add(sourceId);
      sourceIds.push(sourceId);
    }
    return { kind: 'sources', sourceIds };
  }
  throw validationError('发布范围格式无效');
}

function validateNodeRef(value: unknown): NodeRef {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('节点引用格式无效');
  }
  const record = value as Record<string, unknown>;
  return {
    sourceId: assertSafeId(record.sourceId, '节点来源标识'),
    nodeKey: assertSafeId(record.nodeKey, '节点标识'),
    listVersion: assertInteger(record.listVersion, '节点清单版本', { min: 1 }),
  };
}

function validatePublishedNode(value: unknown, regionCode: string): PublishedNode {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('发布节点格式无效');
  }
  const record = value as Record<string, unknown>;
  const node = validateNodeRef(record.node);
  if (typeof record.name !== 'string' || record.name.length === 0) {
    throw validationError('发布节点名称不能为空');
  }
  const egressIp = assertTrimmedNonEmptyString(record.egressIp, '发布节点出口 IP');
  if (/\s/.test(egressIp)) throw validationError('发布节点出口 IP 格式无效');
  if (record.regionCode !== regionCode) {
    throw validationError('发布节点地区代码与分组不一致');
  }
  if (
    typeof record.latencyMs !== 'number' ||
    !Number.isFinite(record.latencyMs) ||
    record.latencyMs < 0
  ) {
    throw validationError('发布节点延迟无效');
  }
  if (!isOneOf(ORIGINS, record.origin)) {
    throw validationError('发布节点来源标记无效');
  }
  const confirmedAt = normalizeIso(record.confirmedAt, '确认时间');
  return {
    node,
    name: record.name,
    egressIp,
    regionCode,
    latencyMs: record.latencyMs,
    origin: record.origin,
    confirmedAt,
  };
}

function validatePublishedRegion(value: unknown): PublishedRegion {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('发布地区格式无效');
  }
  const record = value as Record<string, unknown>;
  if (typeof record.regionCode !== 'string' || !/^[a-z]{2}$/.test(record.regionCode)) {
    throw validationError('发布地区代码无效');
  }
  const regionCode = record.regionCode;
  if (!Array.isArray(record.nodes) || record.nodes.length === 0) {
    throw validationError('发布地区节点列表不能为空');
  }
  const nodes = record.nodes.map((item) => validatePublishedNode(item, regionCode));
  return { regionCode, nodes };
}

function validateRegions(value: unknown): PublishedRegion[] {
  if (!Array.isArray(value)) {
    throw validationError('发布地区列表格式无效');
  }
  const seen = new Set<string>();
  const regions: PublishedRegion[] = [];
  for (const item of value) {
    const region = validatePublishedRegion(item);
    if (seen.has(region.regionCode)) {
      throw validationError('发布地区代码重复');
    }
    seen.add(region.regionCode);
    regions.push(region);
  }
  return regions;
}

function validateStats(value: unknown): RoundStats {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('发布统计格式无效');
  }
  const record = value as Record<string, unknown>;
  return {
    checkedCount: assertInteger(record.checkedCount, '检测数量', { min: 0 }),
    webAccessibleCount: assertInteger(record.webAccessibleCount, '可访问数量', { min: 0 }),
    webRestrictedCount: assertInteger(record.webRestrictedCount, '受限数量', { min: 0 }),
    webUnknownCount: assertInteger(record.webUnknownCount, '无法确认数量', { min: 0 }),
    rankedNodeCount: assertInteger(record.rankedNodeCount, '排名节点数量', { min: 0 }),
    regionCount: assertInteger(record.regionCount, '地区数量', { min: 0 }),
  };
}

function validateCarryOver(value: unknown): CarryOverSummary | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('沿用摘要格式无效');
  }
  const record = value as Record<string, unknown>;
  const count = assertInteger(record.count, '沿用数量', { min: 0 });
  if (!Array.isArray(record.sourceIds) || record.sourceIds.length === 0) {
    throw validationError('沿用来源列表不能为空');
  }
  const seen = new Set<string>();
  const sourceIds: string[] = [];
  for (const item of record.sourceIds) {
    const sourceId = assertSafeId(item, '沿用来源标识');
    if (seen.has(sourceId)) throw validationError('沿用来源列表不能重复');
    seen.add(sourceId);
    sourceIds.push(sourceId);
  }
  const earliestConfirmedAt = normalizeIso(record.earliestConfirmedAt, '最早确认时间');
  if (!Array.isArray(record.reasons) || record.reasons.length === 0) {
    throw validationError('沿用原因不能为空');
  }
  const reasons: CarryOverReason[] = [];
  for (const item of record.reasons) {
    if (!isOneOf(CARRY_REASONS, item)) {
      throw validationError('沿用原因无效');
    }
    if (!reasons.includes(item)) reasons.push(item);
  }
  return { count, sourceIds, earliestConfirmedAt, reasons };
}

/** 校验并规范化发布批次；返回的对象可直接持久化与返回给调用方。 */
export function validatePublishBatch(batch: PublishBatch): PublishBatch {
  if (batch === null || typeof batch !== 'object' || Array.isArray(batch)) {
    throw validationError('发布批次格式无效');
  }
  const raw = batch as unknown as Record<string, unknown>;
  const id = assertSafeId(raw.id, '发布批次标识');
  const taskId = assertSafeId(raw.taskId, '任务标识');
  const scope = validateBatchScope(raw.scope);
  if (!isOneOf(DECISIONS, raw.decision)) {
    throw validationError('发布决定无效');
  }
  const decision = raw.decision;
  const generatedAt = normalizeIso(raw.generatedAt, '生成时间');
  const publishedAt =
    raw.publishedAt === null || raw.publishedAt === undefined
      ? null
      : normalizeIso(raw.publishedAt, '发布时间');
  const shouldPublish = decision === 'published_new' || decision === 'all_rejected';
  if (shouldPublish && publishedAt === null) {
    throw validationError('该发布决定必须带发布时间');
  }
  if (!shouldPublish && publishedAt !== null) {
    throw validationError('沿用或中断批次不能带发布时间');
  }
  const stats = validateStats(raw.stats);
  const regions = validateRegions(raw.regions);
  if (stats.rankedNodeCount !== countRankedNodes(regions)) {
    throw validationError('统计的排名节点数与排名内容不一致');
  }
  if (stats.regionCount !== regions.length) {
    throw validationError('统计的地区数与排名内容不一致');
  }
  const carryOver = validateCarryOver(raw.carryOver);
  return { id, taskId, scope, decision, generatedAt, publishedAt, stats, regions, carryOver };
}

function validateSuspension(value: SuspensionInfo): SuspensionInfo {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('暂停分发信息格式无效');
  }
  const raw = value as unknown as Record<string, unknown>;
  const scopeRaw = raw.scope;
  if (scopeRaw === null || typeof scopeRaw !== 'object' || Array.isArray(scopeRaw)) {
    throw validationError('暂停分发范围无效');
  }
  const scopeRecord = scopeRaw as Record<string, unknown>;
  let scope: SuspensionScope;
  if (scopeRecord.kind === 'all') {
    scope = { kind: 'all' };
  } else if (scopeRecord.kind === 'sources') {
    if (!Array.isArray(scopeRecord.sourceIds) || scopeRecord.sourceIds.length === 0) {
      throw validationError('暂停分发来源范围不能为空');
    }
    const seen = new Set<string>();
    const sourceIds: string[] = [];
    for (const item of scopeRecord.sourceIds) {
      const sourceId = assertSafeId(item, '暂停分发来源标识');
      if (seen.has(sourceId)) throw validationError('暂停分发来源范围不能重复');
      seen.add(sourceId);
      sourceIds.push(sourceId);
    }
    scope = { kind: 'sources', sourceIds };
  } else if (scopeRecord.kind === 'resources') {
    if (!Array.isArray(scopeRecord.resourceIds) || scopeRecord.resourceIds.length === 0) {
      throw validationError('暂停分发资源范围不能为空');
    }
    const seen = new Set<string>();
    const resourceIds: string[] = [];
    for (const item of scopeRecord.resourceIds) {
      const resourceId = assertSafeId(item, '暂停分发资源标识');
      if (seen.has(resourceId)) throw validationError('暂停分发资源范围不能重复');
      seen.add(resourceId);
      resourceIds.push(resourceId);
    }
    scope = { kind: 'resources', resourceIds };
  } else {
    throw validationError('暂停分发范围无效');
  }
  if (!isOneOf(SUSPENSION_REASONS, raw.reason)) {
    throw validationError('暂停分发原因无效');
  }
  if (typeof raw.message !== 'string' || raw.message.trim().length === 0) {
    throw validationError('暂停分发说明不能为空');
  }
  const since = normalizeIso(raw.since, '暂停时间');
  return { scope, reason: raw.reason, message: raw.message, since };
}

function parseStoredBatch(row: Row): PublishBatch {
  try {
    const carryOverText = rowNullableString(row, 'carry_over_json');
    const candidate = {
      id: rowString(row, 'id'),
      taskId: rowString(row, 'task_id'),
      scope: parseJson(rowString(row, 'scope_json'), '发布范围'),
      decision: rowString(row, 'decision'),
      generatedAt: rowString(row, 'generated_at'),
      publishedAt: rowNullableString(row, 'published_at'),
      stats: parseJson(rowString(row, 'stats_json'), '发布统计'),
      regions: parseJson(rowString(row, 'regions_json'), '发布排名'),
      carryOver:
        carryOverText === null ? null : parseJson(carryOverText, '沿用摘要'),
    };
    return validatePublishBatch(candidate as unknown as PublishBatch);
  } catch (error) {
    if (error instanceof StorageError && error.code === 'STORAGE_CORRUPT') throw error;
    throw corruptError('数据库发布批次损坏', error);
  }
}

function parseSuspensionColumn(text: string | null): SuspensionInfo | null {
  if (text === null) return null;
  try {
    return validateSuspension(parseJson(text, '暂停分发信息') as unknown as SuspensionInfo);
  } catch (error) {
    throw corruptError('数据库暂停分发信息损坏', error);
  }
}

function mapDistributionStatus(
  core: StorageCore,
  stateRow: Row,
): { generation: number; status: DistributionStatus } {
  const generation = rowInt(stateRow, 'generation');
  const activeBatchId = rowNullableString(stateRow, 'active_batch_id');
  let activeBatch: PublishBatch | null = null;
  if (activeBatchId !== null) {
    const batchRow = core.db.prepare('SELECT * FROM publish_batches WHERE id = ?').get(activeBatchId);
    if (!batchRow) {
      throw corruptError('活动发布批次缺失');
    }
    activeBatch = parseStoredBatch(batchRow);
  }
  const suspension = parseSuspensionColumn(rowNullableString(stateRow, 'suspension_json'));
  const publishedAt = rowNullableString(stateRow, 'published_at');
  const runningTaskId = rowNullableString(stateRow, 'running_task_id');
  const status: DistributionStatus = {
    state: deriveDistributionState({ activeBatch, suspension }),
    activeBatch,
    publishedAt,
    suspension,
    runningTaskId,
  };
  return { generation, status };
}

export class PublishingRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  getDistribution(): DistributionSnapshot {
    return this.core.db.read(() => this.readSnapshot());
  }

  getPublishBatch(batchId: string): PublishBatch | null {
    const id = assertSafeId(batchId, '发布批次标识');
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM publish_batches WHERE id = ?').get(id);
      return row ? parseStoredBatch(row) : null;
    });
  }

  listPublishBatches(options: { limit?: number } = {}): PublishBatch[] {
    const limit =
      options.limit === undefined ? null : assertInteger(options.limit, '列表数量', { min: 1 });
    return this.core.db.read(() => {
      const rows =
        limit === null
          ? this.core.db.prepare('SELECT * FROM publish_batches ORDER BY seq DESC').all()
          : this.core.db
              .prepare('SELECT * FROM publish_batches ORDER BY seq DESC LIMIT ?')
              .all(limit);
      return rows.map(parseStoredBatch);
    });
  }

  commitPublishBatch(input: CommitPublishBatchInput): CommitPublishResult {
    const expectedGeneration = assertInteger(input.expectedGeneration, '分发状态版本', { min: 0 });
    const updatedAt = normalizeIso(input.updatedAt ?? nowIso(), '更新时间');
    const batch = validatePublishBatch(input.batch);

    return this.core.db.transaction(() => {
      const stateRow = this.requireStateRow();
      const currentGeneration = rowInt(stateRow, 'generation');
      if (currentGeneration !== expectedGeneration) {
        throw new StorageError('VERSION_CONFLICT', '分发状态已变化，拒绝旧任务写入');
      }
      const existing = this.core.db
        .prepare('SELECT id FROM publish_batches WHERE id = ?')
        .get(batch.id);
      if (existing) {
        throw new StorageError('ALREADY_EXISTS', '发布批次标识已存在');
      }

      this.core.db
        .prepare(
          `INSERT INTO publish_batches (
             id, task_id, scope_json, decision, generated_at, published_at,
             stats_json, regions_json, carry_over_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          batch.id,
          batch.taskId,
          stringifyJson(batch.scope, '发布范围'),
          batch.decision,
          batch.generatedAt,
          batch.publishedAt,
          stringifyJson(batch.stats, '发布统计'),
          stringifyJson(batch.regions, '发布排名'),
          batch.carryOver === null ? null : stringifyJson(batch.carryOver, '沿用摘要'),
          updatedAt,
        );

      const previousPublishedAt = rowNullableString(stateRow, 'published_at');
      const previousRunningTaskId = rowNullableString(stateRow, 'running_task_id');
      const nextPublishedAt = batch.publishedAt !== null ? batch.publishedAt : previousPublishedAt;
      const nextRunningTaskId =
        previousRunningTaskId === batch.taskId ? null : previousRunningTaskId;

      this.core.db
        .prepare(
          `UPDATE distribution_state
           SET generation = generation + 1,
               active_batch_id = ?,
               published_at = ?,
               running_task_id = ?,
               updated_at = ?
           WHERE id = 1`,
        )
        .run(batch.id, nextPublishedAt, nextRunningTaskId, updatedAt);

      const snapshot = this.readSnapshot();
      return { generation: snapshot.generation, batch, status: snapshot.status };
    });
  }

  setRunningTask(input: SetRunningTaskInput): DistributionSnapshot {
    const taskId = input.taskId === null ? null : assertSafeId(input.taskId, '任务标识');
    const expectedGeneration = assertInteger(input.expectedGeneration, '分发状态版本', { min: 0 });
    const updatedAt = normalizeIso(input.updatedAt ?? nowIso(), '更新时间');

    return this.core.db.transaction(() => {
      const stateRow = this.requireStateRow();
      if (rowInt(stateRow, 'generation') !== expectedGeneration) {
        throw new StorageError('VERSION_CONFLICT', '分发状态已变化，拒绝旧任务写入');
      }
      this.core.db
        .prepare(
          `UPDATE distribution_state
           SET running_task_id = ?, generation = generation + 1, updated_at = ?
           WHERE id = 1`,
        )
        .run(taskId, updatedAt);
      return this.readSnapshot();
    });
  }

  updateSuspension(input: UpdateSuspensionInput): DistributionSnapshot {
    const expectedGeneration = assertInteger(input.expectedGeneration, '分发状态版本', { min: 0 });
    const updatedAt = normalizeIso(input.updatedAt ?? nowIso(), '更新时间');
    const suspension = input.suspension === null ? null : validateSuspension(input.suspension);

    return this.core.db.transaction(() => {
      const stateRow = this.requireStateRow();
      if (rowInt(stateRow, 'generation') !== expectedGeneration) {
        throw new StorageError('VERSION_CONFLICT', '分发状态已变化，拒绝旧任务写入');
      }
      this.core.db
        .prepare(
          `UPDATE distribution_state
           SET suspension_json = ?, generation = generation + 1, updated_at = ?
           WHERE id = 1`,
        )
        .run(suspension === null ? null : stringifyJson(suspension, '暂停分发信息'), updatedAt);
      return this.readSnapshot();
    });
  }

  private requireStateRow(): Row {
    const row = this.core.db.prepare('SELECT * FROM distribution_state WHERE id = 1').get();
    if (!row) {
      throw corruptError('分发状态记录缺失');
    }
    return row;
  }

  private readSnapshot(): DistributionSnapshot {
    const stateRow = this.requireStateRow();
    return mapDistributionStatus(this.core, stateRow);
  }
}
