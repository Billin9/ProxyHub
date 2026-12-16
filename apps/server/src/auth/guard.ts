import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { fail, isApiPath } from '../http.ts';
import { isAllowedWriteRequest, SAFE_HTTP_METHODS } from './origin.ts';
import type { AuthService, ResolvedAdminSession } from './service.ts';

declare module 'fastify' {
  interface FastifyRequest {
    adminSession: ResolvedAdminSession | null;
  }

  interface FastifyInstance {
    auth: AuthService;
  }
}

export interface AuthGuardOptions {
  publicBaseUrl?: string;
}

/**
 * 管理权限统一守卫（仅作用于 /api/* 已匹配的路由）：
 * 1. 所有写操作（非 GET/HEAD/OPTIONS）校验来源，拒绝跨站、缺失或不可信 Origin；
 * 2. 除显式标记 config.public 的公开接口外，均要求有效管理会话 Cookie；
 * 3. 未初始化、未登录、过期或已撤销的会话统一返回 401 UNAUTHORIZED。
 * 订阅地址不位于 /api/* 下，订阅令牌也不被解析为管理会话，因此无法访问管理接口。
 */
export function registerAuthGuard(
  app: FastifyInstance,
  service: AuthService,
  options: AuthGuardOptions = {},
): void {
  app.decorateRequest('adminSession', null);

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isApiPath(request.url)) return;
    if (request.is404) return;
    // 只保护注册在 /api 下的管理路由；静态托管通配路由（如 /*）与未匹配请求交给 404/SPA 回退。
    const matchedRoute = request.routeOptions?.url;
    if (
      matchedRoute === undefined ||
      (matchedRoute !== '/api' && !matchedRoute.startsWith('/api/'))
    ) {
      return;
    }

    const isPublic = request.routeOptions?.config?.public === true;

    if (!SAFE_HTTP_METHODS.has(request.method)) {
      const allowed = isAllowedWriteRequest(request.headers, {
        publicBaseUrl: options.publicBaseUrl,
        protocol: request.protocol,
      });
      if (!allowed) {
        return reply
          .code(403)
          .header('Cache-Control', 'no-store')
          .send(fail(request, 'CSRF_REJECTED', '请求来源校验失败，已拒绝跨站写入'));
      }
    }

    if (isPublic) return;

    const resolution = service.resolveSession(request.headers.cookie);
    if (!resolution.ok) {
      let message = '请先登录管理员账号';
      if (resolution.reason === 'uninitialized') message = '管理员尚未初始化';
      else if (resolution.reason === 'expired') message = '登录已过期，请重新登录';
      else if (resolution.reason === 'invalid') message = '登录已失效，请重新登录';
      return reply
        .code(401)
        .header('Cache-Control', 'no-store')
        .send(
          fail(request, 'UNAUTHORIZED', message, {
            reason: resolution.reason,
          }),
        );
    }
    request.adminSession = resolution.resolved;
  });
}
