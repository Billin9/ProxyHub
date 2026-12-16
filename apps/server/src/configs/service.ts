import { createHash } from 'node:crypto';
import {
  isRequestId,
  isValidRegionLimit,
  type ApiConfigTemplateSummary,
  type ApiStoredTemplate,
  type ApiTemplateCatalog,
  type ApiTemplatePreview,
  type ApiTemplateTargetPreview,
  type ConfigSubscriptionApiView,
  type IssuedLinkId,
} from '@proxyhub/contracts';
import { canonicalJson } from '../nodes/identity.ts';
import { rethrowAsLinkError, LinkError } from '../links/errors.ts';
import { toIssuedLinkApiView } from '../links/management-routes.ts';
import type { IdempotencyKey, LinkView } from '../links/types.ts';
import type { LinkService } from '../links/service.ts';
import {
  parseTemplate,
  templateError,
  type ParsedTemplateInfo,
  type TemplateError,
  type TemplateTarget,
} from '../templates/index.ts';
import type {
  ClientKind,
  ConfigSubscriptionRecord,
  JsonValue,
  ProxyHubStorage,
} from '../storage/index.ts';
import type {
  ConfigDeleteResult,
  ConfigMutationResult,
  ConfigServiceOptions,
  ConfigWriteContext,
} from './types.ts';

export const MAX_CONFIG_NAME_LENGTH = 60;
export const MAX_TEMPLATE_FILENAME_LENGTH = 255;
export const MAX_TARGET_ID_LENGTH = 1000;
const MAX_IDENTIFIER_LENGTH = 200;
const DEFAULT_DELETE_REASON = 'user_deleted';

const CREATE_IDEMPOTENCY: IdempotencyKey = {
  method: 'POST',
  path: '/api/config-subscriptions',
};

type ParsedTemplateInput =
  | { kind: 'stored'; templateVersionId: string }
  | { kind: 'upload'; filename: string; content: string };

function stableHash(value: unknown): string {
  let canonical: string;
  try {
    canonical = canonicalJson(value);
  } catch {
    throw new LinkError('INVALID_REQUEST', '请求内容无法序列化');
  }
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertConfigIdentifier(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_IDENTIFIER_LENGTH ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value) ||
    value.includes('..')
  ) {
    throw new LinkError('INVALID_REQUEST', `${label}无效`);
  }
  return value;
}

function parseClient(value: unknown): ClientKind {
  if (value !== 'clash' && value !== 'qx') {
    throw new LinkError('INVALID_REQUEST', '请选择 Clash 或 QX');
  }
  return value;
}

function normalizeConfigName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new LinkError('INVALID_REQUEST', '请填写订阅名称');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new LinkError('INVALID_REQUEST', '订阅名称不能为空');
  }
  if (trimmed.length > MAX_CONFIG_NAME_LENGTH) {
    throw new LinkError('INVALID_REQUEST', `订阅名称不能超过 ${MAX_CONFIG_NAME_LENGTH} 个字符`);
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new LinkError('INVALID_REQUEST', '订阅名称包含无效字符');
  }
  return trimmed;
}

function parseRegionLimitValue(value: unknown): number {
  if (!isValidRegionLimit(value)) {
    throw new LinkError('INVALID_LIMIT', '每地区上限必须为正整数且可被安全表示');
  }
  return value;
}

function normalizeTemplateFilename(value: unknown): string {
  if (typeof value !== 'string') {
    throw new LinkError('INVALID_REQUEST', '模板文件名不能为空');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new LinkError('INVALID_REQUEST', '模板文件名不能为空');
  }
  if (trimmed.length > MAX_TEMPLATE_FILENAME_LENGTH) {
    throw new LinkError(
      'INVALID_REQUEST',
      `模板文件名不能超过 ${MAX_TEMPLATE_FILENAME_LENGTH} 个字符`,
    );
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new LinkError('INVALID_REQUEST', '模板文件名包含无效字符');
  }
  return trimmed;
}

function parseOptionalTargetId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new LinkError('INVALID_REQUEST', '替换项无效');
  }
  if (
    value.length === 0 ||
    value.length > MAX_TARGET_ID_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new LinkError('INVALID_REQUEST', '替换项无效');
  }
  return value;
}

function normalizeRequestId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !isRequestId(value)) {
    throw new LinkError('INVALID_REQUEST', '请求标识无效：需为 UUID');
  }
  return value;
}

function normalizeDeleteReason(value: unknown): string {
  if (value === undefined || value === null) return DEFAULT_DELETE_REASON;
  if (typeof value !== 'string') {
    throw new LinkError('INVALID_REQUEST', '删除原因无效');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new LinkError('INVALID_REQUEST', '删除原因不能为空');
  }
  if (trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new LinkError('INVALID_REQUEST', '删除原因无效');
  }
  return trimmed;
}

function parseTemplateInput(value: unknown): ParsedTemplateInput {
  if (!isPlainRecord(value)) {
    throw new LinkError('INVALID_REQUEST', '模板信息无效');
  }
  const kind = value['kind'];
  if (kind === 'stored') {
    return {
      kind: 'stored',
      templateVersionId: assertConfigIdentifier(value['templateVersionId'], '模板版本标识'),
    };
  }
  if (kind === 'upload') {
    const filename = normalizeTemplateFilename(value['filename']);
    if (typeof value['content'] !== 'string') {
      throw new LinkError('INVALID_REQUEST', '模板内容必须为文本');
    }
    return { kind: 'upload', filename, content: value['content'] };
  }
  throw new LinkError('INVALID_REQUEST', '模板信息无效');
}

function throwTemplateError(error: TemplateError): never {
  const details: Record<string, unknown> = { reason: error.code, ...(error.details ?? {}) };
  throw new LinkError('INVALID_REQUEST', error.message, { details });
}

function parseTemplateOrThrow(format: ClientKind, bytes: Uint8Array): ParsedTemplateInfo {
  const parsed = parseTemplate(format, bytes);
  if (!parsed.ok) throwTemplateError(parsed.error);
  return parsed.value;
}

function toPreviewTarget(target: TemplateTarget): ApiTemplateTargetPreview {
  return {
    targetId: target.targetId,
    label: target.label,
    provider: target.provider,
    tag: target.tag,
    line: target.line,
    maskedDomain: target.maskedDomain,
  };
}

function resolveTargetId(parsed: ParsedTemplateInfo, targetId: string | undefined): string {
  if (targetId !== undefined) {
    if (!parsed.targets.some((target) => target.targetId === targetId)) {
      throwTemplateError(templateError('unknown_target'));
    }
    return targetId;
  }
  if (parsed.autoSelectedTargetId !== null) return parsed.autoSelectedTargetId;
  throwTemplateError(templateError('target_required'));
}

function buildTemplatePreview(
  format: ClientKind,
  parsed: ParsedTemplateInfo,
  version: ApiTemplatePreview['version'],
  targetId: string | undefined,
  allowUnselected: boolean,
): ApiTemplatePreview {
  let selected: TemplateTarget | null = null;
  if (targetId !== undefined) {
    selected = parsed.targets.find((target) => target.targetId === targetId) ?? null;
    if (selected === null) throwTemplateError(templateError('unknown_target'));
  } else if (parsed.autoSelectedTargetId !== null) {
    selected =
      parsed.targets.find((target) => target.targetId === parsed.autoSelectedTargetId) ?? null;
  } else if (!allowUnselected) {
    throwTemplateError(templateError('target_required'));
  }
  return {
    format,
    version,
    sizeBytes: parsed.sizeBytes,
    bom: parsed.bom,
    lineEndings: parsed.lineEndings,
    selectionMode: parsed.selectionMode,
    autoSelectedTargetId: parsed.autoSelectedTargetId,
    selectedTargetId: selected?.targetId ?? null,
    selectedTarget: selected === null ? null : toPreviewTarget(selected),
    targets: parsed.targets.map(toPreviewTarget),
    sourceCount: parsed.sourceCount,
    preservedSourceCount: Math.max(0, parsed.sourceCount - 1),
    targetCount: parsed.targets.length,
    preservedTargetCount: Math.max(0, parsed.targets.length - 1),
  };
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

function responseStringArray(response: JsonValue, field: string): string[] {
  const value = responseField(response, field);
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new LinkError('STATE_CONFLICT', '幂等记录内容损坏');
  }
  return value as string[];
}

function extractTargetId(replacements: unknown): string | null {
  if (!isPlainRecord(replacements)) return null;
  const targetId = replacements['targetId'];
  return typeof targetId === 'string' && targetId.length > 0 ? targetId : null;
}

/**
 * 命名配置订阅服务（PH22）：
 * - 上传/复用不可变模板版本，脱敏预览与按客户端分组的模板目录；
 * - 配置订阅的创建、列表、详情、改名与删除（删除同时撤销完整配置地址与专属节点地址）；
 * - 创建与两个独立令牌在同一事务内完成；相同操作标识重试只产生一条，删除后迟到重试不重建。
 */
export class ConfigSubscriptionService {
  private readonly storage: ProxyHubStorage;
  private readonly linkService: LinkService;
  private readonly now: () => string;

  constructor(options: ConfigServiceOptions) {
    this.storage = options.storage;
    this.linkService = options.linkService;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 模板目录：按客户端分组，最近的在前；只含可解析的已保存模板版本与脱敏预览。 */
  listTemplateCatalog(): ApiTemplateCatalog {
    try {
      return this.storage.read((tx) => {
        const build = (client: ClientKind): { templates: ApiStoredTemplate[] } => {
          const templates: ApiStoredTemplate[] = [];
          for (const record of tx.templates.listTemplateVersions({ client })) {
            try {
              const parsed = parseTemplate(client, tx.templates.getTemplateContent(record.id));
              if (!parsed.ok) continue;
              const preview = buildTemplatePreview(
                client,
                parsed.value,
                {
                  sha256: record.sha256,
                  templateVersionId: record.id,
                  filename: record.filename,
                },
                undefined,
                true,
              );
              templates.push({
                templateVersionId: record.id,
                filename: record.filename,
                sha256: record.sha256,
                createdAt: record.createdAt,
                preview,
              });
            } catch {
              // 损坏或无法解析的历史模板不进入可供新建订阅选择的目录。
            }
          }
          return { templates };
        };
        return { clash: build('clash'), qx: build('qx') };
      });
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  /** 模板脱敏预览：只解析文本，不保存模板，不发起任何外部请求。 */
  previewTemplate(input: Record<string, unknown>): ApiTemplatePreview {
    try {
      const client = parseClient(input['client']);
      const kind = input['kind'];
      const targetId = parseOptionalTargetId(input['targetId']);
      if (kind === 'stored') {
        const templateVersionId = assertConfigIdentifier(
          input['templateVersionId'],
          '模板版本标识',
        );
        const record = this.storage.templates.getTemplateVersion(templateVersionId);
        if (record === null) {
          throw new LinkError('NOT_FOUND', '模板版本不存在');
        }
        if (record.client !== client) {
          throw new LinkError('INVALID_REQUEST', '模板客户端与请求客户端不匹配');
        }
        const bytes = this.storage.templates.getTemplateContent(record.id);
        const parsed = parseTemplateOrThrow(client, bytes);
        return buildTemplatePreview(
          client,
          parsed,
          { sha256: record.sha256, templateVersionId: record.id, filename: record.filename },
          targetId,
          true,
        );
      }
      if (kind === 'upload') {
        const filename = normalizeTemplateFilename(input['filename']);
        if (typeof input['content'] !== 'string') {
          throw new LinkError('INVALID_REQUEST', '模板内容必须为文本');
        }
        const parsed = parseTemplateOrThrow(client, Buffer.from(input['content'], 'utf8'));
        return buildTemplatePreview(
          client,
          parsed,
          { sha256: parsed.sha256, templateVersionId: null, filename },
          targetId,
          true,
        );
      }
      throw new LinkError('INVALID_REQUEST', '模板信息无效');
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  /** 当前未删除的命名配置订阅列表，最近创建的在前。 */
  listSubscriptions(): ConfigSubscriptionApiView[] {
    try {
      return this.storage.read((tx) => {
        const configs = tx.configs.listConfigSubscriptions();
        if (configs.length === 0) return [];
        const linkViews = this.linkService.listLinks({ includeRevoked: true });
        const templateCache = new Map<string, ParsedTemplateInfo | null>();
        return configs.map((config) =>
          this.buildConfigView(tx, config, linkViews, templateCache),
        );
      });
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  /** 读取单个未删除的配置订阅详情；不存在或已删除时返回 null。 */
  getSubscription(configId: string): ConfigSubscriptionApiView | null {
    const id = assertConfigIdentifier(configId, '配置订阅标识');
    try {
      return this.storage.read((tx) => {
        const config = tx.configs.getConfigSubscription(id);
        if (config === null || config.deletedAt !== null) return null;
        const linkViews = this.linkService.listLinks({
          configSubscriptionId: config.id,
          includeRevoked: true,
        });
        return this.buildConfigView(tx, config, linkViews, new Map());
      });
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  /**
   * 新建命名配置订阅：在同一事务内保存（必要时）模板版本、配置记录、完整配置令牌与专属节点令牌。
   * 相同请求标识与内容重试返回同一记录、短编号与地址；删除后迟到重试返回 410 且不重建。
   */
  createSubscription(
    input: Record<string, unknown>,
    context: ConfigWriteContext = {},
  ): ConfigMutationResult {
    try {
      const client = parseClient(input['client']);
      const name = normalizeConfigName(input['name']);
      const regionLimit = parseRegionLimitValue(input['regionLimit']);
      let targetIdInput = parseOptionalTargetId(input['targetId']);
      const rawTemplate = input['template'];
      let templateInput: ParsedTemplateInput;
      if (rawTemplate === undefined || rawTemplate === null) {
        const reused = this.storage.read((tx) => {
          const configs = tx.configs.listConfigSubscriptions();
          const lastConfig = configs.find((item) => item.client === client);
          if (lastConfig !== undefined) {
            return {
              template: {
                kind: 'stored' as const,
                templateVersionId: lastConfig.templateVersionId,
              },
              targetId: extractTargetId(lastConfig.replacements) ?? undefined,
            };
          }
          const latestTemplate = tx.templates.listTemplateVersions({ client })[0];
          if (latestTemplate === undefined) return null;
          return {
            template: { kind: 'stored' as const, templateVersionId: latestTemplate.id },
            targetId: undefined,
          };
        });
        if (reused === null) {
          throw new LinkError('INVALID_REQUEST', '暂无可用模板，请先上传模板文件', {
            details: { reason: 'template_required' },
          });
        }
        templateInput = reused.template;
        if (targetIdInput === undefined && reused.targetId !== undefined) {
          targetIdInput = reused.targetId;
        }
      } else {
        templateInput = parseTemplateInput(rawTemplate);
      }
      const requestId = normalizeRequestId(context.requestId);
      const createdAt = context.createdAt ?? this.now();

      let resolvedTargetId: string;
      let contentSha: string;
      if (templateInput.kind === 'stored') {
        const record = this.storage.templates.getTemplateVersion(templateInput.templateVersionId);
        if (record === null) {
          throw new LinkError('NOT_FOUND', '模板版本不存在');
        }
        if (record.client !== client) {
          throw new LinkError('INVALID_REQUEST', '模板客户端与配置客户端不匹配');
        }
        const parsed = parseTemplateOrThrow(
          client,
          this.storage.templates.getTemplateContent(record.id),
        );
        resolvedTargetId = resolveTargetId(parsed, targetIdInput);
        contentSha = parsed.sha256;
      } else {
        const parsed = parseTemplateOrThrow(client, Buffer.from(templateInput.content, 'utf8'));
        resolvedTargetId = resolveTargetId(parsed, targetIdInput);
        contentSha = parsed.sha256;
      }

      const requestHash = stableHash({
        operation: 'create_config_subscription',
        name,
        client,
        template:
          templateInput.kind === 'stored'
            ? { kind: 'stored', templateVersionId: templateInput.templateVersionId }
            : { kind: 'upload', filename: templateInput.filename, contentSha256: contentSha },
        targetId: resolvedTargetId,
        regionLimit,
      });

      const outcome = this.storage.transaction((tx) => {
        if (requestId !== null) {
          const existing = tx.idempotency.getIdempotencyRecord({
            requestId,
            method: CREATE_IDEMPOTENCY.method,
            path: CREATE_IDEMPOTENCY.path,
          });
          if (existing !== null) {
            if (existing.requestHash !== requestHash) {
              throw new LinkError(
                'REQUEST_ID_CONFLICT',
                '请求标识冲突：相同请求标识对应不同请求内容',
              );
            }
            const configId = responseString(existing.response, 'configId');
            const config = tx.configs.getConfigSubscription(configId);
            if (config === null) {
              throw new LinkError('STATE_CONFLICT', '幂等记录关联的配置订阅缺失');
            }
            if (config.deletedAt !== null) {
              throw new LinkError('RESOURCE_REVOKED', '该配置订阅已删除，不能恢复');
            }
            return { configId, replayed: true };
          }
        }

        let templateVersionId: string;
        if (templateInput.kind === 'upload') {
          const created = tx.templates.createTemplateVersion({
            client,
            filename: templateInput.filename,
            content: Buffer.from(templateInput.content, 'utf8'),
            createdAt,
          });
          templateVersionId = created.id;
        } else {
          templateVersionId = templateInput.templateVersionId;
        }

        const created = this.linkService.createConfigSubscriptionWithLinks({
          name,
          client,
          templateVersionId,
          replacements: { targetId: resolvedTargetId },
          regionLimit,
          requestId,
          idempotency: CREATE_IDEMPOTENCY,
          idempotencyHash: requestHash,
          createdAt,
        });
        return { configId: created.config.id, replayed: created.replayed };
      });

      return { config: this.requireConfigView(outcome.configId), replayed: outcome.replayed };
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  /** 仅修改显示名称；模板、替换项、上限、短编号与两个地址保持不变。 */
  renameSubscription(
    configId: string,
    input: Record<string, unknown>,
    context: ConfigWriteContext = {},
  ): ConfigMutationResult {
    try {
      const id = assertConfigIdentifier(configId, '配置订阅标识');
      const name = normalizeConfigName(input['name']);
      const requestId = normalizeRequestId(context.requestId);
      const updatedAt = context.createdAt ?? this.now();
      const idempotencyKey: IdempotencyKey = {
        method: 'POST',
        path: `/api/config-subscriptions/${id}/rename`,
      };
      const requestHash = stableHash({
        operation: 'rename_config_subscription',
        configId: id,
        name,
      });

      const outcome = this.storage.transaction((tx) => {
        if (requestId !== null) {
          const existing = tx.idempotency.getIdempotencyRecord({
            requestId,
            method: idempotencyKey.method,
            path: idempotencyKey.path,
          });
          if (existing !== null) {
            if (existing.requestHash !== requestHash) {
              throw new LinkError(
                'REQUEST_ID_CONFLICT',
                '请求标识冲突：相同请求标识对应不同请求内容',
              );
            }
            const recordedId = responseString(existing.response, 'configId');
            if (recordedId !== id) {
              throw new LinkError('STATE_CONFLICT', '幂等记录关联的配置订阅不匹配');
            }
            const config = tx.configs.getConfigSubscription(recordedId);
            if (config === null) {
              throw new LinkError('STATE_CONFLICT', '幂等记录关联的配置订阅缺失');
            }
            if (config.deletedAt !== null) {
              throw new LinkError('RESOURCE_REVOKED', '配置订阅已删除，不能重命名');
            }
            return { configId: recordedId, replayed: true };
          }
        }
        const existingConfig = tx.configs.getConfigSubscription(id);
        if (existingConfig === null) {
          throw new LinkError('NOT_FOUND', '配置订阅不存在');
        }
        if (existingConfig.deletedAt !== null) {
          throw new LinkError('RESOURCE_REVOKED', '配置订阅已删除，不能重命名');
        }
        tx.configs.renameConfigSubscription({ id, name, updatedAt });
        if (requestId !== null) {
          tx.idempotency.saveIdempotencyRecord({
            requestId,
            method: idempotencyKey.method,
            path: idempotencyKey.path,
            requestHash,
            responseStatus: 200,
            response: { configId: id },
            resourceType: 'config_subscription',
            resourceId: id,
            createdAt: updatedAt,
          });
        }
        return { configId: id, replayed: false };
      });

      return { config: this.requireConfigView(outcome.configId), replayed: outcome.replayed };
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  /**
   * 删除选中的配置订阅：标记删除并在同一事务内撤销其完整配置地址与专属节点地址；
   * 不影响其他配置或快捷地址。重复删除幂等，历史记录与撤销记录保留。
   */
  deleteSubscription(
    configId: string,
    input: Record<string, unknown>,
    context: ConfigWriteContext = {},
  ): ConfigDeleteResult {
    try {
      const id = assertConfigIdentifier(configId, '配置订阅标识');
      const reason = normalizeDeleteReason(input['reason']);
      const requestId = normalizeRequestId(context.requestId);
      const revokedAt = context.createdAt ?? this.now();
      const idempotencyKey: IdempotencyKey = {
        method: 'DELETE',
        path: `/api/config-subscriptions/${id}`,
      };
      const requestHash = stableHash({
        operation: 'delete_config_subscription',
        configId: id,
        reason,
      });

      const outcome = this.storage.transaction((tx) => {
        if (requestId !== null) {
          const existing = tx.idempotency.getIdempotencyRecord({
            requestId,
            method: idempotencyKey.method,
            path: idempotencyKey.path,
          });
          if (existing !== null) {
            if (existing.requestHash !== requestHash) {
              throw new LinkError(
                'REQUEST_ID_CONFLICT',
                '请求标识冲突：相同请求标识对应不同请求内容',
              );
            }
            const recordedId = responseString(existing.response, 'configId');
            if (recordedId !== id) {
              throw new LinkError('STATE_CONFLICT', '幂等记录关联的配置订阅不匹配');
            }
            return {
              configId: id,
              revokedLinkIds: responseStringArray(existing.response, 'revokedLinkIds'),
              alreadyDeleted: responseField(existing.response, 'alreadyDeleted') === true,
              replayed: true,
            };
          }
        }
        const existingConfig = tx.configs.getConfigSubscription(id);
        if (existingConfig === null) {
          throw new LinkError('NOT_FOUND', '配置订阅不存在');
        }
        const alreadyDeleted = existingConfig.deletedAt !== null;
        const deleted = tx.configs.deleteConfigSubscription({
          id,
          revokedAt,
          reason,
          requestId,
        });
        const revokedLinkIds: IssuedLinkId[] = deleted.revokedLinks.map((item) => item.id);
        if (requestId !== null) {
          tx.idempotency.saveIdempotencyRecord({
            requestId,
            method: idempotencyKey.method,
            path: idempotencyKey.path,
            requestHash,
            responseStatus: 200,
            response: { configId: id, revokedLinkIds, alreadyDeleted },
            resourceType: 'config_subscription',
            resourceId: id,
            createdAt: revokedAt,
          });
        }
        return { configId: id, revokedLinkIds, alreadyDeleted, replayed: false };
      });

      return {
        config: this.requireConfigView(outcome.configId),
        revokedLinkIds: outcome.revokedLinkIds,
        alreadyDeleted: outcome.alreadyDeleted,
        replayed: outcome.replayed,
      };
    } catch (error) {
      rethrowAsLinkError(error);
    }
  }

  private requireConfigView(configId: string): ConfigSubscriptionApiView {
    const view = this.readConfigView(configId);
    if (view === null) {
      throw new LinkError('STATE_CONFLICT', '配置订阅记录缺失');
    }
    return view;
  }

  private readConfigView(configId: string): ConfigSubscriptionApiView | null {
    return this.storage.read((tx) => {
      const config = tx.configs.getConfigSubscription(configId);
      if (config === null) return null;
      const linkViews = this.linkService.listLinks({
        configSubscriptionId: config.id,
        includeRevoked: true,
      });
      return this.buildConfigView(tx, config, linkViews, new Map());
    });
  }

  private parseConfigTemplate(
    tx: ProxyHubStorage,
    config: ConfigSubscriptionRecord,
    cache: Map<string, ParsedTemplateInfo | null>,
  ): ParsedTemplateInfo | null {
    const key = `${config.client}\u0000${config.templateVersionId}`;
    if (cache.has(key)) return cache.get(key) ?? null;
    let parsed: ParsedTemplateInfo | null = null;
    try {
      const result = parseTemplate(
        config.client,
        tx.templates.getTemplateContent(config.templateVersionId),
      );
      parsed = result.ok ? result.value : null;
    } catch {
      // 模板文件缺失或损坏时仍保留配置详情；完整配置读取会明确返回不可用。
      parsed = null;
    }
    cache.set(key, parsed);
    return parsed;
  }

  private buildConfigView(
    tx: ProxyHubStorage,
    config: ConfigSubscriptionRecord,
    linkViews: readonly LinkView[],
    templateCache: Map<string, ParsedTemplateInfo | null>,
  ): ConfigSubscriptionApiView {
    const templateRecord = tx.templates.getTemplateVersion(config.templateVersionId);
    if (templateRecord === null) {
      throw new LinkError('STATE_CONFLICT', '配置订阅关联的模板版本缺失');
    }
    const parsed = this.parseConfigTemplate(tx, config, templateCache);
    const targetId = extractTargetId(config.replacements);
    const target =
      parsed !== null && targetId !== null
        ? (parsed.targets.find((item) => item.targetId === targetId) ?? null)
        : null;

    const configLinkViews = linkViews.filter(
      (view) => view.link.configSubscriptionId === config.id,
    );
    const pickLinkView = (kind: 'config_subscription' | 'config_provider'): LinkView | null => {
      const sameKind = configLinkViews.filter((view) => view.link.kind === kind);
      return (
        sameKind.find((view) => view.link.revokedAt === null) ?? sameKind[0] ?? null
      );
    };
    const subscriptionView = pickLinkView('config_subscription');
    const providerView = pickLinkView('config_provider');
    const subscription = subscriptionView === null ? null : toIssuedLinkApiView(subscriptionView);
    const provider = providerView === null ? null : toIssuedLinkApiView(providerView);

    const template: ApiConfigTemplateSummary = {
      templateVersionId: templateRecord.id,
      filename: templateRecord.filename,
      sha256: templateRecord.sha256,
      createdAt: templateRecord.createdAt,
    };
    const replacements: Record<string, unknown> = isPlainRecord(config.replacements)
      ? { ...config.replacements }
      : {};

    return {
      id: config.id,
      shortId: config.shortId,
      name: config.name,
      client: config.client,
      templateVersionId: config.templateVersionId,
      template,
      replacements,
      target: target === null ? null : toPreviewTarget(target),
      regionLimit: config.regionLimit,
      subscriptionUrl: subscription?.url ?? null,
      providerUrl: provider?.url ?? null,
      links: { subscription, provider },
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
      deletedAt: config.deletedAt,
      deletedReason: config.deletedReason,
    };
  }
}
