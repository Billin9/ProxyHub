import { randomUUID } from 'node:crypto';
import { isShortId, type RegionLimit } from '@proxyhub/contracts';
import type { StorageCore } from './core.ts';
import {
  type Row,
  rowInt,
  rowNullableString,
  rowString,
} from './database.ts';
import { StorageError } from './errors.ts';
import {
  ISSUED_LINK_KINDS,
  type IssueIssuedLinkInput,
  type IssuedLinkKind,
  type IssuedLinkRecord,
  type JsonValue,
  type LinkClient,
  type ListIssuedLinksOptions,
  type RevocationRecord,
  type RevokeIssuedLinkInput,
  type RevokeIssuedLinkResult,
} from './types.ts';
import {
  assertJsonValue,
  assertRegionLimit,
  assertSafeId,
  corruptError,
  normalizeIso,
  normalizeSecretOrToken,
  nowIso,
  parseJson,
  stringifyJson,
  validationError,
} from './validation.ts';

const LINK_KINDS = ISSUED_LINK_KINDS;
const LINK_CLIENTS: readonly LinkClient[] = ['clash', 'qx', 'shadowrocket'];
const ALLOWED_CLIENTS: Record<IssuedLinkKind, readonly LinkClient[]> = {
  quick_provider: ['clash'],
  quick_server_remote: ['qx'],
  config_provider: ['clash', 'qx'],
  config_subscription: ['clash', 'qx'],
  shadowrocket_node: ['shadowrocket'],
};

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function rowNullableRegionLimit(row: Row, column: string): RegionLimit | null {
  const value = row[column];
  if (value === null) return null;
  if (typeof value !== 'number') {
    throw corruptError(`数据库记录字段 ${column} 无效`);
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw corruptError(`数据库记录字段 ${column} 无效`);
  }
  return value;
}

function parseMetadata(text: string | null): JsonValue | null {
  if (text === null) return null;
  return parseJson(text, '链接元数据');
}

export function mapIssuedLinkRow(row: Row): IssuedLinkRecord {
  const kind = rowString(row, 'kind');
  if (!isOneOf(LINK_KINDS, kind)) throw corruptError('签发链接类型无效');
  const client = rowString(row, 'client');
  if (!isOneOf(LINK_CLIENTS, client)) throw corruptError('签发链接客户端无效');
  const metadataText = rowNullableString(row, 'metadata_json');
  return {
    id: rowString(row, 'id'),
    kind,
    client,
    token: rowString(row, 'token'),
    shortId: rowString(row, 'short_id'),
    regionLimit: rowNullableRegionLimit(row, 'region_limit'),
    sourceId: rowNullableString(row, 'source_id'),
    nodeKey: rowNullableString(row, 'node_key'),
    configSubscriptionId: rowNullableString(row, 'config_subscription_id'),
    requestId: rowNullableString(row, 'request_id'),
    metadata: parseMetadata(metadataText),
    createdAt: rowString(row, 'created_at'),
    revokedAt: rowNullableString(row, 'revoked_at'),
    revokedReason: rowNullableString(row, 'revoked_reason'),
  };
}

/**
 * 在已有写事务内撤销单条链接，并写入令牌撤销表与撤销记录。
 * 不展开关联配置；调用方负责选择需一起撤销的链接。
 */
export function revokeLinkRow(
  core: StorageCore,
  linkId: string,
  revokedAt: string,
  reason: string,
  requestId: string | null,
): IssuedLinkRecord | null {
  const row = core.db.prepare('SELECT * FROM issued_links WHERE id = ?').get(linkId);
  if (!row) return null;
  if (rowNullableString(row, 'revoked_at') !== null) {
    return mapIssuedLinkRow(row);
  }
  const token = rowString(row, 'token');
  core.db
    .prepare('UPDATE issued_links SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL')
    .run(revokedAt, reason, linkId);
  core.db
    .prepare('INSERT OR IGNORE INTO revoked_tokens (token, issued_link_id, revoked_at) VALUES (?, ?, ?)')
    .run(token, linkId, revokedAt);
  core.db
    .prepare(
      `INSERT OR IGNORE INTO revocation_records (
         resource_type, resource_id, reason, revoked_at, request_id
       ) VALUES ('issued_link', ?, ?, ?, ?)`,
    )
    .run(linkId, reason, revokedAt, requestId);
  const updated = core.db.prepare('SELECT * FROM issued_links WHERE id = ?').get(linkId);
  if (!updated) {
    throw new StorageError('STORAGE_CORRUPT', '撤销后链接记录缺失');
  }
  return mapIssuedLinkRow(updated);
}

export function mapRevocationRow(row: Row): RevocationRecord {
  const resourceType = rowString(row, 'resource_type');
  if (resourceType !== 'issued_link' && resourceType !== 'config_subscription') {
    throw corruptError('撤销记录类型无效');
  }
  return {
    seq: rowInt(row, 'seq'),
    resourceType,
    resourceId: rowString(row, 'resource_id'),
    reason: rowString(row, 'reason'),
    revokedAt: rowString(row, 'revoked_at'),
    requestId: rowNullableString(row, 'request_id'),
  };
}

export class LinkRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  issueIssuedLink(input: IssueIssuedLinkInput): IssuedLinkRecord {
    const id = assertSafeId(input.id ?? randomUUID(), '链接标识');
    if (!isOneOf(LINK_KINDS, input.kind)) {
      throw validationError('链接类型无效');
    }
    const kind = input.kind;
    if (!isOneOf(LINK_CLIENTS, input.client)) {
      throw validationError('链接客户端无效');
    }
    const client = input.client;
    if (!ALLOWED_CLIENTS[kind].includes(client)) {
      throw validationError('链接类型与客户端不匹配');
    }
    const token = normalizeSecretOrToken(input.token, '链接令牌');
    if (!isShortId(input.shortId)) {
      throw validationError('短编号格式无效');
    }
    const shortId = input.shortId;
    const configSubscriptionId =
      input.configSubscriptionId === undefined || input.configSubscriptionId === null
        ? null
        : assertSafeId(input.configSubscriptionId, '配置订阅标识');
    const sourceId =
      input.sourceId === undefined || input.sourceId === null
        ? null
        : assertSafeId(input.sourceId, '来源标识');
    const nodeKey =
      input.nodeKey === undefined || input.nodeKey === null
        ? null
        : assertSafeId(input.nodeKey, '节点标识');
    const requestId =
      input.requestId === undefined || input.requestId === null
        ? null
        : assertSafeId(input.requestId, '请求标识');
    const metadata =
      input.metadata === undefined || input.metadata === null
        ? null
        : assertJsonValue(input.metadata, '链接元数据');
    const createdAt = normalizeIso(input.createdAt ?? nowIso(), '创建时间');

    let regionLimit: RegionLimit | null = null;
    if (kind === 'shadowrocket_node') {
      if (input.regionLimit !== undefined && input.regionLimit !== null) {
        throw validationError('单节点链接不能绑定地区上限');
      }
      if (sourceId === null || nodeKey === null) {
        throw validationError('单节点链接必须绑定来源与节点');
      }
    } else {
      regionLimit = assertRegionLimit(input.regionLimit, '链接地区上限');
      if (kind === 'config_provider' || kind === 'config_subscription') {
        if (configSubscriptionId === null) {
          throw validationError('配置链接必须关联配置订阅');
        }
      } else if (configSubscriptionId !== null) {
        throw validationError('快捷链接不能关联配置订阅');
      }
      if (sourceId !== null || nodeKey !== null) {
        throw validationError('该链接类型不能绑定单个节点');
      }
    }
    if (kind !== 'config_provider' && kind !== 'config_subscription' && configSubscriptionId !== null) {
      throw validationError('该链接类型不能关联配置订阅');
    }

    return this.core.db.transaction(() => {
      if (this.core.db.prepare('SELECT id FROM issued_links WHERE id = ?').get(id)) {
        throw new StorageError('ALREADY_EXISTS', '链接标识已存在');
      }
      if (this.core.db.prepare('SELECT token FROM revoked_tokens WHERE token = ?').get(token)) {
        throw new StorageError('TOKEN_REVOKED', '该令牌已撤销，不能重新签发');
      }
      if (this.core.db.prepare('SELECT id FROM issued_links WHERE token = ?').get(token)) {
        throw new StorageError('ALREADY_EXISTS', '链接令牌已存在');
      }
      if (this.core.db.prepare('SELECT id FROM issued_links WHERE short_id = ?').get(shortId)) {
        throw new StorageError('ALREADY_EXISTS', '短编号已存在');
      }
      if (configSubscriptionId !== null) {
        const configRow = this.core.db
          .prepare('SELECT id, deleted_at FROM config_subscriptions WHERE id = ?')
          .get(configSubscriptionId);
        if (!configRow) {
          throw new StorageError('NOT_FOUND', '配置订阅不存在');
        }
        if (rowNullableString(configRow, 'deleted_at') !== null) {
          throw new StorageError('RESOURCE_REVOKED', '配置订阅已删除，不能签发新链接');
        }
      }

      this.core.db
        .prepare(
          `INSERT INTO issued_links (
             id, kind, client, token, short_id, region_limit, source_id, node_key,
             config_subscription_id, request_id, metadata_json, created_at,
             revoked_at, revoked_reason
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(
          id,
          kind,
          client,
          token,
          shortId,
          regionLimit,
          sourceId,
          nodeKey,
          configSubscriptionId,
          requestId,
          metadata === null ? null : stringifyJson(metadata, '链接元数据'),
          createdAt,
        );
      return this.requireLink(id);
    });
  }

  getIssuedLink(linkId: string): IssuedLinkRecord | null {
    const id = assertSafeId(linkId, '链接标识');
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM issued_links WHERE id = ?').get(id);
      return row ? mapIssuedLinkRow(row) : null;
    });
  }

  getIssuedLinkByToken(token: string): IssuedLinkRecord | null {
    const normalized = normalizeSecretOrToken(token, '链接令牌');
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM issued_links WHERE token = ?').get(normalized);
      return row ? mapIssuedLinkRow(row) : null;
    });
  }

  /** 按令牌解析仍有效的链接；已撤销或其配置订阅已删除时返回 null。 */
  resolveIssuedLinkByToken(token: string): IssuedLinkRecord | null {
    const normalized = normalizeSecretOrToken(token, '链接令牌');
    return this.core.db.read(() => {
      const row = this.core.db
        .prepare(
          `SELECT l.* FROM issued_links l
           LEFT JOIN config_subscriptions c ON c.id = l.config_subscription_id
           WHERE l.token = ?
             AND l.revoked_at IS NULL
             AND (l.config_subscription_id IS NULL OR c.deleted_at IS NULL)
             AND NOT EXISTS (SELECT 1 FROM revoked_tokens rt WHERE rt.token = l.token)`,
        )
        .get(normalized);
      return row ? mapIssuedLinkRow(row) : null;
    });
  }

  listIssuedLinks(options: ListIssuedLinksOptions = {}): IssuedLinkRecord[] {
    const conditions: string[] = [];
    const params: string[] = [];
    if (options.includeRevoked !== true) {
      conditions.push('revoked_at IS NULL');
    }
    if (options.kind !== undefined) {
      if (!isOneOf(LINK_KINDS, options.kind)) {
        throw validationError('链接类型无效');
      }
      conditions.push('kind = ?');
      params.push(options.kind);
    }
    if (options.configSubscriptionId !== undefined) {
      conditions.push('config_subscription_id = ?');
      params.push(assertSafeId(options.configSubscriptionId, '配置订阅标识'));
    }
    if (options.sourceId !== undefined) {
      conditions.push('source_id = ?');
      params.push(assertSafeId(options.sourceId, '来源标识'));
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.core.db.read(() => {
      const rows = this.core.db
        .prepare(`SELECT * FROM issued_links ${where} ORDER BY created_at DESC, id ASC`)
        .all(...params);
      return rows.map(mapIssuedLinkRow);
    });
  }

  isTokenRevoked(token: string): boolean {
    const normalized = normalizeSecretOrToken(token, '链接令牌');
    return this.core.db.read(() => {
      const revoked = this.core.db
        .prepare('SELECT 1 AS found FROM revoked_tokens WHERE token = ?')
        .get(normalized);
      if (revoked) return true;
      const linkRow = this.core.db
        .prepare('SELECT revoked_at FROM issued_links WHERE token = ?')
        .get(normalized);
      return linkRow !== undefined && rowNullableString(linkRow, 'revoked_at') !== null;
    });
  }

  revokeIssuedLink(input: RevokeIssuedLinkInput): RevokeIssuedLinkResult {
    const id = assertSafeId(input.id, '链接标识');
    const revokedAt = normalizeIso(input.revokedAt ?? nowIso(), '撤销时间');
    if (typeof input.reason !== 'string' || input.reason.trim().length === 0) {
      throw validationError('撤销原因不能为空');
    }
    const reason = input.reason;
    const requestId =
      input.requestId === undefined || input.requestId === null
        ? null
        : assertSafeId(input.requestId, '请求标识');

    return this.core.db.transaction(() => {
      const targetRow = this.core.db.prepare('SELECT * FROM issued_links WHERE id = ?').get(id);
      if (!targetRow) throw new StorageError('NOT_FOUND', '链接不存在');
      const target = mapIssuedLinkRow(targetRow);
      if (target.revokedAt !== null) {
        return { link: target, revokedLinks: [] };
      }

      let linkIds: string[] = [id];
      if (target.kind === 'config_subscription' && target.configSubscriptionId !== null) {
        const siblingRows = this.core.db
          .prepare(
            `SELECT id FROM issued_links
             WHERE config_subscription_id = ? AND revoked_at IS NULL
             ORDER BY created_at ASC, id ASC`,
          )
          .all(target.configSubscriptionId);
        const siblingIds = siblingRows.map((row) => rowString(row, 'id'));
        linkIds = [id, ...siblingIds.filter((siblingId) => siblingId !== id)];
      }

      const revokedLinks: IssuedLinkRecord[] = [];
      for (const linkId of linkIds) {
        const revoked = revokeLinkRow(this.core, linkId, revokedAt, reason, requestId);
        if (revoked) revokedLinks.push(revoked);
      }
      const link = revokedLinks.find((item) => item.id === id);
      if (!link) {
        throw new StorageError('STORAGE_CORRUPT', '撤销后链接记录缺失');
      }
      return { link, revokedLinks };
    });
  }

  listRevocationRecords(
    options: { resourceType?: string; resourceId?: string } = {},
  ): RevocationRecord[] {
    const conditions: string[] = [];
    const params: string[] = [];
    if (options.resourceType !== undefined) {
      if (options.resourceType !== 'issued_link' && options.resourceType !== 'config_subscription') {
        throw validationError('撤销记录类型无效');
      }
      conditions.push('resource_type = ?');
      params.push(options.resourceType);
    }
    if (options.resourceId !== undefined) {
      conditions.push('resource_id = ?');
      params.push(assertSafeId(options.resourceId, '资源标识'));
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.core.db.read(() => {
      const rows = this.core.db
        .prepare(`SELECT * FROM revocation_records ${where} ORDER BY seq ASC`)
        .all(...params);
      return rows.map(mapRevocationRow);
    });
  }

  private requireLink(linkId: string): IssuedLinkRecord {
    const row = this.core.db.prepare('SELECT * FROM issued_links WHERE id = ?').get(linkId);
    if (!row) throw new StorageError('NOT_FOUND', '链接不存在');
    return mapIssuedLinkRow(row);
  }
}
