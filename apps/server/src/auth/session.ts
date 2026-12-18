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
 * - HttpOnly、SameSite=Strict、Path=/ 固定；Secure 仅在 HTTPS/可信代理安全上下文下设置，
 *   纯 HTTP 部署不设置 Secure（否则浏览器不会回传 Cookie 导致登录失效）；
 * - 勾选「保持登录 30 天」时带 Max-Age=2592000（从登录起固定 30 天，不续期）；
 * - 未勾选时不带 Max-Age/Expires，浏览器关闭即清除（服务端另有短期过期时间）。
 *
 * 安全提示：纯 HTTP 下 Cookie 与订阅令牌明文传输，仅建议在受信任内网/私有网络/本机使用。
 */
export function buildSessionCookie(token: string, remember: boolean, secure = true): string {
  const attributes = [
    `${ADMIN_SESSION_COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
  ];
  if (secure) attributes.push('Secure');
  attributes.push('SameSite=Strict');
  if (remember) {
    attributes.push(`Max-Age=${REMEMBER_LOGIN_SECONDS}`);
  }
  return attributes.join('; ');
}

/** 退出登录、改密成功后立即让浏览器清除会话 Cookie。 */
export function buildClearSessionCookie(secure = true): string {
  const attributes = [
    `${ADMIN_SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
  ];
  if (secure) attributes.push('Secure');
  attributes.push(
    'SameSite=Strict',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  );
  return attributes.join('; ');
}

export interface SessionCookieSecurityOptions {
  /** 是否启用内置 HTTPS 监听。 */
  tlsEnabled?: boolean;
  /** 部署者指定的访问基址（http:// 或 https://，可带路径前缀）。 */
  publicBaseUrl?: string;
  /** 未配置基址时采用的请求协议（Fastify request.protocol；trustProxy 仅信任回环代理头）。 */
  requestProtocol?: string | null;
}

/**
 * 判断本次响应是否应设置 Secure Cookie：
 * 1. 启用内置 HTTPS → 始终 Secure；
 * 2. 配置了访问基址 → 以基址 scheme 为准（https 加 Secure、http 不加）；
 * 3. 未配置基址 → 取请求协议；Fastify 仅在直接 TLS 或回环可信代理转发时给出 https，
 *    不信任任意远端客户端伪造的 X-Forwarded-Proto。
 */
export function isSessionCookieSecure(options: SessionCookieSecurityOptions): boolean {
  if (options.tlsEnabled === true) return true;
  const baseUrl = options.publicBaseUrl?.trim();
  if (baseUrl !== undefined && baseUrl !== '') {
    try {
      const protocol = new URL(baseUrl).protocol;
      if (protocol === 'https:') return true;
      if (protocol === 'http:') return false;
    } catch {
      // 配置校验会拒绝非法基址；这里保守要求 Secure。
      return true;
    }
  }
  return options.requestProtocol?.toLowerCase() === 'https';
}
