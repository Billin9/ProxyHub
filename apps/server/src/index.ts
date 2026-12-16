import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { resolveDataDirLayout } from './data-dir.ts';

async function main(): Promise<void> {
  let config: ServerConfig;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  let app: FastifyInstance;
  try {
    app = await buildApp({ config });
  } catch (error) {
    console.error('服务初始化失败：', error instanceof Error ? error.message : error);
    process.exitCode = 1;
    return;
  }

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    console.error('服务启动失败：', error instanceof Error ? error.message : error);
    await app.close();
    process.exitCode = 1;
    return;
  }

  const displayHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const layout = resolveDataDirLayout(config.dataDir);
  console.log(
    `ProxyHub 已启动：http://${displayHost}:${config.port}（监听 ${config.host}:${config.port}，数据目录 ${layout.root}）`,
  );
  let isolated = config.recoveryIsolated === true;
  if (!isolated) {
    try {
      isolated = app.storage.recovery.isIsolated();
    } catch {
      isolated = true;
    }
  }
  if (isolated) {
    console.log('服务处于恢复隔离状态：外部请求将继续返回 503，直到宿主机完成恢复确认。');
  }

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    console.log(`收到 ${signal}，正在关闭服务…`);
    try {
      await app.close();
    } finally {
      process.exit(0);
    }
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
