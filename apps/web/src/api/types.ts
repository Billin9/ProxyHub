import type { HomeApi } from '../regions/home/api.ts';
import type { SourcesApi } from '../regions/sources/api.ts';
import type { SubscriptionsApi } from '../regions/subscriptions/api.ts';

/** 「保持登录 30 天」对应的会话时长（毫秒）。 */
export const REMEMBER_LOGIN_DAYS = 30;
export const REMEMBER_LOGIN_MS = REMEMBER_LOGIN_DAYS * 24 * 60 * 60 * 1000;

/** 未保持登录时的会话时长（仅用于模拟接口，真实时长由服务端会话决定）。 */
export const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export type AnonymousReason = 'initial' | 'expired' | 'logged_out' | 'password_changed';

export type SessionStatus =
  | { state: 'uninitialized' }
  | { state: 'anonymous'; reason?: AnonymousReason }
  | { state: 'authenticated'; remember: boolean; expiresAt: string | null };

export type AuthenticatedSession = Extract<SessionStatus, { state: 'authenticated' }>;

export interface LoginInput {
  password: string;
  remember: boolean;
}

export interface ChangePasswordInput {
  currentPassword: string;
  newPassword: string;
}

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

/**
 * 管理认证接口边界。模拟实现见 `api/mockAuth.ts`；接入真实后端时可用
 * `GET /api/session`、`POST /api/sessions`、`DELETE /api/sessions/current`、
 * `PUT /api/password` 等管理接口实现同一接口（具体路径由后端任务登记到契约）。
 * 错误统一抛出 ApiRequestError：401 UNAUTHORIZED / 429 RATE_LIMITED（带 retryAfterSeconds）。
 */
export interface AuthApi {
  getSession(): Promise<SessionStatus>;
  login(input: LoginInput): Promise<AuthenticatedSession>;
  logout(): Promise<void>;
  changePassword(input: ChangePasswordInput): Promise<void>;
  /**
   * 可选：订阅会话变化（过期、改密、他处退出）。
   * 真实实现可在收到 401 或收到服务端事件时通知；返回取消订阅函数。
   */
  subscribeSession?(listener: (status: SessionStatus) => void): () => void;
}

/** 页面壳层依赖的完整接口集合；三个业务区域各自拥有独立的 API 边界。 */
export interface ProxyHubApi {
  auth: AuthApi;
  home: HomeApi;
  sources: SourcesApi;
  subscriptions: SubscriptionsApi;
}
