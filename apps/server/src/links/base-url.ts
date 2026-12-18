import type { IssuedLinkKind } from '../storage/index.ts';
import { LinkError } from './errors.ts';
import { isUsableLinkToken } from './tokens.ts';

/**
 * 四类订阅地址的独立路径（均在管理接口 `/api/*` 之外）：
 * - 快捷节点订阅：Clash Provider → /sub/clash/<token>，QX Server Remote → /sub/qx/<token>
 * - 完整配置：/sub/config/<token>
 * - 配置专属节点订阅：/sub/provider/<token>
 * - Shadowrocket 单节点：/sub/rocket/<token>
 */
export const SUBSCRIPTION_PREFIX = '/sub';

export const LINK_PATH_SEGMENTS: Readonly<Record<IssuedLinkKind, string>> = {
  quick_provider: 'clash',
  quick_server_remote: 'qx',
  config_subscription: 'config',
  config_provider: 'provider',
  shadowrocket_node: 'rocket',
};

export const SUBSCRIPTION_ROUTE_PATHS: Readonly<Record<IssuedLinkKind, string>> = {
  quick_provider: '/sub/clash/:token',
  quick_server_remote: '/sub/qx/:token',
  config_subscription: '/sub/config/:token',
  config_provider: '/sub/provider/:token',
  shadowrocket_node: '/sub/rocket/:token',
};

/** 敏感响应（订阅内容、令牌与配置）统一禁止缓存。 */
export const SENSITIVE_RESPONSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
});

/**
 * 校验并规范化部署者指定的访问基址（默认 HTTP，可选 HTTPS）：
 * - 仅接受 http:// 与 https://，不允许凭据、查询参数、片段或空白/控制字符；
 * - 允许路径前缀（如 http://192.168.1.10:8080/proxyhub 或 https://example.com/proxyhub），去掉末尾斜杠；
 * - 返回规范化字符串（主机小写、默认端口省略）。
 */
export function normalizeTrustedBaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new LinkError('INVALID_BASE_URL', '访问基址无效');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new LinkError('INVALID_BASE_URL', '访问基址不能为空');
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new LinkError('INVALID_BASE_URL', '访问基址包含无效字符');
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new LinkError('INVALID_BASE_URL', '访问基址格式无效');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new LinkError('INVALID_BASE_URL', '访问基址仅支持 http:// 或 https://');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new LinkError('INVALID_BASE_URL', '访问基址不能包含凭据');
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new LinkError('INVALID_BASE_URL', '访问基址不能包含查询参数或片段');
  }
  if (url.hostname.length === 0) {
    throw new LinkError('INVALID_BASE_URL', '访问基址缺少主机名');
  }
  const pathname = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  if (pathname.includes('//')) {
    throw new LinkError('INVALID_BASE_URL', '访问基址路径无效');
  }
  return `${url.origin}${pathname}`;
}

export function buildSubscriptionPath(kind: IssuedLinkKind, token: string): string {
  if (!isUsableLinkToken(token)) {
    throw new LinkError('INVALID_REQUEST', '链接令牌无效');
  }
  return `${SUBSCRIPTION_PREFIX}/${LINK_PATH_SEGMENTS[kind]}/${token}`;
}

/** 使用访问基址与令牌生成订阅地址；其他链接参数一律不由客户端提供。 */
export function buildSubscriptionUrl(
  baseUrl: string,
  kind: IssuedLinkKind,
  token: string,
): string {
  const normalized = normalizeTrustedBaseUrl(baseUrl);
  return `${normalized}${buildSubscriptionPath(kind, token)}`;
}

/**
 * 从访问基址提取路径前缀（无前缀返回空串）。
 * 反向代理可能保留或剥离该前缀，订阅路由同时匹配两种路径。
 */
export function subscriptionBasePath(baseUrl: string | null | undefined): string {
  if (baseUrl === null || baseUrl === undefined) return '';
  try {
    const url = new URL(normalizeTrustedBaseUrl(baseUrl));
    const pathname = url.pathname.replace(/\/+$/, '');
    return pathname === '/' ? '' : pathname;
  } catch {
    return '';
  }
}

/** 判断请求路径是否属于订阅地址命名空间（不属于 `/api/*` 管理接口）。 */
export function isSubscriptionPath(url: string, basePath = ''): boolean {
  const pathname = url.split('?')[0]?.split('#')[0] ?? url;
  const prefix = basePath === '/' ? '' : basePath.replace(/\/+$/, '');
  if (
    prefix.length > 0 &&
    (pathname === `${prefix}${SUBSCRIPTION_PREFIX}` ||
      pathname.startsWith(`${prefix}${SUBSCRIPTION_PREFIX}/`))
  ) {
    return true;
  }
  return pathname === SUBSCRIPTION_PREFIX || pathname.startsWith(`${SUBSCRIPTION_PREFIX}/`);
}

/** 日志脱敏：隐藏订阅路径中的令牌以及常见令牌/凭据查询参数。 */
export function redactSensitiveUrl(url: string): string {
  let result = String(url);
  result = result.replace(
    /(\/sub\/[A-Za-z0-9_-]+\/)[^\s?#]*/g,
    '$1[REDACTED]',
  );
  result = result.replace(
    /([?&](?:token|access_token|key|api_key|secret|password|pwd|auth)=)[^&#\s]*/gi,
    '$1[REDACTED]',
  );
  return result;
}

/** 日志文本脱敏：隐藏订阅路径令牌、查询凭据与 Bearer 令牌。 */
export function redactSensitiveText(text: string): string {
  let result = String(text);
  result = result.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  result = result.replace(/(\/sub\/[A-Za-z0-9_-]+\/)[^\s?#"'<>]*/gi, '$1[REDACTED]');
  result = result.replace(
    /([?&](?:token|access_token|key|api_key|secret|password|pwd|auth)=)[^&#\s"'<>]*/gi,
    '$1[REDACTED]',
  );
  return result;
}
