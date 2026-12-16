import { constants } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DATA_SUBDIRS, DB_FILENAME } from '@proxyhub/contracts';

/** 持久化目录布局；所有可恢复数据都位于 PROXYHUB_DATA_DIR 下。 */
export interface DataDirLayout {
  root: string;
  databaseFile: string;
  sources: string;
  templates: string;
  mihomo: string;
}

export function resolveDataDirLayout(root: string): DataDirLayout {
  return {
    root,
    databaseFile: path.join(root, DB_FILENAME),
    sources: path.join(root, 'sources'),
    templates: path.join(root, 'templates'),
    mihomo: path.join(root, 'mihomo'),
  };
}

/** 创建持久化目录及约定子目录，并确认根目录可读写；失败时抛出错误阻止服务启动。 */
export async function ensureDataDir(root: string): Promise<DataDirLayout> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const sub of DATA_SUBDIRS) {
    await mkdir(path.join(root, sub), { recursive: true, mode: 0o700 });
  }
  await access(root, constants.R_OK | constants.W_OK);
  return resolveDataDirLayout(root);
}
