import {
  isAlias,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  parseAllDocuments,
  type DocumentOptions,
  type ParseOptions,
  type Pair,
  type Scalar,
  type SchemaOptions,
  type YAMLMap,
} from 'yaml';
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
  type TemplateErrorCode,
  type TemplateResult,
} from './errors.ts';
import type { TemplateLimits } from './limits.ts';
import type {
  InternalParsedTemplate,
  InternalTemplateTarget,
  TemplateByteSpan,
  TemplateScalarQuote,
} from './types.ts';

type YamlParseOptions = ParseOptions & DocumentOptions & SchemaOptions;

/** 与订阅解析一致的安全选项：核心 schema、JSON 兼容、严格唯一键、关闭合并键。 */
const YAML_PARSE_OPTIONS: YamlParseOptions = {
  schema: 'core',
  version: '1.2',
  strict: true,
  uniqueKeys: true,
  merge: false,
  stringKeys: true,
  resolveKnownTags: false,
  prettyErrors: false,
  logLevel: 'silent',
};

/** 按文档顺序检查共享关系，避免展开别名或把 YAML 转成 JS 对象。 */
function inspectClashAst(
  root: YAMLMap,
  providers: unknown,
  maxDepth: number,
): TemplateErrorCode | null {
  const anchors = new Map<string, boolean>();
  const stack: Array<{ node: unknown; depth: number; inProvider: boolean }> = [
    { node: root, depth: 1, inProvider: false },
  ];
  let sharedReference = false;
  let unresolvedAlias = false;
  while (stack.length > 0) {
    const { node, depth, inProvider } = stack.pop()!;
    if (!isNode(node)) continue;
    if (depth > maxDepth) return 'parse_depth_exceeded';
    if (isAlias(node)) {
      const anchorAffectsProviders = anchors.get(node.source);
      if (inProvider || node === providers || anchorAffectsProviders) sharedReference = true;
      if (anchorAffectsProviders === undefined) unresolvedAlias = true;
      continue;
    }
    if (node.anchor) {
      // 同名锚点按最近的前置定义解析。根与集合本身只有被引用时才影响替换。
      const isProviderAncestor = isMap(providers) && (node === providers || node === root);
      anchors.set(node.anchor, inProvider || isProviderAncestor);
      // 集合条目内的锚点与别名可能掩盖类型、地址或继承关系，保守拒绝。
      if (inProvider) sharedReference = true;
    }
    const childInProvider = inProvider || node === providers;
    if (isMap(node)) {
      for (let index = node.items.length - 1; index >= 0; index -= 1) {
        const item = node.items[index];
        if (isPair(item)) {
          stack.push({ node: item.value, depth: depth + 1, inProvider: childInProvider });
          stack.push({ node: item.key, depth: depth + 1, inProvider: childInProvider });
        }
      }
    } else if (isSeq(node)) {
      for (let index = node.items.length - 1; index >= 0; index -= 1) {
        stack.push({ node: node.items[index], depth: depth + 1, inProvider: childInProvider });
      }
    }
  }
  if (sharedReference) return 'shared_reference_ambiguity';
  return unresolvedAlias ? 'invalid_template' : null;
}

function findMapPair(map: YAMLMap, key: string): Pair | undefined {
  for (const item of map.items) {
    if (!isPair(item)) continue;
    if (isScalar(item.key) && item.key.value === key) return item;
  }
  return undefined;
}

function scalarKeyText(node: unknown): string | null {
  if (!isScalar(node)) return null;
  if (node.value === null || node.value === undefined) return null;
  if (typeof node.value === 'object') return null;
  return String(node.value);
}

function readScalarString(node: unknown): string | null {
  if (!isScalar(node)) return null;
  return typeof node.value === 'string' ? node.value : null;
}

/**
 * 判断请求头名称是否可能携带或转发凭据。
 * 覆盖 Authorization/Cookie/Token/Secret/Password/Session/API Key 等常见名称；
 * 不匹配普通头（如 X-Request-Id、User-Agent、Accept）。
 */
export function isSensitiveHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (lower.length === 0) return false;
  if (lower === 'authorization' || lower === 'proxy-authorization') return true;
  if (lower.includes('authorization')) return true;
  if (lower.includes('cookie')) return true;
  if (lower.includes('token')) return true;
  if (lower.includes('secret')) return true;
  if (lower.includes('credential')) return true;
  if (lower.includes('password') || lower.includes('passwd') || lower.includes('pwd')) return true;
  if (lower.includes('session')) return true;
  if (/(^|[-_])auth([-_]|$)/.test(lower)) return true;
  if (/(^|[-_])api[-_]?key([-_]|$)/.test(lower)) return true;
  if (/(^|[-_])apikey([-_]|$)/.test(lower)) return true;
  if (/(^|[-_])(access|private|secret)[-_]?key([-_]|$)/.test(lower)) return true;
  return false;
}

/** 请求头值本身以认证方案开头（如 `Bearer …`、`Basic …`）也视为敏感。 */
function headerValueLooksSensitive(node: unknown): boolean {
  const text = readScalarString(node);
  if (text === null) return false;
  return /^\s*(?:bearer|basic|digest|negotiate)\s+/i.test(text);
}

interface ScalarSpanInfo {
  span: TemplateByteSpan;
  quote: TemplateScalarQuote;
}

/**
 * 从 YAML 标量节点取出 URL 内容自身的字符范围并换算为原文件字节范围。
 * 引号由原文件保留：单引号、双引号只替换引号之间的字节，裸标量只替换值本身。
 */
function readUrlScalarSpan(
  node: Scalar,
  source: string,
  bomLen: number,
): ScalarSpanInfo | null {
  const range = node.range;
  if (!range || range.length < 2) return null;
  const start = range[0];
  const valueEnd = range[1];
  if (
    typeof start !== 'number' ||
    typeof valueEnd !== 'number' ||
    start < 0 ||
    valueEnd > source.length ||
    start >= valueEnd
  ) {
    return null;
  }
  if (typeof node.value !== 'string') return null;
  const raw = source.slice(start, valueEnd);
  let contentStart: number;
  let contentEnd: number;
  let quote: TemplateScalarQuote;
  if (node.type === 'PLAIN') {
    // 裸标量必须与解析值一致；多行折叠或转义会改变长度，无法按唯一字节范围替换。
    if (raw !== node.value) return null;
    contentStart = start;
    contentEnd = valueEnd;
    quote = 'plain';
  } else if (node.type === 'QUOTE_SINGLE') {
    if (raw.length < 2 || raw[0] !== "'" || raw[raw.length - 1] !== "'") return null;
    contentStart = start + 1;
    contentEnd = valueEnd - 1;
    quote = 'single';
  } else if (node.type === 'QUOTE_DOUBLE') {
    if (raw.length < 2 || raw[0] !== '"' || raw[raw.length - 1] !== '"') return null;
    contentStart = start + 1;
    contentEnd = valueEnd - 1;
    quote = 'double';
  } else {
    // 块标量（| / >）或未知样式不作为可安全替换的 URL。
    return null;
  }
  if (contentEnd < contentStart) return null;
  const content = source.slice(contentStart, contentEnd);
  if (/[\r\n]/.test(content)) return null;
  const byteStart = bomLen + Buffer.byteLength(source.slice(0, contentStart), 'utf8');
  const byteLength = Buffer.byteLength(content, 'utf8');
  return { span: { start: byteStart, length: byteLength }, quote };
}

interface ProviderEntry {
  name: string;
  keyNode: Scalar;
  valueNode: YAMLMap;
}

/** 预计算每一行起始字符偏移，供目标行号二分查找，避免大模板上的重复扫描。 */
function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 0x0a) starts.push(index + 1);
  }
  return starts;
}

function lineNumberFromStarts(lineStarts: readonly number[], charIndex: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if ((lineStarts[mid] ?? Infinity) <= charIndex) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low + 1;
}

function parseClashBytes(
  bytes: Buffer,
  limits: TemplateLimits,
): TemplateResult<InternalParsedTemplate> {
  const decoded = decodeTemplateText(bytes);
  if (!decoded.ok) return decoded;
  const { text: source, bom } = decoded.value;
  const bomLen = bom ? 3 : 0;

  let documents: ReturnType<typeof parseAllDocuments>;
  try {
    documents = parseAllDocuments(source, YAML_PARSE_OPTIONS);
  } catch (error) {
    if (error instanceof RangeError) {
      return templateFailure(templateError('parse_depth_exceeded'));
    }
    return templateFailure(templateError('invalid_template', { reason: 'invalid_yaml' }));
  }

  if (documents.length === 0) {
    return templateFailure(templateError('invalid_template', { reason: 'empty_template' }));
  }
  if (documents.length > 1) {
    return templateFailure(templateError('invalid_template', { reason: 'multiple_documents' }));
  }
  const doc = documents[0];
  if (!doc) {
    return templateFailure(templateError('invalid_template', { reason: 'empty_template' }));
  }
  if (doc.errors.length > 0) {
    if (doc.errors.some((item) => item.code === 'DUPLICATE_KEY')) {
      return templateFailure(templateError('duplicate_key'));
    }
    if (doc.errors.some((item) => item.code === 'RESOURCE_EXHAUSTION')) {
      return templateFailure(templateError('parse_depth_exceeded'));
    }
    return templateFailure(templateError('invalid_template', { reason: 'invalid_yaml' }));
  }
  if (doc.warnings.some((item) => item.code === 'TAG_RESOLVE_FAILED')) {
    return templateFailure(templateError('invalid_template', { reason: 'unsupported_tag' }));
  }
  if (!doc.contents || !isMap(doc.contents)) {
    return templateFailure(templateError('invalid_template', { reason: 'root_not_mapping' }));
  }

  const providersPair = findMapPair(doc.contents, 'proxy-providers');
  const providersNode = providersPair?.value;
  const inspectionError = inspectClashAst(doc.contents, providersNode, limits.maxParseDepth);
  if (inspectionError) {
    return templateFailure(templateError(
      inspectionError,
      inspectionError === 'invalid_template' ? { reason: 'invalid_yaml' } : undefined,
    ));
  }
  if (
    providersNode === null ||
    providersNode === undefined ||
    (isScalar(providersNode) && providersNode.value === null)
  ) {
    return templateFailure(templateError('no_target'));
  }
  if (!isMap(providersNode)) {
    return templateFailure(
      templateError('invalid_template', { reason: 'proxy_providers_not_mapping' }),
    );
  }

  const providerEntries: ProviderEntry[] = [];
  for (const item of providersNode.items) {
    if (!isPair(item)) {
      return templateFailure(templateError('invalid_template', { reason: 'invalid_provider' }));
    }
    const name = scalarKeyText(item.key);
    if (name === null || name.trim().length === 0 || !isScalar(item.key) || !isMap(item.value)) {
      return templateFailure(templateError('invalid_template', { reason: 'invalid_provider' }));
    }
    providerEntries.push({ name, keyNode: item.key, valueNode: item.value });
  }

  // 先检查敏感请求头：所有 HTTP 集合都会被 ProxyHub 或客户端按原配置使用，
  // 可能转发凭据的头在保存前一律阻止。
  for (const entry of providerEntries) {
    const typePair = findMapPair(entry.valueNode, 'type');
    const type = typePair ? readScalarString(typePair.value) : null;
    if (type === null || type.trim().toLowerCase() !== 'http') continue;
    const headersPair = findMapPair(entry.valueNode, 'headers');
    if (!headersPair) continue;
    const headersNode = headersPair.value;
    if (
      headersNode === null ||
      headersNode === undefined ||
      (isScalar(headersNode) && headersNode.value === null)
    ) {
      continue;
    }
    if (!isMap(headersNode)) {
      return templateFailure(templateError('invalid_template', { reason: 'invalid_headers' }));
    }
    for (const headerPair of headersNode.items) {
      if (!isPair(headerPair) || !isScalar(headerPair.key)) {
        return templateFailure(templateError('invalid_template', { reason: 'invalid_headers' }));
      }
      const headerName = scalarKeyText(headerPair.key);
      if (headerName === null) {
        return templateFailure(templateError('invalid_template', { reason: 'invalid_headers' }));
      }
      if (isSensitiveHeaderName(headerName) || headerValueLooksSensitive(headerPair.value)) {
        return templateFailure(
          templateError('sensitive_headers', {
            provider: entry.name,
            header: headerName.trim().toLowerCase(),
          }),
        );
      }
    }
  }

  const lineStarts = buildLineStarts(source);
  const targets: InternalTemplateTarget[] = [];
  for (const entry of providerEntries) {
    const typePair = findMapPair(entry.valueNode, 'type');
    const type = typePair ? readScalarString(typePair.value) : null;
    if (type === null || type.trim().toLowerCase() !== 'http') continue;

    const urlPair = findMapPair(entry.valueNode, 'url');
    if (!urlPair) {
      return templateFailure(
        templateError('invalid_template', { reason: 'missing_url', provider: entry.name }),
      );
    }
    const urlNode = urlPair.value;
    if (!isScalar(urlNode)) {
      return templateFailure(
        templateError('invalid_template', { reason: 'invalid_url', provider: entry.name }),
      );
    }
    const url = typeof urlNode.value === 'string' ? urlNode.value : null;
    if (url === null) {
      return templateFailure(
        templateError('invalid_template', { reason: 'invalid_url', provider: entry.name }),
      );
    }
    const spanInfo = readUrlScalarSpan(urlNode, source, bomLen);
    if (!spanInfo) {
      return templateFailure(
        templateError('invalid_template', {
          reason: 'unsupported_url_scalar',
          provider: entry.name,
        }),
      );
    }
    const parsed = parseTemplateUrl(url);
    if (!parsed) {
      return templateFailure(
        templateError('invalid_template', { reason: 'invalid_url', provider: entry.name }),
      );
    }
    if (targets.length >= limits.maxTargets) {
      return templateFailure(templateError('too_many_targets', { limit: limits.maxTargets }));
    }
    const keyStart = entry.keyNode.range?.[0] ?? 0;
    targets.push({
      targetId: entry.name,
      label: entry.name,
      provider: entry.name,
      tag: null,
      line: lineNumberFromStarts(lineStarts, keyStart),
      maskedDomain: maskHostname(parsed.url.hostname),
      byteSpan: spanInfo.span,
      url,
      hostname: parsed.url.hostname,
      quote: spanInfo.quote,
    });
  }

  if (targets.length === 0) {
    return templateFailure(templateError('no_target'));
  }

  return templateSuccess({
    format: 'clash',
    sha256: sha256Hex(bytes),
    sizeBytes: bytes.length,
    bom,
    lineEndings: detectLineEndings(source),
    targets,
    sourceCount: providerEntries.length,
  });
}

export function parseClashTemplate(
  bytes: Buffer,
  limits: TemplateLimits,
): TemplateResult<InternalParsedTemplate> {
  return parseClashBytes(bytes, limits);
}
