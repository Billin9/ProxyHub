import {
  type ApiHomeCacheRetest,
  type ApiHomeCarryOver,
  type ApiHomeNode,
  type ApiHomeRegionData,
  type ApiHomeRegionRejections,
  type ApiHomeRoundScope,
  type ApiHomeRoundStats,
  type ApiHomeSnapshot,
  type ApiHomeSourceSummary,
  type ApiHomeSuspension,
  type RegionLimit,
} from '@proxyhub/contracts';
import { computeProbeStats } from '../publishing/decision.ts';
import { summarizeDiagnostics } from '../pipeline/sanitized-sample.ts';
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
    latencyOverThreshold: 0,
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
    latencyOverThresholdCount: 0,
    latencyFailedCount: 0,
    conversionErrorCount: 0,
    protocolIncompatibleCount: 0,
    duplicateEgressCount: 0,
    rankedNodeCount: 0,
    regionCount: 0,
  };
}

interface HomeStatsBase {
  checkedCount: number;
  webAccessibleCount: number;
  webRestrictedCount: number;
  webUnknownCount: number;
  rankedNodeCount: number;
}

/**
 * 合并网页判定计数与排名/发布落选原因计数：
 * - 网页判定三类（可访问/受限/暂时无法确认）沿用探测记录口径的 batch.stats；
 *   网页通过后的出口变化、出口无法核实、地区未知、延迟失败只影响排名资格，
 *   不改写网页判定计数（设计方案「Gemini 访问判定」「出口分组与延迟排名」）。
 * - 其余分项（落选原因）按每条候选唯一的最终 outcome 计数，保持单一最终原因规则。
 */
function statsFromOutcomes(
  outcomes: readonly PublishCandidateOutcomeRecord[],
  base: HomeStatsBase,
  regionCount: number,
): ApiHomeRoundStats {
  const stats = emptyStats();
  stats.checkedCount = base.checkedCount;
  stats.webAccessibleCount = base.webAccessibleCount;
  stats.webRestrictedCount = base.webRestrictedCount;
  stats.webUnknownCount = base.webUnknownCount;
  stats.rankedNodeCount = base.rankedNodeCount;
  stats.regionCount = regionCount;
  for (const item of outcomes) {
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
      case 'latency_over_threshold':
        stats.latencyOverThresholdCount += 1;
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
      case 'latency_over_threshold':
        rejected.latencyOverThreshold += 1;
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

function buildSourceSummaries(
  storage: ProxyHubStorage,
  sources: readonly SourceRecord[],
  prefilterMaxLatencyMs: number,
): ApiHomeSourceSummary[] {
  const summaries = sources.map<ApiHomeSourceSummary>((source) => ({
    sourceId: source.id,
    sourceName: source.name,
    enabled: source.enabled,
    nodeCount: storage.sources.getSourceListMetadata(source.id)?.nodeCount ?? 0,
    checkedAt: null,
    checkedCount: 0,
    qualifiedCount: 0,
    latencyFailedCount: 0,
    latencyOverThresholdCount: 0,
    geminiFailedCount: 0,
    otherUnqualifiedCount: 0,
  }));
  const pending = new Map(sources.map((source, index) => [
    source.id, { listVersion: source.listVersion, summary: summaries[index]! },
  ]));
  if (pending.size === 0) return summaries;

  const tasks = storage.tasks.listTasks()
    .filter((task) => task.status === 'completed' && task.endReason === 'normal')
    .sort((a, b) =>
      (b.finishedAt ?? '').localeCompare(a.finishedAt ?? '') ||
      b.requestedAt.localeCompare(a.requestedAt) ||
      b.id.localeCompare(a.id),
    );
  for (const task of tasks) {
    if (task.finishedAt === null) continue;
    const scope = task.scope.kind === 'sources' ? new Set(task.scope.sourceIds) : null;
    const matches = new Map<string, { listVersion: number; summary: ApiHomeSourceSummary }>();
    for (const snapshot of task.sourceSnapshots) {
      if (!snapshot.enabled || snapshot.listVersion === 0 || (scope && !scope.has(snapshot.sourceId))) continue;
      const match = pending.get(snapshot.sourceId);
      if (match?.listVersion !== snapshot.listVersion) continue;
      matches.set(snapshot.sourceId, match);
      match.summary.checkedAt = task.finishedAt;
      pending.delete(snapshot.sourceId);
    }
    if (matches.size === 0) continue;

    let probed: Set<string> | undefined;
    for (const item of storage.publishRecords.listTaskCandidateOutcomes(task.id)) {
      const match = matches.get(item.sourceId);
      if (match?.listVersion !== item.listVersion) continue;
      if (item.outcome === 'carried_over' || item.outcome === 'withdrawn') {
        // 这两种结果也可能来自旧发布节点，只计本轮有探测记录的候选。
        probed ??= new Set(storage.tasks.getProbeRecords(task.id).map(
          (probe) => `${probe.sourceId}\u0000${probe.listVersion}\u0000${probe.nodeKey}`,
        ));
        if (!probed.has(`${item.sourceId}\u0000${item.listVersion}\u0000${item.nodeKey}`)) continue;
      }
      // 存储保证每个任务内的来源、版本与候选键组合唯一。
      const { summary } = match;
      summary.checkedCount += 1;
      switch (item.outcome) {
        case 'published':
          summary.qualifiedCount += 1;
          break;
        case 'latency_failed':
          summary.latencyFailedCount += 1;
          break;
        case 'latency_over_threshold':
          // 当前关闭预筛时，将历史超阈值结果归入其他，保持检测数可对账。
          if (prefilterMaxLatencyMs === 0) summary.otherUnqualifiedCount += 1;
          else summary.latencyOverThresholdCount += 1;
          break;
        case 'web_restricted':
        case 'web_unknown':
          summary.geminiFailedCount += 1;
          break;
        default:
          summary.otherUnqualifiedCount += 1;
          break;
      }
    }
    if (pending.size === 0) break;
  }
  return summaries;
}

/**
 * 构建首页快照：只读取已持久化的发布批次、来源与偏好，不触发任何拉取或探测。
 * 完整排名不按首页上限截断；上限仅影响前端展示数量。
 */
export function buildHomeSnapshot(
  storage: ProxyHubStorage,
  prefilterMaxLatencyMs = 1000,
): ApiHomeSnapshot {
  const limit: RegionLimit = storage.preferences.getHomePreferences().regionLimit;
  return storage.read((tx) => {
    const view = buildDistributionView(tx);
    const distribution = view.distribution;
    const status = distribution.status;
    const batch = view.activeBatch;
    const sourceById = view.sourceById;
    const allSources = tx.sources.listSources();
    // 首轮全部未知或未知与明确落选混合时没有可发布的批次。只读发布处理已收尾、
    // 来源清单仍匹配的任务统计，不改变分发状态，也不展示运行中或中断的部分结果。
    const completion = batch === null && status.state === 'unpublished'
      ? tx.publishRecords.getLatestTaskPublishCompletion()
      : null;
    const task = completion?.batchId === null &&
      (completion.decision === 'all_unknown' || completion.decision === 'pruned_and_carried')
      ? tx.tasks.getTask(completion.taskId)
      : null;
    const unpublishedTask = task?.endReason === 'normal' && task.sourceSnapshots.every((snapshot) => {
      const current = sourceById.get(snapshot.sourceId);
      return !snapshot.enabled || (current?.enabled && current.listVersion === snapshot.listVersion);
    }) ? task : null;
    const taskId = batch?.taskId ?? unpublishedTask?.id;
    let counts: HomeStatsBase | undefined = batch?.stats;
    let outcomes = taskId ? tx.publishRecords.listTaskCandidateOutcomes(taskId) : [];
    // 统计与地区未入选明细只计本轮任务实际探测的候选；沿用/撤下的旧发布节点不混入本轮检测数。
    let probeSummary: ApiHomeRoundStats['probe'];
    if (taskId && counts?.checkedCount !== 0) {
      let probeKeys: Set<string> | null = null;
      try {
        const probes = tx.tasks.getProbeRecords(taskId);
        if (probes.length > 0) {
          counts ??= { ...computeProbeStats(probes), rankedNodeCount: 0 };
          const measured = probes.flatMap(({ web, diagnostics }) =>
            diagnostics ? [{ web, diagnostics }] : [],
          );
          // 历史批次不补造耗时；部分记录缺失时不展示容易误解的分项。
          if (measured.length === counts.checkedCount) probeSummary = summarizeDiagnostics(measured);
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

    const stats = counts
      ? statsFromOutcomes(counts.checkedCount > 0 ? outcomes : [], counts, regions.length)
      : emptyStats();

    if (probeSummary) stats.probe = probeSummary;

    let scope: ApiHomeRoundScope = batch?.scope ?? unpublishedTask?.scope ?? { kind: 'full' };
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
      const failedSources = allSources.filter((source) => {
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
      resultTaskId: stats.checkedCount > 0 ? taskId ?? null : null,
      sourceSummaries: buildSourceSummaries(tx, allSources, prefilterMaxLatencyMs),
      prefilterMaxLatencyMs,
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
