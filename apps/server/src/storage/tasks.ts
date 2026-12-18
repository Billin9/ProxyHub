import { PROBE_UNKNOWN_LABELS, type ProbeDiagnostics, type ProbeUnknownReason } from '@proxyhub/contracts';
import type {
  DetectionTask,
  DetectionTrigger,
  EgressObservation,
  LatencyObservation,
  NodeAssessment,
  NodeRef,
  NonSelectedReason,
  RankingEligibility,
  SourceId,
  SourceSnapshot,
  TaskEndReason,
  TaskScope,
  TaskStatus,
  WebVerdict,
} from '@proxyhub/contracts';
import type { StorageCore } from './core.ts';
import {
  type Row,
  rowInt,
  rowNullableString,
  rowString,
} from './database.ts';
import { StorageError } from './errors.ts';
import { SourceRepository } from './sources.ts';
import type {
  AddMergedRequestIdsInput,
  CancelQueuedTaskInput,
  FinishTaskInput,
  RecordProbeInput,
  RecordProbeResultsInput,
  RecordProbeResultsResult,
  StartTaskInput,
  StoredCandidate,
  StoredProbeRecord,
} from './types.ts';
import {
  assertInteger,
  assertNonEmptyString,
  assertSafeId,
  assertTrimmedNonEmptyString,
  corruptError,
  normalizeIso,
  normalizeOptionalIso,
  nowIso,
  parseJson,
  stringifyJson,
  validationError,
} from './validation.ts';

const TRIGGERS: readonly DetectionTrigger[] = ['scheduled_full', 'manual_full', 'manual_single'];
const TASK_STATUSES: readonly TaskStatus[] = ['queued', 'running', 'completed'];
const END_REASONS: readonly TaskEndReason[] = ['normal', 'timeout', 'cancelled', 'engine_exit'];
const RESTRICTED_REASONS = ['region_unsupported', 'service_unavailable'] as const;
const UNKNOWN_REASONS = [
  'timeout',
  'captcha',
  'login_intercept',
  'blank_page',
  'load_failed',
  'unrecognized_question_ui',
] as const;
const UNCONFIRMED_REASONS = [
  'egress_unverifiable',
  'egress_changed',
  'region_unknown',
  'latency_failed',
  'conversion_error',
] as const;
const NON_SELECTED_REASONS: readonly NonSelectedReason[] = [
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

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function validateScope(value: unknown): TaskScope {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('任务范围格式无效');
  }
  const record = value as Record<string, unknown>;
  if (record.kind === 'full') {
    return { kind: 'full' };
  }
  if (record.kind === 'sources') {
    if (!Array.isArray(record.sourceIds) || record.sourceIds.length === 0) {
      throw validationError('任务来源范围不能为空');
    }
    const seen = new Set<string>();
    const sourceIds: SourceId[] = [];
    for (const item of record.sourceIds) {
      const sourceId = assertSafeId(item, '来源标识');
      if (seen.has(sourceId)) {
        throw validationError('任务来源范围不能重复');
      }
      seen.add(sourceId);
      sourceIds.push(sourceId);
    }
    return { kind: 'sources', sourceIds };
  }
  throw validationError('任务范围格式无效');
}

function validateSourceSnapshots(value: unknown): SourceSnapshot[] {
  if (!Array.isArray(value)) {
    throw validationError('来源快照格式无效');
  }
  const seen = new Set<string>();
  const snapshots: SourceSnapshot[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw validationError('来源快照格式无效');
    }
    const record = item as Record<string, unknown>;
    const sourceId = assertSafeId(record.sourceId, '来源标识');
    if (seen.has(sourceId)) {
      throw validationError('来源快照不能重复');
    }
    seen.add(sourceId);
    const listVersion = assertInteger(record.listVersion, '清单版本', { min: 0 });
    if (typeof record.enabled !== 'boolean') {
      throw validationError('来源快照启用状态必须为布尔值');
    }
    snapshots.push({ sourceId, listVersion, enabled: record.enabled });
  }
  return snapshots;
}

function validateRequestIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw validationError('请求标识列表格式无效');
  }
  const result: string[] = [];
  for (const item of value) {
    result.push(assertNonEmptyString(item, '请求标识'));
  }
  return result;
}

function validateTaskForCreate(task: DetectionTask): {
  id: string;
  scope: TaskScope;
  trigger: DetectionTrigger;
  status: TaskStatus;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  endReason: TaskEndReason | null;
  mergedRequestIds: string[];
  sourceSnapshots: SourceSnapshot[];
} {
  if (task === null || typeof task !== 'object' || Array.isArray(task)) {
    throw validationError('任务记录格式无效');
  }
  const id = assertSafeId(task.id, '任务标识');
  const scope = validateScope(task.scope);
  if (!isOneOf(TRIGGERS, task.trigger)) {
    throw validationError('任务触发方式无效');
  }
  if (!isOneOf(TASK_STATUSES, task.status) || task.status !== 'queued') {
    throw validationError('新建任务状态必须为 queued');
  }
  const requestedAt = normalizeIso(task.requestedAt, '请求时间');
  const startedAt = normalizeOptionalIso(task.startedAt, '开始时间');
  const finishedAt = normalizeOptionalIso(task.finishedAt, '完成时间');
  if (startedAt !== null || finishedAt !== null || task.endReason !== null) {
    throw validationError('新建任务的执行字段必须为空');
  }
  const mergedRequestIds = validateRequestIds(task.mergedRequestIds);
  const sourceSnapshots = validateSourceSnapshots(task.sourceSnapshots);
  return {
    id,
    scope,
    trigger: task.trigger,
    status: task.status,
    requestedAt,
    startedAt: null,
    finishedAt: null,
    endReason: null,
    mergedRequestIds,
    sourceSnapshots,
  };
}

function parseScopeColumn(text: string): TaskScope {
  try {
    return validateScope(parseJson(text, '任务范围'));
  } catch (error) {
    throw corruptError('数据库任务范围损坏', error);
  }
}

function parseSnapshotsColumn(text: string): SourceSnapshot[] {
  try {
    return validateSourceSnapshots(parseJson(text, '来源快照'));
  } catch (error) {
    throw corruptError('数据库来源快照损坏', error);
  }
}

function parseRequestIdsColumn(text: string): string[] {
  try {
    return validateRequestIds(parseJson(text, '请求标识列表'));
  } catch (error) {
    throw corruptError('数据库请求标识列表损坏', error);
  }
}

function mapTaskRow(row: Row): DetectionTask {
  const status = rowString(row, 'status');
  if (!isOneOf(TASK_STATUSES, status)) throw corruptError('数据库任务状态无效');
  const trigger = rowString(row, 'trigger');
  if (!isOneOf(TRIGGERS, trigger)) throw corruptError('数据库任务触发方式无效');
  const endReason = rowNullableString(row, 'end_reason');
  if (endReason !== null && !isOneOf(END_REASONS, endReason)) {
    throw corruptError('数据库任务结束原因无效');
  }
  return {
    id: rowString(row, 'id'),
    scope: parseScopeColumn(rowString(row, 'scope_json')),
    trigger,
    status,
    requestedAt: rowString(row, 'requested_at'),
    startedAt: rowNullableString(row, 'started_at'),
    finishedAt: rowNullableString(row, 'finished_at'),
    endReason,
    mergedRequestIds: parseRequestIdsColumn(rowString(row, 'merged_request_ids_json')),
    sourceSnapshots: parseSnapshotsColumn(rowString(row, 'source_snapshots_json')),
  };
}

function validateWebVerdict(value: unknown): WebVerdict | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('网页判定格式无效');
  }
  const record = value as Record<string, unknown>;
  const observedAt = normalizeIso(record.observedAt, '网页观测时间');
  if (record.kind === 'accessible') {
    if (record.reason !== null && record.reason !== undefined) {
      throw validationError('可访问网页判定不能带原因');
    }
    return { kind: 'accessible', reason: null, observedAt };
  }
  if (record.kind === 'restricted') {
    if (!isOneOf(RESTRICTED_REASONS, record.reason)) {
      throw validationError('访问受限原因无效');
    }
    return { kind: 'restricted', reason: record.reason, observedAt };
  }
  if (record.kind === 'unknown') {
    if (!isOneOf(UNKNOWN_REASONS, record.reason)) {
      throw validationError('无法确认原因无效');
    }
    return { kind: 'unknown', reason: record.reason, observedAt };
  }
  throw validationError('网页判定类型无效');
}

function assertIpString(value: unknown, label: string): string {
  const ip = assertTrimmedNonEmptyString(value, label);
  if (/\s/.test(ip)) throw validationError(`${label}格式无效`);
  return ip;
}

function validateEgress(value: unknown): EgressObservation {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('出口观测格式无效');
  }
  const record = value as Record<string, unknown>;
  if (record.state === 'observed') {
    const beforeIp = assertIpString(record.beforeIp, '出口 IP');
    const afterIp = assertIpString(record.afterIp, '出口 IP');
    if (record.regionCode !== null && record.regionCode !== undefined) {
      if (typeof record.regionCode !== 'string' || !/^[a-z]{2}$/.test(record.regionCode)) {
        throw validationError('出口地区代码无效');
      }
      return { state: 'observed', beforeIp, afterIp, regionCode: record.regionCode };
    }
    return { state: 'observed', beforeIp, afterIp, regionCode: null };
  }
  if (record.state === 'unverifiable') return { state: 'unverifiable' };
  if (record.state === 'not_observed') return { state: 'not_observed' };
  throw validationError('出口观测状态无效');
}

function validateLatency(value: unknown): LatencyObservation {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('延迟观测格式无效');
  }
  const record = value as Record<string, unknown>;
  if (record.state === 'measured') {
    if (typeof record.ms !== 'number' || !Number.isFinite(record.ms) || record.ms < 0) {
      throw validationError('延迟测量值无效');
    }
    return { state: 'measured', ms: record.ms };
  }
  if (record.state === 'failed') return { state: 'failed' };
  if (record.state === 'not_observed') return { state: 'not_observed' };
  throw validationError('延迟观测状态无效');
}

function validateEligibility(
  value: unknown,
  web: WebVerdict | null,
  egress: EgressObservation,
  latency: LatencyObservation,
): RankingEligibility {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('排名资格格式无效');
  }
  const record = value as Record<string, unknown>;
  if (record.state === 'eligible') {
    if (
      web === null ||
      web.kind !== 'accessible' ||
      egress.state !== 'observed' ||
      egress.beforeIp !== egress.afterIp ||
      egress.regionCode === null ||
      latency.state !== 'measured'
    ) {
      throw validationError('排名资格与探测观测不一致');
    }
    return { state: 'eligible' };
  }
  if (record.state === 'ineligible') {
    if (record.reason === 'latency_over_threshold' && web === null &&
        egress.state === 'not_observed' && latency.state === 'measured') {
      return { state: 'ineligible', reason: record.reason };
    }
    if (record.reason !== 'protocol_incompatible') {
      throw validationError('失去排名资格的原因无效');
    }
    return { state: 'ineligible', reason: 'protocol_incompatible' };
  }
  if (record.state === 'unconfirmed') {
    if (!isOneOf(UNCONFIRMED_REASONS, record.reason)) {
      throw validationError('排名资格无法确认的原因无效');
    }
    return { state: 'unconfirmed', reason: record.reason };
  }
  throw validationError('排名资格状态无效');
}

/** 只持久化固定枚举和非负整数，拒绝将底层请求、凭据或错误详情写入诊断。 */
function validateDiagnostics(value: unknown): ProbeDiagnostics {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('探测诊断格式无效');
  }
  const { retryCount, unknownReason, timing } = value as Record<string, unknown>;
  if (retryCount !== 0 && retryCount !== 1) throw validationError('复测次数无效');
  if (unknownReason !== null && !isOneOf(Object.keys(PROBE_UNKNOWN_LABELS) as ProbeUnknownReason[], unknownReason)) {
    throw validationError('无法确认的细分原因无效');
  }
  if (timing === null) return { retryCount, unknownReason, timing };
  if (typeof timing !== 'object' || Array.isArray(timing)) throw validationError('探测耗时格式无效');
  const ms = (key: string): number | null => {
    const time = (timing as Record<string, unknown>)[key];
    return time === null ? null : assertInteger(time, '探测耗时', { min: 0 });
  };
  return {
    retryCount,
    unknownReason,
    timing: {
      queueWaitMs: ms('queueWaitMs'),
      egressBeforeMs: ms('egressBeforeMs'),
      webMs: ms('webMs'),
      egressAfterMs: ms('egressAfterMs'),
      latencyWallMs: ms('latencyWallMs'),
      cleanupMs: ms('cleanupMs'),
      totalMs: ms('totalMs'),
    },
  };
}

interface PreparedProbe {
  diagnosticsJson: string | null;
  assessment: NodeAssessment;
  web: WebVerdict | null;
  egress: EgressObservation;
  latency: LatencyObservation;
  eligibility: RankingEligibility;
  nonSelectedReason: NonSelectedReason | null;
  observedAt: string;
  createdAt: string;
  egressIp: string | null;
  regionCode: string | null;
  latencyMs: number | null;
  confirmedAt: string | null;
}

function prepareProbeRecords(
  input: RecordProbeResultsInput,
  recordedAt: string,
): PreparedProbe[] {
  if (!Array.isArray(input.records) || input.records.length === 0) {
    throw validationError('探测记录不能为空');
  }
  const seenNodeKeys = new Set<string>();
  const prepared: PreparedProbe[] = [];

  for (const item of input.records) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw validationError('探测记录格式无效');
    }
    const record = item as RecordProbeInput;
    const assessment = record.assessment;
    if (assessment === null || typeof assessment !== 'object' || Array.isArray(assessment)) {
      throw validationError('节点评估格式无效');
    }
    const nodeValue = assessment.node;
    if (nodeValue === null || typeof nodeValue !== 'object' || Array.isArray(nodeValue)) {
      throw validationError('节点引用格式无效');
    }
    const node = nodeValue as NodeRef;
    const nodeSourceId = assertSafeId(node.sourceId, '节点来源标识');
    const nodeKey = assertSafeId(node.nodeKey, '节点标识');
    const nodeListVersion = assertInteger(node.listVersion, '节点清单版本', { min: 1 });
    if (nodeSourceId !== input.sourceId) {
      throw validationError('节点所属来源与写入范围不一致');
    }
    if (nodeListVersion !== input.listVersion) {
      throw validationError('节点清单版本与写入范围不一致');
    }
    if (seenNodeKeys.has(nodeKey)) {
      throw validationError('同批探测记录节点标识重复');
    }
    seenNodeKeys.add(nodeKey);

    if (typeof assessment.nodeName !== 'string' || assessment.nodeName.length === 0) {
      throw validationError('节点名称不能为空');
    }
    const web = validateWebVerdict(assessment.web);
    const egress = validateEgress(assessment.egress);
    const latency = validateLatency(assessment.latency);
    const eligibility = validateEligibility(assessment.eligibility, web, egress, latency);
    const nonSelectedReason =
      record.nonSelectedReason === null || record.nonSelectedReason === undefined
        ? null
        : record.nonSelectedReason;
    if (nonSelectedReason !== null && !isOneOf(NON_SELECTED_REASONS, nonSelectedReason)) {
      throw validationError('未入选原因无效');
    }
    const observedAt = normalizeIso(
      record.observedAt ?? web?.observedAt ?? recordedAt,
      '探测观测时间',
    );

    const normalizedAssessment: NodeAssessment = {
      node: { sourceId: nodeSourceId, nodeKey, listVersion: nodeListVersion },
      nodeName: assessment.nodeName,
      web,
      egress,
      latency,
      eligibility,
    };

    let egressIp: string | null = null;
    let regionCode: string | null = null;
    let latencyMs: number | null = null;
    let confirmedAt: string | null = null;
    if (eligibility.state === 'eligible' && egress.state === 'observed' && latency.state === 'measured' && web !== null) {
      egressIp = egress.beforeIp;
      regionCode = egress.regionCode;
      latencyMs = latency.ms;
      confirmedAt = web.observedAt;
    }

    prepared.push({
      diagnosticsJson: record.diagnostics === undefined
        ? null
        : JSON.stringify(validateDiagnostics(record.diagnostics)),
      assessment: normalizedAssessment,
      web,
      egress,
      latency,
      eligibility,
      nonSelectedReason,
      observedAt,
      createdAt: recordedAt,
      egressIp,
      regionCode,
      latencyMs,
      confirmedAt,
    });
  }
  return prepared;
}

function parseStoredWeb(row: Row): WebVerdict | null {
  const kind = rowNullableString(row, 'web_kind');
  if (kind === null) return null;
  const reason = rowNullableString(row, 'web_reason');
  const observedAt = rowNullableString(row, 'web_observed_at');
  if (observedAt === null) throw corruptError('探测记录网页观测时间缺失');
  try {
    return validateWebVerdict({ kind, reason, observedAt });
  } catch (error) {
    throw corruptError('探测记录网页判定损坏', error);
  }
}

function parseStoredEgress(row: Row): EgressObservation {
  const state = rowString(row, 'egress_state');
  if (state === 'observed') {
    const beforeIp = rowNullableString(row, 'egress_before_ip');
    const afterIp = rowNullableString(row, 'egress_after_ip');
    const regionCode = rowNullableString(row, 'egress_region_code');
    if (beforeIp === null || afterIp === null) {
      throw corruptError('探测记录出口 IP 缺失');
    }
    return { state: 'observed', beforeIp, afterIp, regionCode };
  }
  if (state === 'unverifiable') return { state: 'unverifiable' };
  if (state === 'not_observed') return { state: 'not_observed' };
  throw corruptError('探测记录出口状态损坏');
}

function parseStoredLatency(row: Row): LatencyObservation {
  const state = rowString(row, 'latency_state');
  if (state === 'measured') {
    const ms = rowNumberSafe(row, 'latency_ms');
    return { state: 'measured', ms };
  }
  if (state === 'failed') return { state: 'failed' };
  if (state === 'not_observed') return { state: 'not_observed' };
  throw corruptError('探测记录延迟状态损坏');
}

function rowNumberSafe(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw corruptError(`数据库记录字段 ${column} 无效`);
  }
  return value;
}

function parseStoredEligibility(row: Row): RankingEligibility {
  const state = rowString(row, 'eligibility_state');
  const reason = rowNullableString(row, 'eligibility_reason');
  if (state === 'eligible') return { state: 'eligible' };
  if (state === 'ineligible') {
    if (reason === 'latency_over_threshold') return { state: 'ineligible', reason };
    if (reason !== 'protocol_incompatible') throw corruptError('排名资格原因损坏');
    return { state: 'ineligible', reason: 'protocol_incompatible' };
  }
  if (state === 'unconfirmed') {
    if (!isOneOf(UNCONFIRMED_REASONS, reason)) throw corruptError('排名资格原因损坏');
    return { state: 'unconfirmed', reason };
  }
  throw corruptError('排名资格状态损坏');
}

function mapProbeRow(row: Row): StoredProbeRecord {
  const json = rowNullableString(row, 'diagnostics_json');
  let diagnostics: ProbeDiagnostics | undefined;
  if (json !== null) {
    try {
      diagnostics = validateDiagnostics(parseJson(json, '探测诊断'));
    } catch (error) {
      throw corruptError('探测诊断记录损坏', error);
    }
  }
  const nonSelectedRaw = rowNullableString(row, 'non_selected_reason');
  if (nonSelectedRaw !== null && !isOneOf(NON_SELECTED_REASONS, nonSelectedRaw)) {
    throw corruptError('探测记录未入选原因损坏');
  }
  return {
    taskId: rowString(row, 'task_id'),
    sourceId: rowString(row, 'source_id'),
    listVersion: rowInt(row, 'list_version'),
    nodeKey: rowString(row, 'node_key'),
    nodeName: rowString(row, 'node_name'),
    ...(diagnostics === undefined ? {} : { diagnostics }),
    web: parseStoredWeb(row),
    egress: parseStoredEgress(row),
    latency: parseStoredLatency(row),
    eligibility: parseStoredEligibility(row),
    nonSelectedReason: nonSelectedRaw,
    observedAt: rowString(row, 'observed_at'),
    createdAt: rowString(row, 'created_at'),
  };
}

function mapCandidateRow(row: Row): StoredCandidate {
  const sourceId = rowString(row, 'source_id');
  const listVersion = rowInt(row, 'list_version');
  const nodeKey = rowString(row, 'node_key');
  return {
    taskId: rowString(row, 'task_id'),
    node: { sourceId, nodeKey, listVersion },
    name: rowString(row, 'node_name'),
    egressIp: rowString(row, 'egress_ip'),
    regionCode: rowString(row, 'region_code'),
    latencyMs: rowNumberSafe(row, 'latency_ms'),
    confirmedAt: rowString(row, 'confirmed_at'),
  };
}

export class TaskRepository {
  private readonly core: StorageCore;

  constructor(core: StorageCore) {
    this.core = core;
  }

  createTask(task: DetectionTask): DetectionTask {
    const validated = validateTaskForCreate(task);
    return this.core.db.transaction(() => {
      const existing = this.core.db.prepare('SELECT id FROM detection_tasks WHERE id = ?').get(validated.id);
      if (existing) {
        throw new StorageError('ALREADY_EXISTS', '任务标识已存在');
      }
      this.core.db
        .prepare(
          `INSERT INTO detection_tasks (
             id, scope_json, trigger, status, requested_at, started_at, finished_at,
             end_reason, merged_request_ids_json, source_snapshots_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          validated.id,
          stringifyJson(validated.scope, '任务范围'),
          validated.trigger,
          validated.status,
          validated.requestedAt,
          stringifyJson(validated.mergedRequestIds, '请求标识列表'),
          stringifyJson(validated.sourceSnapshots, '来源快照'),
          validated.requestedAt,
        );
      return this.requireTask(validated.id);
    });
  }

  getTask(taskId: string): DetectionTask | null {
    const id = assertSafeId(taskId, '任务标识');
    return this.core.db.read(() => {
      const row = this.core.db.prepare('SELECT * FROM detection_tasks WHERE id = ?').get(id);
      return row ? mapTaskRow(row) : null;
    });
  }

  listTasks(): DetectionTask[] {
    return this.core.db.read(() => {
      const rows = this.core.db
        .prepare('SELECT * FROM detection_tasks ORDER BY requested_at ASC, id ASC')
        .all();
      return rows.map(mapTaskRow);
    });
  }

  listUnfinishedTasks(): DetectionTask[] {
    return this.core.db.read(() => {
      const rows = this.core.db
        .prepare(
          `SELECT * FROM detection_tasks
           WHERE status IN ('queued', 'running')
           ORDER BY requested_at ASC, id ASC`,
        )
        .all();
      return rows.map(mapTaskRow);
    });
  }

  startTask(input: StartTaskInput): DetectionTask {
    const taskId = assertSafeId(input.taskId, '任务标识');
    const startedAt = normalizeIso(input.startedAt ?? nowIso(), '开始时间');
    const sourceSnapshots =
      input.sourceSnapshots === undefined ? null : validateSourceSnapshots(input.sourceSnapshots);

    return this.core.db.transaction(() => {
      const row = this.core.db.prepare('SELECT * FROM detection_tasks WHERE id = ?').get(taskId);
      if (!row) throw new StorageError('NOT_FOUND', '任务不存在');
      const task = mapTaskRow(row);
      if (task.status !== 'queued') {
        throw new StorageError('STATE_CONFLICT', '任务状态不允许开始执行');
      }
      const running = this.core.db
        .prepare("SELECT id FROM detection_tasks WHERE status = 'running' AND id <> ? LIMIT 1")
        .get(taskId);
      if (running) {
        throw new StorageError('TASK_RUNNING', '已有检测任务正在运行');
      }
      if (sourceSnapshots !== null) {
        this.core.db
          .prepare(
            `UPDATE detection_tasks
             SET status = 'running', started_at = ?, source_snapshots_json = ?, updated_at = ?
             WHERE id = ? AND status = 'queued'`,
          )
          .run(
            startedAt,
            stringifyJson(sourceSnapshots, '来源快照'),
            startedAt,
            taskId,
          );
      } else {
        this.core.db
          .prepare(
            `UPDATE detection_tasks
             SET status = 'running', started_at = ?, updated_at = ?
             WHERE id = ? AND status = 'queued'`,
          )
          .run(startedAt, startedAt, taskId);
      }
      return this.requireTask(taskId);
    });
  }

  /** 将新请求并入尚未结束的任务（同任务多请求并集或待执行全量覆盖排队单源）。 */
  addMergedRequestIds(input: AddMergedRequestIdsInput): DetectionTask {
    const taskId = assertSafeId(input.taskId, '任务标识');
    const added = validateRequestIds(input.requestIds);
    const updatedAt = normalizeIso(input.updatedAt ?? nowIso(), '更新时间');

    return this.core.db.transaction(() => {
      const row = this.core.db.prepare('SELECT * FROM detection_tasks WHERE id = ?').get(taskId);
      if (!row) throw new StorageError('NOT_FOUND', '任务不存在');
      const task = mapTaskRow(row);
      if (task.status === 'completed') {
        throw new StorageError('STATE_CONFLICT', '任务已结束，无法并入新请求');
      }
      const merged = [...task.mergedRequestIds];
      const seen = new Set(merged);
      for (const requestId of added) {
        if (!seen.has(requestId)) {
          seen.add(requestId);
          merged.push(requestId);
        }
      }
      this.core.db
        .prepare(
          `UPDATE detection_tasks
           SET merged_request_ids_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(stringifyJson(merged, '请求标识列表'), updatedAt, taskId);
      return this.requireTask(taskId);
    });
  }

  /** 取消尚未开始的排队任务。 */
  cancelQueuedTask(input: CancelQueuedTaskInput): DetectionTask {
    const taskId = assertSafeId(input.taskId, '任务标识');
    const finishedAt = normalizeIso(input.finishedAt ?? nowIso(), '完成时间');
    const updatedAt = normalizeIso(input.updatedAt ?? finishedAt, '更新时间');

    return this.core.db.transaction(() => {
      const row = this.core.db.prepare('SELECT * FROM detection_tasks WHERE id = ?').get(taskId);
      if (!row) throw new StorageError('NOT_FOUND', '任务不存在');
      const task = mapTaskRow(row);
      if (task.status !== 'queued') {
        throw new StorageError('STATE_CONFLICT', '任务状态不允许取消排队');
      }
      this.core.db
        .prepare(
          `UPDATE detection_tasks
           SET status = 'completed', finished_at = ?, end_reason = 'cancelled', updated_at = ?
           WHERE id = ? AND status = 'queued'`,
        )
        .run(finishedAt, updatedAt, taskId);
      return this.requireTask(taskId);
    });
  }

  finishTask(input: FinishTaskInput): DetectionTask {
    const taskId = assertSafeId(input.taskId, '任务标识');
    if (!isOneOf(END_REASONS, input.endReason)) {
      throw validationError('任务结束原因无效');
    }
    const endReason = input.endReason;
    const finishedAt = normalizeIso(input.finishedAt ?? nowIso(), '完成时间');
    const updatedAt = normalizeIso(input.updatedAt ?? finishedAt, '更新时间');

    return this.core.db.transaction(() => {
      const row = this.core.db.prepare('SELECT * FROM detection_tasks WHERE id = ?').get(taskId);
      if (!row) throw new StorageError('NOT_FOUND', '任务不存在');
      const task = mapTaskRow(row);
      if (task.status !== 'running') {
        throw new StorageError('STATE_CONFLICT', '任务状态不允许完成');
      }
      this.core.db
        .prepare(
          `UPDATE detection_tasks
           SET status = 'completed', finished_at = ?, end_reason = ?, updated_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(finishedAt, endReason, updatedAt, taskId);
      return this.requireTask(taskId);
    });
  }

  recordProbeResults(input: RecordProbeResultsInput): RecordProbeResultsResult {
    const taskId = assertSafeId(input.taskId, '任务标识');
    const sourceId = assertSafeId(input.sourceId, '来源标识');
    const listVersion = assertInteger(input.listVersion, '清单版本', { min: 1 });
    const recordedAt = normalizeIso(input.recordedAt ?? nowIso(), '记录时间');
    const prepared = prepareProbeRecords(input, recordedAt);

    const sourceRepo = new SourceRepository(this.core);
    const storedList = sourceRepo.getSourceListVersion(sourceId, listVersion);
    const listNodeKeys = new Set(storedList.nodes.map((node) => node.nodeKey));
    for (const item of prepared) {
      if (!listNodeKeys.has(item.assessment.node.nodeKey)) {
        throw validationError('探测记录包含不属于该来源清单版本的节点');
      }
    }

    return this.core.db.transaction(() => {
      const taskRow = this.core.db
        .prepare('SELECT * FROM detection_tasks WHERE id = ?')
        .get(taskId);
      if (!taskRow) throw new StorageError('NOT_FOUND', '任务不存在');
      const task = mapTaskRow(taskRow);
      if (task.status !== 'running') {
        throw new StorageError('TASK_CLOSED', '任务已结束，拒收迟到的探测结果');
      }
      const otherRunning = this.core.db
        .prepare("SELECT id FROM detection_tasks WHERE status = 'running' AND id <> ? LIMIT 1")
        .get(taskId);
      if (otherRunning) {
        throw new StorageError('TASK_CLOSED', '已有更新的检测任务在运行，拒收旧任务结果');
      }

      const snapshot = task.sourceSnapshots.find((item) => item.sourceId === sourceId);
      if (!snapshot || !snapshot.enabled || snapshot.listVersion !== listVersion) {
        throw new StorageError('STATE_CONFLICT', '探测结果不属于当前任务快照中的来源版本');
      }

      const sourceRow = this.core.db.prepare('SELECT * FROM sources WHERE id = ?').get(sourceId);
      if (!sourceRow) {
        throw new StorageError('STATE_CONFLICT', '来源已删除，拒收探测结果');
      }
      const currentEnabled = rowInt(sourceRow, 'enabled') === 1;
      const currentListVersion = rowInt(sourceRow, 'list_version');
      if (!currentEnabled) {
        throw new StorageError('STATE_CONFLICT', '来源已停用，拒收探测结果');
      }
      if (currentListVersion !== listVersion) {
        throw new StorageError('STATE_CONFLICT', '节点清单已替换，拒收旧版本探测结果');
      }

      const existingRows = this.core.db
        .prepare(
          `SELECT node_key FROM probe_records
           WHERE task_id = ? AND source_id = ? AND list_version = ?`,
        )
        .all(taskId, sourceId, listVersion);
      const existingKeys = new Set(existingRows.map((row) => rowString(row, 'node_key')));
      for (const item of prepared) {
        if (existingKeys.has(item.assessment.node.nodeKey)) {
          throw new StorageError('ALREADY_EXISTS', '该任务已写入相同节点的探测记录');
        }
      }

      const insertProbe = this.core.db.prepare(
        `INSERT INTO probe_records (
           task_id, source_id, list_version, node_key, node_name,
           web_kind, web_reason, web_observed_at,
           egress_state, egress_before_ip, egress_after_ip, egress_region_code,
           latency_state, latency_ms,
           eligibility_state, eligibility_reason,
           non_selected_reason, observed_at, created_at, diagnostics_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertCandidate = this.core.db.prepare(
        `INSERT INTO task_candidates (
           task_id, source_id, list_version, node_key, node_name,
           egress_ip, region_code, latency_ms, confirmed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      let candidateCount = 0;
      for (const item of prepared) {
        const nodeKey = item.assessment.node.nodeKey;
        insertProbe.run(
          taskId,
          sourceId,
          listVersion,
          nodeKey,
          item.assessment.nodeName,
          item.web?.kind ?? null,
          item.web?.reason ?? null,
          item.web?.observedAt ?? null,
          item.egress.state,
          item.egress.state === 'observed' ? item.egress.beforeIp : null,
          item.egress.state === 'observed' ? item.egress.afterIp : null,
          item.egress.state === 'observed' ? item.egress.regionCode : null,
          item.latency.state,
          item.latency.state === 'measured' ? item.latency.ms : null,
          item.eligibility.state,
          item.eligibility.state === 'eligible' ? null : item.eligibility.reason,
          item.nonSelectedReason,
          item.observedAt,
          item.createdAt,
          item.diagnosticsJson,
        );
        if (
          item.egressIp !== null &&
          item.regionCode !== null &&
          item.latencyMs !== null &&
          item.confirmedAt !== null
        ) {
          insertCandidate.run(
            taskId,
            sourceId,
            listVersion,
            nodeKey,
            item.assessment.nodeName,
            item.egressIp,
            item.regionCode,
            item.latencyMs,
            item.confirmedAt,
          );
          candidateCount += 1;
        }
      }

      return { probeCount: prepared.length, candidateCount };
    });
  }

  getProbeRecords(taskId: string): StoredProbeRecord[] {
    const id = assertSafeId(taskId, '任务标识');
    return this.core.db.read(() => {
      const rows = this.core.db
        .prepare(
          `SELECT * FROM probe_records
           WHERE task_id = ?
           ORDER BY source_id ASC, list_version ASC, node_key ASC`,
        )
        .all(id);
      return rows.map(mapProbeRow);
    });
  }

  getTaskCandidates(taskId: string): StoredCandidate[] {
    const id = assertSafeId(taskId, '任务标识');
    return this.core.db.read(() => {
      const rows = this.core.db
        .prepare(
          `SELECT * FROM task_candidates
           WHERE task_id = ?
           ORDER BY region_code ASC, latency_ms ASC, node_key ASC, source_id ASC`,
        )
        .all(id);
      return rows.map(mapCandidateRow);
    });
  }

  private requireTask(taskId: string): DetectionTask {
    const row = this.core.db.prepare('SELECT * FROM detection_tasks WHERE id = ?').get(taskId);
    if (!row) {
      throw new StorageError('NOT_FOUND', '任务不存在');
    }
    return mapTaskRow(row);
  }
}

export type { RecordProbeResultsInput, StoredCandidate, StoredProbeRecord };
