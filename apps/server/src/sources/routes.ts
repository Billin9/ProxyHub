import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ROUTES,
  isRequestId,
  type ApiChangeLinkPreviewResult,
  type ApiErrorCode,
  type ApiSourceActionResult,
  type ApiSourceImpactPreview,
  type ApiSourceItem,
  type ApiSourceUpdateTask,
  type TaskSubmitResult,
} from '@proxyhub/contracts';
import { fail, ok, requestIdOf } from '../http.ts';
import { redactSensitiveText } from '../links/base-url.ts';
import type { DetectionScheduler } from '../scheduling/index.ts';
import { StorageError } from '../storage/index.ts';
import type { SourceService } from './service.ts';
import type { SourcePreviewAction, SourceOperationResult } from './types.ts';
import {
  listSourceItems,
  sourceUpdateTaskFor,
  toChangeLinkPreviewResult,
  toSourceActionResult,
  toSourceImpactPreview,
} from './views.ts';

interface ErrorMapping {
  status: number;
  code: ApiErrorCode;
}

const ERROR_MAP: Partial<Record<string, ErrorMapping>> = {
  VALIDATION_ERROR: { status: 400, code: 'INVALID_REQUEST' },
  NOT_FOUND: { status: 404, code: 'NOT_FOUND' },
  SOURCE_DISABLED: { status: 409, code: 'INVALID_REQUEST' },
  VERSION_CONFLICT: { status: 409, code: 'INVALID_REQUEST' },
  STATE_CONFLICT: { status: 409, code: 'INVALID_REQUEST' },
  TASK_RUNNING: { status: 409, code: 'INVALID_REQUEST' },
  TASK_CLOSED: { status: 409, code: 'INVALID_REQUEST' },
};

function sendSourceError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply {
  if (error instanceof StorageError) {
    const mapped = ERROR_MAP[error.code];
    if (mapped !== undefined) {
      return reply.code(mapped.status).send(fail(request, mapped.code, error.message));
    }
    if (error.code === 'STORAGE_WRITE_FAILED') {
      request.log.error(
        { error: redactSensitiveText(error.message) },
        '订阅源存储写入失败',
      );
      return reply.code(503).send(fail(request, 'INTERNAL_ERROR', '存储写入失败，请稍后重试'));
    }
  }
  request.log.error(
    {
      error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
    },
    '订阅源请求处理失败',
  );
  return reply.code(500).send(fail(request, 'INTERNAL_ERROR', '订阅源服务内部错误'));
}

function asObject(value: unknown, label = '请求体'): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new StorageError('VALIDATION_ERROR', `${label}必须为 JSON 对象`);
  }
  return value as Record<string, unknown>;
}

function requireSourceId(request: FastifyRequest): string {
  const params = request.params as { sourceId?: unknown };
  if (typeof params.sourceId !== 'string' || params.sourceId.length === 0) {
    throw new StorageError('VALIDATION_ERROR', '来源标识无效');
  }
  return params.sourceId;
}

function previewAction(value: unknown): Exclude<SourcePreviewAction, 'change_link'> {
  if (value === 'disable' || value === 'delete') return value;
  throw new StorageError('VALIDATION_ERROR', '影响预览操作无效');
}

function parseSourceBody(body: unknown): { name: string; url: string } {
  const record = asObject(body);
  return {
    name: record['name'] as string,
    url: record['url'] as string,
  };
}

/**
 * 订阅源管理接口（均位于 `/api/*` 下，由 PH13 统一守卫保护）：
 * - GET    /api/sources                         来源列表、同步状态与最近单源任务进度
 * - POST   /api/sources                         添加来源（立即拉取、缓存并触发首轮检测）
 * - PUT    /api/sources/:sourceId               仅改名或换链（换链先验证新清单）
 * - DELETE /api/sources/:sourceId               确认删除并清除缓存
 * - POST   /api/sources/:sourceId/refresh       提交单源立即更新任务
 * - GET    /api/sources/:sourceId/update-task   读取该来源最近一次单源任务（可重开恢复进度）
 * - POST   /api/sources/:sourceId/enabled       停用（保留缓存）或启用（先复测）
 * - POST   /api/sources/:sourceId/impact-preview        停用/删除影响预览（只读）
 * - POST   /api/sources/:sourceId/change-link-preview   换链验证与影响预览（只读）
 */
export function registerSourceRoutes(
  app: FastifyInstance,
  service: SourceService,
  scheduler: DetectionScheduler,
): void {
  const storage = app.storage;

  app.get(ROUTES.sources, async (request) => {
    return ok(request, listSourceItems(storage));
  });

  app.post(ROUTES.sources, async (request, reply) => {
    try {
      const input = parseSourceBody(request.body);
      const result = await service.addSource({ name: input.name, url: input.url });
      const data: ApiSourceActionResult = toSourceActionResult(storage, result, result.fetched);
      return ok(request, data);
    } catch (error) {
      return sendSourceError(request, reply, error);
    }
  });

  app.put(`${ROUTES.sources}/:sourceId`, async (request, reply) => {
    try {
      const sourceId = requireSourceId(request);
      const input = parseSourceBody(request.body);
      const result = await service.editSource({ sourceId, ...input });
      const okResult = result.operation === 'rename' ? true : result.fetched;
      const data: ApiSourceActionResult = toSourceActionResult(storage, result, okResult);
      return ok(request, data);
    } catch (error) {
      return sendSourceError(request, reply, error);
    }
  });

  app.delete(`${ROUTES.sources}/:sourceId`, async (request, reply) => {
    try {
      const sourceId = requireSourceId(request);
      const body =
        request.body === undefined || request.body === null
          ? {}
          : asObject(request.body);
      const rawReason = body['reason'];
      const requestId = requestIdOf(request);
      const result: SourceOperationResult = service.deleteSource(sourceId, {
        requestId,
        ...(typeof rawReason === 'string' ? { reason: rawReason } : {}),
      });
      const data: ApiSourceActionResult = toSourceActionResult(storage, result, true);
      return ok(request, data);
    } catch (error) {
      return sendSourceError(request, reply, error);
    }
  });

  app.post(`${ROUTES.sources}/:sourceId/refresh`, async (request, reply) => {
    try {
      const sourceId = requireSourceId(request);
      const source = storage.sources.getSource(sourceId);
      if (source === null) {
        throw new StorageError('NOT_FOUND', '订阅源不存在');
      }
      if (!source.enabled) {
        throw new StorageError('SOURCE_DISABLED', '订阅源已停用，无法立即更新');
      }
      const rawRequestId = requestIdOf(request);
      const requestId = isRequestId(rawRequestId) ? rawRequestId : undefined;
      const submitted: TaskSubmitResult = scheduler.requestSingleSource(sourceId, {
        ...(requestId === undefined ? {} : { requestId }),
      });
      const task = sourceUpdateTaskFor(storage, sourceId);
      const data: ApiSourceUpdateTask =
        task ?? {
          id: submitted.task?.task.id ?? submitted.request.request.id,
          sourceId,
          status: submitted.request.status,
          mergedIntoFull: submitted.request.mergedIntoFull,
          scope: submitted.request.mergedIntoFull ? 'full' : 'single',
          message: submitted.request.displayLabel,
          outcome: null,
          requestedAt: submitted.request.request.requestedAt,
          startedAt: submitted.task?.task.startedAt ?? null,
          finishedAt: submitted.task?.task.finishedAt ?? null,
        };
      return reply.code(202).send(ok(request, data));
    } catch (error) {
      return sendSourceError(request, reply, error);
    }
  });

  app.get(`${ROUTES.sources}/:sourceId/update-task`, async (request, reply) => {
    try {
      const sourceId = requireSourceId(request);
      if (storage.sources.getSource(sourceId) === null) {
        throw new StorageError('NOT_FOUND', '订阅源不存在');
      }
      return ok(request, sourceUpdateTaskFor(storage, sourceId));
    } catch (error) {
      return sendSourceError(request, reply, error);
    }
  });

  app.post(`${ROUTES.sources}/:sourceId/enabled`, async (request, reply) => {
    try {
      const sourceId = requireSourceId(request);
      const body = asObject(request.body);
      const enabled = body['enabled'];
      if (typeof enabled !== 'boolean') {
        throw new StorageError('VALIDATION_ERROR', '启用状态必须为布尔值');
      }
      const result = enabled
        ? await service.enableSource(sourceId)
        : service.disableSource(sourceId);
      const data: ApiSourceActionResult = toSourceActionResult(storage, result, true);
      return ok(request, data);
    } catch (error) {
      return sendSourceError(request, reply, error);
    }
  });

  app.post(`${ROUTES.sources}/:sourceId/impact-preview`, async (request, reply) => {
    try {
      const sourceId = requireSourceId(request);
      const body = asObject(request.body);
      const action = previewAction(body['action']);
      const preview = service.previewSourceImpact({ sourceId, action });
      const data: ApiSourceImpactPreview = toSourceImpactPreview(preview);
      return ok(request, data);
    } catch (error) {
      return sendSourceError(request, reply, error);
    }
  });

  app.post(
    `${ROUTES.sources}/:sourceId/change-link-preview`,
    async (request, reply) => {
      try {
        const sourceId = requireSourceId(request);
        const body = asObject(request.body);
        const newUrl = body['url'];
        if (typeof newUrl !== 'string') {
          throw new StorageError('VALIDATION_ERROR', '订阅链接不能为空');
        }
        const result = await service.previewChangeLink({ sourceId, newUrl });
        const data: ApiChangeLinkPreviewResult = toChangeLinkPreviewResult(result);
        return ok(request, data);
      } catch (error) {
        return sendSourceError(request, reply, error);
      }
    },
  );

}
