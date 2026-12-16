import {
  buildShadowrocketSingleNodeExport,
  renderClashProviderYaml,
  toClashProxy,
  toQxServerLine,
  type CandidateNode,
  type ClashProxy,
} from '../nodes/index.ts';
import type { RawNode } from '../storage/index.ts';
import { replaceTemplateTarget } from '../templates/index.ts';
import { LinkError } from './errors.ts';
import type { ConfigRenderInput, ConfigRenderer } from './types.ts';

const BASE_PROXY_FIELDS = new Set(['name', 'type', 'server', 'port']);

/** 把存储层原始节点还原为转换器使用的候选节点；显示名由调用方按发布排名覆盖。 */
export function rawNodeToCandidate(sourceId: string, raw: RawNode): CandidateNode {
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw.connection)) {
    if (BASE_PROXY_FIELDS.has(key)) continue;
    params[key] = value;
  }
  return {
    sourceId,
    nodeKey: raw.nodeKey,
    name: raw.name,
    protocol: raw.protocol,
    server: raw.server,
    port: raw.port,
    params,
    raw: raw.connection,
  };
}

export interface RenderNodeEntry {
  sourceId: string;
  raw: RawNode;
  /** 发布排名中的显示名，保持与首页一致。 */
  displayName: string;
}

/**
 * 渲染 Clash Provider 节点列表。无法转换的节点按 fail-closed 跳过，避免输出不完整配置。
 * 空列表输出合法的 `proxies: []`。
 */
export function renderClashProviderContent(entries: readonly RenderNodeEntry[]): string {
  const proxies: ClashProxy[] = [];
  for (const entry of entries) {
    try {
      proxies.push(
        toClashProxy(rawNodeToCandidate(entry.sourceId, entry.raw), {
          displayName: entry.displayName,
        }),
      );
    } catch {
      // 节点无法无损表达或转换异常：跳过，不把错误节点写入订阅内容。
    }
  }
  return renderClashProviderYaml(proxies);
}

/** 渲染 QX Server Remote 节点列表（每行一条，空列表输出空文本）。 */
export function renderQxServerRemoteContent(entries: readonly RenderNodeEntry[]): string {
  const lines: string[] = [];
  for (const entry of entries) {
    try {
      lines.push(
        toQxServerLine(rawNodeToCandidate(entry.sourceId, entry.raw), {
          displayName: entry.displayName,
        }),
      );
    } catch {
      // 同 Clash：转换失败时跳过，避免输出不完整配置。
    }
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

/** 渲染 Shadowrocket 单节点订阅内容（Base64 单条分享链接）；不兼容或异常返回 null。 */
export function renderShadowrocketSubscriptionContent(entry: RenderNodeEntry): string | null {
  try {
    const exported = buildShadowrocketSingleNodeExport(
      rawNodeToCandidate(entry.sourceId, entry.raw),
      { displayName: entry.displayName },
    );
    return exported.enabled ? exported.subscriptionContent : null;
  } catch {
    return null;
  }
}

export interface ByteSpan {
  start: number;
  length: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readSpanObject(value: unknown): ByteSpan | null {
  if (!isPlainRecord(value)) return null;
  const start = value['start'];
  const length = value['length'];
  const end = value['end'];
  if (typeof start === 'number' && Number.isSafeInteger(start) && start >= 0) {
    if (typeof length === 'number' && Number.isSafeInteger(length) && length > 0) {
      return { start, length };
    }
    if (
      typeof end === 'number' &&
      Number.isSafeInteger(end) &&
      end > start
    ) {
      return { start, length: end - start };
    }
  }
  return null;
}

/**
 * 从配置替换项中读取目标 URL 的原始字节范围（`byteSpan: { start, length }` 或顶层 `byteStart`/`byteLength`）。
 * PH21 的模板解析器可直接写入该范围，内置渲染器据此精确替换 URL 字节。
 */
export function extractConfiguredByteSpan(replacements: unknown): ByteSpan | null {
  if (!isPlainRecord(replacements)) return null;
  for (const key of ['byteSpan', 'urlByteSpan', 'span']) {
    const span = readSpanObject(replacements[key]);
    if (span !== null) return span;
  }
  const start = replacements['byteStart'];
  const length = replacements['byteLength'];
  if (
    typeof start === 'number' &&
    Number.isSafeInteger(start) &&
    start >= 0 &&
    typeof length === 'number' &&
    Number.isSafeInteger(length) &&
    length > 0
  ) {
    return { start, length };
  }
  return null;
}

/**
 * 按原始字节范围替换模板中的目标 URL，其余字节（BOM、换行、引号、注释与参数）逐字保留。
 * 范围非法或越界时抛出 CONFIG_RENDER_UNAVAILABLE，不回显模板内容。
 */
export function replaceBytesAtSpan(
  template: Uint8Array,
  span: ByteSpan,
  replacement: string,
): Uint8Array {
  if (
    !Number.isSafeInteger(span.start) ||
    !Number.isSafeInteger(span.length) ||
    span.start < 0 ||
    span.length <= 0 ||
    span.start + span.length > template.length
  ) {
    throw new LinkError('CONFIG_RENDER_UNAVAILABLE', '完整配置模板替换范围无效');
  }
  const source = Buffer.from(template.buffer, template.byteOffset, template.byteLength);
  const replacementBytes = Buffer.from(replacement, 'utf8');
  return new Uint8Array(
    Buffer.concat([
      source.subarray(0, span.start),
      replacementBytes,
      source.subarray(span.start + span.length),
    ]),
  );
}

/** 从配置替换项中读取 PH08 模板目标标识（`targetId`）。 */
export function extractConfiguredTargetId(replacements: unknown): string | null {
  if (!isPlainRecord(replacements)) return null;
  const targetId = replacements['targetId'];
  return typeof targetId === 'string' && targetId.trim().length > 0 ? targetId : null;
}

/**
 * 内置完整配置渲染器：
 * 1. 优先按 PH08 模板模块约定使用 `config.replacements.targetId` 调用 `replaceTemplateTarget`
 *    （重新解析、仅替换目标 URL 字节并做重解析校验）；
 * 2. 否则兼容 `byteSpan` 字节范围替换（供测试或显式提供范围时使用）。
 * 无法识别目标时拒绝输出（避免回显原模板中的第三方链接与凭据）。
 */
export const defaultConfigRenderer: ConfigRenderer = (input: ConfigRenderInput): Uint8Array => {
  const targetId = extractConfiguredTargetId(input.config.replacements);
  if (targetId !== null) {
    const replaced = replaceTemplateTarget(
      input.config.client,
      input.template,
      targetId,
      input.providerUrl,
    );
    if (!replaced.ok) {
      throw new LinkError('CONFIG_RENDER_UNAVAILABLE', '完整配置模板替换失败');
    }
    return new Uint8Array(replaced.value.bytes);
  }
  const span = extractConfiguredByteSpan(input.config.replacements);
  if (span === null) {
    throw new LinkError('CONFIG_RENDER_UNAVAILABLE', '尚未提供可用的完整配置渲染器或目标替换范围');
  }
  return replaceBytesAtSpan(input.template, span, input.providerUrl);
};
