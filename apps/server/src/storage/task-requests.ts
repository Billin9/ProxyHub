import { randomUUID } from 'node:crypto';
import type {
  DetectionTrigger,
  RequestId,
  SourceId,
  TaskEndReason,
  TaskId,
  TaskScope,
} from '@proxyhub/contracts';
import type { StorageCore } from './core.ts';
import { type Row, rowNullableString, rowString } from './database.ts';
import { StorageError } from './errors.ts';
import type {
  AttachTaskRequestsInput,
  CreateTaskRequestInput,
  FinishTaskRequestInput,
  TaskRequestRecord,
  TaskRequestTarget,
} from './types.ts';
import {
  assertInteger,
  assertSafeId,
  corruptError,
  normalizeIso,
  nowIso,
  parseJson,
  stringifyJson,
  validationError,
} from './validation.ts';

const TRIGGERS: readonly DetectionTrigger[] = ['scheduled_full', 'manual_full', 'manual_single'];
const END_REASONS: readonly TaskEndReason[] = ['normal', 'timeout', 'cancelled', 'engine_exit'];

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function validateScope(value: unknown): TaskScope {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('任务范围格式无效');
  }
  const record = value as Record<string, unknown>;
  if (record.kind === 'full') return { kind: 'full' };
  if (record.kind === 'sources') {
    if (!Array.isArray(record.sourceIds) || record.sourceIds.length === 0) {
      throw validationError('任务来源范围不能为空');
    }
    const seen = new Set<string>();
    const sourceIds: SourceId[] = [];
    for (const item of record.sourceIds) {
      const sourceId = assertSafeId(item, '来源标识');
      if (seen.has(sourceId)) throw validationError('任务来源范围不能重复');
      seen.add(sourceId);
      sourceIds.push(sourceId);
    }
    return { kind: 'sources', sourceIds };
  }
  throw validationError('任务范围格式无效');
}

function validateTargets(value: unknown): TaskRequestTarget[] {
  if (!Array.isArray(value)) {
    throw validationError('请求目标版本格式无效');
  }
  const seen = new Set<string>();
  const targets: TaskRequestTarget[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw validationError('请求目标版本格式无效');
    }
    const record = item as Record<string, unknown>;
    const sourceId = assertSafeId(record.sourceId, '来源标识');
    if (seen.has(sourceId)) throw validationError('请求目标来源不能重复');
    seen.add(sourceId);
    const listVersion = assertInteger(record.listVersion, '清单版本', { min: 0 });
    targets.push({ sourceId, listVersion });
  }
  return targets;
}

function validateRequestIds(value: unknown): RequestId[] {
  if (!Array.isArray(value)) throw validationError('请求标识列表格式无效');
  const seen = new Set<string>();
  const result: RequestId[] = [];
  for (const item of value) {
    const requestId = assertSafeId(item, '请求标识');
    if (!seen.has(requestId)) {
      seen.add(requestId);
      result.push(requestId);
    }
  }
  return result;
}

function parseScopeColumn(text: string, column: string): TaskScope {
  try {
    return validateScope(parseJson(text, column));
  } catch (error) {
    throw corruptError('数据库任务请求范围损坏', error);
  }
}

function parseTargetsColumn(text: string): TaskRequestTarget[] {
  try {
    return validateTargets(parseJson(text, '请求目标版本'));
  } catch (error) {
    throw corruptError('数据库任务请求目标版本损坏', error);
  }
}

function mapRequestRow(row: Row): TaskRequestRecord {
  const trigger = rowString(row, 'trigger');
  if (!isOneOf(TRIGGERS, trigger)) throw corruptError('数据库任务请求触发方式无效');
  const endReason = rowNullableString(row, 'end_reason');
  if (endReason !== null && !isOneOf(END_REASONS, endReason)) {
    throw corruptError('数据库任务请求结束原因无效');
  }
  return {
    id: rowString(row, 'id'),
    scope: parseScopeColumn(rowString(row, 'scope_json'), '任务请求范围'),
    trigger,
    requestedAt: rowString(row, 'requested_at'),
    targets: parseTargetsColumn(rowString(row, 'targets_json')),
    taskId: rowNullableString(row, 'task_id'),
    mergedIntoTaskId: rowNullableString(row, 'merged_into_task_id'),
    endReason,
    updatedAt: rowString(row, 'updated_at'),
  };
}

function optionalTaskId(value: TaskId | null | undefined, label: string): string | null {
  if (value === undefined || value === null) return null;
  return assertSafeId(value, label);
}

function requireEndReason(value: unknown): TaskEndReason {
  if (!isOneOf(END_REASONS, value)) throw validationError('任务结束原因无效');
  return value;
}

export class TaskRequestRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  createRequest(input: CreateTaskRequestInput): TaskRequestRecord {
    const id = assertSafeId(input.id ?? randomUUID(), '请求标识');
    const scope = validateScope(input.scope);
    if (!isOneOf(TRIGGERS, input.trigger)) throw validationError('任务触发方式无效');
    const trigger = input.trigger;
    const requestedAt = normalizeIso(input.requestedAt ?? nowIso(), '请求时间');
    const targets = validateTargets(input.targets ?? []);
    const taskId = optionalTaskId(input.taskId, '任务标识');
    const mergedIntoTaskId = optionalTaskId(input.mergedIntoTaskId, '并入任务标识');
    const endReason =
      input.endReason === undefined || input.endReason === null
        ? null
        : requireEndReason(input.endReason);
    const updatedAt = normalizeIso(input.updatedAt ?? requestedAt, '更新时间');

    return this.core.db.transaction(() => {
      const existing = this.core.db.prepare('SELECT id FROM task_requests WHERE id = ?').get(id);
      if (existing) throw new StorageError('ALREADY_EXISTS', '任务请求标识已存在');
      if (taskId !== null) this.assertTaskExists(taskId);
      if (mergedIntoTaskId !== null) this.assertTaskExists(mergedIntoTaskId);
      this.core.db
        .prepare(
          `INSERT INTO task_requests (
             id, scope_json, trigger, requested_at, targets_json,
             task_id, merged_into_task_id, end_reason, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          stringifyJson(scope, '任务范围'),
          trigger,
          requestedAt,
          stringifyJson(targets, '请求目标版本'),
          taskId,
          mergedIntoTaskId,
          endReason,
          updatedAt,
        );
      return this.requireRequest(id);
    });
  }

  getRequest(requestId: RequestId): TaskRequestRecord | null {
    const id = assertSafeId(requestId, '请求标识');
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM task_requests WHERE id = ?').get(id);
      return row ? mapRequestRow(row) : null;
    });
  }

  listRequests(): TaskRequestRecord[] {
    return this.core.db.read(() => {
      const rows = this.core.db
        .prepare('SELECT * FROM task_requests ORDER BY requested_at ASC, id ASC')
        .all();
      return rows.map(mapRequestRow);
    });
  }

  /** 尚未结束的请求：未关联任务且未结束，或关联任务仍处于等待/检测中。 */
  listActiveRequests(): TaskRequestRecord[] {
    return this.core.db.read(() => {
      const rows = this.core.db
        .prepare(
          `SELECT r.* FROM task_requests r
           LEFT JOIN detection_tasks t ON t.id = r.task_id
           WHERE (r.task_id IS NULL AND r.end_reason IS NULL)
              OR (r.task_id IS NOT NULL AND t.status IN ('queued', 'running'))
           ORDER BY r.requested_at ASC, r.id ASC`,
        )
        .all();
      return rows.map(mapRequestRow);
    });
  }

  listRequestsByTask(taskId: string): TaskRequestRecord[] {
    const id = assertSafeId(taskId, '任务标识');
    return this.core.db.read(() => {
      const rows = this.core.db
        .prepare(
          `SELECT * FROM task_requests
           WHERE task_id = ? OR merged_into_task_id = ?
           ORDER BY requested_at ASC, id ASC`,
        )
        .all(id, id);
      return rows.map(mapRequestRow);
    });
  }

  attachRequestsToTask(input: AttachTaskRequestsInput): TaskRequestRecord[] {
    const taskId = assertSafeId(input.taskId, '任务标识');
    const requestIds = validateRequestIds(input.requestIds);
    const updatedAt = normalizeIso(input.updatedAt ?? nowIso(), '更新时间');
    const mergedOverride =
      input.mergedIntoTaskId === undefined
        ? undefined
        : optionalTaskId(input.mergedIntoTaskId, '并入任务标识');

    return this.core.db.transaction(() => {
      this.assertTaskExists(taskId);
      if (mergedOverride !== undefined && mergedOverride !== null) {
        this.assertTaskExists(mergedOverride);
      }
      const updated: TaskRequestRecord[] = [];
      for (const requestId of requestIds) {
        const row = this.core.db.prepare('SELECT * FROM task_requests WHERE id = ?').get(requestId);
        if (!row) throw new StorageError('NOT_FOUND', '任务请求不存在');
        const record = mapRequestRow(row);
        if (record.endReason !== null) {
          throw new StorageError('STATE_CONFLICT', '任务请求已结束，无法关联任务');
        }
        if (record.taskId !== null && record.taskId !== taskId) {
          throw new StorageError('STATE_CONFLICT', '任务请求已关联其他任务');
        }
        const mergedIntoTaskId =
          mergedOverride === undefined ? record.mergedIntoTaskId : mergedOverride;
        this.core.db
          .prepare(
            `UPDATE task_requests
             SET task_id = ?, merged_into_task_id = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(taskId, mergedIntoTaskId, updatedAt, requestId);
        updated.push(this.requireRequest(requestId));
      }
      return updated;
    });
  }

  /** 请求尚未关联任务时直接结束（例如等待期间来源被删除或停用）。 */
  finishRequest(input: FinishTaskRequestInput): TaskRequestRecord {
    const requestId = assertSafeId(input.requestId, '请求标识');
    const endReason = requireEndReason(input.endReason);
    const updatedAt = normalizeIso(input.updatedAt ?? nowIso(), '更新时间');

    return this.core.db.transaction(() => {
      const row = this.core.db.prepare('SELECT * FROM task_requests WHERE id = ?').get(requestId);
      if (!row) throw new StorageError('NOT_FOUND', '任务请求不存在');
      const record = mapRequestRow(row);
      if (record.taskId !== null) {
        throw new StorageError('STATE_CONFLICT', '任务请求已关联任务，请取消任务');
      }
      if (record.endReason !== null) {
        if (record.endReason === endReason) return record;
        throw new StorageError('STATE_CONFLICT', '任务请求已结束');
      }
      this.core.db
        .prepare('UPDATE task_requests SET end_reason = ?, updated_at = ? WHERE id = ?')
        .run(endReason, updatedAt, requestId);
      return this.requireRequest(requestId);
    });
  }

  private assertTaskExists(taskId: string): void {
    const row = this.core.db.prepare('SELECT id FROM detection_tasks WHERE id = ?').get(taskId);
    if (!row) throw new StorageError('NOT_FOUND', '任务不存在');
  }

  private requireRequest(requestId: string): TaskRequestRecord {
    const row = this.core.db.prepare('SELECT * FROM task_requests WHERE id = ?').get(requestId);
    if (!row) throw new StorageError('NOT_FOUND', '任务请求不存在');
    return mapRequestRow(row);
  }
}
