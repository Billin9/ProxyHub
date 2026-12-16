import { StorageError } from '../storage/index.ts';

function validationError(message: string): StorageError {
  return new StorageError('VALIDATION_ERROR', message);
}

/** 与存储层保持一致的名称规范化：去掉首尾空格后非空且不含控制字符。 */
export function normalizeSourceName(value: unknown): string {
  if (typeof value !== 'string') throw validationError('订阅名称不能为空');
  const trimmed = value.trim();
  if (trimmed.length === 0) throw validationError('订阅名称不能为空');
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw validationError('订阅名称包含无效字符');
  return trimmed;
}

/** 订阅链接只允许有效的 HTTPS 绝对地址；保留原始路径与查询参数，不做改写。 */
export function normalizeSubscriptionUrl(value: unknown): string {
  if (typeof value !== 'string') throw validationError('订阅链接不能为空');
  const trimmed = value.trim();
  if (trimmed.length === 0) throw validationError('订阅链接不能为空');
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw validationError('订阅链接包含无效字符');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw validationError('订阅链接必须为有效的 HTTPS 地址');
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.length === 0) {
    throw validationError('订阅链接必须为有效的 HTTPS 地址');
  }
  return trimmed;
}
