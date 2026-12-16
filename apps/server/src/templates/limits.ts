/**
 * 模板解析上限（PH27 压测复核后的首版默认值）：模板原始字节 4 MiB、
 * 可替换目标 500 个、YAML 嵌套深度 32；允许调用方按需覆盖。
 * 依据见 `apps/server/verification/load/RECORD.md`。
 */
export interface TemplateLimits {
  /** 模板原始字节上限。 */
  maxBytes: number;
  /** 可替换目标数量上限（Clash HTTP 集合数 / QX 有效 server_remote 行数）。 */
  maxTargets: number;
  /** YAML 结构嵌套深度上限（根映射为第 1 层）。 */
  maxParseDepth: number;
}

export const DEFAULT_TEMPLATE_LIMITS: Readonly<TemplateLimits> = Object.freeze({
  maxBytes: 4 * 1024 * 1024,
  maxTargets: 500,
  maxParseDepth: 32,
});

export interface TemplateParseOptions {
  limits?: Partial<TemplateLimits>;
}

export function resolveTemplateLimits(overrides: Partial<TemplateLimits> = {}): TemplateLimits {
  const merged: TemplateLimits = { ...DEFAULT_TEMPLATE_LIMITS };
  for (const key of Object.keys(DEFAULT_TEMPLATE_LIMITS) as Array<keyof TemplateLimits>) {
    const value = overrides[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`模板解析上限配置无效：${key}`);
    }
    merged[key] = value;
  }
  return merged;
}
