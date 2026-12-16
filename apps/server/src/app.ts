import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyRequest,
} from 'fastify';
import fastifyStatic from '@fastify/static';
import {
  CONTRACT_VERSION,
  DEFAULT_REGION_LIMIT,
  PUBLISH_STATE_EXAMPLES,
  REGION_LIMIT_PRESETS,
  REQUEST_ID_HEADER,
  RESPONSE_REQUEST_ID_HEADER,
  ROUTES,
  SERVICE_NAME,
  isRequestId,
  type ApiErrorCode,
  type ApiFailure,
  type ApiSuccess,
  type HealthData,
  type RequestId,
  type SampleData,
} from '@proxyhub/contracts';
import type { ServerConfig } from './config.ts';
import { ensureDataDir } from './data-dir.ts';
import { openStorage, type ProxyHubStorage } from './storage/index.ts';

declare module 'fastify' {
  interface FastifyInstance {
    storage: ProxyHubStorage;
  }
}

export const SERVER_VERSION = '0.1.0';

export interface BuildAppOptions {
  config: ServerConfig;
  logger?: boolean;
}

const requestIds = new WeakMap<FastifyRequest, RequestId>();

function requestIdOf(request: FastifyRequest): RequestId {
  return requestIds.get(request) ?? randomUUID();
}

function ok<T>(request: FastifyRequest, data: T): ApiSuccess<T> {
  return { requestId: requestIdOf(request), data };
}

function fail(
  request: FastifyRequest,
  code: ApiErrorCode,
  message: string,
  details?: unknown,
): ApiFailure {
  const error: ApiFailure['error'] =
    details === undefined ? { code, message } : { code, message, details };
  return { requestId: requestIdOf(request), error };
}

function isApiPath(url: string): boolean {
  const pathname = url.split('?')[0] ?? url;
  return pathname === '/api' || pathname.startsWith('/api/');
}

function missingWebPage(): string {
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>ProxyHub</title>',
    '<body><main><h1>ProxyHub</h1>',
    '<p>前端尚未构建。请在项目根目录运行 <code>pnpm build</code> 后重启服务。</p>',
    `<p>示例接口：<a href="${ROUTES.sample}">${ROUTES.sample}</a></p>`,
    '</main></body></html>',
  ].join('');
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config, logger = false } = options;
  await ensureDataDir(config.dataDir);

  const app = Fastify({ logger });

  app.addHook('onRequest', async (request, reply) => {
    const rawHeader = request.headers[REQUEST_ID_HEADER.toLowerCase()];
    const provided = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

    if (provided !== undefined && !isRequestId(provided)) {
      const requestId = randomUUID();
      requestIds.set(request, requestId);
      reply.header(RESPONSE_REQUEST_ID_HEADER, requestId);
      reply.header('Cache-Control', 'no-store');
      return reply
        .code(400)
        .send(fail(request, 'INVALID_REQUEST_ID', '请求标识无效：Idempotency-Key 需为 UUID'));
    }

    const requestId = provided ?? randomUUID();
    requestIds.set(request, requestId);
    reply.header(RESPONSE_REQUEST_ID_HEADER, requestId);
    if (isApiPath(request.url)) {
      reply.header('Cache-Control', 'no-store');
    }
  });

  app.get(ROUTES.health, async (request) => {
    const data: HealthData = {
      service: SERVICE_NAME,
      status: 'ok',
      version: SERVER_VERSION,
      contractVersion: CONTRACT_VERSION,
      time: new Date().toISOString(),
    };
    return ok(request, data);
  });

  app.get(ROUTES.sample, async (request) => {
    const data: SampleData = {
      contractVersion: CONTRACT_VERSION,
      limits: {
        presets: REGION_LIMIT_PRESETS,
        default: DEFAULT_REGION_LIMIT,
        custom: 'positive_safe_integer',
      },
      shortIdExample: 'K7M2QX',
      distributionExamples: PUBLISH_STATE_EXAMPLES,
    };
    return ok(request, data);
  });

  const webIndex = path.join(config.webDir, 'index.html');
  const hasWebBuild = existsSync(webIndex);

  if (hasWebBuild) {
    app.register(fastifyStatic, {
      root: config.webDir,
      prefix: '/',
      index: ['index.html'],
      setHeaders(reply, filePath) {
        const relative = path.relative(config.webDir, filePath);
        if (relative.startsWith(`assets${path.sep}`)) {
          reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          reply.header('Cache-Control', 'no-store');
        }
      },
    });
  }

  app.setNotFoundHandler((request, reply) => {
    if (isApiPath(request.url)) {
      return reply
        .code(404)
        .header('Cache-Control', 'no-store')
        .send(fail(request, 'NOT_FOUND', '接口不存在'));
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return reply.code(404).send(fail(request, 'NOT_FOUND', '资源不存在'));
    }

    if (hasWebBuild) {
      reply.header('Cache-Control', 'no-store');
      return reply.sendFile('index.html');
    }

    return reply
      .code(200)
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .send(missingWebPage());
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const statusCode =
      typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
        ? error.statusCode
        : 500;

    if (statusCode >= 500) {
      console.error(`[${requestIdOf(request)}] 请求处理失败：${error.message}`);
    }

    const code: ApiErrorCode = statusCode >= 500 ? 'INTERNAL_ERROR' : 'INVALID_REQUEST';
    const message = statusCode >= 500 ? '服务内部错误' : error.message || '请求无效';
    return reply.code(statusCode).send(fail(request, code, message));
  });

  const storage = openStorage(config.dataDir);
  app.decorate('storage', storage);
  app.addHook('onClose', async () => {
    storage.close();
  });

  try {
    await app.ready();
  } catch (error) {
    storage.close();
    throw error;
  }
  return app;
}
