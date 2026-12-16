import {
  DEFAULT_REGION_LIMIT,
  isValidRegionLimit,
  type RegionLimit,
} from '@proxyhub/contracts';
import { ApiRequestError } from '../../api/errors.ts';
import type {
  ClientKind,
  HomeApi,
  HomeNode,
  HomeRegionData,
  HomeSnapshot,
} from './api.ts';

export interface MockHomeOptions {
  initialLimit?: RegionLimit;
  empty?: boolean;
  longIpv6?: boolean;
  now?: () => number;
}

interface RegionSeed {
  code: string;
  name: string;
  rejected: HomeRegionData['rejected'];
  nodes: Array<[name: string, ip: string, latency: number]>;
}

const REGION_SEEDS: RegionSeed[] = [
  {
    code: 'jp',
    name: '日本',
    rejected: { restricted: 9, unknown: 4, egressChanged: 2, latencyFailed: 1, duplicate: 12 },
    nodes: [
      ['东京 01', '192.0.••.18', 41],
      ['大阪 02', '198.51.••.7', 53],
      ['东京 03', '203.0.••.9', 58],
      ['东京 04', '192.0.••.42', 64],
      ['大阪 05', '203.0.••.16', 79],
    ],
  },
  {
    code: 'sg',
    name: '新加坡',
    rejected: { restricted: 12, unknown: 10, egressChanged: 1, latencyFailed: 1, duplicate: 30 },
    nodes: [
      ['狮城 01', '203.0.••.68', 62],
      ['狮城 02', '192.0.••.21', 65],
      ['新加坡 03', '198.51.••.12', 72],
      ['狮城 04', '203.0.••.22', 74],
      ['新加坡 05', '192.0.••.134', 87],
    ],
  },
  {
    code: 'us',
    name: '美国',
    rejected: { restricted: 26, unknown: 11, egressChanged: 2, latencyFailed: 1, duplicate: 32 },
    nodes: [
      ['西雅图 01', '198.51.••.6', 135],
      ['圣何塞 02', '203.0.••.59', 149],
      ['洛杉矶 03', '192.0.••.97', 158],
      ['达拉斯 04', '192.0.••.102', 191],
    ],
  },
  {
    code: 'de',
    name: '德国',
    rejected: { restricted: 12, unknown: 8, egressChanged: 1, latencyFailed: 1, duplicate: 11 },
    nodes: [
      ['法兰克福 01', '192.0.••.19', 178],
      ['柏林 02', '198.51.••.68', 186],
      ['柏林 03', '203.0.••.4', 197],
      ['慕尼黑 04', '203.0.••.116', 215],
    ],
  },
];

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function buildRegions(longIpv6: boolean, confirmedAt: string): HomeRegionData[] {
  return REGION_SEEDS.map((seed) => {
    const raw: Array<[string, string, number]> = [...seed.nodes];
    if (seed.code === 'jp' || seed.code === 'sg') {
      for (let index = 6; index <= 25; index += 1) {
        if (seed.code === 'jp') {
          raw.push([
            `${index % 2 ? '东京' : '大阪'} ${pad2(index)}`,
            `192.0.••.${50 + index}`,
            65 + index * 3,
          ]);
        } else {
          raw.push([`狮城 ${pad2(index)}`, `198.51.••.${90 + index}`, 68 + index * 4]);
        }
      }
    }
    const nodes: HomeNode[] = raw.map(([name, ip, latencyMs], index) => {
      const egressIp = longIpv6
        ? `2001:db8:85a3:8d3:1319:8a2e:${(0x3700 + index).toString(16)}:${(0x7300 + index * 17).toString(16)}`
        : ip;
      return {
        id: `${seed.code}-${index + 1}`,
        name,
        egressIp,
        latencyMs,
        origin: 'current_round',
        confirmedAt,
      };
    });
    return {
      regionCode: seed.code,
      regionName: seed.name,
      nodes,
      rejected: { ...seed.rejected },
    };
  });
}

const EMPTY_STATS = {
  checkedCount: 246,
  webAccessibleCount: 0,
  webRestrictedCount: 246,
  webUnknownCount: 0,
  unlocatedCount: 0,
  egressChangedCount: 0,
  latencyFailedCount: 0,
  duplicateEgressCount: 0,
  rankedNodeCount: 0,
  regionCount: 0,
};

/**
 * 首页区域的模拟实现（PH17 接入真实接口后替换）。
 * 示例数据对应草图的一轮：246 个检测、154 个可访问、58 个可排名出口。
 */
export function createMockHomeApi(options: MockHomeOptions = {}): HomeApi {
  const now = options.now ?? (() => Date.now());
  let limit: RegionLimit = options.initialLimit ?? DEFAULT_REGION_LIMIT;
  if (!isValidRegionLimit(limit)) limit = DEFAULT_REGION_LIMIT;
  const empty = options.empty ?? false;
  const longIpv6 = options.longIpv6 ?? false;
  const issuedLinks = new Map<string, string>();
  const nodeExports = new Map<string, string>();

  const snapshot = (): HomeSnapshot => {
    if (empty) {
      return {
        limit,
        state: 'published_empty',
        regions: [],
        stats: { ...EMPTY_STATS },
        carryOverNote: null,
        suspensionMessage: null,
      };
    }
    const confirmedAt = new Date(now() - 5 * 60 * 1000).toISOString();
    const regions = buildRegions(longIpv6, confirmedAt);
    return {
      limit,
      state: 'published',
      regions,
      stats: {
        checkedCount: 246,
        webAccessibleCount: 154,
        webRestrictedCount: 59,
        webUnknownCount: 33,
        unlocatedCount: 1,
        egressChangedCount: 6,
        latencyFailedCount: 4,
        duplicateEgressCount: 85,
        rankedNodeCount: 58,
        regionCount: 4,
      },
      carryOverNote: null,
      suspensionMessage: null,
    };
  };

  const findNode = (nodeId: string): HomeNode | null => {
    for (const region of buildRegions(longIpv6, new Date(now()).toISOString())) {
      const node = region.nodes.find((item) => item.id === nodeId);
      if (node) return node;
    }
    return null;
  };

  return {
    async getSnapshot() {
      return snapshot();
    },
    async setLimit(next: RegionLimit) {
      if (!isValidRegionLimit(next)) {
        throw new ApiRequestError('INVALID_LIMIT', '每地区上限必须为正整数', { status: 400 });
      }
      limit = next;
      return limit;
    },
    async getQuickLink(client: ClientKind) {
      const key = `${client}:${limit}`;
      const existing = issuedLinks.get(key);
      if (existing) return existing;
      const url = `https://proxyhub.example/feeds/${client}/${limit}`;
      issuedLinks.set(key, url);
      return url;
    },
    async getNodeExport(nodeId: string) {
      const node = findNode(nodeId);
      if (!node) {
        throw new ApiRequestError('NOT_FOUND', '节点不存在或已不在本轮结果中', { status: 404 });
      }
      let url = nodeExports.get(nodeId);
      if (!url) {
        url = `https://proxyhub.example/sr/${nodeId}`;
        nodeExports.set(nodeId, url);
      }
      return {
        nodeId,
        name: node.name,
        egressIp: node.egressIp,
        url,
        qrAvailable: false,
      };
    },
    async requestRefresh() {
      return { accepted: true };
    },
  };
}
