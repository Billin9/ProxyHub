import { StorageError } from '../storage/index.ts';

/** 链接与分发权限模块错误码；消息面向用户，绝不包含令牌、完整链接或节点凭据。 */
export type LinkErrorCode =
  | 'INVALID_REQUEST'
  | 'INVALID_LIMIT'
  | 'INVALID_BASE_URL'
  | 'BASE_URL_REQUIRED'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'REQUEST_ID_CONFLICT'
  | 'RESOURCE_REVOKED'
  | 'TOKEN_REVOKED'
  | 'NODE_NOT_ELIGIBLE'
  | 'SHADOWROCKET_UNSUPPORTED'
  | 'STATE_CONFLICT'
  | 'CONFIG_RENDER_UNAVAILABLE'
  | 'DISTRIBUTION_SUSPENDED';

export interface LinkErrorOptions {
  cause?: unknown;
  /** 覆盖默认 HTTP 状态码（用于订阅读取等特殊场景）。 */
  status?: number;
  /** 可选结构化非敏感细节（如禁用原因码），不得包含令牌、链接或凭据。 */
  details?: unknown;
}

const DEFAULT_STATUS: Readonly<Record<LinkErrorCode, number>> = {
  INVALID_REQUEST: 400,
  INVALID_LIMIT: 400,
  INVALID_BASE_URL: 400,
  BASE_URL_REQUIRED: 503,
  NOT_FOUND: 404,
  ALREADY_EXISTS: 409,
  REQUEST_ID_CONFLICT: 409,
  RESOURCE_REVOKED: 410,
  TOKEN_REVOKED: 410,
  NODE_NOT_ELIGIBLE: 409,
  SHADOWROCKET_UNSUPPORTED: 409,
  STATE_CONFLICT: 409,
  CONFIG_RENDER_UNAVAILABLE: 503,
  DISTRIBUTION_SUSPENDED: 503,
};

export class LinkError extends Error {
  readonly code: LinkErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: LinkErrorCode, message: string, options: LinkErrorOptions = {}) {
    super(message);
    this.name = 'LinkError';
    this.code = code;
    this.status = options.status ?? DEFAULT_STATUS[code];
    this.details = options.details;
    if (options.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

export function linkError(code: LinkErrorCode, message: string, options?: LinkErrorOptions): LinkError {
  return new LinkError(code, message, options);
}

export function isLinkError(value: unknown): value is LinkError {
  return value instanceof LinkError;
}

/** 把存储层错误映射为链接模块错误；未知异常保持原样。 */
export function rethrowAsLinkError(error: unknown): never {
  if (error instanceof LinkError) throw error;
  if (error instanceof StorageError) {
    // 数据库写事务会把回调内抛出的自定义错误包装为 STORAGE_WRITE_FAILED；
    // 此处还原为原始 LinkError，保持对外错误码与 HTTP 语义。
    const cause = (error as { cause?: unknown }).cause;
    if (error.code === 'STORAGE_WRITE_FAILED' && cause instanceof LinkError) {
      throw cause;
    }
    switch (error.code) {
      case 'VALIDATION_ERROR':
        throw new LinkError('INVALID_REQUEST', error.message, { cause: error });
      case 'NOT_FOUND':
        throw new LinkError('NOT_FOUND', error.message, { cause: error });
      case 'ALREADY_EXISTS':
        throw new LinkError('ALREADY_EXISTS', error.message, { cause: error });
      case 'REQUEST_ID_CONFLICT':
        throw new LinkError('REQUEST_ID_CONFLICT', error.message, { cause: error });
      case 'RESOURCE_REVOKED':
        throw new LinkError('RESOURCE_REVOKED', error.message, { cause: error });
      case 'TOKEN_REVOKED':
        throw new LinkError('TOKEN_REVOKED', '该令牌已撤销，不能重新签发', { cause: error });
      case 'STATE_CONFLICT':
        throw new LinkError('STATE_CONFLICT', error.message, { cause: error });
      default:
        throw error;
    }
  }
  throw error;
}
