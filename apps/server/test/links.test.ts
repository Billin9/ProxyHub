import test from 'node:test';
import assert from 'node:assert/strict';
import { isShortId } from '@proxyhub/contracts';
import { loadConfig } from '../src/config.ts';
import {
  LinkError,
  LinkService,
  buildSubscriptionPath,
  buildSubscriptionUrl,
  collectEligibleNodesFromBatch,
  generateLinkToken,
  generateShortId,
  isGeneratedLinkToken,
  isSubscriptionPath,
  isUsableLinkToken,
  normalizeTrustedBaseUrl,
  reconcileShadowrocketLinksWithEligibility,
  subscriptionBasePath,
  redactSensitiveText,
  redactSensitiveUrl,
  revokeShadowrocketLinksForNodes,
  revokeShadowrocketLinksForSource,
  type LinkErrorCode,
} from '../src/links/index.ts';
import { openStorage, type IssuedLinkKind, type RawNode } from '../src/storage/index.ts';
import {
  T0,
  T1,
  T2,
  T3,
  T4,
  T5,
  T6,
  T7,
  createTempStorage,
} from './storage-test-helpers.ts';
import {
  BASE_URL,
  createLinkService,
  createSourceWithNodes,
  decodeBase64Text,
  makeRawNode,
  newRequestId,
  publishRegions,
  replaceSourceNodes,
} from './links-test-helpers.ts';

function expectLinkError(fn: () => unknown, code: LinkErrorCode): LinkError {
  try {
    fn();
  } catch (error) {
    assert.equal(error instanceof LinkError, true, `期望 LinkError，实际为 ${String(error)}`);
    const linkErr = error as LinkError;
    assert.equal(linkErr.code, code, `期望错误码 ${code}，实际 ${linkErr.code}：${linkErr.message}`);
    return linkErr;
  }
  assert.fail(`期望抛出 LinkError(${code})`);
}

function expectSubscriptionDenied(
  result: ReturnType<LinkService['openSubscription']>,
  status: 404 | 503,
  reason?: string,
): void {
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, status);
    if (reason !== undefined) assert.equal(result.reason, reason);
  }
}

function templateWithFrontUrl(text: string, url: string) {
  const buffer = Buffer.from(text, 'utf8');
  const start = buffer.indexOf(Buffer.from(url, 'utf8'));
  assert.ok(start >= 0, '模板中应包含待替换地址');
  return {
    buffer,
    replacements: {
      target: 'main',
      byteSpan: { start, length: Buffer.byteLength(url, 'utf8') },
    },
  };
}

test('随机令牌、独立短编号与访问基址', () => {
  const token = generateLinkToken();
  assert.equal(token.length, 43);
  assert.equal(isGeneratedLinkToken(token), true);
  assert.notEqual(generateLinkToken(), token);

  const shortId = generateShortId();
  assert.equal(isShortId(shortId), true);
  assert.notEqual(generateShortId(), shortId);
  assert.equal(isGeneratedLinkToken(shortId), false);
  assert.equal(isUsableLinkToken('legacy-token_value'), true);
  assert.equal(isUsableLinkToken('with space'), false);
  assert.equal(isUsableLinkToken(''), false);
  assert.equal(token.includes(shortId), false);

  assert.equal(
    normalizeTrustedBaseUrl('https://proxyhub.example.com/'),
    'https://proxyhub.example.com',
  );
  assert.equal(
    normalizeTrustedBaseUrl('https://ProxyHub.Example.com:443/proxyhub/'),
    'https://proxyhub.example.com/proxyhub',
  );
  // 默认 HTTP 部署：接受 http://（含端口与路径前缀），同样执行规范化。
  assert.equal(
    normalizeTrustedBaseUrl('http://proxyhub.example.com/'),
    'http://proxyhub.example.com',
  );
  assert.equal(
    normalizeTrustedBaseUrl('http://ProxyHub.Example.com:80/proxyhub/'),
    'http://proxyhub.example.com/proxyhub',
  );
  assert.equal(
    normalizeTrustedBaseUrl('http://192.168.1.10:8080/proxyhub/'),
    'http://192.168.1.10:8080/proxyhub',
  );
  for (const bad of [
    'https://user:pass@proxyhub.example.com',
    'http://user:pass@proxyhub.example.com',
    'https://proxyhub.example.com/?token=1',
    'http://proxyhub.example.com/?token=1',
    'https://proxyhub.example.com/#frag',
    '',
    '   ',
    'https://proxyhub.example.com/a b',
    'http://proxyhub.example.com/a b',
    'ftp://proxyhub.example.com',
    'javascript:alert(1)',
    'ws://proxyhub.example.com',
    'https://proxyhub.example.com//a',
    'http://proxyhub.example.com//a',
    'not a url',
  ]) {
    expectLinkError(() => normalizeTrustedBaseUrl(bad), 'INVALID_BASE_URL');
  }

  const base = normalizeTrustedBaseUrl('https://proxyhub.example.com/proxyhub/');
  const kinds: IssuedLinkKind[] = [
    'quick_provider',
    'quick_server_remote',
    'config_subscription',
    'config_provider',
    'shadowrocket_node',
  ];
  const urls = new Set<string>();
  for (const kind of kinds) {
    const url = buildSubscriptionUrl(base, kind, token);
    assert.equal(url.startsWith(`${base}/sub/`), true, url);
    assert.equal(url.includes('/api/'), false);
    assert.equal(url.includes(shortId), false);
    urls.add(url);
  }
  assert.equal(urls.size, kinds.length);
  assert.equal(
    buildSubscriptionUrl(base, 'quick_provider', token),
    `${base}/sub/clash/${token}`,
  );
  // HTTP 基址（含端口与路径前缀）同样正常生成订阅链接与路径前缀。
  assert.equal(
    buildSubscriptionUrl('http://192.168.1.10:8080/proxyhub/', 'quick_provider', token),
    `http://192.168.1.10:8080/proxyhub/sub/clash/${token}`,
  );
  assert.equal(
    buildSubscriptionUrl('http://proxyhub.local:8080', 'config_subscription', token),
    `http://proxyhub.local:8080/sub/config/${token}`,
  );
  assert.equal(subscriptionBasePath('http://192.168.1.10:8080/proxyhub/'), '/proxyhub');
  assert.equal(subscriptionBasePath('http://192.168.1.10:8080'), '');
  assert.equal(isSubscriptionPath('/proxyhub/sub/clash/x', '/proxyhub'), true);
  assert.equal(buildSubscriptionPath('shadowrocket_node', token), `/sub/rocket/${token}`);
  expectLinkError(() => buildSubscriptionPath('quick_provider', ''), 'INVALID_REQUEST');

  assert.equal(isSubscriptionPath('/sub/clash/x'), true);
  assert.equal(isSubscriptionPath('/sub'), true);
  assert.equal(isSubscriptionPath('/submarine'), false);
  assert.equal(isSubscriptionPath('/api/sub/clash/x'), false);

  const leakedUrl = `${BASE_URL}/sub/rocket/${token}?regionLimit=10&token=query-secret`;
  const redactedUrl = redactSensitiveUrl(leakedUrl);
  assert.equal(redactedUrl.includes(token), false);
  assert.equal(redactedUrl.includes('query-secret'), false);
  assert.equal(redactedUrl.includes('/sub/rocket/[REDACTED]'), true);
  const redactedText = redactSensitiveText(
    `访问失败 ${buildSubscriptionUrl(base, 'config_subscription', token)} Authorization: Bearer secret-bearer-value`,
  );
  assert.equal(redactedText.includes(token), false);
  assert.equal(redactedText.includes('secret-bearer-value'), false);

  assert.equal(loadConfig({}).publicBaseUrl, undefined);
  assert.equal('publicBaseUrl' in loadConfig({}), false);
  assert.equal(
    loadConfig({ PROXYHUB_PUBLIC_BASE_URL: 'https://hub.example.com/prefix/' }).publicBaseUrl,
    'https://hub.example.com/prefix',
  );
  // 默认 HTTP 部署：任意主机与端口均可作为访问基址。
  assert.equal(
    loadConfig({ PROXYHUB_PUBLIC_BASE_URL: 'http://hub.example.com/prefix/' }).publicBaseUrl,
    'http://hub.example.com/prefix',
  );
  assert.equal(
    loadConfig({ PROXYHUB_PUBLIC_BASE_URL: 'http://127.0.0.1:8787' }).publicBaseUrl,
    'http://127.0.0.1:8787',
  );
  for (const invalid of [
    'ftp://hub.example.com',
    'javascript:alert(1)',
    'http://user:pass@hub.example.com',
    'http://hub.example.com/?token=1',
    'http://hub.example.com/#frag',
  ]) {
    assert.throws(
      () => loadConfig({ PROXYHUB_PUBLIC_BASE_URL: invalid }),
      /PROXYHUB_PUBLIC_BASE_URL/,
      invalid,
    );
  }
});

test('快捷地址按客户端与上限复用、独立、幂等，撤销立即生效且重启后可再复制', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    const service = createLinkService(storage);

    const first = service.issueQuickLink({ client: 'clash', regionLimit: 1, createdAt: T0 });
    assert.equal(first.link.kind, 'quick_provider');
    assert.equal(first.link.client, 'clash');
    assert.equal(first.link.regionLimit, 1);
    assert.equal(first.reused, false);
    assert.equal(first.replayed, false);
    assert.equal(first.url, `${BASE_URL}/sub/clash/${first.link.token}`);
    assert.equal(isGeneratedLinkToken(first.link.token), true);
    assert.equal(isShortId(first.link.shortId), true);
    assert.notEqual(first.link.shortId, first.link.token);

    const same = service.issueQuickLink({ client: 'clash', regionLimit: 1, createdAt: T1 });
    assert.equal(same.link.id, first.link.id);
    assert.equal(same.link.token, first.link.token);
    assert.equal(same.url, first.url);
    assert.equal(same.reused, true);

    const five = service.issueQuickLink({ client: 'clash', regionLimit: 5, createdAt: T1 });
    assert.notEqual(five.link.id, first.link.id);
    assert.notEqual(five.link.token, first.link.token);
    assert.equal(five.link.regionLimit, 5);
    assert.equal(five.reused, false);

    const qxOne = service.issueQuickLink({ client: 'qx', regionLimit: 1, createdAt: T1 });
    assert.equal(qxOne.link.kind, 'quick_server_remote');
    assert.equal(qxOne.link.client, 'qx');
    assert.notEqual(qxOne.link.token, first.link.token);
    assert.equal(qxOne.url, `${BASE_URL}/sub/qx/${qxOne.link.token}`);

    // 1 → 5 → 1 再次得到最初地址。
    const backToOne = service.issueQuickLink({ client: 'clash', regionLimit: 1, createdAt: T2 });
    assert.equal(backToOne.link.id, first.link.id);
    assert.equal(backToOne.link.token, first.link.token);
    assert.equal(backToOne.reused, true);
    assert.equal(storage.links.listIssuedLinks().length, 3);

    const allShortIds = storage.links
      .listIssuedLinks({ includeRevoked: true })
      .map((item) => item.shortId);
    assert.equal(new Set(allShortIds).size, allShortIds.length);

    // 相同请求标识相同内容重试只产生同一记录；不同内容冲突。
    const requestId = newRequestId();
    const idem = service.issueQuickLink({
      client: 'clash',
      regionLimit: 3,
      requestId,
      createdAt: T2,
    });
    const idemReplay = service.issueQuickLink({
      client: 'clash',
      regionLimit: 3,
      requestId,
      createdAt: T3,
    });
    assert.equal(idemReplay.replayed, true);
    assert.equal(idemReplay.link.id, idem.link.id);
    assert.equal(idemReplay.link.token, idem.link.token);
    expectLinkError(
      () => service.issueQuickLink({ client: 'clash', regionLimit: 10, requestId }),
      'REQUEST_ID_CONFLICT',
    );

    // 撤销仅影响选中的快捷地址；其他客户端与上限不受影响。
    const revoked = service.revokeLink({
      linkId: first.link.id,
      revokedAt: T4,
      requestId: newRequestId(),
    });
    assert.equal(revoked.link.revokedAt, T4);
    assert.deepEqual(
      revoked.revokedLinks.map((item) => item.id),
      [first.link.id],
    );
    assert.equal(storage.links.resolveIssuedLinkByToken(first.link.token), null);
    assert.equal(storage.links.getIssuedLink(first.link.id)?.revokedAt, T4);
    assert.equal(storage.links.resolveIssuedLinkByToken(five.link.token)?.id, five.link.id);
    assert.equal(storage.links.resolveIssuedLinkByToken(qxOne.link.token)?.id, qxOne.link.id);
    assert.equal(
      storage.links.listRevocationRecords({ resourceType: 'issued_link' }).some(
        (record) => record.resourceId === first.link.id,
      ),
      true,
    );
    assert.equal(storage.links.listIssuedLinks().length, 3);
    assert.equal(storage.links.listIssuedLinks({ includeRevoked: true }).length, 4);
    // 4 条记录中：撤销的 1 条 + 有效 3 条（含不同上限/客户端与幂等创建的记录）。
    assert.equal(storage.links.listRevocationRecords({ resourceType: 'issued_link' }).length, 1);

    // 撤销后迟到重试（相同请求标识）返回原结论并标记撤销，不重建链接。
    service.revokeLink({ linkId: idem.link.id, revokedAt: T5 });
    const lateReplay = service.issueQuickLink({
      client: 'clash',
      regionLimit: 3,
      requestId,
      createdAt: T6,
    });
    assert.equal(lateReplay.replayed, true);
    assert.equal(lateReplay.link.id, idem.link.id);
    assert.equal(lateReplay.link.revokedAt, T5);
    assert.equal(storage.links.listIssuedLinks({ includeRevoked: true }).length, 4);

    // 新请求标识创建新地址，不复用已撤销令牌。
    const fresh = service.issueQuickLink({
      client: 'clash',
      regionLimit: 3,
      requestId: newRequestId(),
      createdAt: T6,
    });
    assert.equal(fresh.reused, false);
    assert.notEqual(fresh.link.id, idem.link.id);
    assert.notEqual(fresh.link.token, idem.link.token);
    assert.equal(storage.links.resolveIssuedLinkByToken(idem.link.token), null);

    const reissuedLimit1 = service.issueQuickLink({
      client: 'clash',
      regionLimit: 1,
      createdAt: T7,
    });
    assert.equal(reissuedLimit1.reused, false);
    assert.notEqual(reissuedLimit1.link.id, first.link.id);
    assert.notEqual(reissuedLimit1.link.token, first.link.token);

    expectLinkError(
      () => service.issueQuickLink({ client: 'other' as never, regionLimit: 1 }),
      'INVALID_REQUEST',
    );
    expectLinkError(
      () => service.issueQuickLink({ client: 'clash', regionLimit: 0 }),
      'INVALID_LIMIT',
    );
    expectLinkError(
      () => service.issueQuickLink({ client: 'clash', regionLimit: 1.5 }),
      'INVALID_LIMIT',
    );
    expectLinkError(
      () => service.issueQuickLink({ client: 'clash', regionLimit: 1, requestId: 'not-uuid' }),
      'INVALID_REQUEST',
    );
    const noBase = new LinkService(storage);
    expectLinkError(
      () => noBase.issueQuickLink({ client: 'clash', regionLimit: 2 }),
      'BASE_URL_REQUIRED',
    );
    expectLinkError(
      () => new LinkService(storage, { baseUrl: 'ftp://insecure.example.com' }),
      'INVALID_BASE_URL',
    );
    // HTTP 基址可用于生成订阅链接（默认 HTTP 部署）。
    const httpService = new LinkService(storage, {
      baseUrl: 'http://192.168.1.10:8080/prefix/',
    });
    assert.equal(httpService.trustedBaseUrl, 'http://192.168.1.10:8080/prefix');

    // 重启后有效地址可再次复制，撤销记录与幂等记录保留。
    storage.close();
    const reopened = openStorage(temp.dataDir);
    try {
      const reopenedService = createLinkService(reopened);
      const copied = reopenedService.issueQuickLink({ client: 'clash', regionLimit: 1 });
      assert.equal(copied.reused, true);
      assert.equal(copied.link.token, reissuedLimit1.link.token);
      assert.equal(
        reopenedService.issueQuickLink({ client: 'clash', regionLimit: 5 }).link.token,
        five.link.token,
      );
      assert.equal(reopened.links.resolveIssuedLinkByToken(first.link.token), null);
      assert.equal(reopened.links.resolveIssuedLinkByToken(idem.link.token), null);
      const replayAfterRestart = reopenedService.issueQuickLink({
        client: 'clash',
        regionLimit: 3,
        requestId,
      });
      assert.equal(replayAfterRestart.replayed, true);
      assert.equal(replayAfterRestart.link.id, idem.link.id);
    } finally {
      reopened.close();
    }
  } finally {
    temp.dispose();
  }
});

test('短编号冲突自动重试，且与令牌独立生成', () => {
  const temp = createTempStorage();
  try {
    const service = createLinkService(temp.storage);
    const first = service.issueQuickLink({ client: 'clash', regionLimit: 1, createdAt: T0 });
    let shortIdCalls = 0;
    const collisionService = new LinkService(temp.storage, {
      baseUrl: BASE_URL,
      ids: {
        shortId: () => {
          shortIdCalls += 1;
          return shortIdCalls === 1 ? first.link.shortId : generateShortId();
        },
      },
    });
    const next = collisionService.issueQuickLink({ client: 'clash', regionLimit: 5 });
    assert.equal(shortIdCalls >= 2, true);
    assert.notEqual(next.link.shortId, first.link.shortId);
    assert.equal(isShortId(next.link.shortId), true);
    assert.equal(isGeneratedLinkToken(next.link.token), true);
  } finally {
    temp.dispose();
  }
});

test('小火箭链接幂等重放与撤销后迟到重试不重建地址', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    const service = createLinkService(storage);
    createSourceWithNodes(storage, 'src-a', '来源 A', [
      makeRawNode('a-1', 'A1'),
      makeRawNode('a-2', 'A2'),
    ]);
    publishRegions(storage, 'batch-1', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-a', nodeKey: 'a-1', latencyMs: 10 },
          { sourceId: 'src-a', nodeKey: 'a-2', latencyMs: 20 },
        ],
      },
    ]);
    const requestId = newRequestId();
    const first = service.issueShadowrocketLink({
      sourceId: 'src-a',
      nodeKey: 'a-1',
      requestId,
      createdAt: T0,
    });
    const replay = service.issueShadowrocketLink({
      sourceId: 'src-a',
      nodeKey: 'a-1',
      requestId,
      createdAt: T1,
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.link.id, first.link.id);
    assert.equal(replay.link.token, first.link.token);
    expectLinkError(
      () =>
        service.issueShadowrocketLink({
          sourceId: 'src-a',
          nodeKey: 'a-2',
          requestId,
        }),
      'REQUEST_ID_CONFLICT',
    );
    assert.equal(storage.links.listIssuedLinks({ kind: 'shadowrocket_node' }).length, 1);

    service.revokeLink({ linkId: first.link.id, revokedAt: T2 });
    const late = service.issueShadowrocketLink({
      sourceId: 'src-a',
      nodeKey: 'a-1',
      requestId,
      createdAt: T3,
    });
    assert.equal(late.replayed, true);
    assert.equal(late.link.id, first.link.id);
    assert.equal(late.link.revokedAt, T2);
    assert.equal(
      storage.links.listIssuedLinks({ kind: 'shadowrocket_node', includeRevoked: true }).length,
      1,
    );
    const fresh = service.issueShadowrocketLink({
      sourceId: 'src-a',
      nodeKey: 'a-1',
      requestId: newRequestId(),
      createdAt: T3,
    });
    assert.equal(fresh.replayed, false);
    assert.notEqual(fresh.link.id, first.link.id);
    assert.notEqual(fresh.link.token, first.link.token);
    assert.equal(service.openSubscription('shadowrocket_node', first.link.token).ok, false);
    assert.equal(service.openSubscription('shadowrocket_node', fresh.link.token).ok, true);
  } finally {
    temp.dispose();
  }
});

test('完整配置与专属节点令牌成对签发、幂等重放、联动撤销与同名重建', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    const service = createLinkService(storage);
    const templateText =
      '﻿mixed-port: 7890\r\nproxy-providers:\r\n  main:\r\n    type: http\r\n    url: "https://old.example.invalid/clash/main.yaml?token=old-secret"\r\n    interval: 3600\r\n';
    const template = storage.templates.createTemplateVersion({
      id: 'tpl-config',
      client: 'clash',
      filename: 'base.yaml',
      content: templateText,
      createdAt: T0,
    });
    const oldUrl = 'https://old.example.invalid/clash/main.yaml?token=old-secret';
    const { replacements } = templateWithFrontUrl(templateText, oldUrl);
    const requestId = newRequestId();

    const first = service.createConfigSubscriptionWithLinks({
      name: '  日常精简版  ',
      client: 'clash',
      templateVersionId: template.id,
      replacements,
      regionLimit: 1,
      requestId,
      createdAt: T0,
    });
    assert.equal(first.replayed, false);
    assert.equal(first.config.name, '日常精简版');
    assert.equal(first.config.regionLimit, 1);
    assert.equal(first.config.requestId, requestId);
    assert.equal(first.subscriptionLink.kind, 'config_subscription');
    assert.equal(first.subscriptionLink.client, 'clash');
    assert.equal(first.subscriptionLink.regionLimit, 1);
    assert.equal(first.subscriptionLink.configSubscriptionId, first.config.id);
    assert.equal(first.providerLink.kind, 'config_provider');
    assert.equal(first.providerLink.client, 'clash');
    assert.equal(first.providerLink.regionLimit, 1);
    assert.equal(first.providerLink.configSubscriptionId, first.config.id);
    assert.notEqual(first.subscriptionLink.token, first.providerLink.token);
    assert.equal(first.subscriptionUrl, `${BASE_URL}/sub/config/${first.subscriptionLink.token}`);
    assert.equal(first.providerUrl, `${BASE_URL}/sub/provider/${first.providerLink.token}`);

    const shortIds = [
      first.config.shortId,
      first.subscriptionLink.shortId,
      first.providerLink.shortId,
    ];
    assert.equal(new Set(shortIds).size, 3);
    for (const shortId of shortIds) assert.equal(isShortId(shortId), true);
    for (const item of [first.subscriptionLink, first.providerLink]) {
      assert.equal(isGeneratedLinkToken(item.token), true);
      assert.equal(item.token.includes(first.config.shortId), false);
    }

    // 完整配置渲染：按字节范围替换 URL，BOM/CRLF 与其余内容逐字保留。
    const fullConfig = service.openSubscription('config_subscription', first.subscriptionLink.token);
    assert.equal(fullConfig.ok, true);
    if (fullConfig.ok) {
      const expected = Buffer.concat([
        Buffer.from('﻿mixed-port: 7890\r\nproxy-providers:\r\n  main:\r\n    type: http\r\n    url: "', 'utf8'),
        Buffer.from(first.providerUrl, 'utf8'),
        Buffer.from('"\r\n    interval: 3600\r\n', 'utf8'),
      ]);
      assert.deepEqual(Buffer.from(fullConfig.body), expected);
      assert.equal(fullConfig.contentType, 'text/yaml; charset=utf-8');
      assert.equal(fullConfig.headers['Cache-Control'], 'no-store');
    }
    const providerBeforePublish = service.openSubscription('config_provider', first.providerLink.token);
    assert.equal(providerBeforePublish.ok, true);
    if (providerBeforePublish.ok) assert.equal(providerBeforePublish.body, 'proxies: []\n');

    // 幂等重放：相同请求标识与内容返回同一份记录与令牌。
    const replay = service.createConfigSubscriptionWithLinks({
      name: '日常精简版',
      client: 'clash',
      templateVersionId: template.id,
      replacements,
      regionLimit: 1,
      requestId,
      createdAt: T1,
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.config.id, first.config.id);
    assert.equal(replay.subscriptionLink.token, first.subscriptionLink.token);
    assert.equal(replay.providerLink.token, first.providerLink.token);
    assert.equal(storage.configs.listConfigSubscriptions().length, 1);
    assert.equal(storage.links.listIssuedLinks().length, 2);
    expectLinkError(
      () =>
        service.createConfigSubscriptionWithLinks({
          name: '日常精简版',
          client: 'clash',
          templateVersionId: template.id,
          replacements,
          regionLimit: 5,
          requestId,
        }),
      'REQUEST_ID_CONFLICT',
    );

    // 同名同模板新建独立记录与短编号，不覆盖旧记录。
    const requestIdB = newRequestId();
    const second = service.createConfigSubscriptionWithLinks({
      name: '日常精简版',
      client: 'clash',
      templateVersionId: template.id,
      replacements,
      regionLimit: 5,
      requestId: requestIdB,
      createdAt: T1,
    });
    assert.notEqual(second.config.id, first.config.id);
    assert.notEqual(second.config.shortId, first.config.shortId);
    assert.notEqual(second.subscriptionLink.token, first.subscriptionLink.token);
    assert.notEqual(second.providerLink.token, first.providerLink.token);
    assert.equal(storage.configs.listConfigSubscriptions().length, 2);
    const allShortIds = [
      ...storage.configs
        .listConfigSubscriptions({ includeDeleted: true })
        .map((item) => item.shortId),
      ...storage.links.listIssuedLinks({ includeRevoked: true }).map((item) => item.shortId),
    ];
    assert.equal(new Set(allShortIds).size, allShortIds.length);

    // 撤销完整配置链接：联动专属节点链接；其他配置与快捷地址不受影响。
    const revoked = service.revokeLink({
      linkId: first.subscriptionLink.id,
      revokedAt: T4,
      requestId: newRequestId(),
    });
    assert.deepEqual(
      revoked.revokedLinks.map((item) => item.id).sort(),
      [first.providerLink.id, first.subscriptionLink.id].sort(),
    );
    assert.equal(storage.links.resolveIssuedLinkByToken(first.subscriptionLink.token), null);
    assert.equal(storage.links.resolveIssuedLinkByToken(first.providerLink.token), null);
    assert.equal(storage.configs.getConfigSubscription(first.config.id)?.deletedAt, null);
    assert.equal(
      storage.links.resolveIssuedLinkByToken(second.subscriptionLink.token)?.id,
      second.subscriptionLink.id,
    );
    assert.equal(
      storage.links.resolveIssuedLinkByToken(second.providerLink.token)?.id,
      second.providerLink.id,
    );
    const revokedOpen = service.openSubscription(
      'config_subscription',
      first.subscriptionLink.token,
    );
    assert.equal(revokedOpen.ok, false);
    if (!revokedOpen.ok) {
      assert.equal(revokedOpen.status, 404);
      assert.equal(revokedOpen.reason, 'revoked');
    }

    // 撤销后迟到重试不会重建记录或恢复地址。
    const late = service.createConfigSubscriptionWithLinks({
      name: '日常精简版',
      client: 'clash',
      templateVersionId: template.id,
      replacements,
      regionLimit: 1,
      requestId,
      createdAt: T5,
    });
    assert.equal(late.replayed, true);
    assert.equal(late.config.id, first.config.id);
    assert.equal(late.subscriptionLink.revokedAt, T4);
    assert.equal(late.providerLink.revokedAt, T4);
    assert.equal(storage.configs.listConfigSubscriptions().length, 2);
    assert.equal(storage.links.listIssuedLinks({ includeRevoked: true }).length, 4);

    // 删除第二份配置：标记删除并撤销两个令牌；迟到重试返回已删除记录，不重建。
    const deleted = storage.configs.deleteConfigSubscription({
      id: second.config.id,
      revokedAt: T5,
      reason: 'user_deleted',
      requestId: newRequestId(),
    });
    assert.equal(deleted.subscription.deletedAt, T5);
    assert.deepEqual(
      deleted.revokedLinks.map((item) => item.id).sort(),
      [second.providerLink.id, second.subscriptionLink.id].sort(),
    );
    const lateDeleted = service.createConfigSubscriptionWithLinks({
      name: '日常精简版',
      client: 'clash',
      templateVersionId: template.id,
      replacements,
      regionLimit: 5,
      requestId: requestIdB,
      createdAt: T6,
    });
    assert.equal(lateDeleted.replayed, true);
    assert.equal(lateDeleted.config.id, second.config.id);
    assert.equal(lateDeleted.config.deletedAt, T5);
    assert.notEqual(lateDeleted.subscriptionLink.revokedAt, null);
    assert.equal(storage.configs.listConfigSubscriptions({ includeDeleted: true }).length, 2);
    assert.equal(storage.links.listIssuedLinks({ includeRevoked: true }).length, 4);

    // 同名同模板重建得到新标识与新令牌，旧令牌继续失效。
    const third = service.createConfigSubscriptionWithLinks({
      name: '日常精简版',
      client: 'clash',
      templateVersionId: template.id,
      replacements,
      regionLimit: 5,
      requestId: newRequestId(),
      createdAt: T6,
    });
    assert.notEqual(third.config.id, first.config.id);
    assert.notEqual(third.config.id, second.config.id);
    assert.notEqual(third.config.shortId, second.config.shortId);
    assert.notEqual(third.subscriptionLink.token, second.subscriptionLink.token);
    assert.equal(storage.links.resolveIssuedLinkByToken(first.subscriptionLink.token), null);
    assert.equal(storage.links.resolveIssuedLinkByToken(second.subscriptionLink.token), null);
    assert.equal(
      storage.links.resolveIssuedLinkByToken(third.subscriptionLink.token)?.id,
      third.subscriptionLink.id,
    );

    // 仅撤销专属节点链接：不联动完整配置链接，也不删除配置。
    const providerOnly = service.revokeLink({
      linkId: third.providerLink.id,
      revokedAt: T7,
    });
    assert.deepEqual(
      providerOnly.revokedLinks.map((item) => item.id),
      [third.providerLink.id],
    );
    assert.equal(
      storage.links.resolveIssuedLinkByToken(third.subscriptionLink.token)?.id,
      third.subscriptionLink.id,
    );
    assert.equal(storage.configs.getConfigSubscription(third.config.id)?.deletedAt, null);

    // 输入校验。
    expectLinkError(
      () =>
        service.createConfigSubscriptionWithLinks({
          name: '   ',
          client: 'clash',
          templateVersionId: template.id,
          replacements,
          regionLimit: 1,
        }),
      'INVALID_REQUEST',
    );
    expectLinkError(
      () =>
        service.createConfigSubscriptionWithLinks({
          name: 'x',
          client: 'clash',
          templateVersionId: template.id,
          replacements,
          regionLimit: 0,
        }),
      'INVALID_LIMIT',
    );
    expectLinkError(
      () =>
        service.createConfigSubscriptionWithLinks({
          name: 'x',
          client: 'clash',
          templateVersionId: 'missing-template',
          replacements,
          regionLimit: 1,
        }),
      'NOT_FOUND',
    );
    expectLinkError(
      () =>
        service.createConfigSubscriptionWithLinks({
          name: 'x',
          client: 'qx',
          templateVersionId: template.id,
          replacements,
          regionLimit: 1,
        }),
      'INVALID_REQUEST',
    );
    expectLinkError(
      () =>
        service.createConfigSubscriptionWithLinks({
          name: 'x',
          client: 'clash',
          templateVersionId: template.id,
          replacements: undefined as never,
          regionLimit: 1,
        }),
      'INVALID_REQUEST',
    );
  } finally {
    temp.dispose();
  }
});

test('完整配置渲染优先按 PH08 模板 targetId 替换，未知目标拒绝输出', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    const service = createLinkService(storage);
    const clashTemplate =
      '﻿mixed-port: 7890\r\nproxy-providers:\r\n  main:\r\n    type: http\r\n    url: "https://old.example.invalid/clash/main.yaml?token=old"\r\n    interval: 3600\r\n';
    storage.templates.createTemplateVersion({
      id: 'tpl-clash-target',
      client: 'clash',
      filename: 'base.yaml',
      content: clashTemplate,
      createdAt: T0,
    });
    const clashConfig = service.createConfigSubscriptionWithLinks({
      name: 'targetId Clash',
      client: 'clash',
      templateVersionId: 'tpl-clash-target',
      replacements: { targetId: 'main' },
      regionLimit: 1,
      createdAt: T0,
    });
    const clashOpened = service.openSubscription(
      'config_subscription',
      clashConfig.subscriptionLink.token,
    );
    assert.equal(clashOpened.ok, true);
    if (clashOpened.ok) {
      const body = Buffer.from(clashOpened.body);
      assert.equal(body[0], 0xef);
      assert.equal(body[1], 0xbb);
      assert.equal(body[2], 0xbf);
      const text = body.toString('utf8');
      assert.equal(text.includes(clashConfig.providerUrl), true);
      assert.equal(text.includes('old.example.invalid'), false);
      assert.equal(text.includes('\r\n    interval: 3600\r\n'), true);
      assert.equal(text.includes('proxy-groups'), false);
      assert.equal(text.endsWith('interval: 3600\r\n'), true);
    }

    const qxTemplate =
      '[server_remote]\nhttps://old.example.invalid/qx/single?token=old, tag=主力线路, update-interval=86400, enabled=true\n[policy]\nstatic=ProxyHub, proxy\n';
    storage.templates.createTemplateVersion({
      id: 'tpl-qx-target',
      client: 'qx',
      filename: 'base.conf',
      content: qxTemplate,
      createdAt: T0,
    });
    const qxConfig = service.createConfigSubscriptionWithLinks({
      name: 'targetId QX',
      client: 'qx',
      templateVersionId: 'tpl-qx-target',
      replacements: { targetId: 'line:2' },
      regionLimit: 2,
      createdAt: T0,
    });
    const qxOpened = service.openSubscription(
      'config_subscription',
      qxConfig.subscriptionLink.token,
    );
    assert.equal(qxOpened.ok, true);
    if (qxOpened.ok) {
      const expected = Buffer.from(
        qxTemplate.replace('https://old.example.invalid/qx/single?token=old', qxConfig.providerUrl),
        'utf8',
      );
      assert.deepEqual(Buffer.from(qxOpened.body), expected);
    }

    const unknownTarget = service.createConfigSubscriptionWithLinks({
      name: '未知目标',
      client: 'clash',
      templateVersionId: 'tpl-clash-target',
      replacements: { targetId: 'missing-provider' },
      regionLimit: 1,
      createdAt: T1,
    });
    const unknownOpened = service.openSubscription(
      'config_subscription',
      unknownTarget.subscriptionLink.token,
    );
    assert.equal(unknownOpened.ok, false);
    if (!unknownOpened.ok) {
      assert.equal(unknownOpened.status, 503);
      assert.equal(unknownOpened.reason, 'render_unavailable');
      assert.equal(unknownOpened.message.includes('old.example.invalid'), false);
    }
  } finally {
    temp.dispose();
  }
});

test('小火箭链接绑定来源与节点摘要，仅改名保持身份，首页上限不影响资格', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    const service = createLinkService(storage);
    const jpNodes: RawNode[] = [
      makeRawNode('node-jp-1', '东京 01'),
      makeRawNode('node-jp-2', '东京 02'),
      makeRawNode('node-jp-3', '东京 03', { protocol: 'trojan' }),
    ];
    createSourceWithNodes(storage, 'src-jp', '日本线路', jpNodes);
    createSourceWithNodes(storage, 'src-us', '美国线路', [
      makeRawNode('node-us-1', '洛杉矶 01'),
    ]);
    publishRegions(storage, 'batch-1', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-jp', nodeKey: 'node-jp-1', name: '东京 01', latencyMs: 20 },
          { sourceId: 'src-jp', nodeKey: 'node-jp-2', name: '东京 02', latencyMs: 35 },
          { sourceId: 'src-jp', nodeKey: 'node-jp-3', name: '东京 03', latencyMs: 58 },
        ],
      },
      {
        regionCode: 'us',
        nodes: [{ sourceId: 'src-us', nodeKey: 'node-us-1', name: '洛杉矶 01', latencyMs: 90 }],
      },
    ]);
    storage.preferences.setHomeRegionLimit({ regionLimit: 1, updatedAt: T0 });

    const issued = service.issueShadowrocketLink({
      sourceId: 'src-jp',
      nodeKey: 'node-jp-3',
      createdAt: T0,
    });
    assert.equal(issued.link.kind, 'shadowrocket_node');
    assert.equal(issued.link.client, 'shadowrocket');
    assert.equal(issued.link.sourceId, 'src-jp');
    assert.equal(issued.link.nodeKey, 'node-jp-3');
    assert.equal(issued.link.regionLimit, null);
    assert.equal(issued.url, `${BASE_URL}/sub/rocket/${issued.link.token}`);
    assert.deepEqual(issued.link.metadata, { nodeName: '东京 03' });
    const again = service.issueShadowrocketLink({ sourceId: 'src-jp', nodeKey: 'node-jp-3' });
    assert.equal(again.reused, true);
    assert.equal(again.link.token, issued.link.token);

    // 仅从首页隐藏的第 3 名仍有资格：读取成功且列表独立于首页上限。
    const opened = service.openSubscription('shadowrocket_node', issued.link.token);
    assert.equal(opened.ok, true);
    if (opened.ok) {
      const decoded = decodeBase64Text(opened.body);
      assert.equal(decoded.startsWith('trojan://'), true);
      assert.equal(decoded.includes('node-jp-3.example.com'), true);
      assert.equal(decodeURIComponent(decoded).includes('东京 03'), true);
    }
    const validAtOne = service.listValidLinks({ kind: 'shadowrocket_node' });
    assert.equal(validAtOne.length, 1);
    assert.equal(validAtOne[0]?.link.id, issued.link.id);
    assert.equal(validAtOne[0]?.node?.rank, 3);
    assert.equal(validAtOne[0]?.nodeName, '东京 03');
    assert.equal(validAtOne[0]?.source?.name, '日本线路');
    assert.equal(validAtOne[0]?.node?.regionCode, 'jp');
    storage.preferences.setHomeRegionLimit({ regionLimit: 10, updatedAt: T1 });
    assert.deepEqual(
      service.listValidLinks({ kind: 'shadowrocket_node' }).map((item) => item.link.id),
      [issued.link.id],
    );
    storage.preferences.setHomeRegionLimit({ regionLimit: 1, updatedAt: T2 });

    // 主动撤销立即失效，其他链接与首页上限不变；改回 5 也不复活。
    const revoked = service.revokeLink({ linkId: issued.link.id, revokedAt: T3 });
    assert.equal(revoked.link.revokedAt, T3);
    assert.equal(storage.links.resolveIssuedLinkByToken(issued.link.token), null);
    assert.equal(service.listValidLinks({ kind: 'shadowrocket_node' }).length, 0);
    const history = service.listLinks({ kind: 'shadowrocket_node', includeRevoked: true });
    assert.equal(history.length, 1);
    assert.equal(history[0]?.status, 'revoked');
    assert.equal(history[0]?.url, issued.url);
    storage.preferences.setHomeRegionLimit({ regionLimit: 5, updatedAt: T4 });
    const afterRevoke = service.openSubscription('shadowrocket_node', issued.link.token);
    assert.equal(afterRevoke.ok, false);
    if (!afterRevoke.ok) assert.equal(afterRevoke.reason, 'revoked');

    const regenerated = service.issueShadowrocketLink({
      sourceId: 'src-jp',
      nodeKey: 'node-jp-3',
      createdAt: T4,
    });
    assert.equal(regenerated.reused, false);
    assert.notEqual(regenerated.link.id, issued.link.id);
    assert.notEqual(regenerated.link.token, issued.link.token);
    assert.equal(
      service.openSubscription('shadowrocket_node', issued.link.token).ok,
      false,
    );
    assert.equal(
      service.openSubscription('shadowrocket_node', regenerated.link.token).ok,
      true,
    );

    // 仅改名（同一 nodeKey）保持身份：旧链接无需重新生成，内容显示新名称。
    replaceSourceNodes(
      storage,
      'src-jp',
      [
        makeRawNode('node-jp-1', '东京 01'),
        makeRawNode('node-jp-2', '东京 02'),
        makeRawNode('node-jp-3', '东京 03 改名', { protocol: 'trojan' }),
      ],
      { expectedListVersion: 1, fetchedAt: T5 },
    );
    const stillValid = service.openSubscription('shadowrocket_node', regenerated.link.token);
    assert.equal(stillValid.ok, true);
    // 旧批次 listVersion=1 与当前清单版本=2 不一致时，核对当前清单仍含同一 nodeKey，继续有效。
    const listAfterRename = service.listValidLinks({ kind: 'shadowrocket_node' });
    assert.equal(listAfterRename.length, 1);
    assert.equal(listAfterRename[0]?.link.id, regenerated.link.id);

    publishRegions(storage, 'batch-2', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-jp', nodeKey: 'node-jp-1', latencyMs: 20, listVersion: 2 },
          { sourceId: 'src-jp', nodeKey: 'node-jp-2', latencyMs: 35, listVersion: 2 },
          {
            sourceId: 'src-jp',
            nodeKey: 'node-jp-3',
            name: '东京 03 改名',
            latencyMs: 58,
            listVersion: 2,
          },
        ],
      },
      {
        regionCode: 'us',
        nodes: [
          { sourceId: 'src-us', nodeKey: 'node-us-1', latencyMs: 90, listVersion: 1 },
        ],
      },
    ]);
    const renamedOpen = service.openSubscription('shadowrocket_node', regenerated.link.token);
    assert.equal(renamedOpen.ok, true);
    if (renamedOpen.ok) {
      assert.equal(decodeURIComponent(decodeBase64Text(renamedOpen.body)).includes('东京 03 改名'), true);
    }
    assert.equal(service.listValidLinks({ kind: 'shadowrocket_node' }).length, 1);

    // 连接参数变化形成新 nodeKey：与原节点视为不同节点，旧链接失去资格。
    replaceSourceNodes(
      storage,
      'src-jp',
      [
        makeRawNode('node-jp-1', '东京 01'),
        makeRawNode('node-jp-2', '东京 02'),
        makeRawNode('node-jp-3', '东京 03 改名', { protocol: 'trojan' }),
        makeRawNode('node-jp-3-v2', '东京 03 新参数', { protocol: 'trojan' }),
      ],
      { expectedListVersion: 2, fetchedAt: T6 },
    );
    publishRegions(storage, 'batch-3', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-jp', nodeKey: 'node-jp-3-v2', name: '东京 03 新参数', latencyMs: 50, listVersion: 3 },
        ],
      },
    ]);
    const staleNodeOpen = service.openSubscription('shadowrocket_node', regenerated.link.token);
    assert.equal(staleNodeOpen.ok, false);
    if (!staleNodeOpen.ok) assert.equal(staleNodeOpen.reason, 'node_ineligible');
    expectLinkError(
      () => service.issueShadowrocketLink({ sourceId: 'src-jp', nodeKey: 'node-jp-3' }),
      'NODE_NOT_ELIGIBLE',
    );
    const newIdentityLink = service.issueShadowrocketLink({
      sourceId: 'src-jp',
      nodeKey: 'node-jp-3-v2',
      createdAt: T6,
    });
    assert.notEqual(newIdentityLink.link.token, regenerated.link.token);
    assert.equal(
      service.openSubscription('shadowrocket_node', newIdentityLink.link.token).ok,
      true,
    );
    assert.equal(
      service.listValidLinks({ kind: 'shadowrocket_node' }).map((item) => item.link.id).join(','),
      newIdentityLink.link.id,
    );

    expectLinkError(
      () => service.issueShadowrocketLink({ sourceId: 'src-missing', nodeKey: 'node-jp-1' }),
      'NOT_FOUND',
    );
    expectLinkError(
      () => service.issueShadowrocketLink({ sourceId: 'src-jp', nodeKey: 'missing-node' }),
      'NODE_NOT_ELIGIBLE',
    );
  } finally {
    temp.dispose();
  }
});

test('资格变更事务内同步撤销：A→B→A 旧链接永久失效，来源停用/换链/删除仅影响对应单节点链接', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    const service = createLinkService(storage);
    createSourceWithNodes(storage, 'src-a', '来源 A', [makeRawNode('a-node', 'A 节点')]);
    createSourceWithNodes(storage, 'src-b', '来源 B', [makeRawNode('b-node', 'B 节点')]);
    createSourceWithNodes(storage, 'src-c', '不兼容来源', [
      makeRawNode('c-node', '插件节点', {
        extra: {
          plugin: 'obfs',
          'plugin-opts': { mode: 'tls', host: 'obfs.example.com' },
        },
      }),
    ]);
    createSourceWithNodes(storage, 'src-d', '可停用来源', [makeRawNode('d-node', 'D 节点')]);

    // 尚未发布任何结果时不能签发单节点链接。
    expectLinkError(
      () => service.issueShadowrocketLink({ sourceId: 'src-a', nodeKey: 'a-node' }),
      'NODE_NOT_ELIGIBLE',
    );

    const quickLink = service.issueQuickLink({ client: 'clash', regionLimit: 5, createdAt: T0 });
    publishRegions(storage, 'batch-1', [
      { regionCode: 'jp', nodes: [{ sourceId: 'src-a', nodeKey: 'a-node', latencyMs: 20 }] },
    ]);
    const linkA1 = service.issueShadowrocketLink({
      sourceId: 'src-a',
      nodeKey: 'a-node',
      createdAt: T0,
    });

    // 第 2 轮 B 胜出：同一事务内发布新批次并同步撤销 A 的单节点链接。
    const round2 = storage.transaction((tx) => {
      const published = publishRegions(tx, 'batch-2', [
        { regionCode: 'jp', nodes: [{ sourceId: 'src-b', nodeKey: 'b-node', latencyMs: 30 }] },
      ], { generatedAt: T1, publishedAt: T1 });
      const revokedLinks = reconcileShadowrocketLinksWithEligibility(tx, {
        eligibleNodes: collectEligibleNodesFromBatch(published.batch),
        reason: 'eligibility_changed',
        revokedAt: T1,
        requestId: newRequestId(),
      });
      return { published, revokedLinks };
    });
    assert.deepEqual(
      round2.revokedLinks.map((item) => item.id),
      [linkA1.link.id],
    );
    assert.equal(round2.revokedLinks[0]?.revokedAt, T1);
    assert.equal(storage.links.resolveIssuedLinkByToken(linkA1.link.token), null);
    expectLinkError(
      () => service.issueShadowrocketLink({ sourceId: 'src-a', nodeKey: 'a-node' }),
      'NODE_NOT_ELIGIBLE',
    );
    const linkB1 = service.issueShadowrocketLink({ sourceId: 'src-b', nodeKey: 'b-node' });

    // 第 3 轮 A 再次胜出：B 链接失效；A 旧链接仍永久失效，必须重新生成新令牌。
    const round3 = storage.transaction((tx) => {
      const published = publishRegions(
        tx,
        'batch-3',
        [
          { regionCode: 'jp', nodes: [{ sourceId: 'src-a', nodeKey: 'a-node', latencyMs: 10 }] },
          { regionCode: 'sg', nodes: [{ sourceId: 'src-d', nodeKey: 'd-node', latencyMs: 40 }] },
        ],
        { generatedAt: T2, publishedAt: T2 },
      );
      const revokedLinks = reconcileShadowrocketLinksWithEligibility(tx, {
        eligibleNodes: collectEligibleNodesFromBatch(published.batch),
        reason: 'eligibility_changed',
        revokedAt: T2,
      });
      return { published, revokedLinks };
    });
    assert.deepEqual(
      round3.revokedLinks.map((item) => item.id),
      [linkB1.link.id],
    );
    const oldA = service.openSubscription('shadowrocket_node', linkA1.link.token);
    assert.equal(oldA.ok, false);
    if (!oldA.ok) assert.equal(oldA.reason, 'revoked');
    const linkA2 = service.issueShadowrocketLink({ sourceId: 'src-a', nodeKey: 'a-node' });
    assert.notEqual(linkA2.link.id, linkA1.link.id);
    assert.notEqual(linkA2.link.token, linkA1.link.token);
    assert.equal(service.openSubscription('shadowrocket_node', linkA1.link.token).ok, false);
    assert.equal(service.openSubscription('shadowrocket_node', linkA2.link.token).ok, true);
    assert.equal(
      storage.links.listIssuedLinks({ kind: 'shadowrocket_node', includeRevoked: true }).length,
      3,
    );

    // 来源停用：保留缓存但不分发；确认停用同事务撤销该来源单节点链接，其他来源/配置链接不受影响。
    const linkD = service.issueShadowrocketLink({ sourceId: 'src-d', nodeKey: 'd-node' });
    const disabled = storage.transaction((tx) => {
      tx.sources.setSourceEnabled({ sourceId: 'src-d', enabled: false, updatedAt: T3 });
      return revokeShadowrocketLinksForSource(tx, {
        sourceId: 'src-d',
        reason: 'source_disabled',
        revokedAt: T3,
      });
    });
    assert.deepEqual(
      disabled.map((item) => item.id),
      [linkD.link.id],
    );
    assert.equal(storage.sources.getSource('src-d')?.enabled, false);
    const dOpen = service.openSubscription('shadowrocket_node', linkD.link.token);
    assert.equal(dOpen.ok, false);
    if (!dOpen.ok) assert.equal(dOpen.reason, 'revoked');
    assert.equal(service.openSubscription('shadowrocket_node', linkA2.link.token).ok, true);
    assert.equal(
      storage.links.resolveIssuedLinkByToken(quickLink.link.token)?.id,
      quickLink.link.id,
    );
    expectLinkError(
      () => service.issueShadowrocketLink({ sourceId: 'src-d', nodeKey: 'd-node' }),
      'NODE_NOT_ELIGIBLE',
    );
    storage.sources.setSourceEnabled({ sourceId: 'src-d', enabled: true, updatedAt: T4 });
    // 重新启用后旧地址不复活；复测通过后可重新生成新地址。
    assert.equal(service.openSubscription('shadowrocket_node', linkD.link.token).ok, false);
    const linkD2 = service.issueShadowrocketLink({ sourceId: 'src-d', nodeKey: 'd-node' });
    assert.notEqual(linkD2.link.token, linkD.link.token);
    assert.equal(service.openSubscription('shadowrocket_node', linkD2.link.token).ok, true);

    // 换链/清单替换：旧节点消失后同事务撤销其单节点链接，其他地址不受影响。
    const linkD3 = service.issueShadowrocketLink({ sourceId: 'src-d', nodeKey: 'd-node' });
    assert.equal(service.openSubscription('shadowrocket_node', linkD2.link.token).ok, true);
    // linkD2 与 linkD3 同一有效记录，重复签发复用同一地址；直接撤销后重新签发以覆盖场景。
    assert.equal(linkD3.link.id, linkD2.link.id);
    const removed = storage.transaction((tx) => {
      replaceSourceNodes(
        tx,
        'src-d',
        [makeRawNode('d-node-v2', 'D 节点新参数')],
        { expectedListVersion: 1, fetchedAt: T5, newUrl: 'https://src-d.example.com/new-sub' },
      );
      return revokeShadowrocketLinksForNodes(tx, {
        nodes: [{ sourceId: 'src-d', nodeKey: 'd-node' }],
        reason: 'source_changed',
        revokedAt: T5,
      });
    });
    assert.deepEqual(
      removed.map((item) => item.id),
      [linkD2.link.id],
    );
    assert.equal(service.openSubscription('shadowrocket_node', linkD2.link.token).ok, false);
    assert.equal(service.openSubscription('shadowrocket_node', linkA2.link.token).ok, true);
    assert.equal(
      storage.sources.getSource('src-d')?.url,
      'https://src-d.example.com/new-sub',
    );

    // 删除来源由存储层撤销绑定该来源的单节点链接，不影响其他地址。
    storage.transaction((tx) => {
      publishRegions(
        tx,
        'batch-4',
        [
          { regionCode: 'jp', nodes: [{ sourceId: 'src-a', nodeKey: 'a-node', latencyMs: 10 }] },
          { regionCode: 'sg', nodes: [{ sourceId: 'src-d', nodeKey: 'd-node-v2', latencyMs: 40, listVersion: 2 }] },
        ],
        { generatedAt: T6, publishedAt: T6 },
      );
      reconcileShadowrocketLinksWithEligibility(tx, {
        eligibleNodes: [
          { sourceId: 'src-a', nodeKey: 'a-node' },
          { sourceId: 'src-d', nodeKey: 'd-node-v2' },
        ],
        reason: 'eligibility_changed',
        revokedAt: T6,
      });
    });
    const linkD4 = service.issueShadowrocketLink({ sourceId: 'src-d', nodeKey: 'd-node-v2' });
    const deleteResult = storage.sources.deleteSource({
      sourceId: 'src-d',
      revokedAt: T7,
      reason: 'source_deleted',
      requestId: newRequestId(),
    });
    assert.deepEqual(deleteResult.revokedLinkIds, [linkD4.link.id]);
    assert.equal(service.openSubscription('shadowrocket_node', linkD4.link.token).ok, false);
    assert.equal(service.openSubscription('shadowrocket_node', linkA2.link.token).ok, true);

    // Shadowrocket 不兼容的节点拒绝签发。
    storage.transaction((tx) => {
      publishRegions(tx, 'batch-5', [
        { regionCode: 'jp', nodes: [{ sourceId: 'src-a', nodeKey: 'a-node', latencyMs: 10 }] },
        { regionCode: 'sg', nodes: [{ sourceId: 'src-c', nodeKey: 'c-node', latencyMs: 30 }] },
      ], { generatedAt: T7, publishedAt: T7 });
    });
    expectLinkError(
      () => service.issueShadowrocketLink({ sourceId: 'src-c', nodeKey: 'c-node' }),
      'SHADOWROCKET_UNSUPPORTED',
    );
  } finally {
    temp.dispose();
  }
});

test('有效记录批量查询独立于首页上限，失效记录保留且可查', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    const service = createLinkService(storage);
    createSourceWithNodes(storage, 'src-a', '来源 A', [
      makeRawNode('node-1', '节点一'),
      makeRawNode('node-2', '节点二'),
      makeRawNode('node-3', '节点三'),
    ]);
    publishRegions(storage, 'batch-1', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-a', nodeKey: 'node-1', latencyMs: 20 },
          { sourceId: 'src-a', nodeKey: 'node-2', latencyMs: 30 },
          { sourceId: 'src-a', nodeKey: 'node-3', latencyMs: 40 },
        ],
      },
    ]);
    storage.preferences.setHomeRegionLimit({ regionLimit: 1, updatedAt: T0 });

    const templateText = 'proxy-providers:\n  main:\n    url: "https://old.example.invalid/sub"\n';
    const template = storage.templates.createTemplateVersion({
      id: 'tpl-list',
      client: 'clash',
      filename: 'base.yaml',
      content: templateText,
      createdAt: T0,
    });
    const { replacements } = templateWithFrontUrl(templateText, 'https://old.example.invalid/sub');
    const quickOne = service.issueQuickLink({ client: 'clash', regionLimit: 1, createdAt: T0 });
    const quickFive = service.issueQuickLink({ client: 'clash', regionLimit: 5, createdAt: T0 });
    const qxOne = service.issueQuickLink({ client: 'qx', regionLimit: 1, createdAt: T0 });
    const configLinks = service.createConfigSubscriptionWithLinks({
      name: '完整配置',
      client: 'clash',
      templateVersionId: template.id,
      replacements,
      regionLimit: 1,
      createdAt: T0,
    });
    const nodeLink = service.issueShadowrocketLink({
      sourceId: 'src-a',
      nodeKey: 'node-3',
      createdAt: T0,
    });

    const valid = service.listValidLinks();
    assert.equal(valid.length, 6);
    const ids = valid.map((item) => item.link.id);
    assert.equal(ids.includes(quickOne.link.id), true);
    assert.equal(ids.includes(quickFive.link.id), true);
    assert.equal(ids.includes(qxOne.link.id), true);
    assert.equal(ids.includes(configLinks.subscriptionLink.id), true);
    assert.equal(ids.includes(configLinks.providerLink.id), true);
    assert.equal(ids.includes(nodeLink.link.id), true);
    assert.equal(
      service.listValidLinks({ kind: 'quick_provider' }).map((item) => item.link.id).sort().join(','),
      [quickOne.link.id, quickFive.link.id].sort().join(','),
    );
    assert.equal(service.listValidLinks({ kind: 'quick_server_remote' }).length, 1);
    assert.equal(service.listValidLinks({ kind: 'shadowrocket_node' }).length, 1);
    assert.equal(
      service.listValidLinks({ kind: 'shadowrocket_node' })[0]?.node?.rank,
      3,
    );
    const configView = valid.find((item) => item.link.id === configLinks.subscriptionLink.id);
    assert.equal(configView?.configSubscription?.name, '完整配置');
    assert.equal(configView?.url, configLinks.subscriptionUrl);
    assert.equal(configView?.valid, true);

    // 首页上限变化不影响有效记录列表。
    storage.preferences.setHomeRegionLimit({ regionLimit: 10, updatedAt: T1 });
    assert.deepEqual(
      service.listValidLinks().map((item) => item.link.id),
      ids,
    );
    storage.preferences.setHomeRegionLimit({ regionLimit: 1, updatedAt: T2 });

    // 撤销后默认有效列表不再包含，保留记录可通过 includeRevoked 查询。
    service.revokeLink({ linkId: quickOne.link.id, revokedAt: T3 });
    const afterRevoke = service.listValidLinks().map((item) => item.link.id);
    assert.equal(afterRevoke.includes(quickOne.link.id), false);
    assert.equal(afterRevoke.length, 5);
    const history = service.listLinks({ includeRevoked: true });
    const revokedView = history.find((item) => item.link.id === quickOne.link.id);
    assert.equal(revokedView?.valid, false);
    assert.equal(revokedView?.status, 'revoked');
    assert.equal(revokedView?.url, quickOne.url);
    const defaultList = service.listLinks();
    assert.equal(defaultList.some((item) => item.link.id === quickOne.link.id), false);
    assert.equal(storage.links.listIssuedLinks({ includeRevoked: true }).length, 6);

    // 节点失去当前资格（即使尚未写入撤销记录）也不再视为有效、读取被拒绝。
    publishRegions(storage, 'batch-2', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-a', nodeKey: 'node-1', latencyMs: 20 },
          { sourceId: 'src-a', nodeKey: 'node-2', latencyMs: 30 },
        ],
      },
    ]);
    assert.equal(
      service.listValidLinks({ kind: 'shadowrocket_node' }).length,
      0,
    );
    const ineligibleView = service
      .listLinks({ kind: 'shadowrocket_node' })
      .find((item) => item.link.id === nodeLink.link.id);
    assert.equal(ineligibleView?.valid, false);
    assert.equal(ineligibleView?.status, 'node_ineligible');
    const denied = service.openSubscription('shadowrocket_node', nodeLink.link.token);
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.reason, 'node_ineligible');
    // 其他类型的地址不受节点资格变化影响。
    assert.equal(service.listValidLinks().length, 4);
  } finally {
    temp.dispose();
  }
});

test('联动撤销接口必须在写事务内执行，支持整体回滚且只影响目标链接', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    const service = createLinkService(storage);
    createSourceWithNodes(storage, 'src-a', '来源 A', [
      makeRawNode('a-1', 'A1'),
      makeRawNode('a-2', 'A2'),
    ]);
    createSourceWithNodes(storage, 'src-b', '来源 B', [makeRawNode('b-1', 'B1')]);
    publishRegions(storage, 'batch-1', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-a', nodeKey: 'a-1', latencyMs: 10 },
          { sourceId: 'src-a', nodeKey: 'a-2', latencyMs: 20 },
          { sourceId: 'src-b', nodeKey: 'b-1', latencyMs: 30 },
        ],
      },
    ]);
    const quick = service.issueQuickLink({ client: 'clash', regionLimit: 5, createdAt: T0 });
    const a1 = service.issueShadowrocketLink({ sourceId: 'src-a', nodeKey: 'a-1' });
    const a2 = service.issueShadowrocketLink({ sourceId: 'src-a', nodeKey: 'a-2' });
    const b1 = service.issueShadowrocketLink({ sourceId: 'src-b', nodeKey: 'b-1' });

    expectLinkError(
      () =>
        reconcileShadowrocketLinksWithEligibility(storage, {
          eligibleNodes: [{ sourceId: 'src-b', nodeKey: 'b-1' }],
        }),
      'STATE_CONFLICT',
    );
    expectLinkError(
      () =>
        revokeShadowrocketLinksForNodes(storage, {
          nodes: [{ sourceId: 'src-a', nodeKey: 'a-1' }],
        }),
      'STATE_CONFLICT',
    );
    expectLinkError(
      () => revokeShadowrocketLinksForSource(storage, { sourceId: 'src-a' }),
      'STATE_CONFLICT',
    );

    // 外层事务回滚时，事务内撤销一起回滚。
    assert.throws(
      () => {
        storage.transaction((tx) => {
          revokeShadowrocketLinksForNodes(tx, {
            nodes: [{ sourceId: 'src-a', nodeKey: 'a-1' }],
            reason: 'rollback_test',
            revokedAt: T3,
          });
          throw new Error('模拟后续写入失败');
        });
      },
      (error: unknown) =>
        error instanceof Error &&
        (error as { cause?: unknown }).cause instanceof Error &&
        (error as { cause: Error }).cause.message === '模拟后续写入失败',
    );
    for (const link of [a1, a2, b1, quick]) {
      assert.equal(storage.links.resolveIssuedLinkByToken(link.link.token)?.id, link.link.id);
    }

    // 指定节点撤销只影响该节点链接。
    const revokedA1 = storage.transaction((tx) =>
      revokeShadowrocketLinksForNodes(tx, {
        nodes: [{ sourceId: 'src-a', nodeKey: 'a-1' }],
        reason: 'node_ineligible',
        revokedAt: T4,
        requestId: newRequestId(),
      }),
    );
    assert.deepEqual(
      revokedA1.map((item) => item.id),
      [a1.link.id],
    );
    assert.equal(storage.links.resolveIssuedLinkByToken(a1.link.token), null);
    assert.equal(storage.links.resolveIssuedLinkByToken(a2.link.token)?.id, a2.link.id);
    assert.equal(storage.links.resolveIssuedLinkByToken(b1.link.token)?.id, b1.link.id);
    assert.equal(storage.links.resolveIssuedLinkByToken(quick.link.token)?.id, quick.link.id);
    // 重复撤销同一节点不再产生新记录。
    const repeat = storage.transaction((tx) =>
      revokeShadowrocketLinksForNodes(tx, {
        nodes: [{ sourceId: 'src-a', nodeKey: 'a-1' }],
        reason: 'node_ineligible',
        revokedAt: T5,
      }),
    );
    assert.deepEqual(repeat, []);

    // 按来源撤销只影响该来源的剩余单节点链接。
    const revokedA2 = storage.transaction((tx) =>
      revokeShadowrocketLinksForSource(tx, {
        sourceId: 'src-a',
        reason: 'source_disabled',
        revokedAt: T5,
      }),
    );
    assert.deepEqual(
      revokedA2.map((item) => item.id),
      [a2.link.id],
    );
    assert.equal(storage.links.resolveIssuedLinkByToken(b1.link.token)?.id, b1.link.id);
    assert.equal(storage.links.resolveIssuedLinkByToken(quick.link.token)?.id, quick.link.id);

    // 资格集合为空时撤销剩余单节点链接，其他类型地址不受影响。
    const revokedAll = storage.transaction((tx) =>
      reconcileShadowrocketLinksWithEligibility(tx, {
        eligibleNodes: [],
        reason: 'eligibility_changed',
        revokedAt: T6,
      }),
    );
    assert.deepEqual(
      revokedAll.map((item) => item.id),
      [b1.link.id],
    );
    assert.equal(storage.links.resolveIssuedLinkByToken(quick.link.token)?.id, quick.link.id);
    assert.deepEqual(
      storage.links
        .listIssuedLinks({ kind: 'shadowrocket_node', includeRevoked: true })
        .map((item) => item.id)
        .sort(),
      [a1.link.id, a2.link.id, b1.link.id].sort(),
    );
    assert.deepEqual(collectEligibleNodesFromBatch(null), []);
  } finally {
    temp.dispose();
  }
});

test('暂停分发阻断受影响订阅读取与有效列表，解除后恢复未撤销地址', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    const service = createLinkService(storage);
    createSourceWithNodes(storage, 'src-a', '来源 A', [makeRawNode('a-1', 'A1')]);
    createSourceWithNodes(storage, 'src-b', '来源 B', [makeRawNode('b-1', 'B1')]);
    publishRegions(storage, 'batch-1', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-a', nodeKey: 'a-1', latencyMs: 10 },
          { sourceId: 'src-b', nodeKey: 'b-1', latencyMs: 20 },
        ],
      },
    ]);
    const templateText = 'proxy-providers:\n  main:\n    url: "https://old.example.invalid/sub"\n';
    const template = storage.templates.createTemplateVersion({
      id: 'tpl-suspend',
      client: 'clash',
      filename: 'base.yaml',
      content: templateText,
      createdAt: T0,
    });
    const { replacements } = templateWithFrontUrl(templateText, 'https://old.example.invalid/sub');
    const quickA = service.issueQuickLink({ client: 'clash', regionLimit: 1, createdAt: T0 });
    const quickQx = service.issueQuickLink({ client: 'qx', regionLimit: 5, createdAt: T0 });
    const configLinks = service.createConfigSubscriptionWithLinks({
      name: '配置',
      client: 'clash',
      templateVersionId: template.id,
      replacements,
      regionLimit: 1,
      createdAt: T0,
    });
    const linkA = service.issueShadowrocketLink({ sourceId: 'src-a', nodeKey: 'a-1' });
    const linkB = service.issueShadowrocketLink({ sourceId: 'src-b', nodeKey: 'b-1' });

    const suspend = (suspension: Parameters<typeof storage.publishing.updateSuspension>[0]['suspension']) => {
      const generation = storage.publishing.getDistribution().generation;
      return storage.publishing.updateSuspension({
        suspension,
        expectedGeneration: generation,
        updatedAt: T3,
      });
    };

    suspend({
      scope: { kind: 'all' },
      reason: 'state_unverified',
      message: '状态核对中',
      since: T3,
    });
    for (const [kind, token] of [
      ['quick_provider', quickA.link.token],
      ['quick_server_remote', quickQx.link.token],
      ['config_subscription', configLinks.subscriptionLink.token],
      ['config_provider', configLinks.providerLink.token],
      ['shadowrocket_node', linkA.link.token],
    ] as const) {
      const result = service.openSubscription(kind, token);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.status, 503);
        assert.equal(result.code, 'DISTRIBUTION_SUSPENDED');
        assert.equal(result.reason, 'suspended');
      }
    }
    assert.equal(service.listValidLinks().length, 0);
    assert.equal(
      service.listLinks().every((item) => item.status === 'suspended'),
      true,
    );

    // 解除暂停后未撤销地址恢复。
    suspend(null);
    assert.equal(service.openSubscription('quick_provider', quickA.link.token).ok, true);
    assert.equal(service.openSubscription('shadowrocket_node', linkA.link.token).ok, true);
    assert.equal(service.listValidLinks().length, 6);

    // 资源范围暂停只影响选定对象。
    suspend({
      scope: { kind: 'resources', resourceIds: [configLinks.config.id] },
      reason: 'revocation_unverified',
      message: '配置撤销未核实',
      since: T3,
    });
    expectSubscriptionDenied(
      service.openSubscription('config_subscription', configLinks.subscriptionLink.token),
      503,
      'suspended',
    );
    expectSubscriptionDenied(
      service.openSubscription('config_provider', configLinks.providerLink.token),
      503,
      'suspended',
    );
    assert.equal(service.openSubscription('quick_provider', quickA.link.token).ok, true);
    assert.equal(service.openSubscription('shadowrocket_node', linkA.link.token).ok, true);

    // 来源范围暂停阻断该来源单节点链接与含该来源节点的聚合链接。
    suspend({
      scope: { kind: 'sources', sourceIds: ['src-a'] },
      reason: 'revocation_unverified',
      message: '来源 A 撤销未核实',
      since: T3,
    });
    expectSubscriptionDenied(
      service.openSubscription('shadowrocket_node', linkA.link.token),
      503,
      'suspended',
    );
    assert.equal(service.openSubscription('shadowrocket_node', linkB.link.token).ok, true);
    expectSubscriptionDenied(
      service.openSubscription('quick_provider', quickA.link.token),
      503,
      'suspended',
    );
    expectSubscriptionDenied(
      service.openSubscription('config_subscription', configLinks.subscriptionLink.token),
      503,
      'suspended',
    );
    assert.equal(
      service.listValidLinks().map((item) => item.link.id).join(','),
      linkB.link.id,
    );
    suspend(null);
    assert.equal(service.listValidLinks().length, 6);
  } finally {
    temp.dispose();
  }
});

test('完整配置与快捷/专属节点按令牌绑定的客户端与上限返回节点，重启后仍可读取', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    const service = createLinkService(storage);
    const jpNodes: RawNode[] = [
      makeRawNode('jp-1', '东京 01'),
      makeRawNode('jp-2', '东京 02'),
      makeRawNode('jp-3', '东京 03'),
      makeRawNode('jp-4', '东京 04'),
    ];
    createSourceWithNodes(storage, 'src-jp', '日本线路', jpNodes);
    createSourceWithNodes(storage, 'src-us', '美国线路', [
      makeRawNode('us-1', '洛杉矶 01'),
      makeRawNode('us-2', '洛杉矶 02'),
    ]);
    publishRegions(storage, 'batch-1', [
      {
        regionCode: 'jp',
        nodes: [
          { sourceId: 'src-jp', nodeKey: 'jp-1', name: '东京 01', latencyMs: 20 },
          { sourceId: 'src-jp', nodeKey: 'jp-2', name: '东京 02', latencyMs: 30 },
          { sourceId: 'src-jp', nodeKey: 'jp-3', name: '东京 03', latencyMs: 40 },
          { sourceId: 'src-jp', nodeKey: 'jp-4', name: '东京 04', latencyMs: 50 },
        ],
      },
      {
        regionCode: 'us',
        nodes: [
          { sourceId: 'src-us', nodeKey: 'us-1', name: '洛杉矶 01', latencyMs: 80 },
          { sourceId: 'src-us', nodeKey: 'us-2', name: '洛杉矶 02', latencyMs: 90 },
        ],
      },
    ]);
    storage.preferences.setHomeRegionLimit({ regionLimit: 10, updatedAt: T0 });

    const quickClash = service.issueQuickLink({ client: 'clash', regionLimit: 1, createdAt: T0 });
    const quickQx = service.issueQuickLink({ client: 'qx', regionLimit: 2, createdAt: T0 });
    const templateText =
      '﻿mixed-port: 7890\r\nproxy-providers:\r\n  main:\r\n    type: http\r\n    url: "https://old.example.invalid/clash/main.yaml?token=old"\r\n    interval: 3600\r\n';
    const template = storage.templates.createTemplateVersion({
      id: 'tpl-full',
      client: 'clash',
      filename: 'base.yaml',
      content: templateText,
      createdAt: T0,
    });
    const { replacements } = templateWithFrontUrl(
      templateText,
      'https://old.example.invalid/clash/main.yaml?token=old',
    );
    const configOne = service.createConfigSubscriptionWithLinks({
      name: '每地区 1 个',
      client: 'clash',
      templateVersionId: template.id,
      replacements,
      regionLimit: 1,
      createdAt: T0,
    });
    const configTwo = service.createConfigSubscriptionWithLinks({
      name: '每地区 2 个',
      client: 'clash',
      templateVersionId: template.id,
      replacements,
      regionLimit: 2,
      createdAt: T0,
    });

    const clashOne = service.openSubscription('quick_provider', quickClash.link.token);
    assert.equal(clashOne.ok, true);
    if (clashOne.ok) {
      const text = String(clashOne.body);
      assert.equal(text.includes('东京 01'), true);
      assert.equal(text.includes('东京 02'), false);
      assert.equal(text.includes('洛杉矶 01'), true);
      assert.equal(text.includes('洛杉矶 02'), false);
      assert.equal(text.includes('proxies:'), true);
    }
    const qxTwo = service.openSubscription('quick_server_remote', quickQx.link.token);
    assert.equal(qxTwo.ok, true);
    if (qxTwo.ok) {
      const lines = String(qxTwo.body).trim().split('\n');
      assert.equal(lines.length, 4);
      assert.equal(lines.some((line) => line.includes('tag=东京 02')), true);
      assert.equal(lines.some((line) => line.includes('tag=东京 03')), false);
    }

    const providerOne = service.openSubscription('config_provider', configOne.providerLink.token);
    assert.equal(providerOne.ok, true);
    if (providerOne.ok) {
      const text = String(providerOne.body);
      assert.equal(text.includes('东京 01'), true);
      assert.equal(text.includes('东京 02'), false);
      assert.equal(text.includes('洛杉矶 01'), true);
    }
    const providerTwo = service.openSubscription('config_provider', configTwo.providerLink.token);
    assert.equal(providerTwo.ok, true);
    if (providerTwo.ok) {
      const text = String(providerTwo.body);
      assert.equal(text.includes('东京 02'), true);
      assert.equal(text.includes('东京 03'), false);
      assert.equal(text.includes('洛杉矶 02'), true);
    }

    // 完整配置内容按模板逐字替换为目标专属地址，BOM/CRLF 保留。
    const full = service.openSubscription('config_subscription', configOne.subscriptionLink.token);
    assert.equal(full.ok, true);
    if (full.ok) {
      const body = Buffer.from(full.body);
      assert.equal(body[0], 0xef);
      assert.equal(body[1], 0xbb);
      assert.equal(body[2], 0xbf);
      assert.equal(body.toString('utf8').includes('\r\n'), true);
      assert.equal(body.toString('utf8').includes(configOne.providerUrl), true);
      assert.equal(body.toString('utf8').includes('old.example.invalid'), false);
      assert.equal(body.toString('utf8').includes('interval: 3600'), true);
    }

    // 跨资源/错误类型使用返回 404，不泄露令牌是否存在。
    const cross1 = service.openSubscription('config_provider', configOne.subscriptionLink.token);
    assert.equal(cross1.ok, false);
    if (!cross1.ok) assert.equal(cross1.reason, 'kind_mismatch');
    const cross2 = service.openSubscription('config_subscription', configOne.providerLink.token);
    assert.equal(cross2.ok, false);
    if (!cross2.ok) assert.equal(cross2.reason, 'kind_mismatch');
    const cross3 = service.openSubscription('quick_provider', configOne.subscriptionLink.token);
    assert.equal(cross3.ok, false);
    if (!cross3.ok) assert.equal(cross3.status, 404);
    const unknown = service.openSubscription('quick_provider', generateLinkToken());
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.equal(unknown.reason, 'unknown_token');

    // 自定义渲染器接口（供 PH21 注入模板解析器结果）。
    const customService = createLinkService(storage, {
      configRenderer: ({ config, providerUrl }) => `config=${config.name}\nprovider=${providerUrl}\n`,
    });
    const custom = customService.openSubscription(
      'config_subscription',
      configTwo.subscriptionLink.token,
    );
    assert.equal(custom.ok, true);
    if (custom.ok) {
      assert.equal(
        Buffer.from(custom.body).toString('utf8'),
        `config=每地区 2 个\nprovider=${configTwo.providerUrl}\n`,
      );
    }

    // 没有可用替换范围的配置拒绝渲染，不回显原模板内容。
    const noSpan = service.createConfigSubscriptionWithLinks({
      name: '缺少范围',
      client: 'clash',
      templateVersionId: template.id,
      replacements: { target: 'main' },
      regionLimit: 1,
      createdAt: T1,
    });
    const unrenderable = service.openSubscription(
      'config_subscription',
      noSpan.subscriptionLink.token,
    );
    assert.equal(unrenderable.ok, false);
    if (!unrenderable.ok) {
      assert.equal(unrenderable.status, 503);
      assert.equal(unrenderable.reason, 'render_unavailable');
      assert.equal(unrenderable.message.includes('old.example.invalid'), false);
    }

    // 后台改密不影响有效订阅读取与快捷地址复用。
    storage.auth.setAdminCredential({
      passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$test-hash-value',
      updatedAt: T4,
    });
    assert.equal(service.openSubscription('quick_provider', quickClash.link.token).ok, true);
    assert.equal(
      service.openSubscription('config_subscription', configOne.subscriptionLink.token).ok,
      true,
    );

    // 重启后所有有效地址保持可读取、可再次复制。
    storage.close();
    const reopened = openStorage(temp.dataDir);
    try {
      const reopenedService = createLinkService(reopened);
      assert.equal(
        reopenedService.issueQuickLink({ client: 'clash', regionLimit: 1 }).link.token,
        quickClash.link.token,
      );
      assert.equal(
        reopenedService.openSubscription('quick_provider', quickClash.link.token).ok,
        true,
      );
      assert.equal(
        reopenedService.openSubscription('config_subscription', configOne.subscriptionLink.token)
          .ok,
        true,
      );
      assert.equal(
        reopenedService.openSubscription('config_provider', configOne.providerLink.token).ok,
        true,
      );
      const quickBeforeRevoke = reopenedService.issueQuickLink({
        client: 'clash',
        regionLimit: 1,
      });
      reopenedService.revokeLink({ linkId: quickBeforeRevoke.link.id, revokedAt: T5 });
      reopened.close();
      const reopenedAgain = openStorage(temp.dataDir);
      try {
        const againService = createLinkService(reopenedAgain);
        assert.equal(
          againService.openSubscription('quick_provider', quickClash.link.token).ok,
          false,
        );
        assert.equal(
          againService.listLinks({ includeRevoked: true }).find(
            (item) => item.link.id === quickClash.link.id,
          )?.status,
          'revoked',
        );
        const newQuick = againService.issueQuickLink({ client: 'clash', regionLimit: 1 });
        assert.equal(newQuick.reused, false);
        assert.notEqual(newQuick.link.token, quickClash.link.token);
        assert.equal(
          againService.openSubscription('config_provider', configOne.providerLink.token).ok,
          true,
        );
      } finally {
        reopenedAgain.close();
      }
    } finally {
      try {
        reopened.close();
      } catch {
        // 已关闭时忽略。
      }
    }
  } finally {
    temp.dispose();
  }
});
