import {
  createMockHomeApi,
  type MockHomeApi,
  type MockHomeOptions,
} from '../regions/home/mock.ts';
import { createMockSourcesApi, type MockSourcesOptions } from '../regions/sources/mock.ts';
import {
  createMockSubscriptionsApi,
  type MockSubscriptionsOptions,
} from '../regions/subscriptions/mock.ts';
import { createMockAuthApi, type MockAuthApi, type MockAuthControls, type MockAuthOptions } from './mockAuth.ts';
import type { ProxyHubApi } from './types.ts';

export interface MockApiOptions {
  auth?: MockAuthOptions;
  home?: MockHomeOptions;
  sources?: MockSourcesOptions;
  subscriptions?: MockSubscriptionsOptions;
  now?: () => number;
}

export interface MockProxyHubApi extends ProxyHubApi {
  auth: MockAuthApi;
  home: MockHomeApi;
  /** 测试与演示控制：模拟会话到期、未初始化转为已初始化等。 */
  readonly mock: MockAuthControls;
}

/** 组装三个业务区域与认证的模拟接口；PH16（订阅源）/ PH17（首页）/ PH18（配置订阅）接入真实接口时逐区域替换。 */
export function createMockApi(options: MockApiOptions = {}): MockProxyHubApi {
  const now = options.now ?? (() => Date.now());
  const auth = createMockAuthApi({ now, ...options.auth });
  const home = createMockHomeApi({ now, ...options.home });
  const sources = createMockSourcesApi({ now, ...options.sources });
  const subscriptions = createMockSubscriptionsApi({ now, ...options.subscriptions });
  return {
    auth,
    home,
    sources,
    subscriptions,
    mock: auth.controls,
  };
}
