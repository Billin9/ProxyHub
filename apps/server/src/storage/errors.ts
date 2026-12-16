/** 存储层错误码；错误消息面向用户且不包含链接、令牌、密码或节点凭据。 */
export type StorageErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'VERSION_CONFLICT'
  | 'STATE_CONFLICT'
  | 'SOURCE_DISABLED'
  | 'TASK_CLOSED'
  | 'TASK_RUNNING'
  | 'RESOURCE_REVOKED'
  | 'TOKEN_REVOKED'
  | 'REQUEST_ID_CONFLICT'
  | 'SCHEMA_TOO_NEW'
  | 'STORAGE_WRITE_FAILED'
  | 'STORAGE_READ_FAILED'
  | 'STORAGE_CORRUPT';

export interface StorageErrorOptions {
  cause?: unknown;
}

/** 存储层统一错误类型。cause 仅供调试，不写入日志或响应。 */
export class StorageError extends Error {
  readonly code: StorageErrorCode;

  constructor(code: StorageErrorCode, message: string, options?: StorageErrorOptions) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    if (options?.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

export function isStorageError(value: unknown): value is StorageError {
  return value instanceof StorageError;
}
