import { randomUUID } from 'node:crypto';
import { accessSync, chmodSync, closeSync, constants, existsSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { DATA_SUBDIRS } from '@proxyhub/contracts';
import { resolveDataDirLayout, type DataDirLayout } from '../data-dir.ts';
import { AuthRepository } from './auth.ts';
import { ConfigRepository } from './configs.ts';
import type { StorageCore } from './core.ts';
import { Database, openRawDatabase } from './database.ts';
import { StorageError } from './errors.ts';
import { createNodeStorageFs, StorageFiles, type StorageFs } from './files.ts';
import { IdempotencyRepository } from './idempotency.ts';
import { LinkRepository } from './links.ts';
import { MetaRepository } from './meta.ts';
import { migrateDatabase, type MigrationResult } from './migrations.ts';
import { PreferencesRepository } from './preferences.ts';
import { PublishRecordRepository } from './publish-records.ts';
import { PublishingRepository } from './publishing.ts';
import { RecoveryRepository } from './recovery.ts';
import { SourceRepository } from './sources.ts';
import { TaskRequestRepository } from './task-requests.ts';
import { TaskRepository } from './tasks.ts';
import { TemplateRepository } from './templates.ts';

export * from './errors.ts';
export * from './publish-records.ts';
export * from './types.ts';
export { RecoveryRepository } from './recovery.ts';
export type { IsolateRecoveryInput, ReleaseRecoveryInput } from './recovery.ts';
export { CURRENT_SCHEMA_VERSION, migrateDatabase } from './migrations.ts';
export type { MigrationResult } from './migrations.ts';
export { createNodeStorageFs } from './files.ts';
export type { StorageFs } from './files.ts';
export { validateRawNodes } from './sources.ts';
export { validatePublishBatch } from './publishing.ts';

export interface OpenStorageOptions {
  /** 注入文件操作接口以测试写入失败；默认使用真实文件系统。 */
  fs?: StorageFs;
}

function ensureStorageDirsSync(root: string): DataDirLayout {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const sub of DATA_SUBDIRS) {
    mkdirSync(path.join(root, sub), { recursive: true, mode: 0o700 });
  }
  accessSync(root, constants.R_OK | constants.W_OK);
  return resolveDataDirLayout(root);
}

function ensureDatabaseFile(layout: DataDirLayout): void {
  if (!existsSync(layout.databaseFile)) {
    const fd = openSync(layout.databaseFile, 'a', 0o600);
    closeSync(fd);
  } else {
    try {
      chmodSync(layout.databaseFile, 0o600);
    } catch {
      // 权限收紧为尽力而为；目录本身应为 0700。
    }
  }
}

/**
 * 数据持久化门面：持有单个 SQLite 连接与数据卷文件访问；
 * 各组仓储均为短事务，写操作检查版本以避免旧任务覆盖新状态。
 */
export class ProxyHubStorage {
  private readonly core: StorageCore;

  readonly migration: MigrationResult;
  readonly sources: SourceRepository;
  readonly tasks: TaskRepository;
  readonly taskRequests: TaskRequestRepository;
  readonly publishing: PublishingRepository;
  readonly publishRecords: PublishRecordRepository;
  readonly auth: AuthRepository;
  readonly templates: TemplateRepository;
  readonly configs: ConfigRepository;
  readonly links: LinkRepository;
  readonly preferences: PreferencesRepository;
  readonly idempotency: IdempotencyRepository;
  readonly meta: MetaRepository;
  readonly recovery: RecoveryRepository;

  constructor(core: StorageCore, migration: MigrationResult) {
    this.core = core;
    this.migration = migration;
    this.sources = new SourceRepository(core);
    this.tasks = new TaskRepository(core);
    this.taskRequests = new TaskRequestRepository(core);
    this.publishing = new PublishingRepository(core);
    this.publishRecords = new PublishRecordRepository(core);
    this.auth = new AuthRepository(core);
    this.templates = new TemplateRepository(core);
    this.configs = new ConfigRepository(core);
    this.links = new LinkRepository(core);
    this.preferences = new PreferencesRepository(core);
    this.idempotency = new IdempotencyRepository(core);
    this.meta = new MetaRepository(core);
    this.recovery = new RecoveryRepository(core);
  }

  get dataDir(): string {
    return this.core.layout.root;
  }

  get databaseFile(): string {
    return this.core.layout.databaseFile;
  }

  /**
   * 短写事务入口：回调必须同步执行，期间不得等待网络探测或定时器。
   * 回调内的仓储调用自动加入同一事务（嵌套使用保存点），也可在回调内抛错整体回滚。
   */
  transaction<T>(fn: (tx: ProxyHubStorage) => T): T {
    return this.core.db.transaction(() => fn(this));
  }

  /** 短读事务入口：同一回调内读取到一致快照。 */
  read<T>(fn: (tx: ProxyHubStorage) => T): T {
    return this.core.db.read(() => fn(this));
  }

  /** 是否位于写事务内；用于要求“必须在调用方事务内执行”的联动撤销接口。 */
  isInTransaction(): boolean {
    return this.core.db.inTransaction;
  }

  close(): void {
    this.core.db.close();
  }
}

export function openStorage(dataDir: string, options: OpenStorageOptions = {}): ProxyHubStorage {
  const root = path.resolve(dataDir);
  let layout: DataDirLayout;
  try {
    layout = ensureStorageDirsSync(root);
  } catch (error) {
    throw new StorageError('STORAGE_WRITE_FAILED', '无法准备持久化目录', { cause: error });
  }

  ensureDatabaseFile(layout);
  const raw = openRawDatabase(layout.databaseFile);
  let migration: MigrationResult;
  try {
    migration = migrateDatabase(raw);
  } catch (error) {
    try {
      raw.close();
    } catch {
      // 忽略关闭失败。
    }
    throw error;
  }

  const db = new Database(raw);
  const fs = options.fs ?? createNodeStorageFs();
  const files = new StorageFiles(layout, fs);
  const core: StorageCore = { layout, db, files, fs };

  try {
    const metaRepo = new MetaRepository(core);
    if (metaRepo.getMeta('instance_id') === null) {
      db.transaction(() => {
        const existing = db.prepare('SELECT value FROM meta WHERE key = ?').get('instance_id');
        if (!existing) {
          db.prepare('INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)').run(
            'instance_id',
            randomUUID(),
            new Date().toISOString(),
          );
        }
      });
    }
  } catch (error) {
    db.close();
    throw error;
  }

  return new ProxyHubStorage(core, migration);
}

/** 独立建库/升级入口：只创建目录、应用迁移并关闭连接，不启动服务。 */
export function migrateStorage(dataDir: string): MigrationResult {
  const root = path.resolve(dataDir);
  let layout: DataDirLayout;
  try {
    layout = ensureStorageDirsSync(root);
  } catch (error) {
    throw new StorageError('STORAGE_WRITE_FAILED', '无法准备持久化目录', { cause: error });
  }
  ensureDatabaseFile(layout);
  const raw = openRawDatabase(layout.databaseFile);
  try {
    return migrateDatabase(raw);
  } finally {
    try {
      raw.close();
    } catch {
      // 忽略关闭失败。
    }
  }
}
