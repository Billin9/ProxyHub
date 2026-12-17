import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FakeListenerFactory } from './fake-probe-kernel.ts';
import type { MihomoProbeBindingSpec } from '../../src/probe/mihomo-config.ts';

/** 测试用受控出口：模拟挂在 Mihomo 独立监听器后面的节点出口与页面。 */
export interface StubNodeBehavior {
  /** 出口查询返回的 IP；`exitIpSequence` 非空时按请求顺序优先取用。 */
  exitIp: string;
  exitIpSequence?: string[];
  delayMs?: number;
  /** 页面返回类型，默认 accessible。 */
  pageKind?: 'accessible' | 'restricted';
  /** 响应状态码，默认 200。 */
  responseStatus?: number;
  /** probe_id 回显方式：默认 echo；omit 不回显；wrong 返回错误标识。 */
  probeIdMode?: 'echo' | 'omit' | 'wrong';
  onRequest?: (info: StubRequestInfo) => void | Promise<void>;
  /** 延迟响应处理结束（已写出或因连接已关闭而丢弃）后回调，用于确定性等待迟到回包窗口。 */
  onResponse?: (info: StubRequestInfo) => void;
}

export interface StubRequestInfo {
  nodeId: string;
  proxyName: string;
  listenerPort: number;
  method: string;
  path: string;
  url: string;
  probeId: string | null;
}

export interface StubProxyListenerKit {
  factory: FakeListenerFactory;
  requests: StubRequestInfo[];
  closedPorts: number[];
  behaviorOf: (nodeId: string) => StubNodeBehavior | undefined;
  closeAll: () => Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function createStubProxyListenerKit(
  behaviors: Map<string, StubNodeBehavior>,
): StubProxyListenerKit {
  const requests: StubRequestInfo[] = [];
  const closedPorts: number[] = [];
  const handles = new Map<number, () => Promise<void>>();
  const exitSequenceIndex = new Map<string, number>();

  const factory: FakeListenerFactory = async (port, spec) => {
    const sockets = new Set<import('node:net').Socket>();
    const server = http.createServer((request, response) => {
      let url = request.url ?? '/';
      let parsed: URL;
      try {
        parsed = new URL(url, 'http://stub.invalid');
      } catch {
        response.writeHead(400).end('bad url');
        return;
      }
      if (!/^https?:\/\//.test(url)) url = `http://stub.invalid${url}`;
      const probeIdHeader = request.headers['x-probe-id'];
      const probeId = Array.isArray(probeIdHeader)
        ? (probeIdHeader[0] ?? null)
        : (probeIdHeader ?? null);
      const info: StubRequestInfo = {
        nodeId: spec.nodeId,
        proxyName: spec.proxyName,
        listenerPort: port,
        method: request.method ?? 'GET',
        path: parsed.pathname,
        url,
        probeId,
      };
      requests.push(info);
      const behavior = behaviors.get(spec.nodeId);
      void (async () => {
        try {
          if (behavior?.onRequest) await behavior.onRequest(info);
          if (behavior?.delayMs && behavior.delayMs > 0) await sleep(behavior.delayMs);
          if (response.destroyed || response.writableEnded) return;
          const status = behavior?.responseStatus ?? 200;
          if (parsed.pathname === '/stub/ip') {
            let exitIp = behavior?.exitIp ?? '203.0.113.210';
            const sequence = behavior?.exitIpSequence;
            if (sequence && sequence.length > 0) {
              const index = exitSequenceIndex.get(spec.nodeId) ?? 0;
              exitSequenceIndex.set(spec.nodeId, index + 1);
              exitIp = sequence[Math.min(index, sequence.length - 1)] ?? exitIp;
            }
            const mode = behavior?.probeIdMode ?? 'echo';
            const payload: Record<string, unknown> = {
              simulated: true,
              exit_ip: exitIp,
            };
            if (mode === 'echo' && probeId !== null) payload['probe_id'] = probeId;
            if (mode === 'wrong') payload['probe_id'] = `wrong-${probeId ?? ''}`;
            response.writeHead(status, {
              'Content-Type': 'application/json; charset=utf-8',
              Connection: 'close',
            });
            response.end(JSON.stringify(payload));
            return;
          }
          if (parsed.pathname === '/stub/gemini') {
            const kind = behavior?.pageKind ?? 'accessible';
            const marker = kind === 'restricted' ? 'SIMULATED_RESTRICTED' : 'SIMULATED_ACCESSIBLE';
            response.writeHead(status, {
              'Content-Type': 'text/html; charset=utf-8',
              Connection: 'close',
            });
            response.end(
              `<!doctype html><html><head><title>Gemini</title></head><body data-kind="${marker}">${marker}</body></html>`,
            );
            return;
          }
          response.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            Connection: 'close',
          });
          response.end(JSON.stringify({ ok: true, path: parsed.pathname }));
        } catch {
          if (!response.destroyed) response.destroy();
        } finally {
          try {
            behavior?.onResponse?.(info);
          } catch {
            // 测试回调异常不影响监听器。
          }
        }
      })();
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    if (address.port !== port) {
      throw new Error(`测试监听器端口不一致：${address.port} != ${port}`);
    }
    const close = async (): Promise<void> => {
      closedPorts.push(port);
      handles.delete(port);
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };
    handles.set(port, close);
    return { port, close };
  };

  return {
    factory,
    requests,
    closedPorts,
    behaviorOf: (nodeId) => behaviors.get(nodeId),
    closeAll: async () => {
      for (const close of [...handles.values()]) {
        await close();
      }
      handles.clear();
    },
  };
}
