import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  CLIENT_FORMATS,
  CLIENT_LABELS,
  NODE_CLIENTS,
  NOT_OBSERVED_LABEL,
  PARAMETER_COMPATIBILITY,
  PROTOCOL_COMPATIBILITY,
  KNOWN_PROTOCOLS,
  NodeCompatibilityError,
  assignDisplayNames,
  buildClashProvider,
  buildQxServerRemote,
  buildShadowrocketSingleNodeExport,
  buildUnprobedNodeAssessment,
  classifyNodeFormat,
  encodeShadowrocketSubscription,
  evaluateNodeFormat,
  parseClashSubscription,
  parseProxyList,
  renderClashProvider,
  renderQxServerRemote,
  toClashProxy,
  toQxServerLine,
  toShadowrocketUri,
  type CandidateNode,
  type NodeFormatEvaluation,
  type ShadowrocketEnabledExport,
  type ShadowrocketSingleNodeExport,
} from '../src/nodes/index.ts';
import { parseSimpleYaml } from './helpers/simple-yaml.ts';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const fixturesRoot = path.join(repoRoot, 'fixtures');
const samplesRoot = path.join(repoRoot, 'apps/server/samples/nodes');

function readFixture(relativePath: string): string {
  return readFileSync(path.join(fixturesRoot, relativePath), 'utf8');
}

function loadFixtureNodes(sourceId: string, relativePath: string): CandidateNode[] {
  const parsed = parseClashSubscription(sourceId, parseSimpleYaml(readFixture(relativePath)));
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.message);
  if (!parsed.ok) throw new Error('unreachable');
  return parsed.nodes;
}

function parseNodes(sourceId: string, proxies: unknown[]): CandidateNode[] {
  const parsed = parseProxyList(sourceId, proxies);
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.message);
  if (!parsed.ok) throw new Error('unreachable');
  return parsed.nodes;
}

function oneNode(sourceId: string, proxy: Record<string, unknown>): CandidateNode {
  return parseNodes(sourceId, [proxy])[0]!;
}

const BASE_SS = {
  name: '东京 01',
  type: 'ss',
  server: 'edge-jp-01.proxyhub-fixture.invalid',
  port: 21001,
  cipher: 'aes-128-gcm',
  password: 'fixture-ss-jp-01-not-real',
};

function expectDisabled(exported: ShadowrocketSingleNodeExport): void {
  assert.equal(exported.enabled, false);
}

function expectEnabled(exported: ShadowrocketSingleNodeExport): ShadowrocketEnabledExport {
  assert.equal(exported.enabled, true);
  if (!exported.enabled) throw new Error('unreachable');
  return exported;
}

function expectIneligible(evaluation: NodeFormatEvaluation): void {
  assert.deepEqual(evaluation.eligibility, {
    state: 'ineligible',
    reason: 'protocol_incompatible',
  });
}

function parseQxLine(line: string): { kind: string; address: string; pairs: Record<string, string> } {
  const parts = line.split(', ');
  const first = parts[0] ?? '';
  const firstEq = first.indexOf('=');
  assert.ok(firstEq > 0, `QX 首段缺少 =：${first}`);
  const kind = first.slice(0, firstEq);
  const address = first.slice(firstEq + 1);
  const pairs: Record<string, string> = {};
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    assert.ok(eq > 0, `QX 参数缺少 =：${part}`);
    const key = part.slice(0, eq);
    assert.equal(key in pairs, false, `QX 参数重复：${key}`);
    pairs[key] = part.slice(eq + 1);
  }
  return { kind, address, pairs };
}

test('节点身份：来源 ID + 连接参数的稳定 SHA-256 摘要，改名与字段顺序不变', () => {
  const original = oneNode('src-a', BASE_SS);
  assert.match(original.nodeKey, /^[0-9a-f]{64}$/);

  const reordered = oneNode('src-a', {
    password: BASE_SS.password,
    port: '21001',
    server: 'EDGE-JP-01.PROXYHUB-FIXTURE.INVALID',
    type: 'SS',
    cipher: BASE_SS.cipher,
    name: '改过的显示名',
  });
  assert.equal(reordered.nodeKey, original.nodeKey, '仅改显示名、字段顺序、server 大小写或端口字符串形式应保持身份');
  assert.equal(reordered.name, '改过的显示名');
  assert.equal(reordered.server, 'edge-jp-01.proxyhub-fixture.invalid');
  assert.equal(reordered.port, 21001);

  const differentSource = oneNode('src-b', BASE_SS);
  assert.notEqual(differentSource.nodeKey, original.nodeKey, '来源 ID 不同应为新身份');

  const variants: Record<string, Record<string, unknown>> = {
    protocol: {
      name: BASE_SS.name,
      type: 'trojan',
      server: BASE_SS.server,
      port: BASE_SS.port,
      password: BASE_SS.password,
    },
    server: { ...BASE_SS, server: 'edge-jp-02.proxyhub-fixture.invalid' },
    port: { ...BASE_SS, port: 21002 },
    password: { ...BASE_SS, password: 'fixture-other-password-not-real' },
    cipher: { ...BASE_SS, cipher: 'chacha20-ietf-poly1305' },
    udp: { ...BASE_SS, udp: true },
  };
  const keys = new Set([original.nodeKey]);
  for (const [label, proxy] of Object.entries(variants)) {
    const key = oneNode('src-a', proxy).nodeKey;
    assert.equal(keys.has(key), false, `${label} 变化应形成新身份`);
    keys.add(key);
  }
});

test('结构损坏、必填字段缺失与清单截断整源拒收，不泄露凭据', () => {
  const missingRoot = parseClashSubscription('src', {});
  assert.equal(missingRoot.ok, false);
  if (!missingRoot.ok) {
    assert.equal(missingRoot.kind, 'structural');
    assert.equal(missingRoot.issues[0]?.code, 'missing_proxies_list');
  }

  const notList = parseProxyList('src', 'proxies');
  assert.equal(notList.ok, false);
  if (!notList.ok) assert.equal(notList.issues[0]?.code, 'invalid_proxy_list');

  const mixed = parseProxyList('src', [BASE_SS, { name: '缺字段' }]);
  assert.equal(mixed.ok, false, '一项损坏必须整源拒收');
  if (!mixed.ok) {
    assert.equal(mixed.kind, 'structural');
    const missingFields = mixed.issues
      .filter((issue) => issue.code === 'missing_required_field')
      .map((issue) => issue.field);
    for (const field of ['type', 'server', 'port']) {
      assert.ok(missingFields.includes(field), `应报告缺少 ${field}`);
    }
    assert.ok(mixed.issues.some((issue) => issue.index === 1));
  }

  const missingPassword = parseProxyList('src', [{ ...BASE_SS, password: undefined }]);
  assert.equal(missingPassword.ok, false);
  if (!missingPassword.ok) {
    assert.equal(missingPassword.issues[0]?.code, 'missing_required_field');
    assert.equal(missingPassword.issues[0]?.field, 'password');
  }

  for (const badPort of [0, 65536, 1.5, 'abc', true]) {
    const result = parseProxyList('src', [{ ...BASE_SS, port: badPort }]);
    assert.equal(result.ok, false, `端口 ${String(badPort)} 应拒收`);
    if (!result.ok) assert.equal(result.issues[0]?.code, 'invalid_port');
  }

  const badEntry = parseProxyList('src', [BASE_SS, 'not-an-object']);
  assert.equal(badEntry.ok, false);
  if (!badEntry.ok) assert.equal(badEntry.issues[0]?.code, 'invalid_proxy_entry');

  const wrongType = parseProxyList('src', [{ ...BASE_SS, udp: 'true' }]);
  assert.equal(wrongType.ok, false);
  if (!wrongType.ok) assert.equal(wrongType.issues[0]?.code, 'invalid_field_type');

  const badWsOpts = parseProxyList('src', [
    {
      name: 'vm',
      type: 'vmess',
      server: 'vm.example.invalid',
      port: 443,
      uuid: '00000000-0000-4000-8000-000000000001',
      network: 'ws',
      'ws-opts': { headers: { Host: 123 } },
    },
  ]);
  assert.equal(badWsOpts.ok, false);
  if (!badWsOpts.ok) {
    assert.ok(badWsOpts.issues.some((issue) => issue.field === 'ws-opts.headers'));
  }

  const secretValue = 'super-secret-password-value';
  const leakCheck = parseProxyList('src', [
    { ...BASE_SS, password: { secret: secretValue } },
  ]);
  assert.equal(leakCheck.ok, false);
  if (!leakCheck.ok) {
    assert.equal(JSON.stringify(leakCheck).includes(secretValue), false, '错误信息不得包含凭据值');
  }

  const empty = parseProxyList('src', []);
  assert.deepEqual(empty, { ok: true, nodes: [] });

  const unknownProtocol = parseProxyList('src', [
    { name: '未知协议', type: 'tuic', server: 'tuic.example.invalid', port: 443, token: 'x' },
  ]);
  assert.equal(unknownProtocol.ok, true, '未知协议是明确不兼容，不是结构损坏');
});

test('协议与参数兼容表覆盖全部已知协议与参数', () => {
  assert.deepEqual(
    Object.keys(PROTOCOL_COMPATIBILITY).sort(),
    [...KNOWN_PROTOCOLS].sort(),
  );

  const rowKeys = new Set<string>();
  for (const protocol of KNOWN_PROTOCOLS) {
    const entry = PROTOCOL_COMPATIBILITY[protocol];
    assert.ok(entry.requiredParameters.length > 0, `${protocol} 应有必填参数`);
    const rows = PARAMETER_COMPATIBILITY.filter((row) => row.protocol === protocol);
    for (const parameter of [...entry.requiredParameters, ...entry.optionalParameters]) {
      const row = rows.find((item) => item.parameter === parameter);
      assert.ok(row, `${protocol}.${parameter} 缺少兼容表行`);
      assert.equal(row.required, entry.requiredParameters.includes(parameter));
      rowKeys.add(`${protocol}.${parameter}`);
    }
    for (const row of rows) {
      assert.ok(
        entry.requiredParameters.includes(row.parameter) ||
          entry.optionalParameters.includes(row.parameter),
        `${protocol}.${row.parameter} 未列入协议定义`,
      );
      assert.ok(row.clash || !entry.clash.supported);
      assert.ok(row.qx || !entry.qx.supported);
      if (row.parameter === 'plugin' || row.parameter === 'plugin-opts') {
        assert.equal(row.shadowrocket, false, '带插件的 Shadowsocks 小火箭入口禁用');
      } else {
        assert.ok(row.shadowrocket || !entry.shadowrocket.supported);
      }
    }
  }
  assert.equal(rowKeys.size, PARAMETER_COMPATIBILITY.length);
  assert.equal(new Set(PARAMETER_COMPATIBILITY.map((r) => `${r.protocol}.${r.parameter}`)).size, PARAMETER_COMPATIBILITY.length);

  assert.equal(PROTOCOL_COMPATIBILITY.hysteria2.qx.supported, false);
  assert.equal(PROTOCOL_COMPATIBILITY.wireguard.qx.supported, false);
  assert.equal(PROTOCOL_COMPATIBILITY.vmess.qx.supported, true);
  assert.deepEqual(CLIENT_FORMATS.qx, { fullSubscription: true, singleNodeExport: false });
  assert.deepEqual(CLIENT_FORMATS.shadowrocket, {
    fullSubscription: false,
    singleNodeExport: true,
  });
  assert.equal(NODE_CLIENTS.length, 3);
  assert.equal(CLIENT_LABELS.clash, 'Clash Provider');
});

test('验收 09 样例：hysteria2/wireguard 明确落选，vmess 转换异常归为未知', () => {
  const fixture = JSON.parse(readFixture('datasets/protocol-compat.json')) as {
    nodes: Array<{
      name: string;
      protocol: string;
      static_compatible: boolean;
      fixture_fault: string | null;
      expected: { outcome: string; reason: string };
    }>;
  };
  const nodes = loadFixtureNodes('src-protocol', 'sources/subscriptions/protocol-incompat.yaml');
  assert.equal(nodes.length, 3);
  assert.deepEqual(
    nodes.map((node) => node.name),
    ['不兼容 Hysteria2 01', '不兼容 WireGuard 01', '转换异常 VMess 01'],
  );

  assert.equal(NOT_OBSERVED_LABEL, '未观测');

  for (const meta of fixture.nodes) {
    const node = nodes.find((item) => item.name === meta.name);
    assert.ok(node, `缺少样例节点：${meta.name}`);
    assert.equal(node.protocol, meta.protocol);

    const evaluation = evaluateNodeFormat(node);
    assert.equal(evaluation.nodeKey, node.nodeKey);
    if (!meta.static_compatible) {
      assert.equal(meta.expected.outcome, 'explicit_reject');
      expectIneligible(evaluation);
      assert.equal(evaluation.clients.clash.status, 'ok', 'Clash Provider 可表达该协议');
      assert.equal(evaluation.clients.qx.status, 'incompatible');
      if (evaluation.clients.qx.status === 'incompatible') {
        assert.equal(evaluation.clients.qx.code, 'protocol_unsupported');
      }
      expectDisabled(evaluation.shadowrocketExport);

      const assessment = buildUnprobedNodeAssessment(node, 1);
      assert.equal(assessment.web, null);
      assert.deepEqual(assessment.egress, { state: 'not_observed' });
      assert.deepEqual(assessment.latency, { state: 'not_observed' });
      assert.deepEqual(assessment.eligibility, {
        state: 'ineligible',
        reason: 'protocol_incompatible',
      });
      assert.deepEqual(evaluation.observations, {
        web: null,
        egress: { state: 'not_observed' },
        latency: { state: 'not_observed' },
      });
    } else if (meta.fixture_fault === 'converter_error') {
      assert.equal(evaluation.eligibility.state, 'eligible', '默认转换器下 vmess 静态兼容');
      assert.equal(evaluation.clients.shadowrocket.status, 'ok');

      const failed = evaluateNodeFormat(node, {
        qx: () => {
          throw new Error('模拟转换器异常');
        },
      });
      assert.deepEqual(failed.eligibility, {
        state: 'unconfirmed',
        reason: 'conversion_error',
      });
      assert.equal(failed.clients.qx.status, 'conversion_failed');
      assert.equal(failed.clients.clash.status, 'ok');
      assert.equal(failed.shadowrocketExport.enabled, true, '小火箭转换不受全量格式异常影响');
      assert.deepEqual(failed.observations.egress, { state: 'not_observed' });
      assert.deepEqual(failed.observations.latency, { state: 'not_observed' });

      const clashFailed = evaluateNodeFormat(node, {
        clash: () => {
          throw new Error('模拟 Clash 转换器异常');
        },
      });
      assert.deepEqual(clashFailed.eligibility, {
        state: 'unconfirmed',
        reason: 'conversion_error',
      });
      assert.deepEqual(clashFailed.shadowrocketExport.enabled, true);
    }
  }
});

test('两种全量格式都能无损表达才可排名；小火箭不兼容不影响全量订阅', () => {
  const pluginNode = oneNode('src-a', {
    ...BASE_SS,
    name: '狮城 插件',
    plugin: 'v2ray-plugin',
    'plugin-opts': {
      mode: 'websocket',
      tls: true,
      host: 'ws.example.invalid',
      path: '/ws',
    },
  });
  const pluginEval = evaluateNodeFormat(pluginNode);
  assert.deepEqual(pluginEval.eligibility, { state: 'eligible' });
  assert.equal(pluginEval.clients.clash.status, 'ok');
  assert.equal(pluginEval.clients.qx.status, 'ok');
  assert.equal(pluginEval.clients.shadowrocket.status, 'incompatible');
  expectDisabled(pluginEval.shadowrocketExport);
  if (!pluginEval.shadowrocketExport.enabled) {
    assert.equal(pluginEval.shadowrocketExport.disabledReason.code, 'parameter_unsupported');
    assert.equal(pluginEval.shadowrocketExport.disabledReason.parameter, 'plugin');
    assert.ok(pluginEval.shadowrocketExport.disabledReason.message.includes('插件'));
  }
  assert.match(renderClashProvider([pluginNode]), /v2ray-plugin/);
  assert.match(renderQxServerRemote([pluginNode]), /obfs=wss/);

  const unknownParam = oneNode('src-a', { ...BASE_SS, 'dialer-proxy': 'other' });
  expectIneligible(evaluateNodeFormat(unknownParam));

  const badTransport = oneNode('src-a', {
    name: 'grpc VMess',
    type: 'vmess',
    server: 'vm.example.invalid',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000001',
    network: 'grpc',
  });
  expectIneligible(evaluateNodeFormat(badTransport));

  const sniHostMismatch = oneNode('src-a', {
    name: 'SNI 不同',
    type: 'vmess',
    server: 'vm.example.invalid',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000001',
    tls: true,
    servername: 'sni.example.invalid',
    network: 'ws',
    'ws-opts': { path: '/ws', headers: { Host: 'host.example.invalid' } },
  });
  const mismatchEval = evaluateNodeFormat(sniHostMismatch);
  assert.equal(mismatchEval.clients.clash.status, 'ok');
  assert.equal(mismatchEval.clients.qx.status, 'incompatible');
  expectIneligible(mismatchEval);
  assert.equal(mismatchEval.shadowrocketExport.enabled, true, '小火箭可分别表达 SNI 与 Host');

  const unknownProtocol = oneNode('src-a', {
    name: '未知',
    type: 'tuic',
    server: 'tuic.example.invalid',
    port: 443,
    token: 'fixture-token',
  });
  const unknownEval = evaluateNodeFormat(unknownProtocol);
  expectIneligible(unknownEval);
  assert.equal(unknownEval.clients.clash.status, 'incompatible');
  assert.equal(unknownEval.clients.qx.status, 'incompatible');
  expectDisabled(unknownEval.shadowrocketExport);

  assert.deepEqual(classifyNodeFormat(pluginNode), { state: 'eligible' });
  assert.deepEqual(classifyNodeFormat(unknownParam), {
    state: 'ineligible',
    reason: 'protocol_incompatible',
  });
});

test('同名节点按 nodeKey 补稳定短后缀，排序与输出顺序无关', () => {
  const nodes = loadFixtureNodes('src-01c', 'sources/subscriptions/tie-and-same-name.yaml');
  assert.equal(nodes.length, 3);
  const sameA = nodes.find((node) => node.name === '同名东京' && node.server.includes('id-a'))!;
  const sameB = nodes.find((node) => node.name === '同名东京' && node.server.includes('id-b'))!;
  assert.notEqual(sameA.nodeKey, sameB.nodeKey);

  const forward = assignDisplayNames(nodes);
  const backward = assignDisplayNames([...nodes].reverse());
  assert.equal(new Set(forward.map((item) => item.displayName)).size, 3);
  const nameByKey = (list: typeof forward) =>
    Object.fromEntries(list.map((item) => [item.nodeKey, item.displayName]));
  assert.deepEqual(nameByKey(forward), nameByKey(backward), '同名消歧结果必须与输入顺序无关');

  const displayA = forward.find((item) => item.nodeKey === sameA.nodeKey)?.displayName ?? '';
  assert.equal(displayA, `同名东京 (${sameA.nodeKey.slice(0, 6)})`);
  assert.equal(
    forward.find((item) => item.name === '大阪 并列')?.displayName,
    '大阪 并列',
  );

  const collisionNodes = [
    { name: '撞名', nodeKey: `abcdef00${'0'.repeat(56)}` },
    { name: '撞名', nodeKey: `abcdef00${'1'.repeat(56)}` },
  ];
  const collisionNames = assignDisplayNames(collisionNodes);
  assert.equal(new Set(collisionNames.map((item) => item.displayName)).size, 2);
  assert.deepEqual(
    collisionNames.map((item) => item.displayName),
    ['撞名 (abcdef0000)', '撞名 (abcdef0011)'],
  );

  const clash = buildClashProvider(nodes);
  assert.equal(new Set(clash.proxies.map((proxy) => proxy.name)).size, 3);
  const qx = buildQxServerRemote(nodes);
  const tags = qx.lines.map((line) => parseQxLine(line).pairs['tag']);
  assert.equal(new Set(tags).size, 3);
  for (const named of forward) {
    const exported = expectEnabled(
      buildShadowrocketSingleNodeExport(named, { displayName: named.displayName }),
    );
    assert.ok(exported.uri.endsWith(encodeURIComponent(named.displayName)));
  }
});

test('Clash Provider 输出为合法 YAML，转义安全且保留连接参数', () => {
  const nodes = loadFixtureNodes('src-8c7e', 'sources/subscriptions/normal-8c7e.yaml');
  assert.equal(nodes.length, 8);
  const provider = buildClashProvider(nodes);
  assert.equal(provider.proxies.length, 8);
  const parsed = parseSimpleYaml(provider.yaml) as { proxies: Array<Record<string, unknown>> };
  assert.equal(parsed.proxies.length, 8);
  parsed.proxies.forEach((proxy, index) => {
    const source = nodes[index]!;
    assert.equal(proxy['name'], source.name);
    assert.equal(proxy['type'], 'ss');
    assert.equal(proxy['server'], source.server);
    assert.equal(proxy['port'], source.port);
    assert.equal(proxy['cipher'], source.params['cipher']);
    assert.equal(proxy['password'], source.params['password']);
  });
  assert.equal(renderClashProvider([]), 'proxies: []\n');

  const tricky = oneNode('src-a', {
    name: '节点: #1 "引号" \\ 斜杠',
    type: 'ss',
    server: '2001:DB8::1',
    port: 443,
    cipher: 'aes-128-gcm',
    password: 'p:a #ss"word\\end',
    plugin: 'v2ray-plugin',
    'plugin-opts': {
      mode: 'websocket',
      tls: true,
      host: 'ws.example.invalid',
      path: '/ws?ed=2048',
      'skip-cert-verify': true,
    },
    udp: true,
  });
  assert.equal(tricky.server, '2001:db8::1');
  const trickyYaml = renderClashProvider([tricky]);
  const parsedTricky = parseSimpleYaml(trickyYaml) as {
    proxies: Array<Record<string, unknown>>;
  };
  assert.equal(parsedTricky.proxies.length, 1);
  const proxy = parsedTricky.proxies[0]!;
  assert.equal(proxy['name'], tricky.name);
  assert.equal(proxy['server'], '2001:db8::1');
  assert.equal(proxy['password'], 'p:a #ss"word\\end');
  assert.equal(proxy['udp'], true);
  assert.deepEqual(proxy['plugin-opts'], {
    mode: 'websocket',
    tls: true,
    host: 'ws.example.invalid',
    path: '/ws?ed=2048',
    'skip-cert-verify': true,
  });

  const vmess = oneNode('src-a', {
    name: 'VMess WS',
    type: 'vmess',
    server: 'vm.example.invalid',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000001',
    alterId: 0,
    cipher: 'auto',
    tls: true,
    servername: 'sni.example.invalid',
    network: 'ws',
    'ws-opts': { path: '/ws', headers: { Host: 'host.example.invalid' } },
    udp: true,
  });
  const parsedVmess = parseSimpleYaml(renderClashProvider([vmess])) as {
    proxies: Array<Record<string, unknown>>;
  };
  assert.deepEqual(parsedVmess.proxies[0], {
    name: 'VMess WS',
    type: 'vmess',
    server: 'vm.example.invalid',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000001',
    alterId: 0,
    cipher: 'auto',
    tls: true,
    servername: 'sni.example.invalid',
    network: 'ws',
    'ws-opts': { path: '/ws', headers: { Host: 'host.example.invalid' } },
    udp: true,
  });

  const bad = oneNode('src-a', { name: '未知', type: 'tuic', server: 't.example.invalid', port: 443 });
  assert.throws(() => toClashProxy(bad), NodeCompatibilityError);
});

test('QX Server Remote 逐协议转换与参数约束', () => {
  const nodes = loadFixtureNodes('src-8c7e', 'sources/subscriptions/normal-8c7e.yaml');
  const remote = buildQxServerRemote(nodes);
  assert.equal(remote.lines.length, 8);
  assert.equal(remote.content, `${remote.lines.join('\n')}\n`);
  assert.equal(
    remote.lines[0],
    'shadowsocks=edge-jp-01.proxyhub-fixture.invalid:21001, method=aes-128-gcm, password=fixture-ss-jp-01-not-real, fast-open=false, udp-relay=false, tag=东京 01',
  );
  assert.equal(renderQxServerRemote([]), '');

  const parsedFirst = parseQxLine(remote.lines[0]!);
  assert.equal(parsedFirst.kind, 'shadowsocks');
  assert.equal(parsedFirst.address, 'edge-jp-01.proxyhub-fixture.invalid:21001');
  assert.equal(parsedFirst.pairs['method'], 'aes-128-gcm');
  assert.equal(parsedFirst.pairs['udp-relay'], 'false');
  assert.equal(parsedFirst.pairs['tag'], '东京 01');

  const ssPlugin = oneNode('src-a', {
    ...BASE_SS,
    name: '插件,名字',
    server: '2001:db8::1',
    password: 'a=b',
    udp: true,
    plugin: 'v2ray-plugin',
    'plugin-opts': {
      mode: 'websocket',
      tls: true,
      host: 'ws.example.invalid',
      path: '/ws',
      'skip-cert-verify': true,
    },
  });
  const qxPlugin = parseQxLine(toQxServerLine(ssPlugin));
  assert.equal(qxPlugin.address, '[2001:db8::1]:21001');
  assert.equal(qxPlugin.pairs['password'], 'a=b');
  assert.equal(qxPlugin.pairs['obfs'], 'wss');
  assert.equal(qxPlugin.pairs['obfs-host'], 'ws.example.invalid');
  assert.equal(qxPlugin.pairs['obfs-uri'], '/ws');
  assert.equal(qxPlugin.pairs['tls-verification'], 'false');
  assert.equal(qxPlugin.pairs['udp-relay'], 'true');
  assert.equal(qxPlugin.pairs['tag'], '插件，名字');

  const obfs = oneNode('src-a', {
    ...BASE_SS,
    plugin: 'obfs',
    'plugin-opts': { mode: 'tls', host: 'obfs.example.invalid' },
  });
  const qxObfs = parseQxLine(toQxServerLine(obfs));
  assert.equal(qxObfs.pairs['obfs'], 'tls');
  assert.equal(qxObfs.pairs['obfs-host'], 'obfs.example.invalid');

  const commaValue = oneNode('src-a', { ...BASE_SS, password: 'a,b' });
  assert.throws(
    () => toQxServerLine(commaValue),
    (error: unknown) =>
      error instanceof NodeCompatibilityError &&
      error.failure.code === 'parameter_not_representable' &&
      error.failure.parameter === 'password',
  );
  expectIneligible(evaluateNodeFormat(commaValue));

  const vmess = oneNode('src-a', {
    name: 'VMess A',
    type: 'vmess',
    server: 'vm.example.invalid',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000001',
    alterId: 0,
    cipher: 'auto',
    tls: true,
    servername: 'sni.example.invalid',
  });
  assert.equal(
    toQxServerLine(vmess),
    'vmess=vm.example.invalid:443, method=chacha20-ietf-poly1305, password=00000000-0000-4000-8000-000000000001, obfs=over-tls, obfs-host=sni.example.invalid, tls-verification=true, fast-open=false, udp-relay=false, tag=VMess A',
  );
  const vmessOld = oneNode('src-a', {
    name: 'VMess Old',
    type: 'vmess',
    server: 'vm.example.invalid',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000001',
    alterId: 64,
    cipher: 'aes-128-gcm',
    tls: false,
    'skip-cert-verify': true,
    udp: true,
  });
  const qxOld = parseQxLine(toQxServerLine(vmessOld));
  assert.equal(qxOld.pairs['method'], 'aes-128-gcm');
  assert.equal(qxOld.pairs['aead'], 'false');
  assert.equal(qxOld.pairs['obfs'], undefined);
  assert.equal(qxOld.pairs['udp-relay'], 'true');

  const vmessWs = oneNode('src-a', {
    name: 'VMess WS',
    type: 'vmess',
    server: 'vm.example.invalid',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000001',
    tls: true,
    servername: 'ws.example.invalid',
    network: 'ws',
    'ws-opts': { path: '/ws', headers: { Host: 'ws.example.invalid' } },
  });
  const qxWs = parseQxLine(toQxServerLine(vmessWs));
  assert.equal(qxWs.pairs['obfs'], 'wss');
  assert.equal(qxWs.pairs['obfs-host'], 'ws.example.invalid');
  assert.equal(qxWs.pairs['obfs-uri'], '/ws');
  assert.equal(qxWs.pairs['tls-verification'], 'true');

  const trojan = oneNode('src-a', {
    name: 'Trojan A',
    type: 'trojan',
    server: 'tr.example.invalid',
    port: 443,
    password: 'pw:with@chars',
    sni: 'sni.example.invalid',
  });
  assert.equal(
    toQxServerLine(trojan),
    'trojan=tr.example.invalid:443, password=pw:with@chars, over-tls=true, tls-host=sni.example.invalid, tls-verification=true, fast-open=false, udp-relay=false, tag=Trojan A',
  );
  const trojanWs = oneNode('src-a', {
    name: 'Trojan WS',
    type: 'trojan',
    server: 'tr.example.invalid',
    port: 443,
    password: 'pw',
    sni: 'ws.example.invalid',
    network: 'ws',
    'ws-opts': { path: '/ws', headers: { Host: 'ws.example.invalid' } },
    'skip-cert-verify': true,
  });
  const qxTrojanWs = parseQxLine(toQxServerLine(trojanWs));
  assert.equal(qxTrojanWs.pairs['obfs'], 'wss');
  assert.equal(qxTrojanWs.pairs['obfs-host'], 'ws.example.invalid');
  assert.equal(qxTrojanWs.pairs['obfs-uri'], '/ws');
  assert.equal(qxTrojanWs.pairs['tls-verification'], 'false');
  assert.equal(qxTrojanWs.pairs['over-tls'], undefined);
  assert.equal(qxTrojanWs.pairs['tls-host'], undefined);

  const vless = oneNode('src-a', {
    name: 'VLESS A',
    type: 'vless',
    server: 'vl.example.invalid',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000002',
    flow: 'xtls-rprx-vision',
    tls: true,
    servername: 'sni.example.invalid',
  });
  assert.equal(
    toQxServerLine(vless),
    'vless=vl.example.invalid:443, method=none, password=00000000-0000-4000-8000-000000000002, vless-flow=xtls-rprx-vision, obfs=over-tls, obfs-host=sni.example.invalid, tls-verification=true, fast-open=false, udp-relay=false, tag=VLESS A',
  );
});

test('Shadowrocket 单节点链接、订阅内容与二维码导入数据分别验证', () => {
  const ss = oneNode('src-a', { ...BASE_SS, name: '东京 "01", 节点' });
  const exported = expectEnabled(buildShadowrocketSingleNodeExport(ss));
  assert.equal(exported.qrPayload, exported.uri);
  assert.equal(exported.subscriptionContent, encodeShadowrocketSubscription([exported.uri]));

  const decodedSubscription = Buffer.from(exported.subscriptionContent, 'base64').toString('utf8');
  assert.equal(decodedSubscription, `${exported.uri}\n`, '单节点订阅内容应解码为一条分享链接');
  const subscriptionLines = decodedSubscription.trimEnd().split('\n');
  assert.equal(subscriptionLines.length, 1);
  assert.equal(subscriptionLines[0], exported.qrPayload, '订阅内容与二维码应指向同一节点');

  function parseSsUri(uri: string): {
    userinfo: string;
    hostPort: string;
    name: string;
  } {
    const hash = uri.indexOf('#');
    assert.ok(uri.startsWith('ss://') && hash > 5);
    const body = uri.slice('ss://'.length, hash);
    const at = body.lastIndexOf('@');
    assert.ok(at > 0);
    return {
      userinfo: Buffer.from(body.slice(0, at), 'base64url').toString('utf8'),
      hostPort: body.slice(at + 1),
      name: decodeURIComponent(uri.slice(hash + 1)),
    };
  }
  for (const uri of [exported.uri, exported.qrPayload]) {
    const parsed = parseSsUri(uri);
    assert.equal(parsed.userinfo, `${BASE_SS.cipher}:${BASE_SS.password}`);
    assert.equal(parsed.hostPort, `${ss.server}:${ss.port}`);
    assert.equal(parsed.name, '东京 "01", 节点');
  }

  const vmess = oneNode('src-a', {
    name: 'VMess WS',
    type: 'vmess',
    server: 'vm.example.invalid',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000001',
    alterId: 0,
    cipher: 'auto',
    tls: true,
    servername: 'sni.example.invalid',
    'skip-cert-verify': true,
    network: 'ws',
    'ws-opts': { path: '/ws', headers: { Host: 'host.example.invalid' } },
  });
  const vmessExport = expectEnabled(buildShadowrocketSingleNodeExport(vmess));
  assert.ok(vmessExport.uri.startsWith('vmess://'));
  const vmessPayload = JSON.parse(
    Buffer.from(vmessExport.uri.slice('vmess://'.length), 'base64').toString('utf8'),
  ) as Record<string, string>;
  assert.deepEqual(vmessPayload, {
    v: '2',
    ps: 'VMess WS',
    add: 'vm.example.invalid',
    port: '443',
    id: '00000000-0000-4000-8000-000000000001',
    aid: '0',
    scy: 'auto',
    net: 'ws',
    type: 'none',
    host: 'host.example.invalid',
    path: '/ws',
    tls: 'tls',
    sni: 'sni.example.invalid',
    allowInsecure: '1',
  });
  assert.equal(
    Buffer.from(vmessExport.subscriptionContent, 'base64').toString('utf8'),
    `${vmessExport.uri}\n`,
  );

  const trojan = oneNode('src-a', {
    name: 'Trojan WS',
    type: 'trojan',
    server: 'tr.example.invalid',
    port: 443,
    password: 'pa:ss@word',
    sni: 'sni.example.invalid',
    'skip-cert-verify': true,
    network: 'ws',
    'ws-opts': { path: '/ws', headers: { Host: 'ws.example.invalid' } },
  });
  const trojanExport = expectEnabled(buildShadowrocketSingleNodeExport(trojan));
  const trojanUrl = new URL(trojanExport.uri);
  assert.equal(trojanUrl.protocol, 'trojan:');
  assert.equal(decodeURIComponent(trojanUrl.username), 'pa:ss@word');
  assert.equal(trojanUrl.hostname, 'tr.example.invalid');
  assert.equal(trojanUrl.port, '443');
  assert.equal(trojanUrl.searchParams.get('security'), 'tls');
  assert.equal(trojanUrl.searchParams.get('type'), 'ws');
  assert.equal(trojanUrl.searchParams.get('sni'), 'sni.example.invalid');
  assert.equal(trojanUrl.searchParams.get('host'), 'ws.example.invalid');
  assert.equal(trojanUrl.searchParams.get('path'), '/ws');
  assert.equal(trojanUrl.searchParams.get('allowInsecure'), '1');
  assert.equal(decodeURIComponent(trojanUrl.hash.slice(1)), 'Trojan WS');

  const vless = oneNode('src-a', {
    name: 'VLESS A',
    type: 'vless',
    server: 'vl.example.invalid',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000002',
    flow: 'xtls-rprx-vision',
    tls: true,
    servername: 'sni.example.invalid',
  });
  const vlessExport = expectEnabled(buildShadowrocketSingleNodeExport(vless));
  const vlessUrl = new URL(vlessExport.uri);
  assert.equal(vlessUrl.protocol, 'vless:');
  assert.equal(vlessUrl.username, '00000000-0000-4000-8000-000000000002');
  assert.equal(vlessUrl.searchParams.get('encryption'), 'none');
  assert.equal(vlessUrl.searchParams.get('security'), 'tls');
  assert.equal(vlessUrl.searchParams.get('type'), 'tcp');
  assert.equal(vlessUrl.searchParams.get('sni'), 'sni.example.invalid');
  assert.equal(vlessUrl.searchParams.get('flow'), 'xtls-rprx-vision');
  assert.equal(vlessUrl.searchParams.get('allowInsecure'), '0');

  const plugin = oneNode('src-a', {
    ...BASE_SS,
    plugin: 'obfs',
    'plugin-opts': { mode: 'http', host: 'obfs.example.invalid' },
  });
  const pluginExport = buildShadowrocketSingleNodeExport(plugin);
  expectDisabled(pluginExport);
  if (!pluginExport.enabled) {
    assert.equal(pluginExport.disabledReason.code, 'parameter_unsupported');
    assert.equal(pluginExport.disabledReason.parameter, 'plugin');
  }
  assert.throws(() => toShadowrocketUri(plugin), NodeCompatibilityError);

  const hysteria2 = oneNode('src-a', {
    name: 'Hysteria2',
    type: 'hysteria2',
    server: 'hy2.example.invalid',
    port: 8443,
    password: 'pw',
  });
  const hy2Export = buildShadowrocketSingleNodeExport(hysteria2);
  expectDisabled(hy2Export);
  if (!hy2Export.enabled) {
    assert.equal(hy2Export.disabledReason.code, 'protocol_unsupported');
  }

  const ipv6 = oneNode('src-a', { ...BASE_SS, server: '[2001:DB8::1]', port: 443 });
  assert.match(expectEnabled(buildShadowrocketSingleNodeExport(ipv6)).uri, /@\[2001:db8::1\]:443#/);
  assert.equal(encodeShadowrocketSubscription([]), '');
});

test('AnyTLS：解析规范化字符串端口、三种格式逐字段输出与身份稳定性', () => {
  assert.equal(PROTOCOL_COMPATIBILITY.anytls.clash.supported, true);
  assert.equal(PROTOCOL_COMPATIBILITY.anytls.qx.supported, true);
  assert.equal(PROTOCOL_COMPATIBILITY.anytls.shadowrocket.supported, true);
  assert.deepEqual(PROTOCOL_COMPATIBILITY.anytls.requiredParameters, ['password']);
  assert.deepEqual(PROTOCOL_COMPATIBILITY.anytls.optionalParameters, [
    'sni',
    'skip-cert-verify',
    'udp',
    'client-fingerprint',
  ]);

  const raw = {
    name: '香港 AnyTLS "01", 节点',
    type: 'anytls',
    server: 'anytls-hk.proxyhub-fixture.invalid',
    port: '443',
    password: 'p@ss:w/ord#%?',
    sni: 'sni.anytls.proxyhub-fixture.invalid',
    'skip-cert-verify': true,
    udp: true,
    'client-fingerprint': 'chrome',
  };
  const node = oneNode('src-anytls', raw);
  assert.equal(node.protocol, 'anytls');
  assert.equal(node.port, 443);
  assert.equal(typeof node.port, 'number', '带引号字符串端口应规范化为整数');
  assert.deepEqual(node.params, {
    password: raw.password,
    sni: raw.sni,
    'skip-cert-verify': true,
    udp: true,
    'client-fingerprint': 'chrome',
  });

  // 身份：改名、字段顺序、端口字符串形式不变；任一连接参数变化形成新身份。
  const renamed = oneNode('src-anytls', {
    ...raw,
    name: '改过的显示名',
    port: 443,
  });
  assert.equal(renamed.nodeKey, node.nodeKey, '改名与端口字符串形式应保持身份');
  const changedVariants: Array<Record<string, unknown>> = [
    { ...raw, password: 'other-password' },
    { ...raw, sni: 'sni2.anytls.proxyhub-fixture.invalid' },
    { ...raw, 'skip-cert-verify': false },
    { ...raw, udp: false },
    { ...raw, 'client-fingerprint': 'firefox' },
    { ...raw, server: 'anytls-hk-2.proxyhub-fixture.invalid' },
    { ...raw, port: '8443' },
  ];
  const keys = new Set([node.nodeKey]);
  for (const variant of changedVariants) {
    const key = oneNode('src-anytls', variant).nodeKey;
    assert.equal(keys.has(key), false, 'AnyTLS 连接参数变化应形成新身份');
    keys.add(key);
  }

  // Clash Provider：透传全部已支持字段，端口输出整数。
  const clashProxy = toClashProxy(node);
  assert.deepEqual(clashProxy, {
    name: raw.name,
    type: 'anytls',
    server: raw.server,
    port: 443,
    password: raw.password,
    sni: raw.sni,
    'skip-cert-verify': true,
    udp: true,
    'client-fingerprint': 'chrome',
  });
  const parsedClash = parseSimpleYaml(renderClashProvider([node])) as {
    proxies: Array<Record<string, unknown>>;
  };
  assert.deepEqual(parsedClash.proxies[0], clashProxy);

  // QX Server Remote：anytls= 行，over-tls/tls-host/tls-verification/udp-relay。
  const qxLine = toQxServerLine(node);
  assert.equal(
    qxLine,
    'anytls=anytls-hk.proxyhub-fixture.invalid:443, password=p@ss:w/ord#%?, over-tls=true, tls-host=sni.anytls.proxyhub-fixture.invalid, tls-verification=false, fast-open=false, udp-relay=true, tag=香港 AnyTLS "01"， 节点',
  );
  const parsedQx = parseQxLine(qxLine);
  assert.equal(parsedQx.kind, 'anytls');
  assert.equal(parsedQx.address, 'anytls-hk.proxyhub-fixture.invalid:443');
  assert.equal(parsedQx.pairs['password'], raw.password);
  assert.equal(parsedQx.pairs['over-tls'], 'true');
  assert.equal(parsedQx.pairs['tls-host'], raw.sni);
  assert.equal(parsedQx.pairs['tls-verification'], 'false');
  assert.equal(parsedQx.pairs['fast-open'], 'false');
  assert.equal(parsedQx.pairs['udp-relay'], 'true');
  assert.equal(parsedQx.pairs['tag'], '香港 AnyTLS "01"， 节点');
  assert.equal('client-fingerprint' in parsedQx.pairs, false, 'QX 无 client-fingerprint 字段');

  // Shadowrocket：anytls://[auth@]host:port/?sni=...&insecure=1#name（auth/name 百分号编码）。
  const exported = expectEnabled(buildShadowrocketSingleNodeExport(node));
  assert.equal(
    exported.uri,
    `anytls://p%40ss%3Aw%2Ford%23%25%3F@${raw.server}:443/?sni=${encodeURIComponent(raw.sni)}&insecure=1#${encodeURIComponent(raw.name)}`,
  );
  assert.equal(exported.qrPayload, exported.uri);
  assert.equal(exported.subscriptionContent, encodeShadowrocketSubscription([exported.uri]));
  const url = new URL(exported.uri);
  assert.equal(url.protocol, 'anytls:');
  assert.equal(decodeURIComponent(url.username), raw.password);
  assert.equal(url.hostname, raw.server);
  assert.equal(url.port, '443');
  assert.equal(url.pathname, '/');
  assert.equal(url.searchParams.get('sni'), raw.sni);
  assert.equal(url.searchParams.get('insecure'), '1');
  assert.equal(decodeURIComponent(url.hash.slice(1)), raw.name);

  // 缺省可选参数的最小节点：Clash 不输出未提供字段；QX tls-verification 默认 true；
  // Shadowrocket 省略 sni 并由 insecure=0 表达校验证书。
  const minimal = oneNode('src-anytls', {
    name: '最小 AnyTLS',
    type: 'anytls',
    server: 'anytls-min.proxyhub-fixture.invalid',
    port: 8443,
    password: 'fixture-min-password',
  });
  assert.deepEqual(toClashProxy(minimal), {
    name: '最小 AnyTLS',
    type: 'anytls',
    server: 'anytls-min.proxyhub-fixture.invalid',
    port: 8443,
    password: 'fixture-min-password',
  });
  assert.equal(
    toQxServerLine(minimal),
    'anytls=anytls-min.proxyhub-fixture.invalid:8443, password=fixture-min-password, over-tls=true, tls-verification=true, fast-open=false, udp-relay=false, tag=最小 AnyTLS',
  );
  const minimalUri = expectEnabled(buildShadowrocketSingleNodeExport(minimal)).uri;
  assert.equal(
    minimalUri,
    'anytls://fixture-min-password@anytls-min.proxyhub-fixture.invalid:8443/?insecure=0#%E6%9C%80%E5%B0%8F%20AnyTLS',
  );
  assert.equal(new URL(minimalUri).searchParams.has('sni'), false);

  const ipv6 = oneNode('src-anytls', {
    ...raw,
    server: '[2001:DB8::1]',
    port: '443',
  });
  assert.match(
    expectEnabled(buildShadowrocketSingleNodeExport(ipv6)).uri,
    /^anytls:\/\/p%40ss%3Aw%2Ford%23%25%3F@\[2001:db8::1\]:443\/\?sni=/,
  );
  assert.equal(parseQxLine(toQxServerLine(ipv6)).address, '[2001:db8::1]:443');
});

test('AnyTLS：不兼容字段、类型错误与缺失必填字段明确处理', () => {
  const base = {
    name: 'AnyTLS 校验',
    type: 'anytls',
    server: 'anytls-check.proxyhub-fixture.invalid',
    port: 443,
    password: 'fixture-password',
  };

  const withUnsupported = oneNode('src-anytls', { ...base, alpn: ['h2', 'http/1.1'] });
  const evalUnsupported = evaluateNodeFormat(withUnsupported);
  expectIneligible(evalUnsupported);
  assert.equal(evalUnsupported.clients.clash.status, 'incompatible');
  if (evalUnsupported.clients.clash.status === 'incompatible') {
    assert.equal(evalUnsupported.clients.clash.code, 'parameter_unsupported');
    assert.equal(evalUnsupported.clients.clash.parameter, 'alpn');
  }
  assert.equal(evalUnsupported.clients.qx.status, 'incompatible');
  expectDisabled(evalUnsupported.shadowrocketExport);
  if (!evalUnsupported.shadowrocketExport.enabled) {
    assert.equal(evalUnsupported.shadowrocketExport.disabledReason.code, 'parameter_unsupported');
    assert.equal(evalUnsupported.shadowrocketExport.disabledReason.parameter, 'alpn');
  }

  const emptyFingerprint = oneNode('src-anytls', { ...base, 'client-fingerprint': '' });
  const evalEmpty = evaluateNodeFormat(emptyFingerprint);
  expectIneligible(evalEmpty);
  assert.equal(evalEmpty.clients.clash.status, 'incompatible');
  if (evalEmpty.clients.clash.status === 'incompatible') {
    assert.equal(evalEmpty.clients.clash.code, 'parameter_value_unsupported');
    assert.equal(evalEmpty.clients.clash.parameter, 'client-fingerprint');
  }

  assert.throws(
    () =>
      toQxServerLine(
        oneNode('src-anytls', { ...base, password: 'pw,with,comma' }),
      ),
    (error: unknown) =>
      error instanceof NodeCompatibilityError &&
      error.failure.code === 'parameter_not_representable' &&
      error.failure.parameter === 'password',
  );

  const missingPassword = parseProxyList('src-anytls', [
    { name: '缺密码', type: 'anytls', server: 'a.invalid', port: 443 },
  ]);
  assert.equal(missingPassword.ok, false);
  if (!missingPassword.ok) {
    assert.equal(missingPassword.issues[0]?.code, 'missing_required_field');
    assert.equal(missingPassword.issues[0]?.field, 'password');
  }

  const wrongType = parseProxyList('src-anytls', [
    { ...base, udp: 'true' },
  ]);
  assert.equal(wrongType.ok, false);
  if (!wrongType.ok) {
    assert.equal(wrongType.issues[0]?.code, 'invalid_field_type');
    assert.equal(wrongType.issues[0]?.field, 'udp');
  }

  for (const badPort of ['44x', '', '0', '65536', '443.0']) {
    const result = parseProxyList('src-anytls', [{ ...base, port: badPort }]);
    assert.equal(result.ok, false, `端口 ${JSON.stringify(badPort)} 应拒收`);
    if (!result.ok) assert.equal(result.issues[0]?.code, 'invalid_port');
  }
});

test('脱敏样例与当前转换输出一致，覆盖三种客户端', () => {
  const inputRaw = JSON.parse(readFileSync(path.join(samplesRoot, 'input-proxies.json'), 'utf8')) as unknown[];
  const nodes = parseNodes('src-node-samples', inputRaw);
  assert.equal(nodes.length, 6);

  const evaluations = nodes.map((node) => evaluateNodeFormat(node));
  const eligibleNodes = nodes.filter(
    (_, index) => evaluations[index]!.eligibility.state === 'eligible',
  );
  assert.equal(eligibleNodes.length, 5);
  for (const evaluation of evaluations) {
    assert.deepEqual(evaluation.observations.egress, { state: 'not_observed' });
    assert.deepEqual(evaluation.observations.latency, { state: 'not_observed' });
  }

  const clashYaml = readFileSync(path.join(samplesRoot, 'clash-provider.yaml'), 'utf8');
  assert.equal(renderClashProvider(eligibleNodes), clashYaml);
  const parsedClash = parseSimpleYaml(clashYaml) as {
    proxies: Array<Record<string, unknown>>;
  };
  assert.equal(parsedClash.proxies.length, 5);
  assert.equal(new Set(parsedClash.proxies.map((proxy) => proxy['name'])).size, 5);

  const qxContent = readFileSync(path.join(samplesRoot, 'qx-server-remote.snippet'), 'utf8');
  assert.equal(renderQxServerRemote(eligibleNodes), qxContent);
  const qxLines = qxContent.trimEnd().split('\n');
  assert.equal(qxLines.length, 5);
  assert.equal(new Set(qxLines.map((line) => parseQxLine(line).pairs['tag'])).size, 5);

  const firstNode = nodes.find((node) => node.name === '东京 01')!;
  const shadowrocket = expectEnabled(buildShadowrocketSingleNodeExport(firstNode));
  assert.equal(
    readFileSync(path.join(samplesRoot, 'shadowrocket-single-node.txt'), 'utf8').trim(),
    shadowrocket.uri,
  );
  assert.equal(
    readFileSync(path.join(samplesRoot, 'shadowrocket-qr-payload.txt'), 'utf8').trim(),
    shadowrocket.qrPayload,
  );
  assert.equal(
    readFileSync(path.join(samplesRoot, 'shadowrocket-single-node-subscription.txt'), 'utf8').trim(),
    shadowrocket.subscriptionContent,
  );
  assert.equal(
    Buffer.from(shadowrocket.subscriptionContent, 'base64').toString('utf8'),
    `${shadowrocket.uri}\n`,
  );

  const availability = JSON.parse(
    readFileSync(path.join(samplesRoot, 'shadowrocket-availability.json'), 'utf8'),
  ) as Array<{
    name: string;
    protocol: string;
    eligibleForRanking: boolean;
    shadowrocketEnabled: boolean;
    disabledReason: { code: string; message: string } | null;
  }>;
  const expectedAvailability = nodes.map((node, index) => {
    const evaluation = evaluations[index]!;
    return {
      name: node.name,
      protocol: node.protocol,
      eligibleForRanking: evaluation.eligibility.state === 'eligible',
      shadowrocketEnabled: evaluation.shadowrocketExport.enabled,
      disabledReason: evaluation.shadowrocketExport.enabled
        ? null
        : {
            code: evaluation.shadowrocketExport.disabledReason.code,
            message: evaluation.shadowrocketExport.disabledReason.message,
          },
    };
  });
  assert.deepEqual(availability, expectedAvailability);
  const pluginEntry = availability.find((entry) => entry.name.includes('狮城 插件'));
  assert.equal(pluginEntry?.eligibleForRanking, true);
  assert.equal(pluginEntry?.shadowrocketEnabled, false);
  assert.equal(pluginEntry?.disabledReason?.code, 'parameter_unsupported');
  const hy2Entry = availability.find((entry) => entry.name.includes('Hysteria2'));
  assert.equal(hy2Entry?.eligibleForRanking, false);
  assert.equal(hy2Entry?.shadowrocketEnabled, false);
});
