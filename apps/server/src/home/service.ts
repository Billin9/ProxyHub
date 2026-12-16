import {
  type ApiHomeCacheRetest,
  type ApiHomeCarryOver,
  type ApiHomeNode,
  type ApiHomeRegionData,
  type ApiHomeRegionRejections,
  type ApiHomeRoundScope,
  type ApiHomeRoundStats,
  type ApiHomeSnapshot,
  type ApiHomeSuspension,
  type RegionLimit,
} from '@proxyhub/contracts';
import { buildDistributionView, nodeIdentityKey } from '../links/snapshot.ts';
import { buildShadowrocketSingleNodeExport } from '../nodes/index.ts';
import { rawNodeToCandidate } from '../links/rendering.ts';
import type {
  ProxyHubStorage,
  PublishCandidateOutcomeRecord,
  SourceRecord,
} from '../storage/index.ts';

const REGION_NAMES = (() => {
  try {
    return new Intl.DisplayNames(['zh-CN'], { type: 'region' });
  } catch {
    return null;
  }
})();

export function regionDisplayName(regionCode: string): string {
  try {
    const name = REGION_NAMES?.of(regionCode.toUpperCase());
    if (typeof name === 'string' && name.length > 0 && name !== regionCode.toUpperCase()) {
      return name;
    }
  } catch {
    // 回退到地区代码
  }
  return regionCode.toUpperCase();
}

function emptyRejections(): ApiHomeRegionRejections {
  return {
    restricted: 0,
    unknown: 0,
    egressUnverifiable: 0,
    egressChanged: 0,
    latencyFailed: 0,
    conversionError: 0,
    duplicate: 0,
  };
}

function emptyStats(): ApiHomeRoundStats {
  return {
    checkedCount: 0,
    webAccessibleCount: 0,
    webRestrictedCount: 0,
    webUnknownCount: 0,
    unlocatedCount: 0,
    egressUnverifiableCount: 0,
    egressChangedCount: 0,
    latencyFailedCount: 0,
    conversionErrorCount: 0,
    protocolIncompatibleCount: 0,
    duplicateEgressCount: 0,
    rankedNodeCount: 0,
    regionCount: 0,
  };
}

function isAccessibleOutcome(outcome: PublishCandidateOutcomeRecord['outcome']): boolean {
  return (
    outcome === 'published' ||
    outcome === 'duplicate_egress' ||
    outcome === 'withdrawn' ||
    outcome === 'interrupted'
  );
}

function isUnknownOutcome(outcome: PublishCandidateOutcomeRecord['outcome']): boolean {
  return (
    outcome === 'web_unknown' ||
    outcome === 'egress_unverifiable' ||
    outcome === 'egress_changed' ||
    outcome === 'region_unknown' ||
    outcome === 'latency_failed' ||
    outcome === 'conversion_error' ||
    outcome === 'not_probed'
  );
}

function statsFromOutcomes(
  outcomes: readonly PublishCandidateOutcomeRecord[],
  base: { checkedCount: number; rankedNodeCount: number },
  regionCount: number,
): ApiHomeRoundStats {
  const stats = emptyStats();
  stats.checkedCount = base.checkedCount;
  stats.rankedNodeCount = base.rankedNodeCount;
  stats.regionCount = regionCount;
  for (const item of outcomes) {
    if (isAccessibleOutcome(item.outcome)) stats.webAccessibleCount += 1;
    else if (item.outcome === 'web_restricted') stats.webRestrictedCount += 1;
    else if (isUnknownOutcome(item.outcome)) stats.webUnknownCount += 1;
    switch (item.outcome) {
      case 'region_unknown':
        stats.unlocatedCount += 1;
        break;
      case 'egress_unverifiable':
        stats.egressUnverifiableCount += 1;
        break;
      case 'egress_changed':
        stats.egressChangedCount += 1;
        break;
      case 'latency_failed':
        stats.latencyFailedCount += 1;
        break;
      case 'conversion_error':
        stats.conversionErrorCount += 1;
        break;
      case 'protocol_incompatible':
        stats.protocolIncompatibleCount += 1;
        break;
      case 'duplicate_egress':
        stats.duplicateEgressCount += 1;
        break;
      default:
        break;
    }
  }
  return stats;
}

function buildRegionRejections(
  outcomes: readonly PublishCandidateOutcomeRecord[],
  regionCode: string,
): ApiHomeRegionRejections {
  const rejected = emptyRejections();
  for (const item of outcomes) {
    if (item.regionCode !== regionCode) continue;
    switch (item.outcome) {
      case 'web_restricted':
        rejected.restricted += 1;
        break;
      case 'web_unknown':
        rejected.unknown += 1;
        break;
      case 'egress_unverifiable':
        rejected.egressUnverifiable += 1;
        break;
      case 'egress_changed':
        rejected.egressChanged += 1;
        break;
      case 'latency_failed':
        rejected.latencyFailed += 1;
        break;
      case 'conversion_error':
        rejected.conversionError += 1;
        break;
      case 'duplicate_egress':
        rejected.duplicate += 1;
        break;
      default:
        break;
    }
  }
  return rejected;
}

function sourceNamesOf(
  sourceIds: readonly string[],
  sourceById: ReadonlyMap<string, SourceRecord>,
): string[] {
  return sourceIds.map((id) => sourceById.get(id)?.name ?? id);
}

function resourceLabelsOf(
  resourceIds: readonly string[],
  storage: ProxyHubStorage,
): string[] {
  return resourceIds.map((id) => {
    const link = storage.links.getIssuedLink(id);
    return link === null ? id : `#${link.shortId}`;
  });
}

function shadowrocketInfo(
  raw: ReturnType<ReturnType<typeof buildDistributionView>['findRawNode']>,
  sourceId: string,
  nodeKey: string,
  displayName: string,
): { available: boolean; reason: string | null } {
  if (raw === null) return { available: false, reason: '节点不在当前来源清单中' };
  try {
    const exported = buildShadowrocketSingleNodeExport(
      rawNodeToCandidate(sourceId, raw),
      { displayName },
    );
    return exported.enabled
      ? { available: true, reason: null }
      : { available: false, reason: exported.disabledReason.message };
  } catch {
    return { available: false, reason: '节点无法转换为 Shadowrocket 单节点订阅' };
  }
}

/**
 * 构建首页快照：只读取已持久化的发布批次、来源与偏好，不触发任何拉取或探测。
 * 完整排名不按首页上限截断；上限仅影响前端展示数量。
 */
export function buildHomeSnapshot(storage: ProxyHubStorage): ApiHomeSnapshot {
  const limit: RegionLimit = storage.preferences.getHomePreferences().regionLimit;
  return storage.read((tx) => {
    const view = buildDistributionView(tx);
    const distribution = view.distribution;
    const status = distribution.status;
    const batch = view.activeBatch;
    const sourceById = view.sourceById;
    let outcomes =
      batch === null ? [] : tx.publishRecords.listTaskCandidateOutcomes(batch.taskId);
    // 统计与地区未入选明细只计本轮任务实际探测的候选；沿用/撤下的旧发布节点不混入本轮检测数。
    if (batch !== null && outcomes.length > 0) {
      let probeKeys: Set<string> | null = null;
      try {
        const probes = tx.tasks.getProbeRecords(batch.taskId);
        if (probes.length > 0) {
          probeKeys = new Set(
            probes.map(
              (probe) =>
                `${probe.sourceId}\u0000${probe.listVersion}\u0000${probe.nodeKey}`,
            ),
          );
        }
      } catch {
        probeKeys = null;
      }
      if (probeKeys !== null) {
        outcomes = outcomes.filter((item) =>
          probeKeys!.has(
            `${item.sourceId}\u0000${item.listVersion}\u0000${item.nodeKey}`,
          ),
        );
      }
    }

    const regions: ApiHomeRegionData[] = [];
    if (batch !== null) {
      for (const region of batch.regions) {
        const nodes: ApiHomeNode[] = [];
        for (const published of region.nodes) {
          const key = nodeIdentityKey(published.node.sourceId, published.node.nodeKey);
          const entry = view.nodeByKey.get(key);
          if (entry === undefined) continue;
          const source = sourceById.get(published.node.sourceId);
          const raw = view.findRawNode(published.node.sourceId, published.node.nodeKey);
          const shadowrocket = shadowrocketInfo(
            raw,
            published.node.sourceId,
            published.node.nodeKey,
            published.name,
          );
          nodes.push({
            id: `${published.node.sourceId}:${published.node.nodeKey}`,
            name: published.name,
            egressIp: published.egressIp,
            latencyMs: published.latencyMs,
            origin: published.origin,
            confirmedAt: published.confirmedAt,
            sourceId: published.node.sourceId,
            sourceName: source?.name ?? published.node.sourceId,
            shadowrocketAvailable: shadowrocket.available,
            shadowrocketDisabledReason: shadowrocket.reason,
          });
        }
        if (nodes.length === 0) continue;
        regions.push({
          regionCode: region.regionCode,
          regionName: regionDisplayName(region.regionCode),
          nodes,
          rejected: buildRegionRejections(outcomes, region.regionCode),
        });
      }
    }

    let stats: ApiHomeRoundStats;
    if (batch !== null && batch.stats.checkedCount === 0) {
      stats = {
        ...emptyStats(),
        rankedNodeCount: batch.stats.rankedNodeCount,
        regionCount: regions.length,
      };
    } else if (batch !== null && outcomes.length > 0) {
      stats = statsFromOutcomes(
        outcomes,
        {
          checkedCount: batch.stats.checkedCount,
          rankedNodeCount: batch.stats.rankedNodeCount,
        },
        regions.length,
      );
    } else if (batch !== null) {
      stats = {
        ...emptyStats(),
        checkedCount: batch.stats.checkedCount,
        webAccessibleCount: batch.stats.webAccessibleCount,
        webRestrictedCount: batch.stats.webRestrictedCount,
        webUnknownCount: batch.stats.webUnknownCount,
        rankedNodeCount: batch.stats.rankedNodeCount,
        regionCount: regions.length,
      };
    } else {
      stats = emptyStats();
    }

    let scope: ApiHomeRoundScope = batch?.scope ?? { kind: 'full' };
    if (scope.kind === 'sources') {
      scope = {
        kind: 'sources',
        sourceIds: scope.sourceIds,
        sourceNames: sourceNamesOf(scope.sourceIds, sourceById),
      };
    }

    let carryOver: ApiHomeCarryOver | null = null;
    if (batch?.carryOver != null) {
      carryOver = {
        count: batch.carryOver.count,
        sourceIds: batch.carryOver.sourceIds,
        sourceNames: sourceNamesOf(batch.carryOver.sourceIds, sourceById),
        earliestConfirmedAt: batch.carryOver.earliestConfirmedAt,
        reasons: batch.carryOver.reasons,
      };
    }

    let suspension: ApiHomeSuspension | null = null;
    if (status.suspension !== null) {
      const value = status.suspension;
      suspension = {
        scope: value.scope,
        reason: value.reason,
        message: value.message,
        since: value.since,
      };
      if (value.scope.kind === 'sources') {
        suspension.sourceNames = sourceNamesOf(value.scope.sourceIds, sourceById);
      } else if (value.scope.kind === 'resources') {
        suspension.resourceLabels = resourceLabelsOf(value.scope.resourceIds, tx);
      }
    }

    let cacheRetest: ApiHomeCacheRetest | null = null;
    if (batch !== null) {
      const task = tx.tasks.getTask(batch.taskId);
      const failedSources = tx.sources.listSources().filter((source) => {
        if (!source.enabled || source.fetchStatus.state !== 'failed_using_cache') return false;
        if (task === null) return false;
        const lastAttempt = source.fetchStatus.lastAttemptAt;
        if (lastAttempt === null) return false;
        return task.requestedAt <= lastAttempt && (task.finishedAt === null || lastAttempt <= task.finishedAt);
      });
      if (failedSources.length > 0) {
        const failedIds = new Set(failedSources.map((source) => source.id));
        const passed = (batch.regions ?? []).some((region) =>
          region.nodes.some(
            (node) => node.origin === 'current_round' && failedIds.has(node.node.sourceId),
          ),
        );
        const firstError =
          failedSources.find((source) => source.fetchStatus.error !== null)?.fetchStatus.error
            ?.message ?? null;
        cacheRetest = {
          sourceIds: failedSources.map((source) => source.id),
          sourceNames: failedSources.map((source) => source.name),
          failedReason: firstError,
          passed,
        };
      }
    }

    // 删除最后一源、全部停用或仅剩无缓存的启用来源时，即使此前发布过空批次，
    // 首页也应回到未发布引导状态（不显示旧节点作为当前结果）。
    const allSources = tx.sources.listSources();
    const allDisabled =
      allSources.length > 0 && allSources.every((source) => !source.enabled);
    const enabledWithoutCache =
      allSources.length > 0 &&
      allSources
        .filter((source) => source.enabled)
        .every((source) => source.listVersion === 0);
    const guidanceState =
      regions.length === 0 && (allSources.length === 0 || allDisabled || enabledWithoutCache);
    const state: ApiHomeSnapshot['state'] =
      status.state === 'unpublished' || guidanceState ? 'unpublished' : status.state;
    let unpublishedReason: ApiHomeSnapshot['unpublishedReason'] = null;
    if (state === 'unpublished') {
      if (allSources.length === 0) {
        unpublishedReason = 'no_sources';
      } else if (allDisabled) {
        unpublishedReason = 'all_disabled';
      } else if (enabledWithoutCache) {
        unpublishedReason = 'no_cache_failed';
      }
    }

    return {
      limit,
      state,
      regions,
      stats,
      scope,
      carryOver,
      suspension,
      cacheRetest,
      unpublishedReason,
      publishedAt: status.publishedAt,
    };
  });
}
