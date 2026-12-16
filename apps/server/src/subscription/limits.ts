/**
 * 订阅拉取与解析上限（PH27 压测复核后的首版默认值）。
 *
 * 实测依据：2,000 条合成候选订阅约 286 KiB（约 0.27 MiB），5,000 条上限保留 2.5 倍条目余量；
 * 下载 4 MiB / 解压 8 MiB 同时覆盖压缩传输并拦截体积炸弹；30 秒拉取超时小于
 * 模拟慢源 35 秒延迟，故障回归中慢源在 30 秒内失败并保留旧缓存；嵌套深度 32
 * 足以容纳节点字段结构。超限清单整份拒收且不覆盖旧缓存（见
 * `apps/server/verification/load/RECORD.md`）。仍允许调用方按部署需要覆盖。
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
