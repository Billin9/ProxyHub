import {
  decodeTemplateText,
  detectLineEndings,
  maskHostname,
  parseTemplateUrl,
  sha256Hex,
} from './bytes.ts';
import {
  templateError,
  templateFailure,
  templateSuccess,
  type TemplateResult,
} from './errors.ts';
import type { TemplateLimits } from './limits.ts';
import type { InternalParsedTemplate, InternalTemplateTarget } from './types.ts';

/** QX 中作为「来源」计数的远程资源段；其中只有 server_remote 是替换目标。 */
const QX_SOURCE_SECTIONS: ReadonlySet<string> = new Set([
  'server_remote',
  'filter_remote',
  'rewrite_remote',
]);

const QX_URL_PREFIX = /^https?:\/\//i;

interface QxLineParams {
  params: Map<string, string>;
  duplicateKeys: string[];
}

/** 解析 QX 行内逗号分隔的 `key=value` 参数；仅比较键名，不保存或回显敏感值。 */
function parseQxLineParams(rest: string): QxLineParams {
  const params = new Map<string, string>();
  const duplicateKeys: string[] = [];
  for (const rawPart of rest.split(',')) {
    const part = rawPart.trim();
    if (part.length === 0) continue;
    const equals = part.indexOf('=');
    if (equals < 0) continue;
    const key = part.slice(0, equals).trim().toLowerCase();
    const value = part.slice(equals + 1).trim();
    if (key.length === 0) continue;
    if (params.has(key)) {
      duplicateKeys.push(key);
      continue;
    }
    params.set(key, value);
  }
  return { params, duplicateKeys };
}

function splitFirstSegment(trimmedLine: string): { first: string; rest: string; hasComma: boolean } {
  const comma = trimmedLine.indexOf(',');
  if (comma < 0) return { first: trimmedLine.trim(), rest: '', hasComma: false };
  return {
    first: trimmedLine.slice(0, comma).trim(),
    rest: trimmedLine.slice(comma + 1),
    hasComma: true,
  };
}

function parseQxBytes(
  bytes: Buffer,
  limits: TemplateLimits,
): TemplateResult<InternalParsedTemplate> {
  const decoded = decodeTemplateText(bytes);
  if (!decoded.ok) return decoded;
  const { text: source, bom } = decoded.value;
  const bomLen = bom ? 3 : 0;

  const lines = source.split('\n');
  let lineStartByte = bomLen;
  let section: string | null = null;
  const targets: InternalTemplateTarget[] = [];
  let sourceCount = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? '';
    const currentLineStart = lineStartByte;
    const newlineBytes = index < lines.length - 1 ? 1 : 0;
    lineStartByte += Buffer.byteLength(rawLine, 'utf8') + newlineBytes;

    const content = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const trimmed = content.trim();
    if (trimmed.length === 0) continue;

    if (trimmed.startsWith('[')) {
      const header = /^\[([^\]]+)\]\s*(?:[;#].*)?$/.exec(trimmed);
      if (header) {
        section = header[1]!.trim().toLowerCase();
        continue;
      }
    }
    if (trimmed.startsWith(';') || trimmed.startsWith('#')) continue;
    if (section === null || !QX_SOURCE_SECTIONS.has(section)) continue;

    const lineNumber = index + 1;
    if (section === 'server_remote') {
      const { first, rest } = splitFirstSegment(trimmed);
      const parsedParams = parseQxLineParams(rest);
      if (parsedParams.duplicateKeys.length > 0) {
        return templateFailure(
          templateError('duplicate_key', {
            line: lineNumber,
            key: parsedParams.duplicateKeys[0]!,
          }),
        );
      }
      // 非 URL 行（例如其他 QX 语法）保持原样，不作为目标。
      if (!QX_URL_PREFIX.test(first)) continue;
      const parsedUrl = parseTemplateUrl(first);
      if (!parsedUrl) {
        return templateFailure(
          templateError('invalid_template', { reason: 'invalid_url', line: lineNumber }),
        );
      }
      if (targets.length >= limits.maxTargets) {
        return templateFailure(templateError('too_many_targets', { limit: limits.maxTargets }));
      }

      const leading = content.length - content.trimStart().length;
      let urlCharIndex = content.indexOf(first, leading);
      if (urlCharIndex < 0) urlCharIndex = content.indexOf(first);
      if (urlCharIndex < 0) {
        return templateFailure(
          templateError('invalid_template', { reason: 'invalid_url', line: lineNumber }),
        );
      }
      const byteStart =
        currentLineStart + Buffer.byteLength(content.slice(0, urlCharIndex), 'utf8');
      const byteLength = Buffer.byteLength(first, 'utf8');
      const rawTag = parsedParams.params.get('tag');
      const tag = rawTag !== undefined && rawTag.length > 0 ? rawTag : null;
      targets.push({
        targetId: `line:${lineNumber}`,
        label: `${tag ?? '（无标签）'} · 第 ${lineNumber} 行`,
        provider: null,
        tag,
        line: lineNumber,
        maskedDomain: maskHostname(parsedUrl.url.hostname),
        byteSpan: { start: byteStart, length: byteLength },
        url: first,
        hostname: parsedUrl.url.hostname,
        quote: null,
      });
      sourceCount += 1;
      continue;
    }

    // filter_remote / rewrite_remote 中的有效行属于保留的来源，但不是替换目标。
    const { first } = splitFirstSegment(trimmed);
    if (QX_URL_PREFIX.test(first) && parseTemplateUrl(first) !== null) {
      sourceCount += 1;
    }
  }

  if (targets.length === 0) {
    return templateFailure(templateError('no_target'));
  }

  return templateSuccess({
    format: 'qx',
    sha256: sha256Hex(bytes),
    sizeBytes: bytes.length,
    bom,
    lineEndings: detectLineEndings(source),
    targets,
    sourceCount,
  });
}

export function parseQxTemplate(
  bytes: Buffer,
  limits: TemplateLimits,
): TemplateResult<InternalParsedTemplate> {
  return parseQxBytes(bytes, limits);
}
