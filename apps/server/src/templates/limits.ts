/**
 * 模板解析上限的初始值。设计文档要求模板解析也有体积、解析深度与条目上限，
 * 具体值待基准测试（PH27）后调整；此处给出保守默认值，允许调用方覆盖。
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
