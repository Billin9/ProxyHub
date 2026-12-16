import type { DataDirLayout } from '../data-dir.ts';
import type { Database } from './database.ts';
import type { StorageFiles, StorageFs } from './files.ts';

export interface StorageCore {
  readonly layout: DataDirLayout;
  readonly db: Database;
  readonly files: StorageFiles;
  readonly fs: StorageFs;
}
