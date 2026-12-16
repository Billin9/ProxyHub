import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { NodeKey, SourceId } from '@proxyhub/contracts';
import {
  openStorage,
  type ProxyHubStorage,
  type StorageFs,
} from '../src/storage/index.ts';
import {
  SourceService,
  type SourceDetectionRequest,
  type SourceServiceOptions,
  type SourceTransactionHook,
  type SubscriptionFetcher,
} from '../src/sources/index.ts';
import {
  parseSubscriptionText,
  type ParsedSubscription,
  type SubscriptionResult,
} from '../src/subscription/index.ts';
import { randomShortId, T0 } from './storage-test-helpers.ts';

export const FIXTURES = path.resolve(import.meta.dirname, '..', '..', '..', 'fixtures');
export const SUBSCRIPTIONS = path.join(FIXTURES, 'sources', 'subscriptions');
export const RESPONSES = path.join(FIXTURES, 'sources', 'responses');

export function readText(filePath: string): string {
  return readFileSync(filePath, 'utf8');
}

export function parseFixture(relativeOrAbsolute: string): SubscriptionResult<ParsedSubscription> {
  const filePath = path.isAbsolute(relativeOrAbsolute)
    ? relativeOrAbsolute
    : path.join(SUBSCRIPTIONS, relativeOrAbsolute);
  return parseSubscriptionText(readText(filePath));
}

export function parseResponse(name: string): SubscriptionResult<ParsedSubscription> {
  return parseSubscriptionText(readText(path.join(RESPONSES, name)));
}

export function fixtureSubscription(name: string): ParsedSubscription {
  const result = parseFixture(name);
  if (!result.ok) {
    throw new Error(`fixture 解析失败：${name}：${result.error.code}`);
  }
  return result.value;
}

export type FetchRoute =
  | SubscriptionResult<ParsedSubscription>
  | ((url: string) => SubscriptionResult<ParsedSubscription> | Promise<SubscriptionResult<ParsedSubscription>>);

export function createFetchMap(
  routes: Record<string, FetchRoute>,
  fallbackCode: 'invalid_url' | 'network_error' = 'invalid_url',
): SubscriptionFetcher {
  return async (url: string) => {
    const route = routes[url];
    if (route === undefined) {
      return {
        ok: false,
        error: {
          code: fallbackCode,
          message: fallbackCode === 'invalid_url' ? '订阅链接无效' : '拉取订阅时网络连接失败',
        },
      };
    }
    if (typeof route === 'function') {
      return await route(url);
    }
    return route;
  };
}

export interface SourceClock {
  current: string;
}

export interface SourceTestOptions {
  fs?: StorageFs;
  fetchSubscription?: SubscriptionFetcher;
  fetchOptions?: SourceServiceOptions['fetchOptions'];
  now?: () => string | Date;
  generateId?: () => string;
  transactionHook?: SourceTransactionHook;
  onDetectionRequest?: (request: SourceDetectionRequest) => void | Promise<void>;
}

export interface SourceTestContext {
  root: string;
  dataDir: string;
  storage: ProxyHubStorage;
  service: SourceService;
  clock: SourceClock;
  triggers: SourceDetectionRequest[];
  setClock(iso: string): void;
  reopen(options?: { transactionHook?: SourceTransactionHook }): void;
  dispose(): void;
}

export function createSourceTestContext(options: SourceTestOptions = {}): SourceTestContext {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-sources-test-'));
  const dataDir = path.join(root, 'data');
  const clock: SourceClock = { current: T0 };
  const triggers: SourceDetectionRequest[] = [];
  const now = options.now ?? (() => clock.current);
  const fetcher = options.fetchSubscription ?? createFetchMap({});
  let idCounter = 0;
  const generateId = options.generateId ?? (() => `src-test-${++idCounter}`);
  let storage = openStorage(dataDir, { fs: options.fs });

  const createService = (hook?: SourceTransactionHook): SourceService =>
    new SourceService({
      storage,
      fetchSubscription: fetcher,
      fetchOptions: options.fetchOptions,
      now,
      generateId,
      transactionHook: hook ?? options.transactionHook,
      onDetectionRequest:
        options.onDetectionRequest ??
        ((request) => {
          triggers.push(request);
        }),
    });

  let service = createService();
  let disposed = false;

  return {
    root,
    dataDir,
    get storage() {
      return storage;
    },
    get service() {
      return service;
    },
    clock,
    triggers,
    setClock(iso: string) {
      clock.current = iso;
    },
    reopen(overrides?: { transactionHook?: SourceTransactionHook }) {
      storage.close();
      storage = openStorage(dataDir, { fs: options.fs });
      service = createService(overrides?.transactionHook);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        storage.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

let linkCounter = 0;

export function issueNodeLink(
  storage: ProxyHubStorage,
  sourceId: SourceId,
  nodeKey: NodeKey,
  options: { id?: string; createdAt?: string; name?: string; shortId?: string; token?: string } = {},
): string {
  linkCounter += 1;
  const id = options.id ?? `sr-link-${linkCounter}`;
  storage.links.issueIssuedLink({
    id,
    kind: 'shadowrocket_node',
    client: 'shadowrocket',
    token: options.token ?? `shadowrocket-token-${id}-${randomUUID()}`,
    shortId: options.shortId ?? randomShortId(),
    sourceId,
    nodeKey,
    metadata: { name: options.name ?? `节点 ${linkCounter}` },
    createdAt: options.createdAt ?? T0,
  });
  return id;
}

export function issueQuickLink(
  storage: ProxyHubStorage,
  id: string,
  options: { token?: string; shortId?: string } = {},
): string {
  storage.links.issueIssuedLink({
    id,
    kind: 'quick_provider',
    client: 'clash',
    token: options.token ?? `quick-token-${id}-${randomUUID()}`,
    shortId: options.shortId ?? randomShortId(),
    regionLimit: 5,
    createdAt: T0,
  });
  return id;
}
