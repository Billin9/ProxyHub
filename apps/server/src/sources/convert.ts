import type { NodeKey, SourceId } from '@proxyhub/contracts';
import { computeNodeKey } from '../nodes/identity.ts';
import { StorageError, validateRawNodes, type JsonObject, type RawNode } from '../storage/index.ts';
import type { ParsedSubscription, ParsedSubscriptionNode, SubscriptionError } from '../subscription/index.ts';
import type { SourceFailureInfo } from './types.ts';

const BASE_NODE_FIELDS = new Set(['name', 'type', 'server', 'port']);

/** 构建原始清单时的校验失败；由服务层转换为拉取失败并保留旧缓存。 */
export class SourceListBuildError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SourceListBuildError';
    this.code = code;
  }
}

function normalizeNodeServer(server: string): string {
  let normalized = server.trim();
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1);
  }
  return normalized.toLowerCase();
}

function connectionParamsOf(node: ParsedSubscriptionNode): JsonObject {
  const params: JsonObject = {};
  for (const [key, value] of Object.entries(node.params)) {
    if (BASE_NODE_FIELDS.has(key)) continue;
    if (value === undefined) continue;
    Object.defineProperty(params, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return params;
}

/**
 * 将 PH05 解析出的完整节点清单转换为可持久化的原始节点并生成稳定 nodeKey。
 *
 * - 保留全部节点（包括协议不兼容项），供后续静态判定与复测；
 * - nodeKey 仅由来源 ID + 连接参数（协议、服务器、端口及 name 以外的其他参数）摘要生成，
 *   与显示名、清单版本无关，仅改名保持身份；
 * - connection 保存协议、服务器、端口与全部连接参数（不含显示名）；
 * - 同一来源清单中连接参数完全相同的多条节点（名称不参与身份）按确定性规则去重：
 *   **保留最后一条**（部分 provider 会在清单前部放置流量/到期信息等占位节点，最后一条才是
 *   实际节点；例如 `示例节点` 与占位项连接身份相同而显示名不同），保留项按最后
 *   出现位置排序；去重不改变单节点 nodeKey 语义；
 * - 空清单或存储层不接受的字段整源拒收。
 */
export function buildRawNodes(
  sourceId: SourceId,
  subscription: ParsedSubscription,
): RawNode[] {
  if (!Array.isArray(subscription.nodes) || subscription.nodes.length === 0) {
    throw new SourceListBuildError('empty_list', '订阅清单为空');
  }

  const prepared: Array<{
    readonly nodeKey: NodeKey;
    readonly name: string;
    readonly protocol: string;
    readonly server: string;
    readonly port: number;
    readonly connection: JsonObject;
  }> = [];

  for (const node of subscription.nodes) {
    const protocol = node.type.trim().toLowerCase();
    const server = normalizeNodeServer(node.server);
    const port = node.port;
    const name = node.name.trim();
    if (name.length === 0) {
      throw new SourceListBuildError('invalid_list', '订阅清单存在缺少名称的节点');
    }
    const connectionParams = connectionParamsOf(node);
    const nodeKey = computeNodeKey(sourceId, {
      protocol,
      server,
      port,
      params: connectionParams,
    });

    // 协议字段沿用 Clash 订阅原文的 type 键，便于还原完整连接参数。
    const connection: JsonObject = {
      type: protocol,
      server,
      port,
      ...connectionParams,
    };
    prepared.push({
      nodeKey,
      name,
      protocol,
      server,
      port,
      connection,
    });
  }

  // 连接身份重复时保留最后一条；只保留每个 nodeKey 最后一次出现的条目，顺序按最后出现位置。
  const lastIndexByKey = new Map<NodeKey, number>();
  prepared.forEach((item, index) => {
    lastIndexByKey.set(item.nodeKey, index);
  });
  const nodes: RawNode[] = prepared
    .filter((item, index) => lastIndexByKey.get(item.nodeKey) === index)
    .map(({ nodeKey, name, protocol, server, port, connection }) => ({
      nodeKey,
      name,
      protocol,
      server,
      port,
      connection,
    }));

  try {
    return validateRawNodes(nodes);
  } catch (error) {
    if (error instanceof StorageError && error.code === 'VALIDATION_ERROR') {
      throw new SourceListBuildError('invalid_list', error.message);
    }
    throw error;
  }
}

/** 将 PH05 订阅错误转换为安全的失败信息；只附带状态码/字段名等非敏感细节。 */
export function mapSubscriptionFailure(error: SubscriptionError): SourceFailureInfo {
  let message = error.message;
  const details = error.details;
  if (error.code === 'http_error' && typeof details?.status === 'number') {
    message = `${message}（HTTP ${details.status}）`;
  } else if (error.code === 'incomplete_node' && typeof details?.field === 'string') {
    message = `${message}（字段：${details.field}）`;
  }
  return { code: error.code, message };
}

export function isStorageWriteFailure(error: unknown): error is StorageError {
  return error instanceof StorageError && error.code === 'STORAGE_WRITE_FAILED';
}

/** 将构建原始清单时的异常转换为失败信息；非清单错误继续抛出。 */
export function failureFromListBuild(error: unknown): SourceFailureInfo {
  if (error instanceof SourceListBuildError) {
    return { code: error.code, message: error.message };
  }
  throw error;
}

export function diffNodeKeys(
  previous: readonly NodeKey[],
  next: readonly NodeKey[],
): { removed: NodeKey[]; added: NodeKey[] } {
  const previousSet = new Set(previous);
  const nextSet = new Set(next);
  return {
    removed: previous.filter((key) => !nextSet.has(key)),
    added: next.filter((key) => !previousSet.has(key)),
  };
}
