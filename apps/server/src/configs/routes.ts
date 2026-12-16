import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ROUTES,
  type ApiErrorCode,
  type ApiTemplatePreview,
  type ConfigSubscriptionDeleteData,
  type ConfigSubscriptionMutationData,
} from '@proxyhub/contracts';
import { fail, ok, requestIdOf } from '../http.ts';
import { redactSensitiveText } from '../links/base-url.ts';
import { LinkError, type LinkErrorCode } from '../links/errors.ts';
import type { ConfigSubscriptionService } from './service.ts';
import { TEMPLATE_REQUEST_BODY_LIMIT } from './types.ts';

interface MappedError {
  code: ApiErrorCode;
  status: number;
}

const ERROR_MAP: Readonly<Record<LinkErrorCode, MappedError>> = {
  INVALID_REQUEST: { code: 'INVALID_REQUEST', status: 400 },
  INVALID_LIMIT: { code: 'INVALID_LIMIT', status: 400 },
  INVALID_BASE_URL: { code: 'INVALID_REQUEST', status: 400 },
  BASE_URL_REQUIRED: { code: 'BASE_URL_REQUIRED', status: 503 },
  NOT_FOUND: { code: 'NOT_FOUND', status: 404 },
  ALREADY_EXISTS: { code: 'INVALID_REQUEST', status: 409 },
  REQUEST_ID_CONFLICT: { code: 'REQUEST_ID_CONFLICT', status: 409 },
  RESOURCE_REVOKED: { code: 'RESOURCE_REVOKED', status: 410 },
  TOKEN_REVOKED: { code: 'RESOURCE_REVOKED', status: 410 },
  NODE_NOT_ELIGIBLE: { code: 'NODE_NOT_ELIGIBLE', status: 409 },
  SHADOWROCKET_UNSUPPORTED: { code: 'SHADOWROCKET_UNSUPPORTED', status: 409 },
  STATE_CONFLICT: { code: 'INVALID_REQUEST', status: 409 },
  CONFIG_RENDER_UNAVAILABLE: { code: 'INTERNAL_ERROR', status: 503 },
  DISTRIBUTION_SUSPENDED: { code: 'DISTRIBUTION_SUSPENDED', status: 503 },
};

function sendConfigError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply {
  if (error instanceof LinkError) {
    const mapped = ERROR_MAP[error.code];
    return reply
      .code(mapped.status)
      .send(fail(request, mapped.code, error.message, error.details));
  }
  request.log.error(
    { error: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
    '配置订阅请求处理失败',
  );
  return reply.code(500).send(fail(request, 'INTERNAL_ERROR', '服务内部错误'));
}

function asObject(value: unknown, label = '请求体', allowEmpty = false): Record<string, unknown> {
  if ((value === undefined || value === null) && allowEmpty) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new LinkError('INVALID_REQUEST', `${label}必须为 JSON 对象`);
  }
  return value as Record<string, unknown>;
}

function routeConfigId(request: FastifyRequest): string {
  const params = request.params as { configId?: unknown };
  return typeof params.configId === 'string' ? params.configId : '';
}

/**
 * 注册模板与命名配置订阅管理接口（均在 `/api/*` 下，由 PH13 统一守卫保护）：
 * - GET    /api/templates                              按客户端分组的已保存模板目录（脱敏预览）
 * - POST   /api/templates/preview                      上传或已保存模板的脱敏预览（不保存、不访问外部资源）
 * - GET    /api/config-subscriptions                   未删除的命名配置订阅列表
 * - POST   /api/config-subscriptions                   新建配置订阅并成对签发完整配置与专属节点地址
 * - GET    /api/config-subscriptions/:configId         配置订阅详情
 * - POST   /api/config-subscriptions/:configId/rename  仅修改显示名称
 * - DELETE /api/config-subscriptions/:configId         删除并撤销该配置及其专属节点地址
 */
export function registerConfigRoutes(
  app: FastifyInstance,
  service: ConfigSubscriptionService,
): void {
  app.get(ROUTES.templates, async (request, reply) => {
    try {
      return ok(request, service.listTemplateCatalog());
    } catch (error) {
      return sendConfigError(request, reply, error);
    }
  });

  app.post(
    ROUTES.templatesPreview,
    { bodyLimit: TEMPLATE_REQUEST_BODY_LIMIT },
    async (request, reply) => {
      try {
        const body = asObject(request.body, '请求体');
        const data: ApiTemplatePreview = service.previewTemplate(body);
        return ok(request, data);
      } catch (error) {
        return sendConfigError(request, reply, error);
      }
    },
  );

  app.get(ROUTES.configSubscriptions, async (request, reply) => {
    try {
      return ok(request, service.listSubscriptions());
    } catch (error) {
      return sendConfigError(request, reply, error);
    }
  });

  app.post(
    ROUTES.configSubscriptions,
    { bodyLimit: TEMPLATE_REQUEST_BODY_LIMIT },
    async (request, reply) => {
      try {
        const body = asObject(request.body, '请求体');
        const result = service.createSubscription(body, {
          requestId: requestIdOf(request),
        });
        const data: ConfigSubscriptionMutationData = result;
        return ok(request, data);
      } catch (error) {
        return sendConfigError(request, reply, error);
      }
    },
  );

  app.get(`${ROUTES.configSubscriptions}/:configId`, async (request, reply) => {
    try {
      const view = service.getSubscription(routeConfigId(request));
      if (view === null) {
        return reply.code(404).send(fail(request, 'NOT_FOUND', '配置订阅不存在'));
      }
      return ok(request, view);
    } catch (error) {
      return sendConfigError(request, reply, error);
    }
  });

  app.post(`${ROUTES.configSubscriptions}/:configId/rename`, async (request, reply) => {
    try {
      const body = asObject(request.body, '请求体');
      const result = service.renameSubscription(routeConfigId(request), body, {
        requestId: requestIdOf(request),
      });
      const data: ConfigSubscriptionMutationData = result;
      return ok(request, data);
    } catch (error) {
      return sendConfigError(request, reply, error);
    }
  });

  app.delete(`${ROUTES.configSubscriptions}/:configId`, async (request, reply) => {
    try {
      const body = asObject(request.body, '请求体', true);
      const result = service.deleteSubscription(routeConfigId(request), body, {
        requestId: requestIdOf(request),
      });
      const data: ConfigSubscriptionDeleteData = result;
      return ok(request, data);
    } catch (error) {
      return sendConfigError(request, reply, error);
    }
  });
}
