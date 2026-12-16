import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import {
  MIHOMO_MATCH_REJECT_RULE,
  MihomoConfigValidationError,
  buildMihomoProbeConfig,
  buildProbeProxyFromCandidate,
  renderMihomoProbeConfigYaml,
  sanitizeProbeProxy,
  validateMihomoProbeConfig,
  verifyRuntimePolicy,
  type MihomoProbeBindingSpec,
  type MihomoProbeConfig,
} from '../src/probe/mihomo-config.ts';
import type {
  MihomoControllerApi,
  MihomoDelayOutcome,
  MihomoDelayRequest,
  MihomoConnectionInfo,
  MihomoProxyInfo,
  MihomoRuleInfo,
  MihomoVersionInfo,
} from '../src/probe/mihomo-controller.ts';
import type { CandidateNode } from '../src/nodes/types.ts';

const SECRET = 'a'.repeat(64);

function binding(overrides: Partial<MihomoProbeBindingSpec> = {}): MihomoProbeBindingSpec {
  return {
    nodeId: 'node-a',
    proxyName: 'phprobe_node_1',
    listenerName: 'phprobe_in_1',
    listenerPort: 20001,
    proxy: {
      name: 'ignored',
      type: 'ss',
      server: '93.184.216.34',
      port: 443,
      cipher: 'aes-128-gcm',
      password: 'secret',
    },
    ...overrides,
  };
}

function validConfig(): MihomoProbeConfig {
  return buildMihomoProbeConfig({
    controllerPort: 19090,
    guardDnsPort: 15353,
    secret: SECRET,
    ipv6: false,
    bindings: [binding()],
  });
}

test('生成探测配置：独立回环监听器、MATCH,REJECT、无 selector、回环控制接口与 DNS 守卫', () => {
  const config = buildMihomoProbeConfig({
    controllerPort: 19090,
    guardDnsPort: 15353,
    secret: SECRET,
    ipv6: true,
    bindings: [
      binding(),
      binding({
        nodeId: 'node-b',
        proxyName: 'phprobe_node_2',
        listenerName: 'phprobe_in_2',
        listenerPort: 20002,
        proxy: {
          type: 'trojan',
          server: 'node-b.example.com',
          port: 8443,
          password: 'p',
          sni: 'node-b.example.com',
        },
      }),
    ],
  });

  assert.equal(config.rules.length, 1);
  assert.equal(config.rules[0], MIHOMO_MATCH_REJECT_RULE);
  assert.equal('proxy-groups' in config, false);
  assert.equal(config['allow-lan'], false);
  assert.equal(config['bind-address'], '127.0.0.1');
  assert.equal(config['mixed-port'], 0);
  assert.equal(config.port, 0);
  assert.equal(config['socks-port'], 0);
  assert.equal(config['external-controller'], '127.0.0.1:19090');
  assert.equal(config.secret, SECRET);
  assert.equal(config['external-ui'], '');
  assert.equal(config.ipv6, true);
  assert.equal(config.dns.ipv6, true);
  assert.deepEqual(config.dns['proxy-server-nameserver'], ['udp://127.0.0.1:15353']);
  assert.deepEqual(config.dns.nameserver, ['udp://127.0.0.1:15353']);
  assert.equal(config.dns['use-hosts'], false);
  assert.equal(config.dns['use-system-hosts'], false);
  assert.deepEqual(config.listeners, [
    { name: 'phprobe_in_1', type: 'http', port: 20001, listen: '127.0.0.1', proxy: 'phprobe_node_1' },
    { name: 'phprobe_in_2', type: 'http', port: 20002, listen: '127.0.0.1', proxy: 'phprobe_node_2' },
  ]);
  assert.equal(config.proxies.length, 2);
  assert.equal(config.proxies[0]?.['name'], 'phprobe_node_1');
  assert.equal(config.proxies[1]?.['name'], 'phprobe_node_2');

  const yaml = renderMihomoProbeConfigYaml(config);
  const parsed = parse(yaml) as Record<string, unknown>;
  assert.deepEqual(parsed['rules'], ['MATCH,REJECT']);
  assert.equal(parsed['allow-lan'], false);
  assert.equal(Array.isArray(parsed['proxy-groups']), false);
  assert.match(yaml, /MATCH,REJECT/);
  assert.equal(yaml.includes('&a'), false);
});

test('清洗节点：拒绝危险字段、非白名单字段、保留名与非法地址', () => {
  const base = {
    type: 'ss',
    server: '93.184.216.34',
    port: 443,
    cipher: 'aes-128-gcm',
    password: 'secret',
  };
  for (const [label, proxy] of [
    ['dialer-proxy', { ...base, 'dialer-proxy': 'phprobe_node_2' }],
    ['interface-name', { ...base, 'interface-name': 'eth0' }],
    ['routing-mark', { ...base, 'routing-mark': 1 }],
    ['unknown-field', { ...base, 'proxy-groups': [] }],
    ['bad-server', { ...base, server: 'bad host' }],
    ['bad-port', { ...base, port: 70000 }],
    ['bad-type', { ...base, type: 'HTTP Proxy' }],
  ] as const) {
    assert.throws(
      () => sanitizeProbeProxy({ nodeId: 'n', proxyName: 'phprobe_node_1', proxy }),
      (error: unknown) => error instanceof MihomoConfigValidationError,
      label,
    );
  }
  for (const name of ['DIRECT', 'REJECT', 'GLOBAL', 'bad name', '']) {
    assert.throws(
      () => sanitizeProbeProxy({ nodeId: 'n', proxyName: name, proxy: base }),
      (error: unknown) => error instanceof MihomoConfigValidationError,
      name,
    );
  }
  const sanitized = sanitizeProbeProxy({
    nodeId: 'n',
    proxyName: 'phprobe_node_9',
    proxy: { ...base, name: '原名称', server: 'Node.Example.COM.' },
  });
  assert.equal(sanitized['name'], 'phprobe_node_9');
  assert.equal(sanitized['server'], 'node.example.com');
});

test('构建配置拒绝重复端口、重复节点、保留代理名与内部端口冲突', () => {
  const base = {
    controllerPort: 19090,
    guardDnsPort: 15353,
    secret: SECRET,
    ipv6: false,
  };
  assert.throws(
    () => buildMihomoProbeConfig({ ...base, bindings: [binding(), binding()] }),
    (error: unknown) => error instanceof MihomoConfigValidationError,
  );
  assert.throws(
    () =>
      buildMihomoProbeConfig({
        ...base,
        bindings: [
          binding(),
          binding({ nodeId: 'node-b', proxyName: 'phprobe_node_2', listenerName: 'phprobe_in_2', listenerPort: 20001 }),
        ],
      }),
    (error: unknown) => error instanceof MihomoConfigValidationError,
  );
  assert.throws(
    () => buildMihomoProbeConfig({ ...base, bindings: [binding({ listenerPort: 19090 })] }),
    (error: unknown) => error instanceof MihomoConfigValidationError,
  );
  assert.throws(
    () => buildMihomoProbeConfig({ ...base, bindings: [binding({ proxyName: 'DIRECT' })] }),
    (error: unknown) => error instanceof MihomoConfigValidationError,
  );
  assert.throws(
    () => buildMihomoProbeConfig({ ...base, secret: 'short', bindings: [] }),
    (error: unknown) => error instanceof MihomoConfigValidationError,
  );
  const empty = buildMihomoProbeConfig({ ...base, bindings: [] });
  assert.deepEqual(empty.proxies, []);
  assert.deepEqual(empty.listeners, []);
});

test('配置校验拦截 DIRECT、空规则、proxy-groups、非回环监听及非守卫 DNS', () => {
  const cases: { label: string; mutate: (config: Record<string, unknown>) => void }[] = [
    { label: 'direct rule', mutate: (c) => { c['rules'] = ['MATCH,DIRECT']; } },
    { label: 'empty rules', mutate: (c) => { c['rules'] = []; } },
    { label: 'extra rule', mutate: (c) => { c['rules'] = ['DOMAIN,a.com,DIRECT', 'MATCH,REJECT']; } },
    { label: 'proxy-groups', mutate: (c) => { c['proxy-groups'] = [{ name: 'SEL', type: 'select', proxies: ['phprobe_node_1'] }]; } },
    { label: 'mixed port', mutate: (c) => { c['mixed-port'] = 7890; } },
    { label: 'allow-lan', mutate: (c) => { c['allow-lan'] = true; } },
    { label: 'controller 0.0.0.0', mutate: (c) => { c['external-controller'] = '0.0.0.0:19090'; } },
    { label: 'short secret', mutate: (c) => { c['secret'] = 'short'; } },
    { label: 'listener 0.0.0.0', mutate: (c) => { (c['listeners'] as Record<string, unknown>[])[0]!['listen'] = '0.0.0.0'; } },
    { label: 'dns public', mutate: (c) => { ((c['dns'] as Record<string, unknown>)['nameserver'] = ['udp://8.8.8.8:53']); } },
    { label: 'dns hosts', mutate: (c) => { (c['dns'] as Record<string, unknown>)['use-hosts'] = true; } },
    { label: 'missing listener', mutate: (c) => { c['listeners'] = []; } },
    { label: 'extra top-level', mutate: (c) => { c['tun'] = { enable: true }; } },
  ];
  for (const item of cases) {
    const config = JSON.parse(JSON.stringify(validConfig())) as Record<string, unknown>;
    item.mutate(config);
    assert.throws(
      () => validateMihomoProbeConfig(config),
      (error: unknown) => error instanceof MihomoConfigValidationError,
      item.label,
    );
  }
});

test('候选节点转换生成探测代理并拒绝不兼容字段', () => {
  const candidate: CandidateNode = {
    sourceId: 'source-1',
    nodeKey: 'node-key-1',
    name: '东京 01',
    protocol: 'ss',
    server: '93.184.216.34',
    port: 443,
    params: { cipher: 'aes-128-gcm', password: 'p', udp: true },
    raw: {
      name: '东京 01',
      type: 'ss',
      server: '93.184.216.34',
      port: 443,
      cipher: 'aes-128-gcm',
      password: 'p',
      udp: true,
    },
  };
  const proxy = buildProbeProxyFromCandidate(candidate, 'phprobe_node_1');
  assert.equal(proxy['name'], 'phprobe_node_1');
  assert.equal(proxy['type'], 'ss');
  assert.equal(proxy['udp'], true);

  const withDialer: CandidateNode = {
    ...candidate,
    params: { ...candidate.params, 'dialer-proxy': 'other' },
    raw: { ...candidate.raw, 'dialer-proxy': 'other' },
  };
  assert.throws(() => buildProbeProxyFromCandidate(withDialer, 'phprobe_node_1'));
});

class FakePolicyController implements MihomoControllerApi {
  version = 'v1.19.34';
  configs: Record<string, unknown> = {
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
  rules: MihomoRuleInfo[] = [{ index: 0, type: 'Match', payload: '', proxy: 'REJECT' }];
  proxies: Record<string, MihomoProxyInfo> = {
    DIRECT: { name: 'DIRECT', type: 'Direct' },
    REJECT: { name: 'REJECT', type: 'Reject' },
    GLOBAL: { name: 'GLOBAL', type: 'Selector', all: ['DIRECT', 'REJECT', 'phprobe_node_1'], now: 'DIRECT' },
    phprobe_node_1: { name: 'phprobe_node_1', type: 'Shadowsocks' },
  };

  async getVersion(): Promise<MihomoVersionInfo> {
    return { version: this.version, meta: true };
  }
  async verifyAuth(): Promise<void> {}
  async getConfigs(): Promise<Record<string, unknown>> {
    return this.configs;
  }
  async getRules(): Promise<MihomoRuleInfo[]> {
    return this.rules;
  }
  async getProxies(): Promise<Record<string, MihomoProxyInfo>> {
    return this.proxies;
  }
  async getProxy(name: string): Promise<MihomoProxyInfo | null> {
    return this.proxies[name] ?? null;
  }
  async measureDelay(_name: string, _request: MihomoDelayRequest): Promise<MihomoDelayOutcome> {
    return { state: 'measured', ms: 10 };
  }
  async reloadConfig(_path: string): Promise<void> {}
  async getConnections(): Promise<MihomoConnectionInfo[]> {
    return [];
  }
  async closeConnection(_id: string): Promise<void> {}
}

test('运行时策略校验：合法、节点缺失、规则丢失与策略组', async () => {
  const controller = new FakePolicyController();
  const ok = await verifyRuntimePolicy(controller, { expectedProxyNames: ['phprobe_node_1'] });
  assert.equal(ok.ok, true);
  assert.equal(ok.version, 'v1.19.34');
  assert.equal(ok.ruleCount, 1);

  controller.proxies = { ...controller.proxies };
  delete controller.proxies['phprobe_node_1'];
  const missing = await verifyRuntimePolicy(controller, { expectedProxyNames: ['phprobe_node_1'] });
  assert.equal(missing.ok, false);
  assert.equal(missing.issues.some((issue) => issue.code === 'proxy_missing' && issue.proxyName === 'phprobe_node_1'), true);

  const directController = new FakePolicyController();
  directController.rules = [{ index: 0, type: 'Match', payload: '', proxy: 'DIRECT' }];
  const direct = await verifyRuntimePolicy(directController, { expectedProxyNames: ['phprobe_node_1'] });
  assert.equal(direct.ok, false);
  assert.equal(direct.issues.some((issue) => issue.code === 'fallback_not_reject'), true);
  assert.equal(direct.issues.some((issue) => issue.code === 'direct_rule'), true);

  const emptyRules = new FakePolicyController();
  emptyRules.rules = [];
  const empty = await verifyRuntimePolicy(emptyRules, { expectedProxyNames: ['phprobe_node_1'] });
  assert.equal(empty.ok, false);
  assert.equal(empty.issues.some((issue) => issue.code === 'rules_empty'), true);

  const selector = new FakePolicyController();
  selector.proxies = {
    ...selector.proxies,
    SEL: { name: 'SEL', type: 'Selector', all: ['phprobe_node_1'], now: 'phprobe_node_1' },
  };
  const selectorReport = await verifyRuntimePolicy(selector, { expectedProxyNames: ['phprobe_node_1'] });
  assert.equal(selectorReport.ok, false);
  assert.equal(selectorReport.issues.some((issue) => issue.code === 'selector_forbidden'), true);

  const lan = new FakePolicyController();
  lan.configs = { ...lan.configs, 'allow-lan': true, 'mixed-port': 7890 };
  const lanReport = await verifyRuntimePolicy(lan, { expectedProxyNames: ['phprobe_node_1'] });
  assert.equal(lanReport.ok, false);
  assert.equal(lanReport.issues.some((issue) => issue.code === 'lan_exposed'), true);
  assert.equal(lanReport.issues.some((issue) => issue.code === 'public_port_exposed'), true);
});
