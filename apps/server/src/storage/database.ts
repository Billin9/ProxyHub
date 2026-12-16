import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite';
import { StorageError } from './errors.ts';
import { corruptError } from './validation.ts';

export type Row = Record<string, SQLOutputValue>;

interface TransactionFrame {
  commitHooks: Array<() => void>;
  rollbackHooks: Array<() => void>;
  savepoint: string | null;
}

function isThenable(value: unknown): boolean {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  return typeof (value as { then?: unknown }).then === 'function';
}

function runHooks(hooks: Array<() => void>): void {
  for (let index = hooks.length - 1; index >= 0; index -= 1) {
    const hook = hooks[index];
    if (!hook) continue;
    try {
      hook();
    } catch {
      // 清理钩子为尽力而为；失败不影响已提交或已回滚的数据一致性。
    }
  }
}

export function wrapWriteError(error: unknown, message: string): StorageError {
  if (error instanceof StorageError) return error;
  return new StorageError('STORAGE_WRITE_FAILED', message, { cause: error });
}

export function wrapReadError(error: unknown, message: string): StorageError {
  if (error instanceof StorageError) return error;
  return new StorageError('STORAGE_READ_FAILED', message, { cause: error });
}

export function rowString(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw corruptError(`数据库记录字段 ${column} 无效`);
  }
  return value;
}

export function rowNullableString(row: Row, column: string): string | null {
  const value = row[column];
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw corruptError(`数据库记录字段 ${column} 无效`);
  }
  return value;
}

export function rowInt(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw corruptError(`数据库记录字段 ${column} 无效`);
  }
  return value;
}

export function rowNumber(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw corruptError(`数据库记录字段 ${column} 无效`);
  }
  return value;
}

export function rowBool(row: Row, column: string): boolean {
  const value = rowInt(row, column);
  if (value !== 0 && value !== 1) {
    throw corruptError(`数据库记录字段 ${column} 无效`);
  }
  return value === 1;
}

/**
 * 同步 SQLite 连接包装：
 * - 写事务使用 BEGIN IMMEDIATE，只允许同步回调，防止探测网络等待期间持有写锁；
 * - 嵌套调用使用 SAVEPOINT；文件等外部副作用通过事务提交/回滚钩子在真正提交或回滚时执行；
 * - 读查询使用短读事务获取一致快照。
 */
export class Database {
  private readonly raw: DatabaseSync;
  private readonly frames: TransactionFrame[] = [];
  private readDepth = 0;
  private savepointCounter = 0;
  private closed = false;

  constructor(raw: DatabaseSync) {
    this.raw = raw;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new StorageError('STATE_CONFLICT', '数据库连接已关闭');
    }
  }

  /** 当前连接是否处于写事务（含嵌套保存点）中。 */
  get inTransaction(): boolean {
    return this.frames.length > 0;
  }

  exec(sql: string): void {
    this.assertOpen();
    this.raw.exec(sql);
  }

  prepare(sql: string): StatementSync {
    this.assertOpen();
    return this.raw.prepare(sql);
  }

  transaction<T>(fn: () => T): T {
    this.assertOpen();
    if (this.readDepth > 0) {
      throw new StorageError('STATE_CONFLICT', '不能在只读事务中执行写入');
    }

    const nested = this.frames.length > 0;
    const frame: TransactionFrame = { commitHooks: [], rollbackHooks: [], savepoint: null };

    if (nested) {
      frame.savepoint = `ph_sp_${++this.savepointCounter}`;
      try {
        this.raw.exec(`SAVEPOINT ${frame.savepoint}`);
      } catch (error) {
        throw wrapWriteError(error, '无法开始数据库保存点');
      }
    } else {
      try {
        this.raw.exec('BEGIN IMMEDIATE');
      } catch (error) {
        throw wrapWriteError(error, '无法开始数据库写入事务');
      }
    }

    this.frames.push(frame);
    let result: T;
    try {
      result = fn();
      if (isThenable(result)) {
        throw new StorageError(
          'STATE_CONFLICT',
          '存储事务回调必须同步执行，网络探测等异步操作不得放在事务内',
        );
      }
    } catch (error) {
      this.frames.pop();
      this.rollbackFrame(frame, nested);
      if (error instanceof StorageError) throw error;
      throw wrapWriteError(error, '数据库写入失败，已回滚并保留原数据');
    }

    this.frames.pop();
    try {
      if (nested && frame.savepoint !== null) {
        this.raw.exec(`RELEASE ${frame.savepoint}`);
        const parent = this.frames[this.frames.length - 1];
        if (parent) {
          parent.commitHooks.push(...frame.commitHooks);
          parent.rollbackHooks.push(...frame.rollbackHooks);
        }
      } else {
        this.raw.exec('COMMIT');
      }
    } catch (error) {
      this.rollbackAfterCommitFailure(frame, nested);
      throw wrapWriteError(error, '数据库提交失败，已回滚并保留原数据');
    }

    if (!nested) {
      runHooks(frame.commitHooks);
    }
    return result;
  }

  read<T>(fn: () => T): T {
    this.assertOpen();
    if (this.frames.length > 0 || this.readDepth > 0) {
      return fn();
    }

    try {
      this.raw.exec('BEGIN');
    } catch (error) {
      throw wrapReadError(error, '无法开始数据库读取事务');
    }
    this.readDepth += 1;
    try {
      const result = fn();
      if (isThenable(result)) {
        throw new StorageError('STATE_CONFLICT', '存储读取回调必须同步执行');
      }
      this.raw.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.raw.exec('ROLLBACK');
      } catch {
        // 回滚失败时保持原始错误。
      }
      if (error instanceof StorageError) throw error;
      throw wrapReadError(error, '数据库读取失败');
    } finally {
      this.readDepth -= 1;
    }
  }

  onCommit(hook: () => void): void {
    const frame = this.frames[this.frames.length - 1];
    if (!frame) {
      throw new StorageError('STATE_CONFLICT', '提交钩子必须在写事务内注册');
    }
    frame.commitHooks.push(hook);
  }

  onRollback(hook: () => void): void {
    const frame = this.frames[this.frames.length - 1];
    if (!frame) {
      throw new StorageError('STATE_CONFLICT', '回滚钩子必须在写事务内注册');
    }
    frame.rollbackHooks.push(hook);
  }

  private rollbackFrame(frame: TransactionFrame, nested: boolean): void {
    try {
      if (nested && frame.savepoint !== null) {
        this.raw.exec(`ROLLBACK TO ${frame.savepoint}; RELEASE ${frame.savepoint}`);
      } else {
        this.raw.exec('ROLLBACK');
      }
    } catch {
      // 尽力回滚；随后仍执行文件清理钩子。
    }
    runHooks(frame.rollbackHooks);
  }

  private rollbackAfterCommitFailure(frame: TransactionFrame, nested: boolean): void {
    const rollbackHooks = [...frame.rollbackHooks];
    try {
      if (nested && frame.savepoint !== null) {
        this.raw.exec(`ROLLBACK TO ${frame.savepoint}; RELEASE ${frame.savepoint}`);
      } else {
        this.raw.exec('ROLLBACK');
      }
    } catch {
      // 提交失败时 SQLite 可能已自动回滚。
    }
    runHooks(rollbackHooks);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.raw.close();
  }
}

export function openRawDatabase(dbPath: string): DatabaseSync {
  let raw: DatabaseSync;
  try {
    raw = new DatabaseSync(dbPath, {
      timeout: 5000,
      enableForeignKeyConstraints: true,
    });
  } catch (error) {
    throw new StorageError('STORAGE_WRITE_FAILED', '无法打开数据库文件', { cause: error });
  }

  try {
    raw.exec('PRAGMA busy_timeout = 5000');
    raw.exec('PRAGMA foreign_keys = ON');
    raw.exec('PRAGMA journal_mode = WAL');
    raw.exec('PRAGMA synchronous = FULL');
  } catch (error) {
    try {
      raw.close();
    } catch {
      // 忽略关闭失败。
    }
    throw new StorageError('STORAGE_WRITE_FAILED', '无法初始化数据库设置', { cause: error });
  }
  return raw;
}
