import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ROUTES,
  type ApiErrorCode,
  type IssuedLinkApiView,
  type QuickLinkIssueData,
  type RevokeLinkData,
  type ShadowrocketExportData,
} from '@proxyhub/contracts';
import { fail, ok, requestIdOf } from '../http.ts';
import type { ClientKind, IssuedLinkKind, LinkClient } from '../storage/index.ts';
import { redactSensitiveText } from './base-url.ts';
import { LinkError, type LinkErrorCode } from './errors.ts';
import { DEFAULT_IDEMPOTENCY_KEYS, type LinkService } from './service.ts';
import type { LinkView, ListLinksOptions } from './types.ts';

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

function sendLinkError(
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
    '链接管理请求处理失败',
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

function queryString(
  query: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = query[key];
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')) {
    return value[value.length - 1] as string;
  }
  throw new LinkError('INVALID_REQUEST', `查询参数 ${key} 无效`);
}

function queryBoolean(query: Record<string, unknown>, key: string): boolean | undefined {
  const raw = queryString(query, key);
  if (raw === undefined) return undefined;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new LinkError('INVALID_REQUEST', `查询参数 ${key} 必须为 true 或 false`);
}

export function toIssuedLinkApiView(view: LinkView): IssuedLinkApiView {
  const config = view.configSubscription;
  return {
    id: view.link.id,
    kind: view.link.kind,
    client: view.link.client,
    shortId: view.link.shortId,
    url: view.url,
    createdAt: view.link.createdAt,
    revokedAt: view.link.revokedAt,
    revokedReason: view.link.revokedReason,
    status: view.status,
    valid: view.valid,
    regionLimit: view.link.regionLimit,
    configSubscriptionId: view.link.configSubscriptionId,
    sourceId: view.link.sourceId,
    sourceName: view.source?.name ?? null,
    nodeKey: view.link.nodeKey,
    nodeName: view.nodeName,
    config:
      config === null
        ? null
        : {
            id: config.id,
            name: config.name,
            client: config.client,
            regionLimit: config.regionLimit,
            shortId: config.shortId,
            deletedAt: config.deletedAt,
          },
    source: view.source,
    node: view.node,
  };
}

function requireLinkView(service: LinkService, linkId: string): LinkView {
  const view = service.getLink(linkId);
  if (view === null) {
    throw new LinkError('NOT_FOUND', '链接不存在');
  }
  return view;
}

/**
 * 注册管理端分发接口（均位于 `/api/*` 下，由 PH13 统一守卫保护：
 * 除公开接口外要求管理员会话 Cookie，写操作还需通过同源来源校验）：
 * - POST /api/links/quick          按客户端与首页当前上限（或指定上限）签发/复用快捷节点订阅地址
 * - POST /api/links/shadowrocket   按来源与连接身份签发/复用单节点订阅链接并返回二维码导入数据
 * - GET  /api/links                批量查询当前有效已发链接（`includeRevoked=true` 包含失效记录）
 * - POST /api/links/:linkId/revoke 按记录标识撤销单条链接（完整配置联动撤销专属节点地址）
 */
export function registerLinkManagementRoutes(
  app: FastifyInstance,
  service: LinkService,
): void {
  app.post(ROUTES.linksQuick, async (request, reply) => {
    try {
      const body = asObject(request.body, '请求体', true);
      const client = body['client'] as ClientKind;
      const rawLimit = body['regionLimit'];
      const regionLimit =
        rawLimit === undefined
          ? app.storage.preferences.getHomePreferences().regionLimit
          : (rawLimit as number);
      const result = service.issueQuickLink({
        client,
        regionLimit,
        requestId: requestIdOf(request),
        idempotency: DEFAULT_IDEMPOTENCY_KEYS.quickLink,
      });
      const view = requireLinkView(service, result.link.id);
      const data: QuickLinkIssueData = {
        link: toIssuedLinkApiView(view),
        url: result.url,
        reused: result.reused,
        replayed: result.replayed,
      };
      return ok(request, data);
    } catch (error) {
      return sendLinkError(request, reply, error);
    }
  });

  app.post(ROUTES.linksShadowrocket, async (request, reply) => {
    try {
      const body = asObject(request.body, '请求体');
      const result = service.issueShadowrocketLink({
        sourceId: body['sourceId'] as string,
        nodeKey: body['nodeKey'] as string,
        requestId: requestIdOf(request),
        idempotency: DEFAULT_IDEMPOTENCY_KEYS.shadowrocketLink,
      });
      const view = requireLinkView(service, result.link.id);
      const data: ShadowrocketExportData = {
        link: toIssuedLinkApiView(view),
        url: result.url,
        reused: result.reused,
        replayed: result.replayed,
        qrAvailable: result.qrAvailable,
        qrPayload: result.qrPayload,
        qrUnavailableReason: result.qrUnavailableReason,
      };
      return ok(request, data);
    } catch (error) {
      return sendLinkError(request, reply, error);
    }
  });

  app.get(ROUTES.links, async (request, reply) => {
    try {
      const query = (request.query ?? {}) as Record<string, unknown>;
      const kind = queryString(query, 'kind');
      const client = queryString(query, 'client');
      const configSubscriptionId = queryString(query, 'configSubscriptionId');
      const sourceId = queryString(query, 'sourceId');
      const includeRevoked = queryBoolean(query, 'includeRevoked') === true;
      const options: ListLinksOptions = {
        ...(kind === undefined ? {} : { kind: kind as IssuedLinkKind }),
        ...(client === undefined ? {} : { client: client as LinkClient }),
        ...(configSubscriptionId === undefined ? {} : { configSubscriptionId }),
        ...(sourceId === undefined ? {} : { sourceId }),
      };
      const views = includeRevoked
        ? service.listLinks({ ...options, includeRevoked: true })
        : service.listValidLinks(options);
      return ok(request, views.map(toIssuedLinkApiView));
    } catch (error) {
      return sendLinkError(request, reply, error);
    }
  });

  app.post(`${ROUTES.links}/:linkId/revoke`, async (request, reply) => {
    try {
      const params = request.params as { linkId?: string };
      const linkId = params.linkId ?? '';
      const body = asObject(request.body, '请求体', true);
      const rawReason = body['reason'];
      if (rawReason !== undefined && typeof rawReason !== 'string') {
        throw new LinkError('INVALID_REQUEST', '撤销原因无效');
      }
      const result = service.revokeLink({
        linkId,
        ...(rawReason === undefined ? {} : { reason: rawReason }),
        requestId: requestIdOf(request),
      });
      const view = requireLinkView(service, result.link.id);
      const data: RevokeLinkData = {
        link: toIssuedLinkApiView(view),
        revokedLinkIds: result.revokedLinks.map((item) => item.id),
        alreadyRevoked: result.revokedLinks.length === 0,
      };
      return ok(request, data);
    } catch (error) {
      return sendLinkError(request, reply, error);
    }
  });
}
