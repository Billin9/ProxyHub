import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  NON_SELECTED_REASON_LABELS,
  PUBLISH_STATE_EXAMPLES,
  SHORT_ID_ALPHABET,
  SHORT_ID_LENGTH,
  SHORT_ID_PATTERN,
  TASK_STATUS_LABELS,
  UNCONFIRMED_REASON_LABELS,
  WEB_VERDICT_LABELS,
  countRankedNodes,
  deriveDistributionState,
  isRequestId,
  isShortId,
  isValidRegionLimit,
  parseRegionLimitInput,
  selectRegionsForLimit,
  type DistributionState,
  type DistributionStateExample,
  type PublishBatch,
  type PublishedRegion,
} from '../src/index.ts';

test('短编号采用 6 位无歧义字符并拒绝混淆字符', () => {
  assert.equal(SHORT_ID_LENGTH, 6);
  assert.equal(SHORT_ID_ALPHABET.length, 32);
  assert.equal(new Set(SHORT_ID_ALPHABET).size, 32);
  for (const char of SHORT_ID_ALPHABET) {
    assert.equal(SHORT_ID_PATTERN.test(char.repeat(SHORT_ID_LENGTH)), true, char);
  }
  for (const char of ['0', '1', 'I', 'O']) {
    assert.equal(SHORT_ID_PATTERN.test(`${char}BCD23`), false, char);
  }
  assert.equal(isShortId('K7M2QX'), true);
  assert.equal(isShortId('k7m2qx'), false);
  assert.equal(isShortId('K7M2Q'), false);
  assert.equal(isShortId('K7M2QXZ'), false);
  assert.equal(isShortId(123456), false);
});

test('请求标识必须是 UUID', () => {
  assert.equal(isRequestId(randomUUID()), true);
  assert.equal(isRequestId('00000000-0000-4000-8000-000000000000'), true);
  assert.equal(isRequestId('not-a-uuid'), false);
  assert.equal(isRequestId(''), false);
  assert.equal(isRequestId(undefined), false);
});

test('每地区上限只接受可安全表示的正整数', () => {
  for (const value of [1, 2, 3, 5, 10, 1000, Number.MAX_SAFE_INTEGER]) {
    assert.equal(isValidRegionLimit(value), true, String(value));
  }
  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '5', null]) {
    assert.equal(isValidRegionLimit(value), false, String(value));
  }
});

test('自定义上限输入解析：空、零、负数、小数、溢出与非法字符均无效', () => {
  assert.equal(parseRegionLimitInput('5'), 5);
  assert.equal(parseRegionLimitInput(' 12 '), 12);
  assert.equal(parseRegionLimitInput('1'), 1);
  assert.equal(parseRegionLimitInput(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);

  for (const raw of [
    '',
    '   ',
    '0',
    '-2',
    '1.5',
    'abc',
    '01',
    '1e3',
    '+5',
    String(Number.MAX_SAFE_INTEGER + 1),
    '99999999999999999999',
  ]) {
    assert.equal(parseRegionLimitInput(raw), null, JSON.stringify(raw));
  }
});

function exampleByKey(key: DistributionState): DistributionStateExample {
  const example = PUBLISH_STATE_EXAMPLES.find((item) => item.key === key);
  if (!example) throw new Error(`缺少示例：${key}`);
  return example;
}

function requireBatch(example: DistributionStateExample): PublishBatch {
  const batch = example.status.activeBatch;
  if (!batch) throw new Error(`示例缺少 activeBatch：${example.key}`);
  return batch;
}

test('按上限从完整排名取前 N 个不同出口，不修改入参', () => {
  const example = exampleByKey('published');
  const activeBatch = requireBatch(example);
  const { limit } = example;
  const regions = activeBatch.regions;
  const snapshot = structuredClone(regions);

  assert.equal(countRankedNodes(regions), 8);
  assert.equal(limit, 5);

  const selectedAt = (value: number) => countRankedNodes(selectRegionsForLimit(regions, value));
  assert.equal(selectedAt(1), 2);
  assert.equal(selectedAt(2), 4);
  assert.equal(selectedAt(3), 5);
  assert.equal(selectedAt(5), 7);
  assert.equal(selectedAt(10), 8);

  const selected = selectRegionsForLimit(regions, 5);
  assert.deepEqual(
    selected.map((region) => [region.regionCode, region.nodes.length]),
    [
      ['jp', 5],
      ['us', 2],
    ],
  );
  assert.deepEqual(regions, snapshot);

  assert.throws(() => selectRegionsForLimit(regions, 0), RangeError);
  assert.throws(() => selectRegionsForLimit(regions, 1.5), RangeError);
});

test('分发状态推导区分未发布、已发布空结果、沿用旧版、暂停分发与正常发布', () => {
  const states = PUBLISH_STATE_EXAMPLES.map((example) => {
    assert.equal(deriveDistributionState(example.status), example.key, example.key);
    return example.key;
  });
  for (const required of ['unpublished', 'published_empty', 'carried_over', 'suspended']) {
    assert.ok(states.includes(required as DistributionState), `缺少状态示例：${required}`);
  }
  assert.equal(new Set(states).size, states.length);

  assert.equal(
    deriveDistributionState({
      activeBatch: null,
      suspension: {
        scope: { kind: 'all' },
        reason: 'state_unverified',
        message: '状态待核对',
        since: '2026-12-17T00:00:00.000Z',
      },
    }),
    'suspended',
  );

  const published = exampleByKey('published');
  const publishedBatch = requireBatch(published);
  const mixed: PublishBatch = structuredClone(publishedBatch);
  const firstRegion = mixed.regions[0];
  if (!firstRegion) throw new Error('示例缺少地区');
  const firstNode = firstRegion.nodes[0];
  if (!firstNode) throw new Error('示例缺少节点');
  firstNode.origin = 'carried_over';
  assert.equal(
    deriveDistributionState({ activeBatch: mixed, suspension: null }),
    'published',
    '同时有本轮通过和上次通过时仍为已发布',
  );

  const allCarried: PublishBatch = structuredClone(publishedBatch);
  for (const region of allCarried.regions) {
    for (const node of region.nodes) node.origin = 'carried_over';
  }
  assert.equal(deriveDistributionState({ activeBatch: allCarried, suspension: null }), 'carried_over');
});

test('四个必需示例的内部信息与发布规则一致', () => {
  const unpublished = exampleByKey('unpublished');
  assert.equal(unpublished.status.activeBatch, null);
  assert.equal(unpublished.status.publishedAt, null);
  assert.equal(unpublished.selectedCount, 0);

  const empty = exampleByKey('published_empty');
  const emptyBatch = requireBatch(empty);
  if (!empty.status.publishedAt) throw new Error('已发布空结果应保留发布时间');
  assert.equal(countRankedNodes(emptyBatch.regions), 0);
  assert.equal(emptyBatch.decision, 'all_rejected');
  assert.equal(emptyBatch.publishedAt, empty.status.publishedAt);
  assert.equal(empty.selectedCount, 0);
  assert.equal(emptyBatch.stats.webRestrictedCount, 246);

  const carried = exampleByKey('carried_over');
  const carriedBatch = requireBatch(carried);
  if (!carried.status.publishedAt) throw new Error('沿用旧版应保留旧发布时间');
  const carriedSummary = carriedBatch.carryOver;
  if (!carriedSummary) throw new Error('沿用旧版应包含 carryOver 摘要');
  assert.equal(carriedBatch.publishedAt, null);
  assert.equal(carriedBatch.decision, 'all_unknown');
  assert.equal(carriedSummary.count, 4);
  assert.deepEqual(carriedSummary.reasons, ['all_unknown', 'out_of_scope']);
  for (const region of carriedBatch.regions) {
    for (const node of region.nodes) {
      assert.equal(node.origin, 'carried_over');
      assert.equal(node.confirmedAt, carriedSummary.earliestConfirmedAt);
    }
  }
  assert.equal(carried.selectedCount, countRankedNodes(carriedBatch.regions));

  const suspended = exampleByKey('suspended');
  const suspension = suspended.status.suspension;
  if (!suspension) throw new Error('暂停分发示例应包含 suspension');
  assert.equal(suspension.scope.kind, 'all');
  assert.equal(suspension.reason, 'revocation_unverified');
  assert.equal(suspended.selectedCount, 0);

  for (const example of PUBLISH_STATE_EXAMPLES) {
    assert.deepEqual(JSON.parse(JSON.stringify(example)), example, '示例必须可 JSON 序列化');
    if (example.status.suspension === null && example.status.activeBatch !== null) {
      const picked = countRankedNodes(
        selectRegionsForLimit(example.status.activeBatch.regions, example.limit),
      );
      assert.equal(example.selectedCount, picked, example.key);
    }
  }
});

test('展示标签覆盖全部枚举值', () => {
  assert.deepEqual(Object.keys(WEB_VERDICT_LABELS), ['accessible', 'restricted', 'unknown']);
  assert.equal(WEB_VERDICT_LABELS.accessible, 'Gemini 可访问');
  assert.equal(WEB_VERDICT_LABELS.restricted, 'Gemini 访问受限');
  assert.equal(WEB_VERDICT_LABELS.unknown, '暂时无法确认');
  assert.equal(UNCONFIRMED_REASON_LABELS.egress_unverifiable, '出口 IP 无法确认');
  assert.equal(UNCONFIRMED_REASON_LABELS.egress_changed, '出口 IP 发生变化');
  assert.equal(UNCONFIRMED_REASON_LABELS.region_unknown, '出口地区未知');
  assert.equal(UNCONFIRMED_REASON_LABELS.latency_failed, '延迟检测失败');
  assert.deepEqual(Object.keys(TASK_STATUS_LABELS), ['queued', 'running', 'completed']);
  assert.equal(NON_SELECTED_REASON_LABELS.duplicate_egress, '出口重复');
  assert.equal(NON_SELECTED_REASON_LABELS.latency_over_threshold, '延迟超过阈值');
  assert.equal(NON_SELECTED_REASON_LABELS.over_limit, '超出地区上限');

  const regions: PublishedRegion[] = [];
  assert.deepEqual(selectRegionsForLimit(regions, 5), []);
});
