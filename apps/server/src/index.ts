import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { resolveDataDirLayout } from './data-dir.ts';
import {
  createRuntimeExecutor,
  loadProbeRuntimeConfig,
  type ProbeRuntimeConfig,
} from './runtime/index.ts';

async function main(): Promise<void> {
  let config: ServerConfig;
  let probeConfig: ProbeRuntimeConfig;
  try {
    config = loadConfig();
    probeConfig = loadProbeRuntimeConfig(process.env, config.dataDir);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  let app: FastifyInstance;
  try {
    app = await buildApp({
      config,
      logger: true,
      home: { prefilterMaxLatencyMs: probeConfig.prefilterMaxLatencyMs },
      sources: {
        refreshBeforeTask: true,
        fetchOptions: {
          userAgent: probeConfig.subscriptionUserAgent,
          ...(probeConfig.allowedAddresses.length > 0
            ? { allowedAddresses: probeConfig.allowedAddresses }
            : {}),
        },
      },
      scheduler: {
        ...(probeConfig.roundTimeoutMs === null
          ? {}
          : { roundTimeoutMs: probeConfig.roundTimeoutMs }),
        itemTimeoutMs: probeConfig.itemTimeoutMs,
      },
      runtime: {
        create: ({ storage }) =>
          createRuntimeExecutor({
            storage,
            config: probeConfig,
            onRunSamples: (taskId, samples, summary, stats) => {
              // 仅输出脱敏汇总，不包含节点名、服务器、凭据、原始出口 IP 或令牌。
              const { retryCount, retryAccessibleCount, unknownReasonCounts, averageMs, maxQueueWaitMs } = summary.probe;
              const reasonsText = Object.entries(unknownReasonCounts)
                .sort(([, a], [, b]) => b - a)
                .map(([reason, count]) => `${reason}=${count}`)
                .join(',') || '-';
              console.log(
                `[probe] 任务 ${taskId} 采样完成：节点 ${samples.length} 个，可访问 ${summary.webAccessibleCount}，受限 ${summary.webRestrictedCount}，无法确认 ${summary.webUnknownCount}，延迟超过阈值 ${summary.nonSelectedReasonCounts.latency_over_threshold ?? 0}，延迟检测失败 ${summary.nonSelectedReasonCounts.latency_failed ?? 0}，合格 ${summary.rankedEligibleCount}，归属未知 ${summary.attributionUnknownCount}；候选 ${stats.jobCount}，完成 ${stats.completedJobs}，活跃峰值 ${stats.maxActiveJobsObserved}，页面并发峰值 ${stats.browser.maxActivePagesObserved}，单节点页面峰值 ${stats.browser.maxActivePerNodeObserved}，页面排队峰值 ${stats.browser.maxQueuedWaitersObserved}，页面总计 ${stats.browser.totalAcquired}，单项超时 ${stats.itemTimeouts}，页面超时 ${stats.pageTimeouts}，丢弃迟到 ${stats.droppedStaleResults}，复测 ${retryCount}，复测可访问 ${retryAccessibleCount}，最长排队 ${maxQueueWaitMs ?? '-'} ms，平均耗时(ms) ${JSON.stringify(averageMs)}；原因 ${reasonsText}`,
              );
            },
          }),
      },
    });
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
  const scheme = config.tls === undefined ? 'http' : 'https';
  console.log(
    `ProxyHub 已启动：${scheme}://${displayHost}:${config.port}（监听 ${config.host}:${config.port}，数据目录 ${layout.root}）`,
  );
  if (config.tls !== undefined) {
    console.log('已启用内置 HTTPS（TLS 证书链与私钥已从配置路径加载）。');
  }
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
