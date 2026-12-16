import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@proxyhub/contracts';

/**
 * Argon2id 参数（单位与 Node.js crypto.argon2 一致：memory = KiB）。
 * 默认取 OWASP Password Storage Cheat Sheet 推荐的低内存档：m=19 MiB、t=2、p=1。
 */
export interface Argon2idParameters {
  memoryKiB: number;
  passes: number;
  parallelism: number;
  tagLength: number;
  saltLength: number;
}

export const DEFAULT_ARGON2ID_PARAMETERS: Readonly<Argon2idParameters> = Object.freeze({
  memoryKiB: 19456,
  passes: 2,
  parallelism: 1,
  tagLength: 32,
  saltLength: 16,
});

const PHC_PATTERN =
  /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+={0,2})\$([A-Za-z0-9+/]+={0,2})$/;

/** 校验存储的哈希参数范围，避免被篡改的摘要把校验变成资源消耗攻击。 */
const MAX_MEMORY_KIB = 1024 * 1024;
const MIN_MEMORY_KIB = 1024;
const MAX_PASSES = 16;
const MAX_PARALLELISM = 16;
const MIN_SALT_BYTES = 8;
const MAX_SALT_BYTES = 64;
const MIN_TAG_BYTES = 16;
const MAX_TAG_BYTES = 64;

export interface ParsedArgon2idHash {
  memoryKiB: number;
  passes: number;
  parallelism: number;
  salt: Buffer;
  hash: Buffer;
}

function encodeBase64NoPadding(bytes: Buffer): string {
  return bytes.toString('base64').replace(/=+$/u, '');
}

function decodeBase64Strict(text: string): Buffer | null {
  const withoutPadding = text.replace(/=+$/u, '');
  if (withoutPadding.length === 0 || withoutPadding.length % 4 === 1) return null;
  const padded = withoutPadding + '='.repeat((4 - (withoutPadding.length % 4)) % 4);
  const decoded = Buffer.from(padded, 'base64');
  if (encodeBase64NoPadding(decoded) !== withoutPadding) return null;
  return decoded;
}

function deriveArgon2id(
  password: string,
  salt: Buffer,
  parameters: {
    memoryKiB: number;
    passes: number;
    parallelism: number;
    tagLength: number;
  },
): Promise<Buffer> {
  const message = Buffer.from(password, 'utf8');
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      {
        message,
        nonce: salt,
        memory: parameters.memoryKiB,
        passes: parameters.passes,
        parallelism: parameters.parallelism,
        tagLength: parameters.tagLength,
      },
      (error, derivedKey) => {
        if (error) reject(error);
        else resolve(derivedKey);
      },
    );
  });
}

/** 生成 PHC 字符串格式的 Argon2id 加盐哈希（每次生成独立随机盐）。 */
export async function hashPassword(
  password: string,
  parameters: Readonly<Argon2idParameters> = DEFAULT_ARGON2ID_PARAMETERS,
): Promise<string> {
  if (typeof password !== 'string') {
    throw new TypeError('密码必须为字符串');
  }
  const salt = randomBytes(parameters.saltLength);
  const hash = await deriveArgon2id(password, salt, parameters);
  return [
    '$argon2id$v=19',
    `$m=${parameters.memoryKiB},t=${parameters.passes},p=${parameters.parallelism}`,
    `$${encodeBase64NoPadding(salt)}`,
    `$${encodeBase64NoPadding(hash)}`,
  ].join('');
}

/** 解析 PHC 格式 Argon2id 哈希；格式或参数不合法时返回 null（校验时按失败处理）。 */
export function parseArgon2idHash(encoded: string): ParsedArgon2idHash | null {
  if (typeof encoded !== 'string') return null;
  const match = PHC_PATTERN.exec(encoded);
  if (!match) return null;
  const memoryKiB = Number(match[1]);
  const passes = Number(match[2]);
  const parallelism = Number(match[3]);
  if (
    !Number.isSafeInteger(memoryKiB) ||
    !Number.isSafeInteger(passes) ||
    !Number.isSafeInteger(parallelism)
  ) {
    return null;
  }
  if (memoryKiB < MIN_MEMORY_KIB || memoryKiB > MAX_MEMORY_KIB) return null;
  if (passes < 1 || passes > MAX_PASSES) return null;
  if (parallelism < 1 || parallelism > MAX_PARALLELISM) return null;
  const salt = decodeBase64Strict(match[4] ?? '');
  const hash = decodeBase64Strict(match[5] ?? '');
  if (salt === null || hash === null) return null;
  if (salt.length < MIN_SALT_BYTES || salt.length > MAX_SALT_BYTES) return null;
  if (hash.length < MIN_TAG_BYTES || hash.length > MAX_TAG_BYTES) return null;
  return { memoryKiB, passes, parallelism, salt, hash };
}

/** 校验密码与存储哈希是否匹配；任何格式异常都按不匹配处理，不抛错。 */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  if (typeof password !== 'string') return false;
  const parsed = parseArgon2idHash(encoded);
  if (parsed === null) return false;
  try {
    const derived = await deriveArgon2id(password, parsed.salt, {
      memoryKiB: parsed.memoryKiB,
      passes: parsed.passes,
      parallelism: parsed.parallelism,
      tagLength: parsed.hash.length,
    });
    if (derived.length !== parsed.hash.length) return false;
    return timingSafeEqual(derived, parsed.hash);
  } catch {
    return false;
  }
}

/** 校验密码长度边界；返回面向用户的中文错误或 null，消息不包含输入内容。 */
export function passwordPolicyError(value: unknown, label = '密码'): string | null {
  if (typeof value !== 'string') return `请输入${label}`;
  if (value.length < PASSWORD_MIN_LENGTH) {
    return `${label}至少需要 ${PASSWORD_MIN_LENGTH} 个字符`;
  }
  if (value.length > PASSWORD_MAX_LENGTH) {
    return `${label}不能超过 ${PASSWORD_MAX_LENGTH} 个字符`;
  }
  return null;
}
