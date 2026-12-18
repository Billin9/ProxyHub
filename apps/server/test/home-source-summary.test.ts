import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHomeSnapshot } from '../src/home/service.ts';
import { PublishingService } from '../src/publishing/service.ts';
import {
  createTempStorage, eligibleProbe, makeDetectionTask, restrictedProbe, sampleNodes,
  T0, T1, T2, T3, T4, T5, T6, T7,
} from './storage-test-helpers.ts';

test('订阅源概览按正常任务结束时间选取当前版本结果', (t) => {
  const temp = createTempStorage();
  t.after(() => temp.dispose());
  const { storage } = temp;
  const sourceId = 'src-a';
  storage.sources.createSource({
    id: sourceId, name: '来源 A', url: 'https://a.example.com/sub', createdAt: T0,
  });
  storage.sources.replaceSourceList({
    sourceId, expectedListVersion: 0, fetchedAt: T0, nodes: sampleNodes(1, 1),
  });
  const getSourceSummary = () => buildHomeSnapshot(storage).sourceSummaries[0]!;

  const publisher = new PublishingService({ storage });
  function finish(
    id: string,
    requestedAt: string,
    finishedAt: string,
    record: ReturnType<typeof eligibleProbe>,
    endReason: 'normal' | 'engine_exit' = 'normal',
  ) {
    storage.tasks.createTask(makeDetectionTask({ id, sourceId, listVersion: 1, requestedAt }));
    storage.tasks.startTask({ taskId: id, startedAt: requestedAt });
    storage.tasks.recordProbeResults({ taskId: id, sourceId, listVersion: 1, records: [record] });
    storage.tasks.finishTask({ taskId: id, finishedAt, endReason });
    publisher.publishTaskResult(id, { now: finishedAt });
  }
  finish('later-request', T2, T3, restrictedProbe(sourceId, 1, 'node-1-0'));
  finish('later-finish', T1, T4, eligibleProbe(sourceId, 1, 'node-1-0'));
  finish('interrupted', T5, T6, restrictedProbe(sourceId, 1, 'node-1-0'), 'engine_exit');
  assert.equal(getSourceSummary().checkedAt, T4);
  assert.equal(getSourceSummary().qualifiedCount, 1);
  assert.equal(getSourceSummary().geminiFailedCount, 0);

  storage.sources.replaceSourceList({
    sourceId, expectedListVersion: 1, fetchedAt: T7, nodes: sampleNodes(2, 3),
  });
  storage.tasks.createTask(makeDetectionTask({
    id: 'new-cache', sourceId, listVersion: 2, requestedAt: T7,
  }));
  const untested = getSourceSummary();
  assert.equal(untested.nodeCount, 3);
  assert.equal(untested.checkedAt, null);
  assert.equal(untested.checkedCount, 0);
  assert.equal(untested.qualifiedCount, 0);
  storage.tasks.startTask({ taskId: 'new-cache', startedAt: T7 });
  assert.deepEqual(getSourceSummary(), untested);
});
