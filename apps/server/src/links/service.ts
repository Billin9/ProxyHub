import { createHash } from 'node:crypto';
import {
  isRequestId,
  isValidRegionLimit,
  type NodeKey,
  type RegionLimit,
  type RequestId,
  type ShortId,
  type SourceId,
} from '@proxyhub/contracts';
import { canonicalJson } from '../nodes/identity.ts';
import {
  buildShadowrocketSingleNodeExport,
  type ShadowrocketSingleNodeExport,
} from '../nodes/index.ts';
import {
  ISSUED_LINK_KINDS,
  StorageError,
  type ClientKind,
  type ConfigSubscriptionRecord,
  type IssuedLinkKind,
  type IssuedLinkRecord,
  type JsonValue,
  type LinkClient,
  type ProxyHubStorage,
} from '../storage/index.ts';
import {
  SENSITIVE_RESPONSE_HEADERS,
  buildSubscriptionUrl,
  normalizeTrustedBaseUrl,
} from './base-url.ts';
import { LinkError, rethrowAsLinkError } from './errors.ts';
import {
  defaultConfigRenderer,
  rawNodeToCandidate,
  renderClashProviderContent,
  renderQxServerRemoteContent,
  renderShadowrocketSubscriptionContent,
  type RenderNodeEntry,
} from './rendering.ts';
import {
  buildDistributionView,
  nodeIdentityKey,
  suspensionBlocksLink,
  type DistributionView,
  type SnapshotNode,
} from './snapshot.ts';
import {
  DEFAULT_LINK_ID_GENERATORS,
  allocateShortId,
  assertGeneratedLinkToken,
  isUsableLinkToken,
  type LinkIdGenerators,
} from './tokens.ts';
import type {
  ConfigLinksResult,
  ConfigRenderer,
  CreateConfigLinksInput,
  IdempotencyKey,
  LinkServiceOptions,
  LinkView,
  LinkViewStatus,
  ListLinksOptions,
  QuickLinkInput,
  QuickLinkResult,
  RevokeLinkInput,
  RevokeLinkResult,
  ShadowrocketLinkInput,
  ShadowrocketLinkResult,
  SubscriptionAccessResult,
  SubscriptionDenied,
  SubscriptionDeniedReason,
  SubscriptionPayload,
} from './types.ts';

const LINK_CLIENTS: readonly LinkClient[] = ['clash', 'qx', 'shadowrocket'];
const MAX_ID_ATTEMPTS = 64;

export const DEFAULT_IDEMPOTENCY_KEYS = {
  quickLink: { method: 'POST', path: '/api/links/quick' },
  shadowrocketLink: { method: 'POST', path: '/api/links/shadowrocket' },
  configSubscription: { method: 'POST', path: '/api/config-subscriptions' },
} as const;

function assertIdentifier(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 200 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value) ||
    value.includes('..')
  ) {
    throw new LinkError('INVALID_REQUEST', `${label}无效`);
  }
  return value;
}

function normalizeConfigName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new LinkError('INVALID_REQUEST', '订阅名称不能为空');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new LinkError('INVALID_REQUEST', '订阅名称不能为空');
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new LinkError('INVALID_REQUEST', '订阅名称包含无效字符');
  }
  return trimmed;
}

function normalizeRequestId(requestId: RequestId | null | undefined): RequestId | null {
  if (requestId === undefined || requestId === null) return null;
  if (!isRequestId(requestId)) {
    throw new LinkError('INVALID_REQUEST', '请求标识无效：需为 UUID');
  }
  return requestId;
}

function normalizeIdempotencyKey(
  key: IdempotencyKey | undefined,
  fallback: IdempotencyKey,
): IdempotencyKey {
  const candidate = key ?? fallback;
  if (
    typeof candidate.method !== 'string' ||
    candidate.method.trim().length === 0 ||
    /[\u0000-\u001f\u007f]/.test(candidate.method) ||
    typeof candidate.path !== 'string' ||
    candidate.path.trim().length === 0 ||
    /[\u0000-\u001f\u007f]/.test(candidate.path)
  ) {
    throw new LinkError('INVALID_REQUEST', '幂等操作标识无效');
  }
  return { method: candidate.method.trim(), path: candidate.path.trim() };
}

function stableHash(value: unknown): string {
  let canonical: string;
  try {
    canonical = canonicalJson(value);
  } catch {
    throw new LinkError('INVALID_REQUEST', '请求内容无法序列化');
  }
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function normalizeIdempotencyHash(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    /[\s\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new LinkError('INVALID_REQUEST', '幂等请求摘要无效');
  }
  return value;
}

function responseField(response: JsonValue, field: string): unknown {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    return undefined;
  }
  return (response as { [key: string]: JsonValue })[field];
}

function responseString(response: JsonValue, field: string): string {
  const value = responseField(response, field);
  if (typeof value !== 'string' || value.length === 0) {
    throw new LinkError('STATE_CONFLICT', '幂等记录内容损坏');
  }
  return value;
}

function responseBoolean(response: JsonValue, field: string): boolean {
  const value = responseField(response, field);
  return value === true;
}

function metadataNodeName(metadata: JsonValue | null): string | null {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const value = (metadata as { [key: string]: JsonValue })['nodeName'];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function quickKindForClient(client: ClientKind): IssuedLinkKind {
  return client === 'clash' ? 'quick_provider' : 'quick_server_remote';
}

function assertRegionLimitValue(value: unknown, label = '每地区上限'): RegionLimit {
  if (!isValidRegionLimit(value)) {
    throw new LinkError('INVALID_LIMIT', `${label}必须为正整数且可被安全表示`);
  }
  return value;
}

function usedShortIds(tx: ProxyHubStorage): Set<ShortId> {
  const used = new Set<ShortId>();
  for (const link of tx.links.listIssuedLinks({ includeRevoked: true })) used.add(link.shortId);
  for (const config of tx.configs.listConfigSubscriptions({ includeDeleted: true })) {
    used.add(config.shortId);
  }
  return used;
}

function usedIdentifiers(tx: ProxyHubStorage): Set<string> {
  const used = new Set<string>();
  for (const link of tx.links.listIssuedLinks({ includeRevoked: true })) used.add(link.id);
  for (const config of tx.configs.listConfigSubscriptions({ includeDeleted: true })) {
    used.add(config.id);
  }
  return used;
}

function usedTokens(tx: ProxyHubStorage): Set<string> {
  const used = new Set<string>();
  for (const link of tx.links.listIssuedLinks({ includeRevoked: true })) used.add(link.token);
  return used;
}

export class LinkService {
  private readonly storage: ProxyHubStorage;
  private readonly baseUrl: string | null;
  private readonly ids: LinkIdGenerators;
  private readonly configRenderer: ConfigRenderer | null;
  private readonly now: () => string;

  constructor(storage: ProxyHubStorage, options: LinkServiceOptions = {}) {
    this.storage = storage;
    this.baseUrl =
      options.baseUrl === undefined || options.baseUrl === null
        ? null
        : normalizeTrustedBaseUrl(options.baseUrl);
    this.ids = {
      token: options.ids?.token ?? DEFAULT_LINK_ID_GENERATORS.token,
      shortId: options.ids?.shortId ?? DEFAULT_LINK_ID_GENERATORS.shortId,
      id: options.ids?.id ?? DEFAULT_LINK_ID_GENERATORS.id,
    };
    this.configRenderer = options.configRenderer ?? null;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 配置了可信 HTTPS 基址时返回规范化基址，否则返回 null（用于只读查询）。 */
  get trustedBaseUrl(): string | null {
    return this.baseUrl;
  }

  private requireBaseUrl(): string {
    if (this.baseUrl === null) {
      throw new LinkError(
        'BASE_URL_REQUIRED',
        '尚未配置可信 HTTPS 基址（PROXYHUB_PUBLIC_BASE_URL），无法生成链接地址',
        { status: 503 },
      );
    }
    return this.baseUrl;
  }

  private newLinkIdentity(
    tx: ProxyHubStorage,
    shortIds: Set<ShortId>,
    identifiers: Set<string>,
    tokens: Set<string>,
  ): { id: string; token: string; shortId: ShortId } {
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
      const candidateId = this.ids.id();
      const id = assertIdentifier(candidateId, '链接标识');
      const token = assertGeneratedLinkToken(this.ids.token);
      if (identifiers.has(id) || tokens.has(token)) continue;
      if (tx.links.isTokenRevoked(token)) continue;
      const shortId = allocateShortId(this.ids.shortId, (candidate) => shortIds.has(candidate));
      identifiers.add(id);
      tokens.add(token);
      shortIds.add(shortId);
      return { id, token, shortId };
    }
    throw new LinkError('ALREADY_EXISTS', '无法生成唯一链接标识，请重试');
  }

  private lookupIdempotency(
    tx: ProxyHubStorage,
    key: IdempotencyKey,
    requestId: RequestId,
    hash: string,
  ) {
    const existing = tx.idempotency.getIdempotencyRecord({
      requestId,
      method: key.method,
      path: key.path,
    });
    if (existing === null) return null;
    if (existing.requestHash !== hash) {
      throw new LinkError('REQUEST_ID_CONFLICT', '请求标识冲突：相同请求标识对应不同请求内容');
    }
    return existing;
  }

  private saveIdempotency(
    tx: ProxyHubStorage,
    key: IdempotencyKey,
    requestId: RequestId,
    hash: string,
    response: JsonValue,
    resourceType: string,
    resourceId: string,
    responseStatus: number,
    createdAt: string,
  ): void {
    tx.idempotency.saveIdempotencyRecord({
      requestId,
      method: key.method,
      path: key.path,
      requestHash: hash,
      responseStatus,
      response,
      resourceType,
      resourceId,
      createdAt,
    });
  }

  private findActiveQuickLink(
    tx: ProxyHubStorage,
    kind: IssuedLinkKind,
    client: ClientKind,
    regionLimit: RegionLimit,
  ): IssuedLinkRecord | null {
    const links = tx.links.listIssuedLinks({ kind });
    for (const link of links) {
      if (link.client !== client) continue;
      if (link.regionLimit !== regionLimit) continue;
      if (link.revokedAt !== null) continue;
      if (tx.links.isTokenRevoked(link.token)) continue;
      return link;
    }
    return null;
  }

  private findActiveShadowrocketLink(
    tx: ProxyHubStorage,
    sourceId: SourceId,
    nodeKey: NodeKey,
  ): IssuedLinkRecord | null {
    const links = tx.links.listIssuedLinks({ kind: 'shadowrocket_node', sourceId });
    for (const link of links) {
      if (link.nodeKey !== nodeKey) continue;
      if (link.revokedAt !== null) continue;
      if (tx.links.isTokenRevoked(link.token)) continue;
      return link;
    }
    return null;
  }

  /**
   * 签发或复用快捷节点订阅地址（Clash Provider / QX Server Remote）。
   * 相同客户端与地区上限复用仍有效的地址；切换上限不影响旧地址，改回时再次得到最初地址。
   */
  issueQuickLink(input: QuickLinkInput): QuickLinkResult {
    if (input.client !== 'clash' && input.client !== 'qx') {
      throw new LinkError('INVALID_REQUEST', '快捷链接客户端必须为 Clash 或 QX');
    }
    const regionLimit = assertRegionLimitValue(input.regionLimit);
    const requestId = normalizeRequestId(input.requestId);
    const idempotencyKey = normalizeIdempotencyKey(
      input.idempotency,
      DEFAULT_IDEMPOTENCY_KEYS.quickLink,
    );
    const baseUrl = this.requireBaseUrl();
    const createdAt = input.createdAt ?? this.now();
    const client = input.client;
    const kind = quickKindForClient(client);
    const hash = stableHash({ operation: 'issue_quick_link', client, regionLimit });

    try {
      return this.storage.transaction((tx) => {
        if (requestId !== null) {
          const existing = this.lookupIdempotency(tx, idempotencyKey, requestId, hash);
          if (existing !== null) {
            const linkId = responseString(existing.response, 'linkId');
            const link = tx.links.getIssuedLink(linkId);
            if (link === null || link.kind !== kind) {
              throw new LinkError('STATE_CONFLICT', '幂等记录关联的链接缺失');
            }
            return {
              link,
              url: buildSubscriptionUrl(baseUrl, kind, link.token),
              reused: responseBoolean(existing.response, 'reused'),
              replayed: true,
            };
          }
        }

        const active = this.findActiveQuickLink(tx, kind, client, regionLimit);
        let link: IssuedLinkRecord;
        let reused: boolean;
        if (active !== null) {
          link = active;
          reused = true;
        } else {
          const shortIds = usedShortIds(tx);
          const identifiers = usedIdentifiers(tx);
          const tokens = usedTokens(tx);
          const identity = this.newLinkIdentity(tx, shortIds, identifiers, tokens);
          link = tx.links.issueIssuedLink({
            id: identity.id,
            kind,
            client,
            token: identity.token,
            shortId: identity.shortId,
            regionLimit,
            metadata: null,
            createdAt,
          });
          reused = false;
        }

        if (requestId !== null) {
          this.saveIdempotency(
            tx,
            idempotencyKey,
            requestId,
            hash,
            { linkId: link.id, reused },
            'issued_link',
            link.id,
            201,
            createdAt,
          );
        }
        return {
          link,
          url: buildSubscriptionUrl(baseUrl, kind, link.token),
          reused,
          replayed: false,
        };
      });
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  /** 读取单个已签发链接的当前视图（含资格与短编号），不存在时返回 null。 */
  getLink(linkId: string): LinkView | null {
    const id = assertIdentifier(linkId, '链接标识');
    try {
      return this.storage.read((tx) => {
        const link = tx.links.getIssuedLink(id);
        if (link === null) return null;
        const view = buildDistributionView(tx);
        const tokenRevoked =
          link.revokedAt !== null ? false : tx.links.isTokenRevoked(link.token);
        return this.buildLinkView(view, link, tokenRevoked);
      });
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  /** 当前节点可用的 Shadowrocket 导出信息；不复用链接状态，仅按当前排名与清单核对。 */
  private shadowrocketExportFor(
    tx: ProxyHubStorage,
    sourceId: SourceId,
    nodeKey: NodeKey,
  ): { qrAvailable: boolean; qrPayload: string | null; qrUnavailableReason: string | null } {
    const unavailable = (reason: string) => ({
      qrAvailable: false,
      qrPayload: null,
      qrUnavailableReason: reason,
    });
    const view = buildDistributionView(tx);
    const source = view.sourceById.get(sourceId);
    if (source === undefined || !source.enabled) return unavailable('订阅源不可用，节点当前不可分发');
    const entry = view.nodeByKey.get(nodeIdentityKey(sourceId, nodeKey));
    if (entry === undefined) return unavailable('节点当前不具有发布资格');
    const raw = view.findRawNode(sourceId, nodeKey);
    if (raw === null) return unavailable('节点不在当前来源清单中');
    try {
      const exported = buildShadowrocketSingleNodeExport(rawNodeToCandidate(sourceId, raw), {
        displayName: entry.published.name,
      });
      return exported.enabled
        ? { qrAvailable: true, qrPayload: exported.qrPayload, qrUnavailableReason: null }
        : unavailable(exported.disabledReason.message);
    } catch {
      return unavailable('节点无法转换为 Shadowrocket 单节点订阅');
    }
  }

  /**
   * 签发或复用 Shadowrocket 单节点订阅地址：
   * 绑定来源 ID 与节点稳定标识（连接参数摘要）；节点当前必须有发布资格且可导出到 Shadowrocket。
   * 同时返回当前节点的二维码导入数据（节点分享链接；设备保存副本后无法远程撤回）。
   */
  issueShadowrocketLink(input: ShadowrocketLinkInput): ShadowrocketLinkResult {
    const sourceId = assertIdentifier(input.sourceId, '来源标识');
    const nodeKey = assertIdentifier(input.nodeKey, '节点标识');
    const requestId = normalizeRequestId(input.requestId);
    const idempotencyKey = normalizeIdempotencyKey(
      input.idempotency,
      DEFAULT_IDEMPOTENCY_KEYS.shadowrocketLink,
    );
    const baseUrl = this.requireBaseUrl();
    const createdAt = input.createdAt ?? this.now();
    const hash = stableHash({ operation: 'issue_shadowrocket_link', sourceId, nodeKey });

    try {
      return this.storage.transaction((tx) => {
        if (requestId !== null) {
          const existing = this.lookupIdempotency(tx, idempotencyKey, requestId, hash);
          if (existing !== null) {
            const linkId = responseString(existing.response, 'linkId');
            const link = tx.links.getIssuedLink(linkId);
            if (link === null || link.kind !== 'shadowrocket_node') {
              throw new LinkError('STATE_CONFLICT', '幂等记录关联的链接缺失');
            }
            const revoked = link.revokedAt !== null || tx.links.isTokenRevoked(link.token);
            return {
              link,
              url: buildSubscriptionUrl(baseUrl, 'shadowrocket_node', link.token),
              reused: responseBoolean(existing.response, 'reused'),
              replayed: true,
              ...(revoked
                ? {
                    qrAvailable: false,
                    qrPayload: null,
                    qrUnavailableReason: '链接已撤销，请重新生成',
                  }
                : this.shadowrocketExportFor(tx, sourceId, nodeKey)),
            };
          }
        }

        const view = buildDistributionView(tx);
        const source = view.sourceById.get(sourceId);
        if (source === undefined) {
          throw new LinkError('NOT_FOUND', '订阅源不存在');
        }
        if (!source.enabled) {
          throw new LinkError('NODE_NOT_ELIGIBLE', '订阅源已停用，节点当前不可分发');
        }
        const entry = view.nodeByKey.get(nodeIdentityKey(sourceId, nodeKey));
        if (entry === undefined) {
          throw new LinkError('NODE_NOT_ELIGIBLE', '节点当前不具有发布资格，不能生成单节点链接');
        }
        const raw = view.findRawNode(sourceId, nodeKey);
        if (raw === null) {
          throw new LinkError('NODE_NOT_ELIGIBLE', '节点不在当前来源清单中');
        }
        let exported: ShadowrocketSingleNodeExport;
        try {
          exported = buildShadowrocketSingleNodeExport(rawNodeToCandidate(sourceId, raw), {
            displayName: entry.published.name,
          });
        } catch {
          throw new LinkError('SHADOWROCKET_UNSUPPORTED', '节点无法转换为 Shadowrocket 单节点订阅');
        }
        if (!exported.enabled) {
          throw new LinkError('SHADOWROCKET_UNSUPPORTED', exported.disabledReason.message, {
            details: { disabledReason: exported.disabledReason },
          });
        }

        const active = this.findActiveShadowrocketLink(tx, sourceId, nodeKey);
        let link: IssuedLinkRecord;
        let reused: boolean;
        if (active !== null) {
          link = active;
          reused = true;
        } else {
          const shortIds = usedShortIds(tx);
          const identifiers = usedIdentifiers(tx);
          const tokens = usedTokens(tx);
          const identity = this.newLinkIdentity(tx, shortIds, identifiers, tokens);
          link = tx.links.issueIssuedLink({
            id: identity.id,
            kind: 'shadowrocket_node',
            client: 'shadowrocket',
            token: identity.token,
            shortId: identity.shortId,
            sourceId,
            nodeKey,
            metadata: { nodeName: entry.published.name },
            createdAt,
          });
          reused = false;
        }

        if (requestId !== null) {
          this.saveIdempotency(
            tx,
            idempotencyKey,
            requestId,
            hash,
            { linkId: link.id, reused },
            'issued_link',
            link.id,
            201,
            createdAt,
          );
        }
        return {
          link,
          url: buildSubscriptionUrl(baseUrl, 'shadowrocket_node', link.token),
          reused,
          replayed: false,
          qrAvailable: true,
          qrPayload: exported.qrPayload,
          qrUnavailableReason: null,
        };
      });
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  /**
   * 在单个事务内创建命名配置订阅及其两枚独立令牌（完整配置 + 专属节点订阅）。
   * 相同请求标识与相同请求内容重试返回首次记录；撤销/删除后迟到重试不会重建。
   */
  createConfigSubscriptionWithLinks(input: CreateConfigLinksInput): ConfigLinksResult {
    const explicitId = input.id === undefined ? undefined : assertIdentifier(input.id, '配置订阅标识');
    const name = normalizeConfigName(input.name);
    if (input.client !== 'clash' && input.client !== 'qx') {
      throw new LinkError('INVALID_REQUEST', '配置客户端必须为 Clash 或 QX');
    }
    const client = input.client;
    const templateVersionId = assertIdentifier(input.templateVersionId, '模板版本标识');
    const replacements = input.replacements;
    try {
      canonicalJson(replacements);
    } catch {
      throw new LinkError('INVALID_REQUEST', '替换项必须为可序列化的 JSON 值');
    }
    const regionLimit = assertRegionLimitValue(input.regionLimit);
    const requestId = normalizeRequestId(input.requestId);
    const idempotencyKey = normalizeIdempotencyKey(
      input.idempotency,
      DEFAULT_IDEMPOTENCY_KEYS.configSubscription,
    );
    const baseUrl = this.requireBaseUrl();
    const createdAt = input.createdAt ?? this.now();
    const hash =
      input.idempotencyHash === undefined
        ? stableHash({
            operation: 'create_config_subscription',
            ...(explicitId === undefined ? {} : { id: explicitId }),
            name,
            client,
            templateVersionId,
            replacements,
            regionLimit,
          })
        : normalizeIdempotencyHash(input.idempotencyHash);

    try {
      return this.storage.transaction((tx) => {
        if (requestId !== null) {
          const existing = this.lookupIdempotency(tx, idempotencyKey, requestId, hash);
          if (existing !== null) {
            const configId = responseString(existing.response, 'configId');
            const subscriptionLinkId = responseString(existing.response, 'subscriptionLinkId');
            const providerLinkId = responseString(existing.response, 'providerLinkId');
            const config = tx.configs.getConfigSubscription(configId);
            const subscriptionLink = tx.links.getIssuedLink(subscriptionLinkId);
            const providerLink = tx.links.getIssuedLink(providerLinkId);
            if (config === null || subscriptionLink === null || providerLink === null) {
              throw new LinkError('STATE_CONFLICT', '幂等记录关联的配置或链接缺失');
            }
            return this.buildConfigLinksResult(
              config,
              subscriptionLink,
              providerLink,
              baseUrl,
              true,
            );
          }
        }

        const template = tx.templates.getTemplateVersion(templateVersionId);
        if (template === null) {
          throw new LinkError('NOT_FOUND', '模板版本不存在');
        }
        if (template.client !== client) {
          throw new LinkError('INVALID_REQUEST', '模板客户端与配置客户端不匹配');
        }
        if (
          explicitId !== undefined &&
          (tx.configs.getConfigSubscription(explicitId) !== null ||
            usedIdentifiers(tx).has(explicitId))
        ) {
          throw new LinkError('ALREADY_EXISTS', '配置订阅标识已存在');
        }

        const shortIds = usedShortIds(tx);
        const identifiers = usedIdentifiers(tx);
        const tokens = usedTokens(tx);

        let configId: string;
        if (explicitId !== undefined) {
          configId = explicitId;
          identifiers.add(configId);
        } else {
          configId = this.allocateIdentifier(identifiers);
        }
        const configShortId = allocateShortId(this.ids.shortId, (candidate) =>
          shortIds.has(candidate),
        );
        shortIds.add(configShortId);

        const config = tx.configs.createConfigSubscription({
          id: configId,
          name,
          client,
          templateVersionId,
          replacements,
          regionLimit,
          shortId: configShortId,
          requestId,
          createdAt,
        });

        const subscriptionIdentity = this.newLinkIdentity(tx, shortIds, identifiers, tokens);
        const subscriptionLink = tx.links.issueIssuedLink({
          id: subscriptionIdentity.id,
          kind: 'config_subscription',
          client,
          token: subscriptionIdentity.token,
          shortId: subscriptionIdentity.shortId,
          regionLimit,
          configSubscriptionId: config.id,
          metadata: null,
          createdAt,
        });
        const providerIdentity = this.newLinkIdentity(tx, shortIds, identifiers, tokens);
        const providerLink = tx.links.issueIssuedLink({
          id: providerIdentity.id,
          kind: 'config_provider',
          client,
          token: providerIdentity.token,
          shortId: providerIdentity.shortId,
          regionLimit,
          configSubscriptionId: config.id,
          metadata: null,
          createdAt,
        });

        if (requestId !== null) {
          this.saveIdempotency(
            tx,
            idempotencyKey,
            requestId,
            hash,
            {
              configId: config.id,
              subscriptionLinkId: subscriptionLink.id,
              providerLinkId: providerLink.id,
            },
            'config_subscription',
            config.id,
            201,
            createdAt,
          );
        }

        return this.buildConfigLinksResult(
          config,
          subscriptionLink,
          providerLink,
          baseUrl,
          false,
        );
      });
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  private allocateIdentifier(used: Set<string>): string {
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
      const candidate = assertIdentifier(this.ids.id(), '配置订阅标识');
      if (!used.has(candidate)) {
        used.add(candidate);
        return candidate;
      }
    }
    throw new LinkError('ALREADY_EXISTS', '无法生成唯一配置标识，请重试');
  }

  private buildConfigLinksResult(
    config: ConfigSubscriptionRecord,
    subscriptionLink: IssuedLinkRecord,
    providerLink: IssuedLinkRecord,
    baseUrl: string,
    replayed: boolean,
  ): ConfigLinksResult {
    return {
      config,
      subscriptionLink,
      providerLink,
      subscriptionUrl: buildSubscriptionUrl(baseUrl, 'config_subscription', subscriptionLink.token),
      providerUrl: buildSubscriptionUrl(baseUrl, 'config_provider', providerLink.token),
      replayed,
    };
  }

  /** 撤销单个已签发链接；仅影响选定对象及其明确关联项（完整配置链接联动专属节点链接）。 */
  revokeLink(input: RevokeLinkInput): RevokeLinkResult {
    const linkId = assertIdentifier(input.linkId, '链接标识');
    const reason = input.reason ?? 'user_revoked';
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      throw new LinkError('INVALID_REQUEST', '撤销原因不能为空');
    }
    const requestId = normalizeRequestId(input.requestId);
    try {
      return this.storage.links.revokeIssuedLink({
        id: linkId,
        revokedAt: input.revokedAt,
        reason,
        requestId,
      });
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  private buildLinkView(
    view: DistributionView,
    link: IssuedLinkRecord,
    tokenRevoked: boolean,
  ): LinkView {
    const isConfigKind =
      link.kind === 'config_subscription' || link.kind === 'config_provider';
    const config =
      isConfigKind && link.configSubscriptionId !== null
        ? (view.configById.get(link.configSubscriptionId) ?? null)
        : null;
    const sourceRecord =
      link.kind === 'shadowrocket_node' && link.sourceId !== null
        ? (view.sourceById.get(link.sourceId) ?? null)
        : null;
    const entry: SnapshotNode | null =
      link.kind === 'shadowrocket_node' && link.sourceId !== null && link.nodeKey !== null
        ? (view.nodeByKey.get(nodeIdentityKey(link.sourceId, link.nodeKey)) ?? null)
        : null;

    let status: LinkViewStatus;
    if (link.revokedAt !== null || tokenRevoked) {
      status = 'revoked';
    } else if (isConfigKind && (config === null || config.deletedAt !== null)) {
      status = 'config_deleted';
    } else if (suspensionBlocksLink(view, link)) {
      status = 'suspended';
    } else if (link.kind === 'shadowrocket_node') {
      if (sourceRecord === null || !sourceRecord.enabled) {
        status = 'source_unavailable';
      } else if (
        entry === null ||
        link.sourceId === null ||
        link.nodeKey === null ||
        view.findRawNode(link.sourceId, link.nodeKey) === null
      ) {
        status = 'node_ineligible';
      } else {
        status = 'valid';
      }
    } else {
      status = 'valid';
    }

    let url: string | null = null;
    if (this.baseUrl !== null) {
      try {
        url = buildSubscriptionUrl(this.baseUrl, link.kind, link.token);
      } catch {
        url = null;
      }
    }

    return {
      link,
      url,
      valid: status === 'valid',
      status,
      configSubscription: config,
      source:
        sourceRecord === null
          ? null
          : { id: sourceRecord.id, name: sourceRecord.name, enabled: sourceRecord.enabled },
      node:
        entry === null
          ? null
          : {
              sourceId: entry.published.node.sourceId,
              nodeKey: entry.published.node.nodeKey,
              name: entry.published.name,
              egressIp: entry.published.egressIp,
              regionCode: entry.published.regionCode,
              latencyMs: entry.published.latencyMs,
              rank: entry.rank,
              origin: entry.published.origin,
              confirmedAt: entry.published.confirmedAt,
            },
      nodeName: entry?.published.name ?? metadataNodeName(link.metadata),
    };
  }

  /**
   * 批量查询已签发链接及其当前有效状态（单次读事务、批量加载来源与配置与活动批次）。
   * 资格判定基于完整排名，不受首页显示数量与上限影响。
   */
  listLinks(options: ListLinksOptions = {}): LinkView[] {
    if (
      options.kind !== undefined &&
      !(ISSUED_LINK_KINDS as readonly string[]).includes(options.kind)
    ) {
      throw new LinkError('INVALID_REQUEST', '链接类型无效');
    }
    if (options.client !== undefined && !LINK_CLIENTS.includes(options.client)) {
      throw new LinkError('INVALID_REQUEST', '链接客户端无效');
    }
    const clientFilter = options.client;
    try {
      return this.storage.read((tx) => {
        const view = buildDistributionView(tx);
        const links = tx.links.listIssuedLinks({
          includeRevoked: options.includeRevoked === true,
          kind: options.kind,
          configSubscriptionId: options.configSubscriptionId,
          sourceId: options.sourceId,
        });
        const result: LinkView[] = [];
        for (const link of links) {
          if (clientFilter !== undefined && link.client !== clientFilter) continue;
          const tokenRevoked =
            link.revokedAt !== null ? false : tx.links.isTokenRevoked(link.token);
          result.push(this.buildLinkView(view, link, tokenRevoked));
        }
        return result;
      });
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  /** 「管理链接」使用的有效记录列表：仅返回未撤销、当前仍有资格且未被暂停分发的记录。 */
  listValidLinks(options: ListLinksOptions = {}): LinkView[] {
    return this.listLinks({ ...options, includeRevoked: false }).filter((item) => item.valid);
  }

  private denied(
    status: 404 | 503,
    code: SubscriptionDenied['code'],
    reason: SubscriptionDeniedReason,
    message: string,
  ): SubscriptionDenied {
    return {
      ok: false,
      status,
      code,
      message,
      reason,
      headers: SENSITIVE_RESPONSE_HEADERS,
    };
  }

  private renderNodeListPayload(
    view: DistributionView,
    kind: IssuedLinkKind,
    link: IssuedLinkRecord,
    config: ConfigSubscriptionRecord | null,
    client: ClientKind,
  ): SubscriptionPayload | SubscriptionDenied {
    const limit =
      link.regionLimit !== null
        ? link.regionLimit
        : config !== null
          ? config.regionLimit
          : null;
    if (limit === null || !isValidRegionLimit(limit)) {
      return this.denied(404, 'NOT_FOUND', 'revoked', '订阅地址无效或已失效');
    }

    const entries: RenderNodeEntry[] = [];
    const regions = view.activeBatch?.regions ?? [];
    for (const region of regions) {
      let selected = 0;
      for (const published of region.nodes) {
        if (selected >= limit) break;
        const key = nodeIdentityKey(published.node.sourceId, published.node.nodeKey);
        const entry = view.nodeByKey.get(key);
        if (entry === undefined) continue;
        if (entry.published.regionCode !== region.regionCode) continue;
        const raw = view.findRawNode(published.node.sourceId, published.node.nodeKey);
        if (raw === null) continue;
        entries.push({
          sourceId: published.node.sourceId,
          raw,
          displayName: entry.published.name,
        });
        selected += 1;
      }
    }

    const body =
      client === 'clash'
        ? renderClashProviderContent(entries)
        : renderQxServerRemoteContent(entries);
    return {
      ok: true,
      kind,
      link,
      configSubscription: config,
      contentType: client === 'clash' ? 'text/yaml; charset=utf-8' : 'text/plain; charset=utf-8',
      body,
      headers: SENSITIVE_RESPONSE_HEADERS,
    };
  }

  /**
   * 校验订阅令牌并产出对应资源内容：
   * - 令牌与路由类型必须匹配（跨资源读取与未知令牌统一返回 404，不区分是否存在）；
   * - 撤销、配置删除、来源停用/缺失、节点失去资格立即停止分发；
   * - 服务端按令牌绑定的客户端、资源与地区上限取值，忽略请求中任何查询参数。
   */
  openSubscription(expectedKind: IssuedLinkKind, token: string): SubscriptionAccessResult {
    if (!(ISSUED_LINK_KINDS as readonly string[]).includes(expectedKind)) {
      return this.denied(404, 'NOT_FOUND', 'kind_mismatch', '订阅地址无效或已失效');
    }
    if (!isUsableLinkToken(token)) {
      return this.denied(404, 'NOT_FOUND', 'invalid_token', '订阅地址无效或已失效');
    }

    return this.storage.read((tx) => {
      const link = tx.links.getIssuedLinkByToken(token);
      if (link === null) {
        return this.denied(404, 'NOT_FOUND', 'unknown_token', '订阅地址无效或已失效');
      }
      if (link.kind !== expectedKind) {
        return this.denied(404, 'NOT_FOUND', 'kind_mismatch', '订阅地址无效或已失效');
      }
      if (link.revokedAt !== null || tx.links.isTokenRevoked(token)) {
        return this.denied(404, 'NOT_FOUND', 'revoked', '订阅地址无效或已失效');
      }

      let config: ConfigSubscriptionRecord | null = null;
      if (expectedKind === 'config_subscription' || expectedKind === 'config_provider') {
        if (link.configSubscriptionId === null) {
          return this.denied(404, 'NOT_FOUND', 'config_deleted', '订阅地址无效或已失效');
        }
        config = tx.configs.getConfigSubscription(link.configSubscriptionId);
        if (config === null || config.deletedAt !== null) {
          return this.denied(404, 'NOT_FOUND', 'config_deleted', '订阅地址无效或已失效');
        }
      }
      const expectedClient =
        expectedKind === 'quick_provider'
          ? 'clash'
          : expectedKind === 'quick_server_remote'
            ? 'qx'
            : expectedKind === 'shadowrocket_node'
              ? 'shadowrocket'
              : (config?.client ?? 'clash');
      if (link.client !== expectedClient) {
        return this.denied(404, 'NOT_FOUND', 'kind_mismatch', '订阅地址无效或已失效');
      }

      const view = buildDistributionView(tx);
      if (suspensionBlocksLink(view, link)) {
        return this.denied(
          503,
          'DISTRIBUTION_SUSPENDED',
          'suspended',
          '分发已暂停，请稍后重试',
        );
      }

      if (expectedKind === 'quick_provider') {
        return this.renderNodeListPayload(view, expectedKind, link, null, 'clash');
      }
      if (expectedKind === 'quick_server_remote') {
        return this.renderNodeListPayload(view, expectedKind, link, null, 'qx');
      }
      if (expectedKind === 'config_provider') {
        if (config === null) {
          return this.denied(404, 'NOT_FOUND', 'config_deleted', '订阅地址无效或已失效');
        }
        return this.renderNodeListPayload(view, expectedKind, link, config, config.client);
      }
      if (expectedKind === 'shadowrocket_node') {
        const source =
          link.sourceId !== null ? (view.sourceById.get(link.sourceId) ?? null) : null;
        if (source === null || !source.enabled) {
          return this.denied(404, 'NOT_FOUND', 'source_unavailable', '订阅地址无效或已失效');
        }
        if (link.nodeKey === null) {
          return this.denied(404, 'NOT_FOUND', 'node_ineligible', '订阅地址无效或已失效');
        }
        const entry = view.nodeByKey.get(nodeIdentityKey(source.id, link.nodeKey));
        if (entry === undefined) {
          return this.denied(404, 'NOT_FOUND', 'node_ineligible', '订阅地址无效或已失效');
        }
        const raw = view.findRawNode(source.id, link.nodeKey);
        if (raw === null) {
          return this.denied(404, 'NOT_FOUND', 'node_ineligible', '订阅地址无效或已失效');
        }
        const body = renderShadowrocketSubscriptionContent({
          sourceId: source.id,
          raw,
          displayName: entry.published.name,
        });
        if (body === null) {
          return this.denied(404, 'NOT_FOUND', 'shadowrocket_unsupported', '订阅地址无效或已失效');
        }
        return {
          ok: true,
          kind: expectedKind,
          link,
          configSubscription: null,
          contentType: 'text/plain; charset=utf-8',
          body,
          headers: SENSITIVE_RESPONSE_HEADERS,
        };
      }

      // config_subscription：完整配置引用该配置的专属节点订阅地址。
      if (config === null) {
        return this.denied(404, 'NOT_FOUND', 'config_deleted', '订阅地址无效或已失效');
      }
      const baseUrl = this.baseUrl;
      if (baseUrl === null) {
        return this.denied(503, 'INTERNAL_ERROR', 'base_url_required', '服务暂不可用');
      }
      const activeProviders = tx.links.listIssuedLinks({
        kind: 'config_provider',
        configSubscriptionId: config.id,
      });
      let providerLink = activeProviders[0] ?? null;
      if (providerLink === null) {
        const allProviders = tx.links.listIssuedLinks({
          kind: 'config_provider',
          configSubscriptionId: config.id,
          includeRevoked: true,
        });
        providerLink = allProviders.find((item) => item.revokedAt === null) ?? allProviders[0] ?? null;
      }
      if (providerLink === null) {
        return this.denied(404, 'NOT_FOUND', 'config_deleted', '订阅地址无效或已失效');
      }

      let template: Uint8Array;
      try {
        template = tx.templates.getTemplateContent(config.templateVersionId);
      } catch (error) {
        if (error instanceof StorageError) {
          return this.denied(503, 'INTERNAL_ERROR', 'render_unavailable', '完整配置暂时无法提供');
        }
        throw error;
      }
      const providerUrl = buildSubscriptionUrl(baseUrl, 'config_provider', providerLink.token);
      const renderer = this.configRenderer ?? defaultConfigRenderer;
      let rendered: Uint8Array | string;
      try {
        rendered = renderer({ config, template, providerUrl, providerLink });
      } catch (error) {
        if (error instanceof LinkError) {
          return this.denied(503, 'INTERNAL_ERROR', 'render_unavailable', '完整配置暂时无法提供');
        }
        throw error;
      }
      const body = typeof rendered === 'string' ? Buffer.from(rendered, 'utf8') : rendered;
      return {
        ok: true,
        kind: expectedKind,
        link,
        configSubscription: config,
        contentType: config.client === 'clash' ? 'text/yaml; charset=utf-8' : 'text/plain; charset=utf-8',
        body,
        headers: SENSITIVE_RESPONSE_HEADERS,
      };
    });
  }
}
