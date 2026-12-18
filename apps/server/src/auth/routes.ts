import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ROUTES } from '@proxyhub/contracts';
import { fail, ok } from '../http.ts';
import {
  AuthError,
  type AuthService,
  type ResolvedAdminSession,
  type SessionCookieOptions,
} from './service.ts';
import { isSessionCookieSecure } from './session.ts';

export interface AuthRouteOptions {
  /** 部署者指定的访问基址；用于按 scheme 决定 Cookie Secure。 */
  publicBaseUrl?: string;
  /** 是否启用内置 HTTPS 监听。 */
  tlsEnabled?: boolean;
}

function sendAuthError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply {
  if (error instanceof AuthError) {
    if (error.retryAfterSeconds !== undefined) {
      reply.header('Retry-After', String(error.retryAfterSeconds));
    }
    return reply.code(error.status).send(fail(request, error.code, error.message, error.details));
  }
  throw error;
}

function requireAdminSession(request: FastifyRequest): ResolvedAdminSession {
  if (request.adminSession === null) {
    throw new AuthError('UNAUTHORIZED', 401, '请先登录管理员账号');
  }
  return request.adminSession;
}

function cookieOptionsFor(
  request: FastifyRequest,
  options: AuthRouteOptions,
): SessionCookieOptions {
  return {
    secure: isSessionCookieSecure({
      ...(options.tlsEnabled === undefined ? {} : { tlsEnabled: options.tlsEnabled }),
      ...(options.publicBaseUrl === undefined ? {} : { publicBaseUrl: options.publicBaseUrl }),
      requestProtocol: request.protocol,
    }),
  };
}

/**
 * 管理会话接口（契约见 packages/contracts/http-api.md）：
 * - GET    /api/session             读取当前会话状态（公开；未初始化返回 uninitialized）
 * - POST   /api/sessions            密码登录，签发 HttpOnly/SameSite Cookie（HTTPS 下带 Secure）
 * - DELETE /api/sessions/current    退出登录，仅撤销当前会话
 * - PUT    /api/password            验证当前密码后改密，撤销全部管理会话
 */
export function registerAuthRoutes(
  app: FastifyInstance,
  service: AuthService,
  options: AuthRouteOptions = {},
): void {
  app.get(ROUTES.session, { config: { public: true } }, async (request) => {
    return ok(request, service.getSessionStatus(request.headers.cookie));
  });

  app.post(ROUTES.sessions, { config: { public: true } }, async (request, reply) => {
    try {
      const result = await service.login(
        request.body,
        request.ip,
        cookieOptionsFor(request, options),
      );
      return reply.header('Set-Cookie', result.cookie).send(ok(request, result.session));
    } catch (error) {
      return sendAuthError(request, reply, error);
    }
  });

  app.delete(ROUTES.currentSession, async (request, reply) => {
    try {
      const resolved = requireAdminSession(request);
      const result = service.logout(resolved, cookieOptionsFor(request, options));
      return reply.header('Set-Cookie', result.cookie).send(ok(request, result.data));
    } catch (error) {
      return sendAuthError(request, reply, error);
    }
  });

  app.put(ROUTES.password, async (request, reply) => {
    try {
      const resolved = requireAdminSession(request);
      const result = await service.changePassword(
        request.body,
        resolved,
        cookieOptionsFor(request, options),
      );
      return reply.header('Set-Cookie', result.cookie).send(ok(request, result.data));
    } catch (error) {
      return sendAuthError(request, reply, error);
    }
  });
}
