import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openStorage, createNodeStorageFs } from '../src/storage/index.ts';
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
  expectStorageError,
  sampleNodes,
} from './storage-test-helpers.ts';

function sha256(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

test('管理员凭据与会话：窄范围写入、过期、退出与改密失效', () => {
  const temp = createTempStorage();
  try {
    const { storage } = temp;
    assert.equal(storage.auth.getAdminCredential(), null);

    storage.preferences.setHomeRegionLimit({ regionLimit: 7, updatedAt: T0 });
    const template = storage.templates.createTemplateVersion({
      id: 'tpl-auth',
      client: 'clash',
      filename: 'base.yaml',
      content: 'proxies: []\n',
      createdAt: T0,
    });
    storage.configs.createConfigSubscription({
      id: 'cfg-auth',
      name: '认证隔离配置',
      client: 'clash',
      templateVersionId: template.id,
      replacements: { provider: 'main' },
      regionLimit: 3,
      shortId: 'AAAAAA',
      createdAt: T0,
    });
    const issued = storage.links.issueIssuedLink({
      id: 'link-auth',
      kind: 'quick_provider',
      client: 'clash',
      token: 'auth-quick-token-0001',
      shortId: 'BBBBBB',
      regionLimit: 3,
      createdAt: T0,
    });

    const s1 = storage.auth.createAdminSession({
      id: 'sess-1',
      tokenHash: 'session-hash-1',
      createdAt: T0,
      expiresAt: T5,
    });
    assert.equal(s1.revokedAt, null);
    storage.auth.createAdminSession({
      id: 'sess-2',
      tokenHash: 'session-hash-2',
      createdAt: T0,
      expiresAt: T5,
    });
    expectStorageError(
      () =>
        storage.auth.createAdminSession({
          id: 'sess-1',
          tokenHash: 'session-hash-3',
          createdAt: T0,
          expiresAt: T5,
        }),
      'ALREADY_EXISTS',
    );
    expectStorageError(
      () =>
        storage.auth.createAdminSession({
          id: 'sess-3',
          tokenHash: 'session-hash-1',
          createdAt: T0,
          expiresAt: T5,
        }),
      'ALREADY_EXISTS',
    );
    expectStorageError(
      () =>
        storage.auth.createAdminSession({
          id: 'sess-4',
          tokenHash: 'session-hash-4',
          createdAt: T1,
          expiresAt: T1,
        }),
      'VALIDATION_ERROR',
    );

    assert.equal(
      storage.auth.findActiveAdminSession({ tokenHash: 'session-hash-1', at: T1 })?.id,
      'sess-1',
    );
    assert.equal(
      storage.auth.findActiveAdminSession({ tokenHash: 'session-hash-1', at: T5 }),
      null,
    );

    const revoked = storage.auth.revokeAdminSession({ sessionId: 'sess-1', revokedAt: T2 });
    assert.equal(revoked.revokedAt, T2);
    assert.equal(
      storage.auth.findActiveAdminSession({ tokenHash: 'session-hash-1', at: T3 }),
      null,
    );
    const revokedAgain = storage.auth.revokeAdminSession({ sessionId: 'sess-1', revokedAt: T3 });
    assert.equal(revokedAgain.revokedAt, T2);
    assert.equal(
      storage.auth.findActiveAdminSession({ tokenHash: 'session-hash-2', at: T3 })?.id,
      'sess-2',
    );
    assert.equal(storage.auth.listAdminSessions().length, 1);
    assert.equal(storage.auth.listAdminSessions({ includeRevoked: true }).length, 2);

    storage.auth.createAdminSession({
      id: 'sess-3',
      tokenHash: 'session-hash-3',
      createdAt: T1,
      expiresAt: T5,
    });
    const credentialResult = storage.auth.setAdminCredential({
      passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$hash-secret-value',
      updatedAt: T3,
    });
    assert.equal(credentialResult.credential.passwordHash, '$argon2id$v=19$m=65536,t=3,p=4$hash-secret-value');
    assert.equal(credentialResult.credential.updatedAt, T3);
    assert.equal(credentialResult.revokedSessionCount, 2);
    assert.equal(storage.auth.listAdminSessions().length, 0);
    assert.equal(storage.auth.listAdminSessions({ includeRevoked: true }).length, 3);
    assert.equal(
      storage.auth.findActiveAdminSession({ tokenHash: 'session-hash-2', at: T3 }),
      null,
    );
    assert.equal(
      storage.auth.findActiveAdminSession({ tokenHash: 'session-hash-3', at: T3 }),
      null,
    );

    storage.auth.createAdminSession({
      id: 'sess-4',
      tokenHash: 'session-hash-4',
      createdAt: T4,
      expiresAt: T5,
    });
    assert.equal(storage.auth.revokeAllAdminSessions(T4), 1);
    assert.equal(
      storage.auth.findActiveAdminSession({ tokenHash: 'session-hash-4', at: T4 }),
      null,
    );

    // 修改凭据/会话不影响偏好、配置与订阅链接。
    assert.deepEqual(storage.preferences.getHomePreferences(), {
      regionLimit: 7,
      updatedAt: T0,
    });
    assert.equal(storage.configs.getConfigSubscription('cfg-auth')?.deletedAt, null);
    assert.equal(storage.links.resolveIssuedLinkByToken(issued.token)?.id, 'link-auth');
    assert.equal(storage.auth.getAdminCredential()?.updatedAt, T3);
  } finally {
    temp.dispose();
  }
});

test('模板版本、命名配置与首页偏好的独立写入范围（多标签）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-storage-scope-'));
  const dataDir = path.join(root, 'data');
  let storage = openStorage(dataDir);
  try {
    assert.deepEqual(storage.preferences.getHomePreferences(), {
      regionLimit: 5,
      updatedAt: null,
    });
    for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      expectStorageError(
        () =>
          storage.preferences.setHomeRegionLimit({
            regionLimit: invalid as number,
            updatedAt: T1,
          }),
        'VALIDATION_ERROR',
      );
    }
    assert.deepEqual(storage.preferences.getHomePreferences(), {
      regionLimit: 5,
      updatedAt: null,
    });
    assert.deepEqual(
      storage.preferences.setHomeRegionLimit({ regionLimit: 10, updatedAt: T1 }),
      { regionLimit: 10, updatedAt: T1 },
    );

    const clashContent = '﻿proxies:\r\n  - name: "main"\r\n    type: http\r\n';
    const clashTemplate = storage.templates.createTemplateVersion({
      id: 'tpl-clash',
      client: 'clash',
      filename: '日常使用.yaml',
      content: clashContent,
      createdAt: T1,
    });
    assert.equal(clashTemplate.sha256, sha256(clashContent));
    assert.equal(clashTemplate.byteLength, Buffer.byteLength(clashContent, 'utf8'));
    assert.equal(clashTemplate.client, 'clash');
    assert.deepEqual(storage.templates.getTemplateVersion('tpl-clash'), clashTemplate);
    assert.deepEqual(
      Buffer.from(storage.templates.getTemplateContent('tpl-clash')).toString('utf8'),
      clashContent,
    );

    const qxContent = new Uint8Array([0x5b, 0x73, 0x65, 0x72, 0x76, 0x65, 0x72, 0x5f, 0x72, 0x65, 0x6d, 0x6f, 0x74, 0x65, 0x5d, 0x0a]);
    const qxTemplate = storage.templates.createTemplateVersion({
      id: 'tpl-qx',
      client: 'qx',
      filename: 'qx.conf',
      content: qxContent,
      createdAt: T2,
    });
    assert.equal(qxTemplate.sha256, sha256(qxContent));
    assert.deepEqual(
      Array.from(storage.templates.getTemplateContent('tpl-qx')),
      Array.from(qxContent),
    );
    assert.deepEqual(
      storage.templates.listTemplateVersions().map((item) => item.id),
      ['tpl-qx', 'tpl-clash'],
    );
    assert.deepEqual(
      storage.templates.listTemplateVersions({ client: 'clash' }).map((item) => item.id),
      ['tpl-clash'],
    );

    // 模板版本不可覆盖；重复标识与无效输入被拒。
    expectStorageError(
      () =>
        storage.templates.createTemplateVersion({
          id: 'tpl-clash',
          client: 'clash',
          filename: 'another.yaml',
          content: 'different',
          createdAt: T3,
        }),
      'ALREADY_EXISTS',
    );
    expectStorageError(
      () =>
        storage.templates.createTemplateVersion({
          id: 'tpl-invalid-client',
          client: 'other' as never,
          filename: 'x.yaml',
          content: 'x',
          createdAt: T3,
        }),
      'VALIDATION_ERROR',
    );
    expectStorageError(
      () =>
        storage.templates.createTemplateVersion({
          id: 'tpl-empty-content',
          client: 'clash',
          filename: 'x.yaml',
          content: '',
          createdAt: T3,
        }),
      'VALIDATION_ERROR',
    );
    expectStorageError(
      () =>
        storage.templates.createTemplateVersion({
          id: 'tpl-empty-name',
          client: 'clash',
          filename: '   ',
          content: 'x',
          createdAt: T3,
        }),
      'VALIDATION_ERROR',
    );
    assert.equal(
      createNodeStorageFs().listFilesRecursive(path.join(dataDir, 'templates')).length,
      2,
    );
    assert.deepEqual(
      Buffer.from(storage.templates.getTemplateContent('tpl-clash')).toString('utf8'),
      clashContent,
    );

    const cfgA = storage.configs.createConfigSubscription({
      id: 'cfg-a',
      name: '  日常精简版  ',
      client: 'clash',
      templateVersionId: 'tpl-clash',
      replacements: { provider: 'main', index: 0 },
      regionLimit: 1,
      shortId: 'AAAAAA',
      requestId: 'req-cfg-a',
      createdAt: T3,
    });
    assert.equal(cfgA.name, '日常精简版');
    assert.deepEqual(cfgA.replacements, { provider: 'main', index: 0 });
    const cfgB = storage.configs.createConfigSubscription({
      id: 'cfg-b',
      name: '日常精简版',
      client: 'qx',
      templateVersionId: 'tpl-qx',
      replacements: { label: 'remote', line: 12 },
      regionLimit: 5,
      shortId: 'BBBBBB',
      createdAt: T4,
    });
    assert.equal(cfgB.client, 'qx');
    assert.deepEqual(
      storage.configs.listConfigSubscriptions().map((item) => item.id),
      ['cfg-b', 'cfg-a'],
    );

    expectStorageError(
      () =>
        storage.configs.createConfigSubscription({
          id: 'cfg-missing-template',
          name: 'x',
          client: 'clash',
          templateVersionId: 'tpl-missing',
          replacements: {},
          regionLimit: 5,
          shortId: 'CCCCCC',
          createdAt: T4,
        }),
      'NOT_FOUND',
    );
    expectStorageError(
      () =>
        storage.configs.createConfigSubscription({
          id: 'cfg-bad-limit',
          name: 'x',
          client: 'clash',
          templateVersionId: 'tpl-clash',
          replacements: {},
          regionLimit: 0,
          shortId: 'CCCCCC',
          createdAt: T4,
        }),
      'VALIDATION_ERROR',
    );
    expectStorageError(
      () =>
        storage.configs.createConfigSubscription({
          id: 'cfg-bad-short',
          name: 'x',
          client: 'clash',
          templateVersionId: 'tpl-clash',
          replacements: {},
          regionLimit: 5,
          shortId: 'O0I1O0',
          createdAt: T4,
        }),
      'VALIDATION_ERROR',
    );
    expectStorageError(
      () =>
        storage.configs.createConfigSubscription({
          id: 'cfg-bad-json',
          name: 'x',
          client: 'clash',
          templateVersionId: 'tpl-clash',
          replacements: { unsupported: undefined } as never,
          regionLimit: 5,
          shortId: 'CCCCCC',
          createdAt: T4,
        }),
      'VALIDATION_ERROR',
    );
    expectStorageError(
      () =>
        storage.configs.createConfigSubscription({
          id: 'cfg-a',
          name: '重复标识',
          client: 'clash',
          templateVersionId: 'tpl-clash',
          replacements: {},
          regionLimit: 5,
          shortId: 'CCCCCC',
          createdAt: T4,
        }),
      'ALREADY_EXISTS',
    );
    expectStorageError(
      () =>
        storage.configs.createConfigSubscription({
          id: 'cfg-duplicate-short',
          name: '重复编号',
          client: 'clash',
          templateVersionId: 'tpl-clash',
          replacements: {},
          regionLimit: 5,
          shortId: 'AAAAAA',
          createdAt: T4,
        }),
      'ALREADY_EXISTS',
    );

    // 重命名只改名称与更新时间，不覆盖模板、上限、替换项、其他配置或首页偏好。
    const renamed = storage.configs.renameConfigSubscription({
      id: 'cfg-a',
      name: '日常精简版-新',
      updatedAt: T5,
    });
    assert.equal(renamed.name, '日常精简版-新');
    assert.equal(renamed.updatedAt, T5);
    assert.equal(renamed.templateVersionId, 'tpl-clash');
    assert.equal(renamed.regionLimit, 1);
    assert.deepEqual(renamed.replacements, { provider: 'main', index: 0 });
    assert.equal(renamed.shortId, 'AAAAAA');
    assert.equal(renamed.createdAt, T3);
    assert.deepEqual(storage.configs.getConfigSubscription('cfg-b'), cfgB);
    expectStorageError(
      () => storage.configs.renameConfigSubscription({ id: 'cfg-a', name: '   ' }),
      'VALIDATION_ERROR',
    );
    assert.equal(storage.configs.getConfigSubscription('cfg-a')?.name, '日常精简版-新');
    assert.equal(storage.preferences.getHomePreferences().regionLimit, 10);

    // 模拟两个标签页交错操作：一个改首页上限，一个新增/删除/改名配置，互不覆盖。
    const tabARead = storage.configs.listConfigSubscriptions().map((item) => item.id);
    assert.deepEqual(tabARead, ['cfg-b', 'cfg-a']);
    const cfgC = storage.configs.createConfigSubscription({
      id: 'cfg-c',
      name: '临时配置',
      client: 'clash',
      templateVersionId: 'tpl-clash',
      replacements: { provider: 'backup' },
      regionLimit: 3,
      shortId: 'CCCCCC',
      createdAt: T6,
    });
    storage.preferences.setHomeRegionLimit({ regionLimit: 3, updatedAt: T6 });
    storage.configs.renameConfigSubscription({ id: 'cfg-b', name: '日常完整版', updatedAt: T7 });
    storage.configs.deleteConfigSubscription({
      id: 'cfg-c',
      revokedAt: T7,
      reason: 'user_deleted',
      requestId: 'req-del-c',
    });
    storage.preferences.setHomeRegionLimit({ regionLimit: 1, updatedAt: T7 });
    assert.deepEqual(
      storage.configs.listConfigSubscriptions().map((item) => item.id),
      ['cfg-b', 'cfg-a'],
    );
    assert.equal(storage.configs.getConfigSubscription('cfg-b')?.name, '日常完整版');
    assert.equal(storage.configs.getConfigSubscription('cfg-a')?.name, '日常精简版-新');
    assert.equal(storage.configs.getConfigSubscription('cfg-c')?.deletedAt, T7);
    assert.equal(
      storage.configs.getConfigSubscription('cfg-c')?.replacements &&
        (storage.configs.getConfigSubscription('cfg-c')?.replacements as { provider?: string })
          .provider,
      'backup',
    );
    assert.equal(cfgC.id, 'cfg-c');
    assert.deepEqual(storage.preferences.getHomePreferences(), {
      regionLimit: 1,
      updatedAt: T7,
    });

    // 幂等记录：同标识同摘要返回首次结果；不同摘要冲突；记录在资源撤销后保留。
    const saved = storage.idempotency.saveIdempotencyRecord({
      requestId: 'req-cfg-a',
      method: 'POST',
      path: '/api/config-subscriptions',
      requestHash: 'hash-cfg-a',
      responseStatus: 201,
      response: { id: 'cfg-a', shortId: 'AAAAAA' },
      resourceType: 'config_subscription',
      resourceId: 'cfg-a',
      createdAt: T3,
    });
    const retried = storage.idempotency.saveIdempotencyRecord({
      requestId: 'req-cfg-a',
      method: 'POST',
      path: '/api/config-subscriptions',
      requestHash: 'hash-cfg-a',
      responseStatus: 201,
      response: { id: 'cfg-a', shortId: 'AAAAAA' },
      resourceType: 'config_subscription',
      resourceId: 'cfg-a',
      createdAt: T7,
    });
    assert.deepEqual(retried, saved);
    assert.equal(retried.createdAt, T3);
    expectStorageError(
      () =>
        storage.idempotency.saveIdempotencyRecord({
          requestId: 'req-cfg-a',
          method: 'POST',
          path: '/api/config-subscriptions',
          requestHash: 'hash-different',
          responseStatus: 201,
          response: { id: 'cfg-a' },
          createdAt: T7,
        }),
      'REQUEST_ID_CONFLICT',
    );
    const otherPath = storage.idempotency.saveIdempotencyRecord({
      requestId: 'req-cfg-a',
      method: 'POST',
      path: '/api/other',
      requestHash: 'hash-other',
      responseStatus: 200,
      response: { ok: true },
      createdAt: T7,
    });
    assert.equal(otherPath.path, '/api/other');
    assert.deepEqual(
      storage.idempotency.getIdempotencyRecord({
        requestId: 'req-cfg-a',
        method: 'POST',
        path: '/api/config-subscriptions',
      })?.response,
      { id: 'cfg-a', shortId: 'AAAAAA' },
    );

    // 重启后模板内容、配置、偏好与幂等记录恢复。
    storage.close();
    storage = openStorage(dataDir);
    assert.deepEqual(
      Buffer.from(storage.templates.getTemplateContent('tpl-clash')).toString('utf8'),
      clashContent,
    );
    assert.equal(storage.configs.getConfigSubscription('cfg-b')?.name, '日常完整版');
    assert.equal(storage.configs.getConfigSubscription('cfg-c')?.deletedAt, T7);
    assert.deepEqual(storage.preferences.getHomePreferences(), {
      regionLimit: 1,
      updatedAt: T7,
    });
    assert.equal(
      storage.idempotency.getIdempotencyRecord({
        requestId: 'req-cfg-a',
        method: 'POST',
        path: '/api/config-subscriptions',
      })?.requestHash,
      'hash-cfg-a',
    );
  } finally {
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('令牌签发、撤销记录、配置删除联动与旧凭据永久失效', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-storage-links-'));
  const dataDir = path.join(root, 'data');
  let storage = openStorage(dataDir);
  try {
    const template = storage.templates.createTemplateVersion({
      id: 'tpl-links',
      client: 'clash',
      filename: 'base.yaml',
      content: 'proxies: []\n',
      createdAt: T0,
    });
    storage.configs.createConfigSubscription({
      id: 'cfg-1',
      name: '配置一',
      client: 'clash',
      templateVersionId: template.id,
      replacements: { provider: 'main' },
      regionLimit: 1,
      shortId: 'AAAAAA',
      createdAt: T0,
    });
    storage.configs.createConfigSubscription({
      id: 'cfg-2',
      name: '配置二',
      client: 'clash',
      templateVersionId: template.id,
      replacements: { provider: 'backup' },
      regionLimit: 5,
      shortId: 'BBBBBB',
      createdAt: T1,
    });
    storage.sources.createSource({
      id: 'src-1',
      name: '来源一',
      url: 'https://src.example.com/sub',
      createdAt: T0,
    });
    storage.sources.replaceSourceList({
      sourceId: 'src-1',
      expectedListVersion: 0,
      fetchedAt: T0,
      storedAt: T0,
      nodes: sampleNodes(1, 2),
    });

    const quickClash = storage.links.issueIssuedLink({
      id: 'link-quick-clash',
      kind: 'quick_provider',
      client: 'clash',
      token: 'quick-clash-token-0001',
      shortId: 'CCCCCC',
      regionLimit: 1,
      createdAt: T0,
    });
    const quickQx = storage.links.issueIssuedLink({
      id: 'link-quick-qx',
      kind: 'quick_server_remote',
      client: 'qx',
      token: 'quick-qx-token-0002',
      shortId: 'DDDDDD',
      regionLimit: 5,
      createdAt: T0,
    });
    storage.links.issueIssuedLink({
      id: 'link-cfg1-full',
      kind: 'config_subscription',
      client: 'clash',
      token: 'cfg1-full-token-0003',
      shortId: 'EEEEEE',
      regionLimit: 1,
      configSubscriptionId: 'cfg-1',
      createdAt: T1,
    });
    storage.links.issueIssuedLink({
      id: 'link-cfg1-provider',
      kind: 'config_provider',
      client: 'clash',
      token: 'cfg1-provider-token-0004',
      shortId: 'FFFFFF',
      regionLimit: 1,
      configSubscriptionId: 'cfg-1',
      createdAt: T1,
    });
    storage.links.issueIssuedLink({
      id: 'link-cfg2-full',
      kind: 'config_subscription',
      client: 'clash',
      token: 'cfg2-full-token-0005',
      shortId: 'GGGGGG',
      regionLimit: 5,
      configSubscriptionId: 'cfg-2',
      createdAt: T1,
    });
    storage.links.issueIssuedLink({
      id: 'link-cfg2-provider',
      kind: 'config_provider',
      client: 'clash',
      token: 'cfg2-provider-token-0006',
      shortId: 'HHHHHH',
      regionLimit: 5,
      configSubscriptionId: 'cfg-2',
      createdAt: T1,
    });
    storage.links.issueIssuedLink({
      id: 'link-sr-1',
      kind: 'shadowrocket_node',
      client: 'shadowrocket',
      token: 'shadowrocket-token-0007',
      shortId: 'JJJJJJ',
      sourceId: 'src-1',
      nodeKey: 'node-1-0',
      metadata: { name: '节点 1-0' },
      createdAt: T1,
    });

    assert.equal(storage.links.resolveIssuedLinkByToken(quickClash.token)?.id, quickClash.id);
    assert.equal(storage.links.getIssuedLinkByToken(quickQx.token)?.id, quickQx.id);
    assert.equal(storage.links.listIssuedLinks().length, 7);
    assert.deepEqual(
      storage.links.listIssuedLinks({ kind: 'config_provider' }).map((item) => item.id).sort(),
      ['link-cfg1-provider', 'link-cfg2-provider'],
    );
    assert.deepEqual(
      storage.links
        .listIssuedLinks({ configSubscriptionId: 'cfg-2' })
        .map((item) => item.id)
        .sort(),
      ['link-cfg2-full', 'link-cfg2-provider'],
    );
    assert.equal(storage.links.getIssuedLink('link-quick-clash')?.regionLimit, 1);

    // 类型与客户端组合校验。
    const invalidIssues: Array<() => unknown> = [
      () =>
        storage.links.issueIssuedLink({
          id: 'bad-client',
          kind: 'quick_provider',
          client: 'qx',
          token: 'bad-client-token-0001',
          shortId: 'KKKKKK',
          regionLimit: 1,
        }),
      () =>
        storage.links.issueIssuedLink({
          id: 'bad-sr-limit',
          kind: 'shadowrocket_node',
          client: 'shadowrocket',
          token: 'bad-sr-limit-token-0001',
          shortId: 'KKKKKK',
          regionLimit: 1,
          sourceId: 'src-1',
          nodeKey: 'node-1-0',
        }),
      () =>
        storage.links.issueIssuedLink({
          id: 'bad-sr-source',
          kind: 'shadowrocket_node',
          client: 'shadowrocket',
          token: 'bad-sr-source-token-0001',
          shortId: 'KKKKKK',
          sourceId: 'src-1',
        }),
      () =>
        storage.links.issueIssuedLink({
          id: 'bad-quick-config',
          kind: 'quick_provider',
          client: 'clash',
          token: 'bad-quick-config-token-0001',
          shortId: 'KKKKKK',
          regionLimit: 1,
          configSubscriptionId: 'cfg-1',
        }),
      () =>
        storage.links.issueIssuedLink({
          id: 'bad-config-no-config',
          kind: 'config_provider',
          client: 'clash',
          token: 'bad-config-token-0001',
          shortId: 'KKKKKK',
          regionLimit: 1,
        }),
      () =>
        storage.links.issueIssuedLink({
          id: 'bad-config-node',
          kind: 'config_provider',
          client: 'clash',
          token: 'bad-config-node-token-0001',
          shortId: 'KKKKKK',
          regionLimit: 1,
          configSubscriptionId: 'cfg-1',
          sourceId: 'src-1',
          nodeKey: 'node-1-0',
        }),
      () =>
        storage.links.issueIssuedLink({
          id: 'bad-short-id',
          kind: 'quick_provider',
          client: 'clash',
          token: 'bad-short-id-token-0001',
          shortId: 'O0I1O0',
          regionLimit: 1,
        }),
      () =>
        storage.links.issueIssuedLink({
          id: 'bad-empty-token',
          kind: 'quick_provider',
          client: 'clash',
          token: '',
          shortId: 'KKKKKK',
          regionLimit: 1,
        }),
    ];
    for (const attempt of invalidIssues) {
      expectStorageError(attempt, 'VALIDATION_ERROR');
    }
    expectStorageError(
      () =>
        storage.links.issueIssuedLink({
          id: 'dup-token',
          kind: 'quick_provider',
          client: 'clash',
          token: quickClash.token,
          shortId: 'KKKKKK',
          regionLimit: 1,
        }),
      'ALREADY_EXISTS',
    );
    expectStorageError(
      () =>
        storage.links.issueIssuedLink({
          id: 'dup-short',
          kind: 'quick_provider',
          client: 'clash',
          token: 'dup-short-token-0001',
          shortId: 'CCCCCC',
          regionLimit: 1,
        }),
      'ALREADY_EXISTS',
    );
    expectStorageError(
      () =>
        storage.links.issueIssuedLink({
          id: 'link-quick-clash',
          kind: 'quick_provider',
          client: 'clash',
          token: 'dup-id-token-0001',
          shortId: 'KKKKKK',
          regionLimit: 1,
        }),
      'ALREADY_EXISTS',
    );

    // 撤销完整配置链接同时撤销其专属节点订阅链接；其他配置与快捷地址不受影响。
    const revokeConfig = storage.links.revokeIssuedLink({
      id: 'link-cfg1-full',
      revokedAt: T4,
      reason: 'user_revoked',
      requestId: 'req-revoke-1',
    });
    assert.equal(revokeConfig.link.revokedAt, T4);
    assert.equal(revokeConfig.link.revokedReason, 'user_revoked');
    assert.deepEqual(
      revokeConfig.revokedLinks.map((item) => item.id).sort(),
      ['link-cfg1-full', 'link-cfg1-provider'],
    );
    assert.equal(storage.links.resolveIssuedLinkByToken('cfg1-full-token-0003'), null);
    assert.equal(storage.links.resolveIssuedLinkByToken('cfg1-provider-token-0004'), null);
    assert.equal(storage.links.isTokenRevoked('cfg1-full-token-0003'), true);
    assert.equal(storage.links.isTokenRevoked('cfg1-provider-token-0004'), true);
    assert.equal(storage.links.isTokenRevoked('cfg2-full-token-0005'), false);
    assert.equal(storage.links.resolveIssuedLinkByToken('cfg2-full-token-0005')?.id, 'link-cfg2-full');
    assert.equal(storage.links.resolveIssuedLinkByToken(quickClash.token)?.id, quickClash.id);
    assert.equal(storage.links.resolveIssuedLinkByToken(quickQx.token)?.id, quickQx.id);
    assert.equal(storage.links.resolveIssuedLinkByToken('shadowrocket-token-0007')?.id, 'link-sr-1');

    const revokeAgain = storage.links.revokeIssuedLink({
      id: 'link-cfg1-full',
      revokedAt: T5,
      reason: 'user_revoked',
    });
    assert.deepEqual(revokeAgain.revokedLinks, []);
    assert.equal(revokeAgain.link.revokedAt, T4);

    // 删除配置二：同时撤销其两条链接、写入撤销记录，且不重建迟到重试。
    const idempotencyBeforeDelete = storage.idempotency.saveIdempotencyRecord({
      requestId: 'req-cfg2-create',
      method: 'POST',
      path: '/api/config-subscriptions',
      requestHash: 'hash-cfg2',
      responseStatus: 201,
      response: { id: 'cfg-2', shortId: 'BBBBBB' },
      resourceType: 'config_subscription',
      resourceId: 'cfg-2',
      createdAt: T1,
    });
    const deleteConfig = storage.configs.deleteConfigSubscription({
      id: 'cfg-2',
      revokedAt: T5,
      reason: 'user_deleted',
      requestId: 'req-cfg2-delete',
    });
    assert.equal(deleteConfig.subscription.deletedAt, T5);
    assert.equal(deleteConfig.subscription.deletedReason, 'user_deleted');
    assert.deepEqual(
      deleteConfig.revokedLinks.map((item) => item.id).sort(),
      ['link-cfg2-full', 'link-cfg2-provider'],
    );
    assert.equal(storage.links.resolveIssuedLinkByToken('cfg2-full-token-0005'), null);
    assert.equal(storage.links.resolveIssuedLinkByToken('cfg2-provider-token-0006'), null);
    assert.equal(storage.links.isTokenRevoked('cfg2-full-token-0005'), true);
    assert.equal(storage.templates.getTemplateVersion('tpl-links')?.id, 'tpl-links');
    assert.equal(storage.configs.getConfigSubscription('cfg-1')?.deletedAt, null);

    // 幂等记录在撤销后仍保留；迟到重试不能重建配置或链接。
    assert.deepEqual(
      storage.idempotency.getIdempotencyRecord({
        requestId: 'req-cfg2-create',
        method: 'POST',
        path: '/api/config-subscriptions',
      }),
      idempotencyBeforeDelete,
    );
    expectStorageError(
      () =>
        storage.configs.createConfigSubscription({
          id: 'cfg-2',
          name: '重建配置二',
          client: 'clash',
          templateVersionId: 'tpl-links',
          replacements: {},
          regionLimit: 5,
          shortId: 'BBBBBB',
          requestId: 'req-cfg2-create',
          createdAt: T6,
        }),
      'ALREADY_EXISTS',
    );
    expectStorageError(
      () =>
        storage.links.issueIssuedLink({
          id: 'link-cfg2-revived',
          kind: 'config_provider',
          client: 'clash',
          token: 'revived-token-0001',
          shortId: 'KKKKKK',
          regionLimit: 5,
          configSubscriptionId: 'cfg-2',
        }),
      'RESOURCE_REVOKED',
    );
    expectStorageError(
      () => storage.configs.renameConfigSubscription({ id: 'cfg-2', name: '新名字' }),
      'RESOURCE_REVOKED',
    );
    const deleteAgain = storage.configs.deleteConfigSubscription({
      id: 'cfg-2',
      revokedAt: T6,
      reason: 'second_delete',
    });
    assert.equal(deleteAgain.subscription.deletedAt, T5);
    assert.deepEqual(deleteAgain.revokedLinks, []);

    // 删除来源撤销其绑定的单节点链接，不影响快捷地址。
    const deleteSource = storage.sources.deleteSource({
      sourceId: 'src-1',
      revokedAt: T6,
      reason: 'source_deleted',
      requestId: 'req-delete-src',
    });
    assert.equal(deleteSource.deleted, true);
    assert.deepEqual(deleteSource.revokedLinkIds, ['link-sr-1']);
    assert.equal(storage.links.resolveIssuedLinkByToken('shadowrocket-token-0007'), null);
    assert.equal(storage.links.isTokenRevoked('shadowrocket-token-0007'), true);
    assert.equal(storage.links.resolveIssuedLinkByToken(quickClash.token)?.id, quickClash.id);

    // 主动撤销快捷地址：永久失效，幂等，不复活。
    const revokedQuick = storage.links.revokeIssuedLink({
      id: 'link-quick-clash',
      revokedAt: T6,
      reason: 'user_revoked',
      requestId: 'req-revoke-quick',
    });
    assert.equal(revokedQuick.link.revokedAt, T6);
    assert.equal(storage.links.resolveIssuedLinkByToken(quickClash.token), null);
    assert.equal(storage.links.getIssuedLinkByToken(quickClash.token)?.revokedAt, T6);
    assert.equal(storage.links.isTokenRevoked(quickClash.token), true);
    assert.equal(storage.links.isTokenRevoked(quickQx.token), false);
    expectStorageError(
      () =>
        storage.links.issueIssuedLink({
          id: 'reissue-quick',
          kind: 'quick_provider',
          client: 'clash',
          token: quickClash.token,
          shortId: 'KKKKKK',
          regionLimit: 1,
        }),
      'TOKEN_REVOKED',
    );
    expectStorageError(
      () =>
        storage.links.issueIssuedLink({
          id: 'reissue-config1-provider',
          kind: 'config_provider',
          client: 'clash',
          token: 'cfg1-provider-token-0004',
          shortId: 'KKKKKK',
          regionLimit: 1,
          configSubscriptionId: 'cfg-1',
        }),
      'TOKEN_REVOKED',
    );
    assert.equal(
      storage.links.listIssuedLinks().map((item) => item.id).join(','),
      'link-quick-qx',
    );

    // 删除配置一并撤销后，配置订阅记录为删除状态。
    const deleteCfg1 = storage.configs.deleteConfigSubscription({
      id: 'cfg-1',
      revokedAt: T7,
      reason: 'user_deleted',
    });
    assert.equal(deleteCfg1.subscription.deletedAt, T7);
    assert.deepEqual(deleteCfg1.revokedLinks, []);
    assert.equal(
      storage.configs.listConfigSubscriptions({ includeDeleted: true }).length,
      2,
    );
    assert.equal(storage.configs.listConfigSubscriptions().length, 0);

    const linkRevocations = storage.links.listRevocationRecords({ resourceType: 'issued_link' });
    assert.deepEqual(
      linkRevocations.map((item) => item.resourceId).sort(),
      [
        'link-cfg1-full',
        'link-cfg1-provider',
        'link-cfg2-full',
        'link-cfg2-provider',
        'link-quick-clash',
        'link-sr-1',
      ],
    );
    const configRevocations = storage.links.listRevocationRecords({
      resourceType: 'config_subscription',
    });
    assert.deepEqual(
      configRevocations.map((item) => item.resourceId).sort(),
      ['cfg-1', 'cfg-2'],
    );
    assert.equal(storage.links.listRevocationRecords().length, 8);

    // 重启后撤销记录、失效令牌与删除状态保持。
    storage.close();
    storage = openStorage(dataDir);
    assert.equal(storage.links.listRevocationRecords().length, 8);
    assert.equal(storage.links.resolveIssuedLinkByToken(quickClash.token), null);
    assert.equal(storage.links.isTokenRevoked(quickClash.token), true);
    assert.equal(storage.links.resolveIssuedLinkByToken(quickQx.token)?.id, quickQx.id);
    assert.equal(storage.links.resolveIssuedLinkByToken('cfg1-full-token-0003'), null);
    assert.equal(storage.configs.getConfigSubscription('cfg-2')?.deletedAt, T5);
    assert.equal(storage.configs.getConfigSubscription('cfg-1')?.deletedAt, T7);
    assert.equal(storage.links.listIssuedLinks({ includeRevoked: true }).length, 7);
    assert.equal(storage.links.listIssuedLinks().length, 1);
  } finally {
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});
