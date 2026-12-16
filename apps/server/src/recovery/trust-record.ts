import { createHash } from 'node:crypto';
import { SHORT_ID_PATTERN, isShortId } from '@proxyhub/contracts';
import { parseArgon2idHash } from '../auth/password.ts';
import { canonicalJson } from '../nodes/identity.ts';
import {
  ISSUED_LINK_KINDS,
  type AdminSessionRecord,
  type IssuedLinkKind,
  type IssuedLinkRecord,
  type JsonValue,
  type LinkClient,
  type RecoveryDeletedConfig,
  type RecoveryRevokedToken,
  type RecoveryTrustedCredential,
  type RecoveryTrustedPayload,
  type RevocationRecord,
} from '../storage/index.ts';
import { assertJsonValue } from '../storage/validation.ts';
import {
  RecoveryError,
  TRUSTED_RECORD_KIND,
  TRUSTED_RECORD_SCHEMA_VERSION,
  type TrustedStateRecord,
} from './types.ts';

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

const LINK_CLIENTS: readonly LinkClient[] = ['clash', 'qx', 'shadowrocket'];
const ALLOWED_CLIENTS: Record<IssuedLinkKind, readonly LinkClient[]> = {
  quick_provider: ['clash'],
  quick_server_remote: ['qx'],
  config_provider: ['clash', 'qx'],
  config_subscription: ['clash', 'qx'],
  shadowrocket_node: ['shadowrocket'],
};

function invalid(detail: string): never {
  throw new RecoveryError('INVALID_TRUSTED_RECORD', `可信状态记录格式无效：${detail}`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) invalid(`${label}必须为对象`);
  return value;
}

function expectArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) invalid(`${label}必须为数组`);
  return value;
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) invalid(`${label}不能为空`);
  return value;
}

function expectSafeId(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 200 ||
    !SAFE_ID_PATTERN.test(value) ||
    value.includes('..')
  ) {
    invalid(`${label}无效`);
  }
  return value;
}

function expectToken(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 512 ||
    /[\s\u0000-\u001f\u007f]/.test(value)
  ) {
    invalid(`${label}无效`);
  }
  return value;
}

function expectIso(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ISO_TIMESTAMP_PATTERN.test(value)) {
    invalid(`${label}无效`);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms) || new Date(ms).toISOString() !== value) {
    invalid(`${label}无效`);
  }
  return value;
}

function expectNullableIso(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  return expectIso(value, label);
}

function expectNullableSafeId(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  return expectSafeId(value, label);
}

function parseCredential(value: unknown): RecoveryTrustedCredential {
  const record = expectRecord(value, '管理凭据');
  const passwordHash = expectString(record['passwordHash'], '管理密码哈希');
  if (parseArgon2idHash(passwordHash) === null) invalid('管理密码哈希无效');
  const updatedAt = expectIso(record['updatedAt'], '管理密码更新时间');
  return { passwordHash, updatedAt };
}

function parseSessions(value: unknown): AdminSessionRecord[] {
  const rows = expectArray(value, '管理会话列表');
  const seenIds = new Set<string>();
  const seenHashes = new Set<string>();
  const sessions: AdminSessionRecord[] = [];
  for (const item of rows) {
    const record = expectRecord(item, '管理会话');
    const id = expectSafeId(record['id'], '管理会话标识');
    const tokenHash = expectToken(record['tokenHash'], '管理会话摘要');
    const createdAt = expectIso(record['createdAt'], '管理会话创建时间');
    const expiresAt = expectIso(record['expiresAt'], '管理会话过期时间');
    if (expiresAt <= createdAt) invalid('管理会话过期时间无效');
    if (typeof record['remember'] !== 'boolean') invalid('管理会话保持登录标记无效');
    const revokedAt = expectNullableIso(record['revokedAt'], '管理会话撤销时间');
    if (seenIds.has(id) || seenHashes.has(tokenHash)) invalid('管理会话标识或摘要重复');
    seenIds.add(id);
    seenHashes.add(tokenHash);
    sessions.push({
      id,
      tokenHash,
      createdAt,
      expiresAt,
      remember: record['remember'],
      revokedAt,
    });
  }
  return sessions;
}

function parseIssuedLinks(value: unknown): IssuedLinkRecord[] {
  const rows = expectArray(value, '已签发链接列表');
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  const seenShortIds = new Set<string>();
  const links: IssuedLinkRecord[] = [];
  for (const item of rows) {
    const record = expectRecord(item, '已签发链接');
    const id = expectSafeId(record['id'], '链接标识');
    const kind = record['kind'];
    if (
      typeof kind !== 'string' ||
      !(ISSUED_LINK_KINDS as readonly string[]).includes(kind)
    ) {
      invalid('链接类型无效');
    }
    const typedKind = kind as IssuedLinkKind;
    const client = record['client'];
    if (
      typeof client !== 'string' ||
      !LINK_CLIENTS.includes(client as LinkClient) ||
      !ALLOWED_CLIENTS[typedKind].includes(client as LinkClient)
    ) {
      invalid('链接客户端无效');
    }
    const token = expectToken(record['token'], '链接令牌');
    const shortIdRaw = record['shortId'];
    if (!isShortId(shortIdRaw) || !SHORT_ID_PATTERN.test(shortIdRaw)) {
      invalid('链接短编号无效');
    }
    const shortId = shortIdRaw;

    let regionLimit: number | null;
    const rawRegionLimit = record['regionLimit'];
    if (typedKind === 'shadowrocket_node') {
      if (rawRegionLimit !== null && rawRegionLimit !== undefined) {
        invalid('单节点链接不能绑定地区上限');
      }
      regionLimit = null;
    } else {
      if (
        typeof rawRegionLimit !== 'number' ||
        !Number.isSafeInteger(rawRegionLimit) ||
        rawRegionLimit <= 0
      ) {
        invalid('链接地区上限无效');
      }
      regionLimit = rawRegionLimit;
    }

    const sourceId = expectNullableSafeId(record['sourceId'], '链接来源标识');
    const nodeKey = expectNullableSafeId(record['nodeKey'], '链接节点标识');
    const configSubscriptionId = expectNullableSafeId(
      record['configSubscriptionId'],
      '链接配置订阅标识',
    );
    if (typedKind === 'shadowrocket_node') {
      if (sourceId === null || nodeKey === null) invalid('单节点链接缺少来源或节点');
      if (configSubscriptionId !== null) invalid('单节点链接不能关联配置订阅');
    } else {
      if (sourceId !== null || nodeKey !== null) invalid('该链接类型不能绑定单个节点');
      if (typedKind === 'config_provider' || typedKind === 'config_subscription') {
        if (configSubscriptionId === null) invalid('配置链接缺少配置订阅');
      } else if (configSubscriptionId !== null) {
        invalid('快捷链接不能关联配置订阅');
      }
    }

    const requestId = expectNullableSafeId(record['requestId'], '链接请求标识');
    let metadata: JsonValue | null;
    if (record['metadata'] === null || record['metadata'] === undefined) {
      metadata = null;
    } else {
      try {
        metadata = assertJsonValue(record['metadata'], '链接元数据');
      } catch {
        invalid('链接元数据无效');
      }
    }
    const createdAt = expectIso(record['createdAt'], '链接创建时间');
    const revokedAt = expectNullableIso(record['revokedAt'], '链接撤销时间');
    let revokedReason: string | null;
    if (record['revokedReason'] === null || record['revokedReason'] === undefined) {
      revokedReason = null;
    } else {
      revokedReason = expectString(record['revokedReason'], '链接撤销原因');
    }

    if (seenIds.has(id) || seenTokens.has(token) || seenShortIds.has(shortId)) {
      invalid('链接标识、令牌或短编号重复');
    }
    seenIds.add(id);
    seenTokens.add(token);
    seenShortIds.add(shortId);
    links.push({
      id,
      kind: typedKind,
      client: client as LinkClient,
      token,
      shortId,
      regionLimit,
      sourceId,
      nodeKey,
      configSubscriptionId,
      requestId,
      metadata,
      createdAt,
      revokedAt,
      revokedReason,
    });
  }
  return links;
}

function parseRevokedTokens(value: unknown): RecoveryRevokedToken[] {
  const rows = expectArray(value, '已撤销令牌列表');
  const seen = new Set<string>();
  const result: RecoveryRevokedToken[] = [];
  for (const item of rows) {
    const record = expectRecord(item, '已撤销令牌');
    const token = expectToken(record['token'], '已撤销令牌');
    const issuedLinkId = expectSafeId(record['issuedLinkId'], '已撤销令牌关联链接标识');
    const revokedAt = expectIso(record['revokedAt'], '已撤销令牌时间');
    if (seen.has(token)) invalid('已撤销令牌重复');
    seen.add(token);
    result.push({ token, issuedLinkId, revokedAt });
  }
  return result;
}

function parseRevocationRecords(value: unknown): RevocationRecord[] {
  const rows = expectArray(value, '撤销记录列表');
  const seenSeq = new Set<number>();
  const seenResource = new Set<string>();
  const result: RevocationRecord[] = [];
  for (const item of rows) {
    const record = expectRecord(item, '撤销记录');
    const seq = record['seq'];
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
      invalid('撤销记录序号无效');
    }
    const resourceType = record['resourceType'];
    if (resourceType !== 'issued_link' && resourceType !== 'config_subscription') {
      invalid('撤销记录资源类型无效');
    }
    const resourceId = expectSafeId(record['resourceId'], '撤销记录资源标识');
    const reason = expectString(record['reason'], '撤销记录原因');
    const revokedAt = expectIso(record['revokedAt'], '撤销记录时间');
    const requestId = expectNullableSafeId(record['requestId'], '撤销记录请求标识');
    const resourceKey = `${resourceType}\u0000${resourceId}`;
    if (seenSeq.has(seq) || seenResource.has(resourceKey)) invalid('撤销记录重复');
    seenSeq.add(seq);
    seenResource.add(resourceKey);
    result.push({ seq, resourceType, resourceId, reason, revokedAt, requestId });
  }
  return result;
}

function parseDeletedConfigs(value: unknown): RecoveryDeletedConfig[] {
  const rows = expectArray(value, '已删除配置列表');
  const seen = new Set<string>();
  const result: RecoveryDeletedConfig[] = [];
  for (const item of rows) {
    const record = expectRecord(item, '已删除配置');
    const id = expectSafeId(record['id'], '已删除配置标识');
    const deletedAt = expectIso(record['deletedAt'], '配置删除时间');
    const deletedReason = expectString(record['deletedReason'], '配置删除原因');
    const deletedRequestId = expectNullableSafeId(record['deletedRequestId'], '配置删除请求标识');
    if (seen.has(id)) invalid('已删除配置重复');
    seen.add(id);
    result.push({ id, deletedAt, deletedReason, deletedRequestId });
  }
  return result;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortPayload(payload: RecoveryTrustedPayload): RecoveryTrustedPayload {
  return {
    credential: payload.credential,
    sessions: [...payload.sessions].sort(
      (a, b) => compareText(a.createdAt, b.createdAt) || compareText(a.id, b.id),
    ),
    issuedLinks: [...payload.issuedLinks].sort(
      (a, b) => compareText(a.createdAt, b.createdAt) || compareText(a.id, b.id),
    ),
    revokedTokens: [...payload.revokedTokens].sort((a, b) => compareText(a.token, b.token)),
    revocationRecords: [...payload.revocationRecords].sort((a, b) => a.seq - b.seq),
    deletedConfigs: [...payload.deletedConfigs].sort((a, b) => compareText(a.id, b.id)),
  };
}

function digestPayload(record: Omit<TrustedStateRecord, 'digest'>): string {
  return createHash('sha256').update(canonicalJson(record), 'utf8').digest('hex');
}

/**
 * 校验外部可信状态记录的格式、完整性与内部一致性。
 * 校验失败统一抛出 RecoveryError('INVALID_TRUSTED_RECORD')，错误消息不回显记录中的敏感值。
 */
export function parseTrustedStateRecord(raw: unknown): TrustedStateRecord {
  const root = expectRecord(raw, '可信状态记录');
  if (root['schemaVersion'] !== TRUSTED_RECORD_SCHEMA_VERSION) {
    invalid('schemaVersion 不受支持');
  }
  if (root['kind'] !== TRUSTED_RECORD_KIND) invalid('记录类型不受支持');
  const instanceId = expectSafeId(root['instanceId'], '实例标识');
  const capturedAt = expectIso(root['capturedAt'], '采集时间');
  const digestRaw = root['digest'];
  if (typeof digestRaw !== 'string' || !SHA256_HEX_PATTERN.test(digestRaw)) {
    invalid('完整性摘要无效');
  }
  if (root['credential'] === null || root['credential'] === undefined) {
    invalid('缺少管理凭据');
  }
  const credential = parseCredential(root['credential']);
  const sessions = parseSessions(root['sessions']);
  const issuedLinks = parseIssuedLinks(root['issuedLinks']);
  const revokedTokens = parseRevokedTokens(root['revokedTokens']);
  const revocationRecords = parseRevocationRecords(root['revocationRecords']);
  const deletedConfigs = parseDeletedConfigs(root['deletedConfigs']);

  const recordForDigest: Omit<TrustedStateRecord, 'digest'> = {
    schemaVersion: TRUSTED_RECORD_SCHEMA_VERSION,
    kind: TRUSTED_RECORD_KIND,
    instanceId,
    capturedAt,
    credential,
    sessions,
    issuedLinks,
    revokedTokens,
    revocationRecords,
    deletedConfigs,
  };
  if (digestPayload(recordForDigest) !== digestRaw) {
    throw new RecoveryError(
      'INVALID_TRUSTED_RECORD',
      '可信状态记录完整性校验失败（记录可能被篡改或损坏）',
    );
  }

  // 内部一致性：撤销令牌、链接撤销状态、撤销记录与配置删除状态必须互相吻合。
  const linkById = new Map(issuedLinks.map((link) => [link.id, link]));
  const revokedTokenMap = new Map(revokedTokens.map((item) => [item.token, item]));
  for (const revoked of revokedTokens) {
    const link = linkById.get(revoked.issuedLinkId);
    if (!link || link.token !== revoked.token || link.revokedAt === null) {
      invalid('撤销令牌与链接记录不一致');
    }
    if (link.revokedAt !== revoked.revokedAt) invalid('撤销时间与链接记录不一致');
  }
  for (const link of issuedLinks) {
    if (link.revokedAt !== null && !revokedTokenMap.has(link.token)) {
      invalid('已撤销链接缺少撤销令牌记录');
    }
  }
  const deletedConfigIds = new Set(deletedConfigs.map((item) => item.id));
  for (const record of revocationRecords) {
    if (record.resourceType === 'issued_link') {
      const link = linkById.get(record.resourceId);
      if (!link || link.revokedAt === null) invalid('链接撤销记录与链接不一致');
    } else if (!deletedConfigIds.has(record.resourceId)) {
      invalid('配置撤销记录缺少对应配置删除状态');
    }
  }
  for (const link of issuedLinks) {
    if (
      link.configSubscriptionId !== null &&
      deletedConfigIds.has(link.configSubscriptionId) &&
      link.revokedAt === null
    ) {
      invalid('已删除配置仍存在有效链接');
    }
  }

  const sorted = sortPayload(recordForDigest);
  return {
    schemaVersion: recordForDigest.schemaVersion,
    kind: recordForDigest.kind,
    instanceId: recordForDigest.instanceId,
    capturedAt: recordForDigest.capturedAt,
    credential: recordForDigest.credential,
    sessions: sorted.sessions,
    issuedLinks: sorted.issuedLinks,
    revokedTokens: sorted.revokedTokens,
    revocationRecords: sorted.revocationRecords,
    deletedConfigs: sorted.deletedConfigs,
    digest: digestRaw,
  };
}

export interface BuildTrustedStateInput {
  instanceId: string;
  capturedAt: string;
  payload: RecoveryTrustedPayload;
}

/** 由当前数据卷的安全状态构造可信状态记录（导出时使用），并执行与解析相同的校验。 */
export function buildTrustedStateRecord(input: BuildTrustedStateInput): TrustedStateRecord {
  const credential = input.payload.credential;
  if (credential === null) {
    throw new RecoveryError('STATE_CONFLICT', '尚未初始化管理密码，无法导出可信状态记录');
  }
  const sorted = sortPayload(input.payload);
  const recordForDigest: Omit<TrustedStateRecord, 'digest'> = {
    schemaVersion: TRUSTED_RECORD_SCHEMA_VERSION,
    kind: TRUSTED_RECORD_KIND,
    instanceId: input.instanceId,
    capturedAt: input.capturedAt,
    credential,
    sessions: sorted.sessions,
    issuedLinks: sorted.issuedLinks,
    revokedTokens: sorted.revokedTokens,
    revocationRecords: sorted.revocationRecords,
    deletedConfigs: sorted.deletedConfigs,
  };
  const digest = digestPayload(recordForDigest);
  return parseTrustedStateRecord({ ...recordForDigest, digest });
}

export function trustedPayloadFromRecord(record: TrustedStateRecord): RecoveryTrustedPayload {
  return {
    credential: record.credential,
    sessions: record.sessions,
    issuedLinks: record.issuedLinks,
    revokedTokens: record.revokedTokens,
    revocationRecords: record.revocationRecords,
    deletedConfigs: record.deletedConfigs,
  };
}

/** 数据卷安全相关状态中的最新变更时间（毫秒），用于核对外部可信记录是否覆盖备份中的数据变更。 */
export function latestSecurityTimestamp(payload: RecoveryTrustedPayload): number {
  let latest = 0;
  const bump = (value: string | null): void => {
    if (value === null) return;
    const ms = Date.parse(value);
    if (!Number.isNaN(ms) && ms > latest) latest = ms;
  };
  if (payload.credential !== null) bump(payload.credential.updatedAt);
  for (const session of payload.sessions) {
    bump(session.createdAt);
    bump(session.revokedAt);
  }
  for (const link of payload.issuedLinks) {
    bump(link.createdAt);
    bump(link.revokedAt);
  }
  for (const token of payload.revokedTokens) bump(token.revokedAt);
  for (const record of payload.revocationRecords) bump(record.revokedAt);
  for (const config of payload.deletedConfigs) bump(config.deletedAt);
  return latest;
}

export function serializeTrustedRecord(record: TrustedStateRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}
