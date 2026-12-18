import {
  DEFAULT_REGION_LIMIT,
  SHORT_ID_ALPHABET,
  SHORT_ID_LENGTH,
  isValidRegionLimit,
  type ApiHomeSourceSummary,
  type RegionLimit,
} from '@proxyhub/contracts';
import { ApiRequestError } from '../../api/errors.ts';
import type {
  ClientKind,
  HomeApi,
  HomeCarryOver,
  HomeNode,
  HomeRegionData,
  HomeRoundStats,
  HomeSnapshot,
  HomeSuspension,
  IssuedLink,
  IssuedNodeLink,
  IssuedQuickLink,
  NodeExportInfo,
  PublishedOrigin,
} from './api.ts';

export type MockHomeScenario =
  | 'default'
  | 'empty'
  | 'empty_latency_prefilter'
  | 'unpublished_unknown'
  | 'unpublished_no_sources'
  | 'unpublished_all_disabled'
  | 'unpublished_no_cache'
  | 'carried_over'
  | 'suspended'
  | 'cache_retest'
  | 'single_source';

export interface MockHomeOptions {
  initialLimit?: RegionLimit;
  empty?: boolean;
  longIpv6?: boolean;
  scenario?: MockHomeScenario;
  now?: () => number;
}

/** 测试与演示控制：读取模拟签发/撤销状态，确认切换上限没有触发重新检测。 */
export interface MockHomeControls {
  readonly refreshCount: number;
  /** 返回每个地址的状态：active / revoked / unknown。 */
  linkStatus(url: string): 'active' | 'revoked' | 'unknown';
  revokedUrls(): string[];
}

export interface MockHomeApi extends HomeApi {
  mock: MockHomeControls;
}

interface RegionSeed {
  code: string;
  name: string;
  sourceId: string;
  sourceName: string;
  rejected: HomeRegionData['rejected'];
  nodes: Array<[name: string, ip: string, latency: number]>;
}

const REGION_SEEDS: RegionSeed[] = [
  {
    code: 'jp',
    name: '日本',
    sourceId: 'src-1',
    sourceName: '常用线路',
    rejected: { restricted: 9, unknown: 4, egressChanged: 2, latencyFailed: 1, latencyOverThreshold: 0, duplicate: 12 },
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
    sourceId: 'src-1',
    sourceName: '常用线路',
    rejected: { restricted: 12, unknown: 10, egressChanged: 1, latencyFailed: 1, latencyOverThreshold: 0, duplicate: 30 },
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
    sourceId: 'src-2',
    sourceName: '备用线路',
    rejected: { restricted: 26, unknown: 11, egressChanged: 2, latencyFailed: 1, latencyOverThreshold: 0, duplicate: 32 },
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
    sourceId: 'src-3',
    sourceName: '旅行线路',
    rejected: { restricted: 12, unknown: 8, egressChanged: 1, latencyFailed: 1, latencyOverThreshold: 0, duplicate: 11 },
    nodes: [
      ['法兰克福 01', '192.0.••.19', 178],
      ['柏林 02', '198.51.••.68', 186],
      ['柏林 03', '203.0.••.4', 197],
      ['慕尼黑 04', '203.0.••.116', 215],
    ],
  },
];

const EMPTY_REJECTIONS = {
  restricted: 0,
  unknown: 0,
  egressUnverifiable: 0,
  egressChanged: 0,
  latencyOverThreshold: 0,
  latencyFailed: 0,
  conversionError: 0,
  duplicate: 0,
};

function styleIp(longIpv6: boolean, ip: string, index: number): string {
  if (!longIpv6) return ip;
  return `2001:db8:85a3:8d3:1319:8a2e:${(0x3700 + index).toString(16)}:${(0x7300 + index * 17).toString(16)}`;
}

function makeNode(
  id: string,
  name: string,
  egressIp: string,
  latencyMs: number,
  origin: PublishedOrigin,
  confirmedAt: string,
  sourceId: string,
  sourceName: string,
): HomeNode {
  return {
    id,
    name,
    egressIp,
    latencyMs,
    origin,
    confirmedAt,
    sourceId,
    sourceName,
    shadowrocketAvailable: true,
    shadowrocketDisabledReason: null,
  };
}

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
    const nodes: HomeNode[] = raw.map(([name, ip, latencyMs], index) =>
      makeNode(
        `${seed.code}-${index + 1}`,
        name,
        styleIp(longIpv6, ip, index),
        latencyMs,
        'current_round',
        confirmedAt,
        seed.sourceId,
        seed.sourceName,
      ),
    );
    return {
      regionCode: seed.code,
      regionName: seed.name,
      nodes,
      rejected: { ...seed.rejected },
    };
  });
}

function emptyStats(overrides: Partial<HomeRoundStats> = {}): HomeRoundStats {
  return {
    checkedCount: 0,
    webAccessibleCount: 0,
    webRestrictedCount: 0,
    webUnknownCount: 0,
    unlocatedCount: 0,
    egressUnverifiableCount: 0,
    egressChangedCount: 0,
    latencyOverThresholdCount: 0,
    latencyFailedCount: 0,
    conversionErrorCount: 0,
    protocolIncompatibleCount: 0,
    duplicateEgressCount: 0,
    rankedNodeCount: 0,
    regionCount: 0,
    ...overrides,
  };
}

function defaultStats(): HomeRoundStats {
  return emptyStats({
    checkedCount: 246,
    webAccessibleCount: 154,
    webRestrictedCount: 59,
    webUnknownCount: 33,
    probe: {
      retryCount: 24,
      retryAccessibleCount: 5,
      unknownReasonCounts: { page_timeout: 15, captcha: 12, egress_network: 6 },
      maxQueueWaitMs: 8730,
      averageMs: {
        queueWaitMs: 2350, egressBeforeMs: 210, webMs: 3710, egressAfterMs: 190,
        latencyWallMs: 105, cleanupMs: 45, totalMs: 6700,
      },
    },
    unlocatedCount: 1,
    egressChangedCount: 6,
    latencyOverThresholdCount: 0,
    latencyFailedCount: 4,
    duplicateEgressCount: 85,
    rankedNodeCount: 58,
    regionCount: 4,
  });
}

function mockSourceSummaries(
  scenario: MockHomeScenario,
  checkedAt: string,
  oldCheckedAt: string,
): ApiHomeSourceSummary[] {
  if (scenario === 'unpublished_no_sources') return [];
  const makeSource = (sourceId: string, sourceName: string, nodeCount: number): ApiHomeSourceSummary => ({
    sourceId,
    sourceName,
    enabled: scenario !== 'unpublished_all_disabled',
    nodeCount: scenario === 'unpublished_no_cache' ? 0 : nodeCount,
    checkedAt: null,
    checkedCount: 0,
    qualifiedCount: 0,
    latencyFailedCount: 0,
    latencyOverThresholdCount: 0,
    geminiFailedCount: 0,
    otherUnqualifiedCount: 0,
  });
  const main = makeSource('src-1', '常用线路', 132);
  const backup = makeSource('src-2', '备用线路', 76);
  const travel = makeSource('src-3', '旅行线路', 38);
  const sources = [main, backup, travel];
  switch (scenario) {
    case 'unpublished_all_disabled':
    case 'unpublished_no_cache':
      break;
    case 'unpublished_unknown':
      Object.assign(main, { checkedAt, nodeCount: 1, checkedCount: 1, geminiFailedCount: 1 });
      break;
    case 'empty_latency_prefilter':
      Object.assign(main, { checkedAt, nodeCount: 2, checkedCount: 2, latencyOverThresholdCount: 2 });
      break;
    case 'empty':
      for (const source of sources) {
        Object.assign(source, { checkedAt, checkedCount: source.nodeCount, geminiFailedCount: source.nodeCount });
      }
      break;
    case 'carried_over':
      Object.assign(main, { checkedAt, checkedCount: 8, geminiFailedCount: 8 });
      Object.assign(backup, { checkedAt: oldCheckedAt, checkedCount: 2, qualifiedCount: 2 });
      break;
    case 'single_source':
      Object.assign(main, { checkedAt, checkedCount: 2, qualifiedCount: 2 });
      Object.assign(backup, { checkedAt: oldCheckedAt, checkedCount: 4, qualifiedCount: 4 });
      break;
    case 'suspended':
      Object.assign(main, {
        checkedAt, checkedCount: 10, qualifiedCount: 2, geminiFailedCount: 4, otherUnqualifiedCount: 4,
      });
      break;
    default:
      Object.assign(main, {
        checkedAt, checkedCount: 132, qualifiedCount: 32, latencyFailedCount: 4,
        geminiFailedCount: 50, otherUnqualifiedCount: 46,
      });
      Object.assign(backup, {
        checkedAt, checkedCount: 76, qualifiedCount: 18, geminiFailedCount: 28, otherUnqualifiedCount: 30,
      });
      Object.assign(travel, {
        checkedAt, checkedCount: 38, qualifiedCount: 8, geminiFailedCount: 14, otherUnqualifiedCount: 16,
      });
      break;
  }
  return sources;
}

function oldCarriedRegions(oldConfirmedAt: string): HomeRegionData[] {
  return [
    {
      regionCode: 'jp',
      regionName: '日本',
      rejected: { ...EMPTY_REJECTIONS },
      nodes: [
        makeNode('jp-1', '东京 01', '192.0.••.18', 41, 'carried_over', oldConfirmedAt, 'src-1', '常用线路'),
        makeNode('jp-2', '大阪 02', '198.51.••.7', 53, 'carried_over', oldConfirmedAt, 'src-2', '备用线路'),
      ],
    },
    {
      regionCode: 'us',
      regionName: '美国',
      rejected: { ...EMPTY_REJECTIONS },
      nodes: [
        makeNode('us-1', '西雅图 01', '198.51.••.6', 135, 'carried_over', oldConfirmedAt, 'src-1', '常用线路'),
        makeNode('us-2', '圣何塞 02', '203.0.••.59', 149, 'carried_over', oldConfirmedAt, 'src-2', '备用线路'),
      ],
    },
  ];
}

function singleSourceRegions(currentConfirmedAt: string, oldConfirmedAt: string): HomeRegionData[] {
  return [
    {
      regionCode: 'jp',
      regionName: '日本',
      rejected: { ...EMPTY_REJECTIONS },
      nodes: [
        makeNode('jp-1', '东京 01', '192.0.••.18', 41, 'current_round', currentConfirmedAt, 'src-1', '常用线路'),
        makeNode('jp-2', '大阪 02', '198.51.••.7', 53, 'current_round', currentConfirmedAt, 'src-1', '常用线路'),
        makeNode('jp-3', '东京 03', '203.0.••.9', 58, 'carried_over', oldConfirmedAt, 'src-2', '备用线路'),
        makeNode('jp-4', '东京 04', '192.0.••.42', 64, 'carried_over', oldConfirmedAt, 'src-2', '备用线路'),
      ],
    },
    {
      regionCode: 'us',
      regionName: '美国',
      rejected: { ...EMPTY_REJECTIONS },
      nodes: [
        makeNode('us-1', '西雅图 01', '198.51.••.6', 135, 'carried_over', oldConfirmedAt, 'src-2', '备用线路'),
        makeNode('us-2', '圣何塞 02', '203.0.••.59', 149, 'carried_over', oldConfirmedAt, 'src-2', '备用线路'),
      ],
    },
  ];
}

function randomFromAlphabet(length: number): string {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  let text = '';
  for (const byte of bytes) text += SHORT_ID_ALPHABET[byte % SHORT_ID_ALPHABET.length];
  return text;
}

function randomToken(): string {
  return `${randomFromAlphabet(8)}${randomFromAlphabet(8)}`.toLowerCase();
}

function quickKind(client: ClientKind): IssuedQuickLink['kind'] {
  return client === 'clash' ? 'quick_provider' : 'quick_server_remote';
}

function qrPayloadOf(node: HomeNode): string {
  return `ss://mock-${node.id}@${node.sourceId}.proxyhub.invalid:24001#${encodeURIComponent(node.name)}`;
}

/**
 * 首页区域的模拟实现（PH17）。
 * 默认示例对应草图的一轮：246 个检测、154 个可访问、58 个可排名出口。
 * 快捷链接与小火箭链接按记录签发、按记录撤销，与首页当前上限无关。
 */
export function createMockHomeApi(options: MockHomeOptions = {}): MockHomeApi {
  const now = options.now ?? (() => Date.now());
  let limit: RegionLimit = options.initialLimit ?? DEFAULT_REGION_LIMIT;
  if (!isValidRegionLimit(limit)) limit = DEFAULT_REGION_LIMIT;
  const scenario: MockHomeScenario =
    options.scenario ?? (options.empty ? 'empty' : 'default');
  const longIpv6 = options.longIpv6 ?? false;

  const issuedLinks: IssuedLink[] = [];
  const usedUrls = new Set<string>();
  const revokedUrls = new Set<string>();
  const usedShortIds = new Set<string>();
  let linkCounter = 0;
  let refreshCount = 0;

  const snapshot = (): HomeSnapshot => {
    const nowMs = now();
    const currentConfirmedAt = new Date(nowMs - 5 * 60 * 1000).toISOString();
    const oldConfirmedAt = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    const publishedAt = new Date(nowMs - 60 * 1000).toISOString();
    const base = {
      limit,
      resultTaskId: `mock-${scenario}`,
      sourceSummaries: mockSourceSummaries(scenario, publishedAt, oldConfirmedAt),
      prefilterMaxLatencyMs: 1000,
      carryOver: null as HomeCarryOver | null,
      suspension: null as HomeSuspension | null,
      cacheRetest: null as HomeSnapshot['cacheRetest'],
      unpublishedReason: null as HomeSnapshot['unpublishedReason'],
      scope: { kind: 'full' as const },
    };

    switch (scenario) {
      case 'empty':
        return {
          ...base,
          state: 'published_empty',
          regions: [],
          stats: emptyStats({
            checkedCount: 246,
            webAccessibleCount: 0,
            webRestrictedCount: 246,
            webUnknownCount: 0,
          }),
          publishedAt,
        };
      case 'empty_latency_prefilter':
        return {
          ...base,
          state: 'published_empty',
          regions: [],
          stats: emptyStats({ checkedCount: 2, latencyOverThresholdCount: 2 }),
          publishedAt,
        };
      case 'unpublished_unknown':
        return {
          ...base,
          state: 'unpublished',
          regions: [],
          stats: emptyStats({
            checkedCount: 1,
            webUnknownCount: 1,
            probe: {
              retryCount: 1,
              retryAccessibleCount: 0,
              unknownReasonCounts: { page_timeout: 1 },
              maxQueueWaitMs: 0,
              averageMs: {
                queueWaitMs: 0, egressBeforeMs: 150, webMs: 60000, egressAfterMs: 180,
                latencyWallMs: 110, cleanupMs: 60, totalMs: 60500,
              },
            },
          }),
          publishedAt: null,
        };
      case 'unpublished_no_sources':
      case 'unpublished_all_disabled':
      case 'unpublished_no_cache':
        return {
          ...base,
          state: 'unpublished',
          resultTaskId: null,
          regions: [],
          stats: emptyStats(),
          unpublishedReason:
            scenario === 'unpublished_no_sources'
              ? 'no_sources'
              : scenario === 'unpublished_all_disabled'
                ? 'all_disabled'
                : 'no_cache_failed',
          publishedAt: null,
        };
      case 'carried_over':
        return {
          ...base,
          state: 'carried_over',
          regions: oldCarriedRegions(oldConfirmedAt),
          stats: emptyStats({
            checkedCount: 8,
            webAccessibleCount: 0,
            webRestrictedCount: 0,
            webUnknownCount: 8,
            rankedNodeCount: 4,
            regionCount: 2,
          }),
          scope: { kind: 'sources', sourceIds: ['src-1'], sourceNames: ['常用线路'] },
          carryOver: {
            count: 4,
            sourceIds: ['src-1', 'src-2'],
            sourceNames: ['常用线路', '备用线路'],
            earliestConfirmedAt: oldConfirmedAt,
            reasons: ['all_unknown', 'out_of_scope'],
          },
          publishedAt: oldConfirmedAt,
        };
      case 'suspended': {
        const jpSeed = REGION_SEEDS[0]!;
        const suspendedRegions: HomeRegionData[] = [
          {
            regionCode: jpSeed.code,
            regionName: jpSeed.name,
            rejected: { ...EMPTY_REJECTIONS },
            nodes: jpSeed.nodes.slice(0, 2).map(([name, ip, latencyMs], index) =>
              makeNode(
                `jp-${index + 1}`,
                name,
                styleIp(longIpv6, ip, index),
                latencyMs,
                'current_round',
                oldConfirmedAt,
                jpSeed.sourceId,
                jpSeed.sourceName,
              ),
            ),
          },
        ];
        return {
          ...base,
          state: 'suspended',
          regions: suspendedRegions,
          stats: emptyStats({
            checkedCount: 10,
            webAccessibleCount: 6,
            webRestrictedCount: 3,
            webUnknownCount: 1,
            rankedNodeCount: 2,
            regionCount: 1,
          }),
          suspension: {
            scope: { kind: 'all' },
            reason: 'revocation_unverified',
            message: '写入中断，无法确认失效项已撤下，已暂停全部分发。',
            since: publishedAt,
          },
          publishedAt: oldConfirmedAt,
        };
      }
      case 'cache_retest':
        return {
          ...base,
          state: 'published',
          regions: buildRegions(longIpv6, currentConfirmedAt),
          stats: defaultStats(),
          cacheRetest: {
            sourceIds: ['src-3'],
            sourceNames: ['旅行线路'],
            failedReason: '拉取超时',
            passed: true,
          },
          publishedAt,
        };
      case 'single_source':
        return {
          ...base,
          state: 'published',
          regions: singleSourceRegions(currentConfirmedAt, oldConfirmedAt),
          stats: emptyStats({
            checkedCount: 2,
            webAccessibleCount: 2,
            webRestrictedCount: 0,
            webUnknownCount: 0,
            rankedNodeCount: 6,
            regionCount: 2,
          }),
          scope: { kind: 'sources', sourceIds: ['src-1'], sourceNames: ['常用线路'] },
          carryOver: {
            count: 4,
            sourceIds: ['src-2'],
            sourceNames: ['备用线路'],
            earliestConfirmedAt: oldConfirmedAt,
            reasons: ['out_of_scope'],
          },
          publishedAt,
        };
      default:
        return {
          ...base,
          state: 'published',
          regions: buildRegions(longIpv6, currentConfirmedAt),
          stats: defaultStats(),
          publishedAt,
        };
    }
  };

  const findNode = (nodeId: string): HomeNode | null => {
    for (const region of snapshot().regions) {
      const node = region.nodes.find((item) => item.id === nodeId);
      if (node) return node;
    }
    return null;
  };

  const nextShortId = (): string => {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = randomFromAlphabet(SHORT_ID_LENGTH);
      if (!usedShortIds.has(candidate)) {
        usedShortIds.add(candidate);
        return candidate;
      }
    }
    let fallback = 'K7M2QX';
    while (usedShortIds.has(fallback)) fallback = randomFromAlphabet(SHORT_ID_LENGTH);
    usedShortIds.add(fallback);
    return fallback;
  };

  const nextLinkId = (): string => {
    linkCounter += 1;
    return `link-${linkCounter}`;
  };

  const uniqueUrl = (baseUrl: string): string => {
    if (!usedUrls.has(baseUrl)) {
      usedUrls.add(baseUrl);
      return baseUrl;
    }
    let candidate = '';
    do {
      candidate = `${baseUrl}?token=${randomToken()}`;
    } while (usedUrls.has(candidate));
    usedUrls.add(candidate);
    return candidate;
  };

  const findQuickLink = (client: ClientKind): IssuedQuickLink | undefined =>
    issuedLinks.find(
      (link): link is IssuedQuickLink =>
        link.kind === quickKind(client) &&
        link.client === client &&
        link.regionLimit === limit,
    );

  const findNodeLink = (nodeId: string): IssuedNodeLink | undefined =>
    issuedLinks.find(
      (link): link is IssuedNodeLink =>
        link.kind === 'shadowrocket_node' && link.nodeId === nodeId,
    );

  const describeExport = (node: HomeNode, link: IssuedNodeLink): NodeExportInfo => {
    const qrAvailable = node.shadowrocketAvailable && node.shadowrocketDisabledReason == null;
    return {
      nodeId: node.id,
      name: node.name,
      egressIp: node.egressIp,
      linkId: link.id,
      shortId: link.shortId,
      sourceId: node.sourceId,
      sourceName: node.sourceName,
      url: link.url,
      qrAvailable,
      qrPayload: qrAvailable ? qrPayloadOf(node) : null,
      qrUnavailableReason: qrAvailable ? null : node.shadowrocketDisabledReason ?? null,
    };
  };

  return {
    mock: {
      get refreshCount() {
        return refreshCount;
      },
      linkStatus(url: string) {
        if (issuedLinks.some((link) => link.url === url)) return 'active';
        if (revokedUrls.has(url)) return 'revoked';
        return 'unknown';
      },
      revokedUrls() {
        return Array.from(revokedUrls);
      },
    },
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
      if (client !== 'clash' && client !== 'qx') {
        throw new ApiRequestError('INVALID_REQUEST', '不支持的客户端类型', { status: 400 });
      }
      const existing = findQuickLink(client);
      if (existing) return existing.url;
      const kind = quickKind(client);
      const url = uniqueUrl(`https://proxyhub.example/feeds/${client}/${limit}`);
      const link: IssuedQuickLink = {
        id: nextLinkId(),
        kind,
        client,
        shortId: nextShortId(),
        url,
        regionLimit: limit,
        createdAt: new Date(now()).toISOString(),
      };
      issuedLinks.push(link);
      return url;
    },
    async getNodeExport(nodeId: string) {
      const node = findNode(nodeId);
      if (!node) {
        throw new ApiRequestError('NOT_FOUND', '节点不存在或已不在本轮结果中', { status: 404 });
      }
      if (!node.shadowrocketAvailable) {
        throw new ApiRequestError(
          'INVALID_REQUEST',
          node.shadowrocketDisabledReason ?? '该节点不支持导出到 Shadowrocket',
          { status: 400 },
        );
      }
      const existing = findNodeLink(nodeId);
      if (existing) return describeExport(node, existing);
      const url = uniqueUrl(`https://proxyhub.example/sr/${node.id}`);
      const link: IssuedNodeLink = {
        id: nextLinkId(),
        kind: 'shadowrocket_node',
        client: 'shadowrocket',
        shortId: nextShortId(),
        url,
        createdAt: new Date(now()).toISOString(),
        sourceId: node.sourceId,
        sourceName: node.sourceName,
        nodeId: node.id,
        nodeName: node.name,
      };
      issuedLinks.push(link);
      return describeExport(node, link);
    },
    async listLinks() {
      return issuedLinks.map((link) => ({ ...link }));
    },
    async revokeLink(id: string) {
      const index = issuedLinks.findIndex((link) => link.id === id);
      if (index < 0) {
        throw new ApiRequestError('NOT_FOUND', '链接不存在或已撤销', { status: 404 });
      }
      const [link] = issuedLinks.splice(index, 1);
      if (link) revokedUrls.add(link.url);
    },
    async requestRefresh() {
      refreshCount += 1;
      return { accepted: true };
    },
  };
}
