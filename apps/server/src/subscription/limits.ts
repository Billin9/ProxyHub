/**
 * 订阅拉取与解析上限的初始值。
 *
 * 设计方案要求「下载体积、解压后体积、解析深度、条目数和整轮时间均须设上限，
 * 具体值待基准测试」。此处提供保守的默认值并允许调用方覆盖；
 * 最终调整由 PH27 实测后确定，不在此处硬编码为不可变配置。
 */
export interface SubscriptionLimits {
  /** 单次拉取总超时（含 DNS 校验、连接、响应与解压），毫秒。需小于模拟慢源 35 秒延迟。 */
  timeoutMs: number;
  /** 响应体原始字节上限（压缩前/传输中）。 */
  maxDownloadBytes: number;
  /** 解压后的正文 UTF-8 字节上限。 */
  maxDecompressedBytes: number;
  /** 允许的 proxies 条目数上限。 */
  maxEntries: number;
  /** YAML 结构嵌套深度上限（根映射为第 1 层）。 */
  maxParseDepth: number;
}

export const DEFAULT_SUBSCRIPTION_LIMITS: Readonly<SubscriptionLimits> = Object.freeze({
  timeoutMs: 30_000,
  maxDownloadBytes: 4 * 1024 * 1024,
  maxDecompressedBytes: 8 * 1024 * 1024,
  maxEntries: 5_000,
  maxParseDepth: 32,
});

export function resolveSubscriptionLimits(
  overrides: Partial<SubscriptionLimits> = {},
): SubscriptionLimits {
  const merged: SubscriptionLimits = { ...DEFAULT_SUBSCRIPTION_LIMITS };
  for (const key of Object.keys(DEFAULT_SUBSCRIPTION_LIMITS) as Array<keyof SubscriptionLimits>) {
    const value = overrides[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`订阅上限配置无效：${key}`);
    }
    merged[key] = value;
  }
  return merged;
}
