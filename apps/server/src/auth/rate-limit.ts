import { LOGIN_LOCKOUT_SECONDS, LOGIN_MAX_FAILURES } from '@proxyhub/contracts';

export type RateLimitStatus =
  | { limited: false }
  | { limited: true; retryAfterSeconds: number };

export interface LoginRateLimiterOptions {
  maxFailures?: number;
  lockoutSeconds?: number;
  now?: () => number;
  maxEntries?: number;
}

interface AttemptState {
  failures: number;
  lockedUntil: number;
  updatedAt: number;
}

/**
 * 服务端登录限流（按客户端地址）：
 * - 连续失败达到阈值后锁定冷却时间，并立即返回限流；
 * - 锁定期间即使密码正确也按限流拒绝，冷却结束后重新计数；
 * - 登录成功清零该地址的失败记录。
 * 状态仅保存在进程内；凭据重置/改密后由 AuthService 清除。
 */
export class LoginRateLimiter {
  private readonly attempts = new Map<string, AttemptState>();
  private readonly maxFailures: number;
  private readonly lockoutMs: number;
  private readonly lockoutSeconds: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: LoginRateLimiterOptions = {}) {
    const maxFailures = options.maxFailures ?? LOGIN_MAX_FAILURES;
    const lockoutSeconds = options.lockoutSeconds ?? LOGIN_LOCKOUT_SECONDS;
    if (!Number.isSafeInteger(maxFailures) || maxFailures < 1) {
      throw new Error('登录失败阈值必须为正整数');
    }
    if (!Number.isSafeInteger(lockoutSeconds) || lockoutSeconds < 1) {
      throw new Error('登录锁定时间必须为正整数秒');
    }
    this.maxFailures = maxFailures;
    this.lockoutSeconds = lockoutSeconds;
    this.lockoutMs = lockoutSeconds * 1000;
    this.now = options.now ?? (() => Date.now());
    const maxEntries = options.maxEntries ?? 5000;
    this.maxEntries = Math.max(1, maxEntries);
  }

  check(key: string): RateLimitStatus {
    const state = this.attempts.get(key);
    if (state === undefined) return { limited: false };
    const current = this.now();
    if (state.lockedUntil > current) {
      return {
        limited: true,
        retryAfterSeconds: Math.max(1, Math.ceil((state.lockedUntil - current) / 1000)),
      };
    }
    if (state.lockedUntil > 0) {
      this.attempts.delete(key);
    }
    return { limited: false };
  }

  recordFailure(key: string): RateLimitStatus {
    const current = this.now();
    const existing = this.attempts.get(key);
    if (existing !== undefined && existing.lockedUntil > current) {
      return {
        limited: true,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.lockedUntil - current) / 1000)),
      };
    }
    const failures = (existing?.failures ?? 0) + 1;
    if (failures >= this.maxFailures) {
      this.ensureCapacity(key);
      this.attempts.set(key, {
        failures: 0,
        lockedUntil: current + this.lockoutMs,
        updatedAt: current,
      });
      return { limited: true, retryAfterSeconds: this.lockoutSeconds };
    }
    this.ensureCapacity(key);
    this.attempts.set(key, { failures, lockedUntil: 0, updatedAt: current });
    return { limited: false };
  }

  recordSuccess(key: string): void {
    this.attempts.delete(key);
  }

  clear(): void {
    this.attempts.clear();
  }

  private ensureCapacity(incomingKey: string): void {
    if (this.attempts.has(incomingKey) || this.attempts.size < this.maxEntries) return;
    const current = this.now();
    for (const [key, state] of this.attempts) {
      if (state.lockedUntil !== 0 && state.lockedUntil <= current) {
        this.attempts.delete(key);
      }
    }
    if (this.attempts.size < this.maxEntries) return;
    const oldest = this.attempts.keys().next();
    if (!oldest.done) this.attempts.delete(oldest.value);
  }
}
