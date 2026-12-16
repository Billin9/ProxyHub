import { DEFAULT_REGION_LIMIT, isValidRegionLimit } from '@proxyhub/contracts';
import type { StorageCore } from './core.ts';
import { type Row, rowInt, rowString } from './database.ts';
import type { HomePreferencesRecord, SetHomeRegionLimitInput } from './types.ts';
import { corruptError, normalizeIso, nowIso, validationError } from './validation.ts';

function mapPreferencesRow(row: Row): HomePreferencesRecord {
  const regionLimit = rowInt(row, 'region_limit');
  if (!isValidRegionLimit(regionLimit)) {
    throw corruptError('首页偏好地区上限损坏');
  }
  return { regionLimit, updatedAt: rowString(row, 'updated_at') };
}

export class PreferencesRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  /** 首页只保存个人偏好；未设置时返回默认每地区上限 5。 */
  getHomePreferences(): HomePreferencesRecord {
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM home_preferences WHERE id = 1').get();
      if (!row) {
        return { regionLimit: DEFAULT_REGION_LIMIT, updatedAt: null };
      }
      return mapPreferencesRow(row);
    });
  }

  /** 只写首页偏好单行，不读取或改写配置订阅列表和其他记录。 */
  setHomeRegionLimit(input: SetHomeRegionLimitInput): HomePreferencesRecord {
    if (!isValidRegionLimit(input.regionLimit)) {
      throw validationError('每地区上限必须为正整数且可被安全表示');
    }
    const regionLimit = input.regionLimit;
    const updatedAt = normalizeIso(input.updatedAt ?? nowIso(), '更新时间');
    return this.core.db.transaction(() => {
      this.core.db
        .prepare(
          `INSERT INTO home_preferences (id, region_limit, updated_at)
           VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             region_limit = excluded.region_limit,
             updated_at = excluded.updated_at`,
        )
        .run(regionLimit, updatedAt);
      const row = this.core.db.prepare('SELECT * FROM home_preferences WHERE id = 1').get();
      if (!row) throw corruptError('首页偏好写入后缺失');
      return mapPreferencesRow(row);
    });
  }
}
