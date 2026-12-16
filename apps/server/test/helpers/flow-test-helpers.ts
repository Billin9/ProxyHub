import type {
  DetectionTask,
  EgressObservation,
  LatencyObservation,
  NodeAssessment,
  NonSelectedReason,
  RankingEligibility,
  WebVerdict,
} from '@proxyhub/contracts';
import type { ProxyHubStorage, RawNode } from '../../src/storage/index.ts';
import type {
  TaskExecutionResult,
  TaskExecutor,
  TaskExecutorContext,
} from '../../src/scheduling/index.ts';
import {
  parseSubscriptionText,
  subscriptionError,
  type ParsedSubscription,
  type SubscriptionError,
} from '../../src/subscription/index.ts';
import type { SubscriptionFetcher } from '../../src/sources/index.ts';

export function parseYamlSubscription(yaml: string): ParsedSubscription {
  const result = parseSubscriptionText(yaml);
  if (!result.ok) throw new Error(`测试订阅解析失败：${result.error.message}`);
  return result.value;
}

export interface FetchStub {
  fetcher: SubscriptionFetcher;
  counts: Map<string, number>;
  responses: Map<string, string | SubscriptionError>;
  resetCounts(): void;
  totalCount(): number;
}

export function createFetchStub(initial: Record<string, string | SubscriptionError>): FetchStub {
  const responses = new Map<string, string | SubscriptionError>(Object.entries(initial));
  const counts = new Map<string, number>();
  const fetcher: SubscriptionFetcher = async (url) => {
    counts.set(url, (counts.get(url) ?? 0) + 1);
    const value = responses.get(url);
    if (value === undefined) {
      return {
        ok: false,
        error: subscriptionError('network_error'),
      };
    }
    if (typeof value !== 'string') {
      return { ok: false, error: value };
    }
    const parsed = parseSubscriptionText(value);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    return { ok: true, value: parsed.value };
  };
  return {
    fetcher,
    counts,
    responses,
    resetCounts() {
      counts.clear();
    },
    totalCount() {
      let total = 0;
      for (const count of counts.values()) total += count;
      return total;
    },
  };
}

export type NodeBehavior =
  | {
      kind: 'accessible';
      egressIp: string;
      regionCode: string | null;
      latencyMs: number;
      beforeIp?: string;
      afterIp?: string;
    }
  | {
      kind: 'restricted';
      egressIp: string;
      regionCode: string | null;
      reason?: 'region_unsupported' | 'service_unavailable';
      latencyMs?: number;
    }
  | {
      kind: 'unknown';
      egressIp: string;
      regionCode: string | null;
      reason?: 'timeout' | 'captcha' | 'login_intercept' | 'page' | 'load_failed';
    }
  | { kind: 'egress_changed'; beforeIp: string; afterIp: string; regionCode: string; latencyMs: number }
  | { kind: 'region_unknown'; egressIp: string; latencyMs: number }
  | { kind: 'latency_failed'; egressIp: string; regionCode: string }
  | { kind: 'egress_unverifiable' }
  | { kind: 'conversion_error' }
  | { kind: 'protocol_incompatible' };

export interface ControlledExecutorStats {
  runs: Array<{
    taskId: string;
    scope: DetectionTask['scope'];
    sourceIds: string[];
    nodes: string[];
  }>;
}

export interface ControlledExecutorHandle {
  executor: TaskExecutor;
  stats: ControlledExecutorStats;
  setBehavior(name: string, behavior: NodeBehavior | null): void;
}

/**
 * 测试用受控执行器：按节点名称映射生成网页/出口/延迟观测并写入存储，
 * 不访问网络、不启动 Mihomo 或 Chromium。
 */
export function createControlledExecutor(
  storage: ProxyHubStorage,
  initialBehaviors: Record<string, NodeBehavior> = {},
): ControlledExecutorHandle {
  const behaviors = new Map<string, NodeBehavior>(Object.entries(initialBehaviors));
  const stats: ControlledExecutorStats = { runs: [] };
  const executor: TaskExecutor = {
    async run(context: TaskExecutorContext): Promise<TaskExecutionResult> {
      const task = context.task;
      const nodeNames: string[] = [];
      for (const snapshot of task.sourceSnapshots) {
        if (!snapshot.enabled || snapshot.listVersion < 1) continue;
        let list;
        try {
          list = storage.sources.getSourceListVersion(snapshot.sourceId, snapshot.listVersion);
        } catch {
          continue;
        }
        const records: Array<{
          assessment: NodeAssessment;
          observedAt: string;
          nonSelectedReason: NonSelectedReason | null;
        }> = [];
        list.nodes.forEach((raw: RawNode, index: number) => {
          nodeNames.push(raw.name);
          const behavior: NodeBehavior =
            behaviors.get(raw.name) ?? {
              kind: 'accessible',
              egressIp: `203.0.113.${20 + index}`,
              regionCode: 'jp',
              latencyMs: 50 + index,
            };
          const observedAt = new Date().toISOString();
          const node = {
            sourceId: snapshot.sourceId,
            nodeKey: raw.nodeKey,
            listVersion: snapshot.listVersion,
          };
          const base = { node, nodeName: raw.name };
          if (behavior.kind === 'protocol_incompatible') {
            records.push({
              assessment: {
                ...base,
                web: null,
                egress: { state: 'not_observed' },
                latency: { state: 'not_observed' },
                eligibility: { state: 'ineligible', reason: 'protocol_incompatible' },
              },
              observedAt,
              nonSelectedReason: 'protocol_incompatible',
            });
            return;
          }
          if (behavior.kind === 'conversion_error') {
            records.push({
              assessment: {
                ...base,
                web: null,
                egress: { state: 'not_observed' },
                latency: { state: 'not_observed' },
                eligibility: { state: 'unconfirmed', reason: 'conversion_error' },
              },
              observedAt,
              nonSelectedReason: 'web_unknown',
            });
            return;
          }
          if (behavior.kind === 'egress_unverifiable') {
            const web: WebVerdict = { kind: 'accessible', reason: null, observedAt };
            records.push({
              assessment: {
                ...base,
                web,
                egress: { state: 'unverifiable' },
                latency: { state: 'failed' },
                eligibility: { state: 'unconfirmed', reason: 'egress_unverifiable' },
              },
              observedAt,
              nonSelectedReason: 'egress_unverifiable',
            });
            return;
          }
          if (behavior.kind === 'restricted' || behavior.kind === 'unknown') {
            const web: WebVerdict =
              behavior.kind === 'restricted'
                ? {
                    kind: 'restricted',
                    reason: behavior.reason ?? 'region_unsupported',
                    observedAt,
                  }
                : {
                    kind: 'unknown',
                    reason:
                      behavior.reason === 'page' || behavior.reason === undefined
                        ? 'unrecognized_question_ui'
                        : behavior.reason,
                    observedAt,
                  };
            const egress: EgressObservation = {
              state: 'observed',
              beforeIp: behavior.egressIp,
              afterIp: behavior.egressIp,
              regionCode: behavior.regionCode,
            };
            const latency: LatencyObservation =
              'latencyMs' in behavior && behavior.latencyMs !== undefined
                ? { state: 'measured', ms: behavior.latencyMs }
                : { state: 'failed' };
            const eligibility: RankingEligibility = {
              state: 'unconfirmed',
              reason: 'egress_unverifiable',
            };
            records.push({
              assessment: { ...base, web, egress, latency, eligibility },
              observedAt,
              nonSelectedReason: behavior.kind === 'restricted' ? 'web_restricted' : 'web_unknown',
            });
            return;
          }
          if (behavior.kind === 'egress_changed') {
            const web: WebVerdict = { kind: 'accessible', reason: null, observedAt };
            records.push({
              assessment: {
                ...base,
                web,
                egress: {
                  state: 'observed',
                  beforeIp: behavior.beforeIp,
                  afterIp: behavior.afterIp,
                  regionCode: behavior.regionCode,
                },
                latency: { state: 'measured', ms: behavior.latencyMs },
                eligibility: { state: 'unconfirmed', reason: 'egress_changed' },
              },
              observedAt,
              nonSelectedReason: 'egress_changed',
            });
            return;
          }
          if (behavior.kind === 'region_unknown') {
            const web: WebVerdict = { kind: 'accessible', reason: null, observedAt };
            records.push({
              assessment: {
                ...base,
                web,
                egress: {
                  state: 'observed',
                  beforeIp: behavior.egressIp,
                  afterIp: behavior.egressIp,
                  regionCode: null,
                },
                latency: { state: 'measured', ms: behavior.latencyMs },
                eligibility: { state: 'unconfirmed', reason: 'region_unknown' },
              },
              observedAt,
              nonSelectedReason: 'region_unknown',
            });
            return;
          }
          if (behavior.kind === 'latency_failed') {
            const web: WebVerdict = { kind: 'accessible', reason: null, observedAt };
            records.push({
              assessment: {
                ...base,
                web,
                egress: {
                  state: 'observed',
                  beforeIp: behavior.egressIp,
                  afterIp: behavior.egressIp,
                  regionCode: behavior.regionCode,
                },
                latency: { state: 'failed' },
                eligibility: { state: 'unconfirmed', reason: 'latency_failed' },
              },
              observedAt,
              nonSelectedReason: 'latency_failed',
            });
            return;
          }
          const web: WebVerdict = { kind: 'accessible', reason: null, observedAt };
          const beforeIp = behavior.beforeIp ?? behavior.egressIp;
          const afterIp = behavior.afterIp ?? behavior.egressIp;
          const regionCode = behavior.regionCode;
          records.push({
            assessment: {
              ...base,
              web,
              egress: { state: 'observed', beforeIp, afterIp, regionCode },
              latency: { state: 'measured', ms: behavior.latencyMs },
              eligibility:
                regionCode === null
                  ? { state: 'unconfirmed', reason: 'region_unknown' }
                  : { state: 'eligible' },
            },
            observedAt,
            nonSelectedReason: regionCode === null ? 'region_unknown' : null,
          });
        });
        context.recordProbeResults({
          sourceId: snapshot.sourceId,
          listVersion: snapshot.listVersion,
          records,
        });
      }
      stats.runs.push({
        taskId: task.id,
        scope: task.scope,
        sourceIds: task.sourceSnapshots.map((item) => item.sourceId),
        nodes: nodeNames,
      });
      return { endReason: 'normal' };
    },
  };
  return {
    executor,
    stats,
    setBehavior(name, behavior) {
      if (behavior === null) behaviors.delete(name);
      else behaviors.set(name, behavior);
    },
  };
}
