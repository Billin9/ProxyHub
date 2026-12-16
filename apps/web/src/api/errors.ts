import type { ApiErrorCode } from '@proxyhub/contracts';

export interface ApiRequestErrorOptions {
  status?: number;
  retryAfterSeconds?: number;
  cause?: unknown;
}

/** 前端统一的接口错误；code 与契约 API_ERROR_CODES 对齐，message 面向用户。 */
export class ApiRequestError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly retryAfterSeconds?: number;

  constructor(code: ApiErrorCode, message: string, options: ApiRequestErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ApiRequestError';
    this.code = code;
    this.status = options.status ?? 400;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export function isApiRequestError(error: unknown): error is ApiRequestError {
  return error instanceof ApiRequestError;
}

/** 把任意异常转成面向用户的中文提示；未知错误使用兜底文案。 */
export function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiRequestError && error.message) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}
