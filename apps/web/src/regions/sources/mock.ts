import { ApiRequestError } from '../../api/errors.ts';
import type { SourceInput, SourceItem, SourcesApi } from './api.ts';

export interface MockSourcesOptions {
  now?: () => number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;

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

function copy(item: SourceItem): SourceItem {
  return { ...item };
}

/** 订阅源区域的模拟实现（PH16 接入真实接口后替换）；数据与草图的三条示例线路一致。 */
export function createMockSourcesApi(options: MockSourcesOptions = {}): SourcesApi {
  const now = options.now ?? (() => Date.now());
  let counter = 0;
  const initialPull = latestScheduledPull(now());
  const items: SourceItem[] = [
    {
      id: 'src-1',
      name: '常用线路',
      url: 'https://main.example.com/sub',
      domain: 'main.example.com',
      nodeCount: 132,
      syncState: 'ok',
      syncMessage: '已同步',
      lastSuccessAt: new Date(initialPull).toISOString(),
      errorMessage: null,
      enabled: true,
    },
    {
      id: 'src-2',
      name: '备用线路',
      url: 'https://backup.example.com/sub',
      domain: 'backup.example.com',
      nodeCount: 76,
      syncState: 'ok',
      syncMessage: '已同步',
      lastSuccessAt: new Date(initialPull).toISOString(),
      errorMessage: null,
      enabled: true,
    },
    {
      id: 'src-3',
      name: '旅行线路',
      url: 'https://travel.example.com/sub',
      domain: 'travel.example.com',
      nodeCount: 38,
      syncState: 'failed_using_cache',
      syncMessage: '拉取超时 · 正在使用缓存',
      lastSuccessAt: new Date(initialPull - DAY_MS).toISOString(),
      errorMessage: '拉取超时',
      enabled: true,
    },
  ];

  const validate = (input: SourceInput): SourceInput => {
    const name = input.name.trim();
    const url = input.url.trim();
    if (!name) throw new ApiRequestError('INVALID_REQUEST', '请填写订阅名称', { status: 400 });
    if (name.length > 60) {
      throw new ApiRequestError('INVALID_REQUEST', '订阅名称不能超过 60 个字符', { status: 400 });
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new ApiRequestError('INVALID_REQUEST', '请填写有效的 HTTPS 订阅链接', { status: 400 });
    }
    if (parsed.protocol !== 'https:') {
      throw new ApiRequestError('INVALID_REQUEST', '请填写有效的 HTTPS 订阅链接', { status: 400 });
    }
    return { name, url };
  };

  const findIndex = (id: string): number => {
    const index = items.findIndex((item) => item.id === id);
    if (index < 0) throw new ApiRequestError('NOT_FOUND', '订阅源不存在', { status: 404 });
    return index;
  };

  return {
    async list() {
      return items.map(copy);
    },
    async create(input: SourceInput) {
      const valid = validate(input);
      counter += 1;
      const item: SourceItem = {
        id: `src-${100 + counter}`,
        name: valid.name,
        url: valid.url,
        domain: hostnameOf(valid.url),
        nodeCount: null,
        syncState: 'never_fetched',
        syncMessage: '待同步',
        lastSuccessAt: null,
        errorMessage: null,
        enabled: true,
      };
      items.push(item);
      return copy(item);
    },
    async update(id: string, input: SourceInput) {
      const index = findIndex(id);
      const previous = items[index];
      if (!previous) throw new ApiRequestError('NOT_FOUND', '订阅源不存在', { status: 404 });
      const valid = validate(input);
      const urlChanged = valid.url !== previous.url;
      const next: SourceItem = {
        ...previous,
        name: valid.name,
        url: valid.url,
        domain: hostnameOf(valid.url),
        ...(urlChanged
          ? {
              nodeCount: null,
              syncState: 'never_fetched' as const,
              syncMessage: '待同步',
              lastSuccessAt: null,
              errorMessage: null,
            }
          : {}),
      };
      items[index] = next;
      return copy(next);
    },
    async remove(id: string) {
      const index = findIndex(id);
      items.splice(index, 1);
    },
    async requestUpdate(id: string) {
      const index = findIndex(id);
      const previous = items[index];
      if (!previous) throw new ApiRequestError('NOT_FOUND', '订阅源不存在', { status: 404 });
      const next: SourceItem = {
        ...previous,
        nodeCount: previous.nodeCount ?? 60,
        syncState: 'ok',
        syncMessage: '已同步',
        lastSuccessAt: new Date(now()).toISOString(),
        errorMessage: null,
      };
      items[index] = next;
      return copy(next);
    },
  };
}
