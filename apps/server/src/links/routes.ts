import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { redactSensitiveText } from './base-url.ts';
import {
  SUBSCRIPTION_ROUTE_PATHS,
  SENSITIVE_RESPONSE_HEADERS,
  subscriptionBasePath,
} from './base-url.ts';
import { requestIdOf } from '../http.ts';
import type { IssuedLinkKind } from '../storage/index.ts';
import type { LinkService } from './service.ts';
import type { SubscriptionDenied } from './types.ts';

const ROUTE_ENTRIES = Object.entries(SUBSCRIPTION_ROUTE_PATHS) as Array<
  [IssuedLinkKind, string]
>;

function sendDenied(
  request: FastifyRequest,
  reply: FastifyReply,
  denied: SubscriptionDenied,
) {
  return reply
    .code(denied.status)
    .headers(denied.headers)
    .type('application/json; charset=utf-8')
    .send({
      requestId: requestIdOf(request),
      error: { code: denied.code, message: denied.message },
    });
}

/**
 * 注册四类订阅地址的只读路由（均在 `/api/*` 之外，仅使用路径中的高熵令牌鉴权）。
 * 所有响应（成功与失败）禁止缓存；查询参数完全忽略，客户端无法修改资源类型、客户端或地区上限。
 */
export function registerSubscriptionRoutes(app: FastifyInstance, service: LinkService): void {
  const prefix = subscriptionBasePath(service.trustedBaseUrl);
  for (const [kind, path] of ROUTE_ENTRIES) {
    const routePaths = prefix.length === 0 ? [path] : [path, `${prefix}${path}`];
    const handler = async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const params = request.params as { token?: unknown };
        const token = typeof params.token === 'string' ? params.token : '';
        const result = service.openSubscription(kind, token);
        if (!result.ok) return sendDenied(request, reply, result);
        return reply
          .code(200)
          .headers({ ...SENSITIVE_RESPONSE_HEADERS, ...result.headers })
          .type(result.contentType)
          .send(result.body);
      } catch (error) {
        // 只记录脱敏消息，绝不输出令牌或完整订阅链接；由统一错误处理返回通用错误。
        request.log.error(
          { error: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
          '订阅请求处理失败',
        );
        throw error;
      }
    };
    for (const routePath of routePaths) app.get(routePath, handler);
  }
}
