import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  hashPassword,
  hashSessionToken,
  verifyPassword,
} from '../src/auth/index.ts';
import {
  RECOVERY_REISSUE_REASON,
  RecoveryError,
  RecoveryService,
  buildTrustedStateRecord,
  parseTrustedStateRecord,
  trustedPayloadFromRecord,
} from '../src/recovery/index.ts';
import { ConfigSubscriptionService } from '../src/configs/index.ts';
import { LinkService } from '../src/links/index.ts';
import {
  openStorage,
  type IssuedLinkRecord,
  type RecoveryTrustedPayload,
} from '../src/storage/index.ts';
import {
  RECOVERY_BASE_URL,
  RECOVERY_OLD_PASSWORD,
  RECOVERY_T0,
  RECOVERY_T1,
  RECOVERY_T2,
  RECOVERY_T3,
  RECOVERY_T4,
  copyVolume,
  recoveryToken,
  removeVolume,
  seedRecoveryVolume,
  type SeededRecoveryVolume,
} from './recovery-test-helpers.ts';

function cliPath(): string {
  return path.resolve(import.meta.dirname, '..', 'dist', 'recovery-cli.js');
}

function runRecoveryCliProcess(
  args: string[],
  dataDir: string,
  input = '',
): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, PROXYHUB_DATA_DIR: dataDir };
  delete env.PROXYHUB_RECOVERY_ISOLATED;
  const result = spawnSync(process.execPath, [cliPath(), ...args], {
    input,
    encoding: 'utf8',
    env,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function makeTempRoot(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

async function createSeededVolume(
  prefix: string,
  options: { password?: string; sessions?: Array<{ id: string; token: string; revokedAt?: string | null }> } = {},
): Promise<{
  root: string;
  dataDir: string;
  password: string;
  passwordHash: string;
  seeded: SeededRecoveryVolume;
}> {
  const root = makeTempRoot(prefix);
  const dataDir = path.join(root, 'data');
  const password = options.password ?? RECOVERY_OLD_PASSWORD;
  const passwordHash = await hashPassword(password);
  const storage = openStorage(dataDir);
  try {
    const seeded = seedRecoveryVolume(storage, passwordHash);
    for (const session of options.sessions ?? []) {
      storage.auth.createAdminSession({
        id: session.id,
        tokenHash: hashSessionToken(session.token),
        createdAt: RECOVERY_T0,
        expiresAt: '2026-12-20T00:00:00.000Z',
        remember: false,
      });
      if (session.revokedAt !== undefined && session.revokedAt !== null) {
        storage.auth.revokeAdminSession({
          sessionId: session.id,
          revokedAt: session.revokedAt,
        });
      }
    }
    return { root, dataDir, password, passwordHash, seeded };
  } finally {
    storage.close();
  }
}

function expectRecoveryError(fn: () => unknown, code: string): RecoveryError {
  try {
    fn();
  } catch (error) {
    assert.equal(error instanceof RecoveryError, true, String(error));
    const recoveryError = error as RecoveryError;
    assert.equal(recoveryError.code, code, recoveryError.message);
    return recoveryError;
  }
  assert.fail(`期望抛出 RecoveryError(${code})`);
}

function sealedRecoverySessionToken(token: string): string {
  return hashSessionToken(token);
}

test('隔离状态存储、可信记录导出与格式校验', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-export-');
  try {
    const storage = openStorage(volume.dataDir);
    try {
      const service = new RecoveryService(storage, { now: () => RECOVERY_T2 });
      const initial = service.getStatus();
      assert.equal(initial.state.isolated, false);
      assert.equal(initial.state.lastAction, null);

      // 未隔离时不能记录解除；导出包含完整安全状态与摘要。
      const record = service.exportTrustedRecord();
      assert.equal(record.schemaVersion, 1);
      assert.equal(record.kind, 'proxyhub-trusted-state');
      assert.equal(record.instanceId, storage.meta.getInstanceId());
      assert.equal(record.capturedAt, RECOVERY_T2);
      assert.equal(record.credential.passwordHash, volume.passwordHash);
      assert.equal(record.issuedLinks.length, 8);
      assert.equal(record.sessions.length, 0);
      assert.equal(record.deletedConfigs.length, 1);
      assert.equal(record.deletedConfigs[0]?.id, 'cfg-deleted');
      assert.equal(record.revokedTokens.length, 2);
      assert.equal(record.revocationRecords.length, 3);
      assert.match(record.digest, /^[a-f0-9]{64}$/);
      const serialized = service.serializeTrustedRecord(record);
      assert.equal(serialized.includes(volume.password), false);
      assert.equal(serialized.includes('$argon2id$'), true);
      assert.deepEqual(parseTrustedStateRecord(JSON.parse(serialized)), record);

      // 隔离：幂等并保留首次原因/时间。
      const first = service.isolate({ at: RECOVERY_T3, reason: 'host_isolated' });
      assert.equal(first.isolated, true);
      assert.equal(first.isolatedAt, RECOVERY_T3);
      assert.equal(first.isolatedReason, 'host_isolated');
      const second = service.isolate({ at: RECOVERY_T4, reason: 'second_reason' });
      assert.equal(second.isolatedAt, RECOVERY_T3);
      assert.equal(second.isolatedReason, 'host_isolated');
      assert.equal(storage.recovery.isIsolated(), true);

      expectRecoveryError(
        () => service.exportTrustedRecord(),
        'STATE_CONFLICT',
      );
      expectRecoveryError(
        () => service.reissueAfterConfirm({ newPasswordHash: volume.passwordHash }),
        'VERIFY_FAILED',
      );
      assert.equal(storage.recovery.isIsolated(), true);

      // 记录篡改与格式错误给出不可核实结果且不回显敏感值。
      const tampered = { ...record, digest: '0'.repeat(64) };
      const tamperedResult = service.verifyTrustedRecord(tampered);
      assert.equal(tamperedResult.verifiable, false);
      if (!tamperedResult.verifiable) assert.equal(tamperedResult.reason, 'invalid_record');
      assert.equal(JSON.stringify(tamperedResult).includes(record.issuedLinks[0]?.token ?? ''), false);

      for (const bad of [
        null,
        {},
        { ...record, schemaVersion: 2 },
        { ...record, kind: 'other' },
        { ...record, capturedAt: '2026-12-15 00:00:00' },
        { ...record, credential: null },
        { ...record, sessions: 'bad' },
        { ...record, issuedLinks: [{ ...record.issuedLinks[0], shortId: 'BAD' }] },
        { ...record, revokedTokens: [...record.revokedTokens, { ...record.revokedTokens[0] }] },
      ]) {
        const result = service.verifyTrustedRecord(bad);
        assert.equal(result.verifiable, false, JSON.stringify(bad)?.slice(0, 80));
        if (!result.verifiable) assert.equal(result.reason, 'invalid_record');
      }
    } finally {
      storage.close();
    }

    // 未初始化数据卷不能导出可信记录；隔离无法在没有恢复状态时解除。
    const emptyDir = path.join(volume.root, 'empty-data');
    const emptyStorage = openStorage(emptyDir);
    try {
      const emptyService = new RecoveryService(emptyStorage, { now: () => RECOVERY_T2 });
      expectRecoveryError(() => emptyService.exportTrustedRecord(), 'STATE_CONFLICT');
      expectRecoveryError(
        () => emptyService.restoreTrustedRecord({}),
        'INVALID_TRUSTED_RECORD',
      );
      emptyStorage.recovery.isolate({ at: RECOVERY_T1, reason: 'host_isolation' });
      emptyStorage.recovery.release({
        action: 'restored',
        at: RECOVERY_T2,
        summary: { ok: true },
      });
      assert.throws(
        () =>
          emptyStorage.recovery.release({
            action: 'restored',
            at: RECOVERY_T3,
            summary: { ok: true },
          }),
        /数据卷不处于隔离状态/,
      );
    } finally {
      emptyStorage.close();
    }
  } finally {
    removeVolume(volume.root);
  }
});

test('无法核实撤销记录时确认换发：全部旧地址失效，仍有资格资源换发并保留原始清单', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-reissue-', {
    sessions: [
      { id: 'sess-a', token: 'session-token-a' },
      { id: 'sess-b', token: 'session-token-b' },
    ],
  });
  try {
    const newPassword = 'recovery-new-password-1';
    const newPasswordHash = await hashPassword(newPassword);
    const storage = openStorage(volume.dataDir);
    try {
      const service = new RecoveryService(storage, { now: () => RECOVERY_T2 });
      const sourceListBefore = storage.sources.getSourceList('src-jp');
      const configBefore = storage.configs.getConfigSubscription('cfg-active');
      const deletedConfigBefore = storage.configs.getConfigSubscription('cfg-deleted');
      const templateBefore = storage.templates.getTemplateVersion('tpl-clash');
      const templateContentBefore = storage.templates.getTemplateContent('tpl-clash');
      const preferencesBefore = storage.preferences.getHomePreferences();
      const distributionBefore = storage.publishing.getDistribution();
      const batchesBefore = storage.publishing.listPublishBatches();
      const allLinksBefore = storage.links.listIssuedLinks({ includeRevoked: true });

      service.isolate({ at: RECOVERY_T1, reason: 'host_isolation' });
      const impact = service.inspectImpact();
      assert.equal(impact.activeSessions, 2);
      assert.equal(impact.credentialInitialized, true);
      assert.deepEqual(impact.oldLinks, {
        total: 6,
        quickClash: 1,
        quickQx: 1,
        fullConfig: 1,
        configProvider: 1,
        shadowrocket: 2,
      });
      assert.deepEqual(impact.reissue, {
        configSubscriptions: 1,
        configSubscriptionLinks: 1,
        configProviderLinks: 1,
        quickClashLinks: 1,
        quickQxLinks: 1,
        shadowrocketLinks: 1,
      });
      assert.equal(impact.skippedShadowrocketLinks, 1);
      assert.deepEqual(
        impact.configSubscriptions.map((item) => [item.id, item.name, item.shortId]),
        [['cfg-active', '日常配置', 'CFG234']],
      );
      assert.equal(impact.preserved.sources, 1);
      assert.equal(impact.preserved.templates, 1);
      assert.equal(impact.preserved.publishedBatchId, 'batch-1');

      const result = service.reissueAfterConfirm({ newPasswordHash });
      assert.equal(result.action, 'reissued');
      assert.equal(result.releasedAt, RECOVERY_T2);
      assert.equal(result.revokedOldActiveLinks, 6);
      assert.equal(result.previouslyRevokedLinks, 2);
      assert.equal(result.skippedShadowrocketLinks, 1);
      assert.deepEqual(result.issued, {
        total: 5,
        configSubscriptions: 1,
        configSubscriptionLinks: 1,
        configProviderLinks: 1,
        quickProviderLinks: 1,
        quickServerRemoteLinks: 1,
        shadowrocketLinks: 1,
      });

      // 隔离已解除，且记录仅保存计数而不含令牌。
      const state = storage.recovery.getRecoveryState();
      assert.equal(state.isolated, false);
      assert.equal(state.isolatedAt, null);
      assert.equal(state.lastAction, 'reissued');
      assert.equal(state.lastActionAt, RECOVERY_T2);
      const summaryText = JSON.stringify(state.lastSummary);
      assert.equal(summaryText.includes('token'), false);
      assert.equal(state.lastSummary && (state.lastSummary as Record<string, unknown>)['revokedOldActiveLinks'], 6);

      // 管理密码与全部旧会话失效。
      const credentialAfter = storage.auth.getAdminCredential();
      assert.ok(credentialAfter);
      assert.equal(credentialAfter.passwordHash, newPasswordHash);
      assert.equal(await verifyPassword(volume.password, credentialAfter.passwordHash), false);
      assert.equal(await verifyPassword(newPassword, credentialAfter.passwordHash), true);
      assert.equal(storage.auth.listAdminSessions().length, 0);
      const sessionsAfter = storage.auth.listAdminSessions({ includeRevoked: true });
      assert.equal(sessionsAfter.length, 2);
      for (const session of sessionsAfter) assert.equal(session.revokedAt, RECOVERY_T2);

      // 全部旧链接（含此前已撤销的已删除配置链接）永久失效，旧令牌不可解析。
      const oldTokens = Object.values(volume.seeded.tokens);
      const deletedTokens = [volume.seeded.tokens.deletedSubscription, volume.seeded.tokens.deletedProvider];
      const linksAfter = storage.links.listIssuedLinks({ includeRevoked: true });
      for (const oldLink of allLinksBefore) {
        const after = storage.links.getIssuedLink(oldLink.id);
        assert.ok(after, `缺少旧链接记录 ${oldLink.id}`);
        assert.notEqual(after.revokedAt, null, oldLink.id);
        assert.equal(storage.links.isTokenRevoked(oldLink.token), true, oldLink.id);
        assert.equal(storage.links.resolveIssuedLinkByToken(oldLink.token), null, oldLink.id);
        if (oldLink.revokedAt === null) {
          assert.equal(after.revokedAt, RECOVERY_T2);
          assert.equal(after.revokedReason, RECOVERY_REISSUE_REASON);
        } else {
          assert.equal(after.revokedAt, oldLink.revokedAt);
        }
      }
      for (const token of oldTokens) {
        assert.equal(storage.links.resolveIssuedLinkByToken(token), null);
      }
      assert.equal(linksAfter.length, allLinksBefore.length + 5);
      assert.equal(storage.links.listRevocationRecords({ resourceType: 'issued_link' }).length, 8);

      // 新签发链接：完整配置 + 专属节点、两类快捷地址、仍有资格的小火箭节点。
      const newIds = new Set(result.issuedLinks.map((link) => link.id));
      assert.equal(newIds.size, 5);
      for (const newLink of result.issuedLinks) {
        assert.equal(newLink.revokedAt, null);
        assert.equal(newLink.createdAt, RECOVERY_T2);
        assert.equal(newLink.requestId, null);
        assert.equal(oldTokens.includes(newLink.token), false);
        assert.equal(newLink.token.length, 43);
        assert.equal(
          storage.links.resolveIssuedLinkByToken(newLink.token)?.id,
          newLink.id,
        );
        assert.equal(storage.links.isTokenRevoked(newLink.token), false);
      }
      const allShortIds = linksAfter.map((link) => link.shortId);
      assert.equal(new Set(allShortIds).size, allShortIds.length);
      const allLinkIds = linksAfter.map((link) => link.id);
      assert.equal(new Set(allLinkIds).size, allLinkIds.length);

      const newByKind = (kind: IssuedLinkRecord['kind']) =>
        result.issuedLinks.filter((link) => link.kind === kind);
      const activeConfigSubs = storage.links.listIssuedLinks({
        configSubscriptionId: 'cfg-active',
      });
      const subLinks = activeConfigSubs.filter((link) => link.kind === 'config_subscription');
      const providerLinks = activeConfigSubs.filter((link) => link.kind === 'config_provider');
      assert.equal(subLinks.length, 1);
      assert.equal(providerLinks.length, 1);
      assert.equal(subLinks[0]?.client, 'clash');
      assert.equal(subLinks[0]?.regionLimit, 1);
      assert.equal(providerLinks[0]?.client, 'clash');
      assert.equal(providerLinks[0]?.regionLimit, 1);
      assert.equal(newByKind('config_subscription').length, 1);
      assert.equal(newByKind('config_provider').length, 1);

      const quickClashLinks = newByKind('quick_provider');
      const quickQxLinks = newByKind('quick_server_remote');
      assert.equal(quickClashLinks.length, 1);
      assert.equal(quickClashLinks[0]?.regionLimit, 5);
      assert.equal(quickClashLinks[0]?.client, 'clash');
      assert.equal(quickQxLinks.length, 1);
      assert.equal(quickQxLinks[0]?.regionLimit, 3);
      assert.equal(quickQxLinks[0]?.client, 'qx');

      const rocketLinks = newByKind('shadowrocket_node');
      assert.equal(rocketLinks.length, 1);
      assert.equal(rocketLinks[0]?.sourceId, 'src-jp');
      assert.equal(rocketLinks[0]?.nodeKey, 'jp-1');
      assert.deepEqual(rocketLinks[0]?.metadata, { nodeName: '东京 01' });
      const activeRocket = storage.links.listIssuedLinks({ kind: 'shadowrocket_node' });
      assert.deepEqual(
        activeRocket.map((link) => [link.sourceId, link.nodeKey]),
        [['src-jp', 'jp-1']],
      );
      // 已删除配置不会换发新链接。
      assert.equal(
        storage.links.listIssuedLinks({ configSubscriptionId: 'cfg-deleted' }).length,
        0,
      );

      // 原始节点清单、模板、配置、首页偏好与发布结果逐项保留。
      assert.deepEqual(storage.sources.getSourceList('src-jp'), sourceListBefore);
      assert.deepEqual(storage.configs.getConfigSubscription('cfg-active'), configBefore);
      assert.deepEqual(storage.configs.getConfigSubscription('cfg-deleted'), deletedConfigBefore);
      assert.deepEqual(storage.templates.getTemplateVersion('tpl-clash'), templateBefore);
      assert.deepEqual(storage.templates.getTemplateContent('tpl-clash'), templateContentBefore);
      assert.deepEqual(storage.preferences.getHomePreferences(), preferencesBefore);
      assert.deepEqual(storage.publishing.getDistribution(), distributionBefore);
      assert.deepEqual(storage.publishing.listPublishBatches(), batchesBefore);
      assert.equal(existsSync(path.join(volume.dataDir, 'proxyhub.sqlite')), true);

      // 隔离已解除，不能再次执行确认换发。
      const anotherHash = await hashPassword('another-password-1');
      expectRecoveryError(
        () => service.reissueAfterConfirm({ newPasswordHash: anotherHash }),
        'STATE_CONFLICT',
      );
    } finally {
      storage.close();
    }
  } finally {
    removeVolume(volume.root);
  }
});

test('换发保留暂停分发范围并将资源类暂停映射到新地址；配置视图优先展示新有效地址', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-suspend-');
  try {
    const storage = openStorage(volume.dataDir);
    try {
      const generation = storage.publishing.getDistribution().generation;
      storage.publishing.updateSuspension({
        expectedGeneration: generation,
        suspension: {
          scope: { kind: 'resources', resourceIds: ['link-quick-clash', 'link-cfg-sub'] },
          reason: 'state_unverified',
          message: '测试暂停分发',
          since: RECOVERY_T1,
        },
        updatedAt: RECOVERY_T1,
      });
      // 故意让新链接与旧链接使用同一时间戳，确认配置视图按有效状态而非仅按时间选择地址。
      const service = new RecoveryService(storage, { now: () => RECOVERY_T0 });
      service.isolate({ at: RECOVERY_T1, reason: 'host_isolation' });
      const result = service.reissueAfterConfirm({
        newPasswordHash: await hashPassword('suspend-new-password-1'),
      });
      const suspension = storage.publishing.getDistribution().status.suspension;
      assert.ok(suspension);
      assert.equal(suspension.scope.kind, 'resources');
      const newQuick = result.issuedLinks.find((link) => link.kind === 'quick_provider');
      const newSub = result.issuedLinks.find((link) => link.kind === 'config_subscription');
      const newProv = result.issuedLinks.find((link) => link.kind === 'config_provider');
      assert.ok(newQuick && newSub && newProv);
      assert.deepEqual(suspension.scope, {
        kind: 'resources',
        resourceIds: [newQuick.id, newSub.id],
      });

      const linkService = new LinkService(storage, { baseUrl: RECOVERY_BASE_URL });
      const denied = linkService.openSubscription('quick_provider', newQuick.token);
      assert.equal(denied.ok, false);
      if (!denied.ok) assert.equal(denied.code, 'DISTRIBUTION_SUSPENDED');

      const configService = new ConfigSubscriptionService({ storage, linkService });
      const views = configService.listSubscriptions();
      assert.equal(views.length, 1);
      assert.equal(views[0]?.subscriptionUrl, `${RECOVERY_BASE_URL}/sub/config/${newSub.token}`);
      assert.equal(views[0]?.providerUrl, `${RECOVERY_BASE_URL}/sub/provider/${newProv.token}`);
    } finally {
      storage.close();
    }
  } finally {
    removeVolume(volume.root);
  }
});

test('换发中途失败整体回滚并保持隔离；重启后仍隔离，重试成功后解除', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-fail-', {
    sessions: [{ id: 'sess-a', token: 'session-token-a' }],
  });
  try {
    const newPasswordHash = await hashPassword('recovery-new-password-2');
    const storage = openStorage(volume.dataDir);
    try {
      const service = new RecoveryService(storage, { now: () => RECOVERY_T2 });
      service.isolate({ at: RECOVERY_T1, reason: 'host_isolation' });
      const before = {
        credential: storage.auth.getAdminCredential(),
        sessions: storage.auth.listAdminSessions({ includeRevoked: true }),
        links: storage.links.listIssuedLinks({ includeRevoked: true }),
        revokedTokens: storage.recovery.readTrustedPayload().revokedTokens,
        revocations: storage.links.listRevocationRecords(),
        sources: storage.sources.getSourceList('src-jp'),
      };
      let tokenCalls = 0;
      const failing = new RecoveryService(storage, {
        now: () => RECOVERY_T2,
        ids: {
          token: () => {
            tokenCalls += 1;
            if (tokenCalls === 3) throw new Error('模拟换发中途写入失败');
            return recoveryToken();
          },
        },
      });
      assert.throws(
        () => failing.reissueAfterConfirm({ newPasswordHash }),
        /数据库写入失败|回滚|模拟换发/,
      );
      // 失败后全部回滚，只有隔离记录保留。
      assert.equal(storage.recovery.getRecoveryState().isolated, true);
      assert.equal(storage.recovery.getRecoveryState().isolatedAt, RECOVERY_T1);
      assert.equal(storage.recovery.getRecoveryState().lastAction, null);
      assert.deepEqual(storage.auth.getAdminCredential(), before.credential);
      assert.deepEqual(storage.auth.listAdminSessions({ includeRevoked: true }), before.sessions);
      assert.deepEqual(storage.links.listIssuedLinks({ includeRevoked: true }), before.links);
      assert.deepEqual(storage.recovery.readTrustedPayload().revokedTokens, before.revokedTokens);
      assert.deepEqual(storage.links.listRevocationRecords(), before.revocations);
      assert.deepEqual(storage.sources.getSourceList('src-jp'), before.sources);
      const oldToken = volume.seeded.tokens.quickClash;
      assert.equal(storage.links.resolveIssuedLinkByToken(oldToken)?.id, 'link-quick-clash');
    } finally {
      storage.close();
    }

    // 中途重启：重新打开数据卷仍保持隔离，旧数据未被改动。
    const reopenedIsolated = openStorage(volume.dataDir);
    try {
      assert.equal(reopenedIsolated.recovery.getRecoveryState().isolated, true);
      assert.equal(
        reopenedIsolated.links.resolveIssuedLinkByToken(volume.seeded.tokens.quickClash)?.id,
        'link-quick-clash',
      );
    } finally {
      reopenedIsolated.close();
    }

    // 重新运行恢复成功并解除隔离。
    const retryStorage = openStorage(volume.dataDir);
    try {
      const retry = new RecoveryService(retryStorage, { now: () => RECOVERY_T3 });
      const result = retry.reissueAfterConfirm({ newPasswordHash });
      assert.equal(result.releasedAt, RECOVERY_T3);
      assert.equal(result.issued.total, 5);
      assert.equal(retryStorage.recovery.getRecoveryState().isolated, false);
      assert.equal(
        retryStorage.links.resolveIssuedLinkByToken(volume.seeded.tokens.quickClash),
        null,
      );
      assert.equal(
        await verifyPassword('recovery-new-password-2', retryStorage.auth.getAdminCredential()?.passwordHash ?? ''),
        true,
      );
    } finally {
      retryStorage.close();
    }
  } finally {
    removeVolume(volume.root);
  }
});

test('外部可信状态记录：可核实时还原密码/会话/撤销状态，旧备份地址不复活', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-trust-', {
    sessions: [{ id: 'sess-s0', token: 'session-token-s0' }],
  });
  const backupDir = path.join(volume.root, 'backup-old');
  const trustedPassword = 'recovery-trusted-password-1';
  let trustedRecord: ReturnType<RecoveryService['exportTrustedRecord']>;
  try {
    // 备份发生在撤销与改密之前。
    copyVolume(volume.dataDir, backupDir);

    // 当前健康实例：改密、撤销部分链接并新建一条快捷地址，然后导出可信状态记录。
    const live = openStorage(volume.dataDir);
    try {
      const trustedHash = await hashPassword(trustedPassword);
      live.auth.setAdminCredential({ passwordHash: trustedHash, updatedAt: RECOVERY_T2 });
      live.auth.createAdminSession({
        id: 'sess-s1',
        tokenHash: sealedRecoverySessionToken('session-token-s1'),
        createdAt: RECOVERY_T2,
        expiresAt: '2026-12-20T00:00:00.000Z',
        remember: false,
      });
      live.links.revokeIssuedLink({
        id: 'link-quick-clash',
        revokedAt: RECOVERY_T2,
        reason: 'user_revoked',
      });
      live.links.revokeIssuedLink({
        id: 'link-cfg-sub',
        revokedAt: RECOVERY_T2,
        reason: 'user_revoked',
      });
      live.links.revokeIssuedLink({
        id: 'link-rocket-jp3',
        revokedAt: RECOVERY_T2,
        reason: 'user_revoked',
      });
      live.links.issueIssuedLink({
        id: 'link-quick-new',
        kind: 'quick_provider',
        client: 'clash',
        token: recoveryToken(),
        shortId: 'NEWQK2',
        regionLimit: 9,
        createdAt: RECOVERY_T2,
      });
      const service = new RecoveryService(live, { now: () => RECOVERY_T3 });
      trustedRecord = service.exportTrustedRecord();
    } finally {
      live.close();
    }

    // 挂载旧备份并进入隔离后，核对可信记录。
    const restoredDir = path.join(volume.root, 'restored-old');
    copyVolume(backupDir, restoredDir);
    const restored = openStorage(restoredDir);
    try {
      const service = new RecoveryService(restored, { now: () => RECOVERY_T4 });
      const verification = service.verifyTrustedRecord(trustedRecord);
      assert.equal(verification.verifiable, true, JSON.stringify(verification));
      if (!verification.verifiable) return;
      assert.equal(verification.summary.capturedAt, RECOVERY_T3);
      assert.equal(verification.summary.backupActiveLinks, 6);
      assert.equal(verification.summary.backupActiveLinksRevokedByTrust, 4);
      assert.equal(verification.summary.backupActiveSessions, 1);
      assert.equal(verification.summary.backupActiveSessionsRevokedByTrust, 1);
      assert.equal(verification.summary.restoredActiveLinks, 3);
      assert.equal(verification.summary.restoredSessions, 2);
      assert.equal(verification.summary.restoredActiveSessions, 1);
      assert.equal(verification.summary.credentialReplaced, true);
      assert.equal(verification.summary.deletedConfigs, 1);

      // 未隔离前不能执行可信恢复。
      expectRecoveryError(
        () => service.restoreTrustedRecord(trustedRecord),
        'STATE_CONFLICT',
      );
      service.isolate({ at: RECOVERY_T4, reason: 'host_isolation' });
      const result = service.restoreTrustedRecord(trustedRecord);
      assert.equal(result.action, 'restored');
      assert.equal(result.releasedAt, RECOVERY_T4);
      assert.equal(result.invalidated.backupActiveLinksRevoked, 4);
      assert.equal(result.invalidated.backupActiveSessionsRevoked, 1);
      assert.equal(result.invalidated.credentialReplaced, true);
      assert.equal(restored.recovery.getRecoveryState().isolated, false);
      assert.equal(restored.recovery.getRecoveryState().lastAction, 'restored');

      // 备份中的旧密码、旧会话与已撤销地址保持失效；可信记录中的当前密码/会话/地址恢复。
      const credential = restored.auth.getAdminCredential();
      assert.ok(credential);
      assert.equal(await verifyPassword(volume.password, credential.passwordHash), false);
      assert.equal(await verifyPassword(trustedPassword, credential.passwordHash), true);
      assert.equal(restored.auth.findActiveAdminSession({
        tokenHash: sealedRecoverySessionToken('session-token-s0'),
        at: RECOVERY_T4,
      }), null);
      assert.equal(restored.auth.findActiveAdminSession({
        tokenHash: sealedRecoverySessionToken('session-token-s1'),
        at: RECOVERY_T4,
      })?.id, 'sess-s1');
      assert.deepEqual(
        restored.auth.listAdminSessions().map((session) => session.id),
        ['sess-s1'],
      );
      assert.equal(restored.links.resolveIssuedLinkByToken(volume.seeded.tokens.quickClash), null);
      assert.equal(restored.links.resolveIssuedLinkByToken(volume.seeded.tokens.configSubscription), null);
      assert.equal(restored.links.resolveIssuedLinkByToken(volume.seeded.tokens.configProvider), null);
      assert.equal(restored.links.resolveIssuedLinkByToken(volume.seeded.tokens.shadowrocketJp3), null);
      assert.equal(restored.links.resolveIssuedLinkByToken(volume.seeded.tokens.quickQx)?.id, 'link-quick-qx');
      assert.equal(restored.links.resolveIssuedLinkByToken(volume.seeded.tokens.shadowrocketJp1)?.id, 'link-rocket-jp1');
      const newQuick = restored.links.resolveIssuedLinkByToken(
        trustedRecord.issuedLinks.find((link) => link.id === 'link-quick-new')?.token ?? '',
      );
      assert.equal(newQuick?.id, 'link-quick-new');
      assert.equal(newQuick?.regionLimit, 9);
      assert.equal(restored.configs.getConfigSubscription('cfg-deleted')?.deletedAt, RECOVERY_T1);

      // 原始节点清单、模板、配置记录与发布结果未受影响。
      assert.equal(restored.sources.getSourceList('src-jp')?.nodes.length, 3);
      assert.equal(restored.templates.getTemplateVersion('tpl-clash')?.id, 'tpl-clash');
      assert.equal(restored.publishing.getDistribution().status.activeBatch?.id, 'batch-1');
      assert.equal(restored.preferences.getHomePreferences().regionLimit, 7);
    } finally {
      restored.close();
    }
  } finally {
    removeVolume(volume.root);
  }
});

test('可信状态记录无法核实的情形：实例不符、过期、备份不完整、资源缺失', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-unverified-', {
    sessions: [{ id: 'sess-s0', token: 'session-token-s0' }],
  });
  try {
    const storage = openStorage(volume.dataDir);
    try {
      const service = new RecoveryService(storage, { now: () => RECOVERY_T3 });
      const record = service.exportTrustedRecord();
      const payload = trustedPayloadFromRecord(record);

      const wrongInstance = buildTrustedStateRecord({
        instanceId: '00000000-0000-4000-8000-000000000000',
        capturedAt: RECOVERY_T3,
        payload,
      });
      const r1 = service.verifyTrustedRecord(wrongInstance);
      assert.equal(r1.verifiable, false);
      if (!r1.verifiable) assert.equal(r1.reason, 'instance_mismatch');

      const stale = buildTrustedStateRecord({
        instanceId: record.instanceId,
        capturedAt: '2026-12-14T23:00:00.000Z',
        payload,
      });
      const r2 = service.verifyTrustedRecord(stale);
      assert.equal(r2.verifiable, false);
      if (!r2.verifiable) assert.equal(r2.reason, 'stale_record');

      // 缺少备份中的链接记录 → 备份不完整。
      const missingLinkPayload: RecoveryTrustedPayload = {
        ...payload,
        issuedLinks: payload.issuedLinks.filter((link) => link.id !== 'link-quick-qx'),
      };
      const missingLink = buildTrustedStateRecord({
        instanceId: record.instanceId,
        capturedAt: RECOVERY_T3,
        payload: missingLinkPayload,
      });
      const r3 = service.verifyTrustedRecord(missingLink);
      assert.equal(r3.verifiable, false);
      if (!r3.verifiable) assert.equal(r3.reason, 'backup_incomplete');

      // 缺少备份中的会话 → 备份不完整。
      const missingSession = buildTrustedStateRecord({
        instanceId: record.instanceId,
        capturedAt: RECOVERY_T3,
        payload: { ...payload, sessions: payload.sessions.filter((s) => s.id !== 'sess-s0') },
      });
      const r4 = service.verifyTrustedRecord(missingSession);
      assert.equal(r4.verifiable, false);
      if (!r4.verifiable) assert.equal(r4.reason, 'backup_incomplete');

      // 引用备份中不存在的配置订阅 → 资源不匹配。
      const danglingLink = {
        id: 'link-dangling',
        kind: 'config_subscription' as const,
        client: 'clash' as const,
        token: recoveryToken(),
        shortId: 'DANG23',
        regionLimit: 1,
        sourceId: null,
        nodeKey: null,
        configSubscriptionId: 'cfg-missing',
        requestId: null,
        metadata: null,
        createdAt: RECOVERY_T0,
        revokedAt: null,
        revokedReason: null,
      };
      const resourceMismatch = buildTrustedStateRecord({
        instanceId: record.instanceId,
        capturedAt: RECOVERY_T3,
        payload: { ...payload, issuedLinks: [...payload.issuedLinks, danglingLink] },
      });
      const r5 = service.verifyTrustedRecord(resourceMismatch);
      assert.equal(r5.verifiable, false);
      if (!r5.verifiable) assert.equal(r5.reason, 'resource_mismatch');

      // 过期记录不能直接还原；隔离状态保持不变。
      service.isolate({ at: RECOVERY_T2, reason: 'host_isolation' });
      expectRecoveryError(
        () => service.restoreTrustedRecord(stale),
        'TRUSTED_RECORD_UNVERIFIED',
      );
      assert.equal(storage.recovery.getRecoveryState().isolated, true);
      expectRecoveryError(
        () => service.restoreTrustedRecord({ ...record, digest: 'f'.repeat(64) }),
        'INVALID_TRUSTED_RECORD',
      );
      assert.equal(storage.recovery.getRecoveryState().isolated, true);
    } finally {
      storage.close();
    }
  } finally {
    removeVolume(volume.root);
  }
});

test('宿主机 CLI：status/isolate/export-trust 与隔离中拒绝导出', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-cli-basic-');
  try {
    const statusNormal = runRecoveryCliProcess(['status'], volume.dataDir);
    assert.equal(statusNormal.status, 0, statusNormal.stderr);
    assert.equal(statusNormal.stdout.includes('正常'), true, statusNormal.stdout);

    const exportFile = path.join(volume.root, 'trusted-state.json');
    const exported = runRecoveryCliProcess(
      ['export-trust', '--output', exportFile],
      volume.dataDir,
    );
    assert.equal(exported.status, 0, exported.stderr);
    assert.equal(exported.stdout.includes(exportFile), true, exported.stdout);
    assert.equal(exported.stdout.includes(volume.password), false);
    assert.equal(exported.stderr.includes('$argon2id$'), false);
    assert.equal((statSync(exportFile).mode & 0o777), 0o600);
    const record = JSON.parse(readFileSync(exportFile, 'utf8')) as {
      schemaVersion: number;
      credential: { passwordHash: string };
      issuedLinks: unknown[];
    };
    assert.equal(record.schemaVersion, 1);
    assert.equal(record.credential.passwordHash, volume.passwordHash);
    assert.equal(record.issuedLinks.length, 8);

    // 输出到标准输出时只输出 JSON，提示走标准错误。
    const stdoutExport = runRecoveryCliProcess(['export-trust'], volume.dataDir);
    assert.equal(stdoutExport.status, 0, stdoutExport.stderr);
    assert.equal(JSON.parse(stdoutExport.stdout).schemaVersion, 1);
    assert.equal(stdoutExport.stderr.includes('敏感'), true, stdoutExport.stderr);
    assert.equal(stdoutExport.stdout.includes(volume.password), false);

    const isolated = runRecoveryCliProcess(['isolate'], volume.dataDir);
    assert.equal(isolated.status, 0, isolated.stderr);
    assert.equal(isolated.stdout.includes('已进入恢复隔离状态'), true);
    const isolatedAgain = runRecoveryCliProcess(['isolate'], volume.dataDir);
    assert.equal(isolatedAgain.status, 0, isolatedAgain.stderr);
    assert.equal(isolatedAgain.stdout.includes('已处于恢复隔离状态'), true);

    const statusIsolated = runRecoveryCliProcess(['status'], volume.dataDir);
    assert.equal(statusIsolated.status, 0, statusIsolated.stderr);
    assert.equal(statusIsolated.stdout.includes('已隔离'), true, statusIsolated.stdout);
    assert.equal(statusIsolated.stdout.includes('待确认影响'), true, statusIsolated.stdout);
    assert.equal(statusIsolated.stdout.includes(volume.seeded.tokens.quickClash), false);

    const exportWhileIsolated = runRecoveryCliProcess(
      ['export-trust', '--output', path.join(volume.root, 'should-not-exist.json')],
      volume.dataDir,
    );
    assert.notEqual(exportWhileIsolated.status, 0);
    assert.equal(exportWhileIsolated.stderr.includes('隔离'), true, exportWhileIsolated.stderr);
    assert.equal(existsSync(path.join(volume.root, 'should-not-exist.json')), false);

    // 用法错误与非隔离/未初始化边界。
    const noArgs = runRecoveryCliProcess([], volume.dataDir);
    assert.equal(noArgs.status, 2);
    const badArgs = runRecoveryCliProcess(['recover', '--unknown'], volume.dataDir);
    assert.equal(badArgs.status, 2);
    const badExportArgs = runRecoveryCliProcess(['export-trust', '--output'], volume.dataDir);
    assert.equal(badExportArgs.status, 2);

    const emptyDir = path.join(volume.root, 'empty');
    const uninitExport = runRecoveryCliProcess(['export-trust'], emptyDir);
    assert.notEqual(uninitExport.status, 0);
    assert.equal(uninitExport.stderr.includes('尚未初始化管理密码'), true, uninitExport.stderr);
  } finally {
    removeVolume(volume.root);
  }
});

test('宿主机 CLI：无法核实时取消保持隔离，确认并设置新密码后换发并校验旧地址失效', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-cli-reissue-', {
    sessions: [{ id: 'sess-a', token: 'session-token-a' }],
  });
  const newPassword = 'cli-new-password-1';
  try {
    const isolated = runRecoveryCliProcess(['isolate'], volume.dataDir);
    assert.equal(isolated.status, 0, isolated.stderr);

    const storageBefore = openStorage(volume.dataDir);
    const beforeHash = storageBefore.auth.getAdminCredential()?.passwordHash ?? '';
    const beforeLinks = storageBefore.links.listIssuedLinks({ includeRevoked: true });
    storageBefore.close();

    // 取消：保持隔离且不改动任何旧凭据、链接。
    const cancelled = runRecoveryCliProcess(['recover'], volume.dataDir, '取消\n');
    assert.notEqual(cancelled.status, 0);
    assert.equal(cancelled.stdout.includes('已取消恢复，数据卷保持隔离'), true, cancelled.stdout);
    assert.equal(cancelled.stdout.includes('重新导入'), true, cancelled.stdout);
    assert.equal(cancelled.stdout.includes('日常配置'), true, cancelled.stdout);
    for (const token of Object.values(volume.seeded.tokens)) {
      assert.equal(cancelled.stdout.includes(token), false);
      assert.equal(cancelled.stderr.includes(token), false);
    }
    const storageCancelled = openStorage(volume.dataDir);
    try {
      assert.equal(storageCancelled.recovery.getRecoveryState().isolated, true);
      assert.equal(storageCancelled.auth.getAdminCredential()?.passwordHash, beforeHash);
      assert.deepEqual(storageCancelled.links.listIssuedLinks({ includeRevoked: true }), beforeLinks);
    } finally {
      storageCancelled.close();
    }

    // 密码与原密码相同：拒绝并保持隔离。
    const samePassword = runRecoveryCliProcess(
      ['recover'],
      volume.dataDir,
      `确认\n${volume.password}\n${volume.password}\n`,
    );
    assert.notEqual(samePassword.status, 0);
    assert.equal(samePassword.stderr.includes('不能与当前管理密码相同'), true, samePassword.stderr);
    assert.equal(samePassword.stdout.includes(volume.password), false);
    assert.equal(samePassword.stderr.includes(volume.password), false);

    // 两次输入不一致：拒绝并保持隔离。
    const mismatch = runRecoveryCliProcess(
      ['recover'],
      volume.dataDir,
      '确认\ncli-new-password-1\ncli-new-password-2\n',
    );
    assert.notEqual(mismatch.status, 0);
    assert.equal(mismatch.stderr.includes('两次输入的新管理密码不一致'), true, mismatch.stderr);
    const storageStillIsolated = openStorage(volume.dataDir);
    try {
      assert.equal(storageStillIsolated.recovery.getRecoveryState().isolated, true);
      assert.equal(storageStillIsolated.auth.getAdminCredential()?.passwordHash, beforeHash);
    } finally {
      storageStillIsolated.close();
    }

    // 确认并输入新密码：换发成功。
    const recovered = runRecoveryCliProcess(
      ['recover'],
      volume.dataDir,
      `确认\n${newPassword}\n${newPassword}\n`,
    );
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(recovered.stdout.includes('换发完成并已校验旧凭据与旧地址全部失效'), true, recovered.stdout);
    assert.equal(recovered.stdout.includes('原始节点清单'), true, recovered.stdout);
    assert.equal(recovered.stdout.includes('重新导入'), true, recovered.stdout);
    for (const token of Object.values(volume.seeded.tokens)) {
      assert.equal(recovered.stdout.includes(token), false);
      assert.equal(recovered.stderr.includes(token), false);
    }
    assert.equal(recovered.stdout.includes(newPassword), false);
    assert.equal(recovered.stderr.includes(newPassword), false);
    assert.equal(recovered.stdout.includes('$argon2id$'), false);
    assert.equal(recovered.stderr.includes('$argon2id$'), false);

    const after = openStorage(volume.dataDir);
    try {
      assert.equal(after.recovery.getRecoveryState().isolated, false);
      assert.equal(after.recovery.getRecoveryState().lastAction, 'reissued');
      assert.equal(after.auth.listAdminSessions().length, 0);
      const hash = after.auth.getAdminCredential()?.passwordHash ?? '';
      assert.equal(await verifyPassword(newPassword, hash), true);
      assert.equal(await verifyPassword(volume.password, hash), false);
      for (const oldLink of beforeLinks) {
        assert.equal(after.links.resolveIssuedLinkByToken(oldLink.token), null, oldLink.id);
      }
      const active = after.links.listIssuedLinks();
      assert.equal(active.length, 5);
      assert.equal(active.every((link) => link.revokedAt === null), true);
      assert.equal(after.sources.getSourceList('src-jp')?.nodes.length, 3);
    } finally {
      after.close();
    }
  } finally {
    removeVolume(volume.root);
  }
});

test('宿主机 CLI：可信记录可核实按记录还原；记录不可核实则回退为确认换发', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-cli-trust-', {
    sessions: [{ id: 'sess-s0', token: 'session-token-s0' }],
  });
  const backupDir = path.join(volume.root, 'backup-old');
  const restoredDir = path.join(volume.root, 'restored-old');
  const trustedPassword = 'trusted-cli-password-1';
  const trustedFile = path.join(volume.root, 'trusted-state.json');
  const newPassword = 'fallback-new-password-1';
  try {
    copyVolume(volume.dataDir, backupDir);
    const live = openStorage(volume.dataDir);
    const trustedHash = await hashPassword(trustedPassword);
    try {
      live.auth.setAdminCredential({ passwordHash: trustedHash, updatedAt: RECOVERY_T2 });
      live.links.revokeIssuedLink({
        id: 'link-quick-clash',
        revokedAt: RECOVERY_T2,
        reason: 'user_revoked',
      });
      live.links.issueIssuedLink({
        id: 'link-quick-current',
        kind: 'quick_provider',
        client: 'clash',
        token: recoveryToken(),
        shortId: 'CURQK2',
        regionLimit: 4,
        createdAt: RECOVERY_T2,
      });
    } finally {
      live.close();
    }
    const exported = runRecoveryCliProcess(
      ['export-trust', '--output', trustedFile],
      volume.dataDir,
    );
    assert.equal(exported.status, 0, exported.stderr);

    // 旧备份卷路径 A：可信记录可核实。
    copyVolume(backupDir, restoredDir);
    const isolated = runRecoveryCliProcess(['isolate'], restoredDir);
    assert.equal(isolated.status, 0, isolated.stderr);
    const restored = runRecoveryCliProcess(
      ['recover', '--trusted-record', trustedFile],
      restoredDir,
      '确认\n',
    );
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(restored.stdout.includes('可确认当前有效状态'), true, restored.stdout);
    assert.equal(restored.stdout.includes('隔离已解除'), true, restored.stdout);
    for (const token of Object.values(volume.seeded.tokens)) {
      assert.equal(restored.stdout.includes(token), false);
      assert.equal(restored.stderr.includes(token), false);
    }
    const afterTrust = openStorage(restoredDir);
    try {
      assert.equal(afterTrust.recovery.getRecoveryState().isolated, false);
      assert.equal(afterTrust.recovery.getRecoveryState().lastAction, 'restored');
      assert.equal(
        await verifyPassword(trustedPassword, afterTrust.auth.getAdminCredential()?.passwordHash ?? ''),
        true,
      );
      assert.equal(
        await verifyPassword(volume.password, afterTrust.auth.getAdminCredential()?.passwordHash ?? ''),
        false,
      );
      assert.equal(afterTrust.links.resolveIssuedLinkByToken(volume.seeded.tokens.quickClash), null);
      assert.equal(afterTrust.links.resolveIssuedLinkByToken(volume.seeded.tokens.quickQx)?.id, 'link-quick-qx');
      const currentToken = afterTrust.links
        .listIssuedLinks({ includeRevoked: true })
        .find((link) => link.id === 'link-quick-current')?.token;
      assert.ok(currentToken);
      assert.equal(afterTrust.links.resolveIssuedLinkByToken(currentToken)?.id, 'link-quick-current');
      assert.equal(afterTrust.sources.getSourceList('src-jp')?.nodes.length, 3);
    } finally {
      afterTrust.close();
    }

    // 旧备份卷路径 B：可信记录被篡改 → 核对失败并进入确认换发流程。
    const fallbackDir = path.join(volume.root, 'restored-fallback');
    copyVolume(backupDir, fallbackDir);
    const tamperedFile = path.join(volume.root, 'tampered.json');
    const originalRecord = JSON.parse(readFileSync(trustedFile, 'utf8')) as { digest: string };
    writeFileSync(
      tamperedFile,
      JSON.stringify({ ...originalRecord, digest: '1'.repeat(64) }),
      'utf8',
    );
    assert.equal(runRecoveryCliProcess(['isolate'], fallbackDir).status, 0);
    const fallback = runRecoveryCliProcess(
      ['recover', '--trusted-record', tamperedFile],
      fallbackDir,
      `确认\n${newPassword}\n${newPassword}\n`,
    );
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.equal(fallback.stdout.includes('无法依据可信状态记录核实当前状态'), true, fallback.stdout);
    assert.equal(fallback.stdout.includes('换发完成'), true, fallback.stdout);
    const afterFallback = openStorage(fallbackDir);
    try {
      assert.equal(afterFallback.recovery.getRecoveryState().isolated, false);
      assert.equal(afterFallback.recovery.getRecoveryState().lastAction, 'reissued');
      assert.equal(
        await verifyPassword(newPassword, afterFallback.auth.getAdminCredential()?.passwordHash ?? ''),
        true,
      );
      assert.equal(
        await verifyPassword(volume.password, afterFallback.auth.getAdminCredential()?.passwordHash ?? ''),
        false,
      );
    } finally {
      afterFallback.close();
    }

    // 可信记录可核实但用户取消：保持隔离且不改动任何数据。
    const cancelDir = path.join(volume.root, 'restored-cancel');
    copyVolume(backupDir, cancelDir);
    assert.equal(runRecoveryCliProcess(['isolate'], cancelDir).status, 0);
    const cancelled = runRecoveryCliProcess(
      ['recover', '--trusted-record', trustedFile],
      cancelDir,
      'n\n',
    );
    assert.notEqual(cancelled.status, 0);
    assert.equal(cancelled.stdout.includes('已取消恢复，数据卷保持隔离'), true, cancelled.stdout);
    const afterCancel = openStorage(cancelDir);
    try {
      assert.equal(afterCancel.recovery.getRecoveryState().isolated, true);
      assert.equal(
        afterCancel.auth.getAdminCredential()?.passwordHash,
        volume.passwordHash,
      );
      assert.equal(
        afterCancel.links.resolveIssuedLinkByToken(volume.seeded.tokens.quickClash)?.id,
        'link-quick-clash',
      );
    } finally {
      afterCancel.close();
    }
  } finally {
    removeVolume(volume.root);
  }
});

test('宿主机 CLI：单行密码输入与默认空输入/坏 JSON 的可信记录回退', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-cli-single-');
  try {
    assert.equal(runRecoveryCliProcess(['isolate'], volume.dataDir).status, 0);
    // 空输入（无确认）：报错并保持隔离。
    const emptyInput = runRecoveryCliProcess(['recover'], volume.dataDir, '');
    assert.notEqual(emptyInput.status, 0);
    assert.equal(emptyInput.stderr.includes('未读取到所需输入'), true, emptyInput.stderr);
    assert.equal(emptyInput.stderr.includes('数据卷保持隔离'), true, emptyInput.stderr);

    // 非交互只提供一个密码行。
    const single = runRecoveryCliProcess(
      ['recover'],
      volume.dataDir,
      '确认\nsingle-line-new-password\n',
    );
    assert.equal(single.status, 0, single.stderr);
    const after = openStorage(volume.dataDir);
    try {
      assert.equal(after.recovery.getRecoveryState().isolated, false);
      assert.equal(
        await verifyPassword('single-line-new-password', after.auth.getAdminCredential()?.passwordHash ?? ''),
        true,
      );
    } finally {
      after.close();
    }

    // 坏 JSON 可信记录文件 → 回退到确认换发并输出原因。
    const dir2 = path.join(volume.root, 'second');
    const hash = await hashPassword(RECOVERY_OLD_PASSWORD);
    const storage2 = openStorage(dir2);
    seedRecoveryVolume(storage2, hash);
    storage2.close();
    const badFile = path.join(volume.root, 'not-json.json');
    writeFileSync(badFile, 'not-json', 'utf8');
    const result = runRecoveryCliProcess(
      ['recover', '--trusted-record', badFile],
      dir2,
      '确认\nfallback-cli-password\nfallback-cli-password\n',
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.includes('不是有效的 JSON'), true, result.stdout);
    assert.equal(result.stdout.includes('换发完成'), true, result.stdout);
  } finally {
    removeVolume(volume.root);
  }
});

test('旧备份恢复不改动未涉及的原始文件与目录结构', async () => {
  const volume = await createSeededVolume('proxyhub-recovery-files-');
  try {
    const beforeFiles = readdirSync(volume.dataDir).sort();
    assert.equal(beforeFiles.includes('proxyhub.sqlite'), true);
    const storage = openStorage(volume.dataDir);
    try {
      const service = new RecoveryService(storage, { now: () => RECOVERY_T2 });
      service.isolate({ at: RECOVERY_T1 });
      service.reissueAfterConfirm({
        newPasswordHash: await hashPassword('files-password-1'),
      });
    } finally {
      storage.close();
    }
    const afterFiles = readdirSync(volume.dataDir).sort();
    assert.deepEqual(afterFiles, beforeFiles);
    assert.equal(existsSync(path.join(volume.dataDir, 'sources', 'src-jp')), true);
  } finally {
    removeVolume(volume.root);
  }
});
