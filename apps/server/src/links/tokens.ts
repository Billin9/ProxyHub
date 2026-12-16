import { randomBytes, randomUUID } from 'node:crypto';
import {
  SHORT_ID_ALPHABET,
  SHORT_ID_LENGTH,
  isShortId,
  type ShortId,
} from '@proxyhub/contracts';
import { LinkError } from './errors.ts';

/** 链接令牌：32 字节密码学随机数的 base64url 编码（256 位熵，43 个 URL 安全字符）。 */
export const LINK_TOKEN_BYTES = 32;
export const LINK_TOKEN_LENGTH = 43;
export const LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const MAX_TOKEN_LENGTH = 512;
const MAX_SHORT_ID_ATTEMPTS = 128;
const USABLE_TOKEN_PATTERN = /^[A-Za-z0-9._~-]{1,512}$/;

/** 生成新的高熵随机链接令牌；与短编号完全独立生成。 */
export function generateLinkToken(): string {
  return randomBytes(LINK_TOKEN_BYTES).toString('base64url');
}

export function isGeneratedLinkToken(value: unknown): value is string {
  return typeof value === 'string' && LINK_TOKEN_PATTERN.test(value);
}

/** 路径参数中的令牌只做安全边界校验，兼容测试或历史记录中的既有令牌格式。 */
export function isUsableLinkToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TOKEN_LENGTH &&
    USABLE_TOKEN_PATTERN.test(value)
  );
}

/** 生成与令牌无关的 6 位短编号（密码学随机，字符集 32 字符，模运算无偏）。 */
export function generateShortId(): ShortId {
  let result = '';
  while (result.length < SHORT_ID_LENGTH) {
    const bytes = randomBytes(16);
    for (const byte of bytes) {
      if (result.length >= SHORT_ID_LENGTH) break;
      result += SHORT_ID_ALPHABET[byte % SHORT_ID_ALPHABET.length];
    }
  }
  return result;
}

export interface LinkIdGenerators {
  token: () => string;
  shortId: () => ShortId;
  id: () => string;
}

export const DEFAULT_LINK_ID_GENERATORS: LinkIdGenerators = {
  token: generateLinkToken,
  shortId: generateShortId,
  id: () => randomUUID(),
};

export function allocateShortId(
  generate: () => ShortId,
  isUsed: (candidate: ShortId) => boolean,
): ShortId {
  for (let attempt = 0; attempt < MAX_SHORT_ID_ATTEMPTS; attempt += 1) {
    const candidate = generate();
    if (isShortId(candidate) && !isUsed(candidate)) return candidate;
  }
  throw new LinkError('ALREADY_EXISTS', '短编号生成冲突，请重试');
}

export function assertGeneratedLinkToken(generate: () => string): string {
  const token = generate();
  if (!isUsableLinkToken(token)) {
    throw new LinkError('INVALID_REQUEST', '生成的链接令牌无效');
  }
  return token;
}
