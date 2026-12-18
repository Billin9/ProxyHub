import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { createManagerProber, DetectionPipelineExecutor } from '../../src/pipeline/index.ts';
import { probeGeminiPrompt } from '../../src/probe/gemini-browser-probe.ts';
import { DetectionScheduler } from '../../src/scheduling/index.ts';
import { createTempStorage } from '../../test/storage-test-helpers.ts';
import {
  bindNodeLatency,
  createFakeProbeHarness,
  makeCandidates,
  PIPELINE_T0,
} from '../../test/helpers/pipeline-test-helpers.ts';

// 本地对照：36 个候选、12 个 worker，页面固定 80 ms，单项预算 200 ms。
// 所有请求由回环监听器处理。短预算仅用于注入测试，不走部署配置。
async function queue(browserConcurrency: number, itemTimeoutMs: number) {
  const temp = createTempStorage();
  const { storage } = temp;
  const sourceId = 'perf';
  const { candidates, rawNodes } = makeCandidates(sourceId, 36);
  const behaviors = new Map(candidates.map(({ nodeKey }) => [nodeKey, { exitIp: '203.0.113.210' }]));
  const harness = createFakeProbeHarness(behaviors);
  for (const behavior of behaviors.values()) bindNodeLatency(harness, behavior, { state: 'measured', ms: 45 });
  const executor = new DetectionPipelineExecutor({
    storage,
    browserConcurrency,
    prober: createManagerProber(harness.manager),
    targets: {
      egress: { url: 'http://stub.invalid/stub/ip', requireProbeIdEcho: true },
      latency: { url: 'http://stub.invalid/stub/delay' },
    },
    resolveRegion: async () => 'jp',
    pageProbe: async ({ signal }) => {
      await sleep(80, undefined, { signal });
      return { verdict: { kind: 'accessible', reason: null, observedAt: new Date().toISOString() } };
    },
    onRunSamples: (_, samples, summary, stats) => console.log(JSON.stringify({
      browserConcurrency, itemTimeoutMs, elapsedMs: Date.now() - start, summary,
      itemTimeouts: stats.itemTimeouts, pages: stats.browser.totalAcquired,
      maxQueued: stats.browser.maxQueuedWaitersObserved, samples: samples.length,
    })),
  });
  const scheduler = new DetectionScheduler({ storage, executor, itemTimeoutMs });
  let start = Date.now();
  try {
    storage.sources.createSource({
      id: sourceId, name: '本地基准', url: 'https://stub.invalid/sub', enabled: true, createdAt: PIPELINE_T0,
    });
    storage.sources.replaceSourceList({
      sourceId, expectedListVersion: 0, fetchedAt: PIPELINE_T0, storedAt: PIPELINE_T0, nodes: rawNodes,
    });
    scheduler.start();
    start = Date.now();
    const taskId = scheduler.requestFull().task!.task.id;
    await scheduler.waitForIdle();
    await executor.whenIdle();
    assert.equal(storage.tasks.getProbeRecords(taskId).length, 36);
    assert.equal(harness.manager.activeBindings.length, 0);
  } finally {
    scheduler.stop();
    await harness.cleanup();
    temp.dispose();
  }
}

// 只合计本进程及其子进程 RSS，共享页会重复计数，不能当作容器 cgroup 峰值。
function treeRssMiB(): number {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' })
    .trim().split('\n').map((row) => row.trim().split(/\s+/).map(Number));
  const children = new Set([process.pid]);
  let previous: number;
  do {
    previous = children.size;
    for (const [pid, parent] of rows) if (children.has(parent!)) children.add(pid!);
  } while (children.size !== previous);
  return Math.round(rows.reduce((sum, [pid, , rss]) => sum + (children.has(pid!) ? rss! : 0), 0) / 1024);
}

async function browserBench() {
  const pages = new Map(['accessible', 'blank', 'restricted', 'static-title-only'].map((name) =>
    ['/' + name, readFileSync(new URL('../../../../fixtures/pages/' + name + '.html', import.meta.url))]));
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(pages.get(req.url ?? ''));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    const launches = [];
    for (let index = 0; index < 8; index += 1) {
      const start = Date.now();
      const browser = await chromium.launch({ headless: true });
      launches.push(Date.now() - start);
      await browser.close();
    }
    console.log({ launchMs: launches });
    for (const path of pages.keys()) {
      const start = Date.now();
      const result = await probeGeminiPrompt({ targetUrl: base + path });
      console.log({ path, verdict: result.verdict.kind, reason: result.verdict.reason, elapsedMs: Date.now() - start });
    }
    for (const concurrency of [2, 3, 4]) {
      let peakMiB = 0;
      const timer = setInterval(() => { peakMiB = Math.max(peakMiB, treeRssMiB()); }, 100);
      const start = Date.now();
      try {
        await Promise.all(Array.from({ length: concurrency }, async () => {
          for (let page = 0; page < 12 / concurrency; page += 1) {
            const result = await probeGeminiPrompt({ targetUrl: base + '/accessible' });
            assert.equal(result.verdict.kind, 'accessible');
            assert.equal(result.evidence.sent, false);
          }
        }));
        console.log({ concurrency, pages: 12, elapsedMs: Date.now() - start, peakMiB });
      } finally {
        clearInterval(timer);
      }
    }
  } finally {
    server.close();
  }
}

await queue(2, 200);
for (const concurrency of [2, 3, 4]) await queue(concurrency, 5_000);
await browserBench();
