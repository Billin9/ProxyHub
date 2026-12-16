import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type {
  ApiErrorCode,
  ApiFailure,
  ApiSuccess,
  RequestId,
} from '@proxyhub/contracts';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** true 表示匿名可访问的公开接口（健康检查、登录与会话状态）；其余 /api/* 需要管理员会话。 */
    public?: boolean;
  }
}

const requestIds = new WeakMap<FastifyRequest, RequestId>();

export function setRequestId(request: FastifyRequest, requestId: RequestId): void {
  requestIds.set(request, requestId);
}

export function requestIdOf(request: FastifyRequest): RequestId {
  return requestIds.get(request) ?? randomUUID();
}

export function ok<T>(request: FastifyRequest, data: T): ApiSuccess<T> {
  return { requestId: requestIdOf(request), data };
}

export function fail(
  request: FastifyRequest,
  code: ApiErrorCode,
  message: string,
  details?: unknown,
): ApiFailure {
  const error: ApiFailure['error'] =
    details === undefined ? { code, message } : { code, message, details };
  return { requestId: requestIdOf(request), error };
}

export function isApiPath(url: string): boolean {
  const pathname = url.split('?')[0] ?? url;
  return pathname === '/api' || pathname.startsWith('/api/');
}
