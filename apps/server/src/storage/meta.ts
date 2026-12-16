import type { StorageCore } from './core.ts';
import { rowString } from './database.ts';
import type { MetaRecord } from './types.ts';
import { assertNonEmptyString, normalizeIso, nowIso } from './validation.ts';

export class MetaRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  getMeta(key: string): MetaRecord | null {
    const normalizedKey = assertNonEmptyString(key, '元数据键');
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM meta WHERE key = ?').get(normalizedKey);
      if (!row) return null;
      return {
        key: normalizedKey,
        value: rowString(row, 'value'),
        updatedAt: rowString(row, 'updated_at'),
      };
    });
  }

  setMeta(input: { key: string; value: string; updatedAt?: string }): MetaRecord {
    const key = assertNonEmptyString(input.key, '元数据键');
    const value = assertNonEmptyString(input.value, '元数据值');
    const updatedAt = normalizeIso(input.updatedAt ?? nowIso(), '更新时间');
    return this.core.db.transaction(() => {
      this.core.db
        .prepare(
          `INSERT INTO meta (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value = excluded.value,
             updated_at = excluded.updated_at`,
        )
        .run(key, value, updatedAt);
      const record = this.getMeta(key);
      if (!record) throw new Error('元数据写入后缺失');
      return record;
    });
  }

  /** 数据卷实例标识；旧备份恢复时可与宿主机可信记录比对，但不会自动解除隔离。 */
  getInstanceId(): string {
    const record = this.getMeta('instance_id');
    if (!record) {
      throw new Error('数据卷实例标识缺失');
    }
    return record.value;
  }
}
