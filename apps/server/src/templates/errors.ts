/**
 * 模板解析、预览与替换的错误定义。
 *
 * 四类阻止保存的模板原因（与验收 03 / fixtures/templates/index.json 对应）：
 * - no_target：没有可替换的 HTTP 集合 url 或有效 server_remote 行。
 * - duplicate_key：Clash 重复键或 QX 同一 server_remote 行内重复键。
 * - shared_reference_ambiguity：Clash YAML 锚点/别名共享引用。
 * - sensitive_headers：Clash HTTP 代理集合携带可能转发凭据的请求头。
 *
 * 错误消息与 details 只含固定中文提示与非敏感元数据（行号、上限、头部名称等），
 * 不回显完整 URL、路径、查询参数、令牌、凭据或模板原始片段。
 */
export const TEMPLATE_REJECT_REASONS = [
  'no_target',
  'duplicate_key',
  'shared_reference_ambiguity',
  'sensitive_headers',
] as const;

export type TemplateRejectReason = (typeof TEMPLATE_REJECT_REASONS)[number];

export const TEMPLATE_ERROR_CODES = [
  ...TEMPLATE_REJECT_REASONS,
  'target_required',
  'unknown_target',
  'invalid_replacement_url',
  'invalid_encoding',
  'invalid_template',
  'too_large',
  'too_many_targets',
  'parse_depth_exceeded',
  'verification_failed',
] as const;

export type TemplateErrorCode = (typeof TEMPLATE_ERROR_CODES)[number];

export const TEMPLATE_ERROR_MESSAGES: Readonly<Record<TemplateErrorCode, string>> = {
  no_target: '模板中没有可替换的地址',
  duplicate_key: '模板中存在重复键，无法确定要替换的地址',
  shared_reference_ambiguity: '模板使用了 YAML 锚点或别名共享引用，替换地址可能影响其他位置',
  sensitive_headers: '模板中的代理集合包含可能转发凭据的请求头，已阻止保存',
  target_required: '模板包含多个可替换地址，请选择一个替换项',
  unknown_target: '所选替换项在模板中不存在',
  invalid_replacement_url: '替换地址不符合模板格式要求',
  invalid_encoding: '模板内容不是有效的 UTF-8 文本',
  invalid_template: '模板结构无效',
  too_large: '模板内容超过大小上限',
  too_many_targets: '模板中的可替换项数量超过上限',
  parse_depth_exceeded: '模板解析嵌套层级超过上限',
  verification_failed: '替换后的模板未通过重解析校验',
};

export type TemplateErrorDetails = Readonly<Record<string, string | number | boolean | null>>;

export interface TemplateError {
  code: TemplateErrorCode;
  message: string;
  details?: TemplateErrorDetails;
}

export type TemplateResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: TemplateError };

const REJECT_REASON_SET: ReadonlySet<string> = new Set(TEMPLATE_REJECT_REASONS);

export function isTemplateRejectReason(code: string): code is TemplateRejectReason {
  return REJECT_REASON_SET.has(code);
}

export function templateError(
  code: TemplateErrorCode,
  details?: TemplateErrorDetails,
): TemplateError {
  const error: TemplateError = { code, message: TEMPLATE_ERROR_MESSAGES[code] };
  if (details !== undefined) {
    return { ...error, details };
  }
  return error;
}

export function templateFailure<T>(error: TemplateError): TemplateResult<T> {
  return { ok: false, error };
}

export function templateSuccess<T>(value: T): TemplateResult<T> {
  return { ok: true, value };
}
