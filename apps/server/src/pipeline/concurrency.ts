/**
 * 浏览器页面并发闸门：
 * - 全局最多 maxPages 个页面同时执行（首版默认 2）；
 * - 同一节点同时最多 maxPagesPerNode 个页面（首版默认 1）；
 * - 等待槽位期间收到取消信号会立即退出队列并返回 null，不占用槽位。
 */
export interface BrowserPageGateOptions {
  maxPages: number;
  maxPagesPerNode: number;
}

export interface BrowserPageGateStats {
  maxPages: number;
  maxPagesPerNode: number;
  activePages: number;
  queuedWaiters: number;
  maxActivePagesObserved: number;
  maxActivePerNodeObserved: number;
  maxQueuedWaitersObserved: number;
  totalAcquired: number;
}

interface PageWaiter {
  nodeKey: string;
  signal: AbortSignal | undefined;
  resolve: (release: (() => void) | null) => void;
  onAbort: (() => void) | null;
  settled: boolean;
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${label}必须为正整数`);
  }
  return value;
}

export class BrowserPageGate {
  readonly maxPages: number;
  readonly maxPagesPerNode: number;
  private readonly activeByNode = new Map<string, number>();
  private readonly waiters: PageWaiter[] = [];
  private activePages = 0;
  private maxActivePagesObserved = 0;
  private maxActivePerNodeObserved = 0;
  private maxQueuedWaitersObserved = 0;
  private totalAcquired = 0;

  constructor(options: BrowserPageGateOptions) {
    this.maxPages = assertPositiveInteger(options.maxPages, '浏览器并发');
    this.maxPagesPerNode = assertPositiveInteger(options.maxPagesPerNode, '单节点页面并发');
  }

  get stats(): BrowserPageGateStats {
    return {
      maxPages: this.maxPages,
      maxPagesPerNode: this.maxPagesPerNode,
      activePages: this.activePages,
      queuedWaiters: this.waiters.length,
      maxActivePagesObserved: this.maxActivePagesObserved,
      maxActivePerNodeObserved: this.maxActivePerNodeObserved,
      maxQueuedWaitersObserved: this.maxQueuedWaitersObserved,
      totalAcquired: this.totalAcquired,
    };
  }

  private canAcquire(nodeKey: string): boolean {
    if (this.activePages >= this.maxPages) return false;
    return (this.activeByNode.get(nodeKey) ?? 0) < this.maxPagesPerNode;
  }

  private grant(nodeKey: string): () => void {
    this.activePages += 1;
    const perNode = (this.activeByNode.get(nodeKey) ?? 0) + 1;
    this.activeByNode.set(nodeKey, perNode);
    this.totalAcquired += 1;
    if (this.activePages > this.maxActivePagesObserved) {
      this.maxActivePagesObserved = this.activePages;
    }
    if (perNode > this.maxActivePerNodeObserved) {
      this.maxActivePerNodeObserved = perNode;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activePages -= 1;
      const current = (this.activeByNode.get(nodeKey) ?? 1) - 1;
      if (current <= 0) this.activeByNode.delete(nodeKey);
      else this.activeByNode.set(nodeKey, current);
      this.drain();
    };
  }

  private drain(): void {
    for (let index = 0; index < this.waiters.length; ) {
      const waiter = this.waiters[index]!;
      if (waiter.settled) {
        this.waiters.splice(index, 1);
        continue;
      }
      if (!this.canAcquire(waiter.nodeKey)) {
        index += 1;
        continue;
      }
      this.waiters.splice(index, 1);
      waiter.settled = true;
      if (waiter.signal !== undefined && waiter.onAbort !== null) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      waiter.resolve(this.grant(waiter.nodeKey));
    }
  }

  /** 申请一个页面槽位；已被取消时立即返回 null。 */
  acquire(nodeKey: string, signal?: AbortSignal): Promise<(() => void) | null> {
    if (signal?.aborted) return Promise.resolve(null);
    if (this.canAcquire(nodeKey)) return Promise.resolve(this.grant(nodeKey));
    return new Promise<(() => void) | null>((resolve) => {
      const waiter: PageWaiter = {
        nodeKey,
        signal,
        resolve,
        onAbort: null,
        settled: false,
      };
      if (signal !== undefined) {
        waiter.onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const position = this.waiters.indexOf(waiter);
          if (position >= 0) this.waiters.splice(position, 1);
          resolve(null);
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
      if (this.waiters.length > this.maxQueuedWaitersObserved) {
        this.maxQueuedWaitersObserved = this.waiters.length;
      }
    });
  }
}
