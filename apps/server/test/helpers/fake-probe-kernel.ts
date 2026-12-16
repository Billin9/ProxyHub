import net from 'node:net';
import {
  buildMihomoProbeConfig,
  type MihomoProbeBindingSpec,
  type MihomoProbeConfig,
  type MihomoProbeListenerConfig,
} from '../../src/probe/mihomo-config.ts';
import type {
  MihomoConnectionInfo,
  MihomoControllerApi,
  MihomoDelayOutcome,
  MihomoDelayRequest,
  MihomoProxyInfo,
  MihomoRuleInfo,
  MihomoVersionInfo,
} from '../../src/probe/mihomo-controller.ts';
import type { ProbeKernel } from '../../src/probe/mihomo-kernel.ts';

export const FAKE_SECRET = 'f'.repeat(64);
export const FAKE_CONTROLLER_PORT = 19090;
export const FAKE_GUARD_DNS_PORT = 15353;

export interface FakeListenerHandle {
  /** 可选：附加到连接的模拟数据/记录钩子。 */
  port: number;
  close(): Promise<void>;
}

export type FakeListenerFactory = (
  port: number,
  spec: MihomoProbeBindingSpec,
) => Promise<FakeListenerHandle> | FakeListenerHandle;

export function createDummyListener(): FakeListenerFactory {
  return async (port) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    return {
      port,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    };
  };
}

export interface FakeControllerState {
  version: string;
  configs: Record<string, unknown>;
  rules: MihomoRuleInfo[];
  proxies: Record<string, MihomoProxyInfo>;
  connections: MihomoConnectionInfo[];
  delays: Map<string, MihomoDelayOutcome | (() => Promise<MihomoDelayOutcome>)>;
  events: string[];
  /** 关闭连接后是否真正移除；false 模拟无法关闭的长隧道。 */
  removeClosedConnections: boolean;
  connectionsError: Error | null;
  closeError: Error | null;
  reloadError: Error | null;
  reloadCalls: number;
  delayCalls: { proxyName: string; request: MihomoDelayRequest }[];
  /** 下一次 getConnections 返回前先执行一次钩子（模拟外部配置变化）。 */
  onGetConnections: (() => void) | null;
}

export function createDefaultFakeControllerState(): FakeControllerState {
  return {
    version: 'v1.19.34',
    configs: {
      'allow-lan': false,
      'bind-address': '127.0.0.1',
      port: 0,
      'socks-port': 0,
      'redir-port': 0,
      'tproxy-port': 0,
      'mixed-port': 0,
      mode: 'rule',
      tun: { enable: false },
    },
    rules: [{ index: 0, type: 'Match', payload: '', proxy: 'REJECT' }],
    proxies: {
      DIRECT: { name: 'DIRECT', type: 'Direct' },
      REJECT: { name: 'REJECT', type: 'Reject' },
      GLOBAL: { name: 'GLOBAL', type: 'Selector', all: ['DIRECT', 'REJECT'], now: 'DIRECT' },
    },
    connections: [],
    delays: new Map(),
    events: [],
    removeClosedConnections: true,
    connectionsError: null,
    closeError: null,
    reloadError: null,
    reloadCalls: 0,
    delayCalls: [],
    onGetConnections: null,
  };
}

export class FakeMihomoController implements MihomoControllerApi {
  readonly state: FakeControllerState;

  constructor(state?: FakeControllerState) {
    this.state = state ?? createDefaultFakeControllerState();
  }

  async getVersion(): Promise<MihomoVersionInfo> {
    return { version: this.state.version, meta: true };
  }

  async verifyAuth(): Promise<void> {}

  async getConfigs(): Promise<Record<string, unknown>> {
    return this.state.configs;
  }

  async getRules(): Promise<MihomoRuleInfo[]> {
    return this.state.rules;
  }

  async getProxies(): Promise<Record<string, MihomoProxyInfo>> {
    return this.state.proxies;
  }

  async getProxy(name: string): Promise<MihomoProxyInfo | null> {
    return this.state.proxies[name] ?? null;
  }

  async measureDelay(name: string, request: MihomoDelayRequest): Promise<MihomoDelayOutcome> {
    this.state.delayCalls.push({ proxyName: name, request });
    const configured = this.state.delays.get(name);
    if (configured === undefined) return { state: 'failed', httpStatus: null, reason: 'not_configured' };
    if (typeof configured === 'function') return configured();
    return configured;
  }

  async reloadConfig(_path: string): Promise<void> {
    this.state.reloadCalls += 1;
    if (this.state.reloadError) {
      const error = this.state.reloadError;
      this.state.reloadError = null;
      throw error;
    }
  }

  async getConnections(): Promise<MihomoConnectionInfo[]> {
    this.state.onGetConnections?.();
    this.state.events.push('getConnections');
    if (this.state.connectionsError) throw this.state.connectionsError;
    return this.state.connections.map((connection) => ({
      ...connection,
      metadata: { ...connection.metadata },
      chains: [...connection.chains],
    }));
  }

  async closeConnection(id: string): Promise<void> {
    this.state.events.push(`closeConnection:${id}`);
    if (this.state.closeError) throw this.state.closeError;
    if (this.state.removeClosedConnections) {
      this.state.connections = this.state.connections.filter((connection) => connection.id !== id);
    }
  }
}

export interface FakeKernelOptions {
  controller?: FakeMihomoController;
  createListener?: FakeListenerFactory;
  /** applyConfig 前回调；可抛错模拟重载失败。 */
  onApply?: (specs: readonly MihomoProbeBindingSpec[], config: MihomoProbeConfig) => Promise<void> | void;
  /** applyConfig 后回调；模拟重载完成后外部立即改变运行时策略。 */
  afterApply?: (specs: readonly MihomoProbeBindingSpec[], config: MihomoProbeConfig) => Promise<void> | void;
  /** 这些端口不启动监听器，用于模拟监听器未就绪。 */
  failListenerPorts?: Set<number>;
}

export class FakeProbeKernel implements ProbeKernel {
  readonly controller: FakeMihomoController;
  readonly controllerState: FakeControllerState;
  started = true;
  failed = false;
  version: string | null = 'v1.19.34';
  configVersion = 1;
  readonly applyHistory: MihomoProbeBindingSpec[][] = [];
  lastConfig: MihomoProbeConfig | null = null;
  readonly listenerFactory: FakeListenerFactory;
  onApply: FakeKernelOptions['onApply'];
  afterApply: FakeKernelOptions['afterApply'];
  failListenerPorts: Set<number>;
  private readonly listeners = new Map<number, FakeListenerHandle>();
  private readonly listenerSpecs = new Map<number, MihomoProbeBindingSpec>();
  readonly events: string[];

  constructor(options: FakeKernelOptions = {}) {
    this.controller = options.controller ?? new FakeMihomoController();
    this.controllerState = this.controller.state;
    this.events = this.controllerState.events;
    this.listenerFactory = options.createListener ?? createDummyListener();
    this.onApply = options.onApply;
    this.afterApply = options.afterApply;
    this.failListenerPorts = options.failListenerPorts ?? new Set();
  }

  async start(): Promise<void> {
    this.started = true;
  }

  async stop(): Promise<void> {
    this.started = false;
    for (const [port, handle] of this.listeners) {
      await handle.close();
      this.listeners.delete(port);
    }
  }

  async applyConfig(specs: readonly MihomoProbeBindingSpec[]): Promise<void> {
    if (this.failed) throw new Error('fake kernel failed');
    const config = buildMihomoProbeConfig({
      controllerPort: FAKE_CONTROLLER_PORT,
      guardDnsPort: FAKE_GUARD_DNS_PORT,
      secret: FAKE_SECRET,
      ipv6: false,
      bindings: specs,
    });
    await this.onApply?.(specs, config);
    await this.controller.reloadConfig(`fake-config-${this.configVersion + 1}.yaml`);
    this.events.push(`apply:${specs.map((spec) => `${spec.proxyName}@${spec.listenerPort}`).join(',')}`);

    const nextPorts = new Set(specs.map((spec) => spec.listenerPort));
    for (const [port, handle] of [...this.listeners]) {
      if (!nextPorts.has(port)) {
        await handle.close();
        this.listeners.delete(port);
        this.listenerSpecs.delete(port);
      }
    }
    for (const spec of specs) {
      if (this.listeners.has(spec.listenerPort)) {
        this.listenerSpecs.set(spec.listenerPort, spec);
        continue;
      }
      if (this.failListenerPorts.has(spec.listenerPort)) continue;
      const handle = await this.listenerFactory(spec.listenerPort, spec);
      this.listeners.set(spec.listenerPort, handle);
      this.listenerSpecs.set(spec.listenerPort, spec);
    }

    const nextProxies: Record<string, MihomoProxyInfo> = {};
    for (const [name, proxy] of Object.entries(this.controllerState.proxies)) {
      if (name === 'DIRECT' || name === 'REJECT' || name === 'GLOBAL') nextProxies[name] = proxy;
    }
    for (const spec of specs) {
      nextProxies[spec.proxyName] = {
        name: spec.proxyName,
        type: String(spec.proxy['type'] ?? 'unknown'),
      };
    }
    nextProxies['GLOBAL'] = {
      name: 'GLOBAL',
      type: 'Selector',
      all: ['DIRECT', 'REJECT', ...specs.map((spec) => spec.proxyName)],
      now: 'DIRECT',
    };
    this.controllerState.proxies = nextProxies;
    this.controllerState.rules = [{ index: 0, type: 'Match', payload: '', proxy: 'REJECT' }];
    this.controllerState.configs = {
      'allow-lan': false,
      'bind-address': '127.0.0.1',
      port: 0,
      'socks-port': 0,
      'redir-port': 0,
      'tproxy-port': 0,
      'mixed-port': 0,
      mode: 'rule',
      tun: { enable: false },
    };
    this.lastConfig = config;
    this.applyHistory.push(specs.map((spec) => ({ ...spec, proxy: { ...spec.proxy } })));
    this.configVersion += 1;
    await this.afterApply?.(specs, config);
  }

  activeListenerPorts(): number[] {
    return [...this.listeners.keys()].sort((a, b) => a - b);
  }

  listenerSpec(port: number): MihomoProbeBindingSpec | undefined {
    return this.listenerSpecs.get(port);
  }

  async stopListener(port: number): Promise<void> {
    const handle = this.listeners.get(port);
    if (handle) {
      await handle.close();
      this.listeners.delete(port);
    }
  }

  currentListenerConfig(): MihomoProbeListenerConfig[] {
    return this.lastConfig?.listeners ?? [];
  }
}

export function makeConnection(
  id: string,
  inboundPort: number,
  extra: Partial<MihomoConnectionInfo['metadata']> = {},
): MihomoConnectionInfo {
  return {
    id,
    metadata: {
      inboundIP: '127.0.0.1',
      inboundPort: String(inboundPort),
      ...extra,
    },
    chains: [],
    rule: '',
    rulePayload: '',
  };
}
