import { isValidRegionLimit } from '@proxyhub/contracts';
import { ApiRequestError } from '../../api/errors.ts';
import type {
  ConfigSubscription,
  ConfigSubscriptionInput,
  SubscriptionClient,
  SubscriptionsApi,
  TemplateCatalog,
  TemplateCatalogEntry,
} from './api.ts';

export interface MockSubscriptionsOptions {
  now?: () => number;
}

const SHORT_ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

const TEMPLATE_CATALOG: TemplateCatalog = {
  clash: {
    files: ['日常使用.yaml', '出差使用.yaml'],
    targets: {
      '日常使用.yaml': ['主力线路', '备用线路'],
      '出差使用.yaml': ['出差线路'],
    },
  },
  qx: {
    files: ['日常使用.conf', '出差使用.conf'],
    targets: {
      '日常使用.conf': ['主力线路', '备用线路'],
      '出差使用.conf': ['出差线路'],
    },
  },
};

function copyItem(item: ConfigSubscription): ConfigSubscription {
  return { ...item };
}

function copyCatalog(catalog: TemplateCatalog): TemplateCatalog {
  const cloneEntry = (entry: TemplateCatalogEntry): TemplateCatalogEntry => ({
    files: [...entry.files],
    targets: Object.fromEntries(
      Object.entries(entry.targets).map(([file, targets]) => [file, [...targets]]),
    ),
  });
  return { clash: cloneEntry(catalog.clash), qx: cloneEntry(catalog.qx) };
}

function generateShortId(used: Set<string>): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const bytes = new Uint8Array(6);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(bytes);
    } else {
      for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = Math.floor(Math.random() * 256);
      }
    }
    let id = '';
    for (const byte of bytes) id += SHORT_ID_ALPHABET[byte % SHORT_ID_ALPHABET.length];
    if (!used.has(id)) return id;
  }
  return `K7M${String(Math.floor(Math.random() * 900) + 100)}`;
}

/** 配置订阅区域的模拟实现（PH18 接入真实接口与模板服务后替换）。 */
export function createMockSubscriptionsApi(options: MockSubscriptionsOptions = {}): SubscriptionsApi {
  const now = options.now ?? (() => Date.now());
  let counter = 0;
  const items: ConfigSubscription[] = [];
  const usedShortIds = new Set<string>();
  const requests = new Map<
    string,
    { digest: string; itemId: string; revoked: boolean; result: ConfigSubscription }
  >();
  const revokedItemIds = new Set<string>();

  const validateName = (raw: string): string => {
    const name = raw.trim();
    if (!name) throw new ApiRequestError('INVALID_REQUEST', '请填写订阅名称', { status: 400 });
    if (name.length > 60) {
      throw new ApiRequestError('INVALID_REQUEST', '订阅名称不能超过 60 个字符', { status: 400 });
    }
    return name;
  };

  const findItem = (id: string): ConfigSubscription => {
    const item = items.find((entry) => entry.id === id);
    if (!item) throw new ApiRequestError('NOT_FOUND', '配置订阅不存在', { status: 404 });
    return item;
  };

  const validateInput = (input: ConfigSubscriptionInput): ConfigSubscriptionInput => {
    const name = validateName(input.name);
    if (!isValidRegionLimit(input.limit)) {
      throw new ApiRequestError('INVALID_LIMIT', '每地区上限必须为正整数', { status: 400 });
    }
    const entry = TEMPLATE_CATALOG[input.client];
    if (!entry || !entry.files.includes(input.file)) {
      throw new ApiRequestError('INVALID_REQUEST', '模板文件不存在', { status: 400 });
    }
    if (!entry.targets[input.file]?.includes(input.target)) {
      throw new ApiRequestError('INVALID_REQUEST', '模板替换项不存在', { status: 400 });
    }
    return { ...input, name };
  };

  const digestOf = (input: ConfigSubscriptionInput): string => JSON.stringify(input);

  return {
    async getTemplateCatalog() {
      return copyCatalog(TEMPLATE_CATALOG);
    },
    async list() {
      return items.map(copyItem);
    },
    async create(input: ConfigSubscriptionInput, requestId: string) {
      const valid = validateInput(input);
      const digest = digestOf(valid);
      const previous = requests.get(requestId);
      if (previous) {
        if (previous.digest !== digest) {
          throw new ApiRequestError('REQUEST_ID_CONFLICT', '请求标识与先前内容冲突', {
            status: 409,
          });
        }
        if (previous.revoked || revokedItemIds.has(previous.itemId)) {
          throw new ApiRequestError('RESOURCE_REVOKED', '该订阅已撤销，不能恢复', { status: 410 });
        }
        return copyItem(previous.result);
      }

      counter += 1;
      const shortId = generateShortId(usedShortIds);
      usedShortIds.add(shortId);
      const id = `cfg-${counter}`;
      const item: ConfigSubscription = {
        id,
        shortId,
        name: valid.name,
        client: valid.client,
        file: valid.file,
        target: valid.target,
        limit: valid.limit,
        link: `https://proxyhub.example/config/${id}`,
        createdAt: new Date(now()).toISOString(),
      };
      items.unshift(item);
      requests.set(requestId, {
        digest,
        itemId: id,
        revoked: false,
        result: copyItem(item),
      });
      return copyItem(item);
    },
    async rename(id: string, rawName: string) {
      const item = findItem(id);
      const name = validateName(rawName);
      item.name = name;
      return copyItem(item);
    },
    async remove(id: string) {
      const index = items.findIndex((entry) => entry.id === id);
      if (index < 0) throw new ApiRequestError('NOT_FOUND', '配置订阅不存在', { status: 404 });
      items.splice(index, 1);
      revokedItemIds.add(id);
      for (const record of requests.values()) {
        if (record.itemId === id) record.revoked = true;
      }
    },
  };
}

export type { SubscriptionClient };
