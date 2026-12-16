import { createHash } from 'node:crypto';
import { templateError, templateFailure, templateSuccess, type TemplateResult } from './errors.ts';
import type { TemplateLineEndings } from './types.ts';

export type TemplateSource = Uint8Array | string;

/** 统一输入为原始字节；字符串按 UTF-8 编码（保留字符串中可能存在的 BOM 字符）。 */
export function toTemplateBuffer(source: TemplateSource): Buffer {
  if (typeof source === 'string') {
    return Buffer.from(source, 'utf8');
  }
  if (source instanceof Uint8Array) {
    return Buffer.from(source);
  }
  throw new TypeError('模板内容必须为字符串或字节数组');
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface DecodedTemplateText {
  text: string;
  bom: boolean;
}

/**
 * 严格按 UTF-8 解码并单独记录 BOM。
 * 去除 BOM 后文本的字符偏移需加上 3 字节 BOM 偏移才能得到原文件字节偏移。
 */
export function decodeTemplateText(bytes: Buffer): TemplateResult<DecodedTemplateText> {
  const bom =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const body = bom ? bytes.subarray(3) : bytes;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return templateFailure(templateError('invalid_encoding'));
  }
  return templateSuccess({ text, bom });
}

/** 按原文件字节判定换行风格（与 fixtures/templates/index.json 的 line_endings 一致）。 */
export function detectLineEndings(text: string): TemplateLineEndings {
  const hasCrlf = text.includes('\r\n');
  const withoutCrlf = text.replaceAll('\r\n', '');
  const hasLf = withoutCrlf.includes('\n');
  const hasCr = withoutCrlf.includes('\r');
  if (hasCrlf && !hasLf && !hasCr) return 'crlf';
  if (hasLf && !hasCrlf && !hasCr) return 'lf';
  if (!hasCrlf && !hasLf && !hasCr) return 'none';
  return 'mixed';
}

export interface ParsedTemplateUrl {
  url: URL;
}

const TEMPLATE_URL_WHITESPACE = /[\s\u0000-\u001f\u007f]/;

/** 校验模板中已有地址：必须是带主机名的 http(s) URL，且不含空白或控制字符。 */
export function parseTemplateUrl(raw: string): ParsedTemplateUrl | null {
  if (raw.length === 0 || TEMPLATE_URL_WHITESPACE.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.hostname.length === 0) return null;
  return { url };
}

/** 脱敏域名预览：仅保留主机名，路径、查询参数、令牌与用户信息全部隐藏。 */
export function maskHostname(hostname: string): string {
  return `${hostname}/***`;
}
