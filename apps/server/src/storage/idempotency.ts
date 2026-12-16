import type { StorageCore } from './core.ts';
import {
  type Row,
  rowInt,
  rowNullableString,
  rowString,
} from './database.ts';
import { StorageError } from './errors.ts';
import type {
  IdempotencyRecord,
  JsonValue,
  SaveIdempotencyRecordInput,
} from './types.ts';
import {
  assertInteger,
  assertJsonValue,
  assertNonEmptyString,
  assertSafeId,
  normalizeIso,
  nowIso,
  parseJson,
  stringifyJson,
} from './validation.ts';

function mapIdempotencyRow(row: Row): IdempotencyRecord {
  return {
    requestId: rowString(row, 'request_id'),
    method: rowString(row, 'method'),
    path: rowString(row, 'path'),
    requestHash: rowString(row, 'request_hash'),
    responseStatus: rowInt(row, 'response_status'),
    response: parseJson(rowString(row, 'response_json'), '幂等响应'),
    resourceType: rowNullableString(row, 'resource_type'),
    resourceId: rowNullableString(row, 'resource_id'),
    createdAt: rowString(row, 'created_at'),
  };
}

function validateKey(input: { requestId: string; method: string; path: string }): {
  requestId: string;
  method: string;
  path: string;
} {
  return {
    requestId: assertSafeId(input.requestId, '请求标识'),
    method: assertNonEmptyString(input.method, '请求方法'),
    path: assertNonEmptyString(input.path, '请求路径'),
  };
}

export class IdempotencyRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  getIdempotencyRecord(input: {
    requestId: string;
    method: string;
    path: string;
  }): IdempotencyRecord | null {
    const key = validateKey(input);
    return this.core.db.read(() => {
      const row = this.core.db
        .prepare('SELECT * FROM idempotency_records WHERE request_id = ? AND method = ? AND path = ?')
        .get(key.requestId, key.method, key.path);
      return row ? mapIdempotencyRow(row) : null;
    });
  }

  /**
   * 保存首次请求结论：
   * - 相同 (requestId, method, path) + 相同摘要返回原记录；
   * - 摘要不同返回 REQUEST_ID_CONFLICT；
   * - 记录不因资源撤销而删除，供迟到重试识别原结论与已撤销状态。
   */
  saveIdempotencyRecord(input: SaveIdempotencyRecordInput): IdempotencyRecord {
    const key = validateKey(input);
    const requestHash = assertNonEmptyString(input.requestHash, '请求摘要');
    const responseStatus = assertInteger(input.responseStatus, '响应状态码', {
      min: 100,
      max: 599,
    });
    const response = assertJsonValue(input.response, '幂等响应');
    const resourceType =
      input.resourceType === undefined || input.resourceType === null
        ? null
        : assertNonEmptyString(input.resourceType, '资源类型');
    const resourceId =
      input.resourceId === undefined || input.resourceId === null
        ? null
        : assertSafeId(input.resourceId, '资源标识');
    const createdAt = normalizeIso(input.createdAt ?? nowIso(), '创建时间');

    return this.core.db.transaction(() => {
      const existingRow = this.core.db
        .prepare('SELECT * FROM idempotency_records WHERE request_id = ? AND method = ? AND path = ?')
        .get(key.requestId, key.method, key.path);
      if (existingRow) {
        const existing = mapIdempotencyRow(existingRow);
        if (existing.requestHash !== requestHash) {
          throw new StorageError('REQUEST_ID_CONFLICT', '请求标识冲突：相同请求标识对应不同请求内容');
        }
        return existing;
      }
      this.core.db
        .prepare(
          `INSERT INTO idempotency_records (
             request_id, method, path, request_hash, response_status,
             response_json, resource_type, resource_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          key.requestId,
          key.method,
          key.path,
          requestHash,
          responseStatus,
          stringifyJson(response as JsonValue, '幂等响应'),
          resourceType,
          resourceId,
          createdAt,
        );
      const row = this.core.db
        .prepare('SELECT * FROM idempotency_records WHERE request_id = ? AND method = ? AND path = ?')
        .get(key.requestId, key.method, key.path);
      if (!row) throw new StorageError('STORAGE_CORRUPT', '幂等记录写入后缺失');
      return mapIdempotencyRow(row);
    });
  }
}
