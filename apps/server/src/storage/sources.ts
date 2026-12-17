import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  SourceFetchState,
  SourceFetchStatus,
  SourceId,
  SourceListVersion,
  SourceSnapshot,
} from '@proxyhub/contracts';
import type { StorageCore } from './core.ts';
import {
  type Row,
  rowBool,
  rowInt,
  rowNullableString,
  rowString,
} from './database.ts';
import { StorageError } from './errors.ts';
import { sha256Hex } from './files.ts';
import { revokeLinkRow } from './links.ts';
import type {
  CreateSourceInput,
  DeleteSourceInput,
  DeleteSourceResult,
  JsonObject,
  RawNode,
  RawNodeList,
  RecordFetchFailureInput,
  ReplaceSourceListInput,
  ReplaceSourceListResult,
  SetSourceEnabledInput,
  SourceListMetadata,
  SourceRecord,
  StoredSourceList,
  UpdateSourceNameInput,
} from './types.ts';
import {
  assertInteger,
  assertJsonObject,
  assertNonEmptyString,
  assertSafeId,
  corruptError,
  normalizeIso,
  normalizeName,
  normalizeUrl,
  nowIso,
  parseJson,
  stringifyJson,
  validationError,
} from './validation.ts';

const FETCH_STATES: readonly SourceFetchState[] = [
  'never_fetched',
  'ok',
  'failed_using_cache',
  'failed_no_cache',
];

/** writeSourceList 生成的完整清单文件名。 */
const SOURCE_LIST_FILE_PATTERN =
  /^v([1-9]\d*)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;

function isFetchState(value: string): value is SourceFetchState {
  return (FETCH_STATES as readonly string[]).includes(value);
}

function mapSourceRow(row: Row): SourceRecord {
  const state = rowString(row, 'fetch_state');
  if (!isFetchState(state)) {
    throw corruptError('来源拉取状态无效');
  }
  const errorCode = rowNullableString(row, 'fetch_error_code');
  const errorMessage = rowNullableString(row, 'fetch_error_message');
  const fetchStatus: SourceFetchStatus = {
    state,
    usingCache: state === 'failed_using_cache',
    lastAttemptAt: rowNullableString(row, 'last_attempt_at'),
    lastSuccessAt: rowNullableString(row, 'last_success_at'),
    error: errorCode === null ? null : { code: errorCode, message: errorMessage ?? '' },
  };
  return {
    id: rowString(row, 'id'),
    name: rowString(row, 'name'),
    url: rowString(row, 'url'),
    enabled: rowBool(row, 'enabled'),
    listVersion: rowInt(row, 'list_version'),
    fetchStatus,
    createdAt: rowString(row, 'created_at'),
    updatedAt: rowString(row, 'updated_at'),
  };
}

function mapListMetadataRow(row: Row): { metadata: SourceListMetadata; filePath: string } {
  return {
    metadata: {
      sourceId: rowString(row, 'source_id'),
      listVersion: rowInt(row, 'list_version'),
      fetchedAt: rowString(row, 'fetched_at'),
      storedAt: rowString(row, 'stored_at'),
      nodeCount: rowInt(row, 'node_count'),
      sha256: rowString(row, 'sha256'),
      byteLength: rowInt(row, 'byte_length'),
    },
    filePath: rowString(row, 'file_path'),
  };
}

/** 校验完整节点清单；结构损坏或重复节点标识时整源拒收。 */
export function validateRawNodes(value: unknown): RawNode[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw validationError('节点清单不能为空');
  }
  const seen = new Set<string>();
  const nodes: RawNode[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw validationError('节点条目格式无效');
    }
    const record = item as Record<string, unknown>;
    const nodeKey = assertSafeId(record.nodeKey, '节点标识');
    if (seen.has(nodeKey)) {
      throw validationError('节点标识重复');
    }
    seen.add(nodeKey);

    if (typeof record.name !== 'string' || record.name.length === 0) {
      throw validationError('节点名称不能为空');
    }
    const name = record.name;
    if (typeof record.protocol !== 'string' || record.protocol.trim().length === 0) {
      throw validationError('节点协议不能为空');
    }
    const protocol = record.protocol.trim();
    if (typeof record.server !== 'string' || record.server.trim().length === 0) {
      throw validationError('节点服务器不能为空');
    }
    if (/[\u0000-\u001f\u007f]/.test(record.server)) {
      throw validationError('节点服务器包含无效字符');
    }
    const server = record.server;
    const port = assertInteger(record.port, '节点端口', { min: 1, max: 65535 });
    const connection = assertJsonObject(record.connection, '节点连接参数') as JsonObject;
    nodes.push({ nodeKey, name, protocol, server, port, connection });
  }
  return nodes;
}

interface SourceListEnvelope {
  format: 1;
  sourceId: SourceId;
  listVersion: SourceListVersion;
  fetchedAt: string;
  nodes: RawNode[];
}

function isFileMissing(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

export class SourceRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  createSource(input: CreateSourceInput): SourceRecord {
    const id = assertSafeId(input.id ?? randomUUID(), '来源标识');
    const name = normalizeName(input.name, '来源名称');
    const url = normalizeUrl(input.url, '订阅链接');
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      throw validationError('启用状态必须为布尔值');
    }
    const enabled = input.enabled ?? true;
    const createdAt = normalizeIso(input.createdAt ?? nowIso(), '创建时间');

    return this.core.db.transaction(() => {
      const existing = this.core.db.prepare('SELECT id FROM sources WHERE id = ?').get(id);
      if (existing) {
        throw new StorageError('ALREADY_EXISTS', '来源标识已存在');
      }
      this.core.db
        .prepare(
          `INSERT INTO sources (
            id, name, url, enabled, list_version, fetch_state,
            last_attempt_at, last_success_at, fetch_error_code, fetch_error_message,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, 0, 'never_fetched', NULL, NULL, NULL, NULL, ?, ?)`,
        )
        .run(id, name, url, enabled ? 1 : 0, createdAt, createdAt);
      return this.requireSourceRow(id);
    });
  }

  getSource(sourceId: SourceId): SourceRecord | null {
    const id = assertSafeId(sourceId, '来源标识');
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM sources WHERE id = ?').get(id);
      return row ? mapSourceRow(row) : null;
    });
  }

  getSourceSnapshot(sourceId: SourceId): SourceSnapshot | null {
    const source = this.getSource(sourceId);
    if (!source) return null;
    return { sourceId: source.id, listVersion: source.listVersion, enabled: source.enabled };
  }

  listSources(): SourceRecord[] {
    return this.core.db.read(() => {
      const rows = this.core.db.prepare('SELECT * FROM sources ORDER BY created_at ASC, id ASC').all();
      return rows.map(mapSourceRow);
    });
  }

  updateSourceName(input: UpdateSourceNameInput): SourceRecord {
    const sourceId = assertSafeId(input.sourceId, '来源标识');
    const name = normalizeName(input.name, '来源名称');
    const updatedAt = normalizeIso(input.updatedAt ?? nowIso(), '更新时间');

    return this.core.db.transaction(() => {
      const result = this.core.db
        .prepare('UPDATE sources SET name = ?, updated_at = ? WHERE id = ?')
        .run(name, updatedAt, sourceId);
      if (result.changes === 0) {
        throw new StorageError('NOT_FOUND', '订阅源不存在');
      }
      return this.requireSourceRow(sourceId);
    });
  }

  setSourceEnabled(input: SetSourceEnabledInput): SourceRecord {
    const sourceId = assertSafeId(input.sourceId, '来源标识');
    if (typeof input.enabled !== 'boolean') {
      throw validationError('启用状态必须为布尔值');
    }
    const updatedAt = normalizeIso(input.updatedAt ?? nowIso(), '更新时间');

    return this.core.db.transaction(() => {
      const result = this.core.db
        .prepare('UPDATE sources SET enabled = ?, updated_at = ? WHERE id = ?')
        .run(input.enabled ? 1 : 0, updatedAt, sourceId);
      if (result.changes === 0) {
        throw new StorageError('NOT_FOUND', '订阅源不存在');
      }
      return this.requireSourceRow(sourceId);
    });
  }

  replaceSourceList(input: ReplaceSourceListInput): ReplaceSourceListResult {
    const sourceId = assertSafeId(input.sourceId, '来源标识');
    const expectedListVersion = assertInteger(input.expectedListVersion, '期望清单版本', {
      min: 0,
    });
    const fetchedAt = normalizeIso(input.fetchedAt, '拉取时间');
    const storedAt = normalizeIso(input.storedAt ?? nowIso(), '保存时间');
    const nodes = validateRawNodes(input.nodes);
    const expectedUrl =
      input.expectedUrl === undefined ? undefined : normalizeUrl(input.expectedUrl, '订阅链接');
    const newUrl = input.newUrl === undefined ? undefined : normalizeUrl(input.newUrl, '新订阅链接');

    const precheck = this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM sources WHERE id = ?').get(sourceId);
      if (!row) throw new StorageError('NOT_FOUND', '订阅源不存在');
      const current = mapSourceRow(row);
      if (!current.enabled) {
        throw new StorageError('SOURCE_DISABLED', '订阅源已停用，拒收拉取结果');
      }
      if (current.listVersion !== expectedListVersion) {
        throw new StorageError('VERSION_CONFLICT', '节点清单版本已变化，拒绝旧任务写入');
      }
      if (expectedUrl !== undefined && current.url !== expectedUrl) {
        throw new StorageError('VERSION_CONFLICT', '订阅链接已变化，拒绝过期拉取结果');
      }
      if (
        current.fetchStatus.lastAttemptAt !== null &&
        fetchedAt < current.fetchStatus.lastAttemptAt
      ) {
        throw new StorageError('VERSION_CONFLICT', '拉取结果早于最近一次尝试，拒绝写入');
      }
      return current;
    });

    const nextVersion = precheck.listVersion + 1;
    const envelope: SourceListEnvelope = {
      format: 1,
      sourceId,
      listVersion: nextVersion,
      fetchedAt,
      nodes,
    };
    const content = stringifyJson(envelope, '节点清单');
    const written = this.core.files.writeSourceList(sourceId, nextVersion, content);

    let committed = false;
    try {
      const result = this.core.db.transaction(() => {
        this.core.db.onRollback(() => {
          this.core.files.removeAbsolute(written.absolutePath);
        });

        const row = this.core.db.prepare('SELECT * FROM sources WHERE id = ?').get(sourceId);
        if (!row) throw new StorageError('NOT_FOUND', '订阅源不存在');
        const current = mapSourceRow(row);
        if (!current.enabled) {
          throw new StorageError('SOURCE_DISABLED', '订阅源已停用，拒收拉取结果');
        }
        if (current.listVersion !== expectedListVersion) {
          throw new StorageError('VERSION_CONFLICT', '节点清单版本已变化，拒绝旧任务写入');
        }
        if (expectedUrl !== undefined && current.url !== expectedUrl) {
          throw new StorageError('VERSION_CONFLICT', '订阅链接已变化，拒绝过期拉取结果');
        }
        if (
          current.fetchStatus.lastAttemptAt !== null &&
          fetchedAt < current.fetchStatus.lastAttemptAt
        ) {
          throw new StorageError('VERSION_CONFLICT', '拉取结果早于最近一次尝试，拒绝写入');
        }

        const previousListRow = this.core.db
          .prepare('SELECT file_path FROM source_lists WHERE source_id = ?')
          .get(sourceId);
        const previousFilePath = previousListRow ? rowString(previousListRow, 'file_path') : null;

        const effectiveUrl = newUrl ?? current.url;
        this.core.db
          .prepare(
            `UPDATE sources
             SET list_version = ?, fetch_state = 'ok', last_attempt_at = ?, last_success_at = ?,
                 fetch_error_code = NULL, fetch_error_message = NULL, url = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(nextVersion, fetchedAt, fetchedAt, effectiveUrl, storedAt, sourceId);

        this.core.db
          .prepare(
            `INSERT INTO source_lists (
               source_id, list_version, fetched_at, stored_at, node_count,
               sha256, byte_length, file_path
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(source_id) DO UPDATE SET
               list_version = excluded.list_version,
               fetched_at = excluded.fetched_at,
               stored_at = excluded.stored_at,
               node_count = excluded.node_count,
               sha256 = excluded.sha256,
               byte_length = excluded.byte_length,
               file_path = excluded.file_path`,
          )
          .run(
            sourceId,
            nextVersion,
            fetchedAt,
            storedAt,
            nodes.length,
            written.sha256,
            written.byteLength,
            written.relativePath,
          );

        if (previousFilePath !== null && previousFilePath !== written.relativePath) {
          this.core.db.onCommit(() => {
            this.core.files.removeRelative(previousFilePath);
          });
        }

        return {
          source: this.requireSourceRow(sourceId),
          list: {
            sourceId,
            listVersion: nextVersion,
            fetchedAt,
            storedAt,
            nodeCount: nodes.length,
            sha256: written.sha256,
            byteLength: written.byteLength,
          },
          previousListVersion: current.listVersion,
        };
      });
      committed = true;
      return result;
    } catch (error) {
      if (!committed) {
        this.core.files.removeAbsolute(written.absolutePath);
      }
      throw error;
    }
  }

  recordFetchFailure(input: RecordFetchFailureInput): SourceRecord {
    const sourceId = assertSafeId(input.sourceId, '来源标识');
    const expectedListVersion = assertInteger(input.expectedListVersion, '期望清单版本', {
      min: 0,
    });
    const attemptAt = normalizeIso(input.attemptAt, '尝试时间');
    if (input.error === null || typeof input.error !== 'object') {
      throw validationError('失败信息格式无效');
    }
    const errorCode = assertNonEmptyString(input.error.code, '错误码');
    const errorMessage = assertNonEmptyString(input.error.message, '错误信息');

    return this.core.db.transaction(() => {
      const row = this.core.db.prepare('SELECT * FROM sources WHERE id = ?').get(sourceId);
      if (!row) throw new StorageError('NOT_FOUND', '订阅源不存在');
      const current = mapSourceRow(row);
      if (!current.enabled) {
        throw new StorageError('SOURCE_DISABLED', '订阅源已停用，忽略拉取结果');
      }
      if (current.listVersion !== expectedListVersion) {
        throw new StorageError('VERSION_CONFLICT', '节点清单版本已变化，拒绝旧任务写入');
      }
      if (current.fetchStatus.lastAttemptAt !== null && attemptAt < current.fetchStatus.lastAttemptAt) {
        throw new StorageError('VERSION_CONFLICT', '拉取结果早于最近一次尝试，拒绝写入');
      }

      const state: SourceFetchState =
        current.listVersion > 0 ? 'failed_using_cache' : 'failed_no_cache';
      this.core.db
        .prepare(
          `UPDATE sources
           SET fetch_state = ?, last_attempt_at = ?, fetch_error_code = ?, fetch_error_message = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(state, attemptAt, errorCode, errorMessage, attemptAt, sourceId);
      return this.requireSourceRow(sourceId);
    });
  }

  getSourceList(sourceId: SourceId): StoredSourceList | null {
    const id = assertSafeId(sourceId, '来源标识');
    return this.readListSnapshot(id);
  }

  getSourceListVersion(sourceId: SourceId, listVersion: SourceListVersion): StoredSourceList {
    const id = assertSafeId(sourceId, '来源标识');
    const version = assertInteger(listVersion, '清单版本', { min: 1 });
    const list = this.readListSnapshot(id, version);
    if (!list) {
      throw new StorageError('NOT_FOUND', '该来源没有可用的节点清单');
    }
    return list;
  }

  getSourceListMetadata(sourceId: SourceId): SourceListMetadata | null {
    const id = assertSafeId(sourceId, '来源标识');
    return this.core.db.read(() => {
      const row = this.core.db
        .prepare('SELECT * FROM source_lists WHERE source_id = ?')
        .get(id);
      return row ? mapListMetadataRow(row).metadata : null;
    });
  }

  /**
   * 启动核对时清理断电遗留的完整孤儿清单文件（例如 rename 成功但事务未提交）。
   * 只删除同时满足以下条件的文件：位于元数据一致的来源目录、文件名符合 writeSourceList 规则、
   * 未被 source_lists.file_path 引用、且内容完整匹配该来源与版本；引用文件、临时文件、
   * 元数据不一致目录及无法解析的文件一律保留。清理失败不影响调用方。
   */
  pruneOrphanListFiles(): string[] {
    const { layout, files } = this.core;
    let referenced: Set<string>;
    let verifiableSources: Set<string>;
    let candidates: string[];
    try {
      const snapshot = this.core.db.read(() => ({
        sourceRows: this.core.db.prepare('SELECT id, list_version FROM sources').all(),
        listRows: this.core.db
          .prepare('SELECT source_id, list_version, file_path FROM source_lists')
          .all(),
      }));
      const sourceVersions = new Map<string, number>();
      for (const row of snapshot.sourceRows) {
        sourceVersions.set(rowString(row, 'id'), rowInt(row, 'list_version'));
      }
      const listVersions = new Map<string, number>();
      const invalidListPaths = new Set<string>();
      referenced = new Set<string>();
      for (const row of snapshot.listRows) {
        const sourceId = rowString(row, 'source_id');
        listVersions.set(sourceId, rowInt(row, 'list_version'));
        const storedPath = rowString(row, 'file_path');
        const storedSegments = storedPath.split(/[\\/]+/);
        if (
          storedPath.length === 0 ||
          path.isAbsolute(storedPath) ||
          storedSegments.some((segment) => segment.length === 0 || segment === '..')
        ) {
          invalidListPaths.add(sourceId);
          continue;
        }
        referenced.add(path.resolve(layout.root, ...storedSegments));
      }
      verifiableSources = new Set<string>();
      for (const [sourceId, listVersion] of sourceVersions) {
        const metaVersion = listVersions.get(sourceId);
        if (
          !invalidListPaths.has(sourceId) &&
          (listVersion === 0 ? metaVersion === undefined : metaVersion === listVersion)
        ) {
          verifiableSources.add(sourceId);
        }
      }
      candidates = files.listFilesRecursive('sources');
    } catch {
      return [];
    }

    const removed: string[] = [];
    for (const absolutePath of candidates) {
      const relativeToSources = path.relative(layout.sources, absolutePath);
      const segments = relativeToSources.split(path.sep);
      if (segments.length !== 2) continue;
      const [sourceId, fileName] = segments;
      if (!sourceId || !fileName || !verifiableSources.has(sourceId)) continue;
      const match = SOURCE_LIST_FILE_PATTERN.exec(fileName);
      if (!match) continue;
      const listVersion = Number(match[1]);
      if (!Number.isSafeInteger(listVersion) || listVersion < 1) continue;
      const resolved = path.resolve(absolutePath);
      if (referenced.has(resolved)) continue;
      const relativePath = path.relative(layout.root, resolved);
      if (relativePath.length === 0 || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        continue;
      }
      try {
        const parsed = JSON.parse(files.readText(relativePath)) as unknown;
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const envelope = parsed as Record<string, unknown>;
        if (
          envelope.format !== 1 ||
          envelope.sourceId !== sourceId ||
          envelope.listVersion !== listVersion ||
          typeof envelope.fetchedAt !== 'string'
        ) {
          continue;
        }
        validateRawNodes(envelope.nodes);
        files.removeRelative(relativePath);
        removed.push(relativePath);
      } catch {
        // 读取、解析或删除失败时保留原文件，不阻断启动。
      }
    }
    return removed.sort();
  }

  deleteSource(input: DeleteSourceInput): DeleteSourceResult {
    const sourceId = assertSafeId(input.sourceId, '来源标识');
    const revokedAt = normalizeIso(input.revokedAt ?? nowIso(), '删除时间');
    const reason =
      input.reason === undefined
        ? 'source_deleted'
        : assertNonEmptyString(input.reason, '删除原因');
    const requestId =
      input.requestId === undefined || input.requestId === null
        ? null
        : assertNonEmptyString(input.requestId, '请求标识');

    return this.core.db.transaction(() => {
      const row = this.core.db.prepare('SELECT * FROM sources WHERE id = ?').get(sourceId);
      if (!row) {
        return { sourceId, deleted: false, revokedLinkIds: [] };
      }

      const linkRows = this.core.db
        .prepare(
          `SELECT id FROM issued_links
           WHERE source_id = ? AND revoked_at IS NULL
           ORDER BY created_at ASC, id ASC`,
        )
        .all(sourceId);
      const revokedLinkIds: string[] = [];
      for (const linkRow of linkRows) {
        const linkId = rowString(linkRow, 'id');
        const revoked = revokeLinkRow(this.core, linkId, revokedAt, reason, requestId);
        if (revoked) revokedLinkIds.push(revoked.id);
      }

      this.core.db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
      this.core.db.onCommit(() => {
        this.core.files.removeSourceDir(sourceId);
      });

      return { sourceId, deleted: true, revokedLinkIds };
    });
  }

  private requireSourceRow(sourceId: string): SourceRecord {
    const row = this.core.db.prepare('SELECT * FROM sources WHERE id = ?').get(sourceId);
    if (!row) {
      throw new StorageError('NOT_FOUND', '订阅源不存在');
    }
    return mapSourceRow(row);
  }

  private readListSnapshot(
    sourceId: SourceId,
    expectedVersion?: SourceListVersion,
  ): StoredSourceList | null {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const snapshot = this.core.db.read(() => {
        const sourceRow = this.core.db.prepare('SELECT * FROM sources WHERE id = ?').get(sourceId);
        if (!sourceRow) return null;
        const listVersion = rowInt(sourceRow, 'list_version');
        if (expectedVersion !== undefined && listVersion !== expectedVersion) {
          throw new StorageError('VERSION_CONFLICT', '节点清单版本已更新，拒绝旧任务读取');
        }
        const metaRow = this.core.db
          .prepare('SELECT * FROM source_lists WHERE source_id = ?')
          .get(sourceId);
        if (!metaRow) {
          if (listVersion === 0) return null;
          throw corruptError('来源版本与节点清单记录不一致');
        }
        const mapped = mapListMetadataRow(metaRow);
        if (mapped.metadata.listVersion !== listVersion) {
          throw corruptError('来源版本与节点清单记录不一致');
        }
        if (mapped.metadata.sourceId !== sourceId) {
          throw corruptError('来源节点清单归属不一致');
        }
        return mapped;
      });

      if (snapshot === null) return null;

      try {
        const buffer = this.core.files.readBytes(snapshot.filePath);
        if (buffer.length !== snapshot.metadata.byteLength) {
          throw corruptError('原始节点清单长度校验失败');
        }
        if (sha256Hex(buffer) !== snapshot.metadata.sha256) {
          throw corruptError('原始节点清单摘要校验失败');
        }
        const parsed = parseJson(buffer.toString('utf8'), '原始节点清单');
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw corruptError('原始节点清单格式损坏');
        }
        const envelope = parsed as Record<string, unknown>;
        if (envelope.format !== 1) {
          throw corruptError('原始节点清单格式版本无效');
        }
        if (envelope.sourceId !== sourceId) {
          throw corruptError('原始节点清单来源不匹配');
        }
        if (envelope.listVersion !== snapshot.metadata.listVersion) {
          throw corruptError('原始节点清单版本不匹配');
        }
        if (typeof envelope.fetchedAt !== 'string') {
          throw corruptError('原始节点清单拉取时间无效');
        }
        const fetchedAt = normalizeIso(envelope.fetchedAt, '拉取时间');
        if (fetchedAt !== snapshot.metadata.fetchedAt) {
          throw corruptError('原始节点清单拉取时间不一致');
        }
        const nodes = validateRawNodes(envelope.nodes);
        if (nodes.length !== snapshot.metadata.nodeCount) {
          throw corruptError('原始节点清单节点数量不一致');
        }
        const list: RawNodeList = {
          sourceId,
          listVersion: snapshot.metadata.listVersion,
          fetchedAt,
          nodes,
        };
        return { ...snapshot.metadata, nodes: list.nodes };
      } catch (error) {
        if (isFileMissing(error) && attempt < 15) {
          // 可能恰逢其他连接原子替换并清理旧文件，重新读取当前版本指针。
          continue;
        }
        if (error instanceof StorageError) throw error;
        throw new StorageError('STORAGE_READ_FAILED', '读取原始节点清单失败', { cause: error });
      }
    }
    throw new StorageError('STORAGE_READ_FAILED', '读取原始节点清单失败');
  }
}
