import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyLoggerOptions,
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
  type HealthData,
  type SampleData,
} from '@proxyhub/contracts';
import { AuthService, registerAuthGuard, registerAuthRoutes } from './auth/index.ts';
import type { AuthTuningOptions } from './auth/index.ts';
import type { ServerConfig } from './config.ts';
import { ConfigSubscriptionService, registerConfigRoutes } from './configs/index.ts';
import { registerHomeRoutes } from './home/index.ts';
import { ensureDataDir } from './data-dir.ts';
import { fail, isApiPath, ok, requestIdOf, setRequestId } from './http.ts';
import {
  SENSITIVE_RESPONSE_HEADERS,
  isSubscriptionPath,
  normalizeTrustedBaseUrl,
  redactSensitiveText,
  redactSensitiveUrl,
  subscriptionBasePath,
} from './links/base-url.ts';
import { registerSubscriptionRoutes } from './links/routes.ts';
import { registerLinkManagementRoutes } from './links/management-routes.ts';
import { LinkService } from './links/service.ts';
import { PublishingService } from './publishing/index.ts';
import {
  isRecoveryIsolationActive,
  registerRecoveryIsolationHook,
} from './recovery/index.ts';
import {
  DetectionScheduler,
  createSourceDetectionHandler,
  registerTaskRoutes,
  type SchedulerClock,
  type TaskExecutor,
} from './scheduling/index.ts';
import {
  SourceService,
  registerSourceRoutes,
  type SubscriptionFetcher,
} from './sources/index.ts';
import type { FetchAndParseSubscriptionOptions } from './subscription/index.ts';
import { openStorage, type ProxyHubStorage } from './storage/index.ts';

declare module 'fastify' {
  interface FastifyInstance {
    storage: ProxyHubStorage;
    linkService: LinkService;
    configService: ConfigSubscriptionService;
    publishing: PublishingService;
    scheduler: DetectionScheduler;
    sources: SourceService;
  }
}

export const SERVER_VERSION = '0.1.0';

export interface SchedulerAppOptions {
  /** 执行器；PH23 接入实际探测链路前，默认占位执行器会以 engine_exit 中断任务。 */
  executor?: TaskExecutor;
  clock?: SchedulerClock;
  roundTimeoutMs?: number;
  itemTimeoutMs?: number;
  /** 默认 true；测试可关闭自动启动，改为手动调用 scheduler.start()。 */
  autoStart?: boolean;
}

export interface SourcesAppOptions {
  /** 测试注入：订阅拉取实现；默认使用 PH05 的 fetchAndParseSubscription。 */
  fetchSubscription?: SubscriptionFetcher;
  /** 透传订阅拉取选项（隔离验证环境可放行受控实验地址）。 */
  fetchOptions?: FetchAndParseSubscriptionOptions;
  now?: () => string | Date;
  /**
   * 真实运行模式：任务启动前逐源刷新清单（失败保留缓存继续检测）。
   * 默认关闭以保持既有单元测试不触发真实网络请求；生产入口与端到端验证开启。
   */
  refreshBeforeTask?: boolean;
}

export interface RuntimeAppOptions {
  /** 应用关闭时释放探测运行时（Mihomo 内核、浏览器资源等）。 */
  close?: () => Promise<void> | void;
  /**
   * 生产入口注入真实探测运行时：在存储与发布服务就绪后创建执行器；
   * 未注入时使用占位执行器（保持既有测试隔离）。
   */
  create?: (context: {
    storage: ProxyHubStorage;
    config: ServerConfig;
    publishing: PublishingService;
  }) =>
    | Promise<{ executor: TaskExecutor; close?: () => Promise<void> | void }>
    | { executor: TaskExecutor; close?: () => Promise<void> | void };
}

export interface BuildAppOptions {
  config: ServerConfig;
  logger?: boolean;
  /** 测试注入：认证虚拟时钟与有效期/限流参数；生产使用默认值。 */
  auth?: AuthTuningOptions;
  /** 仅测试使用：注入日志输出流，验证日志脱敏。 */
  loggerStream?: { write(msg: string): void };
  scheduler?: SchedulerAppOptions;
  sources?: SourcesAppOptions;
  runtime?: RuntimeAppOptions;
  home?: { prefilterMaxLatencyMs?: number };
}

const unavailableExecutor: TaskExecutor = {
  run() {
    return { endReason: 'engine_exit' };
  },
};

export function createLoggerOptions(
  stream?: { write(msg: string): void },
): FastifyLoggerOptions & { redact: string[] } {
  const options: FastifyLoggerOptions & { redact: string[] } = {
    level: 'info',
    redact: [
      'req.headers.cookie',
      'req.headers.authorization',
      'res.headers["set-cookie"]',
    ],
    serializers: {
      req(request) {
        return {
          method: request.method,
          url: redactSensitiveUrl(String(request.url ?? '')),
          host: (request as FastifyRequest).host ?? request.headers?.host,
          remoteAddress: (request as FastifyRequest).ip ?? request.socket?.remoteAddress,
          remotePort: request.socket?.remotePort,
        };
      },
      err(error) {
        return {
          type: error.name,
          message: redactSensitiveText(String(error.message ?? '')),
          stack: error.stack ?? '',
        };
      },
    },
  };
  if (stream !== undefined) options.stream = stream;
  return options;
}

function linkBaseUrlFor(publicBaseUrl: string | undefined): string | undefined {
  if (publicBaseUrl === undefined) return undefined;
  // 访问基址已由 loadConfig 校验（http:// 或 https://）；此处继续规范化供链接服务使用。
  return normalizeTrustedBaseUrl(publicBaseUrl);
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
  const { config, logger = false, auth: authOptions, loggerStream } = options;
  await ensureDataDir(config.dataDir);

  const app = Fastify({
    logger:
      logger === false && loggerStream === undefined ? false : createLoggerOptions(loggerStream),
    // 仅信任本机回环反向代理转发的 X-Forwarded-*；远端客户端伪造的代理头不参与协议/Cookie 判断。
    trustProxy: 'loopback',
    // 配置了证书链与私钥时启用原生 HTTPS 监听；未配置时保持默认明文 HTTP。
    ...(config.tls === undefined
      ? {}
      : { https: { key: config.tls.key, cert: config.tls.cert } }),
  });
  const subscriptionPathPrefix = subscriptionBasePath(config.publicBaseUrl);

  const storage = openStorage(config.dataDir);
  app.decorate('storage', storage);
  const externallyIsolated = config.recoveryIsolated === true;
  const startedIsolated = isRecoveryIsolationActive(storage, externallyIsolated);

  const authService = new AuthService({ storage, ...authOptions });
  app.decorate('auth', authService);

  let linkService: LinkService;
  try {
    linkService = new LinkService(storage, {
      baseUrl: linkBaseUrlFor(config.publicBaseUrl),
    });
  } catch (error) {
    storage.close();
    throw error;
  }
  app.decorate('linkService', linkService);

  const configService = new ConfigSubscriptionService({ storage, linkService });
  app.decorate('configService', configService);

  const schedulerClock = options.scheduler?.clock;
  const publishing = new PublishingService({
    storage,
    ...(schedulerClock === undefined ? {} : { now: () => new Date(schedulerClock.now()) }),
  });
  app.decorate('publishing', publishing);

  let runtimeHandle:
    | { executor: TaskExecutor; close?: () => Promise<void> | void }
    | undefined;
  if (options.runtime?.create !== undefined) {
    try {
      runtimeHandle = await options.runtime.create({
        storage,
        config,
        publishing,
      });
    } catch (error) {
      storage.close();
      throw error;
    }
  }
  const runtimeClose = runtimeHandle?.close ?? options.runtime?.close;

  const sourceOptions = options.sources ?? {};
  const sourceFetchProps = sourceOptions.fetchSubscription === undefined
    ? { fetchOptions: sourceOptions.fetchOptions }
    : { fetchSubscription: sourceOptions.fetchSubscription, fetchOptions: sourceOptions.fetchOptions };
  let refreshService: SourceService | null = null;
  if (sourceOptions.refreshBeforeTask === true) {
    refreshService = new SourceService({
      storage,
      ...(sourceFetchProps.fetchSubscription === undefined
        ? {}
        : { fetchSubscription: sourceFetchProps.fetchSubscription }),
      ...(sourceFetchProps.fetchOptions === undefined
        ? {}
        : { fetchOptions: sourceFetchProps.fetchOptions }),
      ...(sourceOptions.now === undefined ? {} : { now: sourceOptions.now }),
      transactionHook: publishing.createSourceTransactionHook(),
    });
  }
  let scheduler: DetectionScheduler;
  try {
    scheduler = new DetectionScheduler({
      storage,
      executor: options.scheduler?.executor ?? runtimeHandle?.executor ?? unavailableExecutor,
      clock: options.scheduler?.clock,
      roundTimeoutMs: options.scheduler?.roundTimeoutMs,
      itemTimeoutMs: options.scheduler?.itemTimeoutMs,
      ...(refreshService === null
        ? {}
        : {
            prepareTask: async (input: {
              scope: { kind: 'full' } | { kind: 'sources'; sourceIds: string[] };
              skipSourceIds: string[];
            }) => {
              const skip = new Set(input.skipSourceIds);
              const scoped =
                input.scope.kind === 'sources' ? new Set(input.scope.sourceIds) : null;
              const targets = storage.sources
                .listSources()
                .filter(
                  (source) =>
                    source.enabled &&
                    !skip.has(source.id) &&
                    (scoped === null || scoped.has(source.id)),
                );
              // 逐源独立刷新；单个来源失败不阻止其他来源，失败时保留缓存继续检测。
              const queue = [...targets];
              const worker = async (): Promise<void> => {
                for (;;) {
                  const source = queue.shift();
                  if (source === undefined) return;
                  try {
                    await refreshService!.refreshSource(source.id);
                  } catch {
                    // 来源版本冲突或停用等错误不会撤销已保存缓存；继续处理其他来源。
                  }
                }
              };
              await Promise.all(
                Array.from({ length: Math.min(4, Math.max(1, queue.length)) }, () => worker()),
              );
            },
          }),
      onTaskFinished: (taskId) => {
        publishing.publishTaskResult(taskId);
      },
    });
  } catch (error) {
    storage.close();
    throw error;
  }
  app.decorate('scheduler', scheduler);

  const sourceService = new SourceService({
    storage,
    ...(sourceFetchProps.fetchSubscription === undefined
      ? {}
      : { fetchSubscription: sourceFetchProps.fetchSubscription }),
    ...(sourceFetchProps.fetchOptions === undefined
      ? {}
      : { fetchOptions: sourceFetchProps.fetchOptions }),
    ...(sourceOptions.now === undefined ? {} : { now: sourceOptions.now }),
    transactionHook: publishing.createSourceTransactionHook(),
    onDetectionRequest: (request) => {
      createSourceDetectionHandler(scheduler)(request);
    },
  });
  app.decorate('sources', sourceService);

  app.addHook('onClose', async () => {
    scheduler.stop();
    try {
      await runtimeClose?.();
    } finally {
      storage.close();
    }
  });

  // 恢复隔离守卫必须先于请求标识解析与管理鉴权执行：隔离期间任何请求都不对外开放。
  const resumeAfterRecovery = (): void => {
    try {
      publishing.reconcileStartup();
    } catch (error) {
      console.error(
        '恢复解除隔离后核对启动状态失败：',
        redactSensitiveText(error instanceof Error ? error.message : String(error)),
      );
    }
    if (options.scheduler?.autoStart !== false) {
      try {
        scheduler.start();
      } catch (error) {
        console.error(
          '恢复解除隔离后启动调度失败：',
          redactSensitiveText(error instanceof Error ? error.message : String(error)),
        );
      }
    }
  };
  registerRecoveryIsolationHook(app, {
    storage,
    externallyIsolated,
    ...(startedIsolated ? { onFirstOpen: resumeAfterRecovery } : {}),
  });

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
    if (isApiPath(request.url) || isSubscriptionPath(request.url, subscriptionPathPrefix)) {
      reply.header('Cache-Control', 'no-store');
    }
  });

  registerAuthGuard(app, authService, { publicBaseUrl: config.publicBaseUrl });
  registerAuthRoutes(app, authService, {
    ...(config.publicBaseUrl === undefined ? {} : { publicBaseUrl: config.publicBaseUrl }),
    tlsEnabled: config.tls !== undefined,
  });
  registerSubscriptionRoutes(app, linkService);
  registerLinkManagementRoutes(app, linkService);
  registerConfigRoutes(app, configService);
  registerTaskRoutes(app, scheduler);
  registerSourceRoutes(app, sourceService, scheduler);
  registerHomeRoutes(app, storage, options.home);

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
    const subscriptionNotFound = isSubscriptionPath(request.url, subscriptionPathPrefix);
    if (isApiPath(request.url) || subscriptionNotFound) {
      const notFoundReply = reply.code(404);
      if (subscriptionNotFound) {
        notFoundReply.headers(SENSITIVE_RESPONSE_HEADERS);
      } else {
        notFoundReply.header('Cache-Control', 'no-store');
      }
      return notFoundReply.send(
        fail(
          request,
          'NOT_FOUND',
          isApiPath(request.url) ? '接口不存在' : '订阅地址不存在',
        ),
      );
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
      console.error(`[${requestIdOf(request)}] 请求处理失败：${redactSensitiveText(error.message)}`);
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
    if (!startedIsolated) {
      publishing.reconcileStartup();
      if (options.scheduler?.autoStart !== false) scheduler.start();
    }
    await app.ready();
  } catch (error) {
    scheduler.stop();
    storage.close();
    throw error;
  }
  return app;
}
