import type { StorageCore } from './core.ts';
import {
  type Row,
  rowBool,
  rowNullableString,
  rowString,
} from './database.ts';
import { StorageError } from './errors.ts';
import { mapIssuedLinkRow, mapRevocationRow } from './links.ts';
import type {
  AdminSessionRecord,
  IssuedLinkRecord,
  JsonValue,
  RecoveryAction,
  RecoveryDeletedConfig,
  RecoveryRevokedToken,
  RecoveryStateRecord,
  RecoveryTrustedCredential,
  RecoveryTrustedPayload,
  RevocationRecord,
} from './types.ts';
import {
  assertJsonValue,
  assertNonEmptyString,
  corruptError,
  normalizeIso,
  nowIso,
  parseJson,
  stringifyJson,
} from './validation.ts';

function mapRecoveryStateRow(row: Row): RecoveryStateRecord {
  const lastActionRaw = rowNullableString(row, 'last_action');
  let lastAction: RecoveryAction | null = null;
  if (lastActionRaw !== null) {
    if (lastActionRaw !== 'reissued' && lastActionRaw !== 'restored') {
      throw corruptError('恢复状态记录损坏');
    }
    lastAction = lastActionRaw;
  }
  const summaryText = rowNullableString(row, 'last_summary_json');
  return {
    isolated: rowBool(row, 'isolated'),
    isolatedAt: rowNullableString(row, 'isolated_at'),
    isolatedReason: rowNullableString(row, 'isolated_reason'),
    lastAction,
    lastActionAt: rowNullableString(row, 'last_action_at'),
    lastSummary: summaryText === null ? null : parseJson(summaryText, '恢复摘要'),
    updatedAt: rowString(row, 'updated_at'),
  };
}

function mapSessionRow(row: Row): AdminSessionRecord {
  return {
    id: rowString(row, 'id'),
    tokenHash: rowString(row, 'token_hash'),
    createdAt: rowString(row, 'created_at'),
    expiresAt: rowString(row, 'expires_at'),
    remember: rowBool(row, 'remember'),
    revokedAt: rowNullableString(row, 'revoked_at'),
  };
}

function mapCredentialRow(row: Row): RecoveryTrustedCredential {
  return {
    passwordHash: rowString(row, 'password_hash'),
    updatedAt: rowString(row, 'updated_at'),
  };
}

export interface IsolateRecoveryInput {
  at?: string;
  reason?: string;
}

export interface ReleaseRecoveryInput {
  action: RecoveryAction;
  at?: string;
  summary: JsonValue;
}

/**
 * 旧备份恢复隔离状态与可信状态快照的数据访问：
 * - recovery_state 为单行表，isolated 为 true 时服务拒绝一切外部请求；
 * - 可信状态快照只包含权限、会话、链接与撤销相关数据，不含模板与原始节点清单。
 */
export class RecoveryRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  private requireStateRow(): Row {
    const row = this.core.db.prepare('SELECT * FROM recovery_state WHERE id = 1').get();
    if (!row) throw corruptError('恢复状态记录缺失');
    return row;
  }

  getRecoveryState(): RecoveryStateRecord {
    return this.core.db.read(() => mapRecoveryStateRow(this.requireStateRow()));
  }

  isIsolated(): boolean {
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT isolated FROM recovery_state WHERE id = 1').get();
      if (!row) throw corruptError('恢复状态记录缺失');
      return rowBool(row, 'isolated');
    });
  }

  /** 由宿主机入口显式进入隔离状态；已隔离时保持首次隔离时间与原因。 */
  isolate(input: IsolateRecoveryInput = {}): RecoveryStateRecord {
    const at = normalizeIso(input.at ?? nowIso(), '隔离时间');
    const reason = assertNonEmptyString(input.reason ?? 'host_isolation', '隔离原因');
    return this.core.db.transaction(() => {
      const current = mapRecoveryStateRow(this.requireStateRow());
      if (current.isolated) return current;
      this.core.db
        .prepare(
          `UPDATE recovery_state
           SET isolated = 1, isolated_at = ?, isolated_reason = ?, updated_at = ?
           WHERE id = 1`,
        )
        .run(at, reason, at);
      return mapRecoveryStateRow(this.requireStateRow());
    });
  }

  /** 仅允许在隔离状态下记录恢复完成并解除隔离；应在已完成校验的同一写事务内调用。 */
  release(input: ReleaseRecoveryInput): RecoveryStateRecord {
    const at = normalizeIso(input.at ?? nowIso(), '解除隔离时间');
    if (input.action !== 'reissued' && input.action !== 'restored') {
      throw new StorageError('VALIDATION_ERROR', '恢复动作类型无效');
    }
    const summary = assertJsonValue(input.summary, '恢复摘要');
    return this.core.db.transaction(() => {
      const current = mapRecoveryStateRow(this.requireStateRow());
      if (!current.isolated) {
        throw new StorageError('STATE_CONFLICT', '数据卷不处于隔离状态，不能解除隔离');
      }
      this.core.db
        .prepare(
          `UPDATE recovery_state
           SET isolated = 0, isolated_at = NULL, isolated_reason = NULL,
               last_action = ?, last_action_at = ?, last_summary_json = ?, updated_at = ?
           WHERE id = 1`,
        )
        .run(input.action, at, stringifyJson(summary, '恢复摘要'), at);
      return mapRecoveryStateRow(this.requireStateRow());
    });
  }

  getInstanceId(): string {
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT value FROM meta WHERE key = ?').get('instance_id');
      if (!row) throw corruptError('数据卷实例标识缺失');
      return rowString(row, 'value');
    });
  }

  /** 单次读事务导出权限、会话、链接与撤销状态快照；数组按稳定顺序返回。 */
  readTrustedPayload(): RecoveryTrustedPayload {
    return this.core.db.read(() => ({
      credential: this.readCredential(),
      sessions: this.readSessions(),
      issuedLinks: this.readIssuedLinks(),
      revokedTokens: this.readRevokedTokens(),
      revocationRecords: this.readRevocationRecords(),
      deletedConfigs: this.readDeletedConfigs(),
    }));
  }

  /**
   * 用外部可信状态记录中的安全状态整体替换当前权限、会话、链接与撤销状态。
   * 必须在调用方的写事务内执行；不触碰原始节点清单、模板文件与发布结果。
   */
  applyTrustedPayload(payload: RecoveryTrustedPayload): void {
    if (!this.core.db.inTransaction) {
      throw new StorageError('STATE_CONFLICT', '应用可信状态必须在写事务内执行');
    }
    const db = this.core.db;

    db.prepare('DELETE FROM admin_sessions').run();
    const insertSession = db.prepare(
      `INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, remember, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const session of payload.sessions) {
      insertSession.run(
        session.id,
        session.tokenHash,
        session.createdAt,
        session.expiresAt,
        session.remember ? 1 : 0,
        session.revokedAt,
      );
    }

    db.prepare('DELETE FROM admin_credentials').run();
    if (payload.credential !== null) {
      db.prepare(
        `INSERT INTO admin_credentials (id, password_hash, updated_at)
         VALUES (1, ?, ?)`,
      ).run(payload.credential.passwordHash, payload.credential.updatedAt);
    }

    db.prepare('DELETE FROM issued_links').run();
    const insertLink = db.prepare(
      `INSERT INTO issued_links (
         id, kind, client, token, short_id, region_limit, source_id, node_key,
         config_subscription_id, request_id, metadata_json, created_at,
         revoked_at, revoked_reason
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const link of payload.issuedLinks) {
      insertLink.run(
        link.id,
        link.kind,
        link.client,
        link.token,
        link.shortId,
        link.regionLimit,
        link.sourceId,
        link.nodeKey,
        link.configSubscriptionId,
        link.requestId,
        link.metadata === null ? null : stringifyJson(link.metadata, '链接元数据'),
        link.createdAt,
        link.revokedAt,
        link.revokedReason,
      );
    }

    db.prepare('DELETE FROM revoked_tokens').run();
    const insertRevokedToken = db.prepare(
      'INSERT INTO revoked_tokens (token, issued_link_id, revoked_at) VALUES (?, ?, ?)',
    );
    for (const token of payload.revokedTokens) {
      insertRevokedToken.run(token.token, token.issuedLinkId, token.revokedAt);
    }

    db.prepare('DELETE FROM revocation_records').run();
    const insertRevocationRecord = db.prepare(
      `INSERT INTO revocation_records (
         seq, resource_type, resource_id, reason, revoked_at, request_id
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const record of payload.revocationRecords) {
      insertRevocationRecord.run(
        record.seq,
        record.resourceType,
        record.resourceId,
        record.reason,
        record.revokedAt,
        record.requestId,
      );
    }

    const updateDeletedConfig = db.prepare(
      `UPDATE config_subscriptions
       SET deleted_at = ?, deleted_reason = ?, deleted_request_id = ?, updated_at = ?
       WHERE id = ?`,
    );
    for (const deleted of payload.deletedConfigs) {
      const result = updateDeletedConfig.run(
        deleted.deletedAt,
        deleted.deletedReason,
        deleted.deletedRequestId,
        deleted.deletedAt,
        deleted.id,
      );
      if (Number(result.changes) !== 1) {
        throw new StorageError('NOT_FOUND', '可信状态记录引用的配置订阅不存在');
      }
    }
  }

  private readCredential(): RecoveryTrustedCredential | null {
    const row = this.core.db.prepare('SELECT * FROM admin_credentials WHERE id = 1').get();
    return row ? mapCredentialRow(row) : null;
  }

  private readSessions(): AdminSessionRecord[] {
    const rows = this.core.db
      .prepare('SELECT * FROM admin_sessions ORDER BY created_at ASC, id ASC')
      .all();
    return rows.map(mapSessionRow);
  }

  private readIssuedLinks(): IssuedLinkRecord[] {
    const rows = this.core.db
      .prepare('SELECT * FROM issued_links ORDER BY created_at ASC, id ASC')
      .all();
    return rows.map(mapIssuedLinkRow);
  }

  private readRevokedTokens(): RecoveryRevokedToken[] {
    const rows = this.core.db
      .prepare('SELECT token, issued_link_id, revoked_at FROM revoked_tokens ORDER BY token ASC')
      .all();
    return rows.map((row): RecoveryRevokedToken => ({
      token: rowString(row, 'token'),
      issuedLinkId: rowString(row, 'issued_link_id'),
      revokedAt: rowString(row, 'revoked_at'),
    }));
  }

  private readRevocationRecords(): RevocationRecord[] {
    const rows = this.core.db
      .prepare('SELECT * FROM revocation_records ORDER BY seq ASC')
      .all();
    return rows.map(mapRevocationRow);
  }

  private readDeletedConfigs(): RecoveryDeletedConfig[] {
    const rows = this.core.db
      .prepare(
        `SELECT id, deleted_at, deleted_reason, deleted_request_id
         FROM config_subscriptions
         WHERE deleted_at IS NOT NULL
         ORDER BY id ASC`,
      )
      .all();
    return rows.map((row): RecoveryDeletedConfig => {
      const deletedAt = rowNullableString(row, 'deleted_at');
      if (deletedAt === null) throw corruptError('配置订阅删除时间缺失');
      return {
        id: rowString(row, 'id'),
        deletedAt,
        deletedReason: rowNullableString(row, 'deleted_reason') ?? '',
        deletedRequestId: rowNullableString(row, 'deleted_request_id'),
      };
    });
  }
}
