import { LoopbackPortAllocator } from '../../src/probe/loopback-port.ts';
import { NodeBindingManager } from '../../src/probe/node-binding-manager.ts';
import {
  requestViaHttpProxy,
  type AttributionRecord,
  type IsolatedProbeResult,
} from '../../src/probe/probe-attribution.ts';
import type { MihomoDelayOutcome } from '../../src/probe/mihomo-controller.ts';
import type { CandidateNode } from '../../src/nodes/index.ts';
import { parseProxyList } from '../../src/nodes/structure.ts';
import type { RawNode } from '../../src/storage/index.ts';
import type { PageProbe } from '../../src/pipeline/types.ts';
import {
  FAKE_CONTROLLER_PORT,
  FAKE_GUARD_DNS_PORT,
  FakeProbeKernel,
} from './fake-probe-kernel.ts';
import {
  createStubProxyListenerKit,
  type StubNodeBehavior,
  type StubProxyListenerKit,
} from './stub-proxy-listener.ts';

export const PIPELINE_T0 = '2026-12-17T00:00:00.000Z';

export interface CandidateBuildOptions {
  index: number;
  protocol?: 'ss' | 'hysteria2';
  name?: string;
  server?: string;
  password?: string;
}

/** 生成合法候选（默认公网保留测试 IP + 唯一端口，确保 nodeKey 稳定且可通过目标校验）。 */
export function makeCandidate(sourceId: string, options: CandidateBuildOptions): CandidateNode {
  const protocol = options.protocol ?? 'ss';
  const index = options.index;
  const entry =
    protocol === 'hysteria2'
      ? {
          name: options.name ?? `节点 ${index + 1}`,
          type: 'hysteria2',
          server: options.server ?? `93.184.216.${34 + index}`,
          port: 21000 + index,
          password: options.password ?? `fixture-secret-${index}`,
        }
      : {
          name: options.name ?? `节点 ${index + 1}`,
          type: 'ss',
          server: options.server ?? `93.184.216.${34 + index}`,
          port: 21000 + index,
          cipher: 'aes-128-gcm',
          password: options.password ?? `fixture-secret-${index}`,
        };
  const parsed = parseProxyList(sourceId, [entry]);
  if (!parsed.ok) {
    throw new Error(`测试候选构建失败：${parsed.message}`);
  }
  const node = parsed.nodes[0];
  if (!node) throw new Error('测试候选构建失败：无节点');
  return node;
}

export function rawNodeOf(candidate: CandidateNode): RawNode {
  return {
    nodeKey: candidate.nodeKey,
    name: candidate.name,
    protocol: candidate.protocol,
    server: candidate.server,
    port: candidate.port,
    connection: {
      type: candidate.protocol,
      server: candidate.server,
      port: candidate.port,
      ...candidate.params,
    },
  };
}

export function makeCandidates(
  sourceId: string,
  count: number,
  options: { startIndex?: number; protocol?: 'ss' | 'hysteria2' } = {},
): { candidates: CandidateNode[]; rawNodes: RawNode[] } {
  const start = options.startIndex ?? 0;
  const candidates: CandidateNode[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    candidates.push(
      makeCandidate(sourceId, {
        index: start + offset,
        ...(options.protocol !== undefined ? { protocol: options.protocol } : {}),
      }),
    );
  }
  return { candidates, rawNodes: candidates.map(rawNodeOf) };
}

export interface FakeProbeHarness {
  kernel: FakeProbeKernel;
  allocator: LoopbackPortAllocator;
  manager: NodeBindingManager;
  kit: StubProxyListenerKit;
  cleanup: () => Promise<void>;
}

export function createFakeProbeHarness(
  behaviors: Map<string, StubNodeBehavior>,
): FakeProbeHarness {
  const kit = createStubProxyListenerKit(behaviors);
  const kernel = new FakeProbeKernel({ createListener: kit.factory });
  const allocator = new LoopbackPortAllocator({
    reserved: [FAKE_CONTROLLER_PORT, FAKE_GUARD_DNS_PORT],
  });
  const manager = new NodeBindingManager({
    kernel,
    portAllocator: allocator,
    closeWaitMs: 120,
    closePollIntervalMs: 20,
    listenerReadyTimeoutMs: 1_000,
  });
  return {
    kernel,
    allocator,
    manager,
    kit,
    cleanup: async () => {
      await kernel.stop();
      await kit.closeAll();
    },
  };
}

/** 在节点首次请求时按当前活动绑定的内部代理名设置 Mihomo 延迟结果（绑定顺序不固定）。 */
export function bindNodeLatency(
  harness: FakeProbeHarness,
  behavior: StubNodeBehavior,
  outcome: MihomoDelayOutcome,
): void {
  const previous = behavior.onRequest;
  behavior.onRequest = async (info) => {
    const binding = harness.manager.activeBindings.find(
      (candidate) => candidate.nodeId === info.nodeId,
    );
    if (binding) {
      harness.kernel.controllerState.delays.set(binding.proxyName, outcome);
    }
    await previous?.(info);
  };
}

export const stubPageProbe: PageProbe = async ({ proxyUrl, signal, now }) => {
  const port = Number(new URL(proxyUrl).port);
  const response = await requestViaHttpProxy({
    proxyPort: port,
    url: 'http://stub.invalid/stub/gemini',
    timeoutMs: 3_000,
    signal,
  });
  if (!response.ok) {
    return {
      verdict: {
        kind: 'unknown',
        reason: response.kind === 'timeout' ? 'timeout' : 'load_failed',
        observedAt: now().toISOString(),
      },
      evidence: { durationMs: response.durationMs, usedProxy: true, httpStatus: null },
    };
  }
  const restricted = response.body.includes('SIMULATED_RESTRICTED');
  return {
    verdict: {
      kind: restricted ? 'restricted' : 'accessible',
      reason: restricted ? 'region_unsupported' : null,
      observedAt: now().toISOString(),
    },
    evidence: {
      durationMs: response.durationMs,
      usedProxy: true,
      httpStatus: response.statusCode,
    },
  };
};

/** 构造可注入探测后端的伪造归属结果（用于测试固定映射或内核失败场景）。 */
export function makeFakeIsolatedResult(
  nodeId: string,
  observedAt = '2026-12-17T00:00:01.000Z',
): IsolatedProbeResult {
  const record = (
    kind: AttributionRecord['kind'],
    phase: AttributionRecord['phase'],
    detail: { exitIp?: string | null; measuredDelayMs?: number | null } = {},
  ): AttributionRecord => ({
    kind,
    phase,
    nodeId,
    leaseId: 'lease-fake',
    probeId: `probe-${kind}-${phase ?? 'single'}`,
    proxyName: 'phprobe_node_1',
    listenerPort: 18001,
    configVersion: 1,
    startedAt: observedAt,
    finishedAt: observedAt,
    durationMs: 10,
    attribution: 'verified',
    unknownReasons: [],
    httpStatus: 200,
    exitIp: detail.exitIp ?? null,
    probeIdEchoed: kind === 'egress' ? true : null,
    measuredDelayMs: detail.measuredDelayMs ?? null,
    error: null,
    attempts: 1,
    previousProbeIds: [],
  });
  return {
    nodeId,
    attribution: 'verified',
    unknownReasons: [],
    egress: {
      state: 'observed',
      beforeIp: '203.0.113.210',
      afterIp: '203.0.113.210',
      regionCode: 'jp',
    },
    latency: { state: 'measured', ms: 45 },
    web: { kind: 'accessible', reason: null, observedAt },
    timing: {
      egressBeforeMs: 10,
      egressAfterMs: 10,
      webMs: 100,
      latencyWallMs: 10,
      mihomoLatencyMs: 45,
      totalMs: 150,
    },
    egressIps: { before: '203.0.113.210', after: '203.0.113.210' },
    records: [
      record('egress', 'before', { exitIp: '203.0.113.210' }),
      record('web', null),
      record('egress', 'after', { exitIp: '203.0.113.210' }),
      record('latency', null, { measuredDelayMs: 45 }),
    ],
    binding: null,
    release: null,
    releaseError: null,
    error: null,
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
  intervalMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error('等待条件超时');
    await sleep(intervalMs);
  }
}
