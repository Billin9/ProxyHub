import { randomUUID } from 'node:crypto';
import { isShortId } from '@proxyhub/contracts';
import type { StorageCore } from './core.ts';
import {
  type Row,
  rowInt,
  rowNullableString,
  rowString,
} from './database.ts';
import { StorageError } from './errors.ts';
import { revokeLinkRow } from './links.ts';
import type {
  ConfigSubscriptionRecord,
  CreateConfigSubscriptionInput,
  DeleteConfigSubscriptionInput,
  DeleteConfigSubscriptionResult,
  IssuedLinkRecord,
  RenameConfigSubscriptionInput,
} from './types.ts';
import {
  assertJsonValue,
  assertRegionLimit,
  assertSafeId,
  assertNonEmptyString,
  corruptError,
  normalizeIso,
  normalizeName,
  nowIso,
  parseJson,
  stringifyJson,
  validationError,
} from './validation.ts';
import { assertClientKind } from './templates.ts';

function mapConfigRow(row: Row): ConfigSubscriptionRecord {
  const client = rowString(row, 'client');
  if (client !== 'clash' && client !== 'qx') {
    throw corruptError('配置订阅客户端类型损坏');
  }
  const regionLimit = rowInt(row, 'region_limit');
  if (!Number.isSafeInteger(regionLimit) || regionLimit <= 0) {
    throw corruptError('配置订阅地区上限损坏');
  }
  return {
    id: rowString(row, 'id'),
    name: rowString(row, 'name'),
    client,
    templateVersionId: rowString(row, 'template_version_id'),
    replacements: parseJson(rowString(row, 'replacements_json'), '替换项'),
    regionLimit,
    shortId: rowString(row, 'short_id'),
    requestId: rowNullableString(row, 'request_id'),
    createdAt: rowString(row, 'created_at'),
    updatedAt: rowString(row, 'updated_at'),
    deletedAt: rowNullableString(row, 'deleted_at'),
    deletedReason: rowNullableString(row, 'deleted_reason'),
  };
}

export class ConfigRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  createConfigSubscription(input: CreateConfigSubscriptionInput): ConfigSubscriptionRecord {
    const id = assertSafeId(input.id ?? randomUUID(), '配置订阅标识');
    const name = normalizeName(input.name, '订阅名称');
    const client = assertClientKind(input.client);
    const templateVersionId = assertSafeId(input.templateVersionId, '模板版本标识');
    const replacements = assertJsonValue(input.replacements, '替换项');
    const regionLimit = assertRegionLimit(input.regionLimit);
    if (!isShortId(input.shortId)) {
      throw validationError('短编号格式无效');
    }
    const shortId = input.shortId;
    const requestId =
      input.requestId === undefined || input.requestId === null
        ? null
        : assertSafeId(input.requestId, '请求标识');
    const createdAt = normalizeIso(input.createdAt ?? nowIso(), '创建时间');

    return this.core.db.transaction(() => {
      if (this.core.db.prepare('SELECT id FROM template_versions WHERE id = ?').get(templateVersionId) === undefined) {
        throw new StorageError('NOT_FOUND', '模板版本不存在');
      }
      if (this.core.db.prepare('SELECT id FROM config_subscriptions WHERE id = ?').get(id)) {
        throw new StorageError('ALREADY_EXISTS', '配置订阅标识已存在');
      }
      if (this.core.db.prepare('SELECT id FROM config_subscriptions WHERE short_id = ?').get(shortId)) {
        throw new StorageError('ALREADY_EXISTS', '短编号已存在');
      }
      this.core.db
        .prepare(
          `INSERT INTO config_subscriptions (
             id, name, client, template_version_id, replacements_json, region_limit,
             short_id, request_id, created_at, updated_at,
             deleted_at, deleted_reason, deleted_request_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
        )
        .run(
          id,
          name,
          client,
          templateVersionId,
          stringifyJson(replacements, '替换项'),
          regionLimit,
          shortId,
          requestId,
          createdAt,
          createdAt,
        );
      return this.requireConfig(id);
    });
  }

  getConfigSubscription(id: string): ConfigSubscriptionRecord | null {
    const configId = assertSafeId(id, '配置订阅标识');
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM config_subscriptions WHERE id = ?').get(configId);
      return row ? mapConfigRow(row) : null;
    });
  }

  listConfigSubscriptions(options: { includeDeleted?: boolean } = {}): ConfigSubscriptionRecord[] {
    return this.core.db.read(() => {
      const rows =
        options.includeDeleted === true
          ? this.core.db
              .prepare('SELECT * FROM config_subscriptions ORDER BY created_at DESC, rowid DESC')
              .all()
          : this.core.db
              .prepare(
                `SELECT * FROM config_subscriptions
                 WHERE deleted_at IS NULL
                 ORDER BY created_at DESC, rowid DESC`,
              )
              .all();
      return rows.map(mapConfigRow);
    });
  }

  /** 重命名只更新 name 与 updated_at，不覆盖模板、替换项、上限或链接。 */
  renameConfigSubscription(input: RenameConfigSubscriptionInput): ConfigSubscriptionRecord {
    const id = assertSafeId(input.id, '配置订阅标识');
    const name = normalizeName(input.name, '订阅名称');
    const updatedAt = normalizeIso(input.updatedAt ?? nowIso(), '更新时间');
    return this.core.db.transaction(() => {
      const existing = this.core.db
        .prepare('SELECT * FROM config_subscriptions WHERE id = ?')
        .get(id);
      if (!existing) {
        throw new StorageError('NOT_FOUND', '配置订阅不存在');
      }
      if (rowNullableString(existing, 'deleted_at') !== null) {
        throw new StorageError('RESOURCE_REVOKED', '配置订阅已删除，不能重命名');
      }
      this.core.db
        .prepare(
          'UPDATE config_subscriptions SET name = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
        )
        .run(name, updatedAt, id);
      return this.requireConfig(id);
    });
  }

  /**
   * 删除配置订阅：标记删除并撤销其全部已签发链接（完整配置与专属节点订阅），
   * 同时写入撤销记录；重复调用不改变首次删除时间，也不重复撤销。
   */
  deleteConfigSubscription(input: DeleteConfigSubscriptionInput): DeleteConfigSubscriptionResult {
    const id = assertSafeId(input.id, '配置订阅标识');
    const revokedAt = normalizeIso(input.revokedAt ?? nowIso(), '删除时间');
    const reason = assertNonEmptyString(input.reason, '删除原因');
    const requestId =
      input.requestId === undefined || input.requestId === null
        ? null
        : assertSafeId(input.requestId, '请求标识');

    return this.core.db.transaction(() => {
      const row = this.core.db.prepare('SELECT * FROM config_subscriptions WHERE id = ?').get(id);
      if (!row) {
        throw new StorageError('NOT_FOUND', '配置订阅不存在');
      }
      if (rowNullableString(row, 'deleted_at') !== null) {
        return { subscription: mapConfigRow(row), revokedLinks: [] };
      }

      this.core.db
        .prepare(
          `UPDATE config_subscriptions
           SET deleted_at = ?, deleted_reason = ?, deleted_request_id = ?, updated_at = ?
           WHERE id = ? AND deleted_at IS NULL`,
        )
        .run(revokedAt, reason, requestId, revokedAt, id);
      this.core.db
        .prepare(
          `INSERT OR IGNORE INTO revocation_records (
             resource_type, resource_id, reason, revoked_at, request_id
           ) VALUES ('config_subscription', ?, ?, ?, ?)`,
        )
        .run(id, reason, revokedAt, requestId);

      const linkRows = this.core.db
        .prepare(
          `SELECT id FROM issued_links
           WHERE config_subscription_id = ? AND revoked_at IS NULL
           ORDER BY created_at ASC, id ASC`,
        )
        .all(id);
      const revokedLinks: IssuedLinkRecord[] = [];
      for (const linkRow of linkRows) {
        const revoked = revokeLinkRow(
          this.core,
          rowString(linkRow, 'id'),
          revokedAt,
          reason,
          requestId,
        );
        if (revoked) revokedLinks.push(revoked);
      }

      const updated = this.core.db
        .prepare('SELECT * FROM config_subscriptions WHERE id = ?')
        .get(id);
      if (!updated) throw corruptError('配置订阅删除后缺失');
      return { subscription: mapConfigRow(updated), revokedLinks };
    });
  }

  private requireConfig(id: string): ConfigSubscriptionRecord {
    const row = this.core.db.prepare('SELECT * FROM config_subscriptions WHERE id = ?').get(id);
    if (!row) throw new StorageError('NOT_FOUND', '配置订阅不存在');
    return mapConfigRow(row);
  }
}
