import type {
  ApiChangeLinkPreviewResult,
  ApiConfigTemplateSummary,
  ApiErrorCode,
  ApiFailure,
  ApiHomeSnapshot,
  ApiIssuedLinkKind,
  ApiLinkClient,
  ApiSourceActionResult,
  ApiSourceImpactPreview,
  ApiSourceItem,
  ApiSourceUpdateTask,
  ApiStoredTemplate,
  ApiSuccess,
  ApiTemplateCatalog,
  ApiTemplatePreview,
  ConfigSubscriptionApiView,
  ConfigSubscriptionDeleteData,
  ConfigSubscriptionMutationData,
  IssuedLinkApiView,
  QuickLinkIssueData,
  ShadowrocketExportData,
} from '@proxyhub/contracts';
import type {
  AnonymousReason,
  AuthenticatedSession,
  AuthApi,
  ChangePasswordInput,
  LoginInput,
  ProxyHubApi,
  SessionStatus,
} from './types.ts';
import { ApiRequestError } from './errors.ts';
import type {
  ClientKind,
  HomeApi,
  HomeCacheRetest,
  HomeCarryOver,
  HomeDistributionState,
  HomeNode,
  HomeRegionData,
  HomeRoundScope,
  HomeRoundStats,
  HomeSnapshot,
  HomeSuspension,
  IssuedLink,
  IssuedNodeLink,
  IssuedQuickLink,
  NodeExportInfo,
} from '../regions/home/api.ts';
import type {
  ChangeLinkPreviewResult,
  SourceActionResult,
  SourceImpactPreview,
  SourceInput,
  SourceItem,
  SourceUpdateTask,
  SourcesApi,
} from '../regions/sources/api.ts';
import type {
  ConfigSubscription,
  ConfigSubscriptionInput,
  StoredTemplate,
  SubscriptionsApi,
  TemplateCatalog,
  TemplatePreview,
  TemplatePreviewInput,
} from '../regions/subscriptions/api.ts';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isApiFailure(value: unknown): value is ApiFailure {
  if (!isRecord(value)) return false;
  const error = value['error'];
  return isRecord(error) && typeof error['code'] === 'string' && typeof error['message'] === 'string';
}

function toApiErrorCode(value: string): ApiErrorCode {
  return value as ApiErrorCode;
}

function retryAfterFrom(response: Response, body: unknown): number | undefined {
  const header = response.headers.get('retry-after');
  if (header !== null) {
    const parsed = Number(header);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  if (isApiFailure(body) && isRecord(body.error.details)) {
    const value = body.error.details['retryAfterSeconds'];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

function nodeIdOf(sourceId: string, nodeKey: string): string {
  return `${sourceId}:${nodeKey}`;
}

function splitNodeId(nodeId: string): { sourceId: string; nodeKey: string } | null {
  const index = nodeId.indexOf(':');
  if (index <= 0 || index === nodeId.length - 1) return null;
  return { sourceId: nodeId.slice(0, index), nodeKey: nodeId.slice(index + 1) };
}

function toHomeNode(node: ApiHomeSnapshot['regions'][number]['nodes'][number]): HomeNode {
  return {
    id: node.id,
    name: node.name,
    egressIp: node.egressIp,
    latencyMs: node.latencyMs,
    origin: node.origin,
    confirmedAt: node.confirmedAt,
    sourceId: node.sourceId,
    sourceName: node.sourceName,
    shadowrocketAvailable: node.shadowrocketAvailable,
    shadowrocketDisabledReason: node.shadowrocketDisabledReason,
  };
}

function toHomeSnapshot(snapshot: ApiHomeSnapshot): HomeSnapshot {
  const regions: HomeRegionData[] = snapshot.regions.map((region) => ({
    regionCode: region.regionCode,
    regionName: region.regionName,
    nodes: region.nodes.map(toHomeNode),
    rejected: {
      restricted: region.rejected.restricted,
      unknown: region.rejected.unknown,
      egressUnverifiable: region.rejected.egressUnverifiable,
      egressChanged: region.rejected.egressChanged,
      latencyFailed: region.rejected.latencyFailed,
      latencyOverThreshold: region.rejected.latencyOverThreshold,
      conversionError: region.rejected.conversionError,
      duplicate: region.rejected.duplicate,
    },
  }));
  const stats: HomeRoundStats = { ...snapshot.stats };
  const scope: HomeRoundScope =
    snapshot.scope.kind === 'full'
      ? { kind: 'full' }
      : {
          kind: 'sources',
          sourceIds: [...snapshot.scope.sourceIds],
          ...(snapshot.scope.sourceNames === undefined
            ? {}
            : { sourceNames: [...snapshot.scope.sourceNames] }),
        };
  const carryOver: HomeCarryOver | null =
    snapshot.carryOver === null
      ? null
      : {
          count: snapshot.carryOver.count,
          sourceIds: [...snapshot.carryOver.sourceIds],
          ...(snapshot.carryOver.sourceNames === undefined
            ? {}
            : { sourceNames: [...snapshot.carryOver.sourceNames] }),
          earliestConfirmedAt: snapshot.carryOver.earliestConfirmedAt,
          reasons: [...snapshot.carryOver.reasons],
        };
  const suspension: HomeSuspension | null =
    snapshot.suspension === null
      ? null
      : {
          scope: snapshot.suspension.scope,
          reason: snapshot.suspension.reason,
          message: snapshot.suspension.message,
          since: snapshot.suspension.since,
          ...(snapshot.suspension.sourceNames === undefined
            ? {}
            : { sourceNames: [...snapshot.suspension.sourceNames] }),
          ...(snapshot.suspension.resourceLabels === undefined
            ? {}
            : { resourceLabels: [...snapshot.suspension.resourceLabels] }),
        };
  const cacheRetest: HomeCacheRetest | null =
    snapshot.cacheRetest === null
      ? null
      : {
          sourceIds: [...snapshot.cacheRetest.sourceIds],
          ...(snapshot.cacheRetest.sourceNames === undefined
            ? {}
            : { sourceNames: [...snapshot.cacheRetest.sourceNames] }),
          failedReason: snapshot.cacheRetest.failedReason,
          passed: snapshot.cacheRetest.passed,
        };
  const state: HomeDistributionState = snapshot.state;
  return {
    limit: snapshot.limit,
    state,
    resultTaskId: snapshot.resultTaskId ?? null,
    sourceSummaries: snapshot.sourceSummaries,
    prefilterMaxLatencyMs: snapshot.prefilterMaxLatencyMs,
    regions,
    stats,
    scope,
    carryOver,
    suspension,
    cacheRetest,
    unpublishedReason: snapshot.unpublishedReason,
    publishedAt: snapshot.publishedAt,
  };
}

function toWebPreview(preview: ApiTemplatePreview): TemplatePreview {
  return {
    format: preview.format,
    version: { ...preview.version },
    sizeBytes: preview.sizeBytes,
    bom: preview.bom,
    lineEndings: preview.lineEndings,
    selectionMode: preview.selectionMode,
    autoSelectedTargetId: preview.autoSelectedTargetId,
    selectedTargetId: preview.selectedTargetId,
    selectedTarget: preview.selectedTarget === null ? null : { ...preview.selectedTarget },
    targets: preview.targets.map((target) => ({ ...target })),
    sourceCount: preview.sourceCount,
    preservedSourceCount: preview.preservedSourceCount,
    targetCount: preview.targetCount,
    preservedTargetCount: preview.preservedTargetCount,
  };
}

function toWebTemplate(template: ApiStoredTemplate): StoredTemplate {
  return {
    templateVersionId: template.templateVersionId,
    filename: template.filename,
    sha256: template.sha256,
    createdAt: template.createdAt,
    preview: toWebPreview(template.preview),
  };
}

function toConfigItem(view: ConfigSubscriptionApiView): ConfigSubscription {
  const template: ApiConfigTemplateSummary = view.template;
  const replacementTargetId =
    typeof view.replacements['targetId'] === 'string' ? view.replacements['targetId'] : '';
  const targetId = view.target?.targetId ?? replacementTargetId;
  return {
    id: view.id,
    shortId: view.shortId,
    name: view.name,
    client: view.client,
    templateVersionId: view.templateVersionId,
    file: template.filename,
    targetId,
    targetLabel: view.target?.label ?? targetId,
    targetLine: view.target?.line ?? 0,
    maskedDomain: view.target?.maskedDomain ?? '',
    limit: view.regionLimit,
    link: view.subscriptionUrl ?? '',
    createdAt: view.createdAt,
  };
}

function toIssuedLinks(views: readonly IssuedLinkApiView[]): IssuedLink[] {
  const links: IssuedLink[] = [];
  for (const view of views) {
    if (view.url === null) continue;
    if (view.kind === 'quick_provider' || view.kind === 'quick_server_remote') {
      if (view.client !== 'clash' && view.client !== 'qx') continue;
      const quick: IssuedQuickLink = {
        id: view.id,
        kind: view.kind,
        client: view.client,
        shortId: view.shortId,
        url: view.url,
        createdAt: view.createdAt,
        regionLimit: view.regionLimit ?? 0,
      };
      links.push(quick);
      continue;
    }
    if (view.kind === 'shadowrocket_node') {
      if (view.sourceId === null || view.nodeKey === null) continue;
      const node: IssuedNodeLink = {
        id: view.id,
        kind: 'shadowrocket_node',
        client: 'shadowrocket',
        shortId: view.shortId,
        url: view.url,
        createdAt: view.createdAt,
        sourceId: view.sourceId,
        sourceName: view.sourceName ?? view.source?.name ?? '',
        nodeId: nodeIdOf(view.sourceId, view.nodeKey),
        nodeName: view.nodeName ?? view.node?.name ?? '',
      };
      links.push(node);
    }
  }
  return links;
}

export interface HttpApiOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface HttpProxyHubApi extends ProxyHubApi {
  readonly mode: 'http';
}

/**
 * 真实 HTTP 接口实现：通过同源 `/api/*` 与 `/sub/*` 访问单容器后端。
 * 写操作携带服务端要求的同源来源头（浏览器自动携带 Origin），幂等操作使用
 * `Idempotency-Key` 请求头。所有错误映射为 `ApiRequestError`。
 */
export function createHttpApi(options: HttpApiOptions = {}): HttpProxyHubApi {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const sessionListeners = new Set<(status: SessionStatus) => void>();
  const notifyExpired = () => {
    for (const listener of [...sessionListeners]) {
      try {
        listener({ state: 'anonymous', reason: 'expired' });
      } catch {
        // 订阅者异常不影响接口请求
      }
    }
  };

  interface RequestOptions {
    method?: string;
    body?: unknown;
    requestId?: string;
    /** 是否为需要管理员会话的业务接口；收到 401 时通知会话过期。 */
    protectedRequest?: boolean;
    contentType?: boolean;
  }

  async function request<T>(path: string, req: RequestOptions = {}): Promise<T> {
    const method = req.method ?? 'GET';
    const headers: Record<string, string> = { accept: 'application/json' };
    if (req.requestId !== undefined) headers['Idempotency-Key'] = req.requestId;
    let body: string | undefined;
    if (req.body !== undefined && req.contentType !== false) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(req.body);
    } else if (method !== 'GET' && method !== 'HEAD') {
      headers['content-type'] = 'application/json';
      body = '{}';
    }
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        ...(body === undefined ? {} : { body }),
      });
    } catch (error) {
      throw new ApiRequestError('INTERNAL_ERROR', '无法连接服务器，请检查网络后重试', {
        status: 0,
        cause: error,
      });
    }
    let parsed: unknown = null;
    const text = await response.text();
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) {
      if (isApiFailure(parsed)) {
        const retryAfterSeconds = retryAfterFrom(response, parsed);
        const error = new ApiRequestError(
          toApiErrorCode(parsed.error.code),
          parsed.error.message || '请求失败',
          {
            status: response.status,
            ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
          },
        );
        if (
          req.protectedRequest === true &&
          response.status === 401 &&
          error.code === 'UNAUTHORIZED'
        ) {
          notifyExpired();
        }
        throw error;
      }
      throw new ApiRequestError(
        response.status >= 500 ? 'INTERNAL_ERROR' : 'INVALID_REQUEST',
        `请求失败（HTTP ${response.status}）`,
        { status: response.status },
      );
    }
    if (!isRecord(parsed) || !('data' in parsed)) {
      throw new ApiRequestError('INTERNAL_ERROR', '服务端响应格式无效', {
        status: response.status,
      });
    }
    return (parsed as unknown as ApiSuccess<T>).data;
  }

  const auth: AuthApi = {
    async getSession(): Promise<SessionStatus> {
      const data = await request<SessionStatus>('/api/session');
      if (data.state === 'authenticated') {
        return {
          state: 'authenticated',
          remember: data.remember,
          expiresAt: data.expiresAt,
        };
      }
      if (data.state === 'anonymous') {
        return {
          state: 'anonymous',
          ...(data.reason === undefined
            ? {}
            : { reason: data.reason as AnonymousReason }),
        };
      }
      return { state: 'uninitialized' };
    },
    async login(input: LoginInput): Promise<AuthenticatedSession> {
      const data = await request<SessionStatus>('/api/sessions', {
        method: 'POST',
        body: { password: input.password, remember: input.remember },
        protectedRequest: false,
      });
      if (data.state !== 'authenticated') {
        throw new ApiRequestError('INTERNAL_ERROR', '无法建立登录会话', { status: 500 });
      }
      return {
        state: 'authenticated',
        remember: data.remember,
        expiresAt: data.expiresAt,
      };
    },
    async logout(): Promise<void> {
      await request<{ loggedOut: true }>('/api/sessions/current', {
        method: 'DELETE',
        protectedRequest: true,
      });
    },
    async changePassword(input: ChangePasswordInput): Promise<void> {
      await request<{ changed: true; revokedSessionCount: number }>('/api/password', {
        method: 'PUT',
        body: {
          currentPassword: input.currentPassword,
          newPassword: input.newPassword,
        },
        protectedRequest: false,
      });
    },
    subscribeSession(listener) {
      sessionListeners.add(listener);
      return () => {
        sessionListeners.delete(listener);
      };
    },
  };

  const sources: SourcesApi = {
    async list(): Promise<SourceItem[]> {
      const list = await request<ApiSourceItem[]>('/api/sources', { protectedRequest: true });
      return list.map((item) => ({ ...item, updateTask: item.updateTask as SourceUpdateTask | null }));
    },
    async create(input: SourceInput): Promise<SourceActionResult> {
      return await request<ApiSourceActionResult>('/api/sources', {
        method: 'POST',
        body: { name: input.name, url: input.url },
        protectedRequest: true,
      });
    },
    async update(id: string, input: SourceInput): Promise<SourceActionResult> {
      return await request<ApiSourceActionResult>(`/api/sources/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: { name: input.name, url: input.url },
        protectedRequest: true,
      });
    },
    async remove(id: string): Promise<SourceActionResult> {
      return await request<ApiSourceActionResult>(`/api/sources/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        body: {},
        protectedRequest: true,
      });
    },
    async requestUpdate(id: string): Promise<SourceUpdateTask> {
      return await request<ApiSourceUpdateTask>(
        `/api/sources/${encodeURIComponent(id)}/refresh`,
        { method: 'POST', body: {}, protectedRequest: true },
      );
    },
    async getUpdateTask(id: string): Promise<SourceUpdateTask | null> {
      return await request<ApiSourceUpdateTask | null>(
        `/api/sources/${encodeURIComponent(id)}/update-task`,
        { protectedRequest: true },
      );
    },
    async setEnabled(id: string, enabled: boolean): Promise<SourceActionResult> {
      return await request<ApiSourceActionResult>(
        `/api/sources/${encodeURIComponent(id)}/enabled`,
        { method: 'POST', body: { enabled }, protectedRequest: true },
      );
    },
    async previewImpact(
      id: string,
      action: 'disable' | 'delete',
    ): Promise<SourceImpactPreview> {
      return await request<ApiSourceImpactPreview>(
        `/api/sources/${encodeURIComponent(id)}/impact-preview`,
        { method: 'POST', body: { action }, protectedRequest: true },
      );
    },
    async previewChangeLink(id: string, newUrl: string): Promise<ChangeLinkPreviewResult> {
      const data = await request<ApiChangeLinkPreviewResult>(
        `/api/sources/${encodeURIComponent(id)}/change-link-preview`,
        { method: 'POST', body: { url: newUrl }, protectedRequest: true },
      );
      return {
        ok: data.ok,
        sourceId: data.sourceId,
        preview: data.preview,
        nextNodeCount: data.nextNodeCount,
        message: data.message,
      };
    },
  };

  const home: HomeApi = {
    async getSnapshot(): Promise<HomeSnapshot> {
      const data = await request<ApiHomeSnapshot>('/api/home/snapshot', {
        protectedRequest: true,
      });
      return toHomeSnapshot(data);
    },
    async setLimit(limit) {
      const data = await request<{ limit: number }>('/api/preferences/home-limit', {
        method: 'PUT',
        body: { limit },
        protectedRequest: true,
      });
      return data.limit;
    },
    async getQuickLink(client: ClientKind): Promise<string> {
      const data = await request<QuickLinkIssueData>('/api/links/quick', {
        method: 'POST',
        body: { client },
        protectedRequest: true,
      });
      if (!data.url) {
        throw new ApiRequestError('BASE_URL_REQUIRED', '尚未配置访问基址，无法生成链接', {
          status: 503,
        });
      }
      return data.url;
    },
    async getNodeExport(nodeId: string): Promise<NodeExportInfo> {
      const parts = splitNodeId(nodeId);
      if (parts === null) {
        throw new ApiRequestError('NOT_FOUND', '节点不存在或已不在本轮结果中', { status: 404 });
      }
      const data = await request<ShadowrocketExportData>('/api/links/shadowrocket', {
        method: 'POST',
        body: parts,
        protectedRequest: true,
      });
      if (!data.url) {
        throw new ApiRequestError('BASE_URL_REQUIRED', '尚未配置访问基址，无法生成链接', {
          status: 503,
        });
      }
      return {
        nodeId,
        name: data.link.node?.name ?? data.link.nodeName ?? '',
        egressIp: data.link.node?.egressIp ?? '',
        linkId: data.link.id,
        shortId: data.link.shortId,
        sourceId: parts.sourceId,
        sourceName: data.link.sourceName ?? data.link.source?.name ?? '',
        url: data.url,
        qrAvailable: data.qrAvailable,
        qrPayload: data.qrPayload,
        qrUnavailableReason: data.qrUnavailableReason,
      };
    },
    async listLinks(): Promise<IssuedLink[]> {
      const views = await request<IssuedLinkApiView[]>('/api/links', {
        protectedRequest: true,
      });
      return toIssuedLinks(views);
    },
    async revokeLink(id: string): Promise<void> {
      await request<unknown>(`/api/links/${encodeURIComponent(id)}/revoke`, {
        method: 'POST',
        body: {},
        protectedRequest: true,
      });
    },
    async requestRefresh(): Promise<{ accepted: boolean }> {
      await request<unknown>('/api/tasks', {
        method: 'POST',
        body: { scope: { kind: 'full' } },
        protectedRequest: true,
      });
      return { accepted: true };
    },
  };

  const subscriptions: SubscriptionsApi = {
    async getTemplateCatalog(): Promise<TemplateCatalog> {
      const data = await request<ApiTemplateCatalog>('/api/templates', {
        protectedRequest: true,
      });
      return {
        clash: { templates: data.clash.templates.map(toWebTemplate) },
        qx: { templates: data.qx.templates.map(toWebTemplate) },
      };
    },
    async previewTemplate(input: TemplatePreviewInput): Promise<TemplatePreview> {
      const data = await request<ApiTemplatePreview>('/api/templates/preview', {
        method: 'POST',
        body: input,
        protectedRequest: true,
      });
      return toWebPreview(data);
    },
    async list(): Promise<ConfigSubscription[]> {
      const list = await request<ConfigSubscriptionApiView[]>('/api/config-subscriptions', {
        protectedRequest: true,
      });
      return list.map(toConfigItem);
    },
    async create(input: ConfigSubscriptionInput, requestId: string): Promise<ConfigSubscription> {
      const body: Record<string, unknown> = {
        name: input.name,
        client: input.client,
        template: input.template,
        regionLimit: input.limit,
      };
      if (input.targetId.trim().length > 0) body['targetId'] = input.targetId;
      const data = await request<ConfigSubscriptionMutationData>('/api/config-subscriptions', {
        method: 'POST',
        body,
        requestId,
        protectedRequest: true,
      });
      return toConfigItem(data.config);
    },
    async rename(id: string, name: string): Promise<ConfigSubscription> {
      const data = await request<ConfigSubscriptionMutationData>(
        `/api/config-subscriptions/${encodeURIComponent(id)}/rename`,
        { method: 'POST', body: { name }, protectedRequest: true },
      );
      return toConfigItem(data.config);
    },
    async remove(id: string): Promise<void> {
      await request<ConfigSubscriptionDeleteData>(
        `/api/config-subscriptions/${encodeURIComponent(id)}`,
        { method: 'DELETE', body: { reason: 'user_deleted' }, protectedRequest: true },
      );
    },
  };

  return { mode: 'http', auth, sources, home, subscriptions };
}

export type { ApiIssuedLinkKind, ApiLinkClient };
