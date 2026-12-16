import { createHash, randomBytes } from 'node:crypto';
import { ADMIN_SESSION_COOKIE_NAME, REMEMBER_LOGIN_SECONDS } from '@proxyhub/contracts';

const SESSION_TOKEN_BYTES = 32;
/** 32 字节随机数的 base64url 编码固定为 43 个字符。 */
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function generateSessionToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
}

/** 数据库中只保存令牌摘要；令牌明文仅出现在 HttpOnly Cookie 中。 */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** 从 Cookie 请求头读取管理会话令牌；格式异常时返回 null。 */
export function parseSessionToken(cookieHeader: string | undefined): string | null {
  if (cookieHeader === undefined || cookieHeader.trim() === '') return null;
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    if (name !== ADMIN_SESSION_COOKIE_NAME) continue;
    const value = part.slice(separator + 1).trim();
    return SESSION_TOKEN_PATTERN.test(value) ? value : null;
  }
  return null;
}

/**
 * 构造管理会话 Set-Cookie：
 * - 始终 Secure、HttpOnly、SameSite=Strict、Path=/；
 * - 勾选「保持登录 30 天」时带 Max-Age=2592000（从登录起固定 30 天，不续期）；
 * - 未勾选时不带 Max-Age/Expires，浏览器关闭即清除（服务端另有短期过期时间）。
 */
export function buildSessionCookie(token: string, remember: boolean): string {
  const attributes = [
    `${ADMIN_SESSION_COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Strict',
  ];
  if (remember) {
    attributes.push(`Max-Age=${REMEMBER_LOGIN_SECONDS}`);
  }
  return attributes.join('; ');
}

/** 退出登录、改密成功后立即让浏览器清除会话 Cookie。 */
export function buildClearSessionCookie(): string {
  return [
    `${ADMIN_SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Strict',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ].join('; ');
}
