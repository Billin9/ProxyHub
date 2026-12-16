import { toTemplateBuffer, type TemplateSource } from './bytes.ts';
import { parseClashTemplate } from './clash.ts';
import {
  templateError,
  templateFailure,
  templateSuccess,
  type TemplateResult,
} from './errors.ts';
import {
  resolveTemplateLimits,
  type TemplateLimits,
  type TemplateParseOptions,
} from './limits.ts';
import { parseQxTemplate } from './qx.ts';
import type {
  InternalParsedTemplate,
  InternalTemplateTarget,
  ParsedTemplateInfo,
  TemplateByteSpan,
  TemplateFormat,
  TemplateTarget,
} from './types.ts';

export interface PreparedTemplateSource {
  bytes: Buffer;
  limits: TemplateLimits;
}

/** 统一转换输入、检查字节上限并解析解析上限配置。 */
export function prepareTemplateSource(
  source: TemplateSource,
  options: TemplateParseOptions = {},
): TemplateResult<PreparedTemplateSource> {
  const limits = resolveTemplateLimits(options.limits);
  let bytes: Buffer;
  try {
    bytes = toTemplateBuffer(source);
  } catch {
    return templateFailure(templateError('invalid_template', { reason: 'invalid_source' }));
  }
  if (bytes.length > limits.maxBytes) {
    return templateFailure(templateError('too_large', { limit: limits.maxBytes }));
  }
  return templateSuccess({ bytes, limits });
}

export function parseTemplateBytes(
  format: TemplateFormat,
  bytes: Buffer,
  limits: TemplateLimits,
): TemplateResult<InternalParsedTemplate> {
  if (format === 'clash') return parseClashTemplate(bytes, limits);
  if (format === 'qx') return parseQxTemplate(bytes, limits);
  return templateFailure(templateError('invalid_template', { reason: 'unsupported_format' }));
}

function cloneSpan(span: TemplateByteSpan): TemplateByteSpan {
  return { start: span.start, length: span.length };
}

function toPublicTarget(target: InternalTemplateTarget): TemplateTarget {
  return {
    targetId: target.targetId,
    label: target.label,
    provider: target.provider,
    tag: target.tag,
    line: target.line,
    maskedDomain: target.maskedDomain,
    byteSpan: cloneSpan(target.byteSpan),
  };
}

export function toParsedTemplateInfo(internal: InternalParsedTemplate): ParsedTemplateInfo {
  const targets = internal.targets.map(toPublicTarget);
  const single = targets.length === 1;
  return {
    format: internal.format,
    sha256: internal.sha256,
    sizeBytes: internal.sizeBytes,
    bom: internal.bom,
    lineEndings: internal.lineEndings,
    selectionMode: single ? 'auto_select' : 'multi_select',
    autoSelectedTargetId: single ? (targets[0]?.targetId ?? null) : null,
    targetCount: targets.length,
    targets,
    sourceCount: internal.sourceCount,
  };
}

/**
 * 解析 Clash / QX 模板：定位可替换项并按原文件字节给出范围。
 * 只解析文本，不执行模板脚本、不访问模板中的任何外部资源。
 */
export function parseTemplate(
  format: TemplateFormat,
  source: TemplateSource,
  options: TemplateParseOptions = {},
): TemplateResult<ParsedTemplateInfo> {
  const prepared = prepareTemplateSource(source, options);
  if (!prepared.ok) return prepared;
  const parsed = parseTemplateBytes(format, prepared.value.bytes, prepared.value.limits);
  if (!parsed.ok) return parsed;
  return templateSuccess(toParsedTemplateInfo(parsed.value));
}
