import { randomUUID } from 'node:crypto';
import {
  DEFAULT_SESSION_TTL_MS,
  LOGIN_LOCKOUT_SECONDS,
  LOGIN_MAX_FAILURES,
  PASSWORD_MAX_LENGTH,
  REMEMBER_LOGIN_MS,
  type ApiErrorCode,
  type AuthenticatedSession,
  type ChangePasswordData,
  type LogoutData,
  type SessionStatus,
} from '@proxyhub/contracts';
import type {
  AdminCredentialRecord,
  AdminSessionRecord,
  ProxyHubStorage,
} from '../storage/index.ts';
import { passwordPolicyError, hashPassword, verifyPassword } from './password.ts';
import { LoginRateLimiter } from './rate-limit.ts';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  generateSessionToken,
  hashSessionToken,
  parseSessionToken,
} from './session.ts';

export class AuthError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details?: unknown;
  readonly retryAfterSeconds?: number;

  constructor(
    code: ApiErrorCode,
    status: number,
    message: string,
    options: { details?: unknown; retryAfterSeconds?: number } = {},
  ) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.status = status;
    this.details = options.details;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export interface AuthTuningOptions {
  /** 测试注入的虚拟时钟（毫秒时间戳），默认 Date.now。 */
  now?: () => number;
  /** 未勾选保持登录时的服务端会话有效期。 */
  sessionTtlMs?: number;
  /** 勾选保持登录时的会话有效期，不会超过 30 天。 */
  rememberTtlMs?: number;
  maxLoginFailures?: number;
  lockoutSeconds?: number;
}

export interface AuthServiceOptions extends AuthTuningOptions {
  storage: ProxyHubStorage;
}

export interface SessionCookieOptions {
  /** 是否设置 Cookie Secure 属性；默认 true，由路由按访问基址/请求协议显式传入。 */
  secure?: boolean;
}

export interface ResolvedAdminSession {
  session: AdminSessionRecord;
  tokenHash: string;
}

export type SessionResolution =
  | { ok: true; resolved: ResolvedAdminSession }
  | { ok: false; reason: 'uninitialized' | 'missing' | 'expired' | 'invalid' };

export type LoginResult = { session: AuthenticatedSession; cookie: string };
export type LogoutResult = { data: LogoutData; cookie: string };
export type ChangePasswordResult = { data: ChangePasswordData; cookie: string };

interface ParsedLoginInput {
  password: string;
  remember: boolean;
}

interface ParsedChangePasswordInput {
  currentPassword: string;
  newPassword: string;
}

function asRequestObject(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new AuthError('INVALID_REQUEST', 400, '请求内容无效');
  }
  return input as Record<string, unknown>;
}

function parseLoginInput(input: unknown): ParsedLoginInput {
  const body = asRequestObject(input);
  const password = body.password;
  if (typeof password !== 'string' || password.length === 0) {
    throw new AuthError('INVALID_REQUEST', 400, '请输入管理密码');
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    throw new AuthError('INVALID_REQUEST', 400, `管理密码不能超过 ${PASSWORD_MAX_LENGTH} 个字符`);
  }
  const rememberValue = body.remember;
  if (rememberValue !== undefined && typeof rememberValue !== 'boolean') {
    throw new AuthError('INVALID_REQUEST', 400, '保持登录选项必须为布尔值');
  }
  return { password, remember: rememberValue === true };
}

function parseChangePasswordInput(input: unknown): ParsedChangePasswordInput {
  const body = asRequestObject(input);
  const currentPassword = body.currentPassword;
  if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
    throw new AuthError('INVALID_REQUEST', 400, '请输入当前密码');
  }
  if (currentPassword.length > PASSWORD_MAX_LENGTH) {
    throw new AuthError('INVALID_REQUEST', 400, '当前密码无效');
  }
  const newPasswordValue = body.newPassword;
  if (newPasswordValue !== undefined && typeof newPasswordValue !== 'string') {
    throw new AuthError('INVALID_REQUEST', 400, '请输入新密码');
  }
  return { currentPassword, newPassword: newPasswordValue ?? '' };
}

function rateLimitedError(retryAfterSeconds: number): AuthError {
  return new AuthError(
    'RATE_LIMITED',
    429,
    `登录尝试过于频繁，请在 ${retryAfterSeconds} 秒后重试。`,
    { details: { retryAfterSeconds }, retryAfterSeconds },
  );
}

/**
 * 管理员认证服务：
 * - 密码校验使用 Argon2id 加盐哈希；未初始化时没有默认密码；
 * - 会话令牌只保存在 HttpOnly Cookie，数据库保存 SHA-256 摘要；
 * - 退出只撤销当前会话；改密在同一事务内更新凭据并撤销全部会话；
 * - 登录失败按客户端地址限流，改密/重置凭据后清除限流状态。
 */
export class AuthService {
  private readonly storage: ProxyHubStorage;
  private readonly now: () => number;
  private readonly sessionTtlMs: number;
  private readonly rememberTtlMs: number;
  private readonly rateLimiter: LoginRateLimiter;
  private credentialEpoch: string | null | undefined = undefined;

  constructor(options: AuthServiceOptions) {
    this.storage = options.storage;
    this.now = options.now ?? (() => Date.now());
    const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    const rememberTtlMs = Math.min(
      options.rememberTtlMs ?? REMEMBER_LOGIN_MS,
      REMEMBER_LOGIN_MS,
    );
    if (!Number.isFinite(sessionTtlMs) || sessionTtlMs <= 0) {
      throw new Error('会话有效期必须为正数毫秒');
    }
    if (!Number.isFinite(rememberTtlMs) || rememberTtlMs <= 0) {
      throw new Error('保持登录有效期必须为正数毫秒');
    }
    this.sessionTtlMs = sessionTtlMs;
    this.rememberTtlMs = rememberTtlMs;
    this.rateLimiter = new LoginRateLimiter({
      maxFailures: options.maxLoginFailures ?? LOGIN_MAX_FAILURES,
      lockoutSeconds: options.lockoutSeconds ?? LOGIN_LOCKOUT_SECONDS,
      now: this.now,
    });
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  /** 凭据变化（改密或宿主机重置）后清除进程内登录限流状态。 */
  private syncCredentialEpoch(credential: AdminCredentialRecord | null): void {
    const epoch = credential === null ? null : `${credential.updatedAt}:${credential.passwordHash}`;
    if (this.credentialEpoch !== undefined && this.credentialEpoch !== epoch && epoch !== null) {
      this.rateLimiter.clear();
    }
    this.credentialEpoch = epoch;
  }

  getSessionStatus(cookieHeader: string | undefined): SessionStatus {
    const resolution = this.resolveSession(cookieHeader);
    if (!resolution.ok) {
      if (resolution.reason === 'uninitialized') return { state: 'uninitialized' };
      if (resolution.reason === 'expired') return { state: 'anonymous', reason: 'expired' };
      return { state: 'anonymous', reason: 'initial' };
    }
    return {
      state: 'authenticated',
      remember: resolution.resolved.session.remember,
      expiresAt: resolution.resolved.session.expiresAt,
    };
  }

  resolveSession(cookieHeader: string | undefined): SessionResolution {
    const credential = this.storage.auth.getAdminCredential();
    this.syncCredentialEpoch(credential);
    if (credential === null) return { ok: false, reason: 'uninitialized' };
    const token = parseSessionToken(cookieHeader);
    if (token === null) return { ok: false, reason: 'missing' };
    const tokenHash = hashSessionToken(token);
    const nowIso = this.nowIso();
    const active = this.storage.auth.findActiveAdminSession({ tokenHash, at: nowIso });
    if (active !== null) {
      return { ok: true, resolved: { session: active, tokenHash } };
    }
    const record = this.storage.auth.findAdminSessionByTokenHash({ tokenHash });
    if (record !== null && record.expiresAt <= nowIso) {
      return { ok: false, reason: 'expired' };
    }
    return { ok: false, reason: 'invalid' };
  }

  async login(
    input: unknown,
    clientIp: string,
    cookieOptions: SessionCookieOptions = {},
  ): Promise<LoginResult> {
    const credential = this.storage.auth.getAdminCredential();
    this.syncCredentialEpoch(credential);
    if (credential === null) {
      throw new AuthError('UNAUTHORIZED', 401, '尚未初始化管理密码');
    }
    const parsed = parseLoginInput(input);

    const key = clientIp || 'unknown';
    const precheck = this.rateLimiter.check(key);
    if (precheck.limited) throw rateLimitedError(precheck.retryAfterSeconds);

    const matched = await verifyPassword(parsed.password, credential.passwordHash);
    if (!matched) {
      const status = this.rateLimiter.recordFailure(key);
      if (status.limited) throw rateLimitedError(status.retryAfterSeconds);
      throw new AuthError('UNAUTHORIZED', 401, '密码不正确');
    }
    this.rateLimiter.recordSuccess(key);

    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const ttlMs = parsed.remember ? this.rememberTtlMs : this.sessionTtlMs;
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);

    // 校验密码到创建会话之间若发生改密/重置，不保留用旧密码签发的会话。
    const created = this.storage.transaction((tx) => {
      const current = tx.auth.getAdminCredential();
      if (current === null || current.passwordHash !== credential.passwordHash) return null;
      return tx.auth.createAdminSession({
        id: randomUUID(),
        tokenHash,
        createdAt,
        expiresAt,
        remember: parsed.remember,
      });
    });
    if (created === null) {
      throw new AuthError('UNAUTHORIZED', 401, '密码不正确');
    }
    return {
      session: {
        state: 'authenticated',
        remember: created.remember,
        expiresAt: created.expiresAt,
      },
      cookie: buildSessionCookie(token, created.remember, cookieOptions.secure !== false),
    };
  }

  logout(
    resolved: ResolvedAdminSession,
    cookieOptions: SessionCookieOptions = {},
  ): LogoutResult {
    this.storage.auth.revokeAdminSession({
      sessionId: resolved.session.id,
      revokedAt: this.nowIso(),
    });
    return {
      data: { loggedOut: true },
      cookie: buildClearSessionCookie(cookieOptions.secure !== false),
    };
  }

  async changePassword(
    input: unknown,
    resolved: ResolvedAdminSession,
    cookieOptions: SessionCookieOptions = {},
  ): Promise<ChangePasswordResult> {
    const parsed = parseChangePasswordInput(input);
    const credential = this.storage.auth.getAdminCredential();
    this.syncCredentialEpoch(credential);
    if (credential === null) {
      throw new AuthError('UNAUTHORIZED', 401, '尚未初始化管理密码');
    }
    const matched = await verifyPassword(parsed.currentPassword, credential.passwordHash);
    if (!matched) {
      throw new AuthError('UNAUTHORIZED', 401, '当前密码不正确');
    }
    const policyError = passwordPolicyError(parsed.newPassword, '新密码');
    if (policyError !== null) {
      throw new AuthError('INVALID_REQUEST', 400, policyError);
    }
    if (parsed.newPassword === parsed.currentPassword) {
      throw new AuthError('INVALID_REQUEST', 400, '新密码不能与当前密码相同');
    }

    const newHash = await hashPassword(parsed.newPassword);
    const nowIso = this.nowIso();

    // 同一事务内核对会话仍有效、凭据未变化，再更新密码并撤销全部会话。
    const outcome = this.storage.transaction((tx) => {
      const current = tx.auth.getAdminCredential();
      if (current === null || current.passwordHash !== credential.passwordHash) return null;
      const active = tx.auth.findActiveAdminSession({
        tokenHash: resolved.tokenHash,
        at: nowIso,
      });
      if (active === null) return null;
      const result = tx.auth.setAdminCredential({
        passwordHash: newHash,
        updatedAt: nowIso,
      });
      return { revokedSessionCount: result.revokedSessionCount };
    });
    if (outcome === null) {
      throw new AuthError('UNAUTHORIZED', 401, '登录已失效，请重新登录');
    }

    this.rateLimiter.clear();
    this.credentialEpoch = `${nowIso}:${newHash}`;
    return {
      data: { changed: true, revokedSessionCount: outcome.revokedSessionCount },
      cookie: buildClearSessionCookie(cookieOptions.secure !== false),
    };
  }
}
