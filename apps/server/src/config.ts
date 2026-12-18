import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createSecureContext } from 'node:tls';
import { DEFAULT_DATA_DIR, DEFAULT_HOST, DEFAULT_PORT, ENV_KEYS } from '@proxyhub/contracts';
import { normalizeTrustedBaseUrl } from './links/base-url.ts';

export interface ServerTlsConfig {
  certPath: string;
  keyPath: string;
  /** PEM 证书链（可包含中间证书）。 */
  cert: string;
  /** PEM 私钥。 */
  key: string;
}

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  webDir: string;
  /**
   * 部署者指定的访问基址（可选）：默认 HTTP，可选 HTTPS；管理写入只接受该来源，
   * 订阅地址生成使用其规范化形式（未配置时不能签发/复制订阅链接）。
   */
  publicBaseUrl?: string;
  /** 可选内置 TLS：同时设置证书链与私钥后以 HTTPS 监听，均未设置时默认明文 HTTP。 */
  tls?: ServerTlsConfig;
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
  try {
    return normalizeTrustedBaseUrl(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`环境变量 ${ENV_KEYS.publicBaseUrl} 无效：${reason}`);
  }
}

function readPemFile(filePath: string, envKey: string, label: string): string {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${label}无法读取（${envKey}=${filePath}）：${reason}`);
  }
}

/**
 * 解析可选内置 HTTPS 配置：
 * - 两者均未设置/为空 → 默认明文 HTTP；
 * - 仅设置其一、文件不存在/不可读或 PEM 格式/配对非法 → 抛错（启动 fail-closed，不回落 HTTP）。
 */
function parseTlsConfig(
  certRaw: string | undefined,
  keyRaw: string | undefined,
): ServerTlsConfig | undefined {
  const certValue = certRaw?.trim() ?? '';
  const keyValue = keyRaw?.trim() ?? '';
  if (certValue === '' && keyValue === '') return undefined;
  if (certValue === '' || keyValue === '') {
    throw new Error(
      `环境变量 ${ENV_KEYS.tlsCertPath} 与 ${ENV_KEYS.tlsKeyPath} 必须同时设置（可选内置 HTTPS）`,
    );
  }
  const certPath = path.resolve(certValue);
  const keyPath = path.resolve(keyValue);
  const cert = readPemFile(certPath, ENV_KEYS.tlsCertPath, 'TLS 证书链文件');
  const key = readPemFile(keyPath, ENV_KEYS.tlsKeyPath, 'TLS 私钥文件');
  try {
    // 同时校验 PEM 格式与证书/私钥是否匹配；错误消息不包含密钥内容。
    createSecureContext({ cert, key });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `环境变量 ${ENV_KEYS.tlsCertPath}/${ENV_KEYS.tlsKeyPath} 指定的 TLS 证书或私钥格式无效：${reason}`,
    );
  }
  return { certPath, keyPath, cert, key };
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
  const tls = parseTlsConfig(env[ENV_KEYS.tlsCertPath], env[ENV_KEYS.tlsKeyPath]);
  if (tls !== undefined) {
    config.tls = tls;
  }
  // 启用内置 HTTPS 时访问基址必须为 https://（未配置时仍允许启动，签发链接保持 BASE_URL_REQUIRED）。
  if (
    config.tls !== undefined &&
    config.publicBaseUrl !== undefined &&
    new URL(config.publicBaseUrl).protocol !== 'https:'
  ) {
    throw new Error(
      `环境变量 ${ENV_KEYS.publicBaseUrl} 无效：启用内置 HTTPS（${ENV_KEYS.tlsCertPath}/${ENV_KEYS.tlsKeyPath}）时必须使用 https:// 地址`,
    );
  }
  return config;
}
