import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import path from 'node:path';
import {
  REPO_ROOT,
  sha256Hex,
  findSecretLeaks,
  sanitizeText,
  type PublishStateSnapshot,
  type ScenarioResult,
} from './lib.ts';
import { runCacheScenario } from './scenarios/cache.ts';
import { runMultiSourceScenario } from './scenarios/multi-source.ts';
import { runPermissionsScenario } from './scenarios/permissions.ts';
import { runPublishingScenario } from './scenarios/publishing.ts';
import { runRecoveryScenario } from './scenarios/recovery.ts';
import { runScaleScenario } from './scenarios/scale.ts';

const SCENARIOS: Array<{ key: string; id: string; run: () => Promise<ScenarioResult> }> = [
  { key: 'cache', id: '04-cache-fallback', run: runCacheScenario },
  { key: 'multi-source', id: '04-multi-source-update', run: runMultiSourceScenario },
  { key: 'publishing', id: '05-publish-consistency', run: runPublishingScenario },
  { key: 'scale', id: '13-scale-early-pass', run: runScaleScenario },
  { key: 'recovery', id: '06-recovery-and-power-loss', run: runRecoveryScenario },
  { key: 'permissions', id: '10-permissions-and-links', run: runPermissionsScenario },
];

const FIXTURE_PATHS = [
  'fixtures/datasets/source-200.json',
  'fixtures/datasets/source-200-v2.json',
  'fixtures/datasets/multi-source-update.json',
  'fixtures/datasets/publish-consistency.json',
  'fixtures/datasets/publish-dedupe-winner-aba.json',
  'fixtures/datasets/ranking-8c7e.json',
  'fixtures/datasets/scale-13.json',
  'fixtures/sources/subscriptions/normal-200.yaml',
  'fixtures/sources/subscriptions/normal-200-v2.yaml',
  'fixtures/sources/subscriptions/update-a.yaml',
  'fixtures/sources/subscriptions/update-b.yaml',
  'fixtures/sources/subscriptions/update-b-v2.yaml',
  'fixtures/sources/subscriptions/update-c.yaml',
  'fixtures/sources/subscriptions/publish-a.yaml',
  'fixtures/sources/subscriptions/publish-b.yaml',
  'fixtures/sources/subscriptions/publish-c.yaml',
  'fixtures/sources/subscriptions/publish-single-a.yaml',
  'fixtures/sources/subscriptions/publish-dedupe-a.yaml',
  'fixtures/sources/subscriptions/publish-dedupe-b.yaml',
  'fixtures/sources/subscriptions/normal-8c7e.yaml',
  'fixtures/sources/responses/empty.yaml',
  'fixtures/sources/responses/corrupt.yaml',
  'fixtures/sources/responses/incomplete.yaml',
  'fixtures/templates/clash/single-provider.yaml',
];

function gitInfo(): { branch: string; head: string } {
  const branch = spawnSync('git', ['-C', REPO_ROOT, 'rev-parse', '--abbrev-ref', 'HEAD'], {
    encoding: 'utf8',
  });
  const head = spawnSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  return {
    branch: branch.status === 0 ? branch.stdout.trim() : 'unknown',
    head: head.status === 0 ? head.stdout.trim() : 'unknown',
  };
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeText(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item));
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = sanitizeValue(item);
    }
    return result;
  }
  return value;
}

function buildPublishVersionTable(scenarios: ScenarioResult[]): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const scenario of scenarios) {
    for (const state of scenario.states ?? []) {
      const snapshot = state as PublishStateSnapshot;
      rows.push({
        scenario: scenario.id,
        step: snapshot.label,
        at: snapshot.at,
        distributionState: snapshot.distributionState,
        publishedAt: snapshot.publishedAt,
        batchVersion: snapshot.batchVersion,
        batchId: snapshot.batchId,
        decision: snapshot.decision,
        scope: snapshot.scope,
        nodes: snapshot.regions.flatMap((region) =>
          region.nodes.map((node) => ({
            name: node.name,
            region: region.regionCode,
            origin: node.origin,
            confirmedAt: node.confirmedAt,
            latencyMs: node.latencyMs,
          })),
        ),
        carryOver: snapshot.carryOver,
        suspension: snapshot.suspension,
        fetchStatus: snapshot.fetchStatus,
        links: snapshot.links.map((link) => ({
          key: link.key,
          shortId: link.shortId,
          kind: link.kind,
          fingerprint: link.fingerprint,
          httpStatus: link.httpStatus,
          errorCode: link.errorCode,
          status: link.status,
          valid: link.valid,
        })),
      });
    }
  }
  return rows;
}

function buildFailureReproSteps(scenarios: ScenarioResult[]): Array<Record<string, unknown>> {
  const steps: Array<Record<string, unknown>> = [];
  for (const scenario of scenarios) {
    const key = SCENARIOS.find((item) => item.id === scenario.id)?.key ?? scenario.id;
    for (const check of scenario.checks.filter((item) => !item.passed)) {
      steps.push({
        scenario: scenario.id,
        checkId: check.id,
        title: check.title,
        expected: check.expected,
        actual: check.actual,
        reproduce: `node apps/server/verification/faults/run.ts --scenario ${key} --output /tmp/ph25-${key}.json`,
        evidence: check.evidence ?? null,
      });
    }
    if (scenario.error !== undefined) {
      steps.push({
        scenario: scenario.id,
        checkId: 'scenario-error',
        title: scenario.title,
        expected: '场景完整执行',
        actual: scenario.error.split('\n').slice(0, 4).join('\n'),
        reproduce: `node apps/server/verification/faults/run.ts --scenario ${key} --output /tmp/ph25-${key}.json`,
      });
    }
  }
  return steps;
}

const FAULT_REPRO_MATRIX: Array<Record<string, string>> = [
  {
    fault: '订阅失效 + 重启跨 03:00（UTC+8）仍用缓存复测 200 条',
    mechanism: '受控 fetch 桩切到 HTTP 403；关闭应用后以虚拟时钟 02:59:50+08 重启并推进至 03:00:10+08',
    command: 'node apps/server/verification/faults/run.ts --scenario cache',
  },
  {
    fault: '空列表 / 损坏 YAML / 不完整清单 / 超时 / 写满整源拒收',
    mechanism: 'fetch 桩切换 fixture；SQLite 触发器 ABORT 模拟 DB 写满；StorageFs ENOSPC 模拟文件写满',
    command: 'node apps/server/verification/faults/run.ts --scenario cache',
  },
  {
    fault: '换链失败与新清单撤下消失节点',
    mechanism: 'PUT /api/sources/:id 指向 404/corrupt 新链接后再指向 normal-200-v2；核对缓存哈希、旧链接 404 与新增节点',
    command: 'node apps/server/verification/faults/run.ts --scenario cache',
  },
  {
    fault: '虚拟时钟排队、去重、全量覆盖、取消、迟到回包、旧版本写回拒绝',
    mechanism: 'ManualClock + 门闩执行器挂起任务；取消/换链后释放门闩并尝试写回',
    command: 'node apps/server/verification/faults/run.ts --scenario publishing',
  },
  {
    fault: 'A 全未知单更 vs 全量、A→B→A 旧链接失效、全拒/全未知/混合/中断/页面地区变化/出口轮换/延迟超时',
    mechanism: 'publish-consistency / publish-dedupe-winner-aba 数据集驱动每轮节点行为；核对批次、发布时间与令牌状态表',
    command: 'node apps/server/verification/faults/run.ts --scenario publishing',
  },
  {
    fault: '2,000 候选仅一条早到通过：整轮正常 vs 整轮超时中断 + 重启 + 迟到回包',
    mechanism: '生成 2,000 条 SS YAML；虚拟时钟推进越过 roundTimeoutMs=5 分钟触发 timeout',
    command: 'node apps/server/verification/faults/run.ts --scenario scale',
  },
  {
    fault: '写清单/发布/撤销事务中断电、写满暂停与恢复、清单不可读暂停',
    mechanism: 'worker 进程在写清单 rename 后或事务提交前 SIGKILL；SQLite 触发器模拟发布写满；移除/恢复来源清单文件',
    command: 'node apps/server/verification/faults/run.ts --scenario recovery',
  },
  {
    fault: '旧卷隔离首次请求、取消恢复、换发中重启、可信记录还原、原卷重建与改密/重置',
    mechanism: '临时卷副本 + 宿主机 recovery-cli/admin-cli；隔离期全部请求 503；worker 在换发事务内 SIGKILL',
    command: 'node apps/server/verification/faults/run.ts --scenario recovery',
  },
  {
    fault: '快捷地址复用、同名配置幂等、第 3 名小火箭撤销、来源停用/换链/删除影响、登录边界与限流',
    mechanism: '真实 HTTP 注入 + 虚拟认证时钟；记录短编号与令牌指纹状态表',
    command: 'node apps/server/verification/faults/run.ts --scenario permissions',
  },
  {
    fault: '多来源单源更新与首次失败无缓存',
    mechanism: '三来源合并后仅刷新 B 为 v2；核对 A/C 拉取时间、缓存与沿用确认时间，及两份配置上限',
    command: 'node apps/server/verification/faults/run.ts --scenario multi-source',
  },
];

async function main(): Promise<void> {
  let outputPath = path.resolve(import.meta.dirname, 'record.json');
  let selected: string | null = null;
  for (let index = 2; index < process.argv.length; index += 1) {
    const arg = process.argv[index];
    if (arg === '--output' && process.argv[index + 1]) {
      outputPath = path.resolve(process.argv[index + 1]!);
      index += 1;
    } else if (arg === '--scenario' && process.argv[index + 1]) {
      selected = process.argv[index + 1]!;
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法：node apps/server/verification/faults/run.ts [--scenario cache|multi-source|publishing|scale|recovery|permissions] [--output record.json]');
      return;
    }
  }
  if (!existsSync(path.join(REPO_ROOT, 'apps', 'server', 'dist', 'recovery-cli.js'))) {
    console.error('缺少构建产物 apps/server/dist/recovery-cli.js，请先在仓库根目录运行 pnpm build。');
    process.exitCode = 2;
    return;
  }
  const selectedScenarios =
    selected === null
      ? SCENARIOS
      : SCENARIOS.filter((item) => item.key === selected || item.id === selected);
  if (selectedScenarios.length === 0) {
    console.error(`未知场景：${selected}`);
    process.exitCode = 2;
    return;
  }

  const startedAt = new Date();
  const scenarios: ScenarioResult[] = [];
  for (const definition of selectedScenarios) {
    const scenarioStart = Date.now();
    console.log(`[PH25] 运行场景：${definition.key}（${definition.id}）…`);
    const result = await definition.run();
    scenarios.push(result);
    const total = result.checks.length;
    const passed = result.checks.filter((item) => item.passed).length;
    console.log(
      `[PH25] ${definition.key}: ${passed}/${total} 通过${result.error ? `；异常：${result.error.split('\n')[0]}` : ''}（${((Date.now() - scenarioStart) / 1000).toFixed(1)}s）`,
    );
    for (const check of result.checks.filter((item) => !item.passed)) {
      console.log(`  ✗ ${check.id}: ${check.actual.slice(0, 240)}`);
    }
  }

  const finishedAt = new Date();
  const allChecks = scenarios.flatMap((scenario) =>
    scenario.checks.map((check) => ({ scenario: scenario.id, ...check })),
  );
  const passedChecks = allChecks.filter((check) => check.passed).length;
  const failedChecks = allChecks.length - passedChecks;
  const scenarioErrors = scenarios.filter((scenario) => scenario.error !== undefined);

  const rawBody = {
    schemaVersion: 1,
    phase: 'PH25',
    title: 'ProxyHub V1 故障验收：缓存回退、发布一致性、断电与旧卷恢复、撤销与令牌对照',
    startedAt: startedAt.toISOString(),
    generatedAt: finishedAt.toISOString(),
    durationSeconds: Number(((finishedAt.getTime() - startedAt.getTime()) / 1000).toFixed(2)),
    ...gitInfo(),
    environment: {
      classification: 'isolated_instance_temp_volume_mock_fetch_virtual_clock_controlled_executor',
      description:
        '本地隔离实例：每个场景使用独立临时数据目录与可关闭/重启的 Fastify 应用；订阅源由受控 fetch 桩提供 .invalid 虚构夹具；调度与发布使用 ManualClock 虚拟时钟；探测结果由数据集驱动的受控执行器写入，不访问网络、不启动 Mihomo/Chromium。',
      realCredentialsUsed: false,
      productionVolumesTouched: false,
      note: '旧卷恢复与断电实验全部在临时目录副本执行，使用 seedRecoveryVolume 脱敏数据卷；未做真实宿主机掉电、真实磁盘耗尽、真实容器卷挂载与真实设备验证。',
      runtime: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        osRelease: release(),
        timezoneOffsetMinutes: new Date().getTimezoneOffset(),
        builtCliRequired: ['apps/server/dist/recovery-cli.js', 'apps/server/dist/admin-cli.js'],
      },
    },
    inputs: FIXTURE_PATHS.map((relativePath) => ({
      path: relativePath,
      sha256: sha256Hex(readFileSync(path.join(REPO_ROOT, relativePath))),
    })),
    summary: {
      scenarios: scenarios.length,
      checks: allChecks.length,
      passed: passedChecks,
      failed: failedChecks,
      scenarioErrors: scenarioErrors.length,
      allPassed: failedChecks === 0 && scenarioErrors.length === 0,
      acceptanceGroupsCovered: ['04', '05', '06', '10', '13（13-B + 写满/超限相关部分）'],
    },
    scenarios,
    publishVersionTable: buildPublishVersionTable(scenarios),
    failureReproSteps: buildFailureReproSteps(scenarios),
    faultReproMatrix: FAULT_REPRO_MATRIX,
    uncovered: [
      '真实第三方代理线路、真实 Gemini 页面（含受限/验证码/登录拦截反例）与真实设备客户端导入/缓存（第 02/12 组）：需在获准环境另测。',
      '真实容器内旧卷挂载、docker/recovery.sh 与容器重启（PH24 镜像级检查 + 单元测试已覆盖隔离守卫；本次在临时目录副本通过宿主机 CLI 执行等价流程）。',
      '真实磁盘写满（ENOSPC）与真实宿主机掉电/文件系统损坏：本次以 SQLite 触发器、StorageFs 故障注入与 SIGKILL 进程模拟。',
      '资源退化其余部分（第 13-A/13-C）：2,000 候选基线、慢源、超限/坏压缩、10,000 行渲染、arm64/amd64 容器构建、并发 1/2/4 与 1/10/100 份订阅压测由 PH26–PH28 或后续任务覆盖。',
      '前端页面交互（确认弹窗、取消按钮、键盘与窄屏）与 Shadowrocket/Quantumult X 真机行为不在本次后端故障测试范围。',
    ],
    notes: [
      '所有令牌仅以短编号或 sha256 前 12 位指纹出现；管理密码、会话 Cookie、订阅令牌与节点凭据不写入 record.json。',
      '虚拟时钟使用 UTC+8 对应 UTC 时间（如 02:59:50 UTC+8 = 前一日 18:59:50Z，03:00:10 UTC+8 = 19:00:10Z）；发布/来源时间均为 ISO 8601 UTC。',
      '受控执行器按数据集节点字段生成可访问/受限/暂时无法确认/出口轮换/延迟失败等结果，仍经真实调度、存储校验、排名、发布、撤销与 HTTP 分发链路。',
    ],
  };
  const rawJson = JSON.stringify(rawBody);
  const rawLeakHits = findSecretLeaks(rawJson);
  const leakAudit = {
    rawRecordLeakCount: rawLeakHits.length,
    rawRecordLeakHits: rawLeakHits,
    passed: rawLeakHits.length === 0,
  };
  const scenariosForRecord = scenarios.map(({ states: _states, ...rest }) => rest);
  const finalRecord = sanitizeValue({ ...rawBody, scenarios: scenariosForRecord, leakAudit });
  const serialized = `${JSON.stringify(finalRecord, null, 2)}\n`;
  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, serialized, 'utf8');
  console.log(
    `[PH25] 总计 ${passedChecks}/${allChecks.length} 项通过，失败 ${failedChecks}，场景异常 ${scenarioErrors.length}；${leakAudit.passed ? '记录无敏感信息泄露' : '记录发现潜在敏感信息，请检查 leakAudit'}。`,
  );
  console.log(`[PH25] 记录已写入：${outputPath}`);
  if (!rawBody.summary.allPassed || !leakAudit.passed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
