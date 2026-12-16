import { randomUUID } from 'node:crypto';
import type { StorageCore } from './core.ts';
import {
  type Row,
  rowInt,
  rowString,
} from './database.ts';
import { StorageError } from './errors.ts';
import { sha256Hex } from './files.ts';
import type {
  ClientKind,
  CreateTemplateVersionInput,
  TemplateVersionRecord,
} from './types.ts';
import {
  assertSafeId,
  corruptError,
  normalizeIso,
  normalizeName,
  nowIso,
  validationError,
} from './validation.ts';

export const CLIENT_KINDS: readonly ClientKind[] = ['clash', 'qx'];

export function assertClientKind(value: unknown, label = '客户端'): ClientKind {
  if (value !== 'clash' && value !== 'qx') {
    throw validationError(`${label}必须为 Clash 或 QX`);
  }
  return value;
}

function mapTemplateRow(row: Row): TemplateVersionRecord {
  const client = rowString(row, 'client');
  if (client !== 'clash' && client !== 'qx') {
    throw corruptError('模板客户端类型损坏');
  }
  return {
    id: rowString(row, 'id'),
    client,
    filename: rowString(row, 'filename'),
    sha256: rowString(row, 'sha256'),
    byteLength: rowInt(row, 'byte_length'),
    createdAt: rowString(row, 'created_at'),
  };
}

function normalizeContent(content: unknown): Buffer {
  if (typeof content === 'string') {
    return Buffer.from(content, 'utf8');
  }
  if (content instanceof Uint8Array) {
    return Buffer.from(content);
  }
  throw validationError('模板内容必须为文本或字节数组');
}

/** 模板版本只追加、不覆盖；内容文件位于数据卷 templates/ 下。 */
export class TemplateRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  createTemplateVersion(input: CreateTemplateVersionInput): TemplateVersionRecord {
    const id = assertSafeId(input.id ?? randomUUID(), '模板版本标识');
    const client = assertClientKind(input.client);
    const filename = normalizeName(input.filename, '模板文件名');
    const createdAt = normalizeIso(input.createdAt ?? nowIso(), '创建时间');
    const bytes = normalizeContent(input.content);
    if (bytes.length === 0) {
      throw validationError('模板内容不能为空');
    }

    if (this.getTemplateVersion(id) !== null) {
      throw new StorageError('ALREADY_EXISTS', '模板版本标识已存在');
    }

    const written = this.core.files.writeTemplateFile(id, bytes);
    let committed = false;
    try {
      const result = this.core.db.transaction(() => {
        this.core.db.onRollback(() => {
          this.core.files.removeAbsolute(written.absolutePath);
        });
        if (this.core.db.prepare('SELECT id FROM template_versions WHERE id = ?').get(id)) {
          throw new StorageError('ALREADY_EXISTS', '模板版本标识已存在');
        }
        this.core.db
          .prepare(
            `INSERT INTO template_versions (
               id, client, filename, sha256, byte_length, file_path, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            client,
            filename,
            written.sha256,
            written.byteLength,
            written.relativePath,
            createdAt,
          );
        return this.requireTemplateVersion(id);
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

  getTemplateVersion(templateVersionId: string): TemplateVersionRecord | null {
    const id = assertSafeId(templateVersionId, '模板版本标识');
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM template_versions WHERE id = ?').get(id);
      return row ? mapTemplateRow(row) : null;
    });
  }

  listTemplateVersions(options: { client?: ClientKind } = {}): TemplateVersionRecord[] {
    return this.core.db.read(() => {
      if (options.client !== undefined) {
        const client = assertClientKind(options.client);
        const rows = this.core.db
          .prepare('SELECT * FROM template_versions WHERE client = ? ORDER BY created_at DESC, rowid DESC')
          .all(client);
        return rows.map(mapTemplateRow);
      }
      const rows = this.core.db
        .prepare('SELECT * FROM template_versions ORDER BY created_at DESC, rowid DESC')
        .all();
      return rows.map(mapTemplateRow);
    });
  }

  /** 读取模板原始字节并核对摘要，保证 BOM、换行与空白逐字保留。 */
  getTemplateContent(templateVersionId: string): Uint8Array {
    const id = assertSafeId(templateVersionId, '模板版本标识');
    const row = this.core.db.read(() =>
      this.core.db.prepare('SELECT * FROM template_versions WHERE id = ?').get(id),
    );
    if (!row) {
      throw new StorageError('NOT_FOUND', '模板版本不存在');
    }
    const filePath = rowString(row, 'file_path');
    const expectedSha = rowString(row, 'sha256');
    const expectedLength = rowInt(row, 'byte_length');
    let buffer: Buffer;
    try {
      buffer = this.core.files.readBytes(filePath);
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw corruptError('模板内容文件缺失或无法读取', error);
    }
    if (buffer.length !== expectedLength || sha256Hex(buffer) !== expectedSha) {
      throw corruptError('模板内容摘要校验失败');
    }
    return buffer;
  }

  private requireTemplateVersion(templateVersionId: string): TemplateVersionRecord {
    const row = this.core.db
      .prepare('SELECT * FROM template_versions WHERE id = ?')
      .get(templateVersionId);
    if (!row) throw new StorageError('NOT_FOUND', '模板版本不存在');
    return mapTemplateRow(row);
  }
}
