import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  REMEMBER_LOGIN_MS,
  DEFAULT_SESSION_TTL_MS,
  type AnonymousReason,
  type AuthApi,
  type AuthenticatedSession,
  type ChangePasswordInput,
  type LoginInput,
  type SessionStatus,
} from './types.ts';
import { ApiRequestError } from './errors.ts';

export const DEFAULT_MOCK_PASSWORD = 'proxyhub-demo';

export interface MockAuthOptions {
  /**
   * 初始会话状态：
   * - uninitialized：未设置管理密码
   * - anonymous：未登录（默认，reason=initial）
   * - authenticated：已登录
   * - expired：已有会话已到期，首次检查显示「登录已过期」
   */
  initialSession?: 'uninitialized' | 'anonymous' | 'authenticated' | 'expired';
  password?: string;
  rememberTtlMs?: number;
  sessionTtlMs?: number;
  maxLoginFailures?: number;
  rateLimitSeconds?: number;
  initialRateLimitSeconds?: number;
  now?: () => number;
}

export interface MockAuthControls {
  /** 模拟当前会话立即到期（触发订阅者收到 expired）。 */
  expireSession(): void;
  /** 未初始化时设置管理密码，供界面「重新检查」验证。 */
  initialize(password: string): void;
  getPassword(): string | null;
  isRateLimited(): boolean;
  resetRateLimit(): void;
}

export interface MockAuthApi extends AuthApi {
  readonly controls: MockAuthControls;
}

const MAX_TIMER_DELAY = 2_147_483_647;

interface SessionRecord {
  remember: boolean;
  startedAt: number;
  expiresAt: number;
}

/**
 * 管理认证的模拟实现：
 * - 只用管理密码登录，支持保持登录 30 天；
 * - 连续失败达到阈值后按 retryAfterSeconds 限流；
 * - 退出、改密与到期都会使会话失效并通知订阅者；
 * - 改密后旧会话全部失效，新密码立即可用。
 */
export function createMockAuthApi(options: MockAuthOptions = {}): MockAuthApi {
  const now = options.now ?? (() => Date.now());
  const rememberTtlMs = options.rememberTtlMs ?? REMEMBER_LOGIN_MS;
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const maxLoginFailures = options.maxLoginFailures ?? 3;
  const rateLimitSeconds = options.rateLimitSeconds ?? 30;
  const initial = options.initialSession ?? 'anonymous';

  let password: string | null =
    initial === 'uninitialized' ? null : options.password ?? DEFAULT_MOCK_PASSWORD;
  let lastReason: AnonymousReason = initial === 'expired' ? 'expired' : 'initial';
  let session: SessionRecord | null = null;
  if (initial === 'authenticated') {
    const startedAt = now();
    session = { remember: true, startedAt, expiresAt: startedAt + rememberTtlMs };
  }
  let failures = 0;
  let lockedUntil = 0;
  if (options.initialRateLimitSeconds !== undefined && options.initialRateLimitSeconds > 0) {
    lockedUntil = now() + options.initialRateLimitSeconds * 1000;
  }
  const listeners = new Set<(status: SessionStatus) => void>();
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearExpiryTimer = () => {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  };

  const currentStatus = (): SessionStatus => {
    if (password === null) return { state: 'uninitialized' };
    if (session === null) return { state: 'anonymous', reason: lastReason };
    return {
      state: 'authenticated',
      remember: session.remember,
      expiresAt: new Date(session.expiresAt).toISOString(),
    };
  };

  const notify = () => {
    const status = currentStatus();
    for (const listener of [...listeners]) listener(status);
  };

  const expireSessionInternal = () => {
    if (session === null) return;
    session = null;
    lastReason = 'expired';
    clearExpiryTimer();
    notify();
  };

  const expireIfNeeded = () => {
    if (password === null || session === null) return false;
    if (now() < session.expiresAt) return false;
    expireSessionInternal();
    return true;
  };

  const scheduleExpiry = () => {
    clearExpiryTimer();
    if (password === null || session === null) return;
    const remaining = session.expiresAt - now();
    if (remaining <= 0) {
      expireSessionInternal();
      return;
    }
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      if (password === null || session === null) return;
      if (now() >= session.expiresAt) expireSessionInternal();
      else scheduleExpiry();
    }, Math.min(remaining, MAX_TIMER_DELAY));
    const handle = expiryTimer as unknown as { unref?: () => void };
    if (typeof handle.unref === 'function') handle.unref();
  };

  if (session !== null) scheduleExpiry();

  const auth: AuthApi = {
    async getSession() {
      expireIfNeeded();
      return currentStatus();
    },

    async login(input: LoginInput) {
      if (password === null) {
        throw new ApiRequestError('UNAUTHORIZED', '尚未初始化管理密码', { status: 401 });
      }
      const current = now();
      if (lockedUntil > current) {
        const retryAfterSeconds = Math.max(1, Math.ceil((lockedUntil - current) / 1000));
        throw new ApiRequestError(
          'RATE_LIMITED',
          `登录尝试过于频繁，请在 ${retryAfterSeconds} 秒后重试。`,
          { status: 429, retryAfterSeconds },
        );
      }
      if (input.password !== password) {
        failures += 1;
        if (failures >= maxLoginFailures) {
          failures = 0;
          lockedUntil = current + rateLimitSeconds * 1000;
          throw new ApiRequestError(
            'RATE_LIMITED',
            `登录尝试过于频繁，请在 ${rateLimitSeconds} 秒后重试。`,
            { status: 429, retryAfterSeconds: rateLimitSeconds },
          );
        }
        throw new ApiRequestError('UNAUTHORIZED', '密码不正确', { status: 401 });
      }

      failures = 0;
      lockedUntil = 0;
      const ttl = input.remember ? rememberTtlMs : sessionTtlMs;
      session = {
        remember: input.remember,
        startedAt: current,
        expiresAt: current + ttl,
      };
      lastReason = 'initial';
      scheduleExpiry();
      const status = currentStatus();
      if (status.state !== 'authenticated') {
        throw new ApiRequestError('INTERNAL_ERROR', '无法创建会话', { status: 500 });
      }
      notify();
      return status as AuthenticatedSession;
    },

    async logout() {
      clearExpiryTimer();
      session = null;
      if (password !== null) lastReason = 'logged_out';
      notify();
    },

    async changePassword(input: ChangePasswordInput) {
      expireIfNeeded();
      if (password === null) {
        throw new ApiRequestError('UNAUTHORIZED', '尚未初始化管理密码', { status: 401 });
      }
      if (session === null) {
        throw new ApiRequestError('UNAUTHORIZED', '登录已过期，请重新登录', { status: 401 });
      }
      if (input.currentPassword !== password) {
        throw new ApiRequestError('UNAUTHORIZED', '当前密码不正确', { status: 401 });
      }
      if (input.newPassword.length < PASSWORD_MIN_LENGTH) {
        throw new ApiRequestError(
          'INVALID_REQUEST',
          `新密码至少需要 ${PASSWORD_MIN_LENGTH} 个字符`,
          { status: 400 },
        );
      }
      if (input.newPassword.length > PASSWORD_MAX_LENGTH) {
        throw new ApiRequestError(
          'INVALID_REQUEST',
          `新密码不能超过 ${PASSWORD_MAX_LENGTH} 个字符`,
          { status: 400 },
        );
      }
      if (input.newPassword === input.currentPassword) {
        throw new ApiRequestError('INVALID_REQUEST', '新密码不能与当前密码相同', { status: 400 });
      }
      password = input.newPassword;
      session = null;
      clearExpiryTimer();
      lastReason = 'password_changed';
      notify();
    },

    subscribeSession(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  const controls: MockAuthControls = {
    expireSession() {
      if (session === null) {
        lastReason = 'expired';
        notify();
        return;
      }
      session = null;
      lastReason = 'expired';
      clearExpiryTimer();
      notify();
    },
    initialize(newPassword: string) {
      if (password === null) {
        password = newPassword;
        lastReason = 'initial';
      }
    },
    getPassword() {
      return password;
    },
    isRateLimited() {
      return lockedUntil > now();
    },
    resetRateLimit() {
      failures = 0;
      lockedUntil = 0;
    },
  };

  return { ...auth, controls };
}
