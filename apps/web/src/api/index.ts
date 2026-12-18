import { createHttpApi } from './http.ts';
import { createMockApi, type MockApiOptions } from './mock.ts';
import type { ProxyHubApi } from './types.ts';

export * from './errors.ts';
export * from './types.ts';
export { createHttpApi } from './http.ts';
export type { HttpApiOptions, HttpProxyHubApi } from './http.ts';
export { DEFAULT_MOCK_PASSWORD } from './mockAuth.ts';
export type { MockAuthControls, MockAuthOptions } from './mockAuth.ts';
export type {
  MockHomeApi,
  MockHomeControls,
  MockHomeOptions,
  MockHomeScenario,
} from '../regions/home/mock.ts';
export type { MockSourcesOptions } from '../regions/sources/mock.ts';
export type { MockSubscriptionsOptions } from '../regions/subscriptions/mock.ts';
export { createMockApi } from './mock.ts';
export type { MockApiOptions, MockProxyHubApi } from './mock.ts';

/**
 * 开发/演示场景（通过 `?mock=` 查询参数启用，可逗号组合）：
 * - uninitialized：未初始化管理密码
 * - expired：首次打开即显示会话到期
 * - authenticated：直接进入管理页面（演示用）
 * - rate-limited：登录处于限流冷却中
 * - empty：已发布空结果（全部受限）
 * - unpublished：未添加订阅源
 * - disabled：全部订阅源已停用
 * - no-cache：首次拉取失败且无可用缓存
 * - carried-over：沿用旧结果
 * - suspended：暂停分发
 * - cache-retest：使用缓存复测通过
 * - single-source：单源更新（检测数与分发数分列，含新旧结果混合）
 * - long-ipv6：节点出口使用长 IPv6，验证窄屏布局
 * 默认（无参数）为未登录状态，演示密码见 DEFAULT_MOCK_PASSWORD。
 */
export const MOCK_SCENARIOS = [
  'uninitialized',
  'expired',
  'authenticated',
  'rate-limited',
  'empty',
  'unpublished',
  'disabled',
  'no-cache',
  'carried-over',
  'suspended',
  'cache-retest',
  'single-source',
  'long-ipv6',
  'no-saved-templates',
] as const;

export type MockScenario = (typeof MOCK_SCENARIOS)[number];

export function optionsForScenarios(scenarios: Iterable<string>): MockApiOptions {
  const set = new Set(scenarios);
  const options: MockApiOptions = { auth: {}, home: {} };
  if (set.has('uninitialized')) options.auth = { ...options.auth, initialSession: 'uninitialized' };
  else if (set.has('expired')) options.auth = { ...options.auth, initialSession: 'expired' };
  else if (set.has('authenticated')) options.auth = { ...options.auth, initialSession: 'authenticated' };
  if (set.has('rate-limited')) {
    options.auth = { ...options.auth, initialRateLimitSeconds: 30 };
  }
  if (set.has('empty')) options.home = { ...options.home, scenario: 'empty' };
  if (set.has('unpublished')) options.home = { ...options.home, scenario: 'unpublished_no_sources' };
  if (set.has('disabled')) options.home = { ...options.home, scenario: 'unpublished_all_disabled' };
  if (set.has('no-cache')) options.home = { ...options.home, scenario: 'unpublished_no_cache' };
  if (set.has('carried-over')) options.home = { ...options.home, scenario: 'carried_over' };
  if (set.has('suspended')) options.home = { ...options.home, scenario: 'suspended' };
  if (set.has('cache-retest')) options.home = { ...options.home, scenario: 'cache_retest' };
  if (set.has('single-source')) options.home = { ...options.home, scenario: 'single_source' };
  if (set.has('long-ipv6')) options.home = { ...options.home, longIpv6: true };
  if (set.has('no-saved-templates')) options.subscriptions = { startWithoutTemplates: true };
  return options;
}

/**
 * 默认接口：同源真实 HTTP 接口（`/api/*` 与 `/sub/*`）。
 * 仅当查询参数包含 `?mock` 时启用演示模拟接口（可逗号组合场景），
 * 便于离线核对未初始化、限流、到期、空结果与窄屏布局。
 */
export function getDefaultApi(search?: string): ProxyHubApi {
  const raw =
    search ?? (typeof window === 'undefined' ? '' : window.location.search);
  const params = new URLSearchParams(raw);
  if (!params.has('mock')) return createHttpApi();
  const scenarios = params
    .getAll('mock')
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  return createMockApi(optionsForScenarios(scenarios));
}

