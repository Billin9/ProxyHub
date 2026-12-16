import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ROUTES } from '@proxyhub/contracts';
import { fail, ok, requestIdOf } from '../http.ts';
import { StorageError } from '../storage/index.ts';
import type { DetectionScheduler } from './scheduler.ts';

type ParsedSubmit =
  | { kind: 'full' }
  | { kind: 'sources'; sourceId: string };

function parseSubmitBody(body: unknown): ParsedSubmit {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new StorageError('VALIDATION_ERROR', '请求体必须为 JSON 对象');
  }
  const scope = (body as Record<string, unknown>).scope;
  if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) {
    throw new StorageError('VALIDATION_ERROR', '任务范围格式无效');
  }
  const record = scope as Record<string, unknown>;
  if (record.kind === 'full') return { kind: 'full' };
  if (record.kind === 'sources') {
    if (!Array.isArray(record.sourceIds) || record.sourceIds.length !== 1) {
      throw new StorageError('VALIDATION_ERROR', '单源更新请求只能指定一个来源');
    }
    const sourceId = record.sourceIds[0];
    if (typeof sourceId !== 'string' || sourceId.length === 0) {
      throw new StorageError('VALIDATION_ERROR', '来源标识无效');
    }
    return { kind: 'sources', sourceId };
  }
  throw new StorageError('VALIDATION_ERROR', '任务范围格式无效');
}

function sendTaskError(
  reply: FastifyReply,
  request: FastifyRequest,
  error: unknown,
): FastifyReply {
  if (error instanceof StorageError) {
    switch (error.code) {
      case 'VALIDATION_ERROR':
        return reply.code(400).send(fail(request, 'INVALID_REQUEST', error.message));
      case 'NOT_FOUND':
        return reply.code(404).send(fail(request, 'NOT_FOUND', error.message));
      case 'STATE_CONFLICT':
      case 'VERSION_CONFLICT':
      case 'ALREADY_EXISTS':
      case 'TASK_RUNNING':
      case 'TASK_CLOSED':
      case 'SOURCE_DISABLED':
        return reply.code(409).send(fail(request, 'INVALID_REQUEST', error.message));
      default:
        break;
    }
  }
  return reply.code(500).send(fail(request, 'INTERNAL_ERROR', '任务服务内部错误'));
}

export function registerTaskRoutes(
  app: FastifyInstance,
  scheduler: DetectionScheduler,
): void {
  app.get(ROUTES.tasks, async (request) => {
    return ok(request, scheduler.getOverview());
  });

  app.get(ROUTES.tasksCurrent, async (request) => {
    return ok(request, scheduler.getCurrentStatus());
  });

  app.get(`${ROUTES.taskRequests}/:requestId`, async (request, reply) => {
    try {
      const params = request.params as { requestId?: string };
      const requestId = params.requestId;
      if (typeof requestId !== 'string' || requestId.length === 0) {
        throw new StorageError('VALIDATION_ERROR', '请求标识无效');
      }
      const view = scheduler.getRequestView(requestId);
      if (view === null) {
        return reply.code(404).send(fail(request, 'NOT_FOUND', '任务请求不存在'));
      }
      return ok(request, view);
    } catch (error) {
      return sendTaskError(reply, request, error);
    }
  });

  app.get(`${ROUTES.tasks}/:taskId`, async (request, reply) => {
    try {
      const params = request.params as { taskId?: string };
      const taskId = params.taskId;
      if (typeof taskId !== 'string' || taskId.length === 0) {
        throw new StorageError('VALIDATION_ERROR', '任务标识无效');
      }
      const view = scheduler.getTaskView(taskId);
      if (view === null) {
        return reply.code(404).send(fail(request, 'NOT_FOUND', '任务不存在'));
      }
      return ok(request, view);
    } catch (error) {
      return sendTaskError(reply, request, error);
    }
  });

  app.post(ROUTES.tasks, async (request, reply) => {
    try {
      const parsed = parseSubmitBody(request.body);
      const requestId = requestIdOf(request);
      const result =
        parsed.kind === 'full'
          ? scheduler.requestFull({ requestId })
          : scheduler.requestSingleSource(parsed.sourceId, { requestId });
      return reply.code(202).send(ok(request, result));
    } catch (error) {
      return sendTaskError(reply, request, error);
    }
  });

  app.post(`${ROUTES.tasks}/:taskId/cancel`, async (request, reply) => {
    try {
      const params = request.params as { taskId?: string };
      const taskId = params.taskId;
      if (typeof taskId !== 'string' || taskId.length === 0) {
        throw new StorageError('VALIDATION_ERROR', '任务标识无效');
      }
      return ok(request, scheduler.cancelTask(taskId));
    } catch (error) {
      return sendTaskError(reply, request, error);
    }
  });
}
