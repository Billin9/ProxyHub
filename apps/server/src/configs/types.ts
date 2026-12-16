import type {
  ConfigSubscriptionApiView,
  IssuedLinkId,
  RequestId,
} from '@proxyhub/contracts';
import type { LinkService } from '../links/service.ts';
import type { ProxyHubStorage } from '../storage/index.ts';

/** 单条模板上传请求体上限（模板本身限制 4 MiB，JSON 转义后留出余量）。 */
export const TEMPLATE_REQUEST_BODY_LIMIT = 16 * 1024 * 1024;

export interface ConfigServiceOptions {
  storage: ProxyHubStorage;
  linkService: LinkService;
  now?: () => string;
}

export interface ConfigWriteContext {
  requestId?: RequestId | null;
  createdAt?: string;
}

export interface ConfigMutationResult {
  config: ConfigSubscriptionApiView;
  replayed: boolean;
}

export interface ConfigDeleteResult {
  config: ConfigSubscriptionApiView;
  revokedLinkIds: IssuedLinkId[];
  alreadyDeleted: boolean;
  replayed: boolean;
}
