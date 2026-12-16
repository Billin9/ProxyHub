import { randomUUID } from 'node:crypto';
import type { StorageCore } from './core.ts';
import {
  type Row,
  rowBool,
  rowNullableString,
  rowString,
} from './database.ts';
import { StorageError } from './errors.ts';
import type {
  AdminCredentialRecord,
  AdminSessionRecord,
  CreateAdminSessionInput,
  SetAdminCredentialResult,
} from './types.ts';
import {
  assertSafeId,
  normalizeIso,
  normalizeSecretOrToken,
  nowIso,
  validationError,
} from './validation.ts';

export interface SetAdminCredentialInput {
  passwordHash: string;
  updatedAt?: string;
}

export interface FindActiveAdminSessionInput {
  tokenHash: string;
  at?: string;
}

export interface RevokeAdminSessionInput {
  sessionId: string;
  revokedAt?: string;
}

export interface FindAdminSessionByTokenHashInput {
  tokenHash: string;
}

function mapCredentialRow(row: Row): AdminCredentialRecord {
  return {
    passwordHash: rowString(row, 'password_hash'),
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

export class AuthRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  getAdminCredential(): AdminCredentialRecord | null {
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM admin_credentials WHERE id = 1').get();
      return row ? mapCredentialRow(row) : null;
    });
  }

  /** 设置或修改管理密码哈希；同一事务内撤销全部管理会话。 */
  setAdminCredential(input: SetAdminCredentialInput): SetAdminCredentialResult {
    const passwordHash = normalizeSecretOrToken(input.passwordHash, '密码哈希');
    const updatedAt = normalizeIso(input.updatedAt ?? nowIso(), '更新时间');

    return this.core.db.transaction(() => {
      this.core.db
        .prepare(
          `INSERT INTO admin_credentials (id, password_hash, updated_at)
           VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             password_hash = excluded.password_hash,
             updated_at = excluded.updated_at`,
        )
        .run(passwordHash, updatedAt);
      const revoked = this.core.db
        .prepare('UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL')
        .run(updatedAt);
      const credential = this.requireCredential();
      return { credential, revokedSessionCount: Number(revoked.changes) };
    });
  }

  createAdminSession(input: CreateAdminSessionInput): AdminSessionRecord {
    const id = assertSafeId(input.id ?? randomUUID(), '会话标识');
    const tokenHash = normalizeSecretOrToken(input.tokenHash, '会话令牌摘要');
    const createdAt = normalizeIso(input.createdAt ?? nowIso(), '创建时间');
    const expiresAt = normalizeIso(input.expiresAt, '过期时间');
    if (input.remember !== undefined && typeof input.remember !== 'boolean') {
      throw validationError('保持登录标记必须为布尔值');
    }
    const remember = input.remember === true;
    if (expiresAt <= createdAt) {
      throw validationError('会话过期时间必须晚于创建时间');
    }

    return this.core.db.transaction(() => {
      if (this.core.db.prepare('SELECT id FROM admin_sessions WHERE id = ?').get(id)) {
        throw new StorageError('ALREADY_EXISTS', '会话标识已存在');
      }
      if (this.core.db.prepare('SELECT id FROM admin_sessions WHERE token_hash = ?').get(tokenHash)) {
        throw new StorageError('ALREADY_EXISTS', '会话令牌摘要已存在');
      }
      this.core.db
        .prepare(
          `INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, remember, revoked_at)
           VALUES (?, ?, ?, ?, ?, NULL)`,
        )
        .run(id, tokenHash, createdAt, expiresAt, remember ? 1 : 0);
      return this.requireSession(id);
    });
  }

  getAdminSession(sessionId: string): AdminSessionRecord | null {
    const id = assertSafeId(sessionId, '会话标识');
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM admin_sessions WHERE id = ?').get(id);
      return row ? mapSessionRow(row) : null;
    });
  }

  /** 未撤销且未过期时返回会话；会话过期或撤销后立即失效。 */
  findActiveAdminSession(input: FindActiveAdminSessionInput): AdminSessionRecord | null {
    const tokenHash = normalizeSecretOrToken(input.tokenHash, '会话令牌摘要');
    const at = normalizeIso(input.at ?? nowIso(), '校验时间');
    return this.core.db.read(() => {
      const row = this.core.db
        .prepare(
          `SELECT * FROM admin_sessions
           WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
        )
        .get(tokenHash, at);
      return row ? mapSessionRow(row) : null;
    });
  }

  /** 按令牌摘要查找会话（不区分是否过期或撤销），仅用于向界面说明失效原因。 */
  findAdminSessionByTokenHash(input: FindAdminSessionByTokenHashInput): AdminSessionRecord | null {
    const tokenHash = normalizeSecretOrToken(input.tokenHash, '会话令牌摘要');
    return this.core.db.read(() => {
      const row = this.core.db
        .prepare('SELECT * FROM admin_sessions WHERE token_hash = ?')
        .get(tokenHash);
      return row ? mapSessionRow(row) : null;
    });
  }

  listAdminSessions(options: { includeRevoked?: boolean } = {}): AdminSessionRecord[] {
    return this.core.db.read(() => {
      const rows =
        options.includeRevoked === true
          ? this.core.db.prepare('SELECT * FROM admin_sessions ORDER BY created_at ASC, id ASC').all()
          : this.core.db
              .prepare('SELECT * FROM admin_sessions WHERE revoked_at IS NULL ORDER BY created_at ASC, id ASC')
              .all();
      return rows.map(mapSessionRow);
    });
  }

  /** 退出登录：只撤销当前会话，重复调用保持首次撤销时间。 */
  revokeAdminSession(input: RevokeAdminSessionInput): AdminSessionRecord {
    const sessionId = assertSafeId(input.sessionId, '会话标识');
    const revokedAt = normalizeIso(input.revokedAt ?? nowIso(), '撤销时间');
    return this.core.db.transaction(() => {
      const row = this.core.db.prepare('SELECT * FROM admin_sessions WHERE id = ?').get(sessionId);
      if (!row) throw new StorageError('NOT_FOUND', '会话不存在');
      if (rowNullableString(row, 'revoked_at') === null) {
        this.core.db
          .prepare('UPDATE admin_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
          .run(revokedAt, sessionId);
      }
      return this.requireSession(sessionId);
    });
  }

  revokeAllAdminSessions(revokedAtInput?: string): number {
    const revokedAt = normalizeIso(revokedAtInput ?? nowIso(), '撤销时间');
    return this.core.db.transaction(() => {
      const result = this.core.db
        .prepare('UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL')
        .run(revokedAt);
      return Number(result.changes);
    });
  }

  private requireCredential(): AdminCredentialRecord {
    const row = this.core.db.prepare('SELECT * FROM admin_credentials WHERE id = 1').get();
    if (!row) throw new StorageError('NOT_FOUND', '管理凭据不存在');
    return mapCredentialRow(row);
  }

  private requireSession(sessionId: string): AdminSessionRecord {
    const row = this.core.db.prepare('SELECT * FROM admin_sessions WHERE id = ?').get(sessionId);
    if (!row) throw new StorageError('NOT_FOUND', '会话不存在');
    return mapSessionRow(row);
  }
}
