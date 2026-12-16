import { randomUUID } from 'node:crypto';
import { ROUTES, type ApiSourceActionResult, type TaskSubmitResult, type ConfigSubscriptionMutationData, type ApiHomeSnapshot } from '@proxyhub/contracts';
import {
  CheckList,
  FaultEnv,
  behaviorsFromDatasetNodes,
  httpErrorRoute,
  loadDataset,
  readFixtureText,
  type DatasetNode,
  type NodeBehavior,
  type PublishStateSnapshot,
  type ScenarioResult,
} from '../lib.ts';

interface MultiSourceDataset {
  sources: Record<'A' | 'B' | 'C', { name: string; url: string; clash_subscription: string; v2_clash_subscription?: string }>;
  v1: { nodes: DatasetNode[]; expected_round: { ranking: Record<string, Array<{ node_id: string; latency_ms: number }>> } };
  v2: { nodes: DatasetNode[]; expected_round: { ranking: Record<string, Array<{ node_id: string; latency_ms: number }>> } };
}

const TEMPLATE = readFixtureText('templates/clash/single-provider.yaml');

function publishedNames(state: PublishStateSnapshot): string[] {
  return state.regions.flatMap((region) => region.nodes.map((node) => node.name));
}

function regionNames(state: PublishStateSnapshot, regionCode: string): string[] {
  return state.regions.find((region) => region.regionCode === regionCode)?.nodes.map((n) => n.name) ?? [];
}

function nodeCountFromProviderYaml(body: string): number {
  return (body.match(/^  - /gm) ?? []).length;
}

export async function runMultiSourceScenario(): Promise<ScenarioResult> {
  const checks = new CheckList();
  const states: PublishStateSnapshot[] = [];
  const tables: Record<string, unknown> = {};
  const envs: FaultEnv[] = [];
  try {
    const dataset = loadDataset<MultiSourceDataset>('multi-source-update.json');
    const routeA = readFixtureText(dataset.sources.A.clash_subscription);
    const routeB = readFixtureText(dataset.sources.B.clash_subscription);
    const routeC = readFixtureText(dataset.sources.C.clash_subscription);
    const routeBV2 = readFixtureText(dataset.sources.B.v2_clash_subscription!);
    const nameById = new Map<string, string>();
    for (const node of [...dataset.v1.nodes, ...dataset.v2.nodes]) {
      if (node.node_id !== undefined) nameById.set(node.node_id, node.name);
    }
    const expectedV1 = {
      jp: dataset.v1.expected_round.ranking['JP']!.map((item) => nameById.get(item.node_id)!),
      us: dataset.v1.expected_round.ranking['US']!.map((item) => nameById.get(item.node_id)!),
    };
    const expectedV2 = {
      jp: dataset.v2.expected_round.ranking['JP']!.map((item) => nameById.get(item.node_id)!),
      us: dataset.v2.expected_round.ranking['US']!.map((item) => nameById.get(item.node_id)!),
    };

    const env = new FaultEnv({
      routes: {
        [dataset.sources.A.url]: routeA,
        [dataset.sources.B.url]: routeB,
        [dataset.sources.C.url]: routeC,
      },
      behaviors: behaviorsFromDatasetNodes(dataset.v1.nodes),
    });
    envs.push(env);
    await env.start({ startAt: '2026-12-15T20:00:00.000Z', maxLoginFailures: 1000 });
    await env.login();
    const sourceIds = {} as Record<'A' | 'B' | 'C', string>;
    for (const key of ['A', 'B', 'C'] as const) {
      const added = await env.api<ApiSourceActionResult>('POST', ROUTES.sources, {
        name: dataset.sources[key].name,
        url: dataset.sources[key].url,
      });
      await env.waitIdle();
      if (added.data?.source === null) throw new Error(`多来源场景添加 ${key} 失败`);
      sourceIds[key] = added.data!.source!.id;
    }
    const baseline = await env.captureState('multi-source-v1');
    states.push(baseline);
    const baselineMeta = {
      A: env.app.storage.sources.getSourceListMetadata(sourceIds.A)?.nodeCount,
      B: env.app.storage.sources.getSourceListMetadata(sourceIds.B)?.nodeCount,
      C: env.app.storage.sources.getSourceListMetadata(sourceIds.C)?.nodeCount,
      fetchCounts: {
        A: env.routeStub.count(dataset.sources.A.url),
        B: env.routeStub.count(dataset.sources.B.url),
        C: env.routeStub.count(dataset.sources.C.url),
      },
    };
    checks.truthy(
      '04-E-v1-merged',
      '三来源初始合并去重：A/B/C 各自缓存并合并为 v1 排名',
      `缓存 A=4、B=3、C=2；v1 JP=${JSON.stringify(expectedV1.jp)}、US=${JSON.stringify(expectedV1.us)}；各源拉取 1 次`,
      baselineMeta.A === 4 &&
        baselineMeta.B === 3 &&
        baselineMeta.C === 2 &&
        JSON.stringify(regionNames(baseline, 'jp')) === JSON.stringify(expectedV1.jp) &&
        JSON.stringify(regionNames(baseline, 'us')) === JSON.stringify(expectedV1.us) &&
        baselineMeta.fetchCounts.A === 1 &&
        baselineMeta.fetchCounts.B === 1 &&
        baselineMeta.fetchCounts.C === 1,
      `cache=${JSON.stringify(baselineMeta)} jp=${JSON.stringify(regionNames(baseline, 'jp'))} us=${JSON.stringify(regionNames(baseline, 'us'))}`,
      { expectedV1, baselineMeta },
    );
    const baselineFetchTimes = Object.fromEntries(
      env.app.storage.sources
        .listSources()
        .map((source) => [source.id, source.fetchStatus.lastSuccessAt]),
    );
    const baselineNodes = new Map(
      baseline.regions.flatMap((region) =>
        region.nodes.map((node) => [node.name, node] as const),
      ),
    );

    // 签发 B 源两个节点的单节点链接、快捷地址与两份不同上限的配置订阅
    const locB = (() => {
      const source = env.app.storage.sources.getSource(sourceIds.B)!;
      const list = env.app.storage.sources.getSourceListVersion(sourceIds.B, source.listVersion);
      return Object.fromEntries(list.nodes.map((node) => [node.name, node.nodeKey]));
    })();
    const bJp1Name = nameById.get('b-jp-1')!;
    const bUs1Name = nameById.get('b-us-1')!;
    const bUs2Name = nameById.get('b-us-2')!;
    const rocketBjp1 = await env.issueShadowrocket(sourceIds.B, locB[bJp1Name]!);
    const rocketBus1 = await env.issueShadowrocket(sourceIds.B, locB[bUs1Name]!);
    const quick = await env.issueQuick('clash', 5);
    const cfg1 = await env.api<ConfigSubscriptionMutationData>(
      'POST',
      ROUTES.configSubscriptions,
      {
        name: '多来源上限 1',
        client: 'clash',
        template: { kind: 'upload', filename: 'single-provider.yaml', content: TEMPLATE },
        targetId: 'main',
        regionLimit: 1,
      },
      { 'idempotency-key': randomUUID() },
    );
    const cfg5 = await env.api<ConfigSubscriptionMutationData>(
      'POST',
      ROUTES.configSubscriptions,
      {
        name: '多来源上限 5',
        client: 'clash',
        template: { kind: 'upload', filename: 'single-provider.yaml', content: TEMPLATE },
        targetId: 'main',
        regionLimit: 5,
      },
      { 'idempotency-key': randomUUID() },
    );
    await env.trackLinksFromApi();
    const cfg1Path = new URL(cfg1.data!.config.providerUrl!).pathname;
    const cfg5Path = new URL(cfg5.data!.config.providerUrl!).pathname;
    const v1Cfg1Count = nodeCountFromProviderYaml((await env.page(cfg1Path)).body);
    const v1Cfg5Count = nodeCountFromProviderYaml((await env.page(cfg5Path)).body);
    checks.truthy(
      '04-E-v1-links-cfg',
      'v1 已发布结果按各配置上限取值：上限 1 取每地区第 1 名共 2 个，上限 5 取 7 个',
      'v1 上限 1 节点数 2（JP B 东京 01、US B 西雅图 01）、上限 5 节点数 7；全部链接 200',
      v1Cfg1Count === 2 &&
        v1Cfg5Count === 7 &&
        (await env.page(rocketBjp1.url)).status === 200 &&
        (await env.page(rocketBus1.url)).status === 200 &&
        (await env.page(quick.url)).status === 200,
      `v1cfg1=${v1Cfg1Count} v1cfg5=${v1Cfg5Count}`,
    );

    // 仅更新 B：更换清单为 v2；A/C 拉取时间与探测结果保持原样
    await env.advanceBy(20 * 60 * 1000);
    env.routeStub.set(dataset.sources.B.url, routeBV2);
    env.executor.setBehaviors(
      behaviorsFromDatasetNodes([...dataset.v1.nodes, ...dataset.v2.nodes]),
    );
    const refreshStartedAt = env.nowIso();
    const refresh = await env.api<unknown>('POST', `${ROUTES.sources}/${sourceIds.B}/refresh`, {});
    await env.waitIdle();
    const afterState = await env.captureState('multi-source-v2-B-updated');
    states.push(afterState);
    const tasks = env.app.storage.tasks.listTasks();
    const updateTask = tasks[tasks.length - 1];
    const updateProbes = updateTask ? env.app.storage.tasks.getProbeRecords(updateTask.id) : [];
    const sourceAfter = Object.fromEntries(
      env.app.storage.sources.listSources().map((source) => [source.id, source]),
    );
    const fetchCountsAfter = {
      A: env.routeStub.count(dataset.sources.A.url),
      B: env.routeStub.count(dataset.sources.B.url),
      C: env.routeStub.count(dataset.sources.C.url),
    };
    const carriedA = afterState.regions
      .flatMap((region) => region.nodes)
      .filter((node) => node.sourceId === sourceIds.A);
    const carriedC = afterState.regions
      .flatMap((region) => region.nodes)
      .filter((node) => node.sourceId === sourceIds.C);
    const v2Nodes = afterState.regions.flatMap((region) => region.nodes);
    const bNodeNames = v2Nodes.filter((node) => node.sourceId === sourceIds.B).map((node) => node.name);
    checks.truthy(
      '04-E-single-source-update',
      '仅更新单个来源 B：只拉取并复测 B；A/C 拉取时间与结果保持原样，合并去重后重新排名',
      `refresh 返回 202；拉取次数 A=1/B=2/C=1；A/C lastSuccessAt 保持原值；B lastSuccessAt=${refreshStartedAt}；任务 scope=sources[B] 且仅探测 B 的 2 个新节点；发布 v2 排名 JP=${JSON.stringify(expectedV2.jp)}、US=${JSON.stringify(expectedV2.us)}；A/C 发布节点（含原保留池中胜出者 A 东京 01）origin=carried_over 且确认时间保持 20:00Z`,
      refresh.status === 202 &&
        fetchCountsAfter.A === 1 &&
        fetchCountsAfter.B === 2 &&
        fetchCountsAfter.C === 1 &&
        sourceAfter[sourceIds.A]?.fetchStatus.lastSuccessAt === baselineFetchTimes[sourceIds.A] &&
        sourceAfter[sourceIds.C]?.fetchStatus.lastSuccessAt === baselineFetchTimes[sourceIds.C] &&
        sourceAfter[sourceIds.B]?.fetchStatus.lastSuccessAt === refreshStartedAt &&
        env.app.storage.sources.getSourceListMetadata(sourceIds.B)?.nodeCount === 2 &&
        updateTask !== undefined &&
        updateTask.scope.kind === 'sources' &&
        updateTask.scope.sourceIds[0] === sourceIds.B &&
        updateTask.endReason === 'normal' &&
        updateProbes.length === 2 &&
        updateProbes.every((probe) => probe.sourceId === sourceIds.B) &&
        JSON.stringify(regionNames(afterState, 'jp')) === JSON.stringify(expectedV2.jp) &&
        JSON.stringify(regionNames(afterState, 'us')) === JSON.stringify(expectedV2.us) &&
        publishedNames(afterState).length === 7 &&
        carriedA.length === 3 &&
        carriedA.every((node) => node.origin === 'carried_over' && node.confirmedAt === '2026-12-15T20:00:00.000Z') &&
        carriedC.length === 2 &&
        carriedC.every((node) => node.origin === 'carried_over' && node.confirmedAt === '2026-12-15T20:00:00.000Z') &&
        bNodeNames.includes(bUs1Name) &&
        !bNodeNames.includes(bJp1Name),
      `http=${refresh.status} fetch=${JSON.stringify(fetchCountsAfter)} lastA=${sourceAfter[sourceIds.A]?.fetchStatus.lastSuccessAt}/${baselineFetchTimes[sourceIds.A]} lastB=${sourceAfter[sourceIds.B]?.fetchStatus.lastSuccessAt}/${refreshStartedAt} lastC=${sourceAfter[sourceIds.C]?.fetchStatus.lastSuccessAt}/${baselineFetchTimes[sourceIds.C]} probes=${updateProbes.length} scope=${updateTask?.scope.kind} jp=${JSON.stringify(regionNames(afterState, 'jp'))} us=${JSON.stringify(regionNames(afterState, 'us'))} carriedA=${carriedA.map((n) => `${n.name}:${n.origin}`).join(',')}`,
      { expectedV2, baselineFetchTimes, v2Nodes: v2Nodes.map((n) => ({ name: n.name, origin: n.origin, latencyMs: n.latencyMs, confirmedAt: n.confirmedAt })) },
    );

    // 链接与配置上限：b-jp-1 消失旧链接永久失效；b-us-1 连接不变旧链接仍有效；两份配置各按上限取值
    const bjp1Link = afterState.links.find((link) => link.shortId === rocketBjp1.shortId);
    const bus1Link = afterState.links.find((link) => link.shortId === rocketBus1.shortId);
    const v2Cfg1Body = (await env.page(cfg1Path)).body;
    const v2Cfg5Body = (await env.page(cfg5Path)).body;
    const v2Cfg1Count = nodeCountFromProviderYaml(v2Cfg1Body);
    const v2Cfg5Count = nodeCountFromProviderYaml(v2Cfg5Body);
    const updatedBNode = v2Nodes.find((node) => node.name === bUs1Name);
    checks.truthy(
      '04-E-v2-links-and-config-limits',
      'B 清单撤下节点旧链接失效、连接未变节点链接保留；合并排名后两份配置仍按各自上限取值',
      'b-jp-1 旧小火箭 404 且 revoked；b-us-1 旧小火箭 200；快捷地址 200；上限 1 配置返回 2 个（含 a-jp-1、b-us-1）、上限 5 返回 7 个；b-us-1 延迟更新为 110ms',
      bjp1Link?.httpStatus === 404 &&
        bjp1Link?.status === 'revoked' &&
        bus1Link?.httpStatus === 200 &&
        afterState.links.find((link) => link.shortId === quick.shortId)?.httpStatus === 200 &&
        v2Cfg1Count === 2 &&
        v2Cfg5Count === 7 &&
        v2Cfg1Body.includes(nameById.get('a-jp-1')!) &&
        v2Cfg1Body.includes(bUs1Name) &&
        updatedBNode?.latencyMs === 110 &&
        !afterState.regions.some((region) => region.nodes.some((node) => node.name === bUs2Name)),
      `bJp1=${bjp1Link?.httpStatus}/${bjp1Link?.status} bUs1=${bus1Link?.httpStatus} quick=${afterState.links.find((l) => l.shortId === quick.shortId)?.httpStatus} cfg1=${v2Cfg1Count} cfg5=${v2Cfg5Count} bUs1Latency=${updatedBNode?.latencyMs}`,
      {
        links: afterState.links.map((link) => ({
          key: link.key,
          shortId: link.shortId,
          httpStatus: link.httpStatus,
          status: link.status,
        })),
        v2Cfg1Count,
        v2Cfg5Count,
      },
    );
    tables['multiSource'] = {
      v1: { jp: expectedV1.jp, us: expectedV1.us, fetchCounts: baselineMeta.fetchCounts },
      v2: {
        jp: expectedV2.jp,
        us: expectedV2.us,
        fetchCounts: fetchCountsAfter,
        lastSuccessAt: {
          A: sourceAfter[sourceIds.A]?.fetchStatus.lastSuccessAt,
          B: sourceAfter[sourceIds.B]?.fetchStatus.lastSuccessAt,
          C: sourceAfter[sourceIds.C]?.fetchStatus.lastSuccessAt,
        },
      },
    };

    // 04-A 首次拉取失败且无缓存：明确提示并跳过；恢复后重试成功
    {
      const failUrl = 'https://fail.proxyhub-fixture.invalid/sub/update-a.yaml';
      const failEnv = new FaultEnv({
        routes: { [failUrl]: httpErrorRoute(500) },
        behaviors: behaviorsFromDatasetNodes(dataset.v1.nodes),
      });
      envs.push(failEnv);
      await failEnv.start({ startAt: '2026-12-15T20:30:00.000Z', maxLoginFailures: 1000 });
      await failEnv.login();
      const failedAdd = await failEnv.api<ApiSourceActionResult>('POST', ROUTES.sources, {
        name: '首次失败来源',
        url: failUrl,
      });
      await failEnv.waitIdle();
      const failedSource = (await failEnv.sources())[0];
      const failedHome: ApiHomeSnapshot = await failEnv.homeSnapshot();
      const failedTasks = failEnv.app.storage.tasks.listTasks().length;
      const retryAfterRecovery = await (async () => {
        failEnv.routeStub.set(failUrl, routeA);
        const refresh = await failEnv.api<unknown>(
          'POST',
          `${ROUTES.sources}/${failedSource!.id}/refresh`,
          {},
        );
        await failEnv.waitIdle();
        const restoredSource = (await failEnv.sources())[0];
        const restoredHome = await failEnv.homeSnapshot();
        return {
          status: refresh.status,
          state: restoredSource?.syncState,
          nodeCount: restoredSource?.nodeCount,
          homeState: restoredHome.state,
          ranked: restoredHome.stats.rankedNodeCount,
        };
      })();
      checks.truthy(
        '04-A-first-fetch-fail-no-cache',
        '首次拉取失败且无缓存：提示暂无可用缓存、跳过该来源且不生成假结果；恢复后重试成功',
        'POST /api/sources 返回 200 且 body.ok=false、message 含「暂无可用缓存」；来源 syncState=failed_no_cache、nodeCount=null；未创建检测任务；首页 state=unpublished；恢复路由后 refresh 成功、缓存 4 条并发布 3 个合格节点',
        failedAdd.status === 200 &&
          failedAdd.data?.ok === false &&
          failedAdd.data.message.includes('暂无可用缓存') === true &&
          failedSource?.syncState === 'failed_no_cache' &&
          failedSource?.nodeCount === null &&
          failedTasks === 0 &&
          failedHome.state === 'unpublished' &&
          retryAfterRecovery.status === 202 &&
          retryAfterRecovery.state === 'ok' &&
          retryAfterRecovery.nodeCount === 4 &&
          retryAfterRecovery.homeState === 'published' &&
          retryAfterRecovery.ranked === 3,
        `add=${failedAdd.status}/${String(failedAdd.data?.ok)} msg=${failedAdd.data?.message} state=${failedSource?.syncState} nodes=${String(failedSource?.nodeCount)} tasks=${failedTasks} home=${failedHome.state} retry=${JSON.stringify(retryAfterRecovery)}`,
      );
      await failEnv.dispose();
    }
  } catch (error) {
    checks.add(
      '04-E-scenario-error',
      '多来源更新场景执行异常',
      '完整执行 04-E 场景',
      error instanceof Error ? error.message : String(error),
      false,
      error instanceof Error ? error.stack : undefined,
    );
    return {
      id: '04-multi-source-update',
      title: '故障回退补充：多来源单源更新与首次失败无缓存',
      acceptanceGroups: ['04'],
      checks: checks.items,
      states,
      tables,
      error: error instanceof Error ? `${error.stack ?? error.message}` : String(error),
    };
  } finally {
    for (const env of envs) {
      try {
        await env.dispose();
      } catch {
        // 已释放。
      }
    }
  }

  return {
    id: '04-multi-source-update',
    title: '故障回退补充：多来源单源更新与首次失败无缓存',
    acceptanceGroups: ['04'],
    checks: checks.items,
    states,
    tables,
    notes: [
      '单源更新经 POST /api/sources/:id/refresh 提交单源任务；prepareTask 仅刷新所选来源 B，其余来源不拉取、不探测，发布时沿用其旧确认时间。',
    ],
  };
}
