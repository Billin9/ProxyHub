import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  REQUEST_ID_HEADER,
  RESPONSE_REQUEST_ID_HEADER,
  isRequestId,
} from '@proxyhub/contracts';
import { fail, setRequestId } from '../http.ts';
import { SENSITIVE_RESPONSE_HEADERS } from '../links/base-url.ts';
import type { ProxyHubStorage } from '../storage/index.ts';

/**
 * 恢复隔离是否生效：
 * - 宿主机环境变量强制隔离始终优先（不能随旧卷回滚）；
 * - 否则读取数据卷内 recovery_state.isolated；读取失败按已隔离处理（fail-closed）。
 */
export function isRecoveryIsolationActive(
  storage: ProxyHubStorage,
  externallyIsolated: boolean,
): boolean {
  if (externallyIsolated) return true;
  try {
    return storage.recovery.isIsolated();
  } catch {
    return true;
  }
}

export interface RecoveryIsolationHookOptions {
  storage: ProxyHubStorage;
  externallyIsolated: boolean;
  /** 启动时已处于隔离时，首次观察到隔离已解除后调用一次（用于恢复调度与启动核对）。 */
  onFirstOpen?: () => void;
}

/**
 * 注册恢复隔离守卫：隔离期间拒绝一切 HTTP 请求（管理接口、订阅地址、健康检查与静态页面），
 * 返回 503 RECOVERY_ISOLATED，不读取请求体、不设置 Cookie、不返回任何业务内容。
 * 每次请求读取隔离状态，因此宿主机入口完成恢复并解除隔离后无需重启即可停止阻断。
 */
export function registerRecoveryIsolationHook(
  app: FastifyInstance,
  options: RecoveryIsolationHookOptions,
): void {
  let firstOpenNotified = options.onFirstOpen === undefined;
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (options.externallyIsolated) {
      return sendIsolated(request, reply);
    }
    let isolated: boolean;
    try {
      isolated = options.storage.recovery.isIsolated();
    } catch {
      isolated = true;
    }
    if (isolated) {
      return sendIsolated(request, reply);
    }
    if (!firstOpenNotified) {
      firstOpenNotified = true;
      options.onFirstOpen?.();
    }
  });
}

function sendIsolated(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  const rawHeader = request.headers[REQUEST_ID_HEADER.toLowerCase()];
  const provided = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const requestId = provided !== undefined && isRequestId(provided) ? provided : randomUUID();
  setRequestId(request, requestId);
  reply.header(RESPONSE_REQUEST_ID_HEADER, requestId);
  for (const [name, value] of Object.entries(SENSITIVE_RESPONSE_HEADERS)) {
    reply.header(name, value);
  }
  return reply
    .code(503)
    .send(fail(request, 'RECOVERY_ISOLATED', '服务处于恢复隔离状态，暂不对外开放'));
}
