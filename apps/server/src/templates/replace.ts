import { maskHostname, sha256Hex, type TemplateSource } from './bytes.ts';
import {
  templateError,
  templateFailure,
  templateSuccess,
  type TemplateError,
  type TemplateResult,
} from './errors.ts';
import type { TemplateParseOptions } from './limits.ts';
import { parseTemplateBytes, prepareTemplateSource } from './parse.ts';
import type {
  InternalParsedTemplate,
  InternalTemplateTarget,
  TemplateFormat,
  TemplateReplacementResult,
  TemplateScalarQuote,
} from './types.ts';

const URL_WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/;

function invalidReplacementUrl(reason: string): TemplateError {
  return templateError('invalid_replacement_url', { reason });
}

/**
 * 校验替换地址能否安全写入模板的原始标量上下文。
 * 新地址必须是 HTTPS、不含空白/控制字符与用户信息，且不含会破坏原引号或参数分隔的字符。
 */
function validateReplacementUrl(
  newUrl: string,
  format: TemplateFormat,
  quote: TemplateScalarQuote | null,
): TemplateError | null {
  if (typeof newUrl !== 'string' || newUrl.length === 0) {
    return invalidReplacementUrl('empty');
  }
  if (URL_WHITESPACE_OR_CONTROL.test(newUrl)) {
    return invalidReplacementUrl('whitespace_or_control');
  }
  if (newUrl.includes('\\')) {
    return invalidReplacementUrl('invalid_character');
  }
  let parsed: URL;
  try {
    parsed = new URL(newUrl);
  } catch {
    return invalidReplacementUrl('invalid_url');
  }
  if (parsed.protocol !== 'https:') {
    return invalidReplacementUrl('insecure_scheme');
  }
  if (parsed.hostname.length === 0) {
    return invalidReplacementUrl('invalid_url');
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return invalidReplacementUrl('credentials_in_url');
  }
  if (format === 'qx') {
    if (newUrl.includes(',')) {
      return invalidReplacementUrl('comma_not_allowed');
    }
    return null;
  }
  if (quote === null) {
    return invalidReplacementUrl('invalid_context');
  }
  if (quote === 'single' && newUrl.includes("'")) {
    return invalidReplacementUrl('incompatible_quotes');
  }
  if (quote === 'double' && newUrl.includes('"')) {
    return invalidReplacementUrl('incompatible_quotes');
  }
  if (quote === 'plain' && /[,{}\[\]#]/.test(newUrl)) {
    return invalidReplacementUrl('incompatible_plain_scalar');
  }
  return null;
}

function targetsConsistentAfterReplace(
  original: InternalParsedTemplate,
  reparsed: InternalParsedTemplate,
  selected: InternalTemplateTarget,
  newUrl: string,
  newHostname: string,
  replacementByteLength: number,
): boolean {
  if (
    original.format !== reparsed.format ||
    original.bom !== reparsed.bom ||
    original.lineEndings !== reparsed.lineEndings ||
    original.sourceCount !== reparsed.sourceCount ||
    original.targets.length !== reparsed.targets.length
  ) {
    return false;
  }
  const originalSpan = selected.byteSpan;
  const delta = replacementByteLength - originalSpan.length;
  for (let index = 0; index < original.targets.length; index += 1) {
    const before = original.targets[index]!;
    const after = reparsed.targets[index]!;
    if (
      before.targetId !== after.targetId ||
      before.label !== after.label ||
      before.provider !== after.provider ||
      before.tag !== after.tag ||
      before.line !== after.line ||
      before.quote !== after.quote
    ) {
      return false;
    }
    if (before.targetId === selected.targetId) {
      if (
        after.url !== newUrl ||
        after.hostname !== newHostname ||
        after.maskedDomain !== maskHostname(newHostname) ||
        after.byteSpan.start !== before.byteSpan.start ||
        after.byteSpan.length !== replacementByteLength
      ) {
        return false;
      }
      continue;
    }
    if (
      after.url !== before.url ||
      after.hostname !== before.hostname ||
      after.maskedDomain !== before.maskedDomain ||
      after.byteSpan.length !== before.byteSpan.length
    ) {
      return false;
    }
    const expectedStart =
      before.byteSpan.start > originalSpan.start
        ? before.byteSpan.start + delta
        : before.byteSpan.start;
    if (after.byteSpan.start !== expectedStart) return false;
  }
  return true;
}

/**
 * 按原文件字节范围替换唯一选中目标的 URL，保留 BOM、换行、引号、注释、参数、
 * 备用源、策略、DNS 与 Clash 的 path 等全部其余字节；替换后重新解析并核对其余内容不变。
 */
export function replaceTemplateTarget(
  format: TemplateFormat,
  source: TemplateSource,
  targetId: string,
  newUrl: string,
  options: TemplateParseOptions = {},
): TemplateResult<TemplateReplacementResult> {
  const prepared = prepareTemplateSource(source, options);
  if (!prepared.ok) return prepared;
  const { bytes: originalBytes, limits } = prepared.value;

  const originalResult = parseTemplateBytes(format, originalBytes, limits);
  if (!originalResult.ok) return originalResult;
  const original = originalResult.value;

  const selected = original.targets.find((target) => target.targetId === targetId);
  if (!selected) {
    return templateFailure(templateError('unknown_target'));
  }

  const urlError = validateReplacementUrl(newUrl, format, selected.quote);
  if (urlError) {
    return templateFailure(urlError);
  }
  const parsedNewUrl = new URL(newUrl);
  const replacementBytes = Buffer.from(newUrl, 'utf8');
  const originalSpan = selected.byteSpan;
  const outputLength = originalBytes.length - originalSpan.length + replacementBytes.length;
  if (outputLength > limits.maxBytes) {
    return templateFailure(templateError('too_large', { limit: limits.maxBytes }));
  }

  const prefix = originalBytes.subarray(0, originalSpan.start);
  const suffix = originalBytes.subarray(originalSpan.start + originalSpan.length);
  const output = Buffer.concat([prefix, replacementBytes, suffix]);

  const otherBytesUnchanged =
    Buffer.compare(output.subarray(0, originalSpan.start), prefix) === 0 &&
    Buffer.compare(
      output.subarray(originalSpan.start, originalSpan.start + replacementBytes.length),
      replacementBytes,
    ) === 0 &&
    Buffer.compare(output.subarray(originalSpan.start + replacementBytes.length), suffix) === 0;
  if (!otherBytesUnchanged) {
    return templateFailure(templateError('verification_failed', { reason: 'bytes_changed' }));
  }

  const reparsedResult = parseTemplateBytes(format, output, limits);
  if (!reparsedResult.ok) {
    return templateFailure(
      templateError('verification_failed', { reason: reparsedResult.error.code }),
    );
  }
  const reparsed = reparsedResult.value;
  if (
    !targetsConsistentAfterReplace(
      original,
      reparsed,
      selected,
      newUrl,
      parsedNewUrl.hostname,
      replacementBytes.length,
    )
  ) {
    return templateFailure(templateError('verification_failed', { reason: 'targets_changed' }));
  }

  return templateSuccess({
    bytes: output,
    report: {
      format,
      targetId: selected.targetId,
      originalByteSpan: { start: originalSpan.start, length: originalSpan.length },
      replacementByteLength: replacementBytes.length,
      originalByteLength: originalBytes.length,
      outputByteLength: output.length,
      outputSha256: sha256Hex(output),
      verification: {
        reparsed: true,
        otherBytesUnchanged: true,
        selectedTargetUpdated: true,
        otherTargetsPreserved: true,
      },
    },
  });
}
