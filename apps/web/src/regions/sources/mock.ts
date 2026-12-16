import { MERGED_INTO_FULL_LABEL } from '@proxyhub/contracts';
import { ApiRequestError } from '../../api/errors.ts';
import type {
  ChangeLinkPreviewResult,
  SourceActionResult,
  SourceImpactAction,
  SourceImpactPreview,
  SourceInput,
  SourceItem,
  SourceSyncState,
  SourceUpdateTask,
  SourcesApi,
} from './api.ts';

export interface MockSourcesOptions {
  now?: () => number;
  /** 手动推进任务（测试用）：不自动计时，调用 controls.advanceTask 推进阶段。 */
  manualTasks?: boolean;
  /** 自动推进任务的阶段时长（毫秒）；queuedMs 默认 150，runningMs 默认 250。 */
  taskTimings?: { queuedMs?: number; runningMs?: number };
  /** 额外视为拉取失败的链接（按完整链接或主机名匹配）。 */
  failingUrls?: string[];
}

export interface MockUpdateRequestRecord {
  sourceId: string;
  taskId: string;
  deduplicated: boolean;
}

export interface MockSourcesControls {
  /** 将指定来源排队中的单源任务并入全量检测（模拟被全量任务覆盖）。 */
  mergeIntoFull(sourceId: string): boolean;
  /** 手动推进指定来源任务：queued → running → completed。 */
  advanceTask(sourceId: string): boolean;
  /** 覆盖指定来源之后的拉取结果（null 恢复默认规则）；用于模拟链接失效、超时、空列表等。 */
  setFetchFailure(sourceId: string, reason: string | null): boolean;
  /** 已提交的单源更新请求记录（含去重命中）。 */
  getUpdateRequests(): MockUpdateRequestRecord[];
}

export interface MockSourcesApi extends SourcesApi {
  readonly controls: MockSourcesControls;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 草图与示例线路固定的缓存节点数。 */
const KNOWN_NODE_COUNTS: Record<string, number> = {
  'main.example.com': 132,
  'backup.example.com': 76,
  'travel.example.com': 38,
  'new.example.com': 60,
};

const DEFAULT_FAILURE_REASONS: Record<string, string> = {
  'travel.example.com': '拉取超时',
};

function latestScheduledPull(nowMs: number): number {
  const todayStart = Math.floor((nowMs + UTC8_OFFSET_MS) / DAY_MS) * DAY_MS - UTC8_OFFSET_MS;
  const scheduled = todayStart + 3 * 60 * 60 * 1000;
  return nowMs < scheduled ? scheduled - DAY_MS : scheduled;
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function stableHash(text: string): number {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  }
  return hash;
}

/** 同一链接始终解析出相同的节点数，保证换链预览与实际切换一致。 */
function nodeCountForUrl(url: string): number {
  const host = hostnameOf(url);
  const known = KNOWN_NODE_COUNTS[host];
  if (known !== undefined) return known;
  return 40 + (stableHash(host) % 80);
}

function failureForUrl(url: string, failingUrls: readonly string[]): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return '订阅链接格式无效';
  }
  const host = parsed.hostname;
  const known = DEFAULT_FAILURE_REASONS[host];
  if (known) return known;
  if (failingUrls.some((item) => item === url || hostnameOf(item) === host)) {
    return '拉取超时';
  }
  const target = `${host}${parsed.pathname}`.toLowerCase();
  if (target.includes('timeout')) return '拉取超时';
  if (target.includes('empty')) return '返回空列表';
  if (target.includes('invalid') || target.includes('broken')) return '解析不完整';
  if (target.includes('fail')) return '网络连接失败';
  return null;
}

interface MockSource {
  base: Omit<SourceItem, 'updateTask'>;
  /** 模拟已发布内容中属于该来源的节点数量。 */
  publishedNodeCount: number;
  /** 模拟仍有效的已发单节点链接数量。 */
  activeSingleNodeLinks: number;
  /** 测试控制：覆盖后续拉取失败原因；null 使用默认规则。 */
  failureOverride: string | null;
}

interface InternalTask extends SourceUpdateTask {
  kind: 'update' | 'reprobe';
}

function copyPreview(preview: SourceImpactPreview): SourceImpactPreview {
  return preview.change ? { ...preview, change: { ...preview.change } } : { ...preview };
}

function validateName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new ApiRequestError('INVALID_REQUEST', '请填写订阅名称', { status: 400 });
  if (name.length > 60) {
    throw new ApiRequestError('INVALID_REQUEST', '订阅名称不能超过 60 个字符', { status: 400 });
  }
  return name;
}

function validateUrl(raw: string): string {
  const url = raw.trim();
  if (!url) throw new ApiRequestError('INVALID_REQUEST', '请填写订阅链接', { status: 400 });
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ApiRequestError('INVALID_REQUEST', '请填写有效的 HTTPS 订阅链接', { status: 400 });
  }
  if (parsed.protocol !== 'https:') {
    throw new ApiRequestError('INVALID_REQUEST', '请填写有效的 HTTPS 订阅链接', { status: 400 });
  }
  return url;
}

function syncLabel(state: SourceSyncState, reason: string | null): string {
  switch (state) {
    case 'ok':
      return '已同步';
    case 'failed_using_cache':
      return `${reason ?? '拉取失败'} · 正在使用缓存`;
    case 'failed_no_cache':
      return `${reason ?? '拉取失败'} · 暂无可用缓存`;
    default:
      return '待同步';
  }
}

/**
 * 订阅源区域的模拟实现（PH16 使用约定模拟响应；联调时由真实 HTTP 适配器替换）。
 * - 数据与草图的三条示例线路一致，另区分「正在使用缓存」与「暂无可用缓存」；
 * - 单源更新任务按 queued → running → completed 推进，支持关闭重开后恢复进度与并入全量检测；
 * - 停用/删除/换链前提供只读影响预览，取消不改变任何数据。
 */
export function createMockSourcesApi(options: MockSourcesOptions = {}): MockSourcesApi {
  const now = options.now ?? (() => Date.now());
  const nowIso = () => new Date(now()).toISOString();
  const manualTasks = options.manualTasks ?? false;
  const queuedMs = options.taskTimings?.queuedMs ?? 150;
  const runningMs = options.taskTimings?.runningMs ?? 250;
  const failingUrls = options.failingUrls ?? [];

  let idCounter = 0;
  let taskCounter = 0;
  const initialPull = latestScheduledPull(now());
  const initialPullIso = new Date(initialPull).toISOString();
  const previousPullIso = new Date(initialPull - DAY_MS).toISOString();

  const records: MockSource[] = [
    {
      base: {
        id: 'src-1',
        name: '常用线路',
        url: 'https://main.example.com/sub',
        domain: 'main.example.com',
        nodeCount: 132,
        syncState: 'ok',
        syncMessage: '已同步',
        lastSuccessAt: initialPullIso,
        errorMessage: null,
        enabled: true,
      },
      publishedNodeCount: 6,
      activeSingleNodeLinks: 2,
      failureOverride: null,
    },
    {
      base: {
        id: 'src-2',
        name: '备用线路',
        url: 'https://backup.example.com/sub',
        domain: 'backup.example.com',
        nodeCount: 76,
        syncState: 'ok',
        syncMessage: '已同步',
        lastSuccessAt: initialPullIso,
        errorMessage: null,
        enabled: true,
      },
      publishedNodeCount: 4,
      activeSingleNodeLinks: 1,
      failureOverride: null,
    },
    {
      base: {
        id: 'src-3',
        name: '旅行线路',
        url: 'https://travel.example.com/sub',
        domain: 'travel.example.com',
        nodeCount: 38,
        syncState: 'failed_using_cache',
        syncMessage: '拉取超时 · 正在使用缓存',
        lastSuccessAt: previousPullIso,
        errorMessage: '拉取超时',
        enabled: true,
      },
      publishedNodeCount: 3,
      activeSingleNodeLinks: 1,
      failureOverride: null,
    },
  ];

  const tasks = new Map<string, InternalTask>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const updateRequests: MockUpdateRequestRecord[] = [];

  const findRecord = (id: string): MockSource => {
    const record = records.find((item) => item.base.id === id);
    if (!record) throw new ApiRequestError('NOT_FOUND', '订阅源不存在', { status: 404 });
    return record;
  };

  const publicTask = (task: InternalTask): SourceUpdateTask => ({
    id: task.id,
    sourceId: task.sourceId,
    status: task.status,
    mergedIntoFull: task.mergedIntoFull,
    scope: task.scope,
    message: task.message,
    outcome: task.outcome,
    requestedAt: task.requestedAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
  });

  const snapshot = (record: MockSource): SourceItem => {
    const task = tasks.get(record.base.id);
    return {
      ...record.base,
      updateTask: task ? publicTask(task) : null,
    };
  };

  const fetchFailureFor = (record: MockSource, url: string = record.base.url): string | null => {
    if (record.failureOverride !== null) return record.failureOverride;
    return failureForUrl(url, failingUrls);
  };

  const cancelTimer = (taskId: string) => {
    const timer = timers.get(taskId);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(taskId);
    }
  };

  const clearSourceTask = (sourceId: string) => {
    const task = tasks.get(sourceId);
    if (!task) return;
    cancelTimer(task.id);
    tasks.delete(sourceId);
  };

  const applyPullFailure = (
    record: MockSource,
    reason: string,
  ): { outcome: 'failed_using_cache' | 'failed_no_cache'; message: string } => {
    const cachedCount = record.base.nodeCount;
    if (cachedCount !== null && cachedCount > 0) {
      record.base.syncState = 'failed_using_cache';
      record.base.errorMessage = reason;
      record.base.syncMessage = syncLabel('failed_using_cache', reason);
      return {
        outcome: 'failed_using_cache',
        message: `拉取失败，正在使用缓存复测（${cachedCount} 个节点）：${reason}`,
      };
    }
    record.base.nodeCount = null;
    record.base.syncState = 'failed_no_cache';
    record.base.errorMessage = reason;
    record.base.syncMessage = syncLabel('failed_no_cache', reason);
    record.base.lastSuccessAt = null;
    return {
      outcome: 'failed_no_cache',
      message: `拉取失败，暂无可用缓存，已跳过该来源：${reason}`,
    };
  };

  const applyPullSuccess = (record: MockSource, url: string): number => {
    const count = nodeCountForUrl(url);
    record.base.nodeCount = count;
    record.base.syncState = 'ok';
    record.base.syncMessage = syncLabel('ok', null);
    record.base.errorMessage = null;
    record.base.lastSuccessAt = nowIso();
    return count;
  };

  const scheduleTask = (task: InternalTask) => {
    if (manualTasks) return;
    const delay = task.status === 'queued' ? queuedMs : runningMs;
    const timer = setTimeout(() => {
      timers.delete(task.id);
      const current = tasks.get(task.sourceId);
      if (!current || current.id !== task.id) return;
      advanceTaskInternal(task.sourceId);
    }, delay);
    timers.set(task.id, timer);
  };

  const completeTask = (record: MockSource, task: InternalTask) => {
    task.status = 'completed';
    task.finishedAt = nowIso();
    if (task.kind === 'reprobe') {
      const hasCache = record.base.nodeCount !== null && record.base.nodeCount > 0;
      if (hasCache) {
        task.outcome = 'reprobed';
        task.message = `复测完成，通过后再分发该来源（${record.base.nodeCount} 个节点）。`;
      } else {
        task.outcome = 'failed_no_cache';
        task.message = '暂无可用缓存，无法复测该来源；请更换订阅链接或立即更新。';
      }
      return;
    }
    const failure = fetchFailureFor(record);
    if (failure) {
      const failed = applyPullFailure(record, failure);
      task.outcome = failed.outcome;
      task.message = failed.message;
      return;
    }
    const count = applyPullSuccess(record, record.base.url);
    task.outcome = 'updated';
    task.message = `更新完成，已保存 ${count} 个节点并重新检测。`;
  };

  const advanceTaskInternal = (sourceId: string): boolean => {
    const task = tasks.get(sourceId);
    if (!task || task.status === 'completed') return false;
    const record = records.find((item) => item.base.id === sourceId);
    if (!record || !record.base.enabled) {
      clearSourceTask(sourceId);
      return false;
    }
    if (task.status === 'queued') {
      task.status = 'running';
      task.startedAt = nowIso();
      task.message =
        task.kind === 'reprobe' ? '正在复测该来源节点…' : '正在检测该来源节点…';
      scheduleTask(task);
      return true;
    }
    completeTask(record, task);
    return true;
  };

  const createTask = (record: MockSource, kind: InternalTask['kind']): InternalTask => {
    taskCounter += 1;
    const task: InternalTask = {
      id: `task-${taskCounter}`,
      sourceId: record.base.id,
      status: 'queued',
      mergedIntoFull: false,
      scope: 'single',
      message: kind === 'reprobe' ? '已提交复测，等待执行。' : '已提交单源更新，等待执行。',
      outcome: null,
      requestedAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      kind,
    };
    tasks.set(record.base.id, task);
    scheduleTask(task);
    return task;
  };

  const buildDisablePreview = (record: MockSource): SourceImpactPreview => {
    const { base } = record;
    const currentNodes = base.nodeCount ?? 0;
    const published = record.publishedNodeCount;
    const links = record.activeSingleNodeLinks;
    if (!base.enabled) {
      const message = `订阅源「${base.name}」已处于停用状态，缓存保留 ${currentNodes} 个节点。`;
      return {
        sourceId: base.id,
        sourceName: base.name,
        action: 'disable',
        scopeText: message,
        invalidatedLinkCount: 0,
        affectedPublishedNodeCount: 0,
        requiresRegeneration: false,
        regenerationText: '当前无需撤销或重新生成已发单节点链接。',
        message,
      };
    }
    const scopeText = `停用「${base.name}」后将停止该来源的检测和分发，撤下相关发布内容（当前已发布该来源 ${published} 个节点），保留 ${currentNodes} 个缓存节点；其他来源不受影响。`;
    const regenerationText =
      links > 0
        ? `受影响的 ${links} 个已发单节点链接将失效；重新启用并复测通过后需要重新生成。`
        : '当前没有已发单节点链接，无需重新生成。';
    const message = `确定停用「${base.name}」吗？将停止检测和分发并撤下相关发布内容；${links > 0 ? `影响的 ${links} 个已发单节点链接将失效，重新启用并复测通过后需要重新生成。` : '当前没有已发单节点链接，无需重新生成。'}`;
    return {
      sourceId: base.id,
      sourceName: base.name,
      action: 'disable',
      scopeText,
      invalidatedLinkCount: links,
      affectedPublishedNodeCount: published,
      requiresRegeneration: links > 0,
      regenerationText,
      message,
    };
  };

  const buildDeletePreview = (record: MockSource): SourceImpactPreview => {
    const { base } = record;
    const currentNodes = base.nodeCount ?? 0;
    const published = record.publishedNodeCount;
    const links = record.activeSingleNodeLinks;
    const scopeText = `删除「${base.name}」将清除该来源的 ${currentNodes} 个本地缓存节点并撤下相关发布内容（当前已发布 ${published} 个节点）；其他来源不受影响。`;
    const regenerationText =
      links > 0
        ? `受影响的 ${links} 个已发单节点链接将失效；该来源重新添加并入选后需要重新生成。`
        : '当前没有已发单节点链接，无需重新生成。';
    const message = `确定删除「${base.name}」吗？将清除该来源的 ${currentNodes} 个本地缓存节点并撤下相关发布内容；${links > 0 ? `影响的 ${links} 个已发单节点链接将失效并需要重新生成；` : '当前没有已发单节点链接；'}其他来源不受影响。`;
    return {
      sourceId: base.id,
      sourceName: base.name,
      action: 'delete',
      scopeText,
      invalidatedLinkCount: links,
      affectedPublishedNodeCount: published,
      requiresRegeneration: links > 0,
      regenerationText,
      message,
    };
  };

  const buildChangeLinkPreview = (
    record: MockSource,
    nextNodeCount: number,
  ): SourceImpactPreview => {
    const { base } = record;
    const currentCount = base.nodeCount ?? 0;
    const removed = Math.max(0, currentCount - nextNodeCount);
    const added = Math.max(0, nextNodeCount - currentCount);
    const links = removed > 0 ? record.activeSingleNodeLinks : 0;
    const affectedPublished = removed > 0 ? Math.min(record.publishedNodeCount, removed) : 0;
    const scopeText = `切换「${base.name}」的订阅链接将保存新清单（${nextNodeCount} 个节点，移除 ${removed} 个、新增 ${added} 个），撤下已发布内容中受影响的 ${affectedPublished} 个节点；新清单验证失败时保留原链接与缓存。`;
    const regenerationText =
      links > 0
        ? `受影响的 ${links} 个已发单节点链接将失效并需要重新生成。`
        : '不影响当前已发单节点链接，无需重新生成。';
    const message = `确定切换「${base.name}」的订阅链接吗？将保存 ${nextNodeCount} 个节点（移除 ${removed} 个、新增 ${added} 个），撤下已发布内容中受影响的 ${affectedPublished} 个节点；${links > 0 ? `影响的 ${links} 个已发单节点链接将失效并需要重新生成。` : '不影响当前已发单节点链接。'}`;
    return {
      sourceId: base.id,
      sourceName: base.name,
      action: 'change_link',
      scopeText,
      invalidatedLinkCount: links,
      affectedPublishedNodeCount: affectedPublished,
      requiresRegeneration: links > 0,
      regenerationText,
      message,
      change: {
        nextNodeCount,
        removedNodeCount: removed,
        addedNodeCount: added,
      },
    };
  };

  return {
    async list() {
      return records.map(snapshot);
    },

    async create(input: SourceInput) {
      const name = validateName(input.name);
      const url = validateUrl(input.url);
      idCounter += 1;
      const failure = failureForUrl(url, failingUrls);
      if (failure) {
        const record: MockSource = {
          base: {
            id: `src-${100 + idCounter}`,
            name,
            url,
            domain: hostnameOf(url),
            nodeCount: null,
            syncState: 'failed_no_cache',
            syncMessage: syncLabel('failed_no_cache', failure),
            lastSuccessAt: null,
            errorMessage: failure,
            enabled: true,
          },
          publishedNodeCount: 0,
          activeSingleNodeLinks: 0,
          failureOverride: null,
        };
        records.push(record);
        return {
          ok: false,
          source: snapshot(record),
          message: `已添加订阅源「${name}」，但首次拉取失败，暂无可用缓存，已跳过检测：${failure}`,
          invalidatedLinkCount: 0,
          requiresRegeneration: false,
        };
      }
      const nodeCount = nodeCountForUrl(url);
      const record: MockSource = {
        base: {
          id: `src-${100 + idCounter}`,
          name,
          url,
          domain: hostnameOf(url),
          nodeCount,
          syncState: 'ok',
          syncMessage: syncLabel('ok', null),
          lastSuccessAt: nowIso(),
          errorMessage: null,
          enabled: true,
        },
        publishedNodeCount: Math.min(5, nodeCount),
        activeSingleNodeLinks: 0,
        failureOverride: null,
      };
      records.push(record);
      return {
        ok: true,
        source: snapshot(record),
        message: `已添加订阅源「${name}」`,
        invalidatedLinkCount: 0,
        requiresRegeneration: false,
      };
    },

    async update(id: string, input: SourceInput) {
      const record = findRecord(id);
      const name = validateName(input.name);
      const url = validateUrl(input.url);
      const previous = record.base;

      if (url === previous.url) {
        record.base = { ...previous, name };
        return {
          ok: true,
          source: snapshot(record),
          message: `已保存订阅源「${name}」`,
          invalidatedLinkCount: 0,
          requiresRegeneration: false,
        };
      }

      if (!previous.enabled) {
        throw new ApiRequestError('INVALID_REQUEST', '订阅源已停用，请先启用后再更换链接', {
          status: 400,
        });
      }

      const hasCache = previous.nodeCount !== null && previous.nodeCount > 0;
      const failure = fetchFailureFor(record, url);
      if (failure) {
        return {
          ok: false,
          source: snapshot(record),
          message: `换链失败，未切换，${hasCache ? '已保留原链接和缓存' : '已保留原链接'}：${failure}`,
          invalidatedLinkCount: 0,
          requiresRegeneration: false,
        };
      }

      const nextCount = nodeCountForUrl(url);
      const preview = buildChangeLinkPreview(record, nextCount);
      clearSourceTask(id);
      record.base = {
        ...previous,
        name,
        url,
        domain: hostnameOf(url),
        nodeCount: nextCount,
        syncState: 'ok',
        syncMessage: syncLabel('ok', null),
        lastSuccessAt: nowIso(),
        errorMessage: null,
      };
      record.publishedNodeCount = Math.min(record.publishedNodeCount, nextCount);
      record.activeSingleNodeLinks = Math.max(
        0,
        record.activeSingleNodeLinks - preview.invalidatedLinkCount,
      );
      return {
        ok: true,
        source: snapshot(record),
        message: `已切换「${name}」的订阅链接并保存新清单（${nextCount} 个节点）${
          preview.invalidatedLinkCount > 0
            ? `，已撤销 ${preview.invalidatedLinkCount} 个受影响的单节点链接`
            : ''
        }`,
        invalidatedLinkCount: preview.invalidatedLinkCount,
        requiresRegeneration: preview.requiresRegeneration,
      };
    },

    async remove(id: string) {
      const index = records.findIndex((item) => item.base.id === id);
      const record = records[index];
      if (index < 0 || !record) {
        throw new ApiRequestError('NOT_FOUND', '订阅源不存在', { status: 404 });
      }
      const preview = buildDeletePreview(record);
      clearSourceTask(id);
      records.splice(index, 1);
      return {
        ok: true,
        source: null,
        message: `已删除订阅源「${record.base.name}」`,
        invalidatedLinkCount: preview.invalidatedLinkCount,
        requiresRegeneration: preview.requiresRegeneration,
      };
    },

    async requestUpdate(id: string) {
      const record = findRecord(id);
      if (!record.base.enabled) {
        throw new ApiRequestError('INVALID_REQUEST', '订阅源已停用，请先启用后再更新', {
          status: 400,
        });
      }
      const existing = tasks.get(id);
      if (existing && existing.status !== 'completed') {
        updateRequests.push({ sourceId: id, taskId: existing.id, deduplicated: true });
        return publicTask(existing);
      }
      clearSourceTask(id);
      const task = createTask(record, 'update');
      updateRequests.push({ sourceId: id, taskId: task.id, deduplicated: false });
      return publicTask(task);
    },

    async getUpdateTask(id: string) {
      findRecord(id);
      const task = tasks.get(id);
      return task ? publicTask(task) : null;
    },

    async setEnabled(id: string, enabled: boolean) {
      const record = findRecord(id);
      if (record.base.enabled === enabled) {
        const message = enabled
          ? `订阅源「${record.base.name}」已处于启用状态。`
          : `订阅源「${record.base.name}」已处于停用状态，缓存保留 ${record.base.nodeCount ?? 0} 个节点。`;
        return {
          ok: true,
          source: snapshot(record),
          message,
          invalidatedLinkCount: 0,
          requiresRegeneration: false,
        };
      }

      if (!enabled) {
        const preview = buildDisablePreview(record);
        clearSourceTask(id);
        record.base = { ...record.base, enabled: false };
        record.activeSingleNodeLinks = 0;
        return {
          ok: true,
          source: snapshot(record),
          message: `已停用订阅源「${record.base.name}」，保留 ${record.base.nodeCount ?? 0} 个缓存节点${
            preview.invalidatedLinkCount > 0
              ? `；${preview.invalidatedLinkCount} 个已发单节点链接已失效，需要重新生成`
              : ''
          }`,
          invalidatedLinkCount: preview.invalidatedLinkCount,
          requiresRegeneration: preview.requiresRegeneration,
        };
      }

      record.base = { ...record.base, enabled: true };
      record.activeSingleNodeLinks = 0;
      const cachedCount = record.base.nodeCount ?? 0;
      if (cachedCount > 0) {
        createTask(record, 'reprobe');
        return {
          ok: true,
          source: snapshot(record),
          message: `已启用订阅源「${record.base.name}」，将先复测，通过后再分发；缓存保留 ${cachedCount} 个节点`,
          invalidatedLinkCount: 0,
          requiresRegeneration: false,
        };
      }
      return {
        ok: true,
        source: snapshot(record),
        message: `已启用订阅源「${record.base.name}」，但暂无可用缓存，请更换订阅链接或立即更新`,
        invalidatedLinkCount: 0,
        requiresRegeneration: false,
      };
    },

    async previewImpact(id: string, action: Exclude<SourceImpactAction, 'change_link'>) {
      const record = findRecord(id);
      return copyPreview(action === 'disable' ? buildDisablePreview(record) : buildDeletePreview(record));
    },

    async previewChangeLink(id: string, newUrl: string) {
      const record = findRecord(id);
      const url = validateUrl(newUrl);
      if (url === record.base.url) {
        const result: ChangeLinkPreviewResult = {
          ok: true,
          sourceId: id,
          preview: null,
          nextNodeCount: record.base.nodeCount ?? 0,
          message: '订阅链接未变化，仅保存名称不会更换或重新检测清单。',
        };
        return result;
      }
      if (!record.base.enabled) {
        throw new ApiRequestError('INVALID_REQUEST', '订阅源已停用，请先启用后再更换链接', {
          status: 400,
        });
      }
      const hasCache = record.base.nodeCount !== null && record.base.nodeCount > 0;
      const failure = fetchFailureFor(record, url);
      if (failure) {
        return {
          ok: false,
          sourceId: id,
          preview: null,
          nextNodeCount: 0,
          message: `新链接验证失败，未切换，${hasCache ? '已保留原链接和缓存' : '已保留原链接'}：${failure}`,
        };
      }
      const nextNodeCount = nodeCountForUrl(url);
      return {
        ok: true,
        sourceId: id,
        preview: copyPreview(buildChangeLinkPreview(record, nextNodeCount)),
        nextNodeCount,
        message: `新链接验证通过，共 ${nextNodeCount} 个节点。`,
      };
    },

    controls: {
      mergeIntoFull(sourceId: string) {
        const task = tasks.get(sourceId);
        if (!task || task.status !== 'queued') return false;
        task.mergedIntoFull = true;
        task.scope = 'full';
        task.message = `${MERGED_INTO_FULL_LABEL}，按全量检测的实际范围执行。`;
        return true;
      },
      advanceTask(sourceId: string) {
        return advanceTaskInternal(sourceId);
      },
      setFetchFailure(sourceId: string, reason: string | null) {
        const record = records.find((item) => item.base.id === sourceId);
        if (!record) return false;
        record.failureOverride = reason;
        return true;
      },
      getUpdateRequests() {
        return updateRequests.map((entry) => ({ ...entry }));
      },
    },
  };
}
