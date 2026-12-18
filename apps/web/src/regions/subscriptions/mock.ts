import {
  SHORT_ID_ALPHABET,
  SHORT_ID_LENGTH,
  isValidRegionLimit,
} from '@proxyhub/contracts';
import { ApiRequestError } from '../../api/errors.ts';
import type {
  ConfigSubscription,
  ConfigSubscriptionInput,
  StoredTemplate,
  SubscriptionClient,
  SubscriptionsApi,
  TemplateCatalog,
  TemplateCatalogEntry,
  TemplatePreview,
  TemplatePreviewInput,
  TemplateSelectionMode,
  TemplateTargetPreview,
} from './api.ts';

export interface MockSubscriptionsOptions {
  now?: () => number;
  startWithoutTemplates?: boolean;
}

const TEMPLATE_MESSAGES = {
  no_target: '模板中没有可替换的地址：Clash 需要 HTTP proxy-provider，QX 需要有效的 server_remote 行',
  duplicate_key: '模板包含重复键，无法唯一确定替换位置',
  shared_reference_ambiguity: '模板使用共享引用（锚点或别名），替换可能影响其他位置',
  sensitive_headers: '模板的请求头可能转发凭据，已阻止保存',
  invalid_template: '模板结构无效或地址不合法',
  invalid_encoding: '模板不是有效的 UTF-8 文本',
  too_large: '模板文件超过大小上限',
} as const;

const MAX_TEMPLATE_BYTES = 4 * 1024 * 1024;

const SENSITIVE_HEADER_PATTERN =
  /(?:^|[-_])(?:auth|authorization|token|secret|password|passwd|cookie|session|api[-_]?key|credential|credentials)s?(?:$|[-_])/;

const CLASH_DAILY_TEMPLATE = `mixed-port: 7890
mode: rule
proxy-providers:
  主力线路:
    type: http
    url: "https://subs.example.com/clash/main.yaml?token=fixture-main"
    interval: 3600
  备用线路:
    type: http
    url: "https://backup.example.com/clash/backup.yaml?token=fixture-backup"
    interval: 86400
  本地缓存:
    type: file
    path: ./providers/local.yaml
proxy-groups:
  - name: PROXY
    type: select
    use:
      - 主力线路
      - 备用线路
      - 本地缓存
rules:
  - MATCH,PROXY
`;

const CLASH_TRAVEL_TEMPLATE = `mixed-port: 7890
mode: rule
proxy-providers:
  出差线路:
    type: http
    url: "https://travel.example.com/clash/travel.yaml?token=fixture-travel"
    interval: 3600
proxy-groups:
  - name: PROXY
    type: select
    use:
      - 出差线路
rules:
  - MATCH,PROXY
`;

const QX_DAILY_TEMPLATE = `[general]
server_check_url = http://www.gstatic.com/generate_204

[dns]
no-ipv6
no-system
server=223.5.5.5
server=223.6.6.6

[server_remote]
https://subs.example.com/qx/a.snippet?token=fixture-a, tag=主力线路, update-interval=86400, enabled=true
https://subs.example.com/qx/b.snippet?token=fixture-b, update-interval=86400, enabled=true
https://subs.example.com/qx/c.snippet?token=fixture-c, tag=主力线路, update-interval=86400, enabled=true
https://subs.example.com/qx/d.snippet?token=fixture-d, tag=备用线路, update-interval=86400, enabled=true

[policy]
static=ProxyHub, proxy

[filter_remote]
https://rules.example.com/filter.list, tag=Rules, force-policy=ProxyHub, update-interval=86400, opt-parser=false, enabled=true

[rewrite_remote]
; 本模板不包含远程重写资源

[server_local]
; 本模板不包含本地节点

[filter_local]
final, ProxyHub

[rewrite_local]
; 本模板不包含本地重写规则

[task_local]
; 本模板不包含定时任务

[http_backend]
; 本模板不包含本地 HTTP 后端

[mitm]
; 本模板不启用 HTTPS 解密
`;

const QX_TRAVEL_TEMPLATE = `[general]
server_check_url = http://www.gstatic.com/generate_204

[dns]
no-ipv6
no-system
server=223.5.5.5
server=223.6.6.6

[server_remote]
https://travel.example.com/qx/travel.snippet?token=fixture-travel, tag=出差线路, update-interval=86400, enabled=true

[policy]
static=ProxyHub, proxy

[filter_remote]
https://rules.example.com/filter.list, tag=Rules, force-policy=ProxyHub, update-interval=86400, opt-parser=false, enabled=true

[rewrite_remote]
; 本模板不包含远程重写资源

[server_local]
; 本模板不包含本地节点

[filter_local]
final, ProxyHub

[rewrite_local]
; 本模板不包含本地重写规则

[task_local]
; 本模板不包含定时任务

[http_backend]
; 本模板不包含本地 HTTP 后端

[mitm]
; 本模板不启用 HTTPS 解密
`;

interface AnalyzedTemplate {
  sha256: string;
  sizeBytes: number;
  bom: boolean;
  lineEndings: TemplatePreview['lineEndings'];
  targets: TemplateTargetPreview[];
  sourceCount: number;
}

type AnalyzeOutcome =
  | { ok: true; value: AnalyzedTemplate }
  | { ok: false; message: string };

function fail(message: string): AnalyzeOutcome {
  return { ok: false, message };
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function byteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return text.length;
}

function detectLineEndings(text: string): TemplatePreview['lineEndings'] {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\r') {
      if (text[index + 1] === '\n') {
        crlf += 1;
        index += 1;
      } else {
        cr += 1;
      }
    } else if (char === '\n') {
      lf += 1;
    }
  }
  const kinds = [crlf > 0, lf > 0, cr > 0].filter(Boolean).length;
  if (kinds === 0) return 'none';
  if (kinds > 1) return 'mixed';
  if (crlf > 0) return 'crlf';
  return 'lf';
}

/** 模拟模板版本摘要：稳定 64 位十六进制字符串，仅用于前端演示，不参与真实校验。 */
function digestHex(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + index), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (code * 31), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ (code + (h1 >>> 24)), 0x27d4eb2f) >>> 0;
  }
  return [h1, h2, h3, h4].map((value) => value.toString(16).padStart(8, '0')).join('');
}

function leadingIndent(line: string): number {
  let count = 0;
  while (count < line.length && (line[count] === ' ' || line[count] === '\t')) count += 1;
  return count;
}

function parseYamlScalar(raw: string): string {
  let value = raw.trim();
  if (!value) return '';
  if (value[0] === '"' || value[0] === "'") {
    const quote = value[0];
    for (let index = 1; index < value.length; index += 1) {
      if (value[index] === '\\' && quote === '"') {
        index += 1;
        continue;
      }
      if (value[index] === quote) return value.slice(1, index);
    }
  }
  const commentIndex = value.indexOf(' #');
  if (commentIndex >= 0) value = value.slice(0, commentIndex).trim();
  return value;
}

function splitKeyValue(rawLine: string): { key: string; value: string } | null {
  const trimmed = stripBom(rawLine).trimStart();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('- ')) return null;
  let quote: string | null = null;
  let colon = -1;
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ':' && (index === trimmed.length - 1 || /\s/.test(trimmed[index + 1] ?? ''))) {
      colon = index;
      break;
    }
  }
  if (colon <= 0) return null;
  return {
    key: parseYamlScalar(trimmed.slice(0, colon)),
    value: parseYamlScalar(trimmed.slice(colon + 1)),
  };
}

function isSensitiveHeader(name: string, value: string): boolean {
  const lower = name.trim().toLowerCase();
  if (lower === 'authorization' || lower === 'proxy-authorization' || lower === 'cookie') return true;
  if (SENSITIVE_HEADER_PATTERN.test(lower)) return true;
  const cleaned = value.trim().replace(/^["']|["']$/g, '');
  return /^(?:bearer|basic|digest|negotiate)\s+/i.test(cleaned);
}

function analyzeClash(content: string): AnalyzeOutcome {
  const rawLines = content.split(/\r\n|\r|\n/);
  const lines = rawLines.map((line, index) => {
    const raw = index === 0 ? stripBom(line) : line;
    return {
      raw,
      lineNo: index + 1,
      indent: leadingIndent(raw),
      trimmed: raw.trim(),
    };
  });

  const topKeys = new Set<string>();
  for (const line of lines) {
    if (!line.trimmed || line.trimmed.startsWith('#') || line.indent !== 0) continue;
    const pair = splitKeyValue(line.raw);
    if (!pair) continue;
    if (topKeys.has(pair.key)) return fail(TEMPLATE_MESSAGES.duplicate_key);
    topKeys.add(pair.key);
  }

  let start = -1;
  let blockIndent = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.indent !== 0) continue;
    const pair = splitKeyValue(line.raw);
    if (pair?.key === 'proxy-providers') {
      start = index;
      blockIndent = line.indent;
      break;
    }
  }
  if (start < 0) return fail(TEMPLATE_MESSAGES.no_target);

  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.trimmed || line.trimmed.startsWith('#')) continue;
    if (line.indent <= blockIndent) {
      end = index;
      break;
    }
  }
  const block = lines
    .slice(start + 1, end)
    .filter((line) => line.trimmed && !line.trimmed.startsWith('#'));
  if (block.length === 0) return fail(TEMPLATE_MESSAGES.no_target);

  for (const line of block) {
    const colonIndex = line.trimmed.indexOf(':');
    const afterColon = colonIndex >= 0 ? line.trimmed.slice(colonIndex + 1).trim() : '';
    if (
      /^[&*][A-Za-z0-9_-]+(?:\s+#.*)?$/.test(afterColon) ||
      /^-\s*[&*][A-Za-z0-9_-]+/.test(line.trimmed)
    ) {
      return fail(TEMPLATE_MESSAGES.shared_reference_ambiguity);
    }
  }

  const providerIndent = Math.min(...block.map((line) => line.indent));
  const providers: Array<{ name: string; line: number; lines: typeof block }> = [];
  let current: { name: string; line: number; lines: typeof block } | null = null;
  for (const line of block) {
    if (line.indent === providerIndent) {
      const pair = splitKeyValue(line.raw);
      if (!pair) continue;
      current = { name: pair.key, line: line.lineNo, lines: [] };
      providers.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (providers.length === 0) return fail(TEMPLATE_MESSAGES.no_target);

  const seenProviders = new Set<string>();
  const targets: TemplateTargetPreview[] = [];
  let sourceCount = 0;

  for (const provider of providers) {
    if (seenProviders.has(provider.name)) return fail(TEMPLATE_MESSAGES.duplicate_key);
    seenProviders.add(provider.name);
    sourceCount += 1;

    let directIndent: number | null = null;
    for (const line of provider.lines) {
      if (line.indent > providerIndent && (directIndent === null || line.indent < directIndent)) {
        directIndent = line.indent;
      }
    }

    let type = '';
    let url: string | null = null;
    let hasSensitiveHeaders = false;
    let inHeaders = false;
    let headersIndent = 0;
    const seenKeys = new Set<string>();

    for (const line of provider.lines) {
      if (inHeaders && line.indent > headersIndent) {
        const headerPair = splitKeyValue(line.raw);
        if (headerPair && isSensitiveHeader(headerPair.key, headerPair.value)) {
          hasSensitiveHeaders = true;
        }
        continue;
      }
      if (directIndent === null || line.indent !== directIndent) continue;
      inHeaders = false;
      const pair = splitKeyValue(line.raw);
      if (!pair) continue;
      if (seenKeys.has(pair.key)) return fail(TEMPLATE_MESSAGES.duplicate_key);
      seenKeys.add(pair.key);
      const key = pair.key.toLowerCase();
      if (key === 'type') {
        type = pair.value.toLowerCase();
      } else if (key === 'url') {
        url = pair.value;
      } else if (key === 'headers') {
        inHeaders = true;
        headersIndent = line.indent;
        if (pair.value.includes('{')) {
          for (const match of pair.value.matchAll(/([A-Za-z0-9_-]+)\s*:\s*([^,}]+)/g)) {
            if (isSensitiveHeader(match[1] ?? '', match[2] ?? '')) hasSensitiveHeaders = true;
          }
        }
      }
    }

    if (type !== 'http') continue;
    if (hasSensitiveHeaders) return fail(TEMPLATE_MESSAGES.sensitive_headers);
    if (!url) return fail(TEMPLATE_MESSAGES.invalid_template);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return fail(TEMPLATE_MESSAGES.invalid_template);
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return fail(TEMPLATE_MESSAGES.invalid_template);
    }
    targets.push({
      targetId: provider.name,
      label: provider.name,
      provider: provider.name,
      tag: null,
      line: provider.line,
      maskedDomain: `${parsed.hostname}/***`,
    });
  }

  if (targets.length === 0) return fail(TEMPLATE_MESSAGES.no_target);

  return {
    ok: true,
    value: {
      sha256: digestHex(content),
      sizeBytes: byteLength(content),
      bom: content.charCodeAt(0) === 0xfeff,
      lineEndings: detectLineEndings(content),
      targets,
      sourceCount,
    },
  };
}

function analyzeQx(content: string): AnalyzeOutcome {
  const rawLines = content.split(/\r\n|\r|\n/);
  let section = '';
  const targets: TemplateTargetPreview[] = [];
  let sourceCount = 0;

  for (let index = 0; index < rawLines.length; index += 1) {
    const lineNo = index + 1;
    const raw = index === 0 ? stripBom(rawLines[index] ?? '') : rawLines[index] ?? '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.slice(1, -1).trim().toLowerCase();
      continue;
    }
    if (section !== 'server_remote' && section !== 'filter_remote' && section !== 'rewrite_remote') {
      continue;
    }
    if (!/^https?:\/\//i.test(trimmed)) continue;
    const parts = trimmed.split(',').map((part) => part.trim());
    const urlText = parts[0] ?? '';
    let parsed: URL;
    try {
      parsed = new URL(urlText);
    } catch {
      if (section === 'server_remote') return fail(TEMPLATE_MESSAGES.invalid_template);
      continue;
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname
    ) {
      if (section === 'server_remote') return fail(TEMPLATE_MESSAGES.invalid_template);
      continue;
    }
    if (section === 'server_remote') {
      const keys = new Set<string>();
      let tag: string | null = null;
      for (const part of parts.slice(1)) {
        const match = /^([^=\s]+)\s*=\s*(.*)$/.exec(part);
        if (!match) continue;
        const key = (match[1] ?? '').trim();
        if (keys.has(key)) return fail(TEMPLATE_MESSAGES.duplicate_key);
        keys.add(key);
        if (key.toLowerCase() === 'tag') {
          const value = (match[2] ?? '').trim().replace(/^["']|["']$/g, '');
          tag = value ? value : null;
        }
      }
      targets.push({
        targetId: `line:${lineNo}`,
        label: `${tag ?? '（无标签）'} · 第 ${lineNo} 行`,
        provider: null,
        tag,
        line: lineNo,
        maskedDomain: `${parsed.hostname}/***`,
      });
    }
    sourceCount += 1;
  }

  if (targets.length === 0) return fail(TEMPLATE_MESSAGES.no_target);

  return {
    ok: true,
    value: {
      sha256: digestHex(content),
      sizeBytes: byteLength(content),
      bom: content.charCodeAt(0) === 0xfeff,
      lineEndings: detectLineEndings(content),
      targets,
      sourceCount,
    },
  };
}

function analyzeTemplate(format: SubscriptionClient, content: string): AnalyzeOutcome {
  const size = byteLength(content);
  if (size === 0) return fail('模板内容不能为空');
  if (size > MAX_TEMPLATE_BYTES) return fail(TEMPLATE_MESSAGES.too_large);
  if (content.includes('�')) return fail(TEMPLATE_MESSAGES.invalid_encoding);
  return format === 'clash' ? analyzeClash(content) : analyzeQx(content);
}

function makePreview(
  format: SubscriptionClient,
  analysis: AnalyzedTemplate,
  version: TemplatePreview['version'],
  targetId?: string,
): TemplatePreview {
  const selectionMode: TemplateSelectionMode =
    analysis.targets.length === 1 ? 'auto_select' : 'multi_select';
  const autoSelectedTargetId =
    selectionMode === 'auto_select' ? analysis.targets[0]?.targetId ?? null : null;
  let selected: TemplateTargetPreview | null = null;
  if (targetId !== undefined) {
    selected = analysis.targets.find((target) => target.targetId === targetId) ?? null;
    if (!selected) {
      throw new ApiRequestError('INVALID_REQUEST', '模板替换项不存在', { status: 400 });
    }
  } else if (autoSelectedTargetId) {
    selected = analysis.targets.find((target) => target.targetId === autoSelectedTargetId) ?? null;
  }
  return {
    format,
    version: { ...version },
    sizeBytes: analysis.sizeBytes,
    bom: analysis.bom,
    lineEndings: analysis.lineEndings,
    selectionMode,
    autoSelectedTargetId,
    selectedTargetId: selected?.targetId ?? null,
    selectedTarget: selected ? { ...selected } : null,
    targets: analysis.targets.map((target) => ({ ...target })),
    sourceCount: analysis.sourceCount,
    preservedSourceCount: Math.max(0, analysis.sourceCount - 1),
    targetCount: analysis.targets.length,
    preservedTargetCount: Math.max(0, analysis.targets.length - 1),
  };
}

function copyPreview(preview: TemplatePreview): TemplatePreview {
  return {
    ...preview,
    version: { ...preview.version },
    selectedTarget: preview.selectedTarget ? { ...preview.selectedTarget } : null,
    targets: preview.targets.map((target) => ({ ...target })),
  };
}

function copyTemplate(template: StoredTemplate): StoredTemplate {
  return {
    templateVersionId: template.templateVersionId,
    filename: template.filename,
    sha256: template.sha256,
    createdAt: template.createdAt,
    preview: copyPreview(template.preview),
  };
}

function copyItem(item: ConfigSubscription): ConfigSubscription {
  return { ...item };
}

function createStoredTemplate(
  client: SubscriptionClient,
  templateVersionId: string,
  filename: string,
  content: string,
  createdAt: string,
): StoredTemplate {
  const outcome = analyzeTemplate(client, content);
  if (!outcome.ok) throw new Error(`示例模板无效：${outcome.message}`);
  const preview = makePreview(client, outcome.value, {
    sha256: outcome.value.sha256,
    templateVersionId,
    filename,
  });
  return {
    templateVersionId,
    filename,
    sha256: outcome.value.sha256,
    createdAt,
    preview,
  };
}

function generateShortId(used: Set<string>): string {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const bytes = new Uint8Array(SHORT_ID_LENGTH);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(bytes);
    } else {
      for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = Math.floor(Math.random() * 256);
      }
    }
    let id = '';
    for (const byte of bytes) id += SHORT_ID_ALPHABET[byte % SHORT_ID_ALPHABET.length];
    if (!used.has(id)) return id;
  }
  for (let index = 0; index < 1000; index += 1) {
    const candidate = `${'2'.repeat(SHORT_ID_LENGTH)}${String(index)}`.slice(-SHORT_ID_LENGTH);
    if (!used.has(candidate)) return candidate;
  }
  throw new ApiRequestError('INTERNAL_ERROR', '无法生成短编号', { status: 500 });
}

function normalizeName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) throw new ApiRequestError('INVALID_REQUEST', '请填写订阅名称', { status: 400 });
  if (name.length > 60) {
    throw new ApiRequestError('INVALID_REQUEST', '订阅名称不能超过 60 个字符', { status: 400 });
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new ApiRequestError('INVALID_REQUEST', '订阅名称包含无效字符', { status: 400 });
  }
  return name;
}

function assertClient(client: unknown): SubscriptionClient {
  if (client !== 'clash' && client !== 'qx') {
    throw new ApiRequestError('INVALID_REQUEST', '请选择 Clash 或 QX', { status: 400 });
  }
  return client;
}

function canonicalInput(input: ConfigSubscriptionInput) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  const template = input?.template;
  const canonicalTemplate =
    template?.kind === 'stored'
      ? { kind: 'stored', templateVersionId: template.templateVersionId ?? '' }
      : template?.kind === 'upload'
        ? {
            kind: 'upload',
            filename: typeof template.filename === 'string' ? template.filename.trim() : '',
            content: typeof template.content === 'string' ? template.content : '',
          }
        : null;
  return {
    name,
    client: input?.client ?? '',
    template: canonicalTemplate,
    targetId: input?.targetId ?? '',
    limit: input?.limit ?? 0,
  };
}

/** 配置订阅区域的模拟实现（接入真实接口与模板服务后替换）。 */
export function createMockSubscriptionsApi(
  options: MockSubscriptionsOptions = {},
): SubscriptionsApi {
  const now = options.now ?? (() => Date.now());
  const baseTime = now();
  let configCounter = 0;
  let uploadedTemplateCounter = 0;
  const usedShortIds = new Set<string>();
  const items: ConfigSubscription[] = [];
  const deletedItemIds = new Set<string>();
  const requests = new Map<
    string,
    { digest: string; itemId: string; revoked: boolean; result: ConfigSubscription }
  >();

  const templates: Record<SubscriptionClient, StoredTemplate[]> = options.startWithoutTemplates ? {
    clash: [],
    qx: [],
  } : {
    clash: [
      createStoredTemplate(
        'clash',
        'tpl-clash-daily',
        '日常使用.yaml',
        CLASH_DAILY_TEMPLATE,
        new Date(baseTime - 60 * 60 * 1000).toISOString(),
      ),
      createStoredTemplate(
        'clash',
        'tpl-clash-travel',
        '出差使用.yaml',
        CLASH_TRAVEL_TEMPLATE,
        new Date(baseTime - 2 * 60 * 60 * 1000).toISOString(),
      ),
    ],
    qx: [
      createStoredTemplate(
        'qx',
        'tpl-qx-daily',
        '日常使用.conf',
        QX_DAILY_TEMPLATE,
        new Date(baseTime - 60 * 60 * 1000).toISOString(),
      ),
      createStoredTemplate(
        'qx',
        'tpl-qx-travel',
        '出差使用.conf',
        QX_TRAVEL_TEMPLATE,
        new Date(baseTime - 2 * 60 * 60 * 1000).toISOString(),
      ),
    ],
  };

  const copyCatalog = (): TemplateCatalog => {
    const cloneEntry = (templatesForClient: StoredTemplate[]): TemplateCatalogEntry => ({
      templates: [...templatesForClient]
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .map(copyTemplate),
    });
    return { clash: cloneEntry(templates.clash), qx: cloneEntry(templates.qx) };
  };

  const findPreviewTarget = (preview: TemplatePreview, targetId: string): TemplateTargetPreview => {
    const target = preview.targets.find((entry) => entry.targetId === targetId);
    if (!target) {
      throw new ApiRequestError('INVALID_REQUEST', '模板替换项不存在', { status: 400 });
    }
    return target;
  };

  return {
    async getTemplateCatalog() {
      return copyCatalog();
    },

    async previewTemplate(input: TemplatePreviewInput) {
      const client = assertClient(input.client);
      if (input.kind === 'stored') {
        const template = templates[client].find(
          (entry) => entry.templateVersionId === input.templateVersionId,
        );
        if (!template) {
          throw new ApiRequestError('NOT_FOUND', '模板文件不存在', { status: 404 });
        }
        const preview = copyPreview(template.preview);
        if (input.targetId === undefined) return preview;
        const target = findPreviewTarget(preview, input.targetId);
        return { ...preview, selectedTargetId: target.targetId, selectedTarget: { ...target } };
      }
      if (input.kind === 'upload') {
        const filename = typeof input.filename === 'string' ? input.filename.trim() : '';
        if (!filename) {
          throw new ApiRequestError('INVALID_REQUEST', '模板文件名不能为空', { status: 400 });
        }
        if (typeof input.content !== 'string') {
          throw new ApiRequestError('INVALID_REQUEST', '模板内容不能为空', { status: 400 });
        }
        const outcome = analyzeTemplate(client, input.content);
        if (!outcome.ok) {
          throw new ApiRequestError('INVALID_REQUEST', outcome.message, { status: 400 });
        }
        return makePreview(
          client,
          outcome.value,
          { sha256: outcome.value.sha256, templateVersionId: null, filename },
          input.targetId,
        );
      }
      throw new ApiRequestError('INVALID_REQUEST', '模板信息无效', { status: 400 });
    },

    async list() {
      return items.map(copyItem);
    },

    async create(input: ConfigSubscriptionInput, requestId: string) {
      if (typeof requestId !== 'string' || requestId.trim().length === 0) {
        throw new ApiRequestError('INVALID_REQUEST_ID', '请求标识无效', { status: 400 });
      }
      const canonical = canonicalInput(input);
      const digest = JSON.stringify(canonical);
      const previous = requests.get(requestId);
      if (previous) {
        if (previous.digest !== digest) {
          throw new ApiRequestError('REQUEST_ID_CONFLICT', '请求标识与先前内容冲突', {
            status: 409,
          });
        }
        if (previous.revoked || deletedItemIds.has(previous.itemId)) {
          throw new ApiRequestError('RESOURCE_REVOKED', '该订阅已撤销，不能恢复', { status: 410 });
        }
        return copyItem(previous.result);
      }

      const name = normalizeName(input.name);
      if (!isValidRegionLimit(input.limit)) {
        throw new ApiRequestError('INVALID_LIMIT', '每地区上限必须为正整数', { status: 400 });
      }
      const client = assertClient(input.client);
      const templateInput = input.template;
      if (!templateInput || (templateInput.kind !== 'stored' && templateInput.kind !== 'upload')) {
        throw new ApiRequestError('INVALID_REQUEST', '模板信息无效', { status: 400 });
      }

      let template: StoredTemplate;
      if (templateInput.kind === 'stored') {
        const found = templates[client].find(
          (entry) => entry.templateVersionId === templateInput.templateVersionId,
        );
        if (!found) {
          throw new ApiRequestError('INVALID_REQUEST', '模板文件不存在', { status: 400 });
        }
        template = found;
      } else {
        const filename = typeof templateInput.filename === 'string' ? templateInput.filename.trim() : '';
        if (!filename) {
          throw new ApiRequestError('INVALID_REQUEST', '模板文件名不能为空', { status: 400 });
        }
        if (typeof templateInput.content !== 'string') {
          throw new ApiRequestError('INVALID_REQUEST', '模板内容不能为空', { status: 400 });
        }
        const outcome = analyzeTemplate(client, templateInput.content);
        if (!outcome.ok) {
          throw new ApiRequestError('INVALID_REQUEST', outcome.message, { status: 400 });
        }
        uploadedTemplateCounter += 1;
        const templateVersionId = `tpl-${client}-upload-${uploadedTemplateCounter}`;
        const preview = makePreview(client, outcome.value, {
          sha256: outcome.value.sha256,
          templateVersionId,
          filename,
        });
        template = {
          templateVersionId,
          filename,
          sha256: outcome.value.sha256,
          createdAt: new Date(now()).toISOString(),
          preview,
        };
      }

      const target = template.preview.targets.find((entry) => entry.targetId === input.targetId);
      if (!target) {
        throw new ApiRequestError(
          'INVALID_REQUEST',
          input.targetId ? '模板替换项不存在' : '请选择要替换的项',
          { status: 400 },
        );
      }

      if (templateInput.kind === 'upload') {
        templates[client].unshift(template);
      }

      configCounter += 1;
      const id = `cfg-${configCounter}`;
      const shortId = generateShortId(usedShortIds);
      usedShortIds.add(shortId);
      const item: ConfigSubscription = {
        id,
        shortId,
        name,
        client,
        templateVersionId: template.templateVersionId,
        file: template.filename,
        targetId: target.targetId,
        targetLabel: target.label,
        targetLine: target.line,
        maskedDomain: target.maskedDomain,
        limit: input.limit,
        link: `https://proxyhub.example/config/${id}`,
        createdAt: new Date(now()).toISOString(),
      };
      items.unshift(item);
      requests.set(requestId, {
        digest,
        itemId: id,
        revoked: false,
        result: copyItem(item),
      });
      return copyItem(item);
    },

    async rename(id: string, rawName: string) {
      if (deletedItemIds.has(id)) {
        throw new ApiRequestError('RESOURCE_REVOKED', '配置订阅已删除，不能重命名', { status: 410 });
      }
      const index = items.findIndex((entry) => entry.id === id);
      if (index < 0) {
        throw new ApiRequestError('NOT_FOUND', '配置订阅不存在', { status: 404 });
      }
      const name = normalizeName(rawName);
      const updated = { ...items[index]!, name };
      items[index] = updated;
      return copyItem(updated);
    },

    async remove(id: string) {
      const index = items.findIndex((entry) => entry.id === id);
      if (index < 0) {
        if (deletedItemIds.has(id)) return;
        throw new ApiRequestError('NOT_FOUND', '配置订阅不存在', { status: 404 });
      }
      items.splice(index, 1);
      deletedItemIds.add(id);
      for (const record of requests.values()) {
        if (record.itemId === id) record.revoked = true;
      }
    },
  };
}

export type { SubscriptionClient };
