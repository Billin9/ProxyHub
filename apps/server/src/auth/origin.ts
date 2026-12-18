import type { IncomingHttpHeaders } from 'node:http';

export const SAFE_HTTP_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface OriginCheckOptions {
  /** 部署者指定的访问基址（http:// 或 https://）；设置后只接受该来源。 */
  publicBaseUrl?: string;
  /** 未配置基址时用于推导同源地址的请求协议（Fastify request.protocol）。 */
  protocol?: string;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** 计算本次管理写入期望的来源：优先访问基址，否则由代理头/Host 推导同源。 */
export function expectedRequestOrigin(
  headers: IncomingHttpHeaders,
  options: OriginCheckOptions = {},
): string | null {
  if (options.publicBaseUrl !== undefined && options.publicBaseUrl !== '') {
    return normalizeOrigin(options.publicBaseUrl);
  }
  const forwardedHost = firstHeader(headers['x-forwarded-host'])?.split(',')[0]?.trim();
  const host = forwardedHost || firstHeader(headers.host)?.trim();
  if (!host) return null;
  const forwardedProto = firstHeader(headers['x-forwarded-proto'])?.split(',')[0]?.trim();
  const proto = (forwardedProto || options.protocol || 'http').toLowerCase();
  if (proto !== 'http' && proto !== 'https') return null;
  return normalizeOrigin(`${proto}://${host}`);
}

/**
 * 管理写入来源校验：
 * - 跨站（Sec-Fetch-Site: cross-site）、Origin: null、缺少来源信息一律拒绝；
 * - 优先校验 Origin 头，缺失时回退到 Referer 的 origin；
 * - 来源必须与访问基址（或同源 Host/代理头）完全一致。
 */
export function isAllowedWriteRequest(
  headers: IncomingHttpHeaders,
  options: OriginCheckOptions = {},
): boolean {
  const secFetchSite = firstHeader(headers['sec-fetch-site'])?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;

  const expected = expectedRequestOrigin(headers, options);
  if (expected === null) return false;

  const originHeader = firstHeader(headers.origin)?.trim();
  let supplied: string | null = null;
  if (originHeader !== undefined && originHeader !== '') {
    if (originHeader.toLowerCase() === 'null') return false;
    supplied = normalizeOrigin(originHeader);
  } else {
    const referer = firstHeader(headers.referer)?.trim();
    if (referer) {
      try {
        const url = new URL(referer);
        supplied = url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
      } catch {
        supplied = null;
      }
    }
  }
  return supplied !== null && supplied === expected;
}
