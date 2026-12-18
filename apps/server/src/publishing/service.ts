import { randomUUID } from 'node:crypto';
import {
  countRankedNodes,
  type CarryOverReason,
  type CarryOverSummary,
  type DetectionTask,
  type NodeKey,
  type NodeRef,
  type PublishBatch,
  type PublishBatchDecision,
  type PublishedNode,
  type PublishedRegion,
  type RoundStats,
  type SourceId,
  type SourceSnapshot,
  type SuspensionInfo,
  type SuspensionScope,
  type TaskId,
} from '@proxyhub/contracts';
import {
  collectEligibleNodesFromBatch,
  reconcileShadowrocketLinksWithEligibility,
} from '../links/index.ts';
import {
  StorageError,
  type DistributionSnapshot,
  type ProbeNonSelectedReasonUpdate,
  type ProxyHubStorage,
  type PublishCandidateOutcomeRecord,
  type SourceEligibleRecord,
  type SourceRecord,
  type StoredProbeRecord,
} from '../storage/index.ts';
import type { SourceTransactionContext, SourceTransactionHook } from '../sources/index.ts';
import {
  classifyProbe,
  computeProbeStats,
  eligibleCandidateFromProbe,
  nodeIdentityKey,
  probeConfirmedAt,
  rankCandidates,
  type EligibleCandidateRecord,
  type ProbeClassification,
} from './decision.ts';
import type {
  PublishTaskOptions,
  PublishingServiceOptions,
  StartupReconcileResult,
  TaskPublishOutcome,
} from './types.ts';

const CARRY_REASON_ORDER: readonly CarryOverReason[] = [
  'all_unknown',
  'interrupted',
  'pruned_mixed',
  'out_of_scope',
];

function normalizeClockValue(value: string | Date, label: string): string {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) throw new RangeError(`${label}无效`);
  return new Date(ms).toISOString();
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

interface SourceListInfo {
  readable: boolean;
  nodeKeys: Set<NodeKey> | null;
}

interface OldPublishedNode {
  published: PublishedNode;
  sourceId: SourceId;
  nodeKey: NodeKey;
  valid: boolean;
  /** 仍有效时使用当前清单版本的节点引用。 */
  node: NodeRef | null;
  /** 原始节点名（来自保留池或已发布名）。 */
  rawName: string;
}

interface SourceEvaluation {
  sourceId: SourceId;
  listVersion: number;
  source: SourceRecord;
  listInfo: SourceListInfo;
  probes: StoredProbeRecord[];
  passedProbes: StoredProbeRecord[];
  rejectedKeys: Set<NodeKey>;
  totalNodeCount: number;
  category: 'passed' | 'all_rejected' | 'pruned_mixed' | 'all_unknown';
}

interface TaskPublishPlan {
  expectedGeneration: number;
  decision: PublishBatchDecision;
  batch: PublishBatch | null;
  shouldCommitBatch: boolean;
  regions: PublishedRegion[];
  stats: RoundStats;
  poolUpdates: Array<{ sourceId: SourceId; records: SourceEligibleRecord[] }>;
  candidateOutcomes: PublishCandidateOutcomeRecord[];
  probeReasonUpdates: ProbeNonSelectedReasonUpdate[];
  withdrawnSourceIds: SourceId[];
  unverifiableSourceIds: SourceId[];
}

interface SourceChangePlan {
  expectedGeneration: number;
  decision: PublishBatchDecision | null;
  batch: PublishBatch | null;
  shouldCommitBatch: boolean;
  poolUpdates: Array<{ sourceId: SourceId; records: SourceEligibleRecord[] }>;
  unverifiableSourceIds: SourceId[];
}

function loadListInfo(storage: ProxyHubStorage, source: SourceRecord): SourceListInfo {
  if (source.listVersion === 0) {
    return { readable: true, nodeKeys: new Set() };
  }
  try {
    const list = storage.sources.getSourceListVersion(source.id, source.listVersion);
    return { readable: true, nodeKeys: new Set(list.nodes.map((node) => node.nodeKey)) };
  } catch {
    return { readable: false, nodeKeys: null };
  }
}

function buildCarryOverSummary(
  regions: readonly PublishedRegion[],
  reasonByIdentity: ReadonlyMap<string, CarryOverReason>,
  fallbackReason: CarryOverReason,
): CarryOverSummary | null {
  const carried: PublishedNode[] = [];
  for (const region of regions) {
    for (const node of region.nodes) {
      if (node.origin === 'carried_over') carried.push(node);
    }
  }
  if (carried.length === 0) return null;
  const sourceIds = uniqueSorted(carried.map((node) => node.node.sourceId));
  let earliest = carried[0]!.confirmedAt;
  for (const node of carried) {
    if (node.confirmedAt < earliest) earliest = node.confirmedAt;
  }
  const reasonsSet = new Set<CarryOverReason>();
  for (const node of carried) {
    const key = nodeIdentityKey(node.node.sourceId, node.node.nodeKey);
    reasonsSet.add(reasonByIdentity.get(key) ?? fallbackReason);
  }
  const reasons = CARRY_REASON_ORDER.filter((reason) => reasonsSet.has(reason));
  return { count: carried.length, sourceIds, earliestConfirmedAt: earliest, reasons };
}

function regionsSignature(regions: readonly PublishedRegion[]): string {
  return JSON.stringify(
    regions.map((region) => ({
      regionCode: region.regionCode,
      nodes: region.nodes.map((node) => ({
        sourceId: node.node.sourceId,
        nodeKey: node.node.nodeKey,
        listVersion: node.node.listVersion,
        name: node.name,
        egressIp: node.egressIp,
        regionCode: node.regionCode,
        latencyMs: node.latencyMs,
      })),
    })),
  );
}

function buildCandidateOutcome(input: {
  taskId: TaskId;
  sourceId: SourceId;
  listVersion: number;
  nodeKey: NodeKey;
  nodeName: string;
  outcome: PublishCandidateOutcomeRecord['outcome'];
  egressIp?: string | null;
  regionCode?: string | null;
  latencyMs?: number | null;
  confirmedAt?: string | null;
  origin?: PublishCandidateOutcomeRecord['origin'];
  recordedAt: string;
}): PublishCandidateOutcomeRecord {
  return {
    taskId: input.taskId,
    sourceId: input.sourceId,
    listVersion: input.listVersion,
    nodeKey: input.nodeKey,
    nodeName: input.nodeName,
    outcome: input.outcome,
    egressIp: input.egressIp ?? null,
    regionCode: input.regionCode ?? null,
    latencyMs: input.latencyMs ?? null,
    confirmedAt: input.confirmedAt ?? null,
    origin: input.origin ?? null,
    recordedAt: input.recordedAt,
  };
}

function probeOutcomeFields(probe: StoredProbeRecord): {
  egressIp: string | null;
  regionCode: string | null;
  latencyMs: number | null;
  confirmedAt: string;
} {
  const egressIp =
    probe.egress.state === 'observed'
      ? probe.egress.afterIp.trim().length > 0
        ? probe.egress.afterIp.trim()
        : null
      : null;
  const regionCode = probe.egress.state === 'observed' ? probe.egress.regionCode : null;
  const latencyMs = probe.latency.state === 'measured' ? probe.latency.ms : null;
  return { egressIp, regionCode, latencyMs, confirmedAt: probeConfirmedAt(probe) };
}

function mergeSuspension(
  existing: SuspensionInfo | null,
  incoming: SuspensionInfo,
): SuspensionInfo {
  if (existing === null) return incoming;
  if (existing.scope.kind === 'all') return existing;
  if (incoming.scope.kind === 'all') {
    return existing.reason === incoming.reason
      ? incoming
      : { ...existing, scope: { kind: 'all' } };
  }
  if (existing.reason === incoming.reason) {
    if (existing.scope.kind === 'sources' && incoming.scope.kind === 'sources') {
      return {
        ...existing,
        scope: {
          kind: 'sources',
          sourceIds: uniqueSorted([
            ...existing.scope.sourceIds,
            ...incoming.scope.sourceIds,
          ]) as SourceId[],
        },
      };
    }
    if (existing.scope.kind === 'resources' && incoming.scope.kind === 'resources') {
      return {
        ...existing,
        scope: {
          kind: 'resources',
          resourceIds: uniqueSorted([
            ...existing.scope.resourceIds,
            ...incoming.scope.resourceIds,
          ]),
        },
      };
    }
  }
  return { ...existing, scope: { kind: 'all' } };
}

function applySuspension(
  tx: ProxyHubStorage,
  scope: SuspensionScope,
  reason: SuspensionInfo['reason'],
  message: string,
  since: string,
): DistributionSnapshot {
  const current = tx.publishing.getDistribution();
  const incoming: SuspensionInfo = { scope, reason, message, since };
  const merged = mergeSuspension(current.status.suspension, incoming);
  if (JSON.stringify(current.status.suspension) === JSON.stringify(merged)) {
    return current;
  }
  return tx.publishing.updateSuspension({
    expectedGeneration: current.generation,
    suspension: merged,
    updatedAt: since,
  });
}

function buildSourceStatusMaps(
  storage: ProxyHubStorage,
): {
  sources: Map<SourceId, SourceRecord>;
  listInfoBySource: Map<SourceId, SourceListInfo>;
  getListInfo(source: SourceRecord): SourceListInfo;
} {
  const sources = new Map<SourceId, SourceRecord>();
  for (const source of storage.sources.listSources()) sources.set(source.id, source);
  const listInfoBySource = new Map<SourceId, SourceListInfo>();
  const getListInfo = (source: SourceRecord): SourceListInfo => {
    const cached = listInfoBySource.get(source.id);
    if (cached) return cached;
    const info = loadListInfo(storage, source);
    listInfoBySource.set(source.id, info);
    return info;
  };
  return { sources, listInfoBySource, getListInfo };
}

function buildOldPublishedNodes(
  prevBatch: PublishBatch | null,
  sources: ReadonlyMap<SourceId, SourceRecord>,
  existingPoolBySource: ReadonlyMap<SourceId, Map<NodeKey, SourceEligibleRecord>>,
  getListInfo: (source: SourceRecord) => SourceListInfo,
  unverifiable: Set<SourceId>,
): Map<SourceId, OldPublishedNode[]> {
  const bySource = new Map<SourceId, OldPublishedNode[]>();
  if (prevBatch === null) return bySource;
  const seen = new Set<string>();
  for (const region of prevBatch.regions) {
    for (const published of region.nodes) {
      const sourceId = published.node.sourceId;
      const nodeKey = published.node.nodeKey;
      const identity = nodeIdentityKey(sourceId, nodeKey);
      if (seen.has(identity)) continue;
      seen.add(identity);
      const source = sources.get(sourceId);
      let valid = false;
      let node: NodeRef | null = null;
      if (source !== undefined && source.enabled) {
        const info = getListInfo(source);
        if (!info.readable || info.nodeKeys === null) {
          unverifiable.add(sourceId);
        } else if (info.nodeKeys.has(nodeKey)) {
          valid = true;
          node = { sourceId, nodeKey, listVersion: source.listVersion };
        }
      }
      const poolRecord = existingPoolBySource.get(sourceId)?.get(nodeKey);
      const entry: OldPublishedNode = {
        published,
        sourceId,
        nodeKey,
        valid,
        node,
        rawName: poolRecord?.nodeName ?? published.name,
      };
      const list = bySource.get(sourceId);
      if (list) list.push(entry);
      else bySource.set(sourceId, [entry]);
    }
  }
  return bySource;
}

function buildInitialPoolMaps(input: {
  sources: ReadonlyMap<SourceId, SourceRecord>;
  existingPoolBySource: ReadonlyMap<SourceId, Map<NodeKey, SourceEligibleRecord>>;
  oldBySource: ReadonlyMap<SourceId, OldPublishedNode[]>;
  getListInfo: (source: SourceRecord) => SourceListInfo;
  unverifiable: Set<SourceId>;
  skipSeedSources?: ReadonlySet<SourceId>;
}): Map<SourceId, Map<NodeKey, SourceEligibleRecord>> {
  const final = new Map<SourceId, Map<NodeKey, SourceEligibleRecord>>();
  for (const [sourceId, source] of input.sources) {
    if (!source.enabled) {
      final.set(sourceId, new Map());
      continue;
    }
    const info = input.getListInfo(source);
    if (!info.readable || info.nodeKeys === null) {
      const hasPool = (input.existingPoolBySource.get(sourceId)?.size ?? 0) > 0;
      const hasOld = (input.oldBySource.get(sourceId)?.length ?? 0) > 0;
      if (hasPool || hasOld) input.unverifiable.add(sourceId);
      continue;
    }
    const map = new Map<NodeKey, SourceEligibleRecord>();
    for (const record of input.existingPoolBySource.get(sourceId)?.values() ?? []) {
      if (info.nodeKeys.has(record.nodeKey)) {
        map.set(record.nodeKey, { ...record, listVersion: source.listVersion });
      }
    }
    final.set(sourceId, map);
  }
  for (const [sourceId, oldList] of input.oldBySource) {
    if (input.skipSeedSources?.has(sourceId)) continue;
    const map = final.get(sourceId);
    const source = input.sources.get(sourceId);
    if (!map || !source || !source.enabled) continue;
    for (const old of oldList) {
      if (!old.valid || old.node === null) continue;
      if (map.has(old.nodeKey)) continue;
      map.set(old.nodeKey, {
        sourceId,
        listVersion: old.node.listVersion,
        nodeKey: old.nodeKey,
        nodeName: old.rawName,
        egressIp: old.published.egressIp,
        regionCode: old.published.regionCode,
        latencyMs: old.published.latencyMs,
        confirmedAt: old.published.confirmedAt,
      });
    }
  }
  return final;
}

function buildPoolUpdates(
  sources: ReadonlyMap<SourceId, SourceRecord>,
  finalPool: ReadonlyMap<SourceId, Map<NodeKey, SourceEligibleRecord>>,
  unverifiable: ReadonlySet<SourceId>,
): Array<{ sourceId: SourceId; records: SourceEligibleRecord[] }> {
  const updates: Array<{ sourceId: SourceId; records: SourceEligibleRecord[] }> = [];
  for (const sourceId of [...sources.keys()].sort()) {
    if (unverifiable.has(sourceId)) continue;
    const map = finalPool.get(sourceId);
    if (!map) continue;
    updates.push({
      sourceId,
      records: [...map.values()].sort((a, b) => (a.nodeKey < b.nodeKey ? -1 : a.nodeKey > b.nodeKey ? 1 : 0)),
    });
  }
  return updates;
}

function reconcileLinksAfterCommit(
  tx: ProxyHubStorage,
  batch: PublishBatch,
  unverifiableSourceIds: readonly SourceId[],
  revokedAt: string,
): string[] {
  const eligibleNodes: Array<{ sourceId: SourceId; nodeKey: NodeKey }> =
    collectEligibleNodesFromBatch(batch);
  if (unverifiableSourceIds.length > 0) {
    const unverifiable = new Set<string>(unverifiableSourceIds);
    for (const link of tx.links.listIssuedLinks({ kind: 'shadowrocket_node' })) {
      if (
        link.sourceId !== null &&
        link.nodeKey !== null &&
        unverifiable.has(link.sourceId)
      ) {
        eligibleNodes.push({ sourceId: link.sourceId, nodeKey: link.nodeKey });
      }
    }
  }
  const revoked = reconcileShadowrocketLinksWithEligibility(tx, {
    eligibleNodes,
    reason: 'eligibility_changed',
    revokedAt,
  });
  return revoked.map((link) => link.id);
}

function computeTaskPlan(input: {
  storage: ProxyHubStorage;
  task: DetectionTask;
  probes: readonly StoredProbeRecord[];
  now: string;
  batchId: string;
}): TaskPublishPlan {
  const { storage, task, probes, now } = input;
  const distribution = storage.publishing.getDistribution();
  const prevBatch = distribution.status.activeBatch;
  const statsCounts = computeProbeStats(probes);
  const zeroStats: RoundStats = {
    checkedCount: statsCounts.checkedCount,
    webAccessibleCount: statsCounts.webAccessibleCount,
    webRestrictedCount: statsCounts.webRestrictedCount,
    webUnknownCount: statsCounts.webUnknownCount,
    rankedNodeCount: 0,
    regionCount: 0,
  };

  // 空快照且无任何探测（如无启用来源时调度器直接收尾）：不改变分发状态。
  if (task.sourceSnapshots.length === 0 && probes.length === 0) {
    return {
      expectedGeneration: distribution.generation,
      decision: 'all_unknown',
      batch: null,
      shouldCommitBatch: false,
      regions: [],
      stats: zeroStats,
      poolUpdates: [],
      candidateOutcomes: [],
      probeReasonUpdates: [],
      withdrawnSourceIds: [],
      unverifiableSourceIds: [],
    };
  }

  const { sources, getListInfo } = buildSourceStatusMaps(storage);
  const unverifiable = new Set<SourceId>();
  const existingPoolBySource = new Map<SourceId, Map<NodeKey, SourceEligibleRecord>>();
  for (const record of storage.publishRecords.listSourceEligibleRecords()) {
    let map = existingPoolBySource.get(record.sourceId);
    if (!map) {
      map = new Map();
      existingPoolBySource.set(record.sourceId, map);
    }
    map.set(record.nodeKey, record);
  }

  const oldBySource = buildOldPublishedNodes(
    prevBatch,
    sources,
    existingPoolBySource,
    getListInfo,
    unverifiable,
  );

  const probeFacts = new Map<StoredProbeRecord, ProbeClassification>();
  const probesBySource = new Map<SourceId, StoredProbeRecord[]>();
  const probeIdentitySet = new Set<string>();
  for (const probe of probes) {
    probeFacts.set(probe, classifyProbe(probe));
    probeIdentitySet.add(nodeIdentityKey(probe.sourceId, probe.nodeKey));
    const list = probesBySource.get(probe.sourceId);
    if (list) list.push(probe);
    else probesBySource.set(probe.sourceId, [probe]);
  }

  const snapshotById = new Map<SourceId, SourceSnapshot>();
  for (const snapshot of task.sourceSnapshots) snapshotById.set(snapshot.sourceId, snapshot);
  const requestedIds: SourceId[] =
    task.scope.kind === 'full'
      ? [...snapshotById.keys()]
      : [...new Set(task.scope.sourceIds)];

  const effective: SourceEvaluation[] = [];
  for (const sourceId of requestedIds) {
    const snapshot = snapshotById.get(sourceId);
    if (!snapshot || !snapshot.enabled) continue;
    const source = sources.get(sourceId);
    if (!source || !source.enabled) continue;
    if (source.listVersion !== snapshot.listVersion) continue;
    const listInfo = getListInfo(source);
    if (!listInfo.readable || listInfo.nodeKeys === null) {
      unverifiable.add(sourceId);
      continue;
    }
    const sourceProbes = (probesBySource.get(sourceId) ?? []).filter(
      (probe) => probe.listVersion === snapshot.listVersion,
    );
    const passedProbes: StoredProbeRecord[] = [];
    const rejectedKeys = new Set<NodeKey>();
    for (const probe of sourceProbes) {
      if (!listInfo.nodeKeys.has(probe.nodeKey)) continue;
      const classification = probeFacts.get(probe)!;
      if (classification.kind === 'passed') passedProbes.push(probe);
      else if (classification.kind === 'rejected') rejectedKeys.add(probe.nodeKey);
    }
    const totalNodeCount = listInfo.nodeKeys.size;
    const passedCount = passedProbes.length;
    const rejectedCount = rejectedKeys.size;
    let category: SourceEvaluation['category'];
    if (passedCount > 0) category = 'passed';
    else if (rejectedCount > 0 && rejectedCount >= totalNodeCount) category = 'all_rejected';
    else if (rejectedCount > 0) category = 'pruned_mixed';
    else category = 'all_unknown';
    effective.push({
      sourceId,
      listVersion: snapshot.listVersion,
      source,
      listInfo,
      probes: sourceProbes,
      passedProbes,
      rejectedKeys,
      totalNodeCount,
      category,
    });
  }
  const effectiveById = new Map<SourceId, SourceEvaluation>();
  for (const evaluation of effective) effectiveById.set(evaluation.sourceId, evaluation);

  const candidates: EligibleCandidateRecord[] = [];
  const reasonByIdentity = new Map<string, CarryOverReason>();
  const freshPassedSources = new Set<SourceId>();
  const keepFiltered = new Map<SourceId, Set<NodeKey>>();
  const clearedSources = new Set<SourceId>();

  const pushCarriedOld = (
    sourceId: SourceId,
    reason: CarryOverReason,
    rejectedKeys?: ReadonlySet<NodeKey>,
  ): void => {
    for (const old of oldBySource.get(sourceId) ?? []) {
      if (!old.valid || old.node === null) continue;
      if (rejectedKeys !== undefined && rejectedKeys.has(old.nodeKey)) continue;
      const candidate: EligibleCandidateRecord = {
        node: old.node,
        rawName: old.rawName,
        egressIp: old.published.egressIp,
        regionCode: old.published.regionCode,
        latencyMs: old.published.latencyMs,
        confirmedAt: old.published.confirmedAt,
        origin: 'carried_over',
        carryReason: reason,
      };
      candidates.push(candidate);
      reasonByIdentity.set(nodeIdentityKey(sourceId, old.nodeKey), reason);
    }
  };
  const pushNewPassed = (evaluation: SourceEvaluation): void => {
    for (const probe of evaluation.passedProbes) {
      candidates.push(eligibleCandidateFromProbe(probe, 'current_round'));
    }
  };

  let decision: PublishBatchDecision;
  if (task.endReason !== 'normal') {
    decision = 'interrupted';
    for (const [sourceId, oldList] of oldBySource) {
      const evaluation = effectiveById.get(sourceId);
      if (evaluation !== undefined) {
        pushCarriedOld(sourceId, 'interrupted', evaluation.rejectedKeys);
        keepFiltered.set(sourceId, new Set(evaluation.rejectedKeys));
      } else {
        pushCarriedOld(sourceId, 'out_of_scope');
      }
    }
  } else if (task.scope.kind === 'full') {
    const anyPassed = effective.some((evaluation) => evaluation.category === 'passed');
    if (anyPassed) {
      decision = 'published_new';
      for (const evaluation of effective) {
        if (evaluation.category === 'passed') {
          pushNewPassed(evaluation);
          freshPassedSources.add(evaluation.sourceId);
        } else {
          clearedSources.add(evaluation.sourceId);
        }
      }
      for (const sourceId of oldBySource.keys()) {
        if (!effectiveById.has(sourceId)) pushCarriedOld(sourceId, 'out_of_scope');
      }
    } else if (effective.length === 0) {
      decision = 'all_unknown';
      for (const sourceId of oldBySource.keys()) pushCarriedOld(sourceId, 'out_of_scope');
    } else {
      const meaningful = effective.filter((evaluation) => evaluation.totalNodeCount > 0);
      if (meaningful.length > 0 && meaningful.every((e) => e.category === 'all_rejected')) {
        decision = 'all_rejected';
        for (const evaluation of effective) clearedSources.add(evaluation.sourceId);
        for (const sourceId of oldBySource.keys()) {
          if (!effectiveById.has(sourceId)) pushCarriedOld(sourceId, 'out_of_scope');
        }
      } else if (
        meaningful.some(
          (evaluation) =>
            evaluation.category === 'all_rejected' || evaluation.category === 'pruned_mixed',
        )
      ) {
        decision = 'pruned_and_carried';
        for (const evaluation of effective) {
          pushCarriedOld(evaluation.sourceId, 'pruned_mixed', evaluation.rejectedKeys);
          keepFiltered.set(evaluation.sourceId, new Set(evaluation.rejectedKeys));
        }
        for (const sourceId of oldBySource.keys()) {
          if (!effectiveById.has(sourceId)) pushCarriedOld(sourceId, 'out_of_scope');
        }
      } else {
        decision = 'all_unknown';
        for (const evaluation of effective) {
          pushCarriedOld(evaluation.sourceId, 'all_unknown', evaluation.rejectedKeys);
          keepFiltered.set(evaluation.sourceId, new Set(evaluation.rejectedKeys));
        }
        for (const sourceId of oldBySource.keys()) {
          if (!effectiveById.has(sourceId)) pushCarriedOld(sourceId, 'out_of_scope');
        }
      }
    }
  } else {
    const anyPassed = effective.some((evaluation) => evaluation.category === 'passed');
    const meaningful = effective.filter((evaluation) => evaluation.totalNodeCount > 0);
    if (anyPassed) decision = 'published_new';
    else if (meaningful.length === 0) decision = 'all_unknown';
    else if (meaningful.every((evaluation) => evaluation.category === 'all_rejected')) {
      decision = 'all_rejected';
    } else if (
      meaningful.some(
        (evaluation) =>
          evaluation.category === 'all_rejected' || evaluation.category === 'pruned_mixed',
      )
    ) {
      decision = 'pruned_and_carried';
    } else {
      decision = 'all_unknown';
    }
    for (const evaluation of effective) {
      if (evaluation.category === 'passed') {
        pushNewPassed(evaluation);
        freshPassedSources.add(evaluation.sourceId);
      } else if (evaluation.category === 'all_rejected') {
        clearedSources.add(evaluation.sourceId);
      } else if (evaluation.category === 'pruned_mixed') {
        pushCarriedOld(evaluation.sourceId, 'pruned_mixed', evaluation.rejectedKeys);
        keepFiltered.set(evaluation.sourceId, new Set(evaluation.rejectedKeys));
      } else {
        pushCarriedOld(evaluation.sourceId, 'all_unknown', evaluation.rejectedKeys);
        keepFiltered.set(evaluation.sourceId, new Set(evaluation.rejectedKeys));
      }
    }
    for (const sourceId of oldBySource.keys()) {
      if (!effectiveById.has(sourceId)) pushCarriedOld(sourceId, 'out_of_scope');
    }
  }

  const { regions, evaluations } = rankCandidates(candidates);
  const publishedByIdentity = new Map<string, PublishedNode>();
  for (const region of regions) {
    for (const node of region.nodes) {
      publishedByIdentity.set(nodeIdentityKey(node.node.sourceId, node.node.nodeKey), node);
    }
  }
  const evaluationByCurrentIdentity = new Map<
    string,
    { ranked: boolean; reason: string | null }
  >();
  for (const evaluation of evaluations) {
    if (evaluation.candidate.origin !== 'current_round') continue;
    evaluationByCurrentIdentity.set(
      nodeIdentityKey(
        evaluation.candidate.node.sourceId,
        evaluation.candidate.node.nodeKey,
      ),
      { ranked: evaluation.ranked, reason: evaluation.reason },
    );
  }

  const fallbackCarry: CarryOverReason =
    decision === 'all_unknown'
      ? 'all_unknown'
      : decision === 'interrupted'
        ? 'interrupted'
        : 'pruned_mixed';
  const carryOver = buildCarryOverSummary(regions, reasonByIdentity, fallbackCarry);
  const stats: RoundStats = {
    checkedCount: statsCounts.checkedCount,
    webAccessibleCount: statsCounts.webAccessibleCount,
    webRestrictedCount: statsCounts.webRestrictedCount,
    webUnknownCount: statsCounts.webUnknownCount,
    rankedNodeCount: countRankedNodes(regions),
    regionCount: regions.length,
  };
  const publishedAt: string | null =
    decision === 'published_new' || decision === 'all_rejected' ? now : null;
  const shouldCommitBatch =
    regions.length > 0 || decision === 'all_rejected' || prevBatch !== null;

  // 保留池更新：新通过来源替换为去重前合格记录；沿用来源剔除明确落选项；其余按范围清空或保留。
  const finalPool = buildInitialPoolMaps({
    sources,
    existingPoolBySource,
    oldBySource,
    getListInfo,
    unverifiable,
  });
  for (const [sourceId, map] of finalPool) {
    const evaluation = effectiveById.get(sourceId);
    if (freshPassedSources.has(sourceId) && evaluation !== undefined) {
      const records = new Map<NodeKey, SourceEligibleRecord>();
      for (const probe of evaluation.passedProbes) {
        const candidate = eligibleCandidateFromProbe(probe, 'current_round');
        records.set(probe.nodeKey, {
          sourceId,
          listVersion: evaluation.listVersion,
          nodeKey: probe.nodeKey,
          nodeName: candidate.rawName,
          egressIp: candidate.egressIp,
          regionCode: candidate.regionCode,
          latencyMs: candidate.latencyMs,
          confirmedAt: candidate.confirmedAt,
        });
      }
      finalPool.set(sourceId, records);
      continue;
    }
    if (clearedSources.has(sourceId)) {
      finalPool.set(sourceId, new Map());
      continue;
    }
    const rejected = keepFiltered.get(sourceId);
    if (rejected !== undefined) {
      for (const key of rejected) map.delete(key);
    }
  }
  const poolUpdates = buildPoolUpdates(sources, finalPool, unverifiable);

  // 持久化落选证据：本轮探测记录与旧发布节点的最终去向。
  const outcomesByKey = new Map<string, PublishCandidateOutcomeRecord>();
  const outcomeKey = (sourceId: string, listVersion: number, nodeKey: string): string =>
    `${sourceId}\u0000${listVersion}\u0000${nodeKey}`;
  const probeReasonUpdates: ProbeNonSelectedReasonUpdate[] = [];

  for (const probe of probes) {
    const classification = probeFacts.get(probe)!;
    const fields = probeOutcomeFields(probe);
    const identity = nodeIdentityKey(probe.sourceId, probe.nodeKey);
    let outcome: PublishCandidateOutcomeRecord['outcome'];
    let origin: PublishCandidateOutcomeRecord['origin'] = null;
    let confirmedAt: string | null = fields.confirmedAt;
    if (classification.kind === 'passed') {
      if (decision === 'interrupted') {
        outcome = 'interrupted';
        confirmedAt = null;
      } else {
        const evaluation = evaluationByCurrentIdentity.get(identity);
        if (evaluation !== undefined && evaluation.ranked) {
          outcome = 'published';
          origin = 'current_round';
          confirmedAt = publishedByIdentity.get(identity)?.confirmedAt ?? fields.confirmedAt;
        } else if (evaluation !== undefined) {
          outcome =
            evaluation.reason === 'duplicate_egress'
              ? 'duplicate_egress'
              : fallbackOutcomeFromReason(evaluation.reason);
          confirmedAt = null;
        } else {
          outcome = 'withdrawn';
          confirmedAt = null;
        }
      }
      if (outcome === 'published') {
        probeReasonUpdates.push({
          sourceId: probe.sourceId,
          listVersion: probe.listVersion,
          nodeKey: probe.nodeKey,
          reason: null,
        });
      } else if (outcome === 'duplicate_egress') {
        probeReasonUpdates.push({
          sourceId: probe.sourceId,
          listVersion: probe.listVersion,
          nodeKey: probe.nodeKey,
          reason: 'duplicate_egress',
        });
      }
    } else {
      outcome = classification.outcome;
      if (classification.nonSelectedReason !== undefined) {
        probeReasonUpdates.push({
          sourceId: probe.sourceId,
          listVersion: probe.listVersion,
          nodeKey: probe.nodeKey,
          reason: classification.nonSelectedReason,
        });
      }
    }
    outcomesByKey.set(
      outcomeKey(probe.sourceId, probe.listVersion, probe.nodeKey),
      buildCandidateOutcome({
        taskId: task.id,
        sourceId: probe.sourceId,
        listVersion: probe.listVersion,
        nodeKey: probe.nodeKey,
        nodeName: probe.nodeName,
        outcome,
        egressIp: fields.egressIp,
        regionCode: fields.regionCode,
        latencyMs: fields.latencyMs,
        confirmedAt,
        origin,
        recordedAt: now,
      }),
    );
  }

  if (prevBatch !== null) {
    const prevSeen = new Set<string>();
    for (const region of prevBatch.regions) {
      for (const published of region.nodes) {
        const sourceId = published.node.sourceId;
        const nodeKey = published.node.nodeKey;
        const identity = nodeIdentityKey(sourceId, nodeKey);
        if (prevSeen.has(identity)) continue;
        prevSeen.add(identity);
        if (probeIdentitySet.has(identity)) continue;
        const key = outcomeKey(sourceId, published.node.listVersion, nodeKey);
        if (outcomesByKey.has(key)) continue;
        const publishedNode = publishedByIdentity.get(identity);
        const oldRawName =
          oldBySource.get(sourceId)?.find((item) => item.nodeKey === nodeKey)?.rawName ??
          published.name;
        if (publishedNode !== undefined && publishedNode.origin === 'carried_over') {
          outcomesByKey.set(
            key,
            buildCandidateOutcome({
              taskId: task.id,
              sourceId,
              listVersion: publishedNode.node.listVersion,
              nodeKey,
              nodeName: oldRawName,
              outcome: 'carried_over',
              egressIp: publishedNode.egressIp,
              regionCode: publishedNode.regionCode,
              latencyMs: publishedNode.latencyMs,
              confirmedAt: publishedNode.confirmedAt,
              origin: 'carried_over',
              recordedAt: now,
            }),
          );
        } else if (publishedNode === undefined && !unverifiable.has(sourceId)) {
          outcomesByKey.set(
            key,
            buildCandidateOutcome({
              taskId: task.id,
              sourceId,
              listVersion: published.node.listVersion,
              nodeKey,
              nodeName: oldRawName,
              outcome: 'withdrawn',
              egressIp: published.egressIp,
              regionCode: published.regionCode,
              latencyMs: published.latencyMs,
              confirmedAt: null,
              origin: null,
              recordedAt: now,
            }),
          );
        }
      }
    }
  }
  const candidateOutcomes = [...outcomesByKey.values()].sort((a, b) => {
    if (a.sourceId !== b.sourceId) return a.sourceId < b.sourceId ? -1 : 1;
    if (a.listVersion !== b.listVersion) return a.listVersion - b.listVersion;
    return a.nodeKey < b.nodeKey ? -1 : a.nodeKey > b.nodeKey ? 1 : 0;
  });

  const newIdentities = new Set<string>();
  for (const region of regions) {
    for (const node of region.nodes) {
      newIdentities.add(nodeIdentityKey(node.node.sourceId, node.node.nodeKey));
    }
  }
  const withdrawn = new Set<SourceId>();
  if (prevBatch !== null) {
    for (const region of prevBatch.regions) {
      for (const node of region.nodes) {
        const identity = nodeIdentityKey(node.node.sourceId, node.node.nodeKey);
        if (!newIdentities.has(identity)) withdrawn.add(node.node.sourceId);
      }
    }
  }

  const batch: PublishBatch | null = shouldCommitBatch
    ? {
        id: input.batchId,
        taskId: task.id,
        scope: task.scope,
        decision,
        generatedAt: now,
        publishedAt,
        stats,
        regions,
        carryOver,
      }
    : null;

  return {
    expectedGeneration: distribution.generation,
    decision,
    batch,
    shouldCommitBatch,
    regions,
    stats,
    poolUpdates,
    candidateOutcomes,
    probeReasonUpdates,
    withdrawnSourceIds: uniqueSorted(withdrawn) as SourceId[],
    unverifiableSourceIds: uniqueSorted(unverifiable) as SourceId[],
  };
}

function fallbackOutcomeFromReason(reason: string | null): PublishCandidateOutcomeRecord['outcome'] {
  if (reason === 'web_restricted') return 'web_restricted';
  if (reason === 'web_unknown') return 'web_unknown';
  if (reason === 'protocol_incompatible') return 'protocol_incompatible';
  if (reason === 'egress_unverifiable') return 'egress_unverifiable';
  if (reason === 'egress_changed') return 'egress_changed';
  if (reason === 'region_unknown') return 'region_unknown';
  if (reason === 'latency_failed') return 'latency_failed';
  if (reason === 'latency_over_threshold') return 'latency_over_threshold';
  return 'duplicate_egress';
}

function computeSourceChangePlan(input: {
  storage: ProxyHubStorage;
  context: SourceTransactionContext;
  now: string;
  batchId: string;
}): SourceChangePlan {
  const { storage, context, now } = input;
  const distribution = storage.publishing.getDistribution();
  const prevBatch = distribution.status.activeBatch;
  const { sources, getListInfo } = buildSourceStatusMaps(storage);
  const unverifiable = new Set<SourceId>();

  const existingPoolBySource = new Map<SourceId, Map<NodeKey, SourceEligibleRecord>>();
  for (const record of storage.publishRecords.listSourceEligibleRecords()) {
    let map = existingPoolBySource.get(record.sourceId);
    if (!map) {
      map = new Map();
      existingPoolBySource.set(record.sourceId, map);
    }
    map.set(record.nodeKey, record);
  }

  const oldBySource = buildOldPublishedNodes(
    prevBatch,
    sources,
    existingPoolBySource,
    getListInfo,
    unverifiable,
  );

  const withdrawal = context.versionChange.withdrawal;
  const operation = context.result.operation;
  const reenabled =
    withdrawal?.reason === 'source_reenabled' || operation === 'enable';
  const forcedClear = new Set<SourceId>();
  if (
    context.source === null ||
    context.source.enabled === false ||
    reenabled ||
    operation === 'delete' ||
    operation === 'disable'
  ) {
    forcedClear.add(context.result.sourceId);
  }

  const finalPool = buildInitialPoolMaps({
    sources,
    existingPoolBySource,
    oldBySource,
    getListInfo,
    unverifiable,
    skipSeedSources: forcedClear,
  });
  for (const sourceId of forcedClear) {
    if (finalPool.has(sourceId)) finalPool.set(sourceId, new Map());
  }
  // 变更来源若仍启用且清单可读，保留池已按当前清单与版本过滤；未变来源同样核对当前清单成员。
  const poolUpdates = buildPoolUpdates(sources, finalPool, unverifiable);

  const candidates: EligibleCandidateRecord[] = [];
  for (const sourceId of [...sources.keys()].sort()) {
    if (unverifiable.has(sourceId)) continue;
    const source = sources.get(sourceId);
    const map = finalPool.get(sourceId);
    if (!source || !source.enabled || !map) continue;
    for (const record of map.values()) {
      candidates.push({
        node: {
          sourceId: record.sourceId,
          nodeKey: record.nodeKey,
          listVersion: source.listVersion,
        },
        rawName: record.nodeName,
        egressIp: record.egressIp,
        regionCode: record.regionCode,
        latencyMs: record.latencyMs,
        confirmedAt: record.confirmedAt,
        origin: 'carried_over',
        carryReason: 'pruned_mixed',
      });
    }
  }
  const { regions } = rankCandidates(candidates);

  if (prevBatch === null) {
    return {
      expectedGeneration: distribution.generation,
      decision: null,
      batch: null,
      shouldCommitBatch: false,
      poolUpdates,
      unverifiableSourceIds: uniqueSorted(unverifiable) as SourceId[],
    };
  }

  const changed = regionsSignature(prevBatch.regions) !== regionsSignature(regions);
  if (!changed) {
    return {
      expectedGeneration: distribution.generation,
      decision: null,
      batch: null,
      shouldCommitBatch: false,
      poolUpdates,
      unverifiableSourceIds: uniqueSorted(unverifiable) as SourceId[],
    };
  }

  const decision: PublishBatchDecision = regions.length === 0 ? 'all_rejected' : 'pruned_and_carried';
  const stats: RoundStats = {
    checkedCount: 0,
    webAccessibleCount: 0,
    webRestrictedCount: 0,
    webUnknownCount: 0,
    rankedNodeCount: countRankedNodes(regions),
    regionCount: regions.length,
  };
  const carryOver = buildCarryOverSummary(regions, new Map(), 'pruned_mixed');
  const batch: PublishBatch = {
    id: input.batchId,
    taskId: prevBatch.taskId,
    scope: { kind: 'sources', sourceIds: [context.result.sourceId] },
    decision,
    generatedAt: now,
    publishedAt: decision === 'all_rejected' ? now : null,
    stats,
    regions,
    carryOver,
  };
  return {
    expectedGeneration: distribution.generation,
    decision,
    batch,
    shouldCommitBatch: true,
    poolUpdates,
    unverifiableSourceIds: uniqueSorted(unverifiable) as SourceId[],
  };
}

function computeStartupVerification(input: {
  storage: ProxyHubStorage;
  now: string;
  batchId: string;
}): {
  expectedGeneration: number;
  batch: PublishBatch | null;
  shouldCommitBatch: boolean;
  poolUpdates: Array<{ sourceId: SourceId; records: SourceEligibleRecord[] }>;
  unverifiableSourceIds: SourceId[];
  withdrawnSourceIds: SourceId[];
} {
  const { storage, now } = input;
  const distribution = storage.publishing.getDistribution();
  const prevBatch = distribution.status.activeBatch;
  const { sources, getListInfo } = buildSourceStatusMaps(storage);
  const unverifiable = new Set<SourceId>();
  const existingPoolBySource = new Map<SourceId, Map<NodeKey, SourceEligibleRecord>>();
  for (const record of storage.publishRecords.listSourceEligibleRecords()) {
    let map = existingPoolBySource.get(record.sourceId);
    if (!map) {
      map = new Map();
      existingPoolBySource.set(record.sourceId, map);
    }
    map.set(record.nodeKey, record);
  }
  if (prevBatch === null) {
    return {
      expectedGeneration: distribution.generation,
      batch: null,
      shouldCommitBatch: false,
      poolUpdates: [],
      unverifiableSourceIds: [],
      withdrawnSourceIds: [],
    };
  }
  const oldBySource = buildOldPublishedNodes(
    prevBatch,
    sources,
    existingPoolBySource,
    getListInfo,
    unverifiable,
  );
  const finalPool = buildInitialPoolMaps({
    sources,
    existingPoolBySource,
    oldBySource,
    getListInfo,
    unverifiable,
  });
  const poolUpdates = buildPoolUpdates(sources, finalPool, unverifiable);
  const candidates: EligibleCandidateRecord[] = [];
  for (const sourceId of [...sources.keys()].sort()) {
    if (unverifiable.has(sourceId)) continue;
    const source = sources.get(sourceId);
    const map = finalPool.get(sourceId);
    if (!source || !source.enabled || !map) continue;
    for (const record of map.values()) {
      candidates.push({
        node: {
          sourceId: record.sourceId,
          nodeKey: record.nodeKey,
          listVersion: source.listVersion,
        },
        rawName: record.nodeName,
        egressIp: record.egressIp,
        regionCode: record.regionCode,
        latencyMs: record.latencyMs,
        confirmedAt: record.confirmedAt,
        origin: 'carried_over',
        carryReason: 'pruned_mixed',
      });
    }
  }
  const { regions } = rankCandidates(candidates);
  const changed = regionsSignature(prevBatch.regions) !== regionsSignature(regions);
  const withdrawn = new Set<SourceId>();
  if (changed) {
    const newIdentities = new Set<string>();
    for (const region of regions) {
      for (const node of region.nodes) {
        newIdentities.add(nodeIdentityKey(node.node.sourceId, node.node.nodeKey));
      }
    }
    for (const region of prevBatch.regions) {
      for (const node of region.nodes) {
        const identity = nodeIdentityKey(node.node.sourceId, node.node.nodeKey);
        if (!newIdentities.has(identity)) withdrawn.add(node.node.sourceId);
      }
    }
  }
  if (!changed) {
    return {
      expectedGeneration: distribution.generation,
      batch: null,
      shouldCommitBatch: false,
      poolUpdates,
      unverifiableSourceIds: uniqueSorted(unverifiable) as SourceId[],
      withdrawnSourceIds: [],
    };
  }
  const stats: RoundStats = {
    checkedCount: 0,
    webAccessibleCount: 0,
    webRestrictedCount: 0,
    webUnknownCount: 0,
    rankedNodeCount: countRankedNodes(regions),
    regionCount: regions.length,
  };
  const carryOver = buildCarryOverSummary(regions, new Map(), 'pruned_mixed');
  const changedScopeIds = uniqueSorted(withdrawn);
  const scope: PublishBatch['scope'] =
    changedScopeIds.length > 0
      ? { kind: 'sources', sourceIds: changedScopeIds as SourceId[] }
      : prevBatch.scope;
  const batch: PublishBatch = {
    id: input.batchId,
    taskId: prevBatch.taskId,
    scope,
    decision: 'pruned_and_carried',
    generatedAt: now,
    publishedAt: null,
    stats,
    regions,
    carryOver,
  };
  return {
    expectedGeneration: distribution.generation,
    batch,
    shouldCommitBatch: true,
    poolUpdates,
    unverifiableSourceIds: uniqueSorted(unverifiable) as SourceId[],
    withdrawnSourceIds: changedScopeIds as SourceId[],
  };
}

/**
 * 发布与回退服务：
 * - publishTaskResult：任务结束后按决策表计算并原子提交发布批次、更新保留池与落选记录、同步撤销失去资格的单节点链接；
 * - handleSourceChange / createSourceTransactionHook：来源变更同一短事务内撤下失效项、重选去重胜者并撤销链接；
 * - reconcileStartup：启动时核对未完成任务与当前分发状态，无法核实撤下时暂停受影响来源。
 */
export class PublishingService {
  private readonly storage: ProxyHubStorage;
  private readonly clock: () => string | Date;
  private readonly generateId: () => string;

  constructor(options: PublishingServiceOptions) {
    if (!options || !options.storage) throw new TypeError('发布服务需要存储实例');
    this.storage = options.storage;
    this.clock = options.now ?? (() => new Date());
    this.generateId = options.generateId ?? randomUUID;
  }

  private nowIso(override?: string | Date): string {
    if (override !== undefined) return normalizeClockValue(override, '处理时间');
    const value = this.clock();
    return normalizeClockValue(value, '时钟时间');
  }

  /**
   * 处理一个已完成任务的发布结果。幂等：同一任务已有处理记录时直接返回既有结果。
   * 写入失败或链接撤销失败时保留原发布时间，并尝试暂停受影响来源的分发后抛出错误。
   */
  publishTaskResult(taskId: TaskId, options: PublishTaskOptions = {}): TaskPublishOutcome {
    const task = this.storage.tasks.getTask(taskId);
    if (!task) throw new StorageError('NOT_FOUND', '任务不存在');
    if (task.status !== 'completed' || task.endReason === null) {
      throw new StorageError('STATE_CONFLICT', '任务尚未结束，不能发布结果');
    }
    const existing = this.storage.publishRecords.getTaskPublishCompletion(taskId);
    if (existing !== null) return this.outcomeFromCompletion(taskId, existing);

    const now = this.nowIso(options.now);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const batchId = this.generateId();
      const probes = this.storage.tasks.getProbeRecords(taskId);
      const plan = this.storage.read(() =>
        computeTaskPlan({ storage: this.storage, task, probes, now, batchId }),
      );
      try {
        const result = this.storage.transaction((tx) => {
          const completion = tx.publishRecords.getTaskPublishCompletion(taskId);
          if (completion !== null) {
            return { already: true as const, completion };
          }
          const current = tx.publishing.getDistribution();
          if (current.generation !== plan.expectedGeneration) {
            throw new StorageError('VERSION_CONFLICT', '分发状态已变化，拒绝旧任务写入');
          }
          for (const update of plan.poolUpdates) {
            tx.publishRecords.replaceSourceEligibleRecords(update.sourceId, update.records, now);
          }
          tx.publishRecords.replaceTaskCandidateOutcomes(taskId, plan.candidateOutcomes);
          tx.publishRecords.updateProbeNonSelectedReasons(taskId, plan.probeReasonUpdates);

          let revokedLinkIds: string[] = [];
          if (plan.shouldCommitBatch && plan.batch !== null) {
            const committed = tx.publishing.commitPublishBatch({
              expectedGeneration: plan.expectedGeneration,
              batch: plan.batch,
              updatedAt: now,
            });
            revokedLinkIds = reconcileLinksAfterCommit(
              tx,
              committed.batch,
              plan.unverifiableSourceIds,
              now,
            );
          }
          if (plan.unverifiableSourceIds.length > 0) {
            applySuspension(
              tx,
              { kind: 'sources', sourceIds: plan.unverifiableSourceIds },
              'revocation_unverified',
              '无法核实来源清单，已暂停受影响来源的分发。',
              now,
            );
          }
          tx.publishRecords.recordTaskPublishCompletion({
            taskId,
            batchId: plan.shouldCommitBatch ? batchId : null,
            decision: plan.decision,
            processedAt: now,
          });
          const final = tx.publishing.getDistribution();
          return {
            already: false as const,
            outcome: {
              taskId,
              alreadyProcessed: false,
              decision: plan.decision,
              batch: plan.batch,
              committed: plan.shouldCommitBatch,
              generation: final.generation,
              status: final.status,
              revokedLinkIds,
              suspended: final.status.suspension,
            } satisfies TaskPublishOutcome,
          };
        });
        if (result.already) return this.outcomeFromCompletion(taskId, result.completion);
        return result.outcome;
      } catch (error) {
        if (
          error instanceof StorageError &&
          error.code === 'VERSION_CONFLICT' &&
          attempt === 0
        ) {
          continue;
        }
        if (plan.withdrawnSourceIds.length > 0) {
          try {
            this.suspendSources(
              plan.withdrawnSourceIds,
              'revocation_unverified',
              '发布写入或撤销失败，无法确认失效项已撤下，已暂停受影响来源的分发。',
              now,
            );
          } catch {
            // 存储写入失败时暂停记录也可能失败；重启核对会再次尝试并暂停。
          }
        }
        throw error;
      }
    }
    throw new StorageError('VERSION_CONFLICT', '分发状态持续变化，无法提交发布结果');
  }

  /** 在调用方写事务内处理来源变更（含清单替换、停用、启用、删除）。 */
  handleSourceChange(tx: ProxyHubStorage, context: SourceTransactionContext): void {
    if (!tx.isInTransaction()) {
      throw new StorageError(
        'STATE_CONFLICT',
        '来源资格变更事务必须在 storage.transaction 的写事务内执行',
      );
    }
    const currentSource = tx.sources.getSource(context.result.sourceId);
    if (context.source === null) {
      if (currentSource !== null) {
        throw new StorageError('VERSION_CONFLICT', '来源清单版本与变更事务不一致');
      }
    } else if (
      currentSource === null ||
      currentSource.listVersion !== context.source.listVersion ||
      currentSource.enabled !== context.source.enabled ||
      (context.versionChange.nextListVersion !== null &&
        context.versionChange.nextListVersion !== currentSource.listVersion)
    ) {
      throw new StorageError('VERSION_CONFLICT', '来源清单版本与变更事务不一致');
    }
    const now = this.nowIso();
    const batchId = this.generateId();
    const plan = computeSourceChangePlan({ storage: tx, context, now, batchId });
    for (const update of plan.poolUpdates) {
      tx.publishRecords.replaceSourceEligibleRecords(update.sourceId, update.records, now);
    }
    if (plan.shouldCommitBatch && plan.batch !== null) {
      const committed = tx.publishing.commitPublishBatch({
        expectedGeneration: plan.expectedGeneration,
        batch: plan.batch,
        updatedAt: now,
      });
      reconcileLinksAfterCommit(tx, committed.batch, plan.unverifiableSourceIds, now);
    }
    if (plan.unverifiableSourceIds.length > 0) {
      applySuspension(
        tx,
        { kind: 'sources', sourceIds: plan.unverifiableSourceIds },
        'revocation_unverified',
        '无法核实来源清单，已暂停受影响来源的分发。',
        now,
      );
    }
  }

  /** 启动核对：清理未引用孤儿清单文件、中断遗留任务、补处理未发布任务、核对活动批次与清单，无法核实时暂停受影响来源。 */
  reconcileStartup(options: PublishTaskOptions = {}): StartupReconcileResult {
    const now = this.nowIso(options.now);
    const processedTaskIds: TaskId[] = [];
    const failedTaskIds: TaskId[] = [];
    const failures: unknown[] = [];
    let removedOrphanListFiles: string[] = [];
    try {
      removedOrphanListFiles = this.storage.sources.pruneOrphanListFiles();
    } catch {
      // 孤儿清单清理为尽力而为，不影响启动核对。
    }

    for (const task of this.storage.tasks.listUnfinishedTasks()) {
      if (task.status !== 'running') continue;
      try {
        this.storage.tasks.finishTask({
          taskId: task.id,
          finishedAt: now,
          endReason: 'engine_exit',
          updatedAt: now,
        });
        this.publishTaskResult(task.id, { now });
        processedTaskIds.push(task.id);
      } catch (error) {
        failedTaskIds.push(task.id);
        failures.push(error);
      }
    }

    const completions = new Set(
      this.storage.publishRecords.listTaskPublishCompletions().map((item) => item.taskId),
    );
    const pendingCompleted = this.storage.tasks
      .listTasks()
      .filter(
        (task) =>
          task.status === 'completed' &&
          !completions.has(task.id) &&
          !failedTaskIds.includes(task.id),
      )
      .sort((a, b) => {
        const timeA = a.finishedAt ?? a.requestedAt;
        const timeB = b.finishedAt ?? b.requestedAt;
        if (timeA !== timeB) return timeA < timeB ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    for (const task of pendingCompleted) {
      try {
        this.publishTaskResult(task.id, { now });
        processedTaskIds.push(task.id);
      } catch (error) {
        failedTaskIds.push(task.id);
        failures.push(error);
      }
    }

    let unverifiableSourceIds: SourceId[] = [];
    try {
      unverifiableSourceIds = this.reconcileActiveDistribution(now);
    } catch (error) {
      failures.push(error);
      unverifiableSourceIds = this.sourceIdsInActiveBatch();
    }

    if (unverifiableSourceIds.length > 0) {
      try {
        this.suspendSources(
          unverifiableSourceIds,
          'revocation_unverified',
          '无法核实来源清单，已暂停受影响来源的分发。',
          now,
        );
      } catch (error) {
        failures.push(error);
      }
    } else if (failures.length === 0) {
      try {
        this.clearSuspension('revocation_unverified', now);
      } catch (error) {
        failures.push(error);
      }
    }

    this.clearStaleRunningTask(now);
    const final = this.storage.publishing.getDistribution();
    return {
      processedTaskIds,
      failedTaskIds,
      verified: failures.length === 0 && unverifiableSourceIds.length === 0,
      unverifiableSourceIds,
      suspended: final.status.suspension,
      removedOrphanListFiles,
    };
  }

  /** 构建可直接传给 SourceService 的事务钩子。 */
  createSourceTransactionHook(): SourceTransactionHook {
    return (tx, context) => {
      this.handleSourceChange(tx, context);
    };
  }

  private outcomeFromCompletion(
    taskId: TaskId,
    completion: { batchId: string | null; decision: PublishBatchDecision | null },
  ): TaskPublishOutcome {
    const snapshot = this.storage.publishing.getDistribution();
    const batch =
      completion.batchId === null ? null : this.storage.publishing.getPublishBatch(completion.batchId);
    return {
      taskId,
      alreadyProcessed: true,
      decision: completion.decision,
      batch,
      committed: false,
      generation: snapshot.generation,
      status: snapshot.status,
      revokedLinkIds: [],
      suspended: snapshot.status.suspension,
    };
  }

  private suspendSources(
    sourceIds: readonly SourceId[],
    reason: SuspensionInfo['reason'],
    message: string,
    since: string,
  ): void {
    if (sourceIds.length === 0) return;
    const scope: SuspensionScope = { kind: 'sources', sourceIds: uniqueSorted(sourceIds) as SourceId[] };
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        this.storage.transaction((tx) => {
          applySuspension(tx, scope, reason, message, since);
        });
        return;
      } catch (error) {
        if (error instanceof StorageError && error.code === 'VERSION_CONFLICT') continue;
        throw error;
      }
    }
  }

  private clearSuspension(reason: SuspensionInfo['reason'], now: string): void {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = this.storage.publishing.getDistribution();
      const suspension = current.status.suspension;
      if (suspension === null || suspension.reason !== reason) return;
      try {
        this.storage.transaction((tx) => {
          const fresh = tx.publishing.getDistribution();
          if (fresh.status.suspension === null || fresh.status.suspension.reason !== reason) {
            return;
          }
          tx.publishing.updateSuspension({
            expectedGeneration: fresh.generation,
            suspension: null,
            updatedAt: now,
          });
        });
        return;
      } catch (error) {
        if (error instanceof StorageError && error.code === 'VERSION_CONFLICT') continue;
        throw error;
      }
    }
  }

  private clearStaleRunningTask(now: string): void {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const snapshot = this.storage.publishing.getDistribution();
      const runningTaskId = snapshot.status.runningTaskId;
      if (runningTaskId === null) return;
      if (this.storage.tasks.getTask(runningTaskId)?.status === 'running') return;
      try {
        this.storage.publishing.setRunningTask({
          taskId: null,
          expectedGeneration: snapshot.generation,
          updatedAt: now,
        });
        return;
      } catch (error) {
        if (error instanceof StorageError && error.code === 'VERSION_CONFLICT') continue;
        throw error;
      }
    }
  }

  private sourceIdsInActiveBatch(): SourceId[] {
    const batch = this.storage.publishing.getDistribution().status.activeBatch;
    if (batch === null) return [];
    const ids = new Set<SourceId>();
    for (const region of batch.regions) {
      for (const node of region.nodes) ids.add(node.node.sourceId);
    }
    return uniqueSorted(ids) as SourceId[];
  }

  private reconcileActiveDistribution(now: string): SourceId[] {
    const batchId = this.generateId();
    const plan = this.storage.read(() =>
      computeStartupVerification({ storage: this.storage, now, batchId }),
    );
    try {
      this.storage.transaction((tx) => {
        const current = tx.publishing.getDistribution();
        if (current.generation !== plan.expectedGeneration) {
          throw new StorageError('VERSION_CONFLICT', '分发状态已变化，拒绝旧任务写入');
        }
        for (const update of plan.poolUpdates) {
          tx.publishRecords.replaceSourceEligibleRecords(update.sourceId, update.records, now);
        }
        if (plan.shouldCommitBatch && plan.batch !== null) {
          const committed = tx.publishing.commitPublishBatch({
            expectedGeneration: plan.expectedGeneration,
            batch: plan.batch,
            updatedAt: now,
          });
          reconcileLinksAfterCommit(tx, committed.batch, plan.unverifiableSourceIds, now);
        }
      });
    } catch (error) {
      if (plan.withdrawnSourceIds.length > 0) {
        try {
          this.suspendSources(
            plan.withdrawnSourceIds,
            'revocation_unverified',
            '发布写入或撤销失败，无法确认失效项已撤下，已暂停受影响来源的分发。',
            now,
          );
        } catch {
          // 暂停记录失败时保留原错误，待下次启动核对。
        }
      }
      throw error;
    }
    return plan.unverifiableSourceIds;
  }
}

export { applySuspension, mergeSuspension };

/** 创建可直接传给 `SourceService` 事务钩子的发布联动函数。 */
export function createSourceTransactionHook(publishing: PublishingService): SourceTransactionHook {
  return (tx, context) => {
    publishing.handleSourceChange(tx, context);
  };
}
