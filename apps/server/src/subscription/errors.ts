/**
 * 订阅源拉取与解析的统一定义。
 *
 * 失败分类：
 * - 拉取阶段：链接非法、非 HTTPS、出站目标被拦截、DNS 失败、重定向被拒、HTTP 错误、
 *   超时、响应截断、网络/TLS 失败、编码或解压失败、体积超限。
 * - 解析阶段：YAML 结构损坏、清单结构无效、缺少 proxies、空列表、必填字段缺失、
 *   嵌套层级或条目数超限。
 *
 * 所有错误只包含固定中文提示与安全的 details（状态码、上限、索引、字段名等），
 * 不携带完整订阅链接、路径、查询令牌、凭据或原始响应片段。
 */
export const SUBSCRIPTION_ERROR_CODES = [
  'invalid_url',
  'insecure_scheme',
  'outbound_target_blocked',
  'dns_resolution_failed',
  'redirect_rejected',
  'http_error',
  'unsupported_encoding',
  'decompression_failed',
  'decompressed_too_large',
  'download_too_large',
  'timeout',
  'truncated_response',
  'network_error',
  'tls_error',
  'invalid_encoding',
  'invalid_yaml',
  'invalid_structure',
  'missing_proxies',
  'empty_list',
  'incomplete_node',
  'parse_depth_exceeded',
  'too_many_entries',
] as const;

export type SubscriptionErrorCode = (typeof SUBSCRIPTION_ERROR_CODES)[number];

export const SUBSCRIPTION_ERROR_MESSAGES: Readonly<Record<SubscriptionErrorCode, string>> = {
  invalid_url: '订阅链接无效',
  insecure_scheme: '订阅链接必须使用 HTTPS',
  outbound_target_blocked: '订阅地址指向不允许访问的网络地址',
  dns_resolution_failed: '订阅地址域名解析失败',
  redirect_rejected: '订阅源重定向不符合拉取规则，已拒绝跟随',
  http_error: '订阅源返回了错误状态',
  unsupported_encoding: '订阅源使用了不支持的压缩编码',
  decompression_failed: '订阅内容解压失败',
  decompressed_too_large: '订阅内容解压后超过体积上限',
  download_too_large: '订阅内容超过下载体积上限',
  timeout: '拉取订阅超时',
  truncated_response: '订阅响应被截断',
  network_error: '拉取订阅时网络连接失败',
  tls_error: '与订阅源建立安全连接失败',
  invalid_encoding: '订阅内容不是有效的 UTF-8 文本',
  invalid_yaml: '订阅内容不是有效的 YAML',
  invalid_structure: '订阅清单结构无效',
  missing_proxies: '订阅清单缺少 proxies 列表',
  empty_list: '订阅清单为空',
  incomplete_node: '订阅清单存在缺少必填字段的节点',
  parse_depth_exceeded: '订阅清单嵌套层级超过上限',
  too_many_entries: '订阅清单条目数超过上限',
};

export type SubscriptionErrorDetails = Readonly<Record<string, string | number | boolean | null>>;

export interface SubscriptionError {
  code: SubscriptionErrorCode;
  message: string;
  details?: SubscriptionErrorDetails;
}

export type SubscriptionResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: SubscriptionError };

export function subscriptionError(
  code: SubscriptionErrorCode,
  details?: SubscriptionErrorDetails,
): SubscriptionError {
  const error: SubscriptionError = { code, message: SUBSCRIPTION_ERROR_MESSAGES[code] };
  if (details !== undefined) {
    return { ...error, details };
  }
  return error;
}

export function failure<T>(error: SubscriptionError): SubscriptionResult<T> {
  return { ok: false, error };
}

export function success<T>(value: T): SubscriptionResult<T> {
  return { ok: true, value };
}
