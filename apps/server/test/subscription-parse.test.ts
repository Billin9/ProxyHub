import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_COMPATIBLE_PROTOCOLS,
  parseSubscriptionText,
  type ParsedSubscription,
} from '../src/subscription/index.ts';

const FIXTURES = path.resolve(import.meta.dirname, '..', '..', '..', 'fixtures');

function readFixture(relative: string): string {
  return readFileSync(path.join(FIXTURES, relative), 'utf8');
}

function parseOk(text: string, options = {}): ParsedSubscription {
  const result = parseSubscriptionText(text, options);
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error));
  if (!result.ok) throw new Error('unreachable');
  return result.value;
}

test('解析全部脱敏订阅样例并核对条目数', () => {
  const expectations: Array<[string, number, number]> = [
    ['sources/subscriptions/normal-8c7e.yaml', 8, 0],
    ['sources/subscriptions/normal-200.yaml', 200, 0],
    ['sources/subscriptions/normal-200-v2.yaml', 199, 0],
    ['sources/subscriptions/sketch-main-132.yaml', 132, 0],
    ['sources/subscriptions/sketch-backup-76.yaml', 76, 0],
    ['sources/subscriptions/sketch-travel-38.yaml', 38, 0],
    ['sources/subscriptions/long-ipv6.yaml', 5, 0],
    ['sources/subscriptions/tie-and-same-name.yaml', 3, 0],
    ['sources/subscriptions/update-a.yaml', 4, 0],
    ['sources/subscriptions/update-b.yaml', 3, 0],
    ['sources/subscriptions/update-b-v2.yaml', 2, 0],
    ['sources/subscriptions/update-c.yaml', 2, 0],
    ['sources/subscriptions/publish-a.yaml', 3, 0],
    ['sources/subscriptions/publish-b.yaml', 3, 0],
    ['sources/subscriptions/publish-c.yaml', 2, 0],
    ['sources/subscriptions/publish-single-a.yaml', 1, 0],
    ['sources/subscriptions/publish-dedupe-a.yaml', 1, 0],
    ['sources/subscriptions/publish-dedupe-b.yaml', 1, 0],
    ['sources/subscriptions/zero-pass-and-pair.yaml', 5, 0],
    ['sources/subscriptions/protocol-incompat.yaml', 3, 2],
  ];
  for (const [file, total, incompatible] of expectations) {
    const parsed = parseOk(readFixture(file));
    assert.equal(parsed.nodes.length, total, file);
    assert.equal(parsed.compatibleCount, total - incompatible, file);
    assert.equal(parsed.incompatibleCount, incompatible, file);
  }
});

test('节点保留完整连接参数，顶层内核配置和未知字段不进入结果', () => {
  const yaml = [
    'mixed-port: 7890',
    'allow-lan: true',
    'mode: rule',
    'dns:',
    '  enable: true',
    '  nameserver: [223.5.5.5]',
    'proxy-groups:',
    '  - name: 自动选择',
    '    type: url-test',
    '    proxies: [节点一]',
    'rules:',
    '  - MATCH,DIRECT',
    'listeners:',
    '  - name: probe',
    '    port: 18080',
    'proxies:',
    '  - name: 节点一',
    '    type: SS',
    '    server: edge-one.proxyhub-fixture.invalid',
    '    port: 8388',
    '    cipher: aes-128-gcm',
    '    password: super-secret-password',
    '    udp: true',
    '    plugin: obfs',
    '    plugin-opts:',
    '      mode: tls',
    '      host: obfs.example.invalid',
    '    ws-opts:',
    '      path: /ws',
    '      headers:',
    '        Host: ws.example.invalid',
    '    unexpected-field: should-not-be-kept',
    '  - name: 节点二',
    '    type: vmess',
    '    server: edge-two.proxyhub-fixture.invalid',
    '    port: 443',
    '    uuid: 00000000-0000-4000-8000-000000000002',
    '    alterId: 0',
    '    cipher: auto',
    '    tls: true',
    '    servername: edge-two.proxyhub-fixture.invalid',
  ].join('\n');

  const parsed = parseOk(yaml);
  assert.equal(parsed.nodes.length, 2);
  assert.equal(parsed.compatibleCount, 2);
  assert.equal(parsed.incompatibleCount, 0);

  const first = parsed.nodes[0];
  assert.ok(first);
  assert.equal(first.index, 0);
  assert.equal(first.name, '节点一');
  assert.equal(first.type, 'ss');
  assert.equal(first.server, 'edge-one.proxyhub-fixture.invalid');
  assert.equal(first.port, 8388);
  assert.equal(first.compatibility, 'compatible');
  assert.equal(first.incompatibilityReason, null);
  assert.deepEqual(first.params, {
    name: '节点一',
    type: 'ss',
    server: 'edge-one.proxyhub-fixture.invalid',
    port: 8388,
    cipher: 'aes-128-gcm',
    password: 'super-secret-password',
    udp: true,
    plugin: 'obfs',
    'plugin-opts': { mode: 'tls', host: 'obfs.example.invalid' },
    'ws-opts': { path: '/ws', headers: { Host: 'ws.example.invalid' } },
  });
  assert.equal('unexpected-field' in first.params, false);
  assert.equal('mixed-port' in first.params, false);
  assert.equal('rules' in first.params, false);

  const serialized = JSON.stringify(parsed);
  for (const forbidden of ['mixed-port', 'allow-lan', 'proxy-groups', 'rules', 'listeners', 'unexpected-field']) {
    assert.equal(serialized.includes(`"${forbidden}"`), false, forbidden);
  }

  const second = parsed.nodes[1];
  assert.ok(second);
  assert.equal(second.params.uuid, '00000000-0000-4000-8000-000000000002');
  assert.equal(second.params.tls, true);
  assert.equal(second.params.alterId, 0);
});

test('仅按协议区分不兼容项，不导致整源拒收', () => {
  const parsed = parseOk(readFixture('sources/subscriptions/protocol-incompat.yaml'));
  assert.equal(parsed.nodes.length, 3);
  const byName = new Map(parsed.nodes.map((node) => [node.name, node]));
  assert.equal(byName.get('不兼容 Hysteria2 01')?.compatibility, 'incompatible');
  assert.equal(byName.get('不兼容 Hysteria2 01')?.incompatibilityReason, 'protocol_incompatible');
  assert.equal(byName.get('不兼容 Hysteria2 01')?.params.type, 'hysteria2');
  assert.equal(byName.get('不兼容 Hysteria2 01')?.params.password, 'fixture-hy2-password-not-real');
  assert.equal(byName.get('不兼容 WireGuard 01')?.compatibility, 'incompatible');
  assert.equal(byName.get('不兼容 WireGuard 01')?.incompatibilityReason, 'protocol_incompatible');
  assert.equal(
    byName.get('不兼容 WireGuard 01')?.params['private-key'],
    'fixture-wg-private-key-not-real',
  );
  assert.equal(byName.get('转换异常 VMess 01')?.compatibility, 'compatible');
  assert.equal(byName.get('转换异常 VMess 01')?.incompatibilityReason, null);
  assert.deepEqual([...DEFAULT_COMPATIBLE_PROTOCOLS], [
    'ss',
    'vmess',
    'trojan',
    'socks5',
    'http',
    'anytls',
  ]);

  const allIncompatible = parseOk(
    [
      'proxies:',
      '  - name: 仅不兼容',
      '    type: hysteria2',
      '    server: edge-hy2.proxyhub-fixture.invalid',
      '    port: 8443',
      '    password: p',
    ].join('\n'),
  );
  assert.equal(allIncompatible.nodes.length, 1);
  assert.equal(allIncompatible.compatibleCount, 0);
  assert.equal(allIncompatible.incompatibleCount, 1);

  const overridden = parseOk(
    'proxies:\n  - {name: wg, type: wireguard, server: edge.invalid, port: 51820, private-key: k}',
    { compatibleProtocols: ['wireguard'] },
  );
  assert.equal(overridden.compatibleCount, 1);
});

test('JSON 与流式 YAML 写法均可解析', () => {
  const json = JSON.stringify({
    'mixed-port': 7890,
    proxies: [
      {
        name: 'JSON 节点',
        type: 'ss',
        server: 'edge-json.proxyhub-fixture.invalid',
        port: 8388,
        cipher: 'aes-128-gcm',
        password: 'json-password',
      },
    ],
  });
  const parsed = parseOk(json);
  assert.equal(parsed.nodes.length, 1);
  assert.equal(parsed.nodes[0]?.name, 'JSON 节点');

  const flow = parseOk(
    'proxies: [{name: 流式, type: ss, server: edge.invalid, port: 8388, cipher: aes-128-gcm, password: pw}]',
  );
  assert.equal(flow.nodes.length, 1);
  assert.equal(flow.nodes[0]?.name, '流式');
});

test('空列表、结构损坏与不完整节点整源拒收', () => {
  const cases: Array<[string, string, Record<string, unknown> | undefined]> = [
    ['sources/responses/empty.yaml', 'empty_list', undefined],
    ['sources/responses/corrupt.yaml', 'invalid_yaml', undefined],
    ['sources/responses/incomplete.yaml', 'incomplete_node', { index: 1, field: 'server' }],
  ];
  for (const [file, code, details] of cases) {
    const result = parseSubscriptionText(readFixture(file));
    assert.equal(result.ok, false, file);
    if (result.ok) continue;
    assert.equal(result.error.code, code, file);
    assert.equal(typeof result.error.message, 'string');
    assert.ok(result.error.message.length > 0);
    assert.deepEqual(result.error.details, details, file);
  }

  const inlineCases: Array<[string, string, Record<string, unknown> | undefined]> = [
    ['', 'empty_list', undefined],
    ['   \n# 仅注释\n', 'empty_list', undefined],
    ['proxies: []\n', 'empty_list', undefined],
    ['proxies:\n', 'invalid_structure', { reason: 'proxies_not_sequence' }],
    ['- a\n- b\n', 'invalid_structure', { reason: 'root_not_mapping' }],
    ['mixed-port: 7890\n', 'missing_proxies', undefined],
    ['proxies:\n  - name: x\n    type: ss\n    server: s\n', 'incomplete_node', { index: 0, field: 'port' }],
    ['proxies:\n  - name: x\n    server: s\n    port: 1\n', 'incomplete_node', { index: 0, field: 'type' }],
    ['proxies:\n  - name: x\n    type: ss\n    port: 1\n    cipher: c\n    password: p\n', 'incomplete_node', { index: 0, field: 'server' }],
    ['proxies:\n  - name: "  "\n    type: ss\n    server: s\n    port: 1\n    cipher: c\n    password: p\n', 'incomplete_node', { index: 0, field: 'name' }],
    ['proxies:\n  - name: x\n    type: ss\n    server: s\n    port: 0\n    cipher: c\n    password: p\n', 'incomplete_node', { index: 0, field: 'port' }],
    ['proxies:\n  - name: x\n    type: ss\n    server: s\n    port: 70000\n    cipher: c\n    password: p\n', 'incomplete_node', { index: 0, field: 'port' }],
    ['proxies:\n  - name: x\n    type: ss\n    server: s\n    port: "abc"\n    cipher: c\n    password: p\n', 'incomplete_node', { index: 0, field: 'port' }],
    ['proxies:\n  - name: x\n    type: ss\n    server: s\n    port: "44x"\n    cipher: c\n    password: p\n', 'incomplete_node', { index: 0, field: 'port' }],
    ['proxies:\n  - name: x\n    type: ss\n    server: s\n    port: ""\n    cipher: c\n    password: p\n', 'incomplete_node', { index: 0, field: 'port' }],
    ['proxies:\n  - name: x\n    type: ss\n    server: s\n    port: "  "\n    cipher: c\n    password: p\n', 'incomplete_node', { index: 0, field: 'port' }],
    ['proxies:\n  - name: x\n    type: ss\n    server: s\n    port: "-1"\n    cipher: c\n    password: p\n', 'incomplete_node', { index: 0, field: 'port' }],
    ['proxies:\n  - name: x\n    type: ss\n    server: s\n    port: "0"\n    cipher: c\n    password: p\n', 'incomplete_node', { index: 0, field: 'port' }],
    ['proxies:\n  - name: x\n    type: ss\n    server: s\n    port: "65536"\n    cipher: c\n    password: p\n', 'incomplete_node', { index: 0, field: 'port' }],
    ['proxies:\n  - name: x\n    type: ss\n    server: s\n    port: "443.0"\n    cipher: c\n    password: p\n', 'incomplete_node', { index: 0, field: 'port' }],
    ['proxies:\n  - name: x\n    type: ss\n    server: s\n    port: 1\n    cipher: c\n', 'incomplete_node', { index: 0, field: 'password' }],
    ['proxies:\n  - name: x\n    type: vmess\n    server: s\n    port: 1\n', 'incomplete_node', { index: 0, field: 'uuid' }],
    ['proxies:\n  - name: x\n    type: anytls\n    server: s\n    port: 443\n', 'incomplete_node', { index: 0, field: 'password' }],
    ['proxies:\n  - just-a-string\n', 'invalid_structure', { index: 0, reason: 'node_not_mapping' }],
    ['proxies:\n  - null\n', 'invalid_structure', { index: 0, reason: 'node_not_mapping' }],
    ['proxies:\n  - name: a\n    name: b\n', 'invalid_yaml', undefined],
    ['proxies: []\n---\nproxies: []\n', 'invalid_structure', { reason: 'multiple_documents' }],
    ['proxies: !custom []\n', 'invalid_structure', { reason: 'unsupported_tag' }],
    [
      'base: &base\n  type: ss\nproxies:\n  - <<: *base\n    name: alias\n',
      'invalid_structure',
      { reason: 'unsupported_alias' },
    ],
  ];
  for (const [text, code, details] of inlineCases) {
    const result = parseSubscriptionText(text);
    assert.equal(result.ok, false, JSON.stringify(text));
    if (result.ok) continue;
    assert.equal(result.error.code, code, JSON.stringify(text));
    assert.deepEqual(result.error.details, details, JSON.stringify(text));
  }
});

test('AnyTLS 节点解析兼容并将字符串端口规范化为整数', () => {
  const yaml = [
    'proxies:',
    '  - name: 香港 AnyTLS 01',
    '    type: anytls',
    '    server: edge-anytls.proxyhub-fixture.invalid',
    '    port: "443"',
    '    password: fixture-anytls-password-not-real',
    '    sni: edge-anytls.proxyhub-fixture.invalid',
    '    skip-cert-verify: false',
    '    udp: true',
    '    client-fingerprint: chrome',
    '  - name: 香港 AnyTLS 02',
    '    type: ANYTLS',
    '    server: edge-anytls-2.proxyhub-fixture.invalid',
    '    port: " 8443 "',
    '    password: fixture-anytls-password-2-not-real',
  ].join('\n');

  const parsed = parseOk(yaml);
  assert.equal(parsed.nodes.length, 2);
  assert.equal(parsed.compatibleCount, 2);
  assert.equal(parsed.incompatibleCount, 0);

  const first = parsed.nodes[0]!;
  assert.equal(first.type, 'anytls');
  assert.equal(first.port, 443);
  assert.equal(typeof first.port, 'number');
  assert.equal(first.compatibility, 'compatible');
  assert.equal(first.incompatibilityReason, null);
  assert.deepEqual(first.params, {
    name: '香港 AnyTLS 01',
    type: 'anytls',
    server: 'edge-anytls.proxyhub-fixture.invalid',
    port: 443,
    password: 'fixture-anytls-password-not-real',
    sni: 'edge-anytls.proxyhub-fixture.invalid',
    'skip-cert-verify': false,
    udp: true,
    'client-fingerprint': 'chrome',
  });

  const second = parsed.nodes[1]!;
  assert.equal(second.type, 'anytls');
  assert.equal(second.port, 8443);
  assert.equal(second.params.port, 8443);
  assert.equal(second.compatibility, 'compatible');
});

test('条目数与解析深度上限整源拒收', () => {
  const eight = readFixture('sources/subscriptions/normal-8c7e.yaml');
  const tooMany = parseSubscriptionText(eight, { limits: { maxEntries: 7 } });
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) {
    assert.equal(tooMany.error.code, 'too_many_entries');
    assert.deepEqual(tooMany.error.details, { limit: 7 });
  }
  const exactly = parseSubscriptionText(eight, { limits: { maxEntries: 8 } });
  assert.equal(exactly.ok, true);

  const nestedFlow = 'proxies: [{name: a, type: ss, server: s, port: 1, cipher: c, password: p, ws-opts: {headers: {a: {b: 1}}}}]';
  const depthLimited = parseSubscriptionText(nestedFlow, { limits: { maxParseDepth: 4 } });
  assert.equal(depthLimited.ok, false);
  if (!depthLimited.ok) {
    assert.equal(depthLimited.error.code, 'parse_depth_exceeded');
    assert.deepEqual(depthLimited.error.details, { limit: 4 });
  }
  const defaultDepth = parseSubscriptionText(nestedFlow);
  assert.equal(defaultDepth.ok, true);

  const deeplyNestedFlow = `proxies: ${'['.repeat(1200)}${']'.repeat(1200)}`;
  const flowResult = parseSubscriptionText(deeplyNestedFlow);
  assert.equal(flowResult.ok, false);
  if (!flowResult.ok) {
    assert.equal(flowResult.error.code, 'parse_depth_exceeded');
  }

  const bigText = 'proxies: []\n#' + 'a'.repeat(200);
  const inputLimited = parseSubscriptionText(bigText, { limits: { maxDecompressedBytes: 50 } });
  assert.equal(inputLimited.ok, false);
  if (!inputLimited.ok) {
    assert.equal(inputLimited.error.code, 'decompressed_too_large');
  }
});

test('解析错误不泄露凭据、节点内容或原始 YAML 片段', () => {
  const secret = 'fixture-super-secret-password-xyz';
  const incomplete = [
    'proxies:',
    '  - name: 私密节点名称',
    '    type: ss',
    '    port: 8388',
    '    cipher: aes-128-gcm',
    `    password: "${secret}"`,
  ].join('\n');
  const result = parseSubscriptionText(incomplete);
  assert.equal(result.ok, false);
  if (result.ok) return;
  const serialized = JSON.stringify(result.error);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('私密节点名称'), false);

  const corrupt = `proxies:\n  - name: x\n    password: "${secret}`;
  const corruptResult = parseSubscriptionText(corrupt);
  assert.equal(corruptResult.ok, false);
  if (corruptResult.ok) return;
  const corruptSerialized = JSON.stringify(corruptResult.error);
  assert.equal(corruptSerialized.includes(secret), false);
  assert.equal(corruptSerialized.includes('password'), false);
});

test('拒绝原型污染键且不污染 Object.prototype', () => {
  const yaml = [
    'proxies:',
    '  - name: 节点',
    '    type: ss',
    '    server: edge.invalid',
    '    port: 8388',
    '    cipher: c',
    '    password: p',
    '    "__proto__":',
    '      polluted: true',
    '    ws-opts:',
    '      "__proto__": {polluted: true}',
    '      path: /ok',
  ].join('\n');
  const parsed = parseOk(yaml);
  const node = parsed.nodes[0];
  assert.ok(node);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(node.params, '__proto__'), false);
  assert.deepEqual(node.params['ws-opts'], { path: '/ok' });
});
