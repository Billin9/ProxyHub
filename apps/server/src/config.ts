import path from 'node:path';
import { DEFAULT_DATA_DIR, DEFAULT_HOST, DEFAULT_PORT, ENV_KEYS } from '@proxyhub/contracts';

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  webDir: string;
}

/**
 * 默认前端构建产物目录。
 * 源码（src/config.ts）与构建产物（dist/config.js）都位于 apps/server 下一层，
 * 因此相对路径一致：apps/web/dist。
 */
export function defaultWebDir(): string {
  return path.resolve(import.meta.dirname, '..', '..', 'web', 'dist');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const host = env[ENV_KEYS.host]?.trim() || DEFAULT_HOST;

  const rawPort = env[ENV_KEYS.port]?.trim();
  const port = rawPort === undefined || rawPort === '' ? DEFAULT_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`环境变量 ${ENV_KEYS.port} 无效：${rawPort ?? ''}（需为 1-65535 的整数）`);
  }

  const dataDir = path.resolve(env[ENV_KEYS.dataDir]?.trim() || DEFAULT_DATA_DIR);
  const webDir = path.resolve(env[ENV_KEYS.webDir]?.trim() || defaultWebDir());

  return { host, port, dataDir, webDir };
}
