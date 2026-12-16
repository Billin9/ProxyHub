import type { RegionLimit } from '@proxyhub/contracts';
import { isValidRegionLimit } from '@proxyhub/contracts';
import { StorageError } from './errors.ts';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export function validationError(message: string): StorageError {
  return new StorageError('VALIDATION_ERROR', message);
}

export function corruptError(message: string, cause?: unknown): StorageError {
  return new StorageError('STORAGE_CORRUPT', message, cause === undefined ? undefined : { cause });
}

export function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw validationError(`${label}不能为空`);
  }
  return value;
}

export function assertTrimmedNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw validationError(`${label}不能为空`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw validationError(`${label}不能为空`);
  }
  return trimmed;
}

/** 名称类字段：去掉首尾空格后不得为空。 */
export function normalizeName(value: unknown, label: string): string {
  const trimmed = assertTrimmedNonEmptyString(value, label);
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw validationError(`${label}包含无效字符`);
  }
  return trimmed;
}

export function normalizeIso(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw validationError(`${label}必须为 ISO 8601 时间`);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw validationError(`${label}必须为有效的 ISO 8601 时间`);
  }
  return new Date(ms).toISOString();
}

export function normalizeOptionalIso(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  return normalizeIso(value, label);
}

export function assertSafeId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) {
    throw validationError(`${label}无效`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value) || value.includes('..')) {
    throw validationError(`${label}无效`);
  }
  return value;
}

export function assertInteger(
  value: unknown,
  label: string,
  options: { min?: number; max?: number } = {},
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw validationError(`${label}必须为整数`);
  }
  if (options.min !== undefined && value < options.min) {
    throw validationError(`${label}不能小于 ${options.min}`);
  }
  if (options.max !== undefined && value > options.max) {
    throw validationError(`${label}不能大于 ${options.max}`);
  }
  return value;
}

export function assertRegionLimit(value: unknown, label = '每地区上限'): RegionLimit {
  if (!isValidRegionLimit(value)) {
    throw validationError(`${label}必须为正整数且可被安全表示`);
  }
  return value;
}

export function assertFiniteNumber(value: unknown, label: string, min?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw validationError(`${label}必须为有限数值`);
  }
  if (min !== undefined && value < min) {
    throw validationError(`${label}不能小于 ${min}`);
  }
  return value;
}

export function normalizeSecretOrToken(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw validationError(`${label}不能为空`);
  }
  if (/\s/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) {
    throw validationError(`${label}格式无效`);
  }
  return value;
}

export function normalizeUrl(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw validationError(`${label}不能为空`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw validationError(`${label}不能为空`);
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw validationError(`${label}包含无效字符`);
  }
  return trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 校验可无损 JSON 序列化的值，避免字段在持久化时被静默丢弃。 */
export function assertJsonObject(value: unknown, label: string): JsonObject {
  if (!isPlainObject(value)) {
    throw validationError(`${label}必须为对象`);
  }
  return assertJsonValue(value, label) as JsonObject;
}

export function assertJsonValue(value: unknown, label: string, depth = 0): JsonValue {
  if (depth > 64) {
    throw validationError(`${label}嵌套层级过深`);
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw validationError(`${label}包含无效数值`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertJsonValue(item, label, depth + 1);
    }
    return value as JsonValue[];
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (typeof key !== 'string' || key.length === 0) {
        throw validationError(`${label}包含无效字段`);
      }
      assertJsonValue(item, label, depth + 1);
    }
    return value as { [key: string]: JsonValue };
  }
  throw validationError(`${label}包含无法序列化的值`);
}

export function stringifyJson(value: unknown, label: string): string {
  assertJsonValue(value, label);
  return JSON.stringify(value);
}

export function parseJson(text: string, label: string): JsonValue {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw corruptError(`${label}数据损坏`, error);
  }
  try {
    return assertJsonValue(parsed, label);
  } catch (error) {
    throw corruptError(`${label}数据损坏`, error);
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
