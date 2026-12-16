import { createHash } from 'node:crypto';
import type { NodeKey, SourceId } from '@proxyhub/contracts';
import { isPlainObject } from './helpers.ts';

const NODE_KEY_DOMAIN = 'proxyhub:node-key:v1';
const MAX_CANONICAL_DEPTH = 32;
export const NODE_KEY_HEX_LENGTH = 64;
export const DISPLAY_NAME_SUFFIX_LENGTH = 6;

/** 参与身份摘要的规范化连接参数（不含显示名）。 */
export interface NodeConnectionSnapshot {
  readonly protocol: string;
  readonly server: string;
  readonly port: number;
  readonly params: Readonly<Record<string, unknown>>;
}

function canonicalize(value: unknown, depth: number): unknown {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new Error('连接参数嵌套层级超出上限');
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('连接参数包含非有限数值');
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined) continue;
      result[key] = canonicalize(item, depth + 1);
    }
    return result;
  }
  throw new Error('连接参数包含无法序列化的值');
}

/** 递归按键名排序，确保字段顺序不影响身份摘要。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value, 0));
}

/**
 * 生成节点稳定身份：来源 ID + 协议 + 服务器 + 端口 + 全部连接参数的 SHA-256 摘要。
 * 显示名不参与摘要；字段顺序不影响结果；任一连接参数变化都会形成新身份。
 */
export function computeNodeKey(sourceId: SourceId, connection: NodeConnectionSnapshot): NodeKey {
  const payload = canonicalJson({
    version: 1,
    sourceId,
    protocol: connection.protocol,
    server: connection.server,
    port: connection.port,
    params: connection.params,
  });
  return createHash('sha256')
    .update(`${NODE_KEY_DOMAIN}\n${payload}`, 'utf8')
    .digest('hex');
}

export interface NameableNode {
  readonly name: string;
  readonly nodeKey: NodeKey;
}

export type WithDisplayName<T extends NameableNode> = T & { displayName: string };

/**
 * 同名节点补稳定短后缀：后缀取自 nodeKey 前缀，与输入顺序无关。
 * 若短前缀碰撞则统一延长后缀，直到组内名称唯一（最多使用完整摘要）。
 */
export function assignDisplayNames<T extends NameableNode>(
  nodes: readonly T[],
): Array<WithDisplayName<T>> {
  if (nodes.length === 0) return [];

  const counts = new Map<string, number>();
  for (const node of nodes) {
    counts.set(node.name, (counts.get(node.name) ?? 0) + 1);
  }

  const hasDuplicate = nodes.some((node) => (counts.get(node.name) ?? 0) > 1);
  if (!hasDuplicate) {
    return nodes.map((node) => ({ ...node, displayName: node.name }));
  }

  let suffixLength = DISPLAY_NAME_SUFFIX_LENGTH;
  let proposals: string[] = [];
  for (;;) {
    proposals = nodes.map((node) => {
      if ((counts.get(node.name) ?? 0) <= 1) return node.name;
      const suffix = node.nodeKey.slice(0, suffixLength);
      return `${node.name} (${suffix})`;
    });
    const unique = new Set(proposals).size === proposals.length;
    if (unique || suffixLength >= NODE_KEY_HEX_LENGTH) break;
    suffixLength = Math.min(NODE_KEY_HEX_LENGTH, suffixLength + 2);
  }

  return nodes.map((node, index) => ({
    ...node,
    displayName: proposals[index] ?? node.name,
  }));
}
