import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DataDirLayout } from '../data-dir.ts';
import { StorageError } from './errors.ts';
import { corruptError } from './validation.ts';

/** 文件操作接口；默认使用真实文件系统，测试可注入故障模拟写入失败。 */
export interface StorageFs {
  ensureDir(dir: string): void;
  /** 原子写入：同目录临时文件 → 写满并 fsync → rename → fsync 目录。 */
  writeAtomic(filePath: string, data: string | Uint8Array): void;
  readText(filePath: string): string;
  readBytes(filePath: string): Buffer;
  removeFile(filePath: string): void;
  removeDirRecursive(dir: string): void;
  exists(filePath: string): boolean;
  listFilesRecursive(dir: string): string[];
}

function toBuffer(data: string | Uint8Array): Buffer {
  return typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
}

function fsyncDirectoryBestEffort(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // 某些平台不支持目录 fsync；rename 本身仍是原子的。
  }
}

function listFilesRecursiveImpl(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursiveImpl(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

export function createNodeStorageFs(): StorageFs {
  return {
    ensureDir(dir: string): void {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    },
    writeAtomic(filePath: string, data: string | Uint8Array): void {
      const dir = path.dirname(filePath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
      const buffer = toBuffer(data);
      let fd: number | null = null;
      try {
        fd = openSync(tempPath, 'wx', 0o600);
        let offset = 0;
        while (offset < buffer.length) {
          const written = writeSync(fd, buffer, offset, buffer.length - offset);
          if (written <= 0) {
            throw new Error('文件写入未完成');
          }
          offset += written;
        }
        fsyncSync(fd);
        closeSync(fd);
        fd = null;
        renameSync(tempPath, filePath);
        fsyncDirectoryBestEffort(dir);
      } catch (error) {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // 忽略关闭失败。
          }
        }
        try {
          unlinkSync(tempPath);
        } catch {
          // 临时文件可能尚未创建或已重命名。
        }
        throw error;
      }
    },
    readText(filePath: string): string {
      return readFileSync(filePath, 'utf8');
    },
    readBytes(filePath: string): Buffer {
      return readFileSync(filePath);
    },
    removeFile(filePath: string): void {
      try {
        unlinkSync(filePath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') throw error;
      }
    },
    removeDirRecursive(dir: string): void {
      rmSync(dir, { recursive: true, force: true });
    },
    exists(filePath: string): boolean {
      return existsSync(filePath);
    },
    listFilesRecursive(dir: string): string[] {
      return listFilesRecursiveImpl(dir);
    },
  };
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export interface WrittenFileInfo {
  relativePath: string;
  absolutePath: string;
  sha256: string;
  byteLength: number;
}

/** 数据卷内文件布局访问；路径一律相对数据卷根目录保存，便于整卷迁移。 */
export class StorageFiles {
  private readonly layout: DataDirLayout;
  private readonly fs: StorageFs;

  constructor(layout: DataDirLayout, fs: StorageFs) {
    this.layout = layout;
    this.fs = fs;
  }

  get root(): string {
    return this.layout.root;
  }

  resolvePath(relativePath: string): string {
    if (
      typeof relativePath !== 'string' ||
      relativePath.length === 0 ||
      path.isAbsolute(relativePath) ||
      relativePath.includes('\u0000')
    ) {
      throw corruptError('数据卷文件路径无效');
    }
    const segments = relativePath.split(/[\\/]+/);
    if (segments.some((segment) => segment === '..')) {
      throw corruptError('数据卷文件路径无效');
    }
    const resolved = path.resolve(this.layout.root, relativePath);
    if (resolved === this.layout.root || !resolved.startsWith(this.layout.root + path.sep)) {
      throw corruptError('数据卷文件路径无效');
    }
    return resolved;
  }

  sourcesDir(sourceId: string): string {
    const dir = path.resolve(this.layout.sources, sourceId);
    if (!dir.startsWith(this.layout.sources + path.sep)) {
      throw corruptError('订阅源缓存路径无效');
    }
    return dir;
  }

  writeSourceList(sourceId: string, listVersion: number, content: string): WrittenFileInfo {
    const fileName = `v${listVersion}-${randomUUID()}.json`;
    const dir = this.sourcesDir(sourceId);
    const absolutePath = path.join(dir, fileName);
    const relativePath = path.relative(this.layout.root, absolutePath);
    const buffer = Buffer.from(content, 'utf8');
    try {
      this.fs.ensureDir(dir);
      this.fs.writeAtomic(absolutePath, buffer);
    } catch (error) {
      throw new StorageError('STORAGE_WRITE_FAILED', '写入原始节点清单失败，已保留原缓存', {
        cause: error,
      });
    }
    return {
      relativePath,
      absolutePath,
      sha256: sha256Hex(buffer),
      byteLength: buffer.length,
    };
  }

  writeTemplateFile(versionId: string, bytes: Uint8Array): WrittenFileInfo {
    const fileName = `${versionId}-${randomUUID()}.bin`;
    const absolutePath = path.join(this.layout.templates, fileName);
    const relativePath = path.relative(this.layout.root, absolutePath);
    const buffer = Buffer.from(bytes);
    try {
      this.fs.ensureDir(this.layout.templates);
      this.fs.writeAtomic(absolutePath, buffer);
    } catch (error) {
      throw new StorageError('STORAGE_WRITE_FAILED', '写入模板内容失败', { cause: error });
    }
    return {
      relativePath,
      absolutePath,
      sha256: sha256Hex(buffer),
      byteLength: buffer.length,
    };
  }

  readText(relativePath: string): string {
    return this.fs.readText(this.resolvePath(relativePath));
  }

  readBytes(relativePath: string): Buffer {
    return this.fs.readBytes(this.resolvePath(relativePath));
  }

  removeRelative(relativePath: string): void {
    this.fs.removeFile(this.resolvePath(relativePath));
  }

  removeAbsolute(filePath: string): void {
    this.fs.removeFile(filePath);
  }

  removeSourceDir(sourceId: string): void {
    this.fs.removeDirRecursive(this.sourcesDir(sourceId));
  }

  exists(relativePath: string): boolean {
    return this.fs.exists(this.resolvePath(relativePath));
  }

  listFilesRecursive(relativeDir: string): string[] {
    return this.fs.listFilesRecursive(this.resolvePath(relativeDir));
  }
}
