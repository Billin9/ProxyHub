import { randomUUID } from 'node:crypto';
import type { NodeRef, PublishBatchDecision, SourceId } from '@proxyhub/contracts';
import type {
  ProxyHubStorage,
  PublishedNode,
  PublishedRegion,
  RawNode,
  ReplaceSourceListResult,
} from '../src/storage/index.ts';
import { LinkService, type LinkServiceOptions } from '../src/links/index.ts';
import { T0, makeBatch, makePublishedNode } from './storage-test-helpers.ts';

export const BASE_URL = 'https://proxyhub.example.com';

export function newRequestId(): string {
  return randomUUID();
}

export interface RawNodeSpec {
  protocol?: 'ss' | 'trojan';
  server?: string;
  port?: number;
  extra?: Record<string, unknown>;
}

/** 生成可用于 Clash/QX/Shadowrocket 转换的脱敏节点；nodeKey 由调用方显式指定。 */
export function makeRawNode(nodeKey: string, name: string, spec: RawNodeSpec = {}): RawNode {
  const protocol = spec.protocol ?? 'ss';
  const server = spec.server ?? `${nodeKey}.example.com`;
  const port = spec.port ?? 443;
  const base: Record<string, unknown> =
    protocol === 'trojan'
      ? {
          name,
          type: 'trojan',
          server,
          port,
          password: `secret-${nodeKey}`,
          sni: server,
        }
      : {
          name,
          type: 'ss',
          server,
          port,
          cipher: 'aes-128-gcm',
          password: `secret-${nodeKey}`,
        };
  const connection = { ...base, ...(spec.extra ?? {}) } as RawNode['connection'];
  return { nodeKey, name, protocol, server, port, connection };
}

export function createSourceWithNodes(
  storage: ProxyHubStorage,
  sourceId: SourceId,
  name: string,
  nodes: RawNode[],
  options: { createdAt?: string; fetchedAt?: string; url?: string } = {},
): ReplaceSourceListResult {
  const createdAt = options.createdAt ?? T0;
  storage.sources.createSource({
    id: sourceId,
    name,
    url: options.url ?? `https://${sourceId}.example.com/subscription`,
    createdAt,
  });
  return storage.sources.replaceSourceList({
    sourceId,
    expectedListVersion: 0,
    fetchedAt: options.fetchedAt ?? T0,
    storedAt: options.fetchedAt ?? T0,
    nodes,
  });
}

export function replaceSourceNodes(
  storage: ProxyHubStorage,
  sourceId: SourceId,
  nodes: RawNode[],
  options: { expectedListVersion: number; fetchedAt: string; newUrl?: string },
): ReplaceSourceListResult {
  return storage.sources.replaceSourceList({
    sourceId,
    expectedListVersion: options.expectedListVersion,
    fetchedAt: options.fetchedAt,
    storedAt: options.fetchedAt,
    nodes,
    newUrl: options.newUrl,
  });
}

export interface PublishNodeSpec {
  sourceId: SourceId;
  nodeKey: string;
  listVersion?: number;
  name?: string;
  egressIp?: string;
  latencyMs?: number;
  origin?: PublishedNode['origin'];
  confirmedAt?: string;
}

export interface PublishRegionSpec {
  regionCode: string;
  nodes: PublishNodeSpec[];
}

export function publishRegions(
  storage: ProxyHubStorage,
  batchId: string,
  regions: PublishRegionSpec[],
  options: {
    decision?: PublishBatchDecision;
    taskId?: string;
    generatedAt?: string;
    publishedAt?: string;
  } = {},
) {
  const decision =
    options.decision ?? (regions.length === 0 ? 'all_rejected' : 'published_new');
  const publishedRegions: PublishedRegion[] = regions.map((region) => ({
    regionCode: region.regionCode,
    nodes: region.nodes.map((node, index) =>
      makePublishedNode(node.sourceId, node.listVersion ?? 1, node.nodeKey, {
        name: node.name ?? node.nodeKey,
        egressIp: node.egressIp ?? `203.0.113.${10 + index}`,
        regionCode: region.regionCode,
        latencyMs: node.latencyMs ?? 45 + index,
        origin: node.origin ?? 'current_round',
        confirmedAt: node.confirmedAt ?? T0,
      }),
    ),
  }));
  const generation = storage.publishing.getDistribution().generation;
  const batch = makeBatch({
    id: batchId,
    taskId: options.taskId ?? `task-${batchId}`,
    decision,
    generatedAt: options.generatedAt ?? T0,
    ...(options.publishedAt === undefined ? {} : { publishedAt: options.publishedAt }),
    regions: publishedRegions,
  });
  return storage.publishing.commitPublishBatch({ expectedGeneration: generation, batch });
}

export function createLinkService(
  storage: ProxyHubStorage,
  options: LinkServiceOptions = {},
): LinkService {
  return new LinkService(storage, { baseUrl: BASE_URL, ...options });
}

export function nodeRef(sourceId: SourceId, nodeKey: string, listVersion = 1): NodeRef {
  return { sourceId, nodeKey, listVersion };
}

export function decodeBase64Text(body: string | Uint8Array): string {
  return Buffer.from(Buffer.from(body).toString('utf8').trim(), 'base64').toString('utf8');
}
