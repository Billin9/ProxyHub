import test from 'node:test';
import assert from 'node:assert/strict';
import { LoopbackPortAllocator, allocateLoopbackPort } from '../src/probe/loopback-port.ts';
import {
  NodeBindingError,
  NodeBindingManager,
  type NodeBindingManagerOptions,
  type ProbeNodeInput,
} from '../src/probe/node-binding-manager.ts';
import type { DnsResolver } from '../src/outbound/index.ts';
import {
  FAKE_CONTROLLER_PORT,
  FAKE_GUARD_DNS_PORT,
  FakeProbeKernel,
  makeConnection,
  type FakeKernelOptions,
} from './helpers/fake-probe-kernel.ts';

function createManager(options: {
  kernelOptions?: FakeKernelOptions;
  managerOptions?: Partial<NodeBindingManagerOptions>;
  reservedPorts?: number[];
} = {}): {
  kernel: FakeProbeKernel;
  allocator: LoopbackPortAllocator;
  manager: NodeBindingManager;
} {
  const kernel = new FakeProbeKernel(options.kernelOptions);
  const allocator = new LoopbackPortAllocator({
    reserved: [FAKE_CONTROLLER_PORT, FAKE_GUARD_DNS_PORT, ...(options.reservedPorts ?? [])],
  });
  const manager = new NodeBindingManager({
    kernel,
    portAllocator: allocator,
    closeWaitMs: 120,
    closePollIntervalMs: 20,
    listenerReadyTimeoutMs: 1000,
    ...options.managerOptions,
  });
  return { kernel, allocator, manager };
}

function nodeInput(
  nodeId = 'node-a',
  overrides: Record<string, unknown> = {},
): ProbeNodeInput {
  return {
    nodeId,
    proxy: {
      type: 'ss',
      server: '93.184.216.34',
      port: 443,
      cipher: 'aes-128-gcm',
      password: 'secret',
      ...overrides,
    },
  };
}

test('管理多个独立监听器绑定：释放只关闭该节点旧连接并移除其监听器', async () => {
  const { kernel, allocator, manager } = createManager();
  const bindingA = await manager.acquireNode(nodeInput('node-a'));
  assert.match(bindingA.proxyUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(bindingA.proxyUrl, `http://127.0.0.1:${bindingA.listenerPort}`);
  assert.equal(bindingA.proxyName, 'phprobe_node_1');
  assert.equal(bindingA.listenerName, 'phprobe_in_1');
  assert.equal(allocator.isUsed(bindingA.listenerPort), true);
  assert.deepEqual(kernel.currentListenerConfig(), [
    {
      name: 'phprobe_in_1',
      type: 'http',
      port: bindingA.listenerPort,
      listen: '127.0.0.1',
      proxy: 'phprobe_node_1',
    },
  ]);
  assert.equal((await manager.verifyBinding(bindingA)).ok, true);

  const bindingB = await manager.acquireNode(nodeInput('node-b'));
  assert.notEqual(bindingB.listenerPort, bindingA.listenerPort);
  assert.equal(bindingB.proxyName, 'phprobe_node_2');
  assert.equal(kernel.currentListenerConfig().length, 2);
  assert.equal((await manager.verifyBinding(bindingA)).ok, true);
  assert.equal((await manager.verifyBinding(bindingB)).ok, true);

  // 模拟两个节点各有一条连接；A 用 inboundPort 匹配，B 用 inboundName 匹配。
  kernel.controllerState.connections = [
    makeConnection('conn-a', bindingA.listenerPort, { inboundName: bindingA.listenerName }),
    makeConnection('conn-b', bindingB.listenerPort, {
      inboundPort: '0',
      inboundName: bindingB.listenerName,
    }),
  ];
  kernel.events.length = 0;

  const releaseA = await manager.releaseBinding(bindingA);
  assert.equal(releaseA.released, true);
  assert.equal(releaseA.closedConnections, 1);
  assert.equal(releaseA.staleConnections, 0);
  assert.equal(releaseA.portQuarantined, false);
  assert.deepEqual(
    kernel.controllerState.connections.map((connection) => connection.id),
    ['conn-b'],
  );
  const closeIndex = kernel.events.findIndex((event) => event === 'closeConnection:conn-a');
  const applyIndex = kernel.events.findIndex((event) => event.startsWith('apply:'));
  assert.equal(closeIndex >= 0 && closeIndex < applyIndex, true, '应先关闭旧连接再重载移除监听器');
  assert.deepEqual(kernel.currentListenerConfig(), [
    {
      name: 'phprobe_in_2',
      type: 'http',
      port: bindingB.listenerPort,
      listen: '127.0.0.1',
      proxy: 'phprobe_node_2',
    },
  ]);
  assert.equal(allocator.isUsed(bindingA.listenerPort), false);
  assert.equal(allocator.isQuarantined(bindingA.listenerPort), false);
  const releasedCheck = await manager.verifyBinding(bindingA);
  assert.equal(releasedCheck.ok, false);
  assert.equal(
    releasedCheck.ok === false &&
      (releasedCheck.reason === 'released' || releasedCheck.reason === 'unknown_binding'),
    true,
  );
  assert.equal((await manager.verifyBinding(bindingB)).ok, true);

  const releaseB = await manager.releaseBinding(bindingB);
  assert.equal(releaseB.closedConnections, 1);
  assert.equal(kernel.currentListenerConfig().length, 0);
  assert.equal(allocator.isUsed(bindingB.listenerPort), false);
  assert.equal(manager.activeBindings.length, 0);
});

test('校验进行中释放绑定返回 released，而非误报监听器或代理缺失', async () => {
  const { kernel, manager } = createManager();
  const binding = await manager.acquireNode(nodeInput('node-a'));
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let markEntered!: () => void;
  const enteredGate = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const originalGetConfigs = kernel.controller.getConfigs.bind(kernel.controller);
  let enteredOnce = false;
  kernel.controller.getConfigs = async () => {
    if (!enteredOnce) {
      enteredOnce = true;
      markEntered();
      await gate;
    }
    return originalGetConfigs();
  };

  const verifying = manager.verifyBinding(binding);
  await enteredGate;
  const release = await manager.releaseBinding(binding);
  assert.equal(release.released, true);
  releaseGate();
  const verification = await verifying;
  assert.deepEqual(verification, { ok: false, reason: 'released', detail: null });
  assert.equal(manager.activeBindings.length, 0);
});

test('未释放时监听器确实缺失仍返回 listener_missing', async () => {
  const { kernel, manager } = createManager();
  const binding = await manager.acquireNode(nodeInput('node-a'));
  await kernel.stopListener(binding.listenerPort);
  const verification = await manager.verifyBinding(binding);
  assert.deepEqual(verification, { ok: false, reason: 'listener_missing', detail: null });
  const release = await manager.releaseBinding(binding);
  assert.equal(release.released, true);
  assert.equal(release.portQuarantined, false);
});

test('节点目标校验：默认拒绝私网/元数据/混合双栈/解析失败，失败时不建立绑定', async () => {
  const resolverTable = new Map<string, { address: string; family: 4 | 6 }[]>([
    ['mixed.example.com', [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 6 },
    ]],
    ['private.example.com', [{ address: '10.0.0.5', family: 4 }]],
    ['lab.example.com', [{ address: '172.31.250.21', family: 4 }]],
    ['empty.example.com', []],
  ]);
  const resolve: DnsResolver = async (hostname) => {
    if (hostname === 'fail.example.com') throw new Error('dns');
    return resolverTable.get(hostname) ?? [];
  };
  const { kernel, manager } = createManager({ managerOptions: { resolve } });

  for (const [label, input, code, reason] of [
    ['private-ip', nodeInput('n1', { server: '10.0.0.5' }), 'target_blocked', 'private'],
    ['metadata', nodeInput('n2', { server: '169.254.169.254' }), 'target_blocked', 'metadata'],
    ['loopback', nodeInput('n3', { server: '127.0.0.1' }), 'target_blocked', 'loopback'],
    ['mixed', nodeInput('n4', { server: 'mixed.example.com' }), 'target_blocked', 'loopback'],
    ['private-host', nodeInput('n5', { server: 'private.example.com' }), 'target_blocked', 'private'],
    ['dns-fail', nodeInput('n6', { server: 'fail.example.com' }), 'target_dns_failed', null],
    ['no-address', nodeInput('n7', { server: 'empty.example.com' }), 'no_target_addresses', null],
  ] as const) {
    await assert.rejects(
      () => manager.acquireNode(input),
      (error: unknown) =>
        error instanceof NodeBindingError && error.code === code && error.reason === reason,
      label,
    );
  }
  assert.equal(kernel.applyHistory.length, 0);
  await assert.rejects(
    () => manager.acquireNode({ nodeId: 'bad', proxy: { type: 'ss', server: '', port: 443 } }),
    (error: unknown) => error instanceof NodeBindingError && error.code === 'invalid_node',
  );

  // 隔离试验可精确放行实验出口地址。
  const allowed = createManager({
    kernelOptions: { controller: undefined },
    managerOptions: { resolve, allowedAddresses: ['172.31.250.21'] },
  });
  const labBinding = await allowed.manager.acquireNode(nodeInput('lab', { server: 'lab.example.com' }));
  assert.equal((await allowed.manager.verifyBinding(labBinding)).ok, true);
  await allowed.manager.releaseBinding(labBinding);
});

test('拒绝重复节点与释放校验：策略丢失、节点移除、监听器丢失、内核失败', async () => {
  const { kernel, allocator, manager } = createManager();
  const binding = await manager.acquireNode(nodeInput('node-a'));
  await assert.rejects(
    () => manager.acquireNode(nodeInput('node-a')),
    (error: unknown) => error instanceof NodeBindingError && error.code === 'duplicate_node',
  );
  assert.equal(kernel.applyHistory.length, 1);

  // 策略丢失：规则变为空或 DIRECT。
  kernel.controllerState.rules = [];
  const emptyRules = await manager.verifyBinding(binding);
  assert.equal(emptyRules.ok, false);
  assert.equal(emptyRules.ok === false && emptyRules.reason, 'policy_lost');
  kernel.controllerState.rules = [{ index: 0, type: 'Match', payload: '', proxy: 'DIRECT' }];
  const directRule = await manager.verifyBinding(binding);
  assert.equal(directRule.ok === false && directRule.reason, 'policy_lost');
  kernel.controllerState.rules = [{ index: 0, type: 'Match', payload: '', proxy: 'REJECT' }];

  // 运行时增加共享 selector 也按策略丢失处理。
  kernel.controllerState.proxies = {
    ...kernel.controllerState.proxies,
    SEL: { name: 'SEL', type: 'Selector', all: ['phprobe_node_1'], now: 'phprobe_node_1' },
  };
  const selector = await manager.verifyBinding(binding);
  assert.equal(selector.ok === false && selector.reason, 'policy_lost');
  delete kernel.controllerState.proxies['SEL'];

  // 节点被配置重载移除。
  delete kernel.controllerState.proxies[binding.proxyName];
  const missing = await manager.verifyBinding(binding);
  assert.equal(missing.ok === false && missing.reason, 'proxy_missing');
  kernel.controllerState.proxies[binding.proxyName] = { name: binding.proxyName, type: 'ss' };

  // 外部关闭监听器。
  await kernel.stopListener(binding.listenerPort);
  const listenerMissing = await manager.verifyBinding(binding);
  assert.equal(listenerMissing.ok === false && listenerMissing.reason, 'listener_missing');

  // 内核异常退出：校验返回不可用，新的获取与释放都失败关闭。
  kernel.failed = true;
  const kernelFailed = await manager.verifyBinding(binding);
  assert.equal(kernelFailed.ok === false && kernelFailed.reason, 'manager_unavailable');
  await assert.rejects(
    () => manager.acquireNode(nodeInput('node-b')),
    (error: unknown) => error instanceof NodeBindingError && error.code === 'manager_unavailable',
  );
  kernel.failed = false;
  assert.equal(manager.failed, true);
  await assert.rejects(
    () => manager.releaseBinding(binding),
    (error: unknown) => error instanceof NodeBindingError && error.code === 'release_failed',
  );
  assert.equal(allocator.isQuarantined(binding.listenerPort), true);
  await kernel.stopListener(binding.listenerPort);
});

test('校验失败时回滚新绑定：撤销配置并释放端口，不污染后续探测', async () => {
  let applied = 0;
  let injected = false;
  const { kernel, allocator, manager } = createManager({
    kernelOptions: {
      afterApply: (specs) => {
        applied += 1;
        if (!injected && specs.length === 1) {
          injected = true;
          kernel.controllerState.rules = [];
        }
      },
    },
  });
  await assert.rejects(
    () => manager.acquireNode(nodeInput('node-a')),
    (error: unknown) => error instanceof NodeBindingError && error.code === 'binding_unverified',
  );
  assert.equal(applied, 2, '应包含一次新绑定与一次回滚');
  assert.equal(kernel.currentListenerConfig().length, 0);
  assert.equal(Object.keys(kernel.controllerState.proxies).includes('phprobe_node_1'), false);
  const failedPort = kernel.applyHistory[0]?.[0]?.listenerPort;
  assert.equal(typeof failedPort, 'number');
  if (typeof failedPort === 'number') {
    assert.equal(allocator.isQuarantined(failedPort), false);
    assert.equal(allocator.isUsed(failedPort), false);
  }
  assert.equal(manager.failed, false);
  assert.equal(manager.activeBindings.length, 0);

  // 后续仍可正常绑定。
  const ok = await manager.acquireNode(nodeInput('node-b'));
  assert.equal((await manager.verifyBinding(ok)).ok, true);
  await manager.releaseBinding(ok);
});

test('监听器未就绪导致绑定校验失败并回滚', async () => {
  const portA = await allocateLoopbackPort();
  const portB = await allocateLoopbackPort();
  const ports = [portA, portB];
  let index = 0;
  const allocator = new LoopbackPortAllocator({
    reserved: [FAKE_CONTROLLER_PORT, FAKE_GUARD_DNS_PORT],
    probe: async () => ports[index++ % ports.length] as number,
  });
  const kernel = new FakeProbeKernel({ failListenerPorts: new Set([portA]) });
  const manager = new NodeBindingManager({
    kernel,
    portAllocator: allocator,
    closeWaitMs: 80,
    closePollIntervalMs: 20,
    listenerReadyTimeoutMs: 150,
  });
  await assert.rejects(
    () => manager.acquireNode(nodeInput('node-a')),
    (error: unknown) => error instanceof NodeBindingError && error.code === 'binding_unverified',
  );
  assert.equal(kernel.applyHistory.length, 2);
  assert.equal(kernel.currentListenerConfig().length, 0);
  assert.equal(allocator.isUsed(portA), false);
  assert.equal(allocator.isQuarantined(portA), false);
});

test('旧连接无法关闭时隔离端口不复用；长隧道关闭成功则正常释放', async () => {
  const { kernel, allocator, manager } = createManager();
  const bindingA = await manager.acquireNode(nodeInput('node-a'));
  kernel.controllerState.removeClosedConnections = false;
  kernel.controllerState.connections = [
    makeConnection('stuck-tunnel', bindingA.listenerPort, { inboundName: bindingA.listenerName }),
  ];
  const release = await manager.releaseBinding(bindingA);
  assert.equal(release.closedConnections >= 1, true);
  assert.equal(release.staleConnections, 1);
  assert.equal(release.portQuarantined, true);
  assert.equal(allocator.isQuarantined(bindingA.listenerPort), true);
  assert.equal(allocator.isUsed(bindingA.listenerPort), false);
  assert.equal(kernel.currentListenerConfig().length, 0);

  // 清理残留连接后，下一个绑定不得复用已隔离端口。
  kernel.controllerState.removeClosedConnections = true;
  kernel.controllerState.connections = [];
  const bindingB = await manager.acquireNode(nodeInput('node-b'));
  assert.notEqual(bindingB.listenerPort, bindingA.listenerPort);
  assert.equal(allocator.isQuarantined(bindingB.listenerPort), false);
  assert.equal((await manager.verifyBinding(bindingB)).ok, true);
  await manager.releaseBinding(bindingB);
});

test('重载或连接查询失败时失败关闭：拒绝后续绑定并隔离端口', async () => {
  // 绑定存在时，下一个绑定重载失败 → 管理器失败关闭。
  const first = createManager();
  const a = await first.manager.acquireNode(nodeInput('node-a'));
  first.kernel.controllerState.reloadError = new Error('reload down');
  await assert.rejects(
    () => first.manager.acquireNode(nodeInput('node-b')),
    (error: unknown) => error instanceof NodeBindingError && error.code === 'config_apply_failed',
  );
  assert.equal(first.manager.failed, true);
  assert.equal(first.allocator.isQuarantined(first.kernel.applyHistory[0]?.[0]?.listenerPort ?? 0) || first.allocator.quarantinedPorts.length > 0, true);
  const verifyA = await first.manager.verifyBinding(a);
  assert.equal(verifyA.ok, false);
  assert.equal(verifyA.ok === false && verifyA.reason, 'manager_unavailable');
  await assert.rejects(
    () => first.manager.acquireNode(nodeInput('node-c')),
    (error: unknown) => error instanceof NodeBindingError && error.code === 'manager_unavailable',
  );
  await first.kernel.stop();

  // 释放时重载失败 → release_failed 且端口隔离。
  const second = createManager();
  const b = await second.manager.acquireNode(nodeInput('node-a'));
  second.kernel.controllerState.reloadError = new Error('reload down');
  await assert.rejects(
    () => second.manager.releaseBinding(b),
    (error: unknown) => error instanceof NodeBindingError && error.code === 'release_failed',
  );
  assert.equal(second.manager.failed, true);
  assert.equal(second.allocator.isQuarantined(b.listenerPort), true);
  await second.kernel.stop();

  // 释放时无法读取连接列表 → release_failed 且端口隔离。
  const third = createManager();
  const c = await third.manager.acquireNode(nodeInput('node-a'));
  third.kernel.controllerState.connectionsError = new Error('connections down');
  await assert.rejects(
    () => third.manager.releaseBinding(c),
    (error: unknown) => error instanceof NodeBindingError && error.code === 'release_failed',
  );
  assert.equal(third.manager.failed, true);
  assert.equal(third.allocator.isQuarantined(c.listenerPort), true);
  await third.kernel.stop();
});

test('closeBindingConnections 仅关闭该绑定连接且保留监听器', async () => {
  const { kernel, manager } = createManager();
  const binding = await manager.acquireNode(nodeInput('node-a'));
  kernel.controllerState.connections = [
    makeConnection('c1', 0, { inboundPort: '0', inboundName: binding.listenerName }),
    makeConnection('c2', binding.listenerPort, { inboundPort: String(binding.listenerPort) }),
  ];
  const result = await manager.closeBindingConnections(binding);
  assert.equal(result.error, null);
  assert.equal(result.closedConnections, 2);
  assert.equal(result.staleConnections, 0);
  assert.equal(kernel.controllerState.connections.length, 0);
  assert.equal((await manager.verifyBinding(binding)).ok, true);
  await manager.releaseBinding(binding);
});

test('端口分配器隔离与复用语义', async () => {
  const sequence = [41001, 41002, 41001, 41003];
  let index = 0;
  const allocator = new LoopbackPortAllocator({
    reserved: [41000],
    probe: async () => sequence[index++ % sequence.length] as number,
  });
  const first = await allocator.allocate();
  assert.equal(first, 41001);
  assert.equal(allocator.isUsed(41001), true);
  allocator.quarantine(first);
  assert.equal(allocator.isQuarantined(41001), true);
  const second = await allocator.allocate();
  assert.equal(second, 41002);
  allocator.release(second);
  // 跳过已隔离的 41001，不重复分配已占用但未释放的端口。
  const third = await allocator.allocate();
  assert.notEqual(third, 41001);
  assert.equal(allocator.isQuarantined(41001), true);
});
