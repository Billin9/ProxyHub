import {
  SOURCE_FETCH_STATE_LABELS,
  TASK_END_REASON_LABELS,
  type ApiSourceActionResult,
  type ApiSourceImpactPreview,
  type ApiSourceItem,
  type ApiSourceUpdateOutcome,
  type ApiSourceUpdateTask,
  type SourceId,
} from '@proxyhub/contracts';
import type {
  ProxyHubStorage,
  SourceRecord,
  TaskRequestRecord,
} from '../storage/index.ts';
import type {
  ChangeLinkPreviewResult,
  SourceImpactPreview,
  SourceOperationResult,
} from './types.ts';

function domainOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export function sourceSyncMessage(
  state: SourceRecord['fetchStatus']['state'],
  errorMessage: string | null,
): string {
  switch (state) {
    case 'ok':
      return SOURCE_FETCH_STATE_LABELS.ok;
    case 'failed_using_cache':
      return `${errorMessage ?? '拉取失败'} · 正在使用缓存`;
    case 'failed_no_cache':
      return `${errorMessage ?? '拉取失败'} · 暂无可用缓存`;
    default:
      return SOURCE_FETCH_STATE_LABELS.never_fetched;
  }
}

function isSourceRequest(record: TaskRequestRecord, sourceId: SourceId): boolean {
  return (
    record.trigger === 'manual_single' &&
    record.scope.kind === 'sources' &&
    record.scope.sourceIds.includes(sourceId)
  );
}

function outcomeFor(
  source: SourceRecord,
  endReason: string | null,
): ApiSourceUpdateOutcome {
  if (endReason !== null && endReason !== 'normal') return 'stopped';
  if (source.fetchStatus.state === 'failed_no_cache') return 'failed_no_cache';
  if (source.fetchStatus.state === 'failed_using_cache') return 'failed_using_cache';
  return 'updated';
}

function taskMessage(input: {
  status: 'queued' | 'running' | 'completed';
  mergedIntoFull: boolean;
  endReason: string | null;
  endReasonLabel: string;
  source: SourceRecord;
  nodeCount: number | null;
}): string {
  if (input.status === 'queued') {
    return input.mergedIntoFull
      ? '已并入全量检测，按全量检测的实际范围执行。'
      : '已提交单源更新，等待执行。';
  }
  if (input.status === 'running') return '正在检测该来源节点…';
  if (input.endReason !== null && input.endReason !== 'normal') {
    return `任务已中断：${input.endReasonLabel}。`;
  }
  const errorMessage = input.source.fetchStatus.error?.message ?? '拉取失败';
  if (input.source.fetchStatus.state === 'failed_no_cache') {
    return `拉取失败，暂无可用缓存，已跳过该来源：${errorMessage}`;
  }
  if (input.source.fetchStatus.state === 'failed_using_cache') {
    return `拉取失败，正在使用缓存复测（${input.nodeCount ?? 0} 个节点）：${errorMessage}`;
  }
  return `更新完成，已保存 ${input.nodeCount ?? 0} 个节点并重新检测。`;
}

function buildUpdateTask(
  storage: ProxyHubStorage,
  source: SourceRecord,
  request: TaskRequestRecord,
  nodeCount: number | null,
): ApiSourceUpdateTask {
  const task = request.taskId === null ? null : storage.tasks.getTask(request.taskId);
  const mergedTask =
    request.mergedIntoTaskId === null ? null : storage.tasks.getTask(request.mergedIntoTaskId);
  const mergedIntoFull = request.mergedIntoTaskId !== null;
  const effectiveTask = mergedTask ?? task;
  const status: ApiSourceUpdateTask['status'] =
    effectiveTask !== null
      ? effectiveTask.status
      : task !== null
        ? task.status
        : request.endReason !== null
          ? 'completed'
          : 'queued';
  const endReason =
    effectiveTask?.endReason ??
    (status === 'completed' ? request.endReason ?? 'normal' : null);
  const scope: ApiSourceUpdateTask['scope'] =
    mergedIntoFull || effectiveTask?.scope.kind === 'full' ? 'full' : 'single';
  const endReasonLabel =
    endReason === null ? null : TASK_END_REASON_LABELS[endReason];
  const outcome = status === 'completed' ? outcomeFor(source, endReason) : null;
  const message = taskMessage({
    status,
    mergedIntoFull,
    endReason,
    endReasonLabel: endReasonLabel ?? '',
    source,
    nodeCount,
  });
  return {
    id: effectiveTask?.id ?? request.taskId ?? request.id,
    sourceId: source.id,
    status,
    mergedIntoFull,
    scope,
    message,
    outcome,
    requestedAt: request.requestedAt,
    startedAt: effectiveTask?.startedAt ?? null,
    finishedAt: effectiveTask?.finishedAt ?? null,
  };
}

/** 构建来源列表视图；单次读取任务请求与任务表，避免逐行查询。 */
export function listSourceItems(storage: ProxyHubStorage): ApiSourceItem[] {
  const sources = storage.sources.listSources();
  if (sources.length === 0) return [];
  const requests = storage.taskRequests.listRequests();
  return sources.map((source) => {
    const metadata = storage.sources.getSourceListMetadata(source.id);
    const nodeCount = metadata === null ? null : metadata.nodeCount;
    const latestRequest = requests
      .filter((record) => isSourceRequest(record, source.id))
      .sort((a, b) => {
        if (a.requestedAt !== b.requestedAt) return a.requestedAt < b.requestedAt ? 1 : -1;
        if (a.id !== b.id) return a.id < b.id ? 1 : -1;
        return 0;
      })[0];
    const updateTask =
      latestRequest === undefined
        ? null
        : buildUpdateTask(storage, source, latestRequest, nodeCount);
    return {
      id: source.id,
      name: source.name,
      url: source.url,
      domain: domainOf(source.url),
      nodeCount,
      listVersion: source.listVersion,
      syncState: source.fetchStatus.state,
      syncMessage: sourceSyncMessage(
        source.fetchStatus.state,
        source.fetchStatus.error?.message ?? null,
      ),
      lastSuccessAt: source.fetchStatus.lastSuccessAt,
      errorMessage: source.fetchStatus.error?.message ?? null,
      enabled: source.enabled,
      updateTask,
    };
  });
}

export function sourceItemById(
  storage: ProxyHubStorage,
  sourceId: SourceId,
): ApiSourceItem | null {
  return listSourceItems(storage).find((item) => item.id === sourceId) ?? null;
}

export function sourceUpdateTaskFor(
  storage: ProxyHubStorage,
  sourceId: SourceId,
): ApiSourceUpdateTask | null {
  return sourceItemById(storage, sourceId)?.updateTask ?? null;
}

export function toSourceActionResult(
  storage: ProxyHubStorage,
  result: SourceOperationResult,
  ok: boolean,
): ApiSourceActionResult {
  return {
    ok,
    source:
      result.source === null ? null : (sourceItemById(storage, result.sourceId) ?? null),
    message: result.message,
    invalidatedLinkCount: result.affectedSingleNodeCount,
    requiresRegeneration: result.requiresRegeneration,
  };
}

function regenerationText(preview: SourceImpactPreview): string {
  return preview.requiresRegeneration
    ? `受影响的 ${preview.affectedSingleNodeCount} 个已发单节点链接将失效并需要重新生成。`
    : '当前没有已发单节点链接，无需重新生成。';
}

export function toSourceImpactPreview(preview: SourceImpactPreview): ApiSourceImpactPreview {
  const base: ApiSourceImpactPreview = {
    sourceId: preview.sourceId,
    sourceName: preview.sourceName,
    action: preview.action,
    scopeText: preview.message,
    invalidatedLinkCount: preview.affectedSingleNodeCount,
    affectedPublishedNodeCount: preview.affectedPublishedNodeCount,
    requiresRegeneration: preview.requiresRegeneration,
    regenerationText: regenerationText(preview),
    message: preview.message,
  };
  if (preview.action === 'change_link') {
    return {
      ...base,
      change: {
        nextNodeCount: preview.nextListVersion === null
          ? preview.currentNodeCount
          : preview.removedNodeKeys.length === 0 && preview.addedNodeKeys.length === 0
            ? preview.currentNodeCount
            : preview.currentNodeCount - preview.removedNodeKeys.length + preview.addedNodeKeys.length,
        removedNodeCount: preview.removedNodeKeys.length,
        addedNodeCount: preview.addedNodeKeys.length,
      },
    };
  }
  return base;
}

export function toChangeLinkPreviewResult(
  result: ChangeLinkPreviewResult,
): {
  ok: boolean;
  sourceId: SourceId;
  preview: ApiSourceImpactPreview | null;
  nextNodeCount: number;
  message: string;
} {
  return {
    ok: result.ok,
    sourceId: result.sourceId,
    preview: result.preview === null ? null : toSourceImpactPreview(result.preview),
    nextNodeCount: result.nextNodeCount,
    message: result.message,
  };
}
