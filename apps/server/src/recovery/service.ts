import { randomUUID } from 'node:crypto';
import { isShortId, type ShortId } from '@proxyhub/contracts';
import { isDeepStrictEqual } from 'node:util';
import { buildShadowrocketSingleNodeExport } from '../nodes/index.ts';
import {
  buildDistributionView,
  nodeIdentityKey,
  type DistributionView,
} from '../links/snapshot.ts';
import { rawNodeToCandidate } from '../links/rendering.ts';
import {
  generateLinkToken,
  generateShortId,
  isUsableLinkToken,
} from '../links/tokens.ts';
import type {
  ConfigSubscriptionRecord,
  HomePreferencesRecord,
  IssuedLinkRecord,
  JsonValue,
  PublishBatch,
  RecoveryStateRecord,
  ProxyHubStorage,
  SourceListMetadata,
  SourceRecord,
  TemplateVersionRecord,
} from '../storage/index.ts';
import { normalizeIso } from '../storage/validation.ts';
import {
  DEFAULT_ISOLATION_REASON,
  RECOVERY_REISSUE_REASON,
  RecoveryError,
  type RecoveryImpact,
  type RecoveryReissueResult,
  type RecoveryRestoreResult,
  type RecoveryServiceOptions,
  type RecoveryStatusView,
  type TrustedStateExportOptions,
  type TrustedStateRecord,
  type TrustedVerificationResult,
  type TrustedVerificationSummary,
} from './types.ts';
import {
  buildTrustedStateRecord,
  latestSecurityTimestamp,
  parseTrustedStateRecord,
  serializeTrustedRecord,
  trustedPayloadFromRecord,
} from './trust-record.ts';

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const MAX_IDENTITY_ATTEMPTS = 64;

/** 存储事务会把非 StorageError 包装为写入失败；这里还原出业务错误以保留准确提示。 */
function unwrapRecoveryError(error: unknown): never {
  if (error instanceof RecoveryError) throw error;
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (cause instanceof RecoveryError) throw cause;
  throw error;
}

interface DefaultIdGenerators {
  token: () => string;
  shortId: () => ShortId;
  id: () => string;
}

const DEFAULT_IDS: DefaultIdGenerators = {
  token: generateLinkToken,
  shortId: generateShortId,
  id: () => randomUUID(),
};

interface QuickGroupPlan {
  kind: 'quick_provider' | 'quick_server_remote';
  client: 'clash' | 'qx';
  regionLimit: number;
  oldLinks: IssuedLinkRecord[];
}

interface ConfigPlan {
  config: ConfigSubscriptionRecord;
  oldSubscriptionLinks: IssuedLinkRecord[];
  oldProviderLinks: IssuedLinkRecord[];
}

interface ShadowrocketPlan {
  sourceId: string;
  nodeKey: string;
  nodeName: string;
  oldLinks: IssuedLinkRecord[];
}

interface ReissuePlan {
  activeLinks: IssuedLinkRecord[];
  activeConfigs: ConfigSubscriptionRecord[];
  quickGroups: QuickGroupPlan[];
  configPlans: ConfigPlan[];
  shadowrocketPlans: ShadowrocketPlan[];
  skippedShadowrocketLinks: IssuedLinkRecord[];
}

interface ConfigStaticProjection {
  id: string;
  name: string;
  client: 'clash' | 'qx';
  templateVersionId: string;
  replacements: JsonValue;
  regionLimit: number;
  shortId: ShortId;
  requestId: string | null;
  createdAt: string;
}

interface ConfigDeletionProjection {
  id: string;
  deletedAt: string | null;
  deletedReason: string | null;
}

interface DistributionPreservation {
  activeBatchId: string | null;
  publishedAt: string | null;
  runningTaskId: string | null;
}

interface PreservedContent {
  sources: SourceRecord[];
  sourceLists: Array<{
    sourceId: string;
    listVersion: number;
    metadata: SourceListMetadata | null;
  }>;
  templates: TemplateVersionRecord[];
  configs: ConfigStaticProjection[];
  configDeletions: ConfigDeletionProjection[];
  preferences: HomePreferencesRecord;
  batches: PublishBatch[];
  distribution: DistributionPreservation;
}

function compareByText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortLinks(links: readonly IssuedLinkRecord[]): IssuedLinkRecord[] {
  return [...links].sort(
    (a, b) => compareByText(a.createdAt, b.createdAt) || compareByText(a.id, b.id),
  );
}

function sortConfigs(configs: readonly ConfigSubscriptionRecord[]): ConfigSubscriptionRecord[] {
  return [...configs].sort(
    (a, b) => compareByText(a.createdAt, b.createdAt) || compareByText(a.id, b.id),
  );
}

function projectConfigStatic(config: ConfigSubscriptionRecord): ConfigStaticProjection {
  return {
    id: config.id,
    name: config.name,
    client: config.client,
    templateVersionId: config.templateVersionId,
    replacements: config.replacements,
    regionLimit: config.regionLimit,
    shortId: config.shortId,
    requestId: config.requestId,
    createdAt: config.createdAt,
  };
}

function capturePreserved(tx: ProxyHubStorage): PreservedContent {
  const sources = tx.sources.listSources();
  const configs = tx.configs.listConfigSubscriptions({ includeDeleted: true });
  const distribution = tx.publishing.getDistribution().status;
  return {
    sources,
    sourceLists: sources.map((source) => ({
      sourceId: source.id,
      listVersion: source.listVersion,
      metadata: tx.sources.getSourceListMetadata(source.id),
    })),
    templates: tx.templates.listTemplateVersions(),
    configs: configs
      .map(projectConfigStatic)
      .sort((a, b) => compareByText(a.id, b.id)),
    configDeletions: configs
      .map((config) => ({
        id: config.id,
        deletedAt: config.deletedAt,
        deletedReason: config.deletedReason,
      }))
      .sort((a, b) => compareByText(a.id, b.id)),
    preferences: tx.preferences.getHomePreferences(),
    batches: tx.publishing.listPublishBatches(),
    distribution: {
      activeBatchId: distribution.activeBatch?.id ?? null,
      publishedAt: distribution.publishedAt,
      runningTaskId: distribution.runningTaskId,
    },
  };
}

function assertPreservedStaticEqual(
  before: PreservedContent,
  after: PreservedContent,
  context: string,
): void {
  if (
    !isDeepStrictEqual(before.sources, after.sources) ||
    !isDeepStrictEqual(before.sourceLists, after.sourceLists) ||
    !isDeepStrictEqual(before.templates, after.templates) ||
    !isDeepStrictEqual(before.preferences, after.preferences) ||
    !isDeepStrictEqual(before.batches, after.batches) ||
    !isDeepStrictEqual(before.distribution, after.distribution) ||
    !isDeepStrictEqual(before.configs, after.configs)
  ) {
    throw new RecoveryError(
      'VERIFY_FAILED',
      `${context}：原始节点清单、模板、配置记录或发布结果发生变化`,
    );
  }
}

function evaluateShadowrocketEligibility(
  view: DistributionView,
  sourceId: string,
  nodeKey: string,
): { eligible: true; nodeName: string } | { eligible: false } {
  const source = view.sourceById.get(sourceId);
  if (source === undefined || !source.enabled) return { eligible: false };
  const entry = view.nodeByKey.get(nodeIdentityKey(sourceId, nodeKey));
  if (entry === undefined) return { eligible: false };
  const raw = view.findRawNode(sourceId, nodeKey);
  if (raw === null) return { eligible: false };
  try {
    const exported = buildShadowrocketSingleNodeExport(rawNodeToCandidate(sourceId, raw), {
      displayName: entry.published.name,
    });
    if (!exported.enabled) return { eligible: false };
  } catch {
    return { eligible: false };
  }
  return { eligible: true, nodeName: entry.published.name };
}

function buildReissuePlan(tx: ProxyHubStorage, view: DistributionView): ReissuePlan {
  const allLinks = tx.links.listIssuedLinks({ includeRevoked: true });
  const activeLinks = sortLinks(allLinks.filter((link) => link.revokedAt === null));
  const activeConfigs = sortConfigs(tx.configs.listConfigSubscriptions());

  const quickGroupsMap = new Map<string, QuickGroupPlan>();
  for (const link of activeLinks) {
    if (link.kind !== 'quick_provider' && link.kind !== 'quick_server_remote') continue;
    if (link.regionLimit === null) continue;
    const client = link.kind === 'quick_provider' ? 'clash' : 'qx';
    const key = `${link.kind}\u0000${link.regionLimit}`;
    let group = quickGroupsMap.get(key);
    if (!group) {
      group = { kind: link.kind, client, regionLimit: link.regionLimit, oldLinks: [] };
      quickGroupsMap.set(key, group);
    }
    group.oldLinks.push(link);
  }
  const quickGroups = [...quickGroupsMap.values()].sort(
    (a, b) => compareByText(a.kind, b.kind) || a.regionLimit - b.regionLimit,
  );

  const configPlans: ConfigPlan[] = activeConfigs.map((config) => ({
    config,
    oldSubscriptionLinks: activeLinks.filter(
      (link) =>
        link.configSubscriptionId === config.id && link.kind === 'config_subscription',
    ),
    oldProviderLinks: activeLinks.filter(
      (link) => link.configSubscriptionId === config.id && link.kind === 'config_provider',
    ),
  }));

  const shadowrocketGroups = new Map<string, IssuedLinkRecord[]>();
  const skippedShadowrocketLinks: IssuedLinkRecord[] = [];
  for (const link of activeLinks) {
    if (link.kind !== 'shadowrocket_node') continue;
    if (link.sourceId === null || link.nodeKey === null) {
      skippedShadowrocketLinks.push(link);
      continue;
    }
    const key = nodeIdentityKey(link.sourceId, link.nodeKey);
    const group = shadowrocketGroups.get(key);
    if (group) group.push(link);
    else shadowrocketGroups.set(key, [link]);
  }
  const shadowrocketPlans: ShadowrocketPlan[] = [];
  const sortedKeys = [...shadowrocketGroups.keys()].sort(compareByText);
  for (const key of sortedKeys) {
    const group = shadowrocketGroups.get(key) ?? [];
    const first = group[0];
    if (!first || first.sourceId === null || first.nodeKey === null) continue;
    const eligibility = evaluateShadowrocketEligibility(view, first.sourceId, first.nodeKey);
    if (!eligibility.eligible) {
      skippedShadowrocketLinks.push(...group);
      continue;
    }
    shadowrocketPlans.push({
      sourceId: first.sourceId,
      nodeKey: first.nodeKey,
      nodeName: eligibility.nodeName,
      oldLinks: group,
    });
  }

  return {
    activeLinks,
    activeConfigs,
    quickGroups,
    configPlans,
    shadowrocketPlans,
    skippedShadowrocketLinks: sortLinks(skippedShadowrocketLinks),
  };
}

export class RecoveryService {
  private readonly storage: ProxyHubStorage;
  private readonly now: () => string;
  private readonly ids: DefaultIdGenerators;

  constructor(storage: ProxyHubStorage, options: RecoveryServiceOptions = {}) {
    this.storage = storage;
    this.now = options.now ?? (() => new Date().toISOString());
    this.ids = {
      token: options.ids?.token ?? DEFAULT_IDS.token,
      shortId: options.ids?.shortId ?? DEFAULT_IDS.shortId,
      id: options.ids?.id ?? DEFAULT_IDS.id,
    };
  }

  getStatus(options: { externallyIsolated?: boolean } = {}): RecoveryStatusView {
    const state = this.storage.recovery.getRecoveryState();
    return {
      state,
      ...(options.externallyIsolated === undefined
        ? {}
        : { externallyIsolated: options.externallyIsolated }),
    };
  }

  /** 由宿主机入口显式把数据卷置为隔离状态；幂等，已隔离时保留首次时间与原因。 */
  isolate(input: { reason?: string; at?: string } = {}): RecoveryStateRecord {
    return this.storage.recovery.isolate({
      reason: input.reason ?? DEFAULT_ISOLATION_REASON,
      ...(input.at === undefined ? {} : { at: input.at }),
    });
  }

  /**
   * 从当前正常数据卷导出外部可信状态记录（应在健康实例上提前导出并保存在备份卷之外）。
   * 隔离中或未初始化时拒绝导出，避免把不可信状态当作可信依据。
   */
  exportTrustedRecord(options: TrustedStateExportOptions = {}): TrustedStateRecord {
    const capturedAtInput = options.capturedAt ?? this.now();
    const capturedAt = normalizeIso(capturedAtInput, '可信状态采集时间');
    const state = this.storage.recovery.getRecoveryState();
    if (state.isolated) {
      throw new RecoveryError(
        'STATE_CONFLICT',
        '数据卷处于恢复隔离状态，不能导出可信状态记录',
      );
    }
    try {
      return this.storage.read((tx) => {
        const payload = tx.recovery.readTrustedPayload();
        if (payload.credential === null) {
          throw new RecoveryError('STATE_CONFLICT', '尚未初始化管理密码，无法导出可信状态记录');
        }
        return buildTrustedStateRecord({
          instanceId: tx.recovery.getInstanceId(),
          capturedAt,
          payload,
        });
      });
    } catch (error) {
      unwrapRecoveryError(error);
    }
  }

  serializeTrustedRecord(record: TrustedStateRecord): string {
    return serializeTrustedRecord(record);
  }

  /** 核对备份以外的可信状态记录是否足以确认当前有效状态；不修改任何数据。 */
  verifyTrustedRecord(raw: unknown): TrustedVerificationResult {
    let record: TrustedStateRecord;
    try {
      record = parseTrustedStateRecord(raw);
    } catch (error) {
      if (error instanceof RecoveryError && error.code === 'INVALID_TRUSTED_RECORD') {
        return { verifiable: false, reason: 'invalid_record', message: error.message };
      }
      throw error;
    }
    return this.storage.read((tx) => this.verifyTrustedRecordInTx(tx, record));
  }

  private verifyTrustedRecordInTx(
    tx: ProxyHubStorage,
    record: TrustedStateRecord,
  ): TrustedVerificationResult {
    const instanceId = tx.recovery.getInstanceId();
    if (record.instanceId !== instanceId) {
      return {
        verifiable: false,
        reason: 'instance_mismatch',
        message: '可信状态记录不属于当前数据卷实例，无法核实当前有效状态',
      };
    }
    const backup = tx.recovery.readTrustedPayload();
    const latest = latestSecurityTimestamp(backup);
    if (latest > Date.parse(record.capturedAt)) {
      return {
        verifiable: false,
        reason: 'stale_record',
        message: '可信状态记录早于备份中的数据变更，无法核实当前有效状态',
      };
    }
    if (backup.credential !== null) {
      const backupUpdated = Date.parse(backup.credential.updatedAt);
      const trustUpdated = Date.parse(record.credential.updatedAt);
      if (trustUpdated < backupUpdated) {
        return {
          verifiable: false,
          reason: 'stale_record',
          message: '可信状态记录中的管理凭据早于备份中的凭据变更，无法核实当前有效状态',
        };
      }
      if (
        trustUpdated === backupUpdated &&
        record.credential.passwordHash !== backup.credential.passwordHash
      ) {
        return {
          verifiable: false,
          reason: 'backup_incomplete',
          message: '可信状态记录中的管理凭据与备份不一致，无法核实当前有效状态',
        };
      }
    }

    const trustSessionById = new Map(record.sessions.map((session) => [session.id, session]));
    for (const session of backup.sessions) {
      const trusted = trustSessionById.get(session.id);
      if (
        !trusted ||
        trusted.tokenHash !== session.tokenHash ||
        trusted.createdAt !== session.createdAt ||
        trusted.expiresAt !== session.expiresAt ||
        trusted.remember !== session.remember
      ) {
        return {
          verifiable: false,
          reason: 'backup_incomplete',
          message: '备份中的管理会话未完整包含在可信状态记录中，无法核实当前有效状态',
        };
      }
    }

    const trustLinkById = new Map(record.issuedLinks.map((link) => [link.id, link]));
    const trustLinkByToken = new Map(record.issuedLinks.map((link) => [link.token, link]));
    for (const link of backup.issuedLinks) {
      const trusted = trustLinkById.get(link.id);
      if (
        !trusted ||
        trusted.token !== link.token ||
        trusted.kind !== link.kind ||
        trusted.client !== link.client ||
        trusted.regionLimit !== link.regionLimit ||
        trusted.sourceId !== link.sourceId ||
        trusted.nodeKey !== link.nodeKey ||
        trusted.configSubscriptionId !== link.configSubscriptionId ||
        trusted.createdAt !== link.createdAt
      ) {
        return {
          verifiable: false,
          reason: 'backup_incomplete',
          message: '备份中的已签发链接未完整包含在可信状态记录中，无法核实撤销状态',
        };
      }
      if (link.revokedAt !== null && trusted.revokedAt !== link.revokedAt) {
        return {
          verifiable: false,
          reason: 'backup_incomplete',
          message: '备份中的链接撤销状态与可信状态记录不一致，无法核实当前有效状态',
        };
      }
    }
    for (const link of backup.issuedLinks) {
      if (link.revokedAt === null) continue;
      if (trustLinkByToken.get(link.token)?.id !== link.id) {
        return {
          verifiable: false,
          reason: 'backup_incomplete',
          message: '备份中的撤销令牌未包含在可信状态记录中，无法核实撤销状态',
        };
      }
    }

    const trustRevokedByToken = new Map(
      record.revokedTokens.map((item) => [item.token, item]),
    );
    for (const revoked of backup.revokedTokens) {
      const trusted = trustRevokedByToken.get(revoked.token);
      if (
        !trusted ||
        trusted.issuedLinkId !== revoked.issuedLinkId ||
        trusted.revokedAt !== revoked.revokedAt
      ) {
        return {
          verifiable: false,
          reason: 'backup_incomplete',
          message: '备份中的撤销记录未完整包含在可信状态记录中，无法核实当前有效状态',
        };
      }
    }

    const trustRevocationByKey = new Map(
      record.revocationRecords.map((item) => [
        `${item.resourceType}\u0000${item.resourceId}`,
        item,
      ]),
    );
    for (const revocation of backup.revocationRecords) {
      const trusted = trustRevocationByKey.get(
        `${revocation.resourceType}\u0000${revocation.resourceId}`,
      );
      if (
        !trusted ||
        trusted.reason !== revocation.reason ||
        trusted.revokedAt !== revocation.revokedAt ||
        trusted.requestId !== revocation.requestId
      ) {
        return {
          verifiable: false,
          reason: 'backup_incomplete',
          message: '备份中的撤销记录未完整包含在可信状态记录中，无法核实当前有效状态',
        };
      }
    }

    const trustDeletedById = new Map(
      record.deletedConfigs.map((item) => [item.id, item]),
    );
    for (const deleted of backup.deletedConfigs) {
      const trusted = trustDeletedById.get(deleted.id);
      if (
        !trusted ||
        trusted.deletedAt !== deleted.deletedAt ||
        trusted.deletedReason !== deleted.deletedReason ||
        trusted.deletedRequestId !== deleted.deletedRequestId
      ) {
        return {
          verifiable: false,
          reason: 'backup_incomplete',
          message: '备份中的配置删除状态未包含在可信状态记录中，无法核实当前有效状态',
        };
      }
    }

    const backupConfigs = tx.configs.listConfigSubscriptions({ includeDeleted: true });
    const backupConfigIds = new Set(backupConfigs.map((config) => config.id));
    const backupConfigShortIds = new Set(backupConfigs.map((config) => config.shortId));
    for (const deleted of record.deletedConfigs) {
      if (!backupConfigIds.has(deleted.id)) {
        return {
          verifiable: false,
          reason: 'resource_mismatch',
          message: '可信状态记录引用了备份中不存在的配置订阅，无法按该记录恢复',
        };
      }
    }
    for (const link of record.issuedLinks) {
      if (link.configSubscriptionId !== null && !backupConfigIds.has(link.configSubscriptionId)) {
        return {
          verifiable: false,
          reason: 'resource_mismatch',
          message: '可信状态记录引用了备份中不存在的配置订阅，无法按该记录恢复',
        };
      }
      if (backupConfigIds.has(link.id) || backupConfigShortIds.has(link.shortId)) {
        return {
          verifiable: false,
          reason: 'resource_mismatch',
          message: '可信状态记录中的链接标识或短编号与备份中的配置订阅冲突',
        };
      }
    }

    const backupActiveLinks = backup.issuedLinks.filter((link) => link.revokedAt === null);
    const backupActiveLinksRevokedByTrust = backupActiveLinks.filter(
      (link) => trustLinkById.get(link.id)?.revokedAt !== null,
    ).length;
    const backupActiveSessions = backup.sessions.filter(
      (session) => session.revokedAt === null,
    );
    const backupActiveSessionsRevokedByTrust = backupActiveSessions.filter(
      (session) => trustSessionById.get(session.id)?.revokedAt !== null,
    ).length;
    const restoredActiveLinks = record.issuedLinks.filter((link) => link.revokedAt === null);

    const summary: TrustedVerificationSummary = {
      capturedAt: record.capturedAt,
      backupActiveLinks: backupActiveLinks.length,
      backupActiveLinksRevokedByTrust,
      backupActiveSessions: backupActiveSessions.length,
      backupActiveSessionsRevokedByTrust,
      restoredLinks: record.issuedLinks.length,
      restoredActiveLinks: restoredActiveLinks.length,
      restoredSessions: record.sessions.length,
      restoredActiveSessions: record.sessions.filter((session) => session.revokedAt === null)
        .length,
      credentialReplaced:
        backup.credential === null ||
        backup.credential.passwordHash !== record.credential.passwordHash,
      deletedConfigs: record.deletedConfigs.length,
      revocationRecords: record.revocationRecords.length,
    };
    return { verifiable: true, record, summary };
  }

  /** 列出无法核实撤销记录时需要告知宿主机管理员的影响范围与换发计划。 */
  inspectImpact(): RecoveryImpact {
    return this.storage.read((tx) => {
      const view = buildDistributionView(tx);
      const plan = buildReissuePlan(tx, view);
      const activeSessions = tx.auth.listAdminSessions().length;
      const credentialInitialized = tx.auth.getAdminCredential() !== null;
      const oldLinks = {
        total: plan.activeLinks.length,
        quickClash: plan.activeLinks.filter((link) => link.kind === 'quick_provider').length,
        quickQx: plan.activeLinks.filter((link) => link.kind === 'quick_server_remote').length,
        fullConfig: plan.activeLinks.filter((link) => link.kind === 'config_subscription')
          .length,
        configProvider: plan.activeLinks.filter((link) => link.kind === 'config_provider')
          .length,
        shadowrocket: plan.activeLinks.filter((link) => link.kind === 'shadowrocket_node')
          .length,
      };
      const quickClashLinks = plan.quickGroups.filter(
        (group) => group.kind === 'quick_provider',
      ).length;
      const quickQxLinks = plan.quickGroups.filter(
        (group) => group.kind === 'quick_server_remote',
      ).length;
      const distribution = view.distribution.status;
      return {
        activeSessions,
        credentialInitialized,
        oldLinks,
        reissue: {
          configSubscriptions: plan.configPlans.length,
          configSubscriptionLinks: plan.configPlans.length,
          configProviderLinks: plan.configPlans.length,
          quickClashLinks,
          quickQxLinks,
          shadowrocketLinks: plan.shadowrocketPlans.length,
        },
        skippedShadowrocketLinks: plan.skippedShadowrocketLinks.length,
        configSubscriptions: plan.activeConfigs.map((config) => ({
          id: config.id,
          name: config.name,
          shortId: config.shortId,
          client: config.client,
          regionLimit: config.regionLimit,
        })),
        preserved: {
          sources: tx.sources.listSources().length,
          templates: tx.templates.listTemplateVersions().length,
          configSubscriptions: plan.activeConfigs.length,
          publishedBatchId: distribution.activeBatch?.id ?? null,
        },
      };
    });
  }

  /**
   * 按备份以外的可信状态记录恢复权限：整体还原密码、会话、链接与撤销状态，
   * 校验旧凭据/旧地址与可信状态一致且备份中已撤销状态未复活后，在同一事务内解除隔离。
   */
  restoreTrustedRecord(raw: unknown): RecoveryRestoreResult {
    let record: TrustedStateRecord;
    try {
      record = parseTrustedStateRecord(raw);
    } catch (error) {
      if (error instanceof RecoveryError) throw error;
      throw new RecoveryError('INVALID_TRUSTED_RECORD', '可信状态记录格式无效');
    }
    const now = normalizeIso(this.now(), '恢复时间');
    try {
      return this.storage.transaction((tx) => {
      if (!tx.recovery.getRecoveryState().isolated) {
        throw new RecoveryError(
          'STATE_CONFLICT',
          '数据卷未处于隔离状态，无法按可信状态记录恢复',
        );
      }
      const verification = this.verifyTrustedRecordInTx(tx, record);
      if (!verification.verifiable) {
        throw new RecoveryError('TRUSTED_RECORD_UNVERIFIED', verification.message);
      }
      const backupBefore = tx.recovery.readTrustedPayload();
      const preservedBefore = capturePreserved(tx);
      const expectedPayload = trustedPayloadFromRecord(record);

      tx.recovery.applyTrustedPayload(expectedPayload);

      const currentPayload = tx.recovery.readTrustedPayload();
      if (!isDeepStrictEqual(currentPayload, expectedPayload)) {
        throw new RecoveryError('VERIFY_FAILED', '按可信状态记录恢复后核对不一致，已回滚');
      }

      const currentLinksById = new Map(
        currentPayload.issuedLinks.map((link) => [link.id, link]),
      );
      const currentRevokedTokens = new Set(
        currentPayload.revokedTokens.map((item) => item.token),
      );
      const trustLinkById = new Map(record.issuedLinks.map((link) => [link.id, link]));
      for (const oldLink of backupBefore.issuedLinks) {
        const current = currentLinksById.get(oldLink.id);
        const trusted = trustLinkById.get(oldLink.id);
        if (!current || !trusted) {
          throw new RecoveryError('VERIFY_FAILED', '恢复后链接核对不一致，已回滚');
        }
        if (trusted.revokedAt !== null) {
          if (
            current.revokedAt === null ||
            !currentRevokedTokens.has(current.token) ||
            tx.links.resolveIssuedLinkByToken(oldLink.token) !== null
          ) {
            throw new RecoveryError('VERIFY_FAILED', '旧地址仍可访问，恢复校验失败，已回滚');
          }
        } else if (tx.links.resolveIssuedLinkByToken(oldLink.token)?.id !== oldLink.id) {
          throw new RecoveryError('VERIFY_FAILED', '可信记录中的有效地址无法访问，已回滚');
        }
      }
      for (const link of currentPayload.issuedLinks) {
        if (link.revokedAt === null) {
          if (tx.links.resolveIssuedLinkByToken(link.token)?.id !== link.id) {
            throw new RecoveryError('VERIFY_FAILED', '可信记录中的有效地址无法访问，已回滚');
          }
        } else if (
          !currentRevokedTokens.has(link.token) ||
          tx.links.resolveIssuedLinkByToken(link.token) !== null
        ) {
          throw new RecoveryError('VERIFY_FAILED', '已撤销地址仍可访问，恢复校验失败，已回滚');
        }
      }

      const afterCredential = tx.auth.getAdminCredential();
      if (
        afterCredential === null ||
        afterCredential.passwordHash !== record.credential.passwordHash
      ) {
        throw new RecoveryError('VERIFY_FAILED', '管理凭据恢复校验失败，已回滚');
      }
      const backupActiveSessions = backupBefore.sessions.filter(
        (session) => session.revokedAt === null,
      );
      const trustSessionById = new Map(record.sessions.map((session) => [session.id, session]));
      for (const oldSession of backupActiveSessions) {
        const trusted = trustSessionById.get(oldSession.id);
        if (trusted === undefined) {
          throw new RecoveryError('VERIFY_FAILED', '管理会话恢复校验失败，已回滚');
        }
        if (trusted.revokedAt !== null) {
          const active = tx.auth.findActiveAdminSession({
            tokenHash: oldSession.tokenHash,
            at: now,
          });
          if (active !== null) {
            throw new RecoveryError('VERIFY_FAILED', '旧管理会话仍有效，恢复校验失败，已回滚');
          }
        }
      }

      const preservedAfter = capturePreserved(tx);
      assertPreservedStaticEqual(preservedBefore, preservedAfter, '可信状态恢复校验失败');
      const deletionsAfter = preservedAfter.configDeletions.filter(
        (item): item is ConfigDeletionProjection & { deletedAt: string; deletedReason: string } =>
          item.deletedAt !== null,
      );
      const expectedDeletions = [...record.deletedConfigs]
        .sort((a, b) => compareByText(a.id, b.id))
        .map((item) => ({
          id: item.id,
          deletedAt: item.deletedAt,
          deletedReason: item.deletedReason,
        }));
      const actualDeletions = deletionsAfter
        .map((item) => ({
          id: item.id,
          deletedAt: item.deletedAt,
          deletedReason: item.deletedReason ?? '',
        }))
        .sort((a, b) => compareByText(a.id, b.id));
      if (!isDeepStrictEqual(actualDeletions, expectedDeletions)) {
        throw new RecoveryError('VERIFY_FAILED', '配置删除状态恢复校验失败，已回滚');
      }

      const releasedAt = now;
      tx.recovery.release({
        action: 'restored',
        at: releasedAt,
        summary: {
          trustedCapturedAt: record.capturedAt,
          backupActiveLinksRevoked: verification.summary.backupActiveLinksRevokedByTrust,
          backupActiveSessionsRevoked: verification.summary.backupActiveSessionsRevokedByTrust,
          credentialReplaced: verification.summary.credentialReplaced,
          restoredActiveLinks: verification.summary.restoredActiveLinks,
          restoredActiveSessions: verification.summary.restoredActiveSessions,
        },
      });
      return {
        action: 'restored',
        releasedAt,
        trustedCapturedAt: record.capturedAt,
        summary: verification.summary,
        invalidated: {
          backupActiveLinksRevoked: verification.summary.backupActiveLinksRevokedByTrust,
          backupActiveSessionsRevoked: verification.summary.backupActiveSessionsRevokedByTrust,
          credentialReplaced: verification.summary.credentialReplaced,
        },
      };
      });
    } catch (error) {
      unwrapRecoveryError(error);
    }
  }

  /**
   * 无法核实撤销记录时，经宿主机管理员确认后执行换发：
   * 重设密码并清除全部会话，撤销全部旧快捷/完整/专属节点/小火箭链接，
   * 为仍有资格的资源换发新令牌并让完整配置引用新的专属节点地址；
   * 保留原始节点清单、模板、配置记录与发布结果，校验旧凭据与旧地址失效后在同一事务内解除隔离。
   */
  reissueAfterConfirm(input: {
    newPasswordHash: string;
    at?: string;
  }): RecoveryReissueResult {
    if (
      typeof input.newPasswordHash !== 'string' ||
      input.newPasswordHash.length === 0 ||
      !input.newPasswordHash.startsWith('$argon2id$')
    ) {
      throw new RecoveryError('INVALID_REQUEST', '新管理密码哈希无效');
    }
    const newPasswordHash = input.newPasswordHash;
    const now = normalizeIso(input.at ?? this.now(), '恢复时间');

    try {
      return this.storage.transaction((tx) => {
      if (!tx.recovery.getRecoveryState().isolated) {
        throw new RecoveryError(
          'STATE_CONFLICT',
          '数据卷未处于隔离状态，必须先由宿主机进入隔离并完成确认',
        );
      }
      const beforeCredential = tx.auth.getAdminCredential();
      if (beforeCredential !== null && beforeCredential.passwordHash === newPasswordHash) {
        throw new RecoveryError('VERIFY_FAILED', '新管理密码必须与当前管理密码不同');
      }
      const beforeSessions = tx.auth.listAdminSessions({ includeRevoked: true });
      const allLinksBefore = tx.links.listIssuedLinks({ includeRevoked: true });
      const allConfigsBefore = tx.configs.listConfigSubscriptions({ includeDeleted: true });
      const preservedBefore = capturePreserved(tx);
      const view = buildDistributionView(tx);
      const suspensionBefore = view.suspension;
      const plan = buildReissuePlan(tx, view);

      const credentialResult = tx.auth.setAdminCredential({
        passwordHash: newPasswordHash,
        updatedAt: now,
      });
      if (credentialResult.revokedSessionCount < 0) {
        throw new RecoveryError('VERIFY_FAILED', '管理会话清除失败');
      }

      for (const link of plan.activeLinks) {
        tx.links.revokeIssuedLink({
          id: link.id,
          revokedAt: now,
          reason: RECOVERY_REISSUE_REASON,
        });
      }

      const usedIds = new Set<string>();
      const usedTokens = new Set<string>();
      const usedShortIds = new Set<string>();
      for (const link of allLinksBefore) {
        usedIds.add(link.id);
        usedTokens.add(link.token);
        usedShortIds.add(link.shortId);
      }
      for (const config of allConfigsBefore) {
        usedIds.add(config.id);
        usedShortIds.add(config.shortId);
      }

      const nextIdentity = (): { id: string; token: string; shortId: ShortId } => {
        for (let attempt = 0; attempt < MAX_IDENTITY_ATTEMPTS; attempt += 1) {
          const candidateId = this.ids.id();
          if (
            typeof candidateId !== 'string' ||
            candidateId.length === 0 ||
            candidateId.length > 200 ||
            !SAFE_ID_PATTERN.test(candidateId) ||
            candidateId.includes('..')
          ) {
            throw new RecoveryError('INVALID_REQUEST', '生成的链接标识无效');
          }
          if (usedIds.has(candidateId)) continue;
          const candidateToken = this.ids.token();
          if (typeof candidateToken !== 'string' || !isUsableLinkToken(candidateToken)) {
            throw new RecoveryError('INVALID_REQUEST', '生成的链接令牌无效');
          }
          if (usedTokens.has(candidateToken) || tx.links.isTokenRevoked(candidateToken)) {
            continue;
          }
          const candidateShortId = this.ids.shortId();
          if (!isShortId(candidateShortId) || usedShortIds.has(candidateShortId)) continue;
          usedIds.add(candidateId);
          usedTokens.add(candidateToken);
          usedShortIds.add(candidateShortId);
          return { id: candidateId, token: candidateToken, shortId: candidateShortId };
        }
        throw new RecoveryError('ALREADY_EXISTS', '无法生成唯一的新链接标识，请重试');
      };

      const issuedLinks: IssuedLinkRecord[] = [];
      const replacementMap = new Map<string, string>();
      let configSubscriptionLinks = 0;
      let configProviderLinks = 0;
      let quickProviderLinks = 0;
      let quickServerRemoteLinks = 0;
      let shadowrocketLinks = 0;

      for (const configPlan of plan.configPlans) {
        const config = configPlan.config;
        const subscriptionIdentity = nextIdentity();
        const subscriptionLink = tx.links.issueIssuedLink({
          id: subscriptionIdentity.id,
          kind: 'config_subscription',
          client: config.client,
          token: subscriptionIdentity.token,
          shortId: subscriptionIdentity.shortId,
          regionLimit: config.regionLimit,
          configSubscriptionId: config.id,
          metadata: null,
          createdAt: now,
        });
        issuedLinks.push(subscriptionLink);
        configSubscriptionLinks += 1;
        for (const oldLink of configPlan.oldSubscriptionLinks) {
          replacementMap.set(oldLink.id, subscriptionLink.id);
        }

        const providerIdentity = nextIdentity();
        const providerLink = tx.links.issueIssuedLink({
          id: providerIdentity.id,
          kind: 'config_provider',
          client: config.client,
          token: providerIdentity.token,
          shortId: providerIdentity.shortId,
          regionLimit: config.regionLimit,
          configSubscriptionId: config.id,
          metadata: null,
          createdAt: now,
        });
        issuedLinks.push(providerLink);
        configProviderLinks += 1;
        for (const oldLink of configPlan.oldProviderLinks) {
          replacementMap.set(oldLink.id, providerLink.id);
        }
      }

      for (const group of plan.quickGroups) {
        const identity = nextIdentity();
        const link = tx.links.issueIssuedLink({
          id: identity.id,
          kind: group.kind,
          client: group.client,
          token: identity.token,
          shortId: identity.shortId,
          regionLimit: group.regionLimit,
          metadata: null,
          createdAt: now,
        });
        issuedLinks.push(link);
        if (group.kind === 'quick_provider') quickProviderLinks += 1;
        else quickServerRemoteLinks += 1;
        for (const oldLink of group.oldLinks) replacementMap.set(oldLink.id, link.id);
      }

      for (const item of plan.shadowrocketPlans) {
        const identity = nextIdentity();
        const link = tx.links.issueIssuedLink({
          id: identity.id,
          kind: 'shadowrocket_node',
          client: 'shadowrocket',
          token: identity.token,
          shortId: identity.shortId,
          sourceId: item.sourceId,
          nodeKey: item.nodeKey,
          metadata: { nodeName: item.nodeName },
          createdAt: now,
        });
        issuedLinks.push(link);
        shadowrocketLinks += 1;
        for (const oldLink of item.oldLinks) replacementMap.set(oldLink.id, link.id);
      }

      let suspensionAfter = suspensionBefore;
      if (suspensionBefore !== null && suspensionBefore.scope.kind === 'resources') {
        const originalResourceIds = suspensionBefore.scope.resourceIds;
        const mappedIds: string[] = [];
        for (const resourceId of originalResourceIds) {
          const nextId = replacementMap.get(resourceId) ?? resourceId;
          if (!mappedIds.includes(nextId)) mappedIds.push(nextId);
        }
        const unchanged =
          mappedIds.length === originalResourceIds.length &&
          mappedIds.every((value, index) => value === originalResourceIds[index]);
        if (!unchanged) {
          suspensionAfter = {
            ...suspensionBefore,
            scope: { kind: 'resources', resourceIds: mappedIds },
          };
          tx.publishing.updateSuspension({
            suspension: suspensionAfter,
            expectedGeneration: view.distribution.generation,
            updatedAt: now,
          });
        }
      }

      // 换发后校验：旧凭据、旧会话、旧地址全部失效，新地址有效且配置引用新的专属地址。
      const afterCredential = tx.auth.getAdminCredential();
      if (afterCredential === null || afterCredential.passwordHash !== newPasswordHash) {
        throw new RecoveryError('VERIFY_FAILED', '新管理密码写入校验失败，已回滚');
      }
      if (tx.auth.listAdminSessions().length !== 0) {
        throw new RecoveryError('VERIFY_FAILED', '管理会话清除校验失败，已回滚');
      }
      const sessionsAfter = new Map(
        tx.auth
          .listAdminSessions({ includeRevoked: true })
          .map((session) => [session.id, session]),
      );
      for (const oldSession of beforeSessions) {
        const after = sessionsAfter.get(oldSession.id);
        if (!after || after.revokedAt === null) {
          throw new RecoveryError('VERIFY_FAILED', '旧管理会话仍有效，换发校验失败，已回滚');
        }
      }

      for (const oldLink of allLinksBefore) {
        const after = tx.links.getIssuedLink(oldLink.id);
        if (
          after === null ||
          after.revokedAt === null ||
          !tx.links.isTokenRevoked(oldLink.token) ||
          tx.links.resolveIssuedLinkByToken(oldLink.token) !== null
        ) {
          throw new RecoveryError('VERIFY_FAILED', '旧地址仍可访问，换发校验失败，已回滚');
        }
      }
      const seenNewIds = new Set<string>();
      const seenNewTokens = new Set<string>();
      const seenNewShortIds = new Set<string>();
      for (const newLink of issuedLinks) {
        const after = tx.links.getIssuedLink(newLink.id);
        if (
          after === null ||
          after.revokedAt !== null ||
          tx.links.isTokenRevoked(newLink.token) ||
          tx.links.resolveIssuedLinkByToken(newLink.token)?.id !== newLink.id
        ) {
          throw new RecoveryError('VERIFY_FAILED', '新地址校验失败，已回滚');
        }
        if (
          seenNewIds.has(newLink.id) ||
          seenNewTokens.has(newLink.token) ||
          seenNewShortIds.has(newLink.shortId)
        ) {
          throw new RecoveryError('VERIFY_FAILED', '新地址标识冲突，换发校验失败，已回滚');
        }
        seenNewIds.add(newLink.id);
        seenNewTokens.add(newLink.token);
        seenNewShortIds.add(newLink.shortId);
      }
      const activeAfter = tx.links.listIssuedLinks();
      if (
        activeAfter.length !== issuedLinks.length ||
        activeAfter.some((link) => !seenNewIds.has(link.id))
      ) {
        throw new RecoveryError('VERIFY_FAILED', '有效链接集合与换发结果不一致，已回滚');
      }
      for (const configPlan of plan.configPlans) {
        const activeConfigLinks = tx.links.listIssuedLinks({
          configSubscriptionId: configPlan.config.id,
        });
        const subscriptions = activeConfigLinks.filter(
          (link) => link.kind === 'config_subscription',
        );
        const providers = activeConfigLinks.filter((link) => link.kind === 'config_provider');
        if (
          subscriptions.length !== 1 ||
          providers.length !== 1 ||
          !seenNewIds.has(subscriptions[0]?.id ?? '') ||
          !seenNewIds.has(providers[0]?.id ?? '')
        ) {
          throw new RecoveryError('VERIFY_FAILED', '完整配置与专属节点地址引用校验失败，已回滚');
        }
      }

      const preservedAfter = capturePreserved(tx);
      if (!isDeepStrictEqual(preservedBefore, preservedAfter)) {
        throw new RecoveryError(
          'VERIFY_FAILED',
          '恢复过程改动了原始节点清单、模板、配置记录或发布结果，已回滚',
        );
      }
      const suspensionCurrent = tx.publishing.getDistribution().status.suspension;
      if (!isDeepStrictEqual(suspensionAfter, suspensionCurrent)) {
        throw new RecoveryError('VERIFY_FAILED', '暂停分发状态校验失败，已回滚');
      }

      const issuedCounts = {
        total: issuedLinks.length,
        configSubscriptions: configSubscriptionLinks,
        configSubscriptionLinks,
        configProviderLinks,
        quickProviderLinks,
        quickServerRemoteLinks,
        shadowrocketLinks,
      };
      const releasedAt = now;
      tx.recovery.release({
        action: 'reissued',
        at: releasedAt,
        summary: {
          revokedOldActiveLinks: plan.activeLinks.length,
          previouslyRevokedLinks: allLinksBefore.length - plan.activeLinks.length,
          skippedShadowrocketLinks: plan.skippedShadowrocketLinks.length,
          issued: issuedCounts,
        },
      });
      return {
        action: 'reissued',
        releasedAt,
        revokedOldActiveLinks: plan.activeLinks.length,
        previouslyRevokedLinks: allLinksBefore.length - plan.activeLinks.length,
        skippedShadowrocketLinks: plan.skippedShadowrocketLinks.length,
        issued: issuedCounts,
        issuedLinks,
      };
      });
    } catch (error) {
      unwrapRecoveryError(error);
    }
  }
}
