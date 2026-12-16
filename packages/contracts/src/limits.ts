export const REGION_LIMIT_PRESETS = [1, 3, 5, 10] as const;
export const DEFAULT_REGION_LIMIT = 5;

/**
 * 每地区上限：正整数，且能被 Number.isSafeInteger 安全表示。
 * 首页偏好、每份配置订阅和每条已签发地址各存一份，互不同步；
 * 地址绑定的上限由服务端令牌决定，客户端不能通过修改链接参数改变上限。
 */
export type RegionLimit = number;

export function isValidRegionLimit(value: unknown): value is RegionLimit {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

const POSITIVE_INT_DIGITS = /^[1-9]\d*$/;

/**
 * 解析用户在自定义上限输入框中填写的文本。
 * 空、0、负数、小数、溢出或非法字符返回 null；调用方遇到 null 或取消时保留原值。
 */
export function parseRegionLimitInput(raw: string): RegionLimit | null {
  const trimmed = raw.trim();
  if (!POSITIVE_INT_DIGITS.test(trimmed)) return null;
  const value = Number(trimmed);
  return isValidRegionLimit(value) ? value : null;
}
