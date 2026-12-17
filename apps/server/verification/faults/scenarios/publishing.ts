import { randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ROUTES,
  type ApiHomeSnapshot,
  type ApiSourceActionResult,
  type TaskStatusView,
  type TaskSubmitResult,
  type ApiSourceUpdateTask,
  type ConfigSubscriptionMutationData,
} from '@proxyhub/contracts';
import {
  CheckList,
  FaultEnv,
  behaviorsFromDatasetNodes,
  copyDir,
  fixturePath,
  loadDataset,
  makeProbeRecord,
  readFixtureText,
  type DatasetNode,
  type NodeBehavior,
  type PublishStateSnapshot,
  type ScenarioResult,
  type TrackedLink,
} from '../lib.ts';

interface PublishConsistencyDataset {
  sources: Record<
    'A' | 'B' | 'C',
    { source_id: string; name: string; url: string; clash_subscription: string }
  >;
  single_source: {
    source_id: string;
    name: string;
    url: string;
    clash_subscription: string;
    nodes: DatasetNode[];
  };
  old_ranking: { nodes: DatasetNode[] };
  profiles: Record<
    string,
    {
      description: string;
      overrides: Record<string, Record<string, unknown>>;
      nodes: DatasetNode[];
    }
  >;
  single_node_restricted_profile: {
    nodes: DatasetNode[];
  };
}

interface DedupeDataset {
  sources: Record<'A' | 'B', { source_id: string; node_ids: string[] }>;
  rounds: Array<{
    round: number;
    overrides: Record<string, { latency_ms: number }>;
    expected_winner: string;
  }>;
}

const SOURCE_KEYS: Array<'A' | 'B' | 'C'> = ['A', 'B', 'C'];
const BASELINE_PUBLISH_AT = '2026-12-15T20:02:00.000Z'; // 2026-12-16 04:02 UTC+8
const TEMPLATE_CONTENT = readFixtureText('templates/clash/single-provider.yaml');

interface BaselineSnapshot {
  dir: string;
  links: TrackedLink[];
  sourceIds: Record<'A' | 'B' | 'C', string>;
  nodeByName: Record<string, { sourceId: string; nodeKey: string }>;
  publishedAt: string | null;
  rankedNames: string[];
  state: PublishStateSnapshot;
}

function routeMapFor(dataset: PublishConsistencyDataset): Record<string, string> {
  return {
    [dataset.sources.A.url]: readFixtureText(dataset.sources.A.clash_subscription),
    [dataset.sources.B.url]: readFixtureText(dataset.sources.B.clash_subscription),
    [dataset.sources.C.url]: readFixtureText(dataset.sources.C.clash_subscription),
    [dataset.single_source.url]: readFixtureText(dataset.single_source.clash_subscription),
  };
}

function publishedNames(state: PublishStateSnapshot): string[] {
  return state.regions.flatMap((region) => region.nodes.map((node) => node.name));
}

function regionNames(state: PublishStateSnapshot, regionCode: string): string[] {
  return state.regions.find((region) => region.regionCode === regionCode)?.nodes.map((n) => n.name) ?? [];
}

function batchSignature(state: PublishStateSnapshot): string {
  return JSON.stringify(
    state.regions.map((region) => ({
      region: region.regionCode,
      nodes: region.nodes.map((node) => [node.name, node.latencyMs, node.egressIp]),
    })),
  );
}

function nodeLocations(env: FaultEnv): Record<string, { sourceId: string; nodeKey: string }> {
  const result: Record<string, { sourceId: string; nodeKey: string }> = {};
  for (const source of env.app.storage.sources.listSources()) {
    if (source.listVersion < 1) continue;
    const list = env.app.storage.sources.getSourceListVersion(source.id, source.listVersion);
    for (const node of list.nodes) {
      result[node.name] = { sourceId: source.id, nodeKey: node.nodeKey };
    }
  }
  return result;
}

function latestTask(env: FaultEnv) {
  const tasks = env.app.storage.tasks.listTasks();
  return tasks[tasks.length - 1] ?? null;
}

function taskNodeNames(env: FaultEnv, taskId: string): string[] {
  return env.app.storage.tasks.getProbeRecords(taskId).map((record) => record.nodeName);
}

function outcomeByNodeName(env: FaultEnv, taskId: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const item of env.app.storage.publishRecords.listTaskCandidateOutcomes(taskId)) {
    map.set(item.nodeName, item.outcome);
  }
  return map;
}

function probeByName(env: FaultEnv, taskId: string, nodeName: string) {
  return env.app.storage.tasks.getProbeRecords(taskId).find((record) => record.nodeName === nodeName) ?? null;
}

function sourceItemFor(env: FaultEnv, sourceId: string) {
  return env.app.storage.sources.getSource(sourceId);
}

function cloneLinks(links: readonly TrackedLink[]): TrackedLink[] {
  return links.map((link) => ({ ...link }));
}

async function openCase(
  baseline: BaselineSnapshot,
  routes: Record<string, string>,
  behaviors: Map<string, NodeBehavior>,
  startAt: string,
): Promise<FaultEnv> {
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-ph25-pub-case-'));
  const dataDir = path.join(root, 'data');
  copyDir(baseline.dir, dataDir);
  const env = new FaultEnv({ root, dataDir, routes, behaviors });
  env.trackedLinks.push(...cloneLinks(baseline.links));
  await env.start({ startAt });
  await env.login();
  return env;
}

async function createBaseline(
  dataset: PublishConsistencyDataset,
  routes: Record<string, string>,
  options: { includeC?: boolean } = {},
): Promise<{ baseline: BaselineSnapshot; setupRoots: string[] }> {
  const behaviors = behaviorsFromDatasetNodes(dataset.profiles['baseline_ab']!.nodes);
  const env = new FaultEnv({ routes, behaviors });
  const setupRoots = [env.root];
  await env.start({ startAt: '2026-12-15T20:00:00.000Z' });
  await env.login();
  const sourceIds = {} as Record<'A' | 'B' | 'C', string>;
  const keys: Array<'A' | 'B' | 'C'> = options.includeC === true ? SOURCE_KEYS : ['A', 'B'];
  for (const key of keys) {
    const source = dataset.sources[key];
    const added = await env.api<ApiSourceActionResult>('POST', ROUTES.sources, {
      name: source.name,
      url: source.url,
    });
    await env.waitIdle();
    if (added.data?.source === null) throw new Error(`基线添加来源 ${key} 失败`);
    sourceIds[key] = added.data!.source!.id;
    await env.advanceBy(60_000);
  }
  const full = await env.api<TaskSubmitResult>('POST', ROUTES.tasks, {
    scope: { kind: 'full' },
  });
  await env.waitIdle();
  if (full.status !== 202) throw new Error(`基线全量任务提交失败：${full.status}`);
  const locations = nodeLocations(env);
  // 为基线全部已发布节点签发小火箭链接，并签发快捷地址与命名配置地址。
  for (const region of (await env.homeSnapshot()).regions) {
    for (const node of region.nodes) {
      const location = locations[byName(region.nodes, node.name) ?? ''];
      if (location === undefined) continue;
      const existing = await env.links(false);
      if (existing.some((link) => link.kind === 'shadowrocket_node' && link.nodeKey === location.nodeKey && link.sourceId === location.sourceId)) {
        continue;
      }
      await env.issueShadowrocket(location.sourceId, location.nodeKey);
    }
  }
  await env.issueQuick('clash', 5);
  await env.issueQuick('qx', 3, randomUUID());
  const configCreated = await env.api<ConfigSubscriptionMutationData>(
    'POST',
    ROUTES.configSubscriptions,
    {
      name: '发布配置',
      client: 'clash',
      template: { kind: 'upload', filename: 'single-provider.yaml', content: TEMPLATE_CONTENT },
      targetId: 'main',
      regionLimit: 5,
    },
    { 'idempotency-key': randomUUID() },
  );
  if (configCreated.status !== 200 || configCreated.data === null) {
    throw new Error(`基线创建配置订阅失败：${configCreated.status} ${configCreated.body}`);
  }
  await env.trackLinksFromApi();
  const state = await env.captureState('baseline-full');
  if (state.publishedAt !== BASELINE_PUBLISH_AT) {
    throw new Error(`基线发布时间与预期不符：${String(state.publishedAt)}`);
  }
  await env.close();
  return {
    baseline: {
      dir: env.dataDir,
      links: cloneLinks(env.trackedLinks),
      sourceIds,
      nodeByName: locations,
      publishedAt: state.publishedAt,
      rankedNames: publishedNames(state),
      state,
    },
    setupRoots,
  };
}

function byName(nodes: Array<{ name: string }>, name: string): string | null {
  return nodes.some((node) => node.name === name) ? name : null;
}

function linkFor(links: readonly TrackedLink[], kind: string, nodeName: string): TrackedLink {
  const found = links.find((link) => link.kind === kind && link.nodeName === nodeName);
  if (!found) throw new Error(`缺少 ${kind} 链接：${nodeName}`);
  return found;
}

export async function runPublishingScenario(): Promise<ScenarioResult> {
  const checks = new CheckList();
  const tables: Record<string, unknown> = {};
  const states: PublishStateSnapshot[] = [];
  const dataset = loadDataset<PublishConsistencyDataset>('publish-consistency.json');
  const routes = routeMapFor(dataset);
  const setupRoots: string[] = [];
  let baseline: BaselineSnapshot | null = null;
  try {
    const built = await createBaseline(dataset, routes);
    baseline = built.baseline;
    setupRoots.push(...built.setupRoots);
    states.push(baseline.state);
    tables['baseline'] = baseline.state;
    checks.truthy(
      '05-baseline',
      '基线：A、B 两源固定旧排名与固定发布时间',
      '6 个合格节点：JP=[A 东京 01, B 东京 01, A 东京 02]、SG=[B 狮城 01]、US=[B 西雅图 01, A 西雅图 01]；发布时间 20:02Z；四类地址均已签发',
      JSON.stringify(baseline.rankedNames) ===
        JSON.stringify([
          'A 东京 01',
          'B 东京 01',
          'A 东京 02',
          'B 狮城 01',
          'B 西雅图 01',
          'A 西雅图 01',
        ]) &&
        baseline.links.some((link) => link.kind === 'quick_provider') &&
        baseline.links.some((link) => link.kind === 'quick_server_remote') &&
        baseline.links.some((link) => link.kind === 'config_subscription') &&
        baseline.links.some((link) => link.kind === 'config_provider') &&
        baseline.links.filter((link) => link.kind === 'shadowrocket_node').length === 6,
      `ranked=${JSON.stringify(baseline.rankedNames)} links=${baseline.links.map((l) => l.kind).join(',')}`,
    );
    // 给非小火箭链接也做一次基线读取核对。
    const baselineEnv = await openCase(baseline, routes, envBehaviors(dataset, 'baseline_ab'), '2026-12-15T20:02:30.000Z');
    try {
      const baselineProbe = await baselineEnv.probeLinks();
      checks.truthy(
        '05-baseline-links',
        '基线四类地址均可由客户端读取',
        '全部已签发地址 HTTP 200',
        baselineProbe.every((link) => link.httpStatus === 200),
        baselineProbe.map((link) => `${link.key}=${link.httpStatus}`).join(', '),
      );
    } finally {
      await baselineEnv.dispose();
    }

    // =====================================================================
    // 05-D A 全未知、B 通过：单源更新 A 与全量更新的差异
    // =====================================================================
    {
      const env = await openCase(
        baseline,
        routes,
        envBehaviors(dataset, 'a_all_unknown_b_pass'),
        '2026-12-15T20:10:00.000Z',
      );
      try {
        await env.advanceBy(0);
        const singleSubmit = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'sources', sourceIds: [baseline.sourceIds.A] } },
          { 'idempotency-key': randomUUID() },
        );
        await env.waitIdle();
        const singleState = await env.captureState('single-A-all-unknown');
        states.push(singleState);
        const singleTask = latestTask(env);
        const singleNodeNames = singleTask ? taskNodeNames(env, singleTask.id) : [];
        const singleOutcomes = singleTask ? outcomeByNodeName(env, singleTask.id) : new Map<string, string>();
        const aProbes = singleNodeNames.filter((name) => name.startsWith('A '));
        const bProbes = singleNodeNames.filter((name) => name.startsWith('B '));
        checks.truthy(
          '05-D-single-A',
          'A 全未知时仅更新 A：只检测 A，沿用 A 旧结果与原时间，B 不复测、结果不变',
          '任务 scope=sources[A] 且探测 3 条 A 节点、0 条 B；发布仍含 A+B 共 6 条，全部 origin=carried_over、confirmedAt 保持 20:02Z；状态 carried_over；publishedAt 仍为 20:02Z；A 探针结果 web_unknown；所有已发链接保持 200',
          singleSubmit.status === 202 &&
            singleTask !== null &&
            singleTask.scope.kind === 'sources' &&
            singleTask.scope.sourceIds.length === 1 &&
            singleTask.scope.sourceIds[0] === baseline.sourceIds.A &&
            aProbes.length === 3 &&
            bProbes.length === 0 &&
            singleState.regions.length === 3 &&
            publishedNames(singleState).length === 6 &&
            singleState.regions.every((region) =>
              region.nodes.every(
                (node) => node.origin === 'carried_over' && node.confirmedAt === '2026-12-15T20:02:00.000Z',
              ),
            ) &&
            singleState.distributionState === 'carried_over' &&
            singleState.publishedAt === baseline.publishedAt &&
            singleOutcomes.get('A 东京 01') === 'web_unknown' &&
            singleOutcomes.get('A 东京 02') === 'web_unknown' &&
            singleOutcomes.get('A 西雅图 01') === 'web_unknown' &&
            singleState.links.every((link) => link.httpStatus === 200),
          `http=${singleSubmit.status} probesA=${aProbes.length} probesB=${bProbes.length} state=${singleState.distributionState} regions=${singleState.regions.length} nodes=${publishedNames(singleState).length} publishedAt=${singleState.publishedAt} carryOver=${JSON.stringify(singleState.carryOver)} links200=${singleState.links.every((l) => l.httpStatus === 200)}`,
          { outcomes: [...singleOutcomes.entries()], links: singleState.links },
        );

        // 全量更新同一 profile：只发布本轮通过的 B，A 旧单节点链接永久失效，A 缓存保留。
        await env.advanceTo('2026-12-15T20:15:00.000Z');
        const fullSubmit = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'full' } },
          { 'idempotency-key': randomUUID() },
        );
        await env.waitIdle();
        const fullState = await env.captureState('full-A-unknown-B-pass');
        states.push(fullState);
        const fullTask = latestTask(env);
        const fullNames = fullTask ? taskNodeNames(env, fullTask.id) : [];
        const fullOutcomes = fullTask ? outcomeByNodeName(env, fullTask.id) : new Map<string, string>();
        const aCache = env.app.storage.sources.getSourceListMetadata(baseline.sourceIds.A);
        const bCache = env.app.storage.sources.getSourceListMetadata(baseline.sourceIds.B);
        const aLinks = baseline.links
          .filter((link) => link.kind === 'shadowrocket_node' && link.nodeName?.startsWith('A '))
          .map((link) => fullState.links.find((item) => item.shortId === link.shortId))
          .filter((item): item is NonNullable<typeof item> => item !== undefined);
        const quickBody = await env.page(
          baseline.links.find((link) => link.kind === 'quick_provider')!.url,
        );
        checks.truthy(
          '05-D-full',
          '全量正常结束、A 全未知而 B 通过：只发布 B 的 3 个节点，A 旧小火箭链接永久失效，A 原始缓存 3 条保留',
          '任务 scope=full 覆盖 6 条；发布决策 published_new、仅 B 三节点且 origin=current_round/confirmedAt=20:15Z；publishedAt 更新为 20:15Z；A 旧小火箭链接 404 且已撤销；B 链接 200；A 缓存 3 条完整保留；B 成功不改变单更 A 的回退结果',
          fullSubmit.status === 202 &&
            fullTask !== null &&
            fullTask.scope.kind === 'full' &&
            fullNames.length === 6 &&
            fullState.decision === 'published_new' &&
            fullState.publishedAt === '2026-12-15T20:15:00.000Z' &&
            JSON.stringify(publishedNames(fullState).sort()) ===
              JSON.stringify(['B 东京 01', 'B 狮城 01', 'B 西雅图 01']) &&
            fullState.regions.every((region) =>
              region.nodes.every(
                (node) => node.origin === 'current_round' && node.confirmedAt === '2026-12-15T20:15:00.000Z',
              ),
            ) &&
            fullOutcomes.get('A 东京 01') === 'web_unknown' &&
            fullOutcomes.get('B 东京 01') === 'published' &&
            aLinks.every((link) => link.httpStatus === 404) &&
            aLinks.every((link) => link.status === 'revoked') &&
            baseline.links
              .filter((link) => link.kind === 'shadowrocket_node' && link.nodeName?.startsWith('B '))
              .every((link) => fullState.links.find((item) => item.shortId === link.shortId)?.httpStatus === 200) &&
            aCache?.nodeCount === 3 &&
            bCache?.nodeCount === 3 &&
            quickBody.status === 200 &&
            quickBody.body.includes('B 东京 01') &&
            !quickBody.body.includes('A 东京 01'),
          `final=${JSON.stringify(publishedNames(fullState))} decision=${fullState.decision} publishedAt=${fullState.publishedAt} AOutcome=${fullOutcomes.get('A 东京 01')} BOutcome=${fullOutcomes.get('B 东京 01')} aLinks=${aLinks.map((l) => `${l.httpStatus}/${l.status}`).join(',')} aCache=${aCache?.nodeCount} quickHasB=${quickBody.body.includes('B 东京 01')} quickHasA=${quickBody.body.includes('A 东京 01')}`,
          { links: fullState.links, carryOver: fullState.carryOver },
        );
      } finally {
        await env.dispose();
      }
    }

    // =====================================================================
    // 05-C 全未知 / 全拒 / 混合 / 整轮中断
    // =====================================================================
    {
      // 全未知
      const env = await openCase(
        baseline,
        routes,
        envBehaviors(dataset, 'all_unknown'),
        '2026-12-15T20:20:00.000Z',
      );
      try {
        await env.api<TaskSubmitResult>('POST', ROUTES.tasks, { scope: { kind: 'full' } }, { 'idempotency-key': randomUUID() });
        await env.waitIdle();
        const state = await env.captureState('all-unknown-full');
        states.push(state);
        const task = latestTask(env);
        const outcomes = task ? outcomeByNodeName(env, task.id) : new Map<string, string>();
        checks.truthy(
          '05-C-all-unknown',
          '全部无法确认：保留范围内全部合格旧结果与原时间，publishedAt 不变',
          '决策 all_unknown；6 个节点 carried_over、confirmedAt=20:02Z；publishedAt 保持 20:02Z；carryOver reasons 含 all_unknown；全部链接 200',
          state.decision === 'all_unknown' &&
            publishedNames(state).length === 6 &&
            state.regions.every((region) =>
              region.nodes.every((node) => node.origin === 'carried_over' && node.confirmedAt === '2026-12-15T20:02:00.000Z'),
            ) &&
            state.publishedAt === baseline.publishedAt &&
            (state.carryOver as { reasons?: string[] } | null)?.reasons?.includes('all_unknown') === true &&
            state.links.every((link) => link.httpStatus === 200) &&
            outcomes.get('A 东京 01') === 'web_unknown' &&
            env.app.storage.sources.getSourceListMetadata(baseline.sourceIds.A)?.nodeCount === 3,
          `decision=${state.decision} nodes=${publishedNames(state).length} publishedAt=${state.publishedAt} carryOver=${JSON.stringify(state.carryOver)}`,
        );
      } finally {
        await env.dispose();
      }

      // 全部明确受限
      const env2 = await openCase(
        baseline,
        routes,
        envBehaviors(dataset, 'all_restricted'),
        '2026-12-15T20:21:00.000Z',
      );
      try {
        await env2.api<TaskSubmitResult>('POST', ROUTES.tasks, { scope: { kind: 'full' } }, { 'idempotency-key': randomUUID() });
        await env2.waitIdle();
        const state = await env2.captureState('all-restricted-full');
        states.push(state);
        const task = latestTask(env2);
        const outcomes = task ? outcomeByNodeName(env2, task.id) : new Map<string, string>();
        checks.truthy(
          '05-C-all-restricted',
          '全部明确落选：发布空结果并更新发布时间，旧链接失效，原始清单保留',
          '决策 all_rejected、regions=0、状态 published_empty、publishedAt=20:21Z；全部小火箭链接 404 且 revoked；快捷地址 200 空内容；A/B 缓存各 3 条',
          state.decision === 'all_rejected' &&
            state.regions.length === 0 &&
            state.distributionState === 'published_empty' &&
            state.publishedAt === '2026-12-15T20:21:00.000Z' &&
            state.links
              .filter((link) => link.kind === 'shadowrocket_node')
              .every((link) => link.httpStatus === 404 && link.status === 'revoked') &&
            state.links.filter((link) => link.kind.startsWith('quick_')).every((link) => link.httpStatus === 200) &&
            outcomes.get('A 东京 01') === 'web_restricted' &&
            env2.app.storage.sources.getSourceListMetadata(baseline.sourceIds.A)?.nodeCount === 3 &&
            env2.app.storage.sources.getSourceListMetadata(baseline.sourceIds.B)?.nodeCount === 3,
          `decision=${state.decision} state=${state.distributionState} regions=${state.regions.length} publishedAt=${state.publishedAt} rockets=${state.links.filter((l) => l.kind === 'shadowrocket_node').map((l) => l.httpStatus).join(',')}`,
        );
      } finally {
        await env2.dispose();
      }

      // 混合：A 明确受限、B 未知
      const env3 = await openCase(
        baseline,
        routes,
        envBehaviors(dataset, 'a_restricted_b_unknown'),
        '2026-12-15T20:22:00.000Z',
      );
      try {
        await env3.api<TaskSubmitResult>('POST', ROUTES.tasks, { scope: { kind: 'full' } }, { 'idempotency-key': randomUUID() });
        await env3.waitIdle();
        const state = await env3.captureState('mixed-a-restricted-b-unknown');
        states.push(state);
        const task = latestTask(env3);
        const outcomes = task ? outcomeByNodeName(env3, task.id) : new Map<string, string>();
        checks.truthy(
          '05-C-mixed',
          '混合（A 明确落选、B 无法确认）：撤下 A、保留 B 旧结果与原时间，不把未知当落选或通过',
          '决策 pruned_and_carried；仅 B 三节点保留且 origin=carried_over、confirmedAt=20:02Z；publishedAt 不变；A 链接 404、B 链接 200；A 探针 web_restricted、B 探针 web_unknown',
          state.decision === 'pruned_and_carried' &&
            JSON.stringify(publishedNames(state).sort()) === JSON.stringify(['B 东京 01', 'B 狮城 01', 'B 西雅图 01']) &&
            state.regions.every((region) =>
              region.nodes.every((node) => node.origin === 'carried_over' && node.confirmedAt === '2026-12-15T20:02:00.000Z'),
            ) &&
            state.publishedAt === baseline.publishedAt &&
            baseline.links
              .filter((link) => link.kind === 'shadowrocket_node' && link.nodeName?.startsWith('A '))
              .every((link) => state.links.find((item) => item.shortId === link.shortId)?.httpStatus === 404) &&
            baseline.links
              .filter((link) => link.kind === 'shadowrocket_node' && link.nodeName?.startsWith('B '))
              .every((link) => state.links.find((item) => item.shortId === link.shortId)?.httpStatus === 200) &&
            outcomes.get('A 东京 01') === 'web_restricted' &&
            outcomes.get('B 东京 01') === 'web_unknown',
          `decision=${state.decision} nodes=${JSON.stringify(publishedNames(state))} publishedAt=${state.publishedAt} AOutcome=${outcomes.get('A 东京 01')} BOutcome=${outcomes.get('B 东京 01')}`,
        );
      } finally {
        await env3.dispose();
      }

      // 整轮中断（引擎异常退出）：已有部分新节点通过，但不发布；明确落选项撤下，其余沿用旧时间。
      const env4 = await openCase(
        baseline,
        routes,
        envBehaviors(dataset, 'baseline_ab'),
        '2026-12-15T20:23:00.000Z',
      );
      try {
        env4.executor.setOptions({
          customRun: (context, executor) => {
            const storage = executor.boundStorage();
            const snapA = context.task.sourceSnapshots.find((item) => item.sourceId === baseline!.sourceIds.A);
            const snapB = context.task.sourceSnapshots.find((item) => item.sourceId === baseline!.sourceIds.B);
            if (!snapA || !snapB) throw new Error('中断场景缺少来源快照');
            const listA = storage.sources.getSourceListVersion(snapA.sourceId, snapA.listVersion);
            const listB = storage.sources.getSourceListVersion(snapB.sourceId, snapB.listVersion);
            const rawA = listA.nodes.find((node) => node.name === 'A 东京 01');
            const rawB = listB.nodes.find((node) => node.name === 'B 东京 01');
            if (!rawA || !rawB) throw new Error('中断场景缺少目标节点');
            const observedAt = context.now();
            context.recordProbeResults({
              sourceId: snapA.sourceId,
              listVersion: snapA.listVersion,
              records: [
                makeProbeRecord(
                  snapA.sourceId,
                  snapA.listVersion,
                  rawA,
                  { kind: 'restricted', egressIp: '203.0.113.101', regionCode: 'jp', reason: 'region_unsupported' },
                  observedAt,
                ),
              ],
            });
            context.recordProbeResults({
              sourceId: snapB.sourceId,
              listVersion: snapB.listVersion,
              records: [
                makeProbeRecord(
                  snapB.sourceId,
                  snapB.listVersion,
                  rawB,
                  { kind: 'accessible', egressIp: '203.0.113.103', regionCode: 'jp', latencyMs: 5 },
                  observedAt,
                ),
              ],
            });
            return { endReason: 'engine_exit' };
          },
        });
        await env4.api<TaskSubmitResult>('POST', ROUTES.tasks, { scope: { kind: 'full' } }, { 'idempotency-key': randomUUID() });
        await env4.waitIdle();
        const state = await env4.captureState('interrupted-partial-pass');
        states.push(state);
        const task = latestTask(env4);
        const outcomes = task ? outcomeByNodeName(env4, task.id) : new Map<string, string>();
        const bNode = state.regions.flatMap((region) => region.nodes).find((node) => node.name === 'B 东京 01');
        checks.truthy(
          '05-C-interrupted',
          '整轮中断（内核异常退出）已有部分新节点通过：不发布新通过项；撤下明确落选；其余旧项沿用原时间',
          '任务 endReason=engine_exit；决策 interrupted；A 东京 01 已撤下且链接 404；其余 5 节点 carried_over、confirmedAt=20:02Z；B 东京 01 延迟仍为旧值 50 而非新值 5；publishedAt 保持 20:02Z；B 东京 01 探针结果 interrupted',
          task?.endReason === 'engine_exit' &&
            state.decision === 'interrupted' &&
            state.distributionState === 'carried_over' &&
            publishedNames(state).length === 5 &&
            !publishedNames(state).includes('A 东京 01') &&
            state.regions.every((region) =>
              region.nodes.every((node) => node.origin === 'carried_over' && node.confirmedAt === '2026-12-15T20:02:00.000Z'),
            ) &&
            bNode?.latencyMs === 50 &&
            state.publishedAt === baseline.publishedAt &&
            baseline.links
              .filter((link) => link.kind === 'shadowrocket_node' && link.nodeName === 'A 东京 01')
              .every((link) => state.links.find((item) => item.shortId === link.shortId)?.httpStatus === 404) &&
            baseline.links
              .filter((link) => link.kind === 'shadowrocket_node' && link.nodeName !== 'A 东京 01')
              .every((link) => state.links.find((item) => item.shortId === link.shortId)?.httpStatus === 200) &&
            outcomes.get('B 东京 01') === 'interrupted' &&
            outcomes.get('A 东京 01') === 'web_restricted',
          `endReason=${task?.endReason} decision=${state.decision} nodes=${JSON.stringify(publishedNames(state))} bLatency=${bNode?.latencyMs} publishedAt=${state.publishedAt} bOutcome=${outcomes.get('B 东京 01')} aOutcome=${outcomes.get('A 东京 01')}`,
        );
      } finally {
        await env4.dispose();
      }
    }

    // =====================================================================
    // 05-E 页面地区/字段/标记变化不影响排名、分组与链接
    // =====================================================================
    {
      const variants = [
        { profile: 'a_page_region_changed', label: 'Gemini 页面地区改为 KR' },
        { profile: 'a_page_region_removed', label: '移除 Gemini 页面地区字段' },
        { profile: 'a_flags_false', label: '两个内部功能标记设为 false' },
      ];
      for (const [index, variant] of variants.entries()) {
        const env = await openCase(
          baseline,
          routes,
          envBehaviors(dataset, variant.profile),
          `2026-12-15T20:3${index}:00.000Z`,
        );
        try {
          await env.api<TaskSubmitResult>('POST', ROUTES.tasks, { scope: { kind: 'full' } }, { 'idempotency-key': randomUUID() });
          await env.waitIdle();
          const state = await env.captureState(`page-variant-${variant.profile}`);
          states.push(state);
          const task = latestTask(env);
          const probe = task ? probeByName(env, task.id, 'A 东京 01') : null;
          checks.truthy(
            `05-E-${variant.profile}`,
            `仅${variant.label}：排名、分组与已发单节点链接不变`,
            '排名快照（地区/节点/延迟/出口）与基线一致；A 东京 01 页面判定仍为 accessible 且已发布；全部旧链接仍 200',
            batchSignature(state) === batchSignature(baseline.state) &&
              probe?.web?.kind === 'accessible' &&
              publishedNames(state).includes('A 东京 01') &&
              state.links.every((link) => link.httpStatus === 200),
            `sameRanking=${batchSignature(state) === batchSignature(baseline.state)} web=${probe?.web?.kind} linksAll200=${state.links.every((l) => l.httpStatus === 200)} publishedAt=${state.publishedAt}`,
            { probeWeb: probe?.web, publishedAt: state.publishedAt },
          );
        } finally {
          await env.dispose();
        }
      }
    }

    // =====================================================================
    // 05-G 网页可访问但出口轮换 / 延迟超时：不发布新资格
    // =====================================================================
    {
      const variants = [
        { profile: 'a_exit_rotated', outcome: 'egress_changed', eligibilityReason: 'egress_changed' },
        { profile: 'a_delay_timeout', outcome: 'latency_failed', eligibilityReason: 'latency_failed' },
      ];
      for (const [index, variant] of variants.entries()) {
        const env = await openCase(
          baseline,
          routes,
          envBehaviors(dataset, variant.profile),
          `2026-12-15T20:4${index}:00.000Z`,
        );
        try {
          await env.api<TaskSubmitResult>('POST', ROUTES.tasks, { scope: { kind: 'full' } }, { 'idempotency-key': randomUUID() });
          await env.waitIdle();
          const state = await env.captureState(variant.profile);
          states.push(state);
          const task = latestTask(env);
          const probe = task ? probeByName(env, task.id, 'A 东京 01') : null;
          const outcomes = task ? outcomeByNodeName(env, task.id) : new Map<string, string>();
          const probeEligibility = probe?.eligibility as { state?: string; reason?: string } | undefined;
          checks.truthy(
            `05-G-${variant.profile}`,
            variant.profile === 'a_exit_rotated'
              ? '网页可访问但出口前后 IP 变化：不发布新资格，不误报为访问受限'
              : '网页可访问但延迟检测超时：不发布新资格，不误报为访问受限',
            `A 东京 01 web=accessible、eligibility unconfirmed/${variant.eligibilityReason}、outcome=${variant.outcome}；不在新排名中；新发布其余 5 节点；旧 A 东京 01 链接 404，其余链接 200`,
            probe?.web?.kind === 'accessible' &&
              probeEligibility?.state === 'unconfirmed' &&
              probeEligibility?.reason === variant.eligibilityReason &&
              outcomes.get('A 东京 01') === variant.outcome &&
              !publishedNames(state).includes('A 东京 01') &&
              publishedNames(state).length === 5 &&
              state.decision === 'published_new' &&
              baseline.links
                .filter((link) => link.kind === 'shadowrocket_node' && link.nodeName === 'A 东京 01')
                .every((link) => state.links.find((item) => item.shortId === link.shortId)?.httpStatus === 404) &&
              baseline.links
                .filter((link) => link.kind === 'shadowrocket_node' && link.nodeName !== 'A 东京 01')
                .every((link) => state.links.find((item) => item.shortId === link.shortId)?.httpStatus === 200),
            `web=${probe?.web?.kind} eligibility=${JSON.stringify(probeEligibility)} outcome=${outcomes.get('A 东京 01')} nodes=${JSON.stringify(publishedNames(state))} decision=${state.decision} publishedAt=${state.publishedAt}`,
            { web: probe?.web, eligibility: probe?.eligibility },
          );
        } finally {
          await env.dispose();
        }
      }
    }

    // =====================================================================
    // 05-F 唯一节点明确受限：发布空结果并使旧链接失效
    // =====================================================================
    {
      const singleUrl = dataset.single_source.url;
      const singleRoutes: Record<string, string> = {
        [singleUrl]: readFixtureText(dataset.single_source.clash_subscription),
      };
      const env = new FaultEnv({
        routes: singleRoutes,
        behaviors: behaviorsFromDatasetNodes(dataset.single_source.nodes),
      });
      try {
        await env.start({ startAt: '2026-12-15T20:50:00.000Z' });
        await env.login();
        const added = await env.api<ApiSourceActionResult>('POST', ROUTES.sources, {
          name: dataset.single_source.name,
          url: singleUrl,
        });
        await env.waitIdle();
        const sourceId = added.data!.source!.id;
        const baselineState = await env.captureState('single-node-baseline');
        const location = nodeLocations(env)['唯一节点 01'];
        if (!location) throw new Error('唯一节点 01 未写入缓存');
        const onlyLink = await env.issueShadowrocket(location.sourceId, location.nodeKey);
        await env.trackLinksFromApi();
        await env.advanceTo('2026-12-15T21:00:00.000Z');
        env.executor.setBehaviors(behaviorsFromDatasetNodes(dataset.single_node_restricted_profile.nodes));
        await env.api<TaskSubmitResult>('POST', ROUTES.tasks, { scope: { kind: 'full' } }, { 'idempotency-key': randomUUID() });
        await env.waitIdle();
        const state = await env.captureState('single-node-restricted');
        states.push(state);
        const task = latestTask(env);
        const outcomes = task ? outcomeByNodeName(env, task.id) : new Map<string, string>();
        const cacheMeta = env.app.storage.sources.getSourceListMetadata(sourceId);
        const onlyLinkState = state.links.find((link) => link.shortId === onlyLink.shortId);
        checks.truthy(
          '05-F-only-node-restricted',
          '唯一节点明确受限：发布空结果、发布时间更新，旧单节点链接永久失效，原始清单保留',
          '首轮发布唯一节点且链接 200；本轮决策 all_rejected、regions=0、状态 published_empty、publishedAt=21:00Z；旧链接 404 且 revoked；原始缓存仍 1 条（唯一节点 01）；探针 web_restricted',
          baselineState.regions.length === 1 &&
            onlyLinkState?.httpStatus === 404 &&
            onlyLinkState?.status === 'revoked' &&
            state.decision === 'all_rejected' &&
            state.regions.length === 0 &&
            state.distributionState === 'published_empty' &&
            state.publishedAt === '2026-12-15T21:00:00.000Z' &&
            outcomes.get('唯一节点 01') === 'web_restricted' &&
            cacheMeta?.nodeCount === 1,
          `decision=${state.decision} regions=${state.regions.length} state=${state.distributionState} publishedAt=${state.publishedAt} onlyLink=${onlyLinkState?.httpStatus}/${onlyLinkState?.status} cache=${cacheMeta?.nodeCount}`,
        );
      } finally {
        await env.dispose();
      }
    }

    // =====================================================================
    // 05-B 同一出口去重胜者 A→B→A：旧单节点地址永久失效
    // =====================================================================
    {
      const dedupe = loadDataset<DedupeDataset>('publish-dedupe-winner-aba.json');
      const urlA = 'https://a.example.com/sub?token=fixture-publish-dedupe-a';
      const urlB = 'https://b.example.com/sub?token=fixture-publish-dedupe-b';
      const nameA = '共享出口 A 01';
      const nameB = '共享出口 B 01';
      const sharedIp = '203.0.113.110';
      const makeBehaviors = (latencyA: number, latencyB: number) =>
        new Map<string, NodeBehavior>([
          [nameA, { kind: 'accessible', egressIp: sharedIp, regionCode: 'jp', latencyMs: latencyA }],
          [nameB, { kind: 'accessible', egressIp: sharedIp, regionCode: 'jp', latencyMs: latencyB }],
        ]);
      const env = new FaultEnv({
        routes: {
          [urlA]: readFixtureText('sources/subscriptions/publish-dedupe-a.yaml'),
          [urlB]: readFixtureText('sources/subscriptions/publish-dedupe-b.yaml'),
        },
        behaviors: makeBehaviors(20, 50),
      });
      try {
        await env.start({ startAt: '2026-12-15T21:10:00.000Z' });
        await env.login();
        await env.api('POST', ROUTES.sources, { name: '共享出口 A', url: urlA });
        await env.waitIdle();
        await env.advanceBy(60_000);
        await env.api('POST', ROUTES.sources, { name: '共享出口 B', url: urlB });
        await env.waitIdle();
        await env.advanceBy(60_000);
        // 第 1 轮 A 胜出
        env.executor.setBehaviors(makeBehaviors(20, 50));
        await env.api<TaskSubmitResult>('POST', ROUTES.tasks, { scope: { kind: 'full' } }, { 'idempotency-key': randomUUID() });
        await env.waitIdle();
        const r1 = await env.captureState('aba-round1-A-wins');
        const locA = nodeLocations(env)[nameA]!;
        const locB = nodeLocations(env)[nameB]!;
        const linkA1 = await env.issueShadowrocket(locA.sourceId, locA.nodeKey);
        const a1Read = await env.page(linkA1.url);
        await env.trackLinksFromApi();
        // 第 2 轮 B 胜出
        await env.advanceTo('2026-12-15T21:20:00.000Z');
        env.executor.setBehaviors(makeBehaviors(60, 30));
        await env.api<TaskSubmitResult>('POST', ROUTES.tasks, { scope: { kind: 'full' } }, { 'idempotency-key': randomUUID() });
        await env.waitIdle();
        const r2 = await env.captureState('aba-round2-B-wins');
        const linkB1 = await env.issueShadowrocket(locB.sourceId, locB.nodeKey);
        const b1Read = await env.page(linkB1.url);
        // 第 3 轮 A 再次胜出
        await env.advanceTo('2026-12-15T21:30:00.000Z');
        env.executor.setBehaviors(makeBehaviors(10, 40));
        await env.api<TaskSubmitResult>('POST', ROUTES.tasks, { scope: { kind: 'full' } }, { 'idempotency-key': randomUUID() });
        await env.waitIdle();
        const r3 = await env.captureState('aba-round3-A-wins-again');
        const linkA2 = await env.issueShadowrocket(locA.sourceId, locA.nodeKey);
        const a2Read = await env.page(linkA2.url);
        states.push(r1, r2, r3);
        const a1InR2 = r2.links.find((link) => link.shortId === linkA1.shortId);
        const a1InR3 = r3.links.find((link) => link.shortId === linkA1.shortId);
        const b1InR3 = r3.links.find((link) => link.shortId === linkB1.shortId);
        checks.truthy(
          '05-B-aba',
          '同一出口去重胜者 A→B→A：A 第 1 轮链接在 B 胜出后永久失效，A 再次胜出须重新生成且不复用旧令牌',
          '三轮胜者依次 A、B、A；r1 后 A1 链接 200；r2 后 A1 404/revoked；r3 后 A1 仍 404、B1 404/revoked；再次签发 A 得到不同短编号与令牌指纹且 200',
          r1.regions[0]?.nodes[0]?.name === nameA &&
            r2.regions[0]?.nodes[0]?.name === nameB &&
            r3.regions[0]?.nodes[0]?.name === nameA &&
            a1Read.status === 200 &&
            a1InR2?.httpStatus === 404 &&
            a1InR2?.status === 'revoked' &&
            a1InR3?.httpStatus === 404 &&
            b1Read.status === 200 &&
            b1InR3?.httpStatus === 404 &&
            b1InR3?.status === 'revoked' &&
            linkA2.shortId !== linkA1.shortId &&
            linkA2.fingerprint !== linkA1.fingerprint &&
            a2Read.status === 200,
          `winners=${JSON.stringify([r1.regions[0]?.nodes[0]?.name, r2.regions[0]?.nodes[0]?.name, r3.regions[0]?.nodes[0]?.name])} A1r1=${a1Read.status} A1r2=${a1InR2?.httpStatus}/${a1InR2?.status} A1r3=${a1InR3?.httpStatus} B1r3=${b1InR3?.httpStatus} A2short=${linkA2.shortId} oldShort=${linkA1.shortId}`,
          {
            rounds: [
              { round: 1, nodes: publishedNames(r1), link: { shortId: linkA1.shortId, fp: linkA1.fingerprint } },
              { round: 2, nodes: publishedNames(r2), link: { shortId: linkB1.shortId, fp: linkB1.fingerprint } },
              { round: 3, nodes: publishedNames(r3), link: { shortId: linkA2.shortId, fp: linkA2.fingerprint } },
            ],
          },
        );
        tables['aba'] = { rounds: [r1, r2, r3] };
      } finally {
        await env.dispose();
      }
    }

    // =====================================================================
    // 05-A 虚拟时钟下的排队、去重、全量覆盖、取消、迟到回包与继续队列
    // =====================================================================
    {
      const cues: Array<Record<string, unknown>> = [];
      const env = new FaultEnv({
        routes,
        behaviors: envBehaviors(dataset, 'baseline_ab'),
      });
      setupRoots.push(env.root);
      try {
        await env.start({ startAt: '2026-12-15T21:40:00.000Z' });
        await env.login();
        const sourceIds = {} as Record<'A' | 'B' | 'C', string>;
        for (const key of SOURCE_KEYS) {
          const source = dataset.sources[key];
          const added = await env.api<ApiSourceActionResult>('POST', ROUTES.sources, {
            name: source.name,
            url: source.url,
          });
          await env.waitIdle();
          if (added.data?.source === null) throw new Error(`05-A 添加来源 ${key} 失败`);
          sourceIds[key] = added.data!.source!.id;
          await env.advanceBy(60_000);
        }
        const fixedNext = env.app.scheduler.getNextScheduledAt();
        checks.truthy(
          '05-A-clock-base',
          '虚拟时钟下 03:00 计划独立于手动触发',
          'nextScheduledAt=2026-12-16T19:00:00.000Z（次日 03:00 UTC+8）',
          fixedNext === '2026-12-16T19:00:00.000Z',
          `nextScheduledAt=${String(fixedNext)}`,
        );
        let nextGate: Promise<void> | null = null;
        env.executor.setOptions({
          beforeRun: async () => {
            const gate = nextGate;
            if (gate !== null) await gate;
          },
        });
        let releaseA!: () => void;
        const gateA = new Promise<void>((resolve) => {
          releaseA = resolve;
        });
        nextGate = gateA;
        await env.advanceBy(60_000);
        const tA = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'sources', sourceIds: [sourceIds.A] } },
          { 'idempotency-key': randomUUID() },
        );
        const taskAId = tA.data!.task!.task.id;
        // 等待 A 实际进入 running 并卡在门闩。
        for (let i = 0; i < 400; i += 1) {
          const running = env.app.scheduler.getCurrentStatus().running;
          if (running !== null && running.task.id === taskAId) break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const runningNow = env.app.scheduler.getCurrentStatus().running;
        checks.truthy(
          '05-A-A-running',
          '提交单源 A 后任务进入 running，执行器被门闩挂起',
          `running.task.id=${taskAId}、scope=sources[A]、status=running`,
          runningNow?.task.id === taskAId &&
            runningNow.task.status === 'running' &&
            runningNow.task.scope.kind === 'sources' &&
            runningNow.task.scope.sourceIds[0] === sourceIds.A,
          `running=${runningNow?.task.id ?? 'null'} status=${runningNow?.task.status ?? '-'}`,
        );

        // 重复 A、排队 B/C、重复 B
        const dupA = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'sources', sourceIds: [sourceIds.A] } },
          { 'idempotency-key': randomUUID() },
        );
        const reqBId = randomUUID();
        const reqCId = randomUUID();
        const reqB = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'sources', sourceIds: [sourceIds.B] } },
          { 'idempotency-key': reqBId },
        );
        const reqC = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'sources', sourceIds: [sourceIds.C] } },
          { 'idempotency-key': reqCId },
        );
        const dupB = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'sources', sourceIds: [sourceIds.B] } },
          { 'idempotency-key': randomUUID() },
        );
        const currentAfterQueue = await env.getJson<{
          running: TaskStatusView | null;
          queuedRequests: Array<{ request: { id: string; scope: unknown }; status: string; displayLabel: string; taskId: string | null; mergedIntoFull: boolean }>;
        }>(ROUTES.tasksCurrent);
        checks.truthy(
          '05-A-dedupe-union',
          '同一来源重复请求去重；不同来源待执行请求进入队列取并集',
          '重复 A 返回同一任务且 deduplicated；B/C 各生成等待请求；重复 B 返回同一请求且不新增队列项；queuedRequests 含 B、C',
          tA.status === 202 &&
            dupA.data?.deduplicated === true &&
            dupA.data?.task?.task.id === taskAId &&
            reqB.data?.deduplicated === false &&
            reqC.data?.deduplicated === false &&
            reqB.data?.task === null &&
            reqC.data?.task === null &&
            dupB.data?.deduplicated === true &&
            dupB.data?.request.request.id === reqB.data?.request.request.id &&
            currentAfterQueue.running?.task.id === taskAId &&
            currentAfterQueue.queuedRequests.filter((item) => item.taskId === null).length === 2,
          `dupA=${String(dupA.data?.deduplicated)} dupB=${String(dupB.data?.deduplicated)} reqB=${reqB.data?.request.request.id} dupBReq=${dupB.data?.request.request.id} queued=${currentAfterQueue.queuedRequests.map((q) => q.request.id).join(',')}`,
        );

        // 全量覆盖排队中的 B/C
        const reqFId = randomUUID();
        const fullSubmit = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'full' } },
          { 'idempotency-key': reqFId },
        );
        const taskFId = fullSubmit.data!.task!.task.id;
        const taskFView = await env.getJson<TaskStatusView>(`${ROUTES.tasks}/${taskFId}`);
        const bUpdateTask = await env.getJson<ApiSourceUpdateTask>(
          `${ROUTES.sources}/${sourceIds.B}/update-task`,
        );
        const mergedViews = taskFView.requests.filter((item) => item.mergedIntoFull);
        const secondFull = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'full' } },
          { 'idempotency-key': randomUUID() },
        );
        const thirdFull = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'full' } },
          { 'idempotency-key': randomUUID() },
        );
        const unfinishedBefore = env.app.storage.tasks.listUnfinishedTasks();
        checks.truthy(
          '05-A-full-overrides',
          '全量覆盖排队单源：显示「已并入全量检测」，按实际全量范围执行；持续触发合并到同一等待任务',
          `全量任务等待中且 mergedRequestIds 含 reqF/B/C；B/C 视图 mergedIntoFull=true、displayLabel=已并入全量检测；B 来源行 scope=full；再触发两次全量均 deduplicated 并指向同一 taskF；未完成任务仅 A(running) 与 taskF(queued)`,
          fullSubmit.status === 202 &&
            taskFView.task.scope.kind === 'full' &&
            taskFView.task.status === 'queued' &&
            taskFView.task.mergedRequestIds.includes(reqFId) &&
            taskFView.task.mergedRequestIds.includes(reqBId) &&
            taskFView.task.mergedRequestIds.includes(reqCId) &&
            mergedViews.length === 2 &&
            mergedViews.every((item) => item.displayLabel === '已并入全量检测' && item.status === 'queued') &&
            bUpdateTask.mergedIntoFull === true &&
            bUpdateTask.scope === 'full' &&
            bUpdateTask.message.includes('已并入全量检测') &&
            secondFull.data?.deduplicated === true &&
            secondFull.data?.task?.task.id === taskFId &&
            thirdFull.data?.deduplicated === true &&
            thirdFull.data?.task?.task.id === taskFId &&
            unfinishedBefore.length === 2 &&
            unfinishedBefore.some((task) => task.status === 'running' && task.id === taskAId) &&
            unfinishedBefore.some((task) => task.status === 'queued' && task.id === taskFId),
          `taskF=${taskFView.task.status}/${taskFView.task.scope.kind} mergedIds=${taskFView.task.mergedRequestIds.length} mergedViews=${mergedViews.map((v) => v.displayLabel).join('|')} bScope=${bUpdateTask.scope} bMsg=${bUpdateTask.message} second=${String(secondFull.data?.deduplicated)} third=${String(thirdFull.data?.deduplicated)} unfinished=${unfinishedBefore.map((t) => `${t.id.slice(0, 6)}:${t.status}`).join(',')}`,
        );
        cues.push({
          step: 'queued-full-overrides',
          taskA: taskAId,
          taskF: taskFId,
          mergedRequests: taskFView.task.mergedRequestIds,
        });

        // 释放 A，让全量任务实际运行（再挂门闩捕获运行状态）
        let releaseFull!: () => void;
        const gateFull = new Promise<void>((resolve) => {
          releaseFull = resolve;
        });
        nextGate = gateFull;
        releaseA();
        for (let i = 0; i < 400; i += 1) {
          const running = env.app.scheduler.getCurrentStatus().running;
          if (running !== null && running.task.id === taskFId) break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const runningFull = env.app.scheduler.getCurrentStatus().running;
        const bUpdateRunning = await env.getJson<ApiSourceUpdateTask>(
          `${ROUTES.sources}/${sourceIds.B}/update-task`,
        );
        const cUpdateRunning = await env.getJson<ApiSourceUpdateTask>(
          `${ROUTES.sources}/${sourceIds.C}/update-task`,
        );
        const taskAView = await env.getJson<TaskStatusView>(`${ROUTES.tasks}/${taskAId}`);
        checks.truthy(
          '05-A-running-full-scope',
          'A 运行、B 排队后全量覆盖 B：A 结束后全量按实际范围运行 A/B/C，不重复或遗漏 B',
          'A 任务 completed normal；running 为 taskF（scope=full，sourceSnapshots 含 A/B/C）；B/C 来源行显示 running、scope=full、mergedIntoFull=true；任务总数未增加',
          taskAView.task.status === 'completed' &&
            taskAView.task.endReason === 'normal' &&
            runningFull?.task.id === taskFId &&
            runningFull.task.scope.kind === 'full' &&
            runningFull.task.sourceSnapshots.map((item) => item.sourceId).sort().join(',') ===
              [sourceIds.A, sourceIds.B, sourceIds.C].sort().join(',') &&
            bUpdateRunning.status === 'running' &&
            bUpdateRunning.scope === 'full' &&
            bUpdateRunning.mergedIntoFull === true &&
            cUpdateRunning.status === 'running' &&
            cUpdateRunning.scope === 'full' &&
            env.app.storage.tasks.listUnfinishedTasks().length === 1,
          `A=${taskAView.task.status}/${taskAView.task.endReason} running=${runningFull?.task.id ?? 'null'} snapshots=${runningFull?.task.sourceSnapshots.map((s) => s.sourceId.slice(0, 6)).join(',')} b=${bUpdateRunning.status}/${bUpdateRunning.scope} c=${cUpdateRunning.status}/${cUpdateRunning.scope}`,
        );
        releaseFull();
        await env.waitIdle();
        const fullDone = await env.getJson<TaskStatusView>(`${ROUTES.tasks}/${taskFId}`);
        const fullRun = env.executor.runs[env.executor.runs.length - 1];
        const fullState = await env.captureState('full-override-completed');
        states.push(fullState);
        const taskCountAfterFull = env.app.storage.tasks.listTasks().length;
        cues.push({
          step: 'full-completed',
          taskF: taskFId,
          scope: fullDone.task.scope,
          snapshots: fullDone.task.sourceSnapshots,
          runNodes: fullRun?.nodes.length,
        });
        checks.truthy(
          '05-A-full-executed',
          '全量覆盖任务完成：实际探测 A/B/C 全部 8 个节点并按全量发布',
          'taskF completed normal；执行器仅一次读取 A/B/C 共 8 节点；发布 8 个 current_round 节点；无重复 B 任务（任务总数=初始 3 + A + F = 5）',
          fullDone.task.status === 'completed' &&
            fullDone.task.endReason === 'normal' &&
            fullRun?.sourceIds.slice().sort().join(',') ===
              [sourceIds.A, sourceIds.B, sourceIds.C].sort().join(',') &&
            fullRun?.nodes.length === 8 &&
            fullState.regions.length === 3 &&
            publishedNames(fullState).length === 8 &&
            fullState.regions.every((region) =>
              region.nodes.every((node) => node.origin === 'current_round'),
            ) &&
            taskCountAfterFull === 5,
          `status=${fullDone.task.status}/${fullDone.task.endReason} runSources=${fullRun?.sourceIds.length} runNodes=${fullRun?.nodes.length} published=${publishedNames(fullState).length} tasks=${taskCountAfterFull}`,
        );

        // 取消运行中任务 + 迟到回包拒绝 + 继续排队任务
        const lateErrors: Array<{ taskId: string; code: string }> = [];
        let customFirst = true;
        let releaseCancel!: () => void;
        const gateCancel = new Promise<void>((resolve) => {
          releaseCancel = resolve;
        });
        env.executor.setOptions({
          beforeRun: undefined,
          customRun: async (context, executor) => {
            if (!customFirst) return await executor.runStandard(context);
            customFirst = false;
            const storage = executor.boundStorage();
            const captured = context.task.sourceSnapshots.map((snap) => {
              const list = storage.sources.getSourceListVersion(snap.sourceId, snap.listVersion);
              const observedAt = context.now();
              return {
                snap,
                records: list.nodes.map((raw) =>
                  makeProbeRecord(
                    snap.sourceId,
                    snap.listVersion,
                    raw,
                    { kind: 'accessible', egressIp: '203.0.113.210', regionCode: 'jp', latencyMs: 20 },
                    observedAt,
                  ),
                ),
              };
            });
            await gateCancel;
            for (const item of captured) {
              try {
                context.recordProbeResults({
                  sourceId: item.snap.sourceId,
                  listVersion: item.snap.listVersion,
                  records: item.records,
                });
              } catch (error) {
                const code = (error as { code?: string }).code ?? String(error);
                lateErrors.push({ taskId: context.task.id, code });
              }
            }
            return { endReason: 'normal' };
          },
        });
        nextGate = null;
        await env.advanceBy(60_000);
        const submitG = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'full' } },
          { 'idempotency-key': randomUUID() },
        );
        const taskGId = submitG.data!.task!.task.id;
        for (let i = 0; i < 400; i += 1) {
          const running = env.app.scheduler.getCurrentStatus().running;
          if (running !== null && running.task.id === taskGId) break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const submitH = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'full' } },
          { 'idempotency-key': randomUUID() },
        );
        const taskHId = submitH.data!.task!.task.id;
        const publishedBeforeCancel = (await env.homeSnapshot()).publishedAt;
        const cancelResponse = await env.api<TaskStatusView>(
          'POST',
          `${ROUTES.tasks}/${taskGId}/cancel`,
          {},
        );
        releaseCancel();
        await env.waitIdle();
        for (let i = 0; i < 100; i += 1) {
          if (lateErrors.length > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await env.waitIdle();
        const viewG = await env.getJson<TaskStatusView>(`${ROUTES.tasks}/${taskGId}`);
        const viewH = await env.getJson<TaskStatusView>(`${ROUTES.tasks}/${taskHId}`);
        const probesG = env.app.storage.tasks.getProbeRecords(taskGId);
        const probesH = env.app.storage.tasks.getProbeRecords(taskHId);
        const stateAfterCancel = await env.captureState('cancel-and-late-response');
        states.push(stateAfterCancel);
        checks.truthy(
          '05-A-cancel-late-continue',
          '取消运行中任务：结束原因 cancelled，迟到回包被拒绝，不写入当前轮；后续排队任务继续执行',
          '取消接口返回 completed/cancelled；taskG 探针 0 条且迟到写入错误 TASK_CLOSED；queued full H 随后正常完成并发布 8 节点；取消本身不发布新结果，最终 publishedAt 由 H 更新',
          cancelResponse.status === 200 &&
            cancelResponse.data?.task.status === 'completed' &&
            cancelResponse.data?.task.endReason === 'cancelled' &&
            viewG.task.endReason === 'cancelled' &&
            probesG.length === 0 &&
            lateErrors.some((item) => item.taskId === taskGId && item.code === 'TASK_CLOSED') &&
            viewH.task.status === 'completed' &&
            viewH.task.endReason === 'normal' &&
            probesH.length === 8 &&
            stateAfterCancel.publishedAt !== publishedBeforeCancel &&
            publishedNames(stateAfterCancel).length === 8,
          `cancelHTTP=${cancelResponse.status} G=${viewG.task.status}/${viewG.task.endReason} probesG=${probesG.length} late=${JSON.stringify(lateErrors)} H=${viewH.task.status}/${viewH.task.endReason} probesH=${probesH.length} publishedAt=${publishedBeforeCancel}->${stateAfterCancel.publishedAt}`,
        );
        cues.push({
          step: 'cancel-and-late',
          taskG: taskGId,
          taskH: taskHId,
          lateErrors,
        });
        tables['scheduling'] = { cues };
      } finally {
        await env.dispose();
      }
    }

    // =====================================================================
    // 05-A 补充：配置被替换后旧版本迟到回包不得写回
    // =====================================================================
    {
      const env = await openCase(
        baseline,
        routes,
        envBehaviors(dataset, 'baseline_ab'),
        '2026-12-15T21:50:00.000Z',
      );
      try {
        let releaseReplace!: () => void;
        const gateReplace = new Promise<void>((resolve) => {
          releaseReplace = resolve;
        });
        let customUsed = false;
        let recordedError: string | null = null;
        env.executor.setOptions({
          customRun: async (context, executor) => {
            if (customUsed) return await executor.runStandard(context);
            customUsed = true;
            const storage = executor.boundStorage();
            const snapshot = context.task.sourceSnapshots.find(
              (item) => item.sourceId === baseline!.sourceIds.A,
            );
            if (!snapshot) throw new Error('版本替换场景缺少 A 快照');
            const list = storage.sources.getSourceListVersion(snapshot.sourceId, snapshot.listVersion);
            const raw = list.nodes[0]!;
            const records = [
              makeProbeRecord(
                snapshot.sourceId,
                snapshot.listVersion,
                raw,
                { kind: 'accessible', egressIp: '203.0.113.101', regionCode: 'jp', latencyMs: 10 },
                context.now(),
              ),
            ];
            await gateReplace;
            try {
              context.recordProbeResults({
                sourceId: snapshot.sourceId,
                listVersion: snapshot.listVersion,
                records,
              });
            } catch (error) {
              recordedError = (error as { code?: string }).code ?? String(error);
            }
            return { endReason: 'normal' };
          },
        });
        await env.advanceBy(60_000);
        const submit = await env.api<TaskSubmitResult>(
          'POST',
          ROUTES.tasks,
          { scope: { kind: 'full' } },
          { 'idempotency-key': randomUUID() },
        );
        const oldTaskId = submit.data!.task!.task.id;
        for (let i = 0; i < 400; i += 1) {
          const running = env.app.scheduler.getCurrentStatus().running;
          if (running !== null && running.task.id === oldTaskId) break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const newUrl = 'https://a-new.example.com/sub?token=fixture-publish-a-v2';
        env.routeStub.set(
          newUrl,
          readFixtureText(dataset.sources.A.clash_subscription),
        );
        const edit = await env.api<ApiSourceActionResult>(
          'PUT',
          `${ROUTES.sources}/${baseline.sourceIds.A}`,
          { name: dataset.sources.A.name, url: newUrl },
        );
        const oldSourceBeforeRelease = env.app.storage.sources.getSource(baseline.sourceIds.A);
        releaseReplace();
        await env.waitIdle();
        const oldTaskProbes = env.app.storage.tasks.getProbeRecords(oldTaskId);
        const oldTaskView = await env.getJson<TaskStatusView>(`${ROUTES.tasks}/${oldTaskId}`);
        const newTaskCandidates = env.app.storage.tasks
          .listTasks()
          .filter(
            (task) =>
              task.id !== oldTaskId &&
              task.scope.kind === 'sources' &&
              task.scope.sourceIds.includes(baseline!.sourceIds.A),
          )
          .sort((a, b) => (a.requestedAt < b.requestedAt ? -1 : a.requestedAt > b.requestedAt ? 1 : 0));
        const newTask = newTaskCandidates[newTaskCandidates.length - 1] ?? null;
        const newTaskProbes = newTask ? env.app.storage.tasks.getProbeRecords(newTask.id) : [];
        const state = await env.captureState('version-replaced-late-write');
        states.push(state);
        checks.truthy(
          '05-A-stale-version-rejected',
          '检测途中配置被替换：旧版本迟到的探测结果被拒绝（旧清单版本不可读时为 VERSION_CONFLICT，版本已变状态冲突为 STATE_CONFLICT），不写回旧轮；新版本复测后正常发布',
          `换链成功并递增 listVersion（≥3）；旧全量任务探针 0 条、迟到写入被拒绝（VERSION_CONFLICT 或 STATE_CONFLICT）；待执行 A 单源任务按换链已保存的新版本覆盖 3 条且 normal；最终发布包含新通过节点且发布时间更新`,
          edit.status === 200 &&
            edit.data?.ok === true &&
            (recordedError === 'STATE_CONFLICT' || recordedError === 'VERSION_CONFLICT') &&
            oldTaskProbes.length === 0 &&
            oldTaskView.task.status === 'completed' &&
            oldSourceBeforeRelease !== null &&
            newTask !== null &&
            newTask.scope.kind === 'sources' &&
            newTaskProbes.length === 3 &&
            newTaskProbes.every((probe) => probe.listVersion === oldSourceBeforeRelease.listVersion) &&
            state.publishedAt !== baseline.publishedAt &&
            publishedNames(state).includes('A 东京 01'),
          `edit=${edit.status}/ok=${String(edit.data?.ok)} recordedError=${recordedError} oldProbes=${oldTaskProbes.length} oldStatus=${oldTaskView.task.status}/${oldTaskView.task.endReason} newTask=${newTask?.scope.kind}/${newTaskProbes.length} probeVersions=${[...new Set(newTaskProbes.map((p) => p.listVersion))].join(',')} newVersion=${oldSourceBeforeRelease?.listVersion} publishedAt=${state.publishedAt} includesA=${publishedNames(state).includes('A 东京 01')} names=${JSON.stringify(publishedNames(state))}`,
          { newTaskId: newTask?.id },
        );
      } finally {
        await env.dispose();
      }
    }
  } catch (error) {
    checks.add(
      '05-scenario-error',
      '场景执行异常',
      '完整执行 05 场景',
      error instanceof Error ? error.message : String(error),
      false,
      error instanceof Error ? error.stack : undefined,
    );
    return {
      id: '05-publish-consistency',
      title: '发布一致性：虚拟时钟、排队覆盖、取消中断、全未知/全拒/混合、A→B→A 与部分通过',
      acceptanceGroups: ['05', '13'],
      checks: checks.items,
      states,
      tables,
      error: error instanceof Error ? `${error.stack ?? error.message}` : String(error),
    };
  } finally {
    for (const root of setupRoots) rmSync(root, { recursive: true, force: true });
  }

  return {
    id: '05-publish-consistency',
    title: '发布一致性：虚拟时钟、排队覆盖、取消中断、全未知/全拒/混合、A→B→A 与部分通过',
    acceptanceGroups: ['05', '13'],
    checks: checks.items,
    states,
    tables,
    notes: [
      '05-E 仅改页面地区/移除字段/内部标记时排名与分组逐项一致；实现按发布决策表 published_new 将 publishedAt 更新为本轮发布时刻、旧节点确认时间随本轮通过更新（验收 05-E 仅要求排名、分组与已发链接不变，未要求旧发布时间不变；旧记录“旧发布时间不变”为误读）。',
      '05-G 出口轮换或延迟失败时网页判定保持 accessible，排名资格分别为 egress_changed / latency_failed；同轮同范围其他节点通过且任务正常结束时，按发布决策表 published_new 发布其余节点并撤下 A 东京 01 的旧链接，未进入旧结果沿用分支；旧结果沿用仅在范围内无通过项且旧记录仍有资格时触发（由 05-C 全未知验证）。',
      '05-A 版本替换检查使用换链（同连接参数）验证旧任务迟到写回被拒绝：旧清单版本不可读返回 VERSION_CONFLICT（来源停用等状态变化返回 STATE_CONFLICT），两种均不写回；待执行新版本单源任务自动接续并发布。',
    ],
  };
}

function envBehaviors(dataset: PublishConsistencyDataset, profile: string): Map<string, NodeBehavior> {
  const selected = dataset.profiles[profile];
  if (!selected) throw new Error(`缺少 profile：${profile}`);
  return behaviorsFromDatasetNodes(selected.nodes);
}
