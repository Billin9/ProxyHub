import type { RegionLimit } from './limits.ts';
import type { DistributionState, DistributionStatus } from './publish.ts';

/** 分发状态示例：同时被示例接口 /api/sample 返回，也可作为后续任务与测试的固定样例。 */
export interface DistributionStateExample {
  key: DistributionState;
  label: string;
  description: string;
  /** 示例所用每地区上限。 */
  limit: RegionLimit;
  /** 在示例上限下实际可推荐的入选节点数；暂停分发时为 0。 */
  selectedCount: number;
  status: DistributionStatus;
}

const OLD_CONFIRMED_AT = '2026-12-16T19:04:00.000Z';

/** 未发布、已发布空结果、沿用旧版、暂停分发，以及正常发布的对照示例。 */
export const PUBLISH_STATE_EXAMPLES: DistributionStateExample[] = [
  {
    key: 'unpublished',
    label: '未发布',
    description:
      '从未成功发布过结果。不显示可用订阅的复制提示；按来源状态引导添加、启用或更换来源重试。',
    limit: 5,
    selectedCount: 0,
    status: {
      state: 'unpublished',
      activeBatch: null,
      publishedAt: null,
      suspension: null,
      runningTaskId: null,
    },
  },
  {
    key: 'published_empty',
    label: '已发布空结果',
    description:
      '本轮检测正常完成，但没有任何合格节点（示例：246 个节点均明确访问受限）。显示 0 个入选、原因入口与重新检测；已导入设备上的节点可能仍然存在。',
    limit: 5,
    selectedCount: 0,
    status: {
      state: 'published_empty',
      publishedAt: '2026-12-16T19:05:00.000Z',
      suspension: null,
      runningTaskId: null,
      activeBatch: {
        id: 'batch-empty-0001',
        taskId: 'task-0001',
        scope: { kind: 'full' },
        decision: 'all_rejected',
        generatedAt: '2026-12-16T19:05:00.000Z',
        publishedAt: '2026-12-16T19:05:00.000Z',
        stats: {
          checkedCount: 246,
          webAccessibleCount: 0,
          webRestrictedCount: 246,
          webUnknownCount: 0,
          rankedNodeCount: 0,
          regionCount: 0,
        },
        regions: [],
        carryOver: null,
      },
    },
  },
  {
    key: 'carried_over',
    label: '沿用旧版',
    description:
      '本轮没有可发布的新结果（示例：单独更新来源 A，A 全部无法确认）。A 仍有资格的旧结果与未复测的 B 沿用原确认时间，界面显示「上次通过」和时间，不带当前通过标记；复制区上方标出沿用数量、来源、最早确认时间和原因。',
    limit: 5,
    selectedCount: 4,
    status: {
      state: 'carried_over',
      publishedAt: OLD_CONFIRMED_AT,
      suspension: null,
      runningTaskId: null,
      activeBatch: {
        id: 'batch-carry-0002',
        taskId: 'task-0002',
        scope: { kind: 'sources', sourceIds: ['src-a'] },
        decision: 'all_unknown',
        generatedAt: '2026-12-17T03:05:00.000Z',
        publishedAt: null,
        stats: {
          checkedCount: 2,
          webAccessibleCount: 2,
          webRestrictedCount: 0,
          webUnknownCount: 0,
          rankedNodeCount: 4,
          regionCount: 2,
        },
        regions: [
          {
            regionCode: 'jp',
            nodes: [
              {
                node: { sourceId: 'src-a', nodeKey: 'tokyo-01-8f3a', listVersion: 3 },
                name: '东京 01',
                egressIp: '192.0.2.18',
                regionCode: 'jp',
                latencyMs: 41,
                origin: 'carried_over',
                confirmedAt: OLD_CONFIRMED_AT,
              },
              {
                node: { sourceId: 'src-b', nodeKey: 'osaka-02-c17d', listVersion: 2 },
                name: '大阪 02',
                egressIp: '198.51.100.7',
                regionCode: 'jp',
                latencyMs: 53,
                origin: 'carried_over',
                confirmedAt: OLD_CONFIRMED_AT,
              },
            ],
          },
          {
            regionCode: 'us',
            nodes: [
              {
                node: { sourceId: 'src-a', nodeKey: 'seattle-01-2b90', listVersion: 3 },
                name: '西雅图 01',
                egressIp: '198.51.100.6',
                regionCode: 'us',
                latencyMs: 135,
                origin: 'carried_over',
                confirmedAt: OLD_CONFIRMED_AT,
              },
              {
                node: { sourceId: 'src-b', nodeKey: 'san-jose-02-51ae', listVersion: 2 },
                name: '圣何塞 02',
                egressIp: '203.0.113.59',
                regionCode: 'us',
                latencyMs: 149,
                origin: 'carried_over',
                confirmedAt: OLD_CONFIRMED_AT,
              },
            ],
          },
        ],
        carryOver: {
          count: 4,
          sourceIds: ['src-a', 'src-b'],
          earliestConfirmedAt: OLD_CONFIRMED_AT,
          reasons: ['all_unknown', 'out_of_scope'],
        },
      },
    },
  },
  {
    key: 'suspended',
    label: '暂停分发',
    description:
      '写入失败或中断后无法确认失效项已撤下，暂停受影响的分发并优先显示范围与原因，不推荐复制受影响链接；保留原始缓存，待状态核对后再恢复。',
    limit: 5,
    selectedCount: 0,
    status: {
      state: 'suspended',
      publishedAt: OLD_CONFIRMED_AT,
      runningTaskId: null,
      suspension: {
        scope: { kind: 'all' },
        reason: 'revocation_unverified',
        message: '写入中断，无法确认失效项已撤下，已暂停全部分发。',
        since: '2026-12-17T03:20:00.000Z',
      },
      activeBatch: {
        id: 'batch-published-0003',
        taskId: 'task-0003',
        scope: { kind: 'full' },
        decision: 'published_new',
        generatedAt: OLD_CONFIRMED_AT,
        publishedAt: OLD_CONFIRMED_AT,
        stats: {
          checkedCount: 10,
          webAccessibleCount: 6,
          webRestrictedCount: 3,
          webUnknownCount: 1,
          rankedNodeCount: 2,
          regionCount: 1,
        },
        regions: [
          {
            regionCode: 'jp',
            nodes: [
              {
                node: { sourceId: 'src-a', nodeKey: 'tokyo-01-8f3a', listVersion: 3 },
                name: '东京 01',
                egressIp: '192.0.2.18',
                regionCode: 'jp',
                latencyMs: 41,
                origin: 'current_round',
                confirmedAt: OLD_CONFIRMED_AT,
              },
              {
                node: { sourceId: 'src-b', nodeKey: 'osaka-02-c17d', listVersion: 2 },
                name: '大阪 02',
                egressIp: '198.51.100.7',
                regionCode: 'jp',
                latencyMs: 53,
                origin: 'current_round',
                confirmedAt: OLD_CONFIRMED_AT,
              },
            ],
          },
        ],
        carryOver: null,
      },
    },
  },
  {
    key: 'published',
    label: '正常发布',
    description:
      '任务正常结束且至少一条通过。示例含日本 6 个、美国 2 个合格出口；每地区上限 5 时取 5 + 2 = 7 个，调到 10 时全部 8 个入选，均不重新检测。',
    limit: 5,
    selectedCount: 7,
    status: {
      state: 'published',
      publishedAt: OLD_CONFIRMED_AT,
      suspension: null,
      runningTaskId: null,
      activeBatch: {
        id: 'batch-published-0001',
        taskId: 'task-0001',
        scope: { kind: 'full' },
        decision: 'published_new',
        generatedAt: OLD_CONFIRMED_AT,
        publishedAt: OLD_CONFIRMED_AT,
        stats: {
          checkedCount: 16,
          webAccessibleCount: 11,
          webRestrictedCount: 4,
          webUnknownCount: 1,
          rankedNodeCount: 8,
          regionCount: 2,
        },
        regions: [
          {
            regionCode: 'jp',
            nodes: [
              { name: '东京 01', egressIp: '192.0.2.18', latencyMs: 41, key: 'tokyo-01-8f3a' },
              { name: '大阪 02', egressIp: '198.51.100.7', latencyMs: 53, key: 'osaka-02-c17d' },
              { name: '东京 03', egressIp: '203.0.113.9', latencyMs: 58, key: 'tokyo-03-9c41' },
              { name: '东京 04', egressIp: '192.0.2.42', latencyMs: 64, key: 'tokyo-04-4e28' },
              { name: '大阪 05', egressIp: '203.0.113.16', latencyMs: 79, key: 'osaka-05-71bd' },
              { name: '东京 06', egressIp: '192.0.2.51', latencyMs: 82, key: 'tokyo-06-a305' },
            ].map((item) => ({
              node: {
                sourceId: 'src-a',
                nodeKey: item.key,
                listVersion: 3,
              },
              name: item.name,
              egressIp: item.egressIp,
              regionCode: 'jp',
              latencyMs: item.latencyMs,
              origin: 'current_round' as const,
              confirmedAt: OLD_CONFIRMED_AT,
            })),
          },
          {
            regionCode: 'us',
            nodes: [
              { name: '西雅图 01', egressIp: '198.51.100.6', latencyMs: 135, key: 'seattle-01-2b90' },
              { name: '圣何塞 02', egressIp: '203.0.113.59', latencyMs: 149, key: 'san-jose-02-51ae' },
            ].map((item) => ({
              node: {
                sourceId: 'src-b',
                nodeKey: item.key,
                listVersion: 2,
              },
              name: item.name,
              egressIp: item.egressIp,
              regionCode: 'us',
              latencyMs: item.latencyMs,
              origin: 'current_round' as const,
              confirmedAt: OLD_CONFIRMED_AT,
            })),
          },
        ],
        carryOver: null,
      },
    },
  },
];
