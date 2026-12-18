import type {
  NodeKey,
  NonSelectedReason,
  PublishBatchDecision,
  PublishedNodeOrigin,
  SourceId,
  SourceListVersion,
  TaskId,
} from '@proxyhub/contracts';
import type { StorageCore } from './core.ts';
import {
  type Row,
  rowInt,
  rowNullableString,
  rowNumber,
  rowString,
} from './database.ts';
import { StorageError } from './errors.ts';
import {
  assertInteger,
  assertNonEmptyString,
  assertSafeId,
  assertTrimmedNonEmptyString,
  corruptError,
  normalizeIso,
  nowIso,
  validationError,
} from './validation.ts';

/** 每个来源保留的去重前合格记录（含同出口重复落选项），供来源变更时重选胜者。 */
export interface SourceEligibleRecord {
  sourceId: SourceId;
  listVersion: SourceListVersion;
  nodeKey: NodeKey;
  /** 原始节点名（未补同名后缀）；展示名由排名阶段稳定生成。 */
  nodeName: string;
  egressIp: string;
  regionCode: string;
  latencyMs: number;
  /** 原确认时间；沿用旧结果时保持该时间。 */
  confirmedAt: string;
}

export const PUBLISH_CANDIDATE_OUTCOMES = [
  'published',
  'duplicate_egress',
  'web_restricted',
  'web_unknown',
  'protocol_incompatible',
  'egress_unverifiable',
  'egress_changed',
  'region_unknown',
  'latency_failed',
  'latency_over_threshold',
  'conversion_error',
  'not_probed',
  'interrupted',
  'carried_over',
  'withdrawn',
] as const;

export type PublishCandidateOutcome = (typeof PUBLISH_CANDIDATE_OUTCOMES)[number];

/** 持久化的逐候选最终结果（含落选/落败记录），每条候选只记录一个最终结果。 */
export interface PublishCandidateOutcomeRecord {
  taskId: TaskId;
  sourceId: SourceId;
  listVersion: SourceListVersion;
  nodeKey: NodeKey;
  nodeName: string;
  outcome: PublishCandidateOutcome;
  egressIp: string | null;
  regionCode: string | null;
  latencyMs: number | null;
  confirmedAt: string | null;
  origin: PublishedNodeOrigin | null;
  recordedAt: string;
}

/** 任务完成后的发布处理记录，用于幂等与重启核对。 */
export interface TaskPublishCompletion {
  taskId: TaskId;
  batchId: string | null;
  decision: PublishBatchDecision | null;
  processedAt: string;
}

export interface ProbeNonSelectedReasonUpdate {
  sourceId: SourceId;
  listVersion: SourceListVersion;
  nodeKey: NodeKey;
  reason: NonSelectedReason | null;
}

const DECISIONS: readonly PublishBatchDecision[] = [
  'interrupted',
  'all_unknown',
  'published_new',
  'all_rejected',
  'pruned_and_carried',
];
const ORIGINS: readonly PublishedNodeOrigin[] = ['current_round', 'carried_over'];
const NON_SELECTED_REASONS: readonly NonSelectedReason[] = [
  'web_restricted',
  'web_unknown',
  'protocol_incompatible',
  'egress_unverifiable',
  'egress_changed',
  'region_unknown',
  'latency_failed',
  'latency_over_threshold',
  'duplicate_egress',
  'over_limit',
];

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function assertRegionCode(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[a-z]{2}$/.test(value)) {
    throw validationError(`${label}无效`);
  }
  return value;
}

function assertEgressIp(value: unknown, label: string): string {
  const ip = assertTrimmedNonEmptyString(value, label);
  if (/\s/.test(ip)) throw validationError(`${label}格式无效`);
  return ip;
}

function validateSourceEligibleRecord(value: unknown, expectedSourceId?: SourceId): SourceEligibleRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('来源合格记录格式无效');
  }
  const record = value as Record<string, unknown>;
  const sourceId = assertSafeId(record.sourceId, '来源标识');
  if (expectedSourceId !== undefined && sourceId !== expectedSourceId) {
    throw validationError('来源合格记录归属不一致');
  }
  const listVersion = assertInteger(record.listVersion, '清单版本', { min: 1 });
  const nodeKey = assertSafeId(record.nodeKey, '节点标识');
  const nodeName = assertNonEmptyString(record.nodeName, '节点名称');
  const egressIp = assertEgressIp(record.egressIp, '出口 IP');
  const regionCode = assertRegionCode(record.regionCode, '地区代码');
  if (
    typeof record.latencyMs !== 'number' ||
    !Number.isFinite(record.latencyMs) ||
    record.latencyMs < 0
  ) {
    throw validationError('节点延迟无效');
  }
  const confirmedAt = normalizeIso(record.confirmedAt, '确认时间');
  return {
    sourceId,
    listVersion,
    nodeKey,
    nodeName,
    egressIp,
    regionCode,
    latencyMs: record.latencyMs,
    confirmedAt,
  };
}

function validateCandidateOutcome(value: unknown): PublishCandidateOutcomeRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('候选结果记录格式无效');
  }
  const record = value as Record<string, unknown>;
  const taskId = assertSafeId(record.taskId, '任务标识');
  const sourceId = assertSafeId(record.sourceId, '来源标识');
  const listVersion = assertInteger(record.listVersion, '清单版本', { min: 1 });
  const nodeKey = assertSafeId(record.nodeKey, '节点标识');
  const nodeName = assertNonEmptyString(record.nodeName, '节点名称');
  if (!isOneOf(PUBLISH_CANDIDATE_OUTCOMES, record.outcome)) {
    throw validationError('候选结果类型无效');
  }
  const egressIp =
    record.egressIp === null || record.egressIp === undefined
      ? null
      : assertEgressIp(record.egressIp, '出口 IP');
  const regionCode =
    record.regionCode === null || record.regionCode === undefined
      ? null
      : assertRegionCode(record.regionCode, '地区代码');
  let latencyMs: number | null = null;
  if (record.latencyMs !== null && record.latencyMs !== undefined) {
    if (
      typeof record.latencyMs !== 'number' ||
      !Number.isFinite(record.latencyMs) ||
      record.latencyMs < 0
    ) {
      throw validationError('节点延迟无效');
    }
    latencyMs = record.latencyMs;
  }
  const confirmedAt =
    record.confirmedAt === null || record.confirmedAt === undefined
      ? null
      : normalizeIso(record.confirmedAt, '确认时间');
  let origin: PublishedNodeOrigin | null = null;
  if (record.origin !== null && record.origin !== undefined) {
    if (!isOneOf(ORIGINS, record.origin)) throw validationError('节点来源标记无效');
    origin = record.origin;
  }
  const recordedAt = normalizeIso(record.recordedAt, '记录时间');
  return {
    taskId,
    sourceId,
    listVersion,
    nodeKey,
    nodeName,
    outcome: record.outcome,
    egressIp,
    regionCode,
    latencyMs,
    confirmedAt,
    origin,
    recordedAt,
  };
}

function mapSourceEligibleRow(row: Row): SourceEligibleRecord {
  try {
    return validateSourceEligibleRecord({
      sourceId: rowString(row, 'source_id'),
      listVersion: rowInt(row, 'list_version'),
      nodeKey: rowString(row, 'node_key'),
      nodeName: rowString(row, 'node_name'),
      egressIp: rowString(row, 'egress_ip'),
      regionCode: rowString(row, 'region_code'),
      latencyMs: rowNumber(row, 'latency_ms'),
      confirmedAt: rowString(row, 'confirmed_at'),
    });
  } catch (error) {
    throw corruptError('数据库来源合格记录损坏', error);
  }
}

function mapCandidateOutcomeRow(row: Row): PublishCandidateOutcomeRecord {
  try {
    const outcome = rowString(row, 'outcome');
    if (!isOneOf(PUBLISH_CANDIDATE_OUTCOMES, outcome)) {
      throw corruptError('数据库候选结果类型损坏');
    }
    const originRaw = rowNullableString(row, 'origin');
    if (originRaw !== null && !isOneOf(ORIGINS, originRaw)) {
      throw corruptError('数据库候选结果来源标记损坏');
    }
    const latency = row.latency_ms;
    let latencyMs: number | null = null;
    if (latency !== null) {
      if (typeof latency !== 'number' || !Number.isFinite(latency) || latency < 0) {
        throw corruptError('数据库候选结果延迟损坏');
      }
      latencyMs = latency;
    }
    return {
      taskId: rowString(row, 'task_id'),
      sourceId: rowString(row, 'source_id'),
      listVersion: rowInt(row, 'list_version'),
      nodeKey: rowString(row, 'node_key'),
      nodeName: rowString(row, 'node_name'),
      outcome,
      egressIp: rowNullableString(row, 'egress_ip'),
      regionCode: rowNullableString(row, 'region_code'),
      latencyMs,
      confirmedAt: rowNullableString(row, 'confirmed_at'),
      origin: originRaw,
      recordedAt: rowString(row, 'recorded_at'),
    };
  } catch (error) {
    if (error instanceof StorageError && error.code === 'STORAGE_CORRUPT') throw error;
    throw corruptError('数据库候选结果记录损坏', error);
  }
}

function mapCompletionRow(row: Row): TaskPublishCompletion {
  const decision = rowNullableString(row, 'decision');
  if (decision !== null && !isOneOf(DECISIONS, decision)) {
    throw corruptError('数据库任务发布记录决定无效');
  }
  return {
    taskId: rowString(row, 'task_id'),
    batchId: rowNullableString(row, 'batch_id'),
    decision,
    processedAt: rowString(row, 'processed_at'),
  };
}

/**
 * 发布证据与来源合格记录仓储：
 * - source_eligible_records：各来源去重前合格记录（含落选重复项），供短事务重选胜者；
 * - publish_candidate_outcomes：逐任务逐候选最终结果（落选证据）；
 * - task_publish_completions：任务发布处理记录，供幂等与重启核对。
 */
export class PublishRecordRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  listSourceEligibleRecords(sourceId?: SourceId): SourceEligibleRecord[] {
    const filterSourceId = sourceId === undefined ? null : assertSafeId(sourceId, '来源标识');
    return this.core.db.read(() => {
      const rows =
        filterSourceId === null
          ? this.core.db
              .prepare('SELECT * FROM source_eligible_records ORDER BY source_id ASC, node_key ASC')
              .all()
          : this.core.db
              .prepare(
                `SELECT * FROM source_eligible_records
                 WHERE source_id = ?
                 ORDER BY node_key ASC`,
              )
              .all(filterSourceId);
      return rows.map(mapSourceEligibleRow);
    });
  }

  /** 原子替换某来源的全部去重前合格记录（用于发布或来源变更后更新保留池）。 */
  replaceSourceEligibleRecords(
    sourceId: SourceId,
    records: readonly SourceEligibleRecord[],
    updatedAt?: string,
  ): void {
    const id = assertSafeId(sourceId, '来源标识');
    const timestamp = normalizeIso(updatedAt ?? nowIso(), '更新时间');
    if (!Array.isArray(records)) throw validationError('来源合格记录列表格式无效');
    const seen = new Set<string>();
    const prepared = records.map((item) => {
      const record = validateSourceEligibleRecord(item, id);
      if (seen.has(record.nodeKey)) throw validationError('来源合格记录节点标识重复');
      seen.add(record.nodeKey);
      return record;
    });
    this.core.db.transaction(() => {
      this.core.db
        .prepare('DELETE FROM source_eligible_records WHERE source_id = ?')
        .run(id);
      const insert = this.core.db.prepare(
        `INSERT INTO source_eligible_records (
           source_id, list_version, node_key, node_name,
           egress_ip, region_code, latency_ms, confirmed_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const record of prepared) {
        insert.run(
          record.sourceId,
          record.listVersion,
          record.nodeKey,
          record.nodeName,
          record.egressIp,
          record.regionCode,
          record.latencyMs,
          record.confirmedAt,
          timestamp,
        );
      }
    });
  }

  getTaskPublishCompletion(taskId: string): TaskPublishCompletion | null {
    const id = assertSafeId(taskId, '任务标识');
    return this.core.db.read(() => {
      const row = this.core.db
        .prepare('SELECT * FROM task_publish_completions WHERE task_id = ?')
        .get(id);
      return row ? mapCompletionRow(row) : null;
    });
  }

  getLatestTaskPublishCompletion(): TaskPublishCompletion | null {
    return this.core.db.read(() => {
      const row = this.core.db
        .prepare('SELECT * FROM task_publish_completions ORDER BY rowid DESC LIMIT 1')
        .get();
      return row ? mapCompletionRow(row) : null;
    });
  }

  listTaskPublishCompletions(): TaskPublishCompletion[] {
    return this.core.db.read(() => {
      const rows = this.core.db
        .prepare('SELECT * FROM task_publish_completions ORDER BY task_id ASC')
        .all();
      return rows.map(mapCompletionRow);
    });
  }

  recordTaskPublishCompletion(input: TaskPublishCompletion): TaskPublishCompletion {
    const taskId = assertSafeId(input.taskId, '任务标识');
    const batchId =
      input.batchId === null || input.batchId === undefined
        ? null
        : assertSafeId(input.batchId, '发布批次标识');
    const decision =
      input.decision === null || input.decision === undefined ? null : input.decision;
    if (decision !== null && !isOneOf(DECISIONS, decision)) {
      throw validationError('发布决定无效');
    }
    const processedAt = normalizeIso(input.processedAt, '处理时间');
    return this.core.db.transaction(() => {
      const existing = this.core.db
        .prepare('SELECT task_id FROM task_publish_completions WHERE task_id = ?')
        .get(taskId);
      if (existing) {
        throw new StorageError('ALREADY_EXISTS', '任务发布处理记录已存在');
      }
      this.core.db
        .prepare(
          `INSERT INTO task_publish_completions (task_id, batch_id, decision, processed_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(taskId, batchId, decision, processedAt);
      return { taskId, batchId, decision, processedAt };
    });
  }

  listTaskCandidateOutcomes(taskId: string): PublishCandidateOutcomeRecord[] {
    const id = assertSafeId(taskId, '任务标识');
    return this.core.db.read(() => {
      const rows = this.core.db
        .prepare(
          `SELECT * FROM publish_candidate_outcomes
           WHERE task_id = ?
           ORDER BY source_id ASC, list_version ASC, node_key ASC`,
        )
        .all(id);
      return rows.map(mapCandidateOutcomeRow);
    });
  }

  replaceTaskCandidateOutcomes(
    taskId: string,
    records: readonly PublishCandidateOutcomeRecord[],
  ): void {
    const id = assertSafeId(taskId, '任务标识');
    if (!Array.isArray(records)) throw validationError('候选结果列表格式无效');
    const seen = new Set<string>();
    const prepared = records.map((item) => {
      const record = validateCandidateOutcome(item);
      if (record.taskId !== id) throw validationError('候选结果归属任务不一致');
      const key = `${record.sourceId}\u0000${record.listVersion}\u0000${record.nodeKey}`;
      if (seen.has(key)) throw validationError('候选结果节点重复');
      seen.add(key);
      return record;
    });
    this.core.db.transaction(() => {
      this.core.db.prepare('DELETE FROM publish_candidate_outcomes WHERE task_id = ?').run(id);
      const insert = this.core.db.prepare(
        `INSERT INTO publish_candidate_outcomes (
           task_id, source_id, list_version, node_key, node_name, outcome,
           egress_ip, region_code, latency_ms, confirmed_at, origin, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const record of prepared) {
        insert.run(
          record.taskId,
          record.sourceId,
          record.listVersion,
          record.nodeKey,
          record.nodeName,
          record.outcome,
          record.egressIp,
          record.regionCode,
          record.latencyMs,
          record.confirmedAt,
          record.origin,
          record.recordedAt,
        );
      }
    });
  }

  /** 将发布阶段确定的最终未入选原因写回本轮探测记录（仅更新已存在的探测行）。 */
  updateProbeNonSelectedReasons(
    taskId: string,
    updates: readonly ProbeNonSelectedReasonUpdate[],
  ): void {
    const id = assertSafeId(taskId, '任务标识');
    if (!Array.isArray(updates)) throw validationError('探测原因更新列表格式无效');
    const prepared = updates.map((item) => {
      const sourceId = assertSafeId(item.sourceId, '来源标识');
      const listVersion = assertInteger(item.listVersion, '清单版本', { min: 1 });
      const nodeKey = assertSafeId(item.nodeKey, '节点标识');
      if (item.reason !== null && !isOneOf(NON_SELECTED_REASONS, item.reason)) {
        throw validationError('未入选原因无效');
      }
      return { sourceId, listVersion, nodeKey, reason: item.reason };
    });
    if (prepared.length === 0) return;
    this.core.db.transaction(() => {
      const update = this.core.db.prepare(
        `UPDATE probe_records
         SET non_selected_reason = ?
         WHERE task_id = ? AND source_id = ? AND list_version = ? AND node_key = ?`,
      );
      for (const item of prepared) {
        update.run(item.reason, id, item.sourceId, item.listVersion, item.nodeKey);
      }
    });
  }
}
