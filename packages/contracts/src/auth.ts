/** 管理会话 Cookie 名称；服务端只接受该 Cookie 中的会话令牌，不接受查询参数或请求头令牌。 */
export const ADMIN_SESSION_COOKIE_NAME = 'proxyhub_session';

/** 管理密码长度边界（按 JavaScript 字符串长度计，与前端输入限制一致）。 */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

/** 「保持登录 30 天」：从登录起固定保留 30 天，不随访问续期。 */
export const REMEMBER_LOGIN_DAYS = 30;
export const REMEMBER_LOGIN_SECONDS = REMEMBER_LOGIN_DAYS * 24 * 60 * 60;
export const REMEMBER_LOGIN_MS = REMEMBER_LOGIN_SECONDS * 1000;

/** 未勾选保持登录时的服务端会话有效期；浏览器侧使用会话 Cookie（关闭浏览器即清除）。 */
export const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** 登录限流默认值：连续失败达到阈值后锁定冷却时间。 */
export const LOGIN_MAX_FAILURES = 3;
export const LOGIN_LOCKOUT_SECONDS = 30;

export type AnonymousReason = 'initial' | 'expired' | 'logged_out' | 'password_changed';

export type SessionStatus =
  | { state: 'uninitialized' }
  | { state: 'anonymous'; reason?: AnonymousReason }
  | { state: 'authenticated'; remember: boolean; expiresAt: string };

export type AuthenticatedSession = Extract<SessionStatus, { state: 'authenticated' }>;

export interface LoginInput {
  password: string;
  remember: boolean;
}

export interface ChangePasswordInput {
  currentPassword: string;
  newPassword: string;
}

export interface LogoutData {
  loggedOut: true;
}

export interface ChangePasswordData {
  changed: true;
  /** 改密成功后一并失效的管理会话数量（含当前会话）。 */
  revokedSessionCount: number;
}
