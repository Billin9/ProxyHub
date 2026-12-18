import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { LoopbackPortAllocator } from '../src/probe/loopback-port.ts';
import { NodeBindingManager } from '../src/probe/node-binding-manager.ts';
import {
  probeNodeIsolated,
  requestViaHttpProxy,
  type IsolatedProbeRequest,
  type WebProbeContext,
  type WebProbeResultLike,
} from '../src/probe/probe-attribution.ts';
import { evaluateRankingEligibility } from '../src/ranking/eligibility.ts';
import { FAKE_CONTROLLER_PORT, FAKE_GUARD_DNS_PORT, FakeProbeKernel, makeConnection } from './helpers/fake-probe-kernel.ts';
import {
  createStubProxyListenerKit,
  type StubNodeBehavior,
  type StubProxyListenerKit,
} from './helpers/stub-proxy-listener.ts';

function stubWebRun(): (context: WebProbeContext) => Promise<WebProbeResultLike> {
  return async (context) => {
    const port = Number(new URL(context.proxyUrl).port);
    const response = await requestViaHttpProxy({
      proxyPort: port,
      url: 'http://stub.invalid/stub/gemini',
      timeoutMs: 3_000,
      signal: context.signal,
    });
    if (!response.ok) {
      return {
        verdict: {
          kind: 'unknown',
          reason: response.kind === 'timeout' ? 'timeout' : 'load_failed',
          observedAt: new Date().toISOString(),
        },
        evidence: { durationMs: response.durationMs, usedProxy: true, httpStatus: null },
      };
    }
    const restricted = response.body.includes('SIMULATED_RESTRICTED');
    return {
      verdict: {
        kind: restricted ? 'restricted' : 'accessible',
        reason: restricted ? 'region_unsupported' : null,
        observedAt: new Date().toISOString(),
      },
      evidence: {
        durationMs: response.durationMs,
        usedProxy: true,
        httpStatus: response.statusCode,
      },
    };
  };
}

function probeRequest(overrides: Partial<IsolatedProbeRequest> = {}): IsolatedProbeRequest {
  return {
    egress: {
      url: 'http://stub.invalid/stub/ip',
      timeoutMs: 2_000,
      requireProbeIdEcho: true,
    },
    latency: { url: 'http://stub.invalid/stub/delay', timeoutMs: 1_000 },
    web: { run: stubWebRun() },
    monitorIntervalMs: 20,
    ...overrides,
  };
}

interface Harness {
  kernel: FakeProbeKernel;
  allocator: LoopbackPortAllocator;
  manager: NodeBindingManager;
  kit: StubProxyListenerKit;
  cleanup: () => Promise<void>;
}

function createHarness(
  behaviors: Map<string, StubNodeBehavior>,
  options: { delays?: Map<string, number | null> } = {},
): Harness {
  const kit = createStubProxyListenerKit(behaviors);
  const kernel = new FakeProbeKernel({ createListener: kit.factory });
  for (const [proxyName, ms] of options.delays ?? []) {
    if (ms === null) {
      kernel.controllerState.delays.set(proxyName, {
        state: 'failed',
        httpStatus: 504,
        reason: 'timeout',
      });
    } else {
      kernel.controllerState.delays.set(proxyName, { state: 'measured', ms });
    }
  }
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

function nodeA(): { nodeId: string; proxy: Record<string, unknown> } {
  return {
    nodeId: 'node-a',
    proxy: {
      type: 'ss',
      server: '93.184.216.34',
      port: 443,
      cipher: 'aes-128-gcm',
      password: 'secret-a',
    },
  };
}

function nodeB(): { nodeId: string; proxy: Record<string, unknown> } {
  return {
    nodeId: 'node-b',
    proxy: {
      type: 'ss',
      server: '93.184.216.35',
      port: 443,
      cipher: 'aes-128-gcm',
      password: 'secret-b',
    },
  };
}

test('单节点归属记录：出口前后、页面与延迟均记录到同一绑定与独立 probe_id', async () => {
  const behaviors = new Map<string, StubNodeBehavior>([
    ['node-a', { exitIp: '203.0.113.210', pageKind: 'accessible' }],
  ]);
  const harness = createHarness(behaviors, { delays: new Map([['phprobe_node_1', 42]]) });
  try {
    const result = await probeNodeIsolated(harness.manager, nodeA(), {
      ...probeRequest(),
      resolveRegion: async () => 'JP',
    });

    assert.equal(result.attribution, 'verified');
    assert.deepEqual(result.unknownReasons, []);
    assert.equal(result.error, null);
    assert.equal(result.releaseError, null);
    assert.equal(result.release?.staleConnections, 0);
    assert.equal(result.release?.closedConnections, 0);
    assert.equal(result.binding?.proxyName, 'phprobe_node_1');
    assert.equal(result.binding?.listenerName, 'phprobe_in_1');
    assert.equal(typeof result.binding?.listenerPort, 'number');

    assert.deepEqual(result.egress, {
      state: 'observed',
      beforeIp: '203.0.113.210',
      afterIp: '203.0.113.210',
      regionCode: 'jp',
    });
    assert.deepEqual(result.latency, { state: 'measured', ms: 42 });
    assert.equal(result.web?.kind, 'accessible');
    assert.equal(result.web?.reason, null);
    assert.equal(result.egressIps.before, '203.0.113.210');
    assert.equal(result.egressIps.after, '203.0.113.210');

    assert.deepEqual(
      result.records.map((record) => [record.kind, record.phase]),
      [
        ['egress', 'before'],
        ['web', null],
        ['egress', 'after'],
        ['latency', null],
      ],
    );
    for (const record of result.records) {
      assert.equal(record.attribution, 'verified', `${record.kind}/${record.phase}`);
      assert.equal(record.nodeId, 'node-a');
      assert.equal(record.leaseId, result.binding?.leaseId);
      assert.equal(record.proxyName, 'phprobe_node_1');
      assert.equal(record.listenerPort, result.binding?.listenerPort);
      assert.equal(record.configVersion, result.binding?.configVersion);
      assert.deepEqual(record.unknownReasons, []);
      assert.equal(record.error, null);
    }
    const egressRecords = result.records.filter((record) => record.kind === 'egress');
    assert.equal(egressRecords.length, 2);
    assert.notEqual(egressRecords[0]?.probeId, egressRecords[1]?.probeId);
    assert.equal(egressRecords.every((record) => record.probeIdEchoed === true), true);
    assert.equal(result.records.find((record) => record.kind === 'latency')?.measuredDelayMs, 42);

    // 计时字段：出口查询、网页耗时、延迟墙钟与 Mihomo 延迟分别记录。
    assert.equal(typeof result.timing.egressBeforeMs, 'number');
    assert.equal(typeof result.timing.egressAfterMs, 'number');
    assert.equal(typeof result.timing.webMs, 'number');
    assert.equal(typeof result.timing.latencyWallMs, 'number');
    assert.equal(result.timing.mihomoLatencyMs, 42);
    assert.equal(result.timing.totalMs >= 0, true);

    // 请求确实通过该绑定监听器发出，响应 probe_id 与记录一致。
    const ipRequests = harness.kit.requests.filter((request) => request.path === '/stub/ip');
    assert.equal(ipRequests.length, 2);
    assert.equal(ipRequests.every((request) => request.nodeId === 'node-a'), true);
    assert.equal(ipRequests.every((request) => request.listenerPort === result.binding?.listenerPort), true);
    assert.deepEqual(
      ipRequests.map((request) => request.probeId).sort(),
      egressRecords.map((record) => record.probeId).sort(),
    );
    assert.equal(harness.kit.requests.filter((request) => request.path === '/stub/gemini').length, 1);
    assert.equal(harness.kernel.controllerState.delayCalls.length, 1);
    assert.equal(
      harness.kernel.controllerState.delayCalls[0]?.proxyName,
      result.binding?.proxyName,
    );
    assert.equal(result.timing.egressBeforeMs, result.records[0]?.durationMs);
    assert.equal(harness.manager.activeBindings.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test('预筛只在绑定仍有效且发生重载时重试瞬时失败', async (t) => {
  for (const scenario of ['transient', 'timeout', 'proxy_missing', 'binding_lost', 'cancelled'] as const) {
    await t.test(scenario, async () => {
      const harness = createHarness(new Map([['node-a', { exitIp: '203.0.113.210' }]]));
      const abort = new AbortController();
      let other: Awaited<ReturnType<NodeBindingManager['acquireNode']>> | undefined;
      const proxyNames: string[] = [];
      try {
        harness.kernel.controller.measureDelay = async (proxyName, request) => {
          proxyNames.push(proxyName);
          assert.equal(request.timeoutMs, 800);
          if (proxyNames.length > 1) return { state: 'measured', ms: 32 };
          other = await harness.manager.acquireNode(nodeB());
          if (scenario === 'cancelled') {
            abort.abort();
            return { state: 'measured', ms: 32 };
          }
          if (scenario === 'binding_lost') {
            harness.kernel.controllerState.rules = [];
            return { state: 'measured', ms: 32 };
          }
          return scenario === 'transient'
            ? { state: 'failed', httpStatus: 503, reason: 'proxy_error' }
            : { state: 'failed', httpStatus: null, reason: scenario };
        };
        const result = await probeNodeIsolated(harness.manager, nodeA(), probeRequest({
          signal: abort.signal,
          monitorIntervalMs: 0,
          latency: { url: 'http://stub.invalid/stub/delay', timeoutMs: 800, prefilterMaxMs: 1000 },
        }));
        assert.ok(result.release?.released);
        assert.ok(proxyNames.every((name) => name === result.binding?.proxyName));
        if (scenario === 'transient') {
          assert.equal(proxyNames.length, 2);
          assert.equal(result.records[0]?.attempts, 2);
          assert.deepEqual(result.latency, { state: 'measured', ms: 32 });
          assert.equal(result.web?.kind, 'accessible');
        } else {
          assert.equal(proxyNames.length, 1);
          assert.equal(result.prefilterRejection, 'latency_failed');
          assert.equal(result.web, null);
          assert.deepEqual(result.records.map((record) => record.kind), ['latency']);
          assert.deepEqual(result.latency, { state: 'failed' });
          assert.equal(harness.kit.requests.length, 0);
          if (scenario === 'cancelled' || scenario === 'binding_lost') assert.equal(result.attribution, 'unknown');
        }
      } finally {
        if (other) await harness.manager.releaseBinding(other);
        await harness.cleanup();
      }
    });
  }
});

test('两个受控出口交错探测：A/B 各自绑定、出口、页面与延迟互不串线', async () => {
  const behaviors = new Map<string, StubNodeBehavior>([
    ['node-a', { exitIp: '203.0.113.210', pageKind: 'accessible', delayMs: 25 }],
    ['node-b', { exitIp: '203.0.113.211', pageKind: 'restricted', delayMs: 25 }],
  ]);
  const harness = createHarness(behaviors, {
    delays: new Map([
      ['phprobe_node_1', 42],
      ['phprobe_node_2', 77],
    ]),
  });
  try {
    const [resultA, resultB] = await Promise.all([
      probeNodeIsolated(harness.manager, nodeA(), probeRequest()),
      probeNodeIsolated(harness.manager, nodeB(), probeRequest()),
    ]);

    assert.equal(resultA.attribution, 'verified');
    assert.equal(resultB.attribution, 'verified');
    assert.notEqual(resultA.binding?.listenerPort, resultB.binding?.listenerPort);
    assert.notEqual(resultA.binding?.proxyName, resultB.binding?.proxyName);
    assert.notEqual(resultA.binding?.leaseId, resultB.binding?.leaseId);

    assert.deepEqual(resultA.egress, {
      state: 'observed',
      beforeIp: '203.0.113.210',
      afterIp: '203.0.113.210',
      regionCode: null,
    });
    assert.deepEqual(resultB.egress, {
      state: 'observed',
      beforeIp: '203.0.113.211',
      afterIp: '203.0.113.211',
      regionCode: null,
    });
    assert.equal(resultA.web?.kind, 'accessible');
    assert.equal(resultB.web?.kind, 'restricted');
    assert.equal(resultB.web?.reason, 'region_unsupported');
    assert.equal(resultA.records.find((record) => record.kind === 'latency')?.measuredDelayMs, 42);
    assert.equal(resultB.records.find((record) => record.kind === 'latency')?.measuredDelayMs, 77);
    assert.deepEqual(resultA.latency, { state: 'measured', ms: 42 });
    assert.deepEqual(resultB.latency, { state: 'measured', ms: 77 });

    const aRecords = resultA.records.filter((record) => record.kind === 'egress');
    const bRecords = resultB.records.filter((record) => record.kind === 'egress');
    for (const record of [...aRecords, ...bRecords]) {
      assert.equal(record.attribution, 'verified');
      assert.equal(record.probeIdEchoed, true);
    }
    const aProbeIds = new Set(aRecords.map((record) => record.probeId));
    const bProbeIds = new Set(bRecords.map((record) => record.probeId));
    assert.equal([...aProbeIds].some((id) => bProbeIds.has(id)), false);

    const aRequests = harness.kit.requests.filter((request) => request.nodeId === 'node-a');
    const bRequests = harness.kit.requests.filter((request) => request.nodeId === 'node-b');
    assert.equal(aRequests.length, 3);
    assert.equal(bRequests.length, 3);
    assert.equal(aRequests.every((request) => request.listenerPort === resultA.binding?.listenerPort), true);
    assert.equal(bRequests.every((request) => request.listenerPort === resultB.binding?.listenerPort), true);
    assert.equal(
      aRequests.filter((request) => request.path === '/stub/ip').every((request) => aProbeIds.has(request.probeId)),
      true,
    );
    assert.equal(
      bRequests.filter((request) => request.path === '/stub/ip').every((request) => bProbeIds.has(request.probeId)),
      true,
    );
    // 两组探测的请求分布在各自监听器上，且都经受控出口返回。
    assert.equal(harness.kit.requests.length, 6);
    assert.equal(new Set(harness.kit.requests.map((request) => request.nodeId)).size, 2);
    assert.equal(harness.manager.activeBindings.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test('页面可访问但出口漂移/地区未知/延迟失败只影响排名资格，不误报访问受限', async () => {
  // 1) 出口漂移：前后两次观测不同。
  const drift = createHarness(
    new Map([['node-a', { exitIp: '203.0.113.210', exitIpSequence: ['203.0.113.210', '203.0.113.212'], pageKind: 'accessible' }]]),
    { delays: new Map([['phprobe_node_1', 30]]) },
  );
  try {
    const result = await probeNodeIsolated(drift.manager, nodeA(), {
      ...probeRequest(),
      resolveRegion: async () => 'jp',
    });
    assert.equal(result.attribution, 'verified');
    assert.equal(result.web?.kind, 'accessible');
    assert.deepEqual(result.egress, {
      state: 'observed',
      beforeIp: '203.0.113.210',
      afterIp: '203.0.113.212',
      regionCode: 'jp',
    });
    assert.deepEqual(result.latency, { state: 'measured', ms: 30 });
    assert.deepEqual(
      evaluateRankingEligibility({
        web: result.web,
        egress: result.egress,
        latency: result.latency,
      }),
      { state: 'unconfirmed', reason: 'egress_changed' },
    );
  } finally {
    await drift.cleanup();
  }

  // 2) 地区不足：出口 IP 一致但地区解析缺失。
  const region = createHarness(
    new Map([['node-a', { exitIp: '203.0.113.210', pageKind: 'accessible' }]]),
    { delays: new Map([['phprobe_node_1', 30]]) },
  );
  try {
    const result = await probeNodeIsolated(region.manager, nodeA(), {
      ...probeRequest(),
      resolveRegion: async () => null,
    });
    assert.equal(result.attribution, 'verified');
    assert.equal(result.web?.kind, 'accessible');
    assert.deepEqual(result.egress, {
      state: 'observed',
      beforeIp: '203.0.113.210',
      afterIp: '203.0.113.210',
      regionCode: null,
    });
    assert.deepEqual(
      evaluateRankingEligibility({
        web: result.web,
        egress: result.egress,
        latency: result.latency,
      }),
      { state: 'unconfirmed', reason: 'region_unknown' },
    );
  } finally {
    await region.cleanup();
  }

  // 3) 延迟失败：Mihomo 延迟超时，网页结论仍保留。
  const latency = createHarness(
    new Map([['node-a', { exitIp: '203.0.113.210', pageKind: 'accessible' }]]),
    { delays: new Map([['phprobe_node_1', null]]) },
  );
  try {
    const result = await probeNodeIsolated(latency.manager, nodeA(), {
      ...probeRequest(),
      resolveRegion: async () => 'jp',
    });
    assert.equal(result.attribution, 'verified');
    assert.equal(result.web?.kind, 'accessible');
    assert.deepEqual(result.egress, {
      state: 'observed',
      beforeIp: '203.0.113.210',
      afterIp: '203.0.113.210',
      regionCode: 'jp',
    });
    assert.deepEqual(result.latency, { state: 'failed' });
    assert.equal(result.timing.mihomoLatencyMs, null);
    assert.equal(result.timing.latencyWallMs !== null, true);
    assert.equal(result.records.find((record) => record.kind === 'latency')?.attribution, 'verified');
    assert.deepEqual(
      evaluateRankingEligibility({
        web: result.web,
        egress: result.egress,
        latency: result.latency,
      }),
      { state: 'unconfirmed', reason: 'latency_failed' },
    );
  } finally {
    await latency.cleanup();
  }
});

test('probe_id 不匹配或缺失时归属不明：停止后续外连，全部记未知', async () => {
  for (const [mode, reason] of [
    ['wrong', 'probe_id_mismatch'],
    ['omit', 'probe_id_missing'],
  ] as const) {
    const behaviors = new Map<string, StubNodeBehavior>([
      ['node-a', { exitIp: '203.0.113.210', pageKind: 'accessible', probeIdMode: mode }],
    ]);
    const harness = createHarness(behaviors, { delays: new Map([['phprobe_node_1', 30]]) });
    try {
      let webRan = false;
      const result = await probeNodeIsolated(harness.manager, nodeA(), {
        ...probeRequest(),
        egress: {
          url: 'http://stub.invalid/stub/ip',
          timeoutMs: 2_000,
          requireProbeIdEcho: true,
        },
        web: {
          run: async (context) => {
            webRan = true;
            return stubWebRun()(context);
          },
        },
      });
      assert.equal(result.attribution, 'unknown', mode);
      assert.equal(result.records.length, 1);
      const record = result.records[0]!;
      assert.equal(record.kind, 'egress');
      assert.equal(record.phase, 'before');
      assert.equal(record.attribution, 'unknown');
      assert.equal(record.unknownReasons.includes(reason), true);
      assert.equal(record.exitIp, '203.0.113.210');
      assert.equal(result.unknownReasons.includes(reason), true);
      assert.equal(webRan, false, '归属失败后不应启动页面探测');
      assert.equal(harness.kit.requests.length, 1, '只允许一次出口查询');
      assert.equal(harness.kernel.controllerState.delayCalls.length, 0);
      assert.deepEqual(result.egress, { state: 'unverifiable' });
      assert.deepEqual(result.latency, { state: 'failed' });
      assert.equal(result.web?.kind, 'unknown');
      assert.equal(result.web?.reason, 'load_failed');
      assert.equal(harness.manager.activeBindings.length, 0);
      assert.equal(result.release?.staleConnections, 0);
    } finally {
      await harness.cleanup();
    }
  }

  // 通用出口接口不回显 probe_id 时，默认按绑定有效性与响应出口 IP 归属。
  const generic = createHarness(
    new Map([['node-a', { exitIp: '203.0.113.210', pageKind: 'accessible', probeIdMode: 'omit' }]]),
    { delays: new Map([['phprobe_node_1', 30]]) },
  );
  try {
    const result = await probeNodeIsolated(generic.manager, nodeA(), {
      ...probeRequest(),
      egress: { url: 'http://stub.invalid/stub/ip', timeoutMs: 2_000 },
    });
    assert.equal(result.attribution, 'verified');
    assert.equal(result.records.filter((record) => record.kind === 'egress').every((record) => record.probeIdEchoed === false), true);
    assert.deepEqual(result.egress, {
      state: 'observed',
      beforeIp: '203.0.113.210',
      afterIp: '203.0.113.210',
      regionCode: null,
    });
  } finally {
    await generic.cleanup();
  }
});

test('出口超时与迟到响应被丢弃，不写入后续探测结果', async () => {
  const behaviors = new Map<string, StubNodeBehavior>([
    ['node-a', { exitIp: '203.0.113.210', pageKind: 'accessible', delayMs: 160 }],
  ]);
  const harness = createHarness(behaviors, {
    delays: new Map([
      ['phprobe_node_1', 30],
      ['phprobe_node_2', 31],
    ]),
  });
  try {
    const first = await probeNodeIsolated(harness.manager, nodeA(), {
      ...probeRequest(),
      egress: { url: 'http://stub.invalid/stub/ip', timeoutMs: 40, requireProbeIdEcho: true },
      web: undefined,
    });
    assert.equal(first.attribution, 'unknown');
    assert.equal(first.records.length, 1);
    assert.equal(first.records[0]?.attribution, 'unknown');
    assert.equal(first.records[0]?.unknownReasons.includes('request_timeout'), true);
    assert.equal(first.timing.egressBeforeMs !== null && first.timing.egressBeforeMs < 160, true);
    assert.deepEqual(first.egress, { state: 'unverifiable' });
    assert.deepEqual(first.latency, { state: 'failed' });

    // 等待迟到响应到达（服务端延迟 160ms），其内容不得出现在任何记录中。
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(harness.kit.requests.length, 1);
    assert.equal(harness.manager.activeBindings.length, 0);

    // 第二个节点（新的绑定与新的 probe_id）正常完成，记录不受迟到响应污染。
    const secondBehavior = harness.kit.behaviorOf('node-b');
    assert.equal(secondBehavior, undefined);
    behaviors.set('node-b', { exitIp: '203.0.113.211', pageKind: 'accessible', delayMs: 0 });
    const second = await probeNodeIsolated(harness.manager, nodeB(), {
      ...probeRequest(),
      web: undefined,
    });
    assert.equal(second.attribution, 'verified');
    assert.deepEqual(second.egress, {
      state: 'observed',
      beforeIp: '203.0.113.211',
      afterIp: '203.0.113.211',
      regionCode: null,
    });
    const secondProbeIds = second.records
      .filter((record) => record.kind === 'egress')
      .map((record) => record.probeId);
    assert.equal(new Set(secondProbeIds).size, 2);
    const lateProbeId = first.records[0]?.probeId;
    assert.equal(secondProbeIds.includes(lateProbeId ?? ''), false);
    assert.equal(second.release?.staleConnections, 0);
  } finally {
    await harness.cleanup();
  }
});

test('requestViaHttpProxy：超时销毁连接、迟到响应忽略、取消与错误路径', async () => {
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://stub.invalid').pathname;
    if (pathname === '/slow') {
      const timer = setTimeout(() => {
        if (!response.destroyed) response.writeHead(200).end('late');
      }, 150);
      timer.unref?.();
      return;
    }
    if (pathname === '/error') {
      response.writeHead(503).end('unavailable');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ path: pathname }));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const ok = await requestViaHttpProxy({
      proxyPort: port,
      url: 'http://stub.invalid/ok',
      timeoutMs: 1_000,
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.statusCode, 200);
      assert.equal(JSON.parse(ok.body)['path'], '/ok');
    }

    const error = await requestViaHttpProxy({
      proxyPort: port,
      url: 'http://stub.invalid/error',
      timeoutMs: 1_000,
    });
    assert.equal(error.ok, true);
    if (error.ok) assert.equal(error.statusCode, 503);

    const timedOut = await requestViaHttpProxy({
      proxyPort: port,
      url: 'http://stub.invalid/slow',
      timeoutMs: 40,
    });
    assert.equal(timedOut.ok, false);
    if (!timedOut.ok) {
      assert.equal(timedOut.kind, 'timeout');
      assert.equal(timedOut.durationMs < 150, true);
    }

    const controller = new AbortController();
    const abortPromise = requestViaHttpProxy({
      proxyPort: port,
      url: 'http://stub.invalid/slow',
      timeoutMs: 2_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    const aborted = await abortPromise;
    assert.equal(aborted.ok, false);
    if (!aborted.ok) assert.equal(aborted.kind, 'aborted');

    const invalidHost = await requestViaHttpProxy({
      proxyPort: port,
      proxyHost: '10.0.0.1',
      url: 'http://stub.invalid/ok',
    });
    assert.equal(invalidHost.ok, false);
    if (!invalidHost.ok) assert.equal(invalidHost.kind, 'network');

    const badUrl = await requestViaHttpProxy({ proxyPort: port, url: 'ftp://stub.invalid/file' });
    assert.equal(badUrl.ok, false);
    if (!badUrl.ok) assert.equal(badUrl.kind, 'network');

    // 等待迟到响应窗口结束，确认没有未处理的异常。
    await new Promise((resolve) => setTimeout(resolve, 180));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('页面探测期间策略丢失：监听器连接被关闭、信号中止并归未知，不误报受限', async () => {
  let abortedObserved = false;
  let harnessKernel: FakeProbeKernel;
  const behaviors = new Map<string, StubNodeBehavior>([
    [
      'node-a',
      {
        exitIp: '203.0.113.210',
        pageKind: 'accessible',
        delayMs: 180,
        onRequest: (info) => {
          if (info.path !== '/stub/gemini') return;
          // 模拟页面请求进行中外部配置重载：策略丢失，同时存在一条长连接。
          harnessKernel.controllerState.connections.push(
            makeConnection('long-tunnel', info.listenerPort, {
              inboundName: 'external',
              inboundPort: String(info.listenerPort),
            }),
          );
          const timer = setTimeout(() => {
            harnessKernel.controllerState.rules = [];
          }, 25);
          timer.unref?.();
        },
      },
    ],
  ]);
  const kit = createStubProxyListenerKit(behaviors);
  harnessKernel = new FakeProbeKernel({ createListener: kit.factory });
  harnessKernel.controllerState.delays.set('phprobe_node_1', { state: 'measured', ms: 40 });
  const allocator = new LoopbackPortAllocator({
    reserved: [FAKE_CONTROLLER_PORT, FAKE_GUARD_DNS_PORT],
  });
  const manager = new NodeBindingManager({
    kernel: harnessKernel,
    portAllocator: allocator,
    closeWaitMs: 120,
    closePollIntervalMs: 20,
    listenerReadyTimeoutMs: 1_000,
  });
  try {
    const result = await probeNodeIsolated(manager, nodeA(), {
      ...probeRequest(),
      monitorIntervalMs: 10,
      web: {
        run: async (context) => {
          const base = stubWebRun();
          const webResult = await base(context);
          abortedObserved = context.signal.aborted;
          return webResult;
        },
      },
    });
    assert.equal(result.attribution, 'unknown');
    assert.equal(abortedObserved, true, '归属失效时应触发取消信号');
    assert.equal(result.web?.kind, 'unknown');
    assert.equal(result.web?.reason, 'load_failed');
    assert.deepEqual(result.egress, { state: 'unverifiable' });
    assert.deepEqual(result.latency, { state: 'failed' });
    assert.equal(result.records.length, 2, '仅出口前查询与页面步骤，之后停止外连');
    assert.deepEqual(
      result.records.map((record) => [record.kind, record.attribution]),
      [
        ['egress', 'verified'],
        ['web', 'unknown'],
      ],
    );
    assert.equal(harnessKernel.controllerState.delayCalls.length, 0);
    assert.equal(
      harnessKernel.controllerState.connections.some((connection) => connection.id === 'long-tunnel'),
      false,
      '归属失效后应主动关闭该监听器上的连接',
    );
    assert.equal(harnessKernel.events.includes('closeConnection:long-tunnel'), true);
    assert.equal(harnessKernel.events.filter((event) => event.startsWith('closeConnection:')).length >= 1, true);
    // 释放时重载我方配置恢复 MATCH,REJECT，管理器可继续工作。
    assert.equal(result.releaseError, null);
    assert.equal(manager.failed, false);
    assert.equal(harnessKernel.currentListenerConfig().length, 0);
  } finally {
    await harnessKernel.stop();
    await kit.closeAll();
  }
});

test('其他节点绑定触发配置重载时的瞬时 502 会等待配置稳定并重试一次', async () => {
  let harness: Harness;
  let extraBinding: Awaited<ReturnType<NodeBindingManager['acquireNode']>> | null = null;
  let ipRequestCount = 0;
  const behaviors = new Map<string, StubNodeBehavior>([
    [
      'node-a',
      {
        exitIp: '203.0.113.210',
        pageKind: 'accessible',
        onRequest: async (info) => {
          if (info.path !== '/stub/ip') return;
          ipRequestCount += 1;
          const behavior = behaviors.get('node-a');
          if (ipRequestCount === 1 && behavior) {
            // 模拟请求进入时另一节点正在绑定（配置重载窗口）。
            extraBinding = await harness.manager.acquireNode({
              nodeId: 'node-c',
              proxy: {
                type: 'ss',
                server: '93.184.216.36',
                port: 443,
                cipher: 'aes-128-gcm',
                password: 'secret-c',
              },
            });
            behavior.responseStatus = 502;
          } else if (behavior) {
            behavior.responseStatus = 200;
          }
        },
      },
    ],
    ['node-c', { exitIp: '203.0.113.212', pageKind: 'accessible' }],
  ]);
  harness = createHarness(behaviors, {
    delays: new Map([
      ['phprobe_node_1', 33],
      ['phprobe_node_2', 44],
    ]),
  });
  try {
    const result = await probeNodeIsolated(harness.manager, nodeA(), {
      ...probeRequest(),
      web: undefined,
    });
    assert.equal(result.attribution, 'verified');
    assert.equal(result.error, null);
    assert.deepEqual(result.egress, {
      state: 'observed',
      beforeIp: '203.0.113.210',
      afterIp: '203.0.113.210',
      regionCode: null,
    });
    const beforeRecord = result.records.find(
      (record) => record.kind === 'egress' && record.phase === 'before',
    );
    assert.equal(beforeRecord?.attempts, 2);
    assert.equal(beforeRecord?.previousProbeIds.length, 1);
    assert.equal(beforeRecord?.attribution, 'verified');
    assert.notEqual(beforeRecord?.previousProbeIds[0], beforeRecord?.probeId);
    assert.equal(ipRequestCount, 3, '前出口两次尝试 + 后出口一次');
    assert.equal(
      harness.kit.requests.some((request) => request.probeId === beforeRecord?.previousProbeIds[0]),
      true,
    );
    assert.equal(
      harness.kit.requests.filter(
        (request) => request.path === '/stub/ip' && request.probeId === beforeRecord?.probeId,
      ).length,
      1,
    );
    const afterRecord = result.records.find(
      (record) => record.kind === 'egress' && record.phase === 'after',
    );
    assert.equal(afterRecord?.attempts, 1);
    assert.equal(result.release?.staleConnections, 0);
    const acquired = extraBinding;
    if (acquired) {
      const release = await harness.manager.releaseBinding(acquired);
      assert.equal(release.error, null);
    }
  } finally {
    await harness.cleanup();
  }
});

test('目标地址校验失败时不建立绑定、不发起任何外连，结果记为未知', async () => {
  const behaviors = new Map<string, StubNodeBehavior>();
  const harness = createHarness(behaviors);
  try {
    let webRan = false;
    const result = await probeNodeIsolated(harness.manager, {
      nodeId: 'private-node',
      proxy: {
        type: 'ss',
        server: '10.0.0.5',
        port: 443,
        cipher: 'aes-128-gcm',
        password: 'secret',
      },
    }, {
      ...probeRequest(),
      web: {
        run: async (context) => {
          webRan = true;
          return stubWebRun()(context);
        },
      },
    });
    assert.equal(result.attribution, 'unknown');
    assert.equal(result.binding, null);
    assert.equal(result.error?.code, 'target_blocked');
    assert.equal(result.error?.reason, 'private');
    assert.equal(result.release, null);
    assert.deepEqual(result.egress, { state: 'unverifiable' });
    assert.deepEqual(result.latency, { state: 'failed' });
    assert.equal(result.web?.kind, 'unknown');
    assert.equal(result.unknownReasons.includes('acquire:target_blocked'), true);
    assert.equal(webRan, false);
    assert.equal(harness.kit.requests.length, 0);
    assert.equal(harness.kernel.applyHistory.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test('监控停止后在途绑定校验不误判 listener_missing，已验证结果保持归属通过', async () => {
  const behaviors = new Map<string, StubNodeBehavior>([
    ['node-a', { exitIp: '203.0.113.210', pageKind: 'accessible' }],
  ]);
  const harness = createHarness(behaviors, { delays: new Map([['phprobe_node_1', 40]]) });
  try {
    const originalVerify = harness.manager.verifyBinding.bind(harness.manager);
    const originalRelease = harness.manager.releaseBinding.bind(harness.manager);
    let inPage = false;
    const pendingVerifications: Array<
      (value: Awaited<ReturnType<NodeBindingManager['verifyBinding']>>) => void
    > = [];
    let markPendingCreated!: () => void;
    const pendingCreated = new Promise<void>((resolve) => {
      markPendingCreated = resolve;
    });
    harness.manager.verifyBinding = (binding) => {
      if (inPage) {
        return new Promise((resolve) => {
          pendingVerifications.push(resolve);
          markPendingCreated();
        });
      }
      return originalVerify(binding);
    };
    harness.manager.releaseBinding = async (binding) => {
      const result = await originalRelease(binding);
      // 模拟后台监控在释放完成后才返回过期的 listener_missing 校验结果。
      for (const resolve of pendingVerifications.splice(0)) {
        resolve({ ok: false, reason: 'listener_missing', detail: null });
      }
      return result;
    };

    const result = await probeNodeIsolated(harness.manager, nodeA(), {
      ...probeRequest(),
      monitorIntervalMs: 5,
      web: {
        run: async (context) => {
          inPage = true;
          let timer: NodeJS.Timeout | null = null;
          try {
            await Promise.race([
              pendingCreated,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('等待后台绑定监控校验超时')), 1_000);
                timer.unref?.();
              }),
            ]);
          } finally {
            if (timer !== null) clearTimeout(timer);
          }
          inPage = false;
          return stubWebRun()(context);
        },
      },
    });

    assert.equal(pendingVerifications.length, 0);
    assert.equal(result.attribution, 'verified');
    assert.deepEqual(result.unknownReasons, []);
    assert.equal(result.web?.kind, 'accessible');
    assert.deepEqual(result.egress, {
      state: 'observed',
      beforeIp: '203.0.113.210',
      afterIp: '203.0.113.210',
      regionCode: null,
    });
    assert.deepEqual(result.latency, { state: 'measured', ms: 40 });
    assert.equal(result.records.length, 4);
    assert.equal(
      result.records.every((record) => record.attribution === 'verified'),
      true,
    );
  } finally {
    await harness.cleanup();
  }
});
