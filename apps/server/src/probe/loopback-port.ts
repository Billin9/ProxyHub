import net from 'node:net';

/** 探测隔离使用的回环端口分配与监听探活工具。 */

export type LoopbackPortProbe = (host: string) => Promise<number>;

const defaultProbe: LoopbackPortProbe = async (host) => {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, host);
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error('无法分配回环端口');
  }
  return port;
};

/**
 * 回环端口分配器：已分配端口在释放前不会被重复分配；
 * 释放失败或无法确认连接已关闭的端口进入隔离集合，之后永不复用。
 */
export class LoopbackPortAllocator {
  private readonly host: string;
  private readonly probe: LoopbackPortProbe;
  private readonly used = new Set<number>();
  private readonly quarantined = new Set<number>();

  constructor(options: { host?: string; reserved?: Iterable<number>; probe?: LoopbackPortProbe } = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.probe = options.probe ?? defaultProbe;
    for (const port of options.reserved ?? []) {
      this.used.add(port);
    }
  }

  async allocate(): Promise<number> {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const port = await this.probe(this.host);
      if (!this.used.has(port) && !this.quarantined.has(port)) {
        this.used.add(port);
        return port;
      }
    }
    throw new Error('无法分配未占用且未隔离的回环端口');
  }

  /** 占用一个已知端口（如内部控制器或 DNS 守卫端口）。 */
  reserve(port: number): void {
    if (this.quarantined.has(port)) {
      throw new Error('端口已处于隔离状态，不能占用');
    }
    this.used.add(port);
  }

  /** 释放端口，允许后续复用。 */
  release(port: number): void {
    this.used.delete(port);
  }

  /** 永久隔离端口（旧连接未确认关闭时拒绝复用）。 */
  quarantine(port: number): void {
    this.used.delete(port);
    this.quarantined.add(port);
  }

  isUsed(port: number): boolean {
    return this.used.has(port);
  }

  isQuarantined(port: number): boolean {
    return this.quarantined.has(port);
  }

  get quarantinedPorts(): number[] {
    return [...this.quarantined].sort((a, b) => a - b);
  }
}

/** 申请一个当前空闲的回环端口。 */
export async function allocateLoopbackPort(host = '127.0.0.1'): Promise<number> {
  return defaultProbe(host);
}

/** 探测回环监听端口是否已接受连接（用来确认 Mihomo 监听器已实际建立）。 */
export async function checkLoopbackListener(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}
