import { createMockApi, type MockApiOptions } from './mock.ts';
import type { ProxyHubApi } from './types.ts';

export * from './errors.ts';
export * from './types.ts';
export { DEFAULT_MOCK_PASSWORD } from './mockAuth.ts';
export type { MockAuthControls, MockAuthOptions } from './mockAuth.ts';
export type { MockHomeOptions } from '../regions/home/mock.ts';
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
 * - empty：已发布空结果
 * - long-ipv6：节点出口使用长 IPv6，验证窄屏布局
 * 默认（无参数）为未登录状态，演示密码见 DEFAULT_MOCK_PASSWORD。
 */
export const MOCK_SCENARIOS = [
  'uninitialized',
  'expired',
  'authenticated',
  'rate-limited',
  'empty',
  'long-ipv6',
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
  if (set.has('empty')) options.home = { ...options.home, empty: true };
  if (set.has('long-ipv6')) options.home = { ...options.home, longIpv6: true };
  return options;
}

/**
 * 当前默认接口：PH09 阶段使用模拟接口（后续按区域替换为真实 HTTP 接口）。
 * 在浏览器中可通过 `?mock=...` 选择演示场景，便于验证未初始化、限流、到期与窄屏。
 */
export function getDefaultApi(search?: string): ProxyHubApi {
  const raw =
    search ?? (typeof window === 'undefined' ? '' : window.location.search);
  const params = new URLSearchParams(raw);
  const scenarios = params
    .getAll('mock')
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  return createMockApi(optionsForScenarios(scenarios));
}

