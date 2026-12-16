import path from 'node:path';
import { DEFAULT_DATA_DIR, DEFAULT_HOST, DEFAULT_PORT, ENV_KEYS } from '@proxyhub/contracts';

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  webDir: string;
  /**
   * 部署者指定的可信基址（可选）：管理写入只接受该来源；
   * 订阅地址生成使用其可信 HTTPS 形式（回环 HTTP 仅用于本地来源校验，不用于生成链接）。
   */
  publicBaseUrl?: string;
  /** 宿主机强制恢复隔离：true 时无论数据卷状态如何都拒绝全部外部请求。 */
  recoveryIsolated?: boolean;
}

function isTruthyFlag(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

/**
 * 默认前端构建产物目录。
 * 源码（src/config.ts）与构建产物（dist/config.js）都位于 apps/server 下一层，
 * 因此相对路径一致：apps/web/dist。
 */
export function defaultWebDir(): string {
  return path.resolve(import.meta.dirname, '..', '..', 'web', 'dist');
}

function parsePublicBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`环境变量 ${ENV_KEYS.publicBaseUrl} 无效：需为绝对 URL`);
  }
  const host = url.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
    throw new Error(`环境变量 ${ENV_KEYS.publicBaseUrl} 无效：必须为 HTTPS 地址`);
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error(`环境变量 ${ENV_KEYS.publicBaseUrl} 无效：不能包含凭据、查询参数或片段`);
  }
  return raw.replace(/\/+$/, '');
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

  const config: ServerConfig = { host, port, dataDir, webDir };
  if (isTruthyFlag(env[ENV_KEYS.recoveryIsolated])) {
    config.recoveryIsolated = true;
  }
  const rawBaseUrl = env[ENV_KEYS.publicBaseUrl]?.trim();
  if (rawBaseUrl !== undefined && rawBaseUrl !== '') {
    config.publicBaseUrl = parsePublicBaseUrl(rawBaseUrl);
  }
  return config;
}
