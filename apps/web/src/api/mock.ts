import type { HomeApi } from '../regions/home/api.ts';
import { createMockHomeApi, type MockHomeOptions } from '../regions/home/mock.ts';
import {
  createMockSourcesApi,
  type MockSourcesApi,
  type MockSourcesOptions,
} from '../regions/sources/mock.ts';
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
  sources: MockSourcesApi;
  /** 测试与演示控制：模拟会话到期、未初始化转为已初始化等。 */
  readonly mock: MockAuthControls;
}

/** 组装三个业务区域与认证的模拟接口；PH16（订阅源）/ PH17（首页）/ PH18（配置订阅）接入真实接口时逐区域替换。 */
export function createMockApi(options: MockApiOptions = {}): MockProxyHubApi {
  const now = options.now ?? (() => Date.now());
  const auth = createMockAuthApi({ now, ...options.auth });
  const baseHome = createMockHomeApi({ now, ...options.home });
  const sources = createMockSourcesApi({ now, ...options.sources });
  const home: HomeApi = {
    async getSnapshot() {
      const snapshot = await baseHome.getSnapshot();
      const list = await sources.list();
      if (list.length > 0) return snapshot;
      // 删除最后一个订阅源后立即清空发布结果，首页不再显示旧节点。
      return {
        ...snapshot,
        state: 'unpublished',
        regions: [],
        stats: {
          checkedCount: 0,
          webAccessibleCount: 0,
          webRestrictedCount: 0,
          webUnknownCount: 0,
          unlocatedCount: 0,
          egressChangedCount: 0,
          latencyFailedCount: 0,
          duplicateEgressCount: 0,
          rankedNodeCount: 0,
          regionCount: 0,
        },
        carryOverNote: null,
        suspensionMessage: null,
      };
    },
    setLimit: (limit) => baseHome.setLimit(limit),
    getQuickLink: (client) => baseHome.getQuickLink(client),
    getNodeExport: (nodeId) => baseHome.getNodeExport(nodeId),
    requestRefresh: () => baseHome.requestRefresh(),
  };
  const subscriptions = createMockSubscriptionsApi({ now, ...options.subscriptions });
  return {
    auth,
    home,
    sources,
    subscriptions,
    mock: auth.controls,
  };
}
