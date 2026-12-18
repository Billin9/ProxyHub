import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type {
  EgressObservation,
  LatencyObservation,
  NonSelectedReason,
  UnknownReason,
  WebVerdict,
} from '@proxyhub/contracts';
import {
  COMPATIBLE_BOTH,
  CONVERSION_ERROR_BOTH,
  INCOMPATIBLE_BOTH,
  UNKNOWN_REGION_BUCKET,
  evaluateRankingEligibility,
  nodeRefKey,
  rankRound,
  selectRoundForLimit,
  toRoundStats,
  updateRegionLimit,
  type FullOutcome,
  type NodeCompatibility,
  type RankedRegion,
  type RankingCandidateInput,
  type RoundRanking,
  type RoundSelection,
  type RoundSummary,
} from '../src/ranking/index.ts';

const OBSERVED_AT = '2026-12-16T19:04:00.000Z';

interface FixtureGemini {
  verdict?: string;
  page_region?: string | null;
  internal_flags?: unknown;
  unknown_reason?: string;
}

interface FixtureNode {
  node_id: string;
  source_id: string;
  name: string;
  exit_ip?: string | null;
  exit_ip_before?: string | null;
  exit_ip_after?: string | null;
  exit_geo?: string | null;
  latency_ms?: number | null;
  latency_error?: string | null;
  gemini?: FixtureGemini | null;
  static_compatible?: boolean;
  fixture_fault?: string | null;
}

interface FixtureRankingEntry {
  rank: number;
  node_id: string;
  source_id: string;
  name: string;
  exit_ip: string;
  latency_ms: number;
  page_region?: string | null;
}

interface FixtureRegionSummary {
  candidates: number;
  accessible: number;
  restricted: number;
  unknown: number;
  not_probed: number;
  by_reason: Record<string, number>;
  ranked: number;
}

interface FixtureSummary {
  checked: number;
  accessible: number;
  restricted: number;
  unknown: number;
  not_probed: number;
  accessible_breakdown: Record<string, number>;
  ranked_exits: number;
  region_count: number;
  regions: Record<string, FixtureRegionSummary>;
  zero_pass_regions: Record<string, { candidates: number; reasons: Record<string, number> }>;
}

interface FixtureAtLimit {
  selected_count: number;
  excess: number;
  per_region: Record<string, { selected: number; excess: number; node_ids: string[] }>;
  selected_node_ids: string[];
}

interface FixtureExpectedRound {
  summary: FixtureSummary;
  ranking: Record<string, FixtureRankingEntry[]>;
  at_limits: Record<string, FixtureAtLimit>;
}

interface FixtureDataset {
  source?: { source_id: string };
  nodes: FixtureNode[];
  expected_round?: FixtureExpectedRound;
  fixture_assertions?: Record<string, unknown>;
}

function loadFixture(filename: string): FixtureDataset {
  const url = new URL(`../../../fixtures/datasets/${filename}`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as FixtureDataset;
}

const UNKNOWN_REASON_MAP: Readonly<Record<string, UnknownReason>> = {
  timeout: 'timeout',
  captcha: 'captcha',
  login_intercept: 'login_intercept',
  blank: 'blank_page',
  blank_page: 'blank_page',
  load_failed: 'load_failed',
  static_title_only: 'unrecognized_question_ui',
  unrendered_http200: 'unrecognized_question_ui',
  page_unrecognized: 'unrecognized_question_ui',
  unrecognized_question_ui: 'unrecognized_question_ui',
};

function fixtureWeb(node: FixtureNode): WebVerdict | null {
  const gemini = node.gemini;
  if (!gemini || gemini.verdict === undefined || gemini.verdict === 'not_probed') return null;
  if (gemini.verdict === 'accessible') {
    return { kind: 'accessible', reason: null, observedAt: OBSERVED_AT };
  }
  if (gemini.verdict === 'restricted') {
    return { kind: 'restricted', reason: 'region_unsupported', observedAt: OBSERVED_AT };
  }
  if (gemini.verdict === 'unknown') {
    return {
      kind: 'unknown',
      reason: UNKNOWN_REASON_MAP[gemini.unknown_reason ?? ''] ?? 'unrecognized_question_ui',
      observedAt: OBSERVED_AT,
    };
  }
  throw new Error(`样例含未知的 gemini.verdict：${gemini.verdict}`);
}

function fixtureEgress(node: FixtureNode): EgressObservation {
  if (typeof node.exit_ip_before === 'string' && typeof node.exit_ip_after === 'string') {
    return {
      state: 'observed',
      beforeIp: node.exit_ip_before,
      afterIp: node.exit_ip_after,
      regionCode: typeof node.exit_geo === 'string' ? node.exit_geo : null,
    };
  }
  return { state: 'not_observed' };
}

function fixtureLatency(node: FixtureNode): LatencyObservation {
  if (typeof node.exit_ip_before !== 'string' || typeof node.exit_ip_after !== 'string') {
    return { state: 'not_observed' };
  }
  if (typeof node.latency_ms === 'number' && node.latency_error === null) {
    return { state: 'measured', ms: node.latency_ms };
  }
  return { state: 'failed' };
}

function fixtureCompatibility(node: FixtureNode): NodeCompatibility {
  if (node.static_compatible === false) return INCOMPATIBLE_BOTH;
  if (node.fixture_fault === 'converter_error') return CONVERSION_ERROR_BOTH;
  return COMPATIBLE_BOTH;
}

/** 将脱敏样例节点转换为排名输入；样例的 page_region / internal_flags 不属于排名输入。 */
function candidateFromFixture(node: FixtureNode, fallbackSourceId = 'src-fixture'): RankingCandidateInput {
  return {
    node: {
      sourceId: node.source_id ?? fallbackSourceId,
      nodeKey: node.node_id,
      listVersion: 1,
    },
    name: node.name,
    web: fixtureWeb(node),
    egress: fixtureEgress(node),
    latency: fixtureLatency(node),
    compatibility: fixtureCompatibility(node),
  };
}

function candidatesFromFixture(dataset: FixtureDataset): RankingCandidateInput[] {
  const fallbackSourceId = dataset.source?.source_id ?? 'src-fixture';
  return dataset.nodes.map((node) => candidateFromFixture(node, fallbackSourceId));
}

const FIXTURE_REASON_TO_OUTCOME: Readonly<Record<string, FullOutcome>> = {
  ranked: 'ranked',
  gemini_restricted: 'web_restricted',
  gemini_unknown: 'web_unknown',
  protocol_incompatible: 'protocol_incompatible',
  exit_ip_unverified: 'egress_unverifiable',
  exit_ip_changed: 'egress_changed',
  exit_geo_unknown: 'region_unknown',
  delay_failed: 'latency_failed',
  duplicate_exit: 'duplicate_egress',
};

const FULL_OUTCOME_KEYS: readonly FullOutcome[] = [
  'ranked',
  'web_restricted',
  'web_unknown',
  'protocol_incompatible',
  'egress_unverifiable',
  'egress_changed',
  'region_unknown',
  'latency_failed',
  'latency_over_threshold',
  'duplicate_egress',
];

function requireExpectedRound(dataset: FixtureDataset): FixtureExpectedRound {
  if (!dataset.expected_round) throw new Error('样例缺少 expected_round');
  return dataset.expected_round;
}

function regionKeyOfFixture(key: string): string {
  return key === 'UNKNOWN' ? UNKNOWN_REGION_BUCKET : key.toLowerCase();
}

function assertSummaryMatchesFixture(summary: RoundSummary, expected: FixtureSummary): void {
  assert.equal(summary.candidateCount, expected.checked);
  assert.equal(summary.webAccessibleCount, expected.accessible);
  assert.equal(summary.webRestrictedCount, expected.restricted);
  assert.equal(summary.webUnknownCount, expected.unknown);
  assert.equal(summary.webNotProbedCount, expected.not_probed);
  assert.equal(summary.rankedNodeCount, expected.ranked_exits);
  assert.equal(summary.regionCount, expected.region_count);

  assert.equal(summary.accessibleBreakdown.egressUnverifiable, expected.accessible_breakdown.exit_ip_unverified);
  assert.equal(summary.accessibleBreakdown.egressChanged, expected.accessible_breakdown.exit_ip_changed);
  assert.equal(summary.accessibleBreakdown.regionUnknown, expected.accessible_breakdown.exit_geo_unknown);
  assert.equal(summary.accessibleBreakdown.latencyFailed, expected.accessible_breakdown.delay_failed);
  assert.equal(summary.accessibleBreakdown.duplicateEgress, expected.accessible_breakdown.duplicate_exit);
  assert.equal(summary.accessibleBreakdown.ranked, expected.accessible_breakdown.ranked);
  const breakdownSum = Object.values(summary.accessibleBreakdown).reduce((a, b) => a + b, 0);
  assert.equal(breakdownSum, expected.accessible);

  const outcomeSum = Object.values(summary.outcomes).reduce((a, b) => a + b, 0);
  assert.equal(outcomeSum, summary.candidateCount);
  assert.equal(summary.candidateCount, expected.checked);

  const fixtureOutcomeTotals: Record<string, number> = {};
  for (const region of Object.values(expected.regions)) {
    for (const [fixtureReason, count] of Object.entries(region.by_reason)) {
      fixtureOutcomeTotals[fixtureReason] = (fixtureOutcomeTotals[fixtureReason] ?? 0) + count;
    }
  }
  for (const outcome of FULL_OUTCOME_KEYS) {
    const fixtureKey = Object.entries(FIXTURE_REASON_TO_OUTCOME).find(([, value]) => value === outcome)?.[0];
    const expectedCount = fixtureKey === undefined ? 0 : (fixtureOutcomeTotals[fixtureKey] ?? 0);
    assert.equal(summary.outcomes[outcome], expectedCount, `outcomes.${outcome}`);
  }

  const expectedRegionKeys = Object.keys(expected.regions).map(regionKeyOfFixture).sort();
  assert.deepEqual(Object.keys(summary.regions).sort(), expectedRegionKeys);
  for (const [fixtureRegionKey, fixtureRegion] of Object.entries(expected.regions)) {
    const region = summary.regions[regionKeyOfFixture(fixtureRegionKey)]!;
    assert.equal(region.candidateCount, fixtureRegion.candidates, `${fixtureRegionKey}.candidates`);
    assert.equal(region.webAccessibleCount, fixtureRegion.accessible, `${fixtureRegionKey}.accessible`);
    assert.equal(region.webRestrictedCount, fixtureRegion.restricted, `${fixtureRegionKey}.restricted`);
    assert.equal(region.webUnknownCount, fixtureRegion.unknown, `${fixtureRegionKey}.unknown`);
    assert.equal(region.webNotProbedCount, fixtureRegion.not_probed, `${fixtureRegionKey}.not_probed`);
    assert.equal(region.rankedCount, fixtureRegion.ranked, `${fixtureRegionKey}.ranked`);
    const regionOutcomeSum = Object.values(region.outcomes).reduce((a, b) => a + b, 0);
    assert.equal(regionOutcomeSum, fixtureRegion.candidates, `${fixtureRegionKey}.by_reason 合计`);
    for (const [fixtureReason, count] of Object.entries(fixtureRegion.by_reason)) {
      const outcome = FIXTURE_REASON_TO_OUTCOME[fixtureReason];
      if (!outcome) throw new Error(`样例含未映射原因：${fixtureReason}`);
      assert.equal(region.outcomes[outcome], count, `${fixtureRegionKey}.${fixtureReason}`);
    }
  }

  const expectedZeroPassKeys = Object.keys(expected.zero_pass_regions)
    .map((key) => key.toLowerCase())
    .sort();
  assert.deepEqual(Object.keys(summary.zeroPassRegions).sort(), expectedZeroPassKeys);
  for (const [fixtureRegionKey, fixtureZero] of Object.entries(expected.zero_pass_regions)) {
    const key = fixtureRegionKey.toLowerCase();
    const zero = summary.zeroPassRegions[key]!;
    assert.equal(zero.candidateCount, fixtureZero.candidates);
    assert.equal(zero.outcomes.ranked, 0);
    for (const [fixtureReason, count] of Object.entries(fixtureZero.reasons)) {
      const outcome = FIXTURE_REASON_TO_OUTCOME[fixtureReason];
      if (!outcome) throw new Error(`样例含未映射原因：${fixtureReason}`);
      assert.equal(zero.outcomes[outcome], count, `zeroPass.${key}.${fixtureReason}`);
    }
  }
}

function assertRankingMatchesFixture(
  ranking: RoundRanking,
  expectedRanking: Record<string, FixtureRankingEntry[]>,
): void {
  const expectedRegions = Object.keys(expectedRanking)
    .map((key) => key.toLowerCase())
    .sort();
  assert.deepEqual(
    ranking.regions.map((region) => region.regionCode),
    expectedRegions,
  );
  for (const region of ranking.regions) {
    const expected = expectedRanking[region.regionCode.toUpperCase()]!;
    assert.equal(region.nodes.length, expected.length, `${region.regionCode} 节点数`);
    for (let i = 0; i < expected.length; i += 1) {
      const actual = region.nodes[i]!;
      const entry = expected[i]!;
      assert.equal(actual.rank, entry.rank);
      assert.equal(actual.rank, i + 1);
      assert.equal(actual.node.nodeKey, entry.node_id);
      assert.equal(actual.node.sourceId, entry.source_id);
      assert.equal(actual.name, entry.name);
      assert.equal(actual.egressIp, entry.exit_ip);
      assert.equal(actual.latencyMs, entry.latency_ms);
      assert.equal(actual.regionCode, region.regionCode);
    }
  }
}

function selectedNodeKeys(selection: RoundSelection): string[] {
  return selection.regions.flatMap((region) => region.nodes.map((node) => node.node.nodeKey));
}

const NON_SELECTED_REASON_KEYS: readonly NonSelectedReason[] = [
  'web_restricted',
  'web_unknown',
  'protocol_incompatible',
  'egress_unverifiable',
  'egress_changed',
  'region_unknown',
  'latency_failed',
  'latency_over_threshold',
  'duplicate_egress',
  'over_limit',
];

function assertSelectionInvariants(
  ranking: RoundRanking,
  selection: RoundSelection,
  limit: number,
): void {
  assert.equal(selection.limit, limit);
  assert.equal(selection.candidates.length, ranking.candidates.length);
  assert.deepEqual(Object.keys(selection.reasonCounts).sort(), [...NON_SELECTED_REASON_KEYS].sort());
  let reasonTotal = 0;
  for (const reason of NON_SELECTED_REASON_KEYS) {
    reasonTotal += selection.reasonCounts[reason];
  }
  assert.equal(selection.selectedCount + reasonTotal, ranking.candidates.length);
  assert.equal(selection.excessCount, selection.reasonCounts.over_limit);

  let countedSelected = 0;
  let countedExcess = 0;
  for (const region of ranking.regions) {
    const summary = selection.perRegion[region.regionCode];
    if (!summary) throw new Error(`缺少地区 ${region.regionCode}`);
    const expectedSelected = Math.min(region.nodes.length, limit);
    const expectedExcess = Math.max(0, region.nodes.length - limit);
    assert.equal(summary.selectedCount, expectedSelected);
    assert.equal(summary.excessCount, expectedExcess);
    assert.equal(summary.selectedNodeRefs.length, expectedSelected);
    assert.equal(summary.overLimitNodeRefs.length, expectedExcess);
    countedSelected += expectedSelected;
    countedExcess += expectedExcess;
    assert.deepEqual(
      selection.regions.find((item) => item.regionCode === region.regionCode)!.nodes.map((node) => node.rank),
      region.nodes.slice(0, limit).map((node) => node.rank),
    );
  }
  assert.equal(countedSelected, selection.selectedCount);
  assert.equal(countedExcess, selection.excessCount);

  for (let i = 0; i < ranking.candidates.length; i += 1) {
    const candidate = ranking.candidates[i]!;
    const outcome = selection.candidates[i]!;
    assert.deepEqual(outcome.node, candidate.node);
    if (candidate.ranked) {
      if (candidate.rank !== null && candidate.rank > limit) {
        assert.equal(outcome.reason, 'over_limit');
      } else {
        assert.equal(outcome.reason, null);
      }
    } else {
      assert.equal(outcome.reason, candidate.reason);
      assert.notEqual(outcome.reason, null);
    }
  }
}

function assertSelectionMatchesFixture(
  ranking: RoundRanking,
  expectedAtLimits: Record<string, FixtureAtLimit>,
  limits: readonly number[],
): void {
  for (const limit of limits) {
    const expected = expectedAtLimits[String(limit)];
    if (!expected) throw new Error(`样例缺少上限 ${limit} 的预期`);
    const selection = selectRoundForLimit(ranking, limit);
    assertSelectionInvariants(ranking, selection, limit);
    assert.equal(selection.selectedCount, expected.selected_count, `limit=${limit} selected`);
    assert.equal(selection.excessCount, expected.excess, `limit=${limit} excess`);
    assert.deepEqual(selectedNodeKeys(selection), expected.selected_node_ids, `limit=${limit} selected ids`);
    const expectedRegionKeys = Object.keys(expected.per_region)
      .map((key) => key.toLowerCase())
      .sort();
    assert.deepEqual(Object.keys(selection.perRegion).sort(), expectedRegionKeys);
    for (const [fixtureRegionKey, regionExpected] of Object.entries(expected.per_region)) {
      const key = fixtureRegionKey.toLowerCase();
      const actual = selection.perRegion[key]!;
      assert.equal(actual.selectedCount, regionExpected.selected, `${key} selected`);
      assert.equal(actual.excessCount, regionExpected.excess, `${key} excess`);
      assert.deepEqual(
        actual.selectedNodeRefs.map((ref) => ref.nodeKey),
        regionExpected.node_ids,
        `${key} node_ids`,
      );
    }
  }
}

function structuredCloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test('8 条候选去重为 7 个出口并按延迟稳定排名，保留去重前各源记录', () => {
  const dataset = loadFixture('ranking-8c7e.json');
  const expected = requireExpectedRound(dataset);
  const inputs = candidatesFromFixture(dataset);
  const inputsSnapshot = structuredCloneJson(inputs);
  const ranking = rankRound(inputs);

  assert.deepEqual(inputs, inputsSnapshot, '排名不得修改入参');
  assertRankingMatchesFixture(ranking, expected.ranking);
  assertSummaryMatchesFixture(ranking.summary, expected.summary);
  assert.equal(ranking.regions.length, 1);
  const jp = ranking.regions[0]!;
  assert.equal(jp.regionCode, 'jp');
  assert.deepEqual(
    jp.nodes.map((node) => [node.node.nodeKey, node.latencyMs, node.rank]),
    [
      ['jp-01', 40, 1],
      ['jp-02', 55, 2],
      ['jp-03', 60, 3],
      ['jp-04', 60, 4],
      ['jp-05', 80, 5],
      ['jp-06', 90, 6],
      ['jp-07', 100, 7],
    ],
  );
  assert.equal(ranking.candidates.length, 8, '保留全部去重前记录');

  const jp01 = ranking.candidates.find((item) => item.node.nodeKey === 'jp-01')!;
  const jp08 = ranking.candidates.find((item) => item.node.nodeKey === 'jp-08')!;
  assert.equal(jp01.ranked, true);
  assert.equal(jp01.reason, null);
  assert.deepEqual(jp01.eligibility, { state: 'eligible' });
  assert.equal(jp08.ranked, false);
  assert.equal(jp08.rank, null);
  assert.equal(jp08.reason, 'duplicate_egress');
  assert.deepEqual(jp08.duplicateOf, { sourceId: 'src-8c7e', nodeKey: 'jp-01', listVersion: 1 });
  assert.deepEqual(jp08.eligibility, { state: 'eligible' }, '去重不影响排名资格');
  assert.equal(jp08.regionCode, 'jp');
  assert.equal(jp08.egressIp, '203.0.113.11');

  // 网页显示地区与出口不同（jp-02=KR）、缺失（jp-03）或功能标记变化均不影响排名，分组只看出口 GeoIP。
  for (const key of ['jp-02', 'jp-03', 'jp-04', 'jp-05']) {
    const candidate = ranking.candidates.find((item) => item.node.nodeKey === key)!;
    assert.equal(candidate.ranked, true, key);
    assert.equal(candidate.regionCode, 'jp', key);
    assert.equal(candidate.web?.kind, 'accessible', key);
  }

  // 输入顺序打乱后，排名、去重胜者与同名结果保持稳定。
  const reversed = rankRound([...inputs].reverse());
  assert.deepEqual(
    reversed.regions.map((region) => ({ regionCode: region.regionCode, nodes: region.nodes })),
    ranking.regions.map((region) => ({ regionCode: region.regionCode, nodes: region.nodes })),
  );
  const reversedJp08 = reversed.candidates.find((item) => item.node.nodeKey === 'jp-08')!;
  assert.deepEqual(reversedJp08.duplicateOf, jp08.duplicateOf);

  const stats = toRoundStats(ranking);
  assert.deepEqual(stats, {
    checkedCount: 8,
    webAccessibleCount: 8,
    webRestrictedCount: 0,
    webUnknownCount: 0,
    rankedNodeCount: 7,
    regionCount: 1,
  });
});

test('上限 1、3、5、10、自定义 2 分别取 1、3、5、7、2 个，且调整上限不重新探测', () => {
  const dataset = loadFixture('ranking-8c7e.json');
  const expected = requireExpectedRound(dataset);
  const ranking = rankRound(candidatesFromFixture(dataset));
  const rankingSnapshot = structuredCloneJson(ranking);

  assertSelectionMatchesFixture(ranking, expected.at_limits, [1, 2, 3, 5, 10]);

  // 固定完整排名：连续切换上限只取同一版排名的前 N 个，不改变排名、候选原因与检测总数。
  const sequence = [1, 5, 10, 2, 1, 3];
  const selectedCounts = sequence.map((limit) => selectRoundForLimit(ranking, limit).selectedCount);
  assert.deepEqual(selectedCounts, [1, 5, 7, 2, 1, 3]);
  assert.deepEqual(ranking, rankingSnapshot, '切换上限不得修改完整排名');
  assert.equal(ranking.summary.candidateCount, 8);
  assert.equal(toRoundStats(ranking).checkedCount, 8);

  for (const limit of sequence) {
    const selection = selectRoundForLimit(ranking, limit);
    assertSelectionInvariants(ranking, selection, limit);
    assert.equal(selection.reasonCounts.duplicate_egress, 1);
    assert.equal(selection.reasonCounts.over_limit, 7 - Math.min(limit, 7));
    assert.deepEqual(
      selection.regions[0]!.nodes.map((node) => node.node.nodeKey),
      ['jp-01', 'jp-02', 'jp-03', 'jp-04', 'jp-05', 'jp-06', 'jp-07'].slice(0, limit),
    );
  }

  // 同一完整排名可分别按不同上限取值（对应首页与每份订阅各自独立）。
  const limit1 = selectRoundForLimit(ranking, 1);
  const limit5 = selectRoundForLimit(ranking, 5);
  const homeLimit10 = selectRoundForLimit(ranking, 10);
  assert.equal(limit1.selectedCount, 1);
  assert.equal(limit5.selectedCount, 5);
  assert.equal(homeLimit10.selectedCount, 7);
  assert.equal(limit1.regions[0]!.nodes[0]!.node.nodeKey, 'jp-01');
});

test('上限校验：预设、自定义正整数与无效值/取消边界', () => {
  for (const value of [1, 3, 5, 10, 2, Number.MAX_SAFE_INTEGER]) {
    const result = updateRegionLimit(5, value);
    if (value === 5) {
      assert.deepEqual(result, { status: 'unchanged', limit: 5, changed: false, error: null });
    } else {
      assert.deepEqual(result, { status: 'updated', limit: value, changed: true, error: null });
    }
  }
  assert.deepEqual(updateRegionLimit(5, '2'), { status: 'updated', limit: 2, changed: true, error: null });
  assert.deepEqual(updateRegionLimit(5, '  12  '), { status: 'updated', limit: 12, changed: true, error: null });
  assert.deepEqual(updateRegionLimit(5, ' 5 '), { status: 'unchanged', limit: 5, changed: false, error: null });

  for (const raw of [
    '0',
    '-1',
    '1.5',
    '',
    '   ',
    '9007199254740992',
    '999999999999999999999999',
    'cancel',
    '01',
    '1e3',
    '+5',
    'abc',
  ]) {
    const result = updateRegionLimit(5, raw);
    assert.equal(result.status, 'invalid', raw);
    assert.equal(result.limit, 5, raw);
    assert.equal(result.changed, false, raw);
    assert.equal(result.error?.code, 'INVALID_LIMIT', raw);
    assert.equal(result.error?.message.includes('正整数'), true, raw);
  }
  for (const raw of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, true, {}, []]) {
    const result = updateRegionLimit(3, raw);
    assert.equal(result.status, 'invalid');
    assert.equal(result.limit, 3);
    assert.equal(result.changed, false);
    assert.equal(result.error?.code, 'INVALID_LIMIT');
  }
  for (const raw of [null, undefined]) {
    assert.deepEqual(updateRegionLimit(5, raw), {
      status: 'cancelled',
      limit: 5,
      changed: false,
      error: null,
    });
  }
  assert.throws(() => updateRegionLimit(0, 5), RangeError);
  assert.throws(() => updateRegionLimit(1.5, 5), RangeError);
});

test('上限取值边界：无效上限抛出 RangeError，超大上限返回全部合格出口', () => {
  const dataset = loadFixture('ranking-8c7e.json');
  const ranking = rankRound(candidatesFromFixture(dataset));
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '5']) {
    assert.throws(() => selectRoundForLimit(ranking, invalid as number), RangeError);
  }
  const all = selectRoundForLimit(ranking, Number.MAX_SAFE_INTEGER);
  assert.equal(all.selectedCount, 7);
  assert.equal(all.excessCount, 0);
  assert.equal(all.reasonCounts.over_limit, 0);
  assert.deepEqual(selectedNodeKeys(all), [
    'jp-01',
    'jp-02',
    'jp-03',
    'jp-04',
    'jp-05',
    'jp-06',
    'jp-07',
  ]);
  assert.deepEqual(selectRoundForLimit(ranking, 10).regions, all.regions);
});

test('未通过延迟预筛的候选按原因汇总，地区归入 UNKNOWN', () => {
  const candidates: RankingCandidateInput[] = [
    {
      node: { sourceId: 'source-a', listVersion: 1, nodeKey: 'slow' },
      name: '延迟过高',
      web: null,
      egress: { state: 'not_observed' },
      latency: { state: 'measured', ms: 1001 },
      prefilterRejection: 'latency_over_threshold',
    },
    {
      node: { sourceId: 'source-a', listVersion: 1, nodeKey: 'dead' },
      name: '无延迟结果',
      web: null,
      egress: { state: 'not_observed' },
      latency: { state: 'failed' },
      prefilterRejection: 'latency_failed',
    },
  ];
  const ranking = rankRound(candidates);
  assert.equal(ranking.summary.candidateCount, 2);
  assert.equal(ranking.summary.webNotProbedCount, 2);
  assert.equal(ranking.summary.webUnknownCount, 0);
  assert.deepEqual(ranking.regions, []);
  assert.equal(ranking.summary.regions[UNKNOWN_REGION_BUCKET]?.outcomes.latency_over_threshold, 1);
  assert.equal(ranking.summary.regions[UNKNOWN_REGION_BUCKET]?.outcomes.latency_failed, 1);
  const { reasonCounts } = selectRoundForLimit(ranking, 5);
  assert.equal(reasonCounts.latency_over_threshold, 1);
  assert.equal(reasonCounts.latency_failed, 1);
});

test('快节点受限不淘汰同出口慢节点；地区零通过仍保留原因', () => {
  const dataset = loadFixture('zero-pass-restricted-pair.json');
  const expected = requireExpectedRound(dataset);
  const ranking = rankRound(candidatesFromFixture(dataset));

  assertRankingMatchesFixture(ranking, expected.ranking);
  assertSummaryMatchesFixture(ranking.summary, expected.summary);
  assert.deepEqual(Object.keys(ranking.summary.zeroPassRegions), ['sg']);
  assert.deepEqual(ranking.summary.zeroPassRegions.sg, {
    candidateCount: 3,
    outcomes: {
      ranked: 0,
      web_restricted: 2,
      web_unknown: 1,
      protocol_incompatible: 0,
      egress_unverifiable: 0,
      egress_changed: 0,
      region_unknown: 0,
      latency_failed: 0,
      latency_over_threshold: 0,
      duplicate_egress: 0,
    },
  });

  assert.equal(ranking.regions.length, 1);
  assert.equal(ranking.regions[0]!.regionCode, 'jp');
  assert.deepEqual(
    ranking.regions[0]!.nodes.map((node) => [node.node.nodeKey, node.latencyMs, node.rank]),
    [['jp-slow-accessible', 95, 1]],
  );

  const fast = ranking.candidates.find((item) => item.node.nodeKey === 'jp-fast-restricted')!;
  const slow = ranking.candidates.find((item) => item.node.nodeKey === 'jp-slow-accessible')!;
  assert.equal(fast.reason, 'web_restricted');
  assert.equal(fast.duplicateOf, null);
  assert.equal(fast.eligibility, null);
  assert.equal(fast.ranked, false);
  assert.equal(fast.egressIp, '198.51.100.20');
  assert.equal(fast.regionCode, 'jp');
  assert.equal(slow.ranked, true);
  assert.equal(slow.rank, 1);
  assert.equal(slow.reason, null);
  assert.deepEqual(slow.eligibility, { state: 'eligible' });
  assert.deepEqual(slow.duplicateOf, null);

  assertSelectionMatchesFixture(ranking, expected.at_limits, [1, 5]);
  const selection = selectRoundForLimit(ranking, 1);
  assert.equal(selection.reasonCounts.web_restricted, 3);
  assert.equal(selection.reasonCounts.web_unknown, 1);
  assert.equal(selection.reasonCounts.duplicate_egress, 0);
});

test('同延迟按稳定标识排序；同名节点补稳定短后缀且跨轮、跨输入顺序稳定', () => {
  const dataset = loadFixture('tie-same-name.json');
  const expected = requireExpectedRound(dataset);
  const inputs = candidatesFromFixture(dataset);
  const ranking = rankRound(inputs);

  const jp = ranking.regions[0]!;
  assert.equal(jp.regionCode, 'jp');
  assert.deepEqual(
    jp.nodes.map((node) => [node.rank, node.node.nodeKey, node.latencyMs]),
    [
      [1, 'id-a', 75],
      [2, 'id-b', 75],
      [3, 'id-c', 75],
    ],
  );

  const names = jp.nodes.map((node) => node.name);
  assert.equal(new Set(names).size, 3, '同名节点输出名必须唯一');
  assert.equal(names[0]!.startsWith('同名东京'), true);
  assert.equal(names[1]!.startsWith('同名东京'), true);
  assert.notEqual(names[0], names[1]);
  assert.equal(names[2], '大阪 并列');
  assert.equal(names[0]!.includes('id-a'), true);
  assert.equal(names[1]!.includes('id-b'), true);

  const candidateNames = ranking.candidates.map((item) => item.name);
  assert.deepEqual(candidateNames, names);
  assert.equal(ranking.candidates[0]!.rawName, '同名东京');
  assert.equal(ranking.candidates[1]!.rawName, '同名东京');

  const reversed = rankRound([...inputs].reverse());
  assert.deepEqual(
    reversed.regions[0]!.nodes.map((node) => [node.rank, node.node.nodeKey, node.name]),
    jp.nodes.map((node) => [node.rank, node.node.nodeKey, node.name]),
  );
  const again = rankRound(inputs);
  assert.deepEqual(
    again.regions[0]!.nodes.map((node) => node.name),
    names,
    '同一节点集跨轮后缀稳定',
  );

  assertSummaryMatchesFixture(ranking.summary, expected.summary);
  // 样例 expected_round.ranking 的 name 为原始名；除名称外其余字段应一致。
  for (const [i, entry] of expected.ranking.JP!.entries()) {
    assert.equal(jp.nodes[i]!.node.nodeKey, entry.node_id);
    assert.equal(jp.nodes[i]!.rank, entry.rank);
    assert.equal(jp.nodes[i]!.latencyMs, entry.latency_ms);
  }
  assertSelectionMatchesFixture(ranking, expected.at_limits, [1, 3]);
});

test('草图示例：246 检测 / 154 可访问 / 58 可排名出口，上限 1/5/10 入选 4/18/28', () => {
  const dataset = loadFixture('sketch-round.json');
  const expected = requireExpectedRound(dataset);
  const ranking = rankRound(candidatesFromFixture(dataset));

  assert.equal(ranking.candidates.length, 246);
  assertRankingMatchesFixture(ranking, expected.ranking);
  assertSummaryMatchesFixture(ranking.summary, expected.summary);
  assert.deepEqual(Object.keys(ranking.summary.zeroPassRegions), []);

  assert.equal(ranking.summary.webAccessibleCount, 154);
  assert.equal(ranking.summary.webRestrictedCount, 59);
  assert.equal(ranking.summary.webUnknownCount, 33);
  assert.equal(ranking.summary.rankedNodeCount, 58);
  assert.equal(ranking.summary.regionCount, 4);
  assert.deepEqual(ranking.summary.outcomes, {
    ranked: 58,
    web_restricted: 59,
    web_unknown: 33,
    protocol_incompatible: 0,
    egress_unverifiable: 0,
    egress_changed: 6,
    region_unknown: 1,
    latency_failed: 4,
    latency_over_threshold: 0,
    duplicate_egress: 85,
  });
  assert.deepEqual(ranking.summary.accessibleBreakdown, {
    egressUnverifiable: 0,
    egressChanged: 6,
    regionUnknown: 1,
    latencyFailed: 4,
    duplicateEgress: 85,
    ranked: 58,
  });
  assert.deepEqual(
    ranking.regions.map((region) => [region.regionCode, region.nodes.length]),
    [
      ['de', 4],
      ['jp', 25],
      ['sg', 25],
      ['us', 4],
    ],
  );
  assert.deepEqual(
    ranking.summary.regions[UNKNOWN_REGION_BUCKET]!.candidateCount,
    1,
    '地区未知记录只列入汇总',
  );
  assert.equal(ranking.regions.some((region) => region.regionCode === 'unknown'), false);

  // 每条候选只计一个最终原因。
  const outcomeTotal = Object.values(ranking.summary.outcomes).reduce((a, b) => a + b, 0);
  assert.equal(outcomeTotal, 246);
  for (const candidate of ranking.candidates) {
    if (candidate.ranked) {
      assert.equal(candidate.reason, null);
      assert.equal(candidate.rank !== null, true);
    } else {
      assert.notEqual(candidate.reason, null);
      assert.equal(candidate.rank, null);
    }
  }

  const changed = ranking.candidates.find((item) => item.node.nodeKey === 'main-jp-changed-01')!;
  assert.equal(changed.reason, 'egress_changed');
  assert.equal(changed.eligibility?.state, 'unconfirmed');
  assert.equal(changed.regionCode, 'jp');
  assert.equal(changed.egressIp, '192.0.2.15');
  assert.equal(changed.duplicateOf, null);

  const unlocated = ranking.candidates.find((item) => item.node.nodeKey === 'travel-de-unlocated-01')!;
  assert.equal(unlocated.reason, 'region_unknown');
  assert.equal(unlocated.regionCode, null);
  assert.equal(unlocated.egressIp, '192.0.2.136');

  const snapshot = structuredCloneJson(ranking);
  assertSelectionMatchesFixture(ranking, expected.at_limits, [1, 3, 5, 10]);
  assert.deepEqual(ranking, snapshot, '切换上限不改变完整排名与检测总数');

  const at5 = selectRoundForLimit(ranking, 5);
  assert.equal(at5.selectedCount, 18);
  assert.equal(at5.excessCount, 40);
  assert.equal(at5.reasonCounts.over_limit, 40);
  assert.equal(at5.reasonCounts.duplicate_egress, 85);
  assert.equal(at5.reasonCounts.egress_changed, 6);
  assert.equal(at5.reasonCounts.latency_failed, 4);
  assert.equal(at5.reasonCounts.region_unknown, 1);
  assert.equal(at5.reasonCounts.web_restricted, 59);
  assert.equal(at5.reasonCounts.web_unknown, 33);
  assert.equal(at5.selectedCount + Object.values(at5.reasonCounts).reduce((a, b) => a + b, 0), 246);
});

test('协议不兼容明确落选；转换异常归为无法确认；未探测出口与地区为未观测', () => {
  const dataset = loadFixture('protocol-compat.json');
  const ranking = rankRound(candidatesFromFixture(dataset));

  assert.deepEqual(ranking.regions, []);
  assert.equal(ranking.summary.candidateCount, 3);
  assert.equal(ranking.summary.webNotProbedCount, 2);
  assert.equal(ranking.summary.webUnknownCount, 1);
  assert.equal(ranking.summary.rankedNodeCount, 0);
  assert.equal(ranking.summary.regionCount, 0);
  assert.deepEqual(ranking.summary.outcomes, {
    ranked: 0,
    web_restricted: 0,
    web_unknown: 1,
    protocol_incompatible: 2,
    egress_unverifiable: 0,
    egress_changed: 0,
    region_unknown: 0,
    latency_failed: 0,
    latency_over_threshold: 0,
    duplicate_egress: 0,
  });
  assert.deepEqual(Object.keys(ranking.summary.regions), [UNKNOWN_REGION_BUCKET]);
  assert.equal(ranking.summary.regions[UNKNOWN_REGION_BUCKET]!.candidateCount, 3);
  assert.deepEqual(ranking.summary.zeroPassRegions, {});

  const hysteria = ranking.candidates.find((item) => item.node.nodeKey === 'incompat-hysteria2')!;
  const wireguard = ranking.candidates.find((item) => item.node.nodeKey === 'incompat-wireguard')!;
  const vmess = ranking.candidates.find((item) => item.node.nodeKey === 'converter-error-vmess')!;
  for (const item of [hysteria, wireguard]) {
    assert.equal(item.web, null);
    assert.equal(item.webState, 'not_probed');
    assert.deepEqual(item.eligibility, { state: 'ineligible', reason: 'protocol_incompatible' });
    assert.equal(item.reason, 'protocol_incompatible');
    assert.deepEqual(item.egress, { state: 'not_observed' });
    assert.equal(item.egressIp, null);
    assert.equal(item.regionCode, null);
    assert.equal(item.latencyMs, null);
    assert.equal(item.ranked, false);
    assert.equal(item.rank, null);
  }
  assert.equal(vmess.webState, 'unknown');
  assert.deepEqual(vmess.eligibility, { state: 'unconfirmed', reason: 'conversion_error' });
  assert.notEqual(vmess.reason, 'web_restricted', '转换异常不得判为明确受限');
  assert.equal(vmess.reason, 'web_unknown');
  assert.equal(vmess.egressIp, null);
  assert.equal(vmess.regionCode, null);
  assert.equal(vmess.ranked, false);

  // 全部不兼容时得到空排名，便于发布空结果；原因仍可查看。
  const selection = selectRoundForLimit(ranking, 5);
  assert.deepEqual(selection.regions, []);
  assert.equal(selection.selectedCount, 0);
  assert.equal(selection.reasonCounts.protocol_incompatible, 2);
  assert.equal(selection.reasonCounts.web_unknown, 1);
  assertSelectionInvariants(ranking, selection, 5);
});

test('长 IPv6：保留原始展示文本；语义相同的不同写法视为同一出口', () => {
  const dataset = loadFixture('long-ipv6.json');
  const expected = requireExpectedRound(dataset);
  const ranking = rankRound(candidatesFromFixture(dataset));
  assertRankingMatchesFixture(ranking, expected.ranking);
  assertSummaryMatchesFixture(ranking.summary, expected.summary);
  assert.deepEqual(
    ranking.regions[0]!.nodes.map((node) => node.egressIp),
    [
      '2001:db8:85a3:0000:0000:8a2e:0370:7334',
      '2001:db8:0000:0000:0000:0000:0000:0001',
      '2001:db8:0:1:0:0:0:abcd',
      '2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff',
      '2001:0db8:0000:0000:0001:0000:0000:0002',
    ],
  );

  const sameDifferentNotation = rankRound([
    candidate({
      key: 'v6-short',
      before: '2001:db8::1',
      after: '2001:db8::1',
      latencyMs: 30,
      region: 'jp',
    }),
    candidate({
      key: 'v6-long',
      before: '2001:0db8:0000:0000:0000:0000:0000:0001',
      after: '2001:0db8:0000:0000:0000:0000:0000:0001',
      latencyMs: 20,
      region: 'jp',
    }),
  ]);
  assert.equal(sameDifferentNotation.summary.rankedNodeCount, 1);
  assert.equal(sameDifferentNotation.regions[0]!.nodes[0]!.node.nodeKey, 'v6-long');
  assert.equal(
    sameDifferentNotation.regions[0]!.nodes[0]!.egressIp,
    '2001:0db8:0000:0000:0000:0000:0000:0001',
    '展示保留胜者原始观测文本',
  );
  const loser = sameDifferentNotation.candidates.find((item) => item.node.nodeKey === 'v6-short')!;
  assert.equal(loser.reason, 'duplicate_egress');
  assert.deepEqual(loser.duplicateOf, {
    sourceId: 'src-test',
    nodeKey: 'v6-long',
    listVersion: 1,
  });

  const reordered = rankRound([
    candidate({
      key: 'v6-reordered',
      before: '2001:0db8:0000:0000:0000:0000:0000:0001',
      after: '2001:db8::1',
      latencyMs: 25,
      region: 'jp',
    }),
  ]);
  assert.equal(reordered.candidates[0]!.reason, null, '同一 IPv6 不同写法不算出口变化');
  assert.deepEqual(reordered.candidates[0]!.eligibility, { state: 'eligible' });
});

const ACCESSIBLE_WEB: WebVerdict = { kind: 'accessible', reason: null, observedAt: OBSERVED_AT };

interface CandidateOptions {
  key: string;
  sourceId?: string;
  listVersion?: number;
  name?: string;
  web?: WebVerdict | null;
  egress?: EgressObservation;
  latency?: LatencyObservation;
  compatibility?: NodeCompatibility;
  region?: string | null;
  before?: string;
  after?: string;
  latencyMs?: number | null;
}

function candidate(options: CandidateOptions): RankingCandidateInput {
  const before = options.before ?? '203.0.113.10';
  const after = options.after ?? before;
  const egress: EgressObservation = options.egress ?? {
    state: 'observed',
    beforeIp: before,
    afterIp: after,
    regionCode: options.region === undefined ? 'jp' : options.region,
  };
  const latency: LatencyObservation =
    options.latency ??
    (options.latencyMs === null
      ? { state: 'failed' }
      : { state: 'measured', ms: options.latencyMs ?? 50 });
  return {
    node: {
      sourceId: options.sourceId ?? 'src-test',
      nodeKey: options.key,
      listVersion: options.listVersion ?? 1,
    },
    name: options.name ?? options.key,
    web: options.web === undefined ? { ...ACCESSIBLE_WEB } : options.web,
    egress,
    latency,
    compatibility: options.compatibility ?? COMPATIBLE_BOTH,
  };
}

function outcomeOf(ranking: RoundRanking, key: string): FullOutcome {
  const item = ranking.candidates.find((entry) => entry.node.nodeKey === key);
  if (!item) throw new Error(`缺少候选 ${key}`);
  if (item.ranked) return 'ranked';
  if (item.reason === null) throw new Error(`候选 ${key} 缺少原因`);
  return item.reason;
}

test('排名资格按顺序取首个未通过项，并忽略网页地区差异', () => {
  const unobserved = rankRound([
    candidate({ key: 'egress-not-observed', egress: { state: 'not_observed' } }),
  ]);
  assert.equal(outcomeOf(unobserved, 'egress-not-observed'), 'egress_unverifiable');
  assert.equal(unobserved.candidates[0]!.eligibility?.state, 'unconfirmed');
  assert.equal(unobserved.candidates[0]!.egressIp, null);

  const unverifiable = rankRound([
    candidate({ key: 'egress-unverifiable', egress: { state: 'unverifiable' } }),
    candidate({ key: 'bad-ip', before: 'not-an-ip', after: 'not-an-ip' }),
    candidate({ key: 'blank-ip', before: '  ', after: '  ' }),
  ]);
  for (const key of ['egress-unverifiable', 'bad-ip', 'blank-ip']) {
    assert.equal(outcomeOf(unverifiable, key), 'egress_unverifiable', key);
  }

  const changed = rankRound([
    candidate({ key: 'changed', before: '203.0.113.1', after: '203.0.113.2', region: 'jp' }),
  ]);
  assert.equal(outcomeOf(changed, 'changed'), 'egress_changed');
  assert.equal(changed.candidates[0]!.egressIp, '203.0.113.2');
  assert.equal(changed.candidates[0]!.regionCode, 'jp');
  assert.equal(changed.summary.regions.jp!.outcomes.egress_changed, 1);

  const unknownRegion = rankRound([
    candidate({ key: 'no-region', region: null }),
    candidate({ key: 'bad-region', region: 'JP1' }),
  ]);
  for (const key of ['no-region', 'bad-region']) {
    assert.equal(outcomeOf(unknownRegion, key), 'region_unknown', key);
    assert.equal(unknownRegion.candidates.find((item) => item.node.nodeKey === key)!.regionCode, null);
  }
  assert.equal(unknownRegion.regions.length, 0);
  assert.deepEqual(Object.keys(unknownRegion.summary.regions), [UNKNOWN_REGION_BUCKET]);
  assert.equal(unknownRegion.summary.regions[UNKNOWN_REGION_BUCKET]!.candidateCount, 2);

  const latencyFailed = rankRound([
    candidate({ key: 'failed', latency: { state: 'failed' } }),
    candidate({ key: 'nan', latency: { state: 'measured', ms: Number.NaN } }),
    candidate({ key: 'inf', latency: { state: 'measured', ms: Number.POSITIVE_INFINITY } }),
    candidate({ key: 'negative', latency: { state: 'measured', ms: -1 } }),
    candidate({ key: 'not-observed', latency: { state: 'not_observed' } }),
  ]);
  for (const key of ['failed', 'nan', 'inf', 'negative', 'not-observed']) {
    assert.equal(outcomeOf(latencyFailed, key), 'latency_failed', key);
    assert.equal(latencyFailed.candidates.find((item) => item.node.nodeKey === key)!.latencyMs, null);
  }

  const zeroLatency = rankRound([
    candidate({ key: 'zero', before: '203.0.113.1', latencyMs: 0 }),
    candidate({ key: 'slow', before: '203.0.113.2', latencyMs: 9999 }),
  ]);
  assert.equal(outcomeOf(zeroLatency, 'zero'), 'ranked');
  assert.equal(outcomeOf(zeroLatency, 'slow'), 'ranked');
  assert.equal(zeroLatency.regions[0]!.nodes[0]!.node.nodeKey, 'zero');

  // 多项同时未通过时，只取顺序最靠前的首个原因。
  assert.equal(
    outcomeOf(
      rankRound([
        candidate({
          key: 'multi-1',
          egress: { state: 'unverifiable' },
          latency: { state: 'failed' },
        }),
      ]),
      'multi-1',
    ),
    'egress_unverifiable',
  );
  assert.equal(
    outcomeOf(
      rankRound([
        candidate({
          key: 'multi-2',
          before: '203.0.113.1',
          after: '203.0.113.2',
          region: null,
          latency: { state: 'failed' },
        }),
      ]),
      'multi-2',
    ),
    'egress_changed',
  );
  assert.equal(
    outcomeOf(
      rankRound([
        candidate({
          key: 'multi-3',
          region: null,
          latency: { state: 'failed' },
        }),
      ]),
      'multi-3',
    ),
    'region_unknown',
  );
  assert.equal(
    outcomeOf(
      rankRound([
        candidate({
          key: 'multi-4',
          region: 'jp',
          latency: { state: 'failed' },
        }),
      ]),
      'multi-4',
    ),
    'latency_failed',
  'latency_over_threshold',
  );

  // 可访问性优先于排名资格；网页地区不进入输入，出口大写地区规范为小写分组。
  const restricted = rankRound([
    candidate({
      key: 'restricted',
      web: { kind: 'restricted', reason: 'region_unsupported', observedAt: OBSERVED_AT },
      egress: { state: 'unverifiable' },
    }),
  ]);
  assert.equal(outcomeOf(restricted, 'restricted'), 'web_restricted');
  assert.equal(restricted.candidates[0]!.eligibility, null);
  assert.equal(restricted.candidates[0]!.webState, 'restricted');

  const unknownWeb = rankRound([
    candidate({
      key: 'unknown-web',
      web: { kind: 'unknown', reason: 'captcha', observedAt: OBSERVED_AT },
      latency: { state: 'failed' },
      region: 'jp',
    }),
  ]);
  assert.equal(outcomeOf(unknownWeb, 'unknown-web'), 'web_unknown');
  assert.equal(unknownWeb.candidates[0]!.eligibility, null);
  assert.equal(unknownWeb.summary.regions.jp!.webUnknownCount, 1);

  const upperRegion = rankRound([
    candidate({ key: 'upper', region: 'JP', before: '203.0.113.9' }),
  ]);
  assert.equal(upperRegion.candidates[0]!.regionCode, 'jp');
  assert.equal(upperRegion.regions[0]!.regionCode, 'jp');
});

test('双格式兼容性：任一格式不兼容即落选，转换异常归为未知且不误报受限', () => {
  const mixed: NodeCompatibility = { clash: 'compatible', qx: 'incompatible' };
  const mixedError: NodeCompatibility = { clash: 'compatible', qx: 'conversion_error' };

  const ranking = rankRound([
    candidate({ key: 'qx-incompatible', compatibility: mixed, before: '203.0.113.1' }),
    candidate({ key: 'qx-conversion', compatibility: mixedError, before: '203.0.113.2' }),
    candidate({
      key: 'converter-while-restricted',
      compatibility: CONVERSION_ERROR_BOTH,
      before: '203.0.113.3',
      web: { kind: 'restricted', reason: 'region_unsupported', observedAt: OBSERVED_AT },
    }),
    candidate({
      key: 'clash-incompatible',
      compatibility: { clash: 'incompatible', qx: 'compatible' },
      before: '203.0.113.4',
    }),
  ]);

  const incompatible = ranking.candidates.find((item) => item.node.nodeKey === 'qx-incompatible')!;
  assert.deepEqual(incompatible.eligibility, { state: 'ineligible', reason: 'protocol_incompatible' });
  assert.equal(incompatible.reason, 'protocol_incompatible');
  assert.equal(incompatible.webState, 'not_probed');
  assert.equal(incompatible.regionCode, 'jp', '已观测地区仍可用于汇总');
  assert.equal(incompatible.egressIp, '203.0.113.1');

  for (const key of ['qx-conversion', 'converter-while-restricted']) {
    const item = ranking.candidates.find((entry) => entry.node.nodeKey === key)!;
    assert.deepEqual(item.eligibility, { state: 'unconfirmed', reason: 'conversion_error' }, key);
    assert.equal(item.reason, 'web_unknown', key);
    assert.notEqual(item.reason, 'web_restricted', key);
    assert.equal(item.webState, 'unknown', key);
  }
  assert.equal(outcomeOf(ranking, 'clash-incompatible'), 'protocol_incompatible');
  assert.equal(ranking.regions.length, 0);
  assert.equal(ranking.summary.outcomes.protocol_incompatible, 2);
  assert.equal(ranking.summary.outcomes.web_unknown, 2);
  assert.equal(ranking.summary.webNotProbedCount, 2);
  assert.equal(ranking.summary.webUnknownCount, 2);
  assert.equal(ranking.summary.webRestrictedCount, 0);
});

test('去重按最小延迟选胜者，同延迟按稳定标识；去重不改变资格且忽略地区分组', () => {
  const sameLatency = rankRound([
    candidate({ key: 'node-b', before: '203.0.113.50', latencyMs: 40 }),
    candidate({ key: 'node-a', before: '203.0.113.50', latencyMs: 40 }),
    candidate({ key: 'node-c', before: '203.0.113.50', latencyMs: 40 }),
  ]);
  assert.equal(sameLatency.summary.rankedNodeCount, 1);
  assert.equal(sameLatency.regions[0]!.nodes[0]!.node.nodeKey, 'node-a');
  for (const key of ['node-b', 'node-c']) {
    const loser = sameLatency.candidates.find((item) => item.node.nodeKey === key)!;
    assert.equal(loser.reason, 'duplicate_egress');
    assert.deepEqual(loser.duplicateOf, { sourceId: 'src-test', nodeKey: 'node-a', listVersion: 1 });
    assert.deepEqual(loser.eligibility, { state: 'eligible' });
  }
  const reversed = rankRound([
    candidate({ key: 'node-c', before: '203.0.113.50', latencyMs: 40 }),
    candidate({ key: 'node-a', before: '203.0.113.50', latencyMs: 40 }),
    candidate({ key: 'node-b', before: '203.0.113.50', latencyMs: 40 }),
  ]);
  assert.equal(reversed.regions[0]!.nodes[0]!.node.nodeKey, 'node-a');

  const crossSource = rankRound([
    candidate({ key: 'slow', sourceId: 'src-a', before: '203.0.113.60', latencyMs: 90 }),
    candidate({ key: 'fast', sourceId: 'src-b', before: '203.0.113.60', latencyMs: 30 }),
  ]);
  assert.equal(crossSource.regions[0]!.nodes[0]!.node.nodeKey, 'fast');
  const slow = crossSource.candidates.find((item) => item.node.nodeKey === 'slow')!;
  assert.equal(slow.reason, 'duplicate_egress');
  assert.equal(slow.node.sourceId, 'src-a');
  assert.deepEqual(slow.duplicateOf, { sourceId: 'src-b', nodeKey: 'fast', listVersion: 1 });

  const crossRegionSameExit = rankRound([
    candidate({ key: 'jp-node', before: '203.0.113.70', region: 'jp', latencyMs: 20 }),
    candidate({ key: 'us-node', before: '203.0.113.70', region: 'us', latencyMs: 60 }),
  ]);
  assert.equal(crossRegionSameExit.summary.rankedNodeCount, 1);
  assert.equal(crossRegionSameExit.regions.length, 1);
  assert.equal(crossRegionSameExit.regions[0]!.regionCode, 'jp');
  assert.equal(outcomeOf(crossRegionSameExit, 'us-node'), 'duplicate_egress');

  const fastRestricted = rankRound([
    candidate({
      key: 'fast-restricted',
      before: '203.0.113.80',
      latencyMs: 10,
      web: { kind: 'restricted', reason: 'service_unavailable', observedAt: OBSERVED_AT },
    }),
    candidate({ key: 'slow-accessible', before: '203.0.113.80', latencyMs: 120 }),
  ]);
  assert.equal(fastRestricted.summary.rankedNodeCount, 1);
  assert.equal(fastRestricted.regions[0]!.nodes[0]!.node.nodeKey, 'slow-accessible');
  const restricted = fastRestricted.candidates.find((item) => item.node.nodeKey === 'fast-restricted')!;
  assert.equal(restricted.reason, 'web_restricted');
  assert.equal(restricted.duplicateOf, null);
});

test('空结果、单候选与边界输入校验', () => {
  const empty = rankRound([]);
  assert.deepEqual(empty.regions, []);
  assert.deepEqual(empty.candidates, []);
  assert.equal(empty.summary.candidateCount, 0);
  assert.equal(empty.summary.rankedNodeCount, 0);
  assert.equal(empty.summary.regionCount, 0);
  assert.deepEqual(empty.summary.regions, {});
  assert.deepEqual(empty.summary.zeroPassRegions, {});
  assert.equal(Object.values(empty.summary.outcomes).reduce((a, b) => a + b, 0), 0);
  const emptySelection = selectRoundForLimit(empty, 5);
  assert.equal(emptySelection.selectedCount, 0);
  assert.equal(emptySelection.excessCount, 0);
  assert.deepEqual(emptySelection.regions, []);
  assertSelectionInvariants(empty, emptySelection, 5);
  assert.deepEqual(toRoundStats(empty), {
    checkedCount: 0,
    webAccessibleCount: 0,
    webRestrictedCount: 0,
    webUnknownCount: 0,
    rankedNodeCount: 0,
    regionCount: 0,
  });

  // 同名且稳定标识尾部相同时，后缀自动加长保证唯一、稳定。
  const longKeys = rankRound([
    candidate({ key: 'node-aaaa1234', name: '同名', before: '203.0.113.101', latencyMs: 10 }),
    candidate({ key: 'node-bbbb1234', name: '同名', before: '203.0.113.102', latencyMs: 20 }),
  ]);
  const longNames = longKeys.candidates.map((item) => item.name);
  assert.equal(new Set(longNames).size, 2);
  assert.equal(longNames.every((name) => name.startsWith('同名 · ')), true);
  const longNamesAgain = rankRound([
    candidate({ key: 'node-bbbb1234', name: '同名', before: '203.0.113.102', latencyMs: 20 }),
    candidate({ key: 'node-aaaa1234', name: '同名', before: '203.0.113.101', latencyMs: 10 }),
  ]);
  assert.deepEqual(
    longNamesAgain.candidates.map((item) => [item.node.nodeKey, item.name]).sort(),
    longKeys.candidates.map((item) => [item.node.nodeKey, item.name]).sort(),
  );

  // 输入不可变：冻结入参仍可排序。
  const frozenInput = candidate({ key: 'frozen', before: '203.0.113.103', name: '冻结' });
  Object.freeze(frozenInput.node);
  Object.freeze(frozenInput.web);
  Object.freeze(frozenInput.egress);
  Object.freeze(frozenInput.latency);
  Object.freeze(frozenInput.compatibility);
  Object.freeze(frozenInput);
  const frozenRanking = rankRound([frozenInput]);
  assert.equal(frozenRanking.summary.rankedNodeCount, 1);

  assert.throws(() => rankRound(null as unknown as RankingCandidateInput[]), TypeError);
  assert.throws(
    () =>
      rankRound([
        {
          ...candidate({ key: 'bad-web' }),
          web: { kind: 'maybe', reason: null, observedAt: OBSERVED_AT } as unknown as WebVerdict,
        },
      ]),
    TypeError,
  );
  assert.throws(
    () =>
      rankRound([
        {
          ...candidate({ key: 'bad-node' }),
          node: { sourceId: 'src-test', nodeKey: '', listVersion: 1 },
        },
      ]),
    TypeError,
  );
  assert.throws(
    () =>
      rankRound([
        {
          ...candidate({ key: 'bad-compat' }),
          compatibility: { clash: 'nope', qx: 'compatible' } as unknown as NodeCompatibility,
        },
      ]),
    TypeError,
  );
});

test('直接调用资格评估：网页未确认可访问、静态兼容与转换异常', () => {
  const base = {
    web: { kind: 'accessible' as const, reason: null, observedAt: OBSERVED_AT },
    egress: {
      state: 'observed' as const,
      beforeIp: '203.0.113.20',
      afterIp: '203.0.113.20',
      regionCode: 'jp',
    },
    latency: { state: 'measured' as const, ms: 40 },
  };
  assert.deepEqual(evaluateRankingEligibility(base), { state: 'eligible' });
  assert.deepEqual(
    evaluateRankingEligibility({ ...base, compatibility: INCOMPATIBLE_BOTH }),
    { state: 'ineligible', reason: 'protocol_incompatible' },
  );
  assert.deepEqual(
    evaluateRankingEligibility({ ...base, compatibility: CONVERSION_ERROR_BOTH }),
    { state: 'unconfirmed', reason: 'conversion_error' },
  );
  assert.equal(
    evaluateRankingEligibility({
      ...base,
      web: { kind: 'restricted', reason: 'region_unsupported', observedAt: OBSERVED_AT },
    }),
    null,
  );
  assert.equal(
    evaluateRankingEligibility({
      ...base,
      web: { kind: 'unknown', reason: 'captcha', observedAt: OBSERVED_AT },
    }),
    null,
  );
  assert.equal(evaluateRankingEligibility({ ...base, web: null }), null);
  assert.equal(nodeRefKey({ sourceId: 'a', nodeKey: 'b', listVersion: 1 }), 'a\u00001\u0000b');
});

test('选择结果保留完整排名结构且返回新的地区数组', () => {
  const ranking = rankRound([
    candidate({ key: 'a', before: '203.0.113.201', latencyMs: 10, region: 'jp' }),
    candidate({ key: 'b', before: '203.0.113.202', latencyMs: 20, region: 'jp' }),
    candidate({ key: 'c', before: '203.0.113.203', latencyMs: 15, region: 'us' }),
  ]);
  const snapshot = structuredCloneJson(ranking);
  const selection = selectRoundForLimit(ranking, 1);
  assert.equal(selection.regions.length, 2);
  assert.notEqual(selection.regions, ranking.regions);
  assert.notEqual(selection.regions[0]!.nodes, ranking.regions[0]!.nodes);
  assert.equal(ranking.regions[0]!.nodes.length, 2);
  selection.regions[0]!.nodes.length = 0;
  assert.equal(ranking.regions[0]!.nodes.length, 2, '修改选择结果不影响完整排名');
  assert.deepEqual(ranking, snapshot);
  const freshSelection: RoundSelection = selectRoundForLimit(ranking, 1);
  assertSelectionInvariants(ranking, freshSelection, 1);
  const jpRegion: RankedRegion = ranking.regions.find((region) => region.regionCode === 'jp')!;
  assert.equal(jpRegion.nodes.length, 2);
});
