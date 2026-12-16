import {
  isValidRegionLimit,
  parseRegionLimitInput,
  type RegionLimit,
} from '@proxyhub/contracts';
import {
  REGION_LIMIT_ERROR_MESSAGE,
  type RegionLimitErrorInfo,
  type RegionLimitUpdateResult,
} from './types.ts';

export const INVALID_REGION_LIMIT_ERROR: RegionLimitErrorInfo = Object.freeze({
  code: 'INVALID_LIMIT',
  message: REGION_LIMIT_ERROR_MESSAGE,
});

/**
 * 校验并应用一次每地区上限调整。纯函数，不触发重新探测：
 * - 合法正整数（预设值或自定义数字，或仅含十进制正整数的文本）且与原值不同 → updated；
 * - 合法且与原值相同 → unchanged；
 * - null / undefined 表示取消 → cancelled，保留原值；
 * - 0、负数、小数、空串、溢出、非法文本或类型 → invalid，保留原值并返回 INVALID_LIMIT。
 */
export function updateRegionLimit(current: RegionLimit, rawInput: unknown): RegionLimitUpdateResult {
  if (!isValidRegionLimit(current)) {
    throw new RangeError(REGION_LIMIT_ERROR_MESSAGE);
  }
  if (rawInput === null || rawInput === undefined) {
    return { status: 'cancelled', limit: current, changed: false, error: null };
  }

  let next: RegionLimit | null = null;
  if (typeof rawInput === 'number') {
    next = isValidRegionLimit(rawInput) ? rawInput : null;
  } else if (typeof rawInput === 'string') {
    next = parseRegionLimitInput(rawInput);
  }
  if (next === null) {
    return {
      status: 'invalid',
      limit: current,
      changed: false,
      error: INVALID_REGION_LIMIT_ERROR,
    };
  }
  if (next === current) {
    return { status: 'unchanged', limit: current, changed: false, error: null };
  }
  return { status: 'updated', limit: next, changed: true, error: null };
}
