import type { FastifyInstance } from 'fastify';
import {
  ROUTES,
  isValidRegionLimit,
  type HomeLimitUpdateData,
} from '@proxyhub/contracts';
import { fail, ok } from '../http.ts';
import type { ProxyHubStorage } from '../storage/index.ts';
import { buildHomeSnapshot } from './service.ts';

/**
 * 首页快照与首页个人上限接口（均位于 `/api/*` 下，由 PH13 守卫保护）。
 * - GET /api/home/snapshot：当前分发状态、完整排名、统计与固定排名（不触发检测）
 * - PUT /api/preferences/home-limit：只写首页个人偏好单行，不影响配置订阅
 */
export function registerHomeRoutes(
  app: FastifyInstance,
  storage: ProxyHubStorage,
  options: { prefilterMaxLatencyMs?: number } = {},
): void {
  app.get(ROUTES.homeSnapshot, async (request) => {
    return ok(request, buildHomeSnapshot(storage, options.prefilterMaxLatencyMs));
  });

  app.put(ROUTES.homeLimit, async (request, reply) => {
    const body =
      request.body !== null && typeof request.body === 'object' && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>)
        : null;
    const raw =
      body === null
        ? undefined
        : body['limit'] !== undefined
          ? body['limit']
          : body['regionLimit'];
    if (!isValidRegionLimit(raw)) {
      return reply
        .code(400)
        .send(fail(request, 'INVALID_LIMIT', '每地区上限必须为正整数且可被安全表示'));
    }
    const record = storage.preferences.setHomeRegionLimit({ regionLimit: raw });
    const data: HomeLimitUpdateData = { limit: record.regionLimit };
    return ok(request, data);
  });
}
