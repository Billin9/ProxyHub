export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/** IPv6 地址放入 URL/authority 时需要方括号，普通域名与 IPv4 原样。 */
export function formatHostForAuthority(server: string): string {
  return server.includes(':') ? `[${server}]` : server;
}

export function hasControlCharacters(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
