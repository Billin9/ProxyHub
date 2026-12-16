import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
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
  type ApiSuccess,
  type HealthData,
  type SampleData,
} from '@proxyhub/contracts';
import { AuthService, registerAuthGuard, registerAuthRoutes } from './auth/index.ts';
import type { AuthTuningOptions } from './auth/index.ts';
import type { ServerConfig } from './config.ts';
import { ensureDataDir } from './data-dir.ts';
import { fail, isApiPath, ok, requestIdOf, setRequestId } from './http.ts';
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
  /** 测试注入：认证虚拟时钟与有效期/限流参数；生产使用默认值。 */
  auth?: AuthTuningOptions;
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
  const { config, logger = false, auth: authOptions } = options;
  await ensureDataDir(config.dataDir);

  const app = Fastify(
    logger
      ? {
          logger: {
            redact: [
              'req.headers.cookie',
              'req.headers.authorization',
              'res.headers["set-cookie"]',
            ],
          },
        }
      : { logger: false },
  );

  const storage = openStorage(config.dataDir);
  app.decorate('storage', storage);
  app.addHook('onClose', async () => {
    storage.close();
  });

  const authService = new AuthService({ storage, ...authOptions });
  app.decorate('auth', authService);

  app.addHook('onRequest', async (request, reply) => {
    const rawHeader = request.headers[REQUEST_ID_HEADER.toLowerCase()];
    const provided = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

    if (provided !== undefined && !isRequestId(provided)) {
      const requestId = randomUUID();
      setRequestId(request, requestId);
      reply.header(RESPONSE_REQUEST_ID_HEADER, requestId);
      reply.header('Cache-Control', 'no-store');
      return reply
        .code(400)
        .send(fail(request, 'INVALID_REQUEST_ID', '请求标识无效：Idempotency-Key 需为 UUID'));
    }

    const requestId = provided ?? randomUUID();
    setRequestId(request, requestId);
    reply.header(RESPONSE_REQUEST_ID_HEADER, requestId);
    if (isApiPath(request.url)) {
      reply.header('Cache-Control', 'no-store');
    }
  });

  registerAuthGuard(app, authService, { publicBaseUrl: config.publicBaseUrl });
  registerAuthRoutes(app, authService);

  app.get(ROUTES.health, { config: { public: true } }, async (request) => {
    const data: HealthData = {
      service: SERVICE_NAME,
      status: 'ok',
      version: SERVER_VERSION,
      contractVersion: CONTRACT_VERSION,
      time: new Date().toISOString(),
    };
    return ok(request, data);
  });

  app.get(ROUTES.sample, { config: { public: true } }, async (request) => {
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
    // 请求体解析错误使用固定中文提示，避免第三方解析器消息回显请求内容（可能含密码或令牌）。
    const parserMessages: Record<string, string> = {
      FST_ERR_CTP_INVALID_JSON_BODY: '请求体不是有效的 JSON',
      FST_ERR_CTP_EMPTY_JSON_BODY: '请求体不能为空',
      FST_ERR_CTP_INVALID_MEDIA_TYPE: '不支持的请求内容类型',
      FST_ERR_CTP_BODY_TOO_LARGE: '请求体过大',
      FST_ERR_CTP_INVALID_CONTENT_LENGTH: '请求体长度无效',
    };
    const parserMessage =
      typeof error.code === 'string' ? parserMessages[error.code] : undefined;
    const message =
      statusCode >= 500 ? '服务内部错误' : parserMessage ?? (error.message || '请求无效');
    return reply.code(statusCode).send(fail(request, code, message));
  });

  try {
    await app.ready();
  } catch (error) {
    storage.close();
    throw error;
  }
  return app;
}
