import type { DatabaseSync } from 'node:sqlite';
import { StorageError } from './errors.ts';
import { type Row } from './database.ts';

export const CURRENT_SCHEMA_VERSION = 7;

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export interface MigrationResult {
  fromVersion: number;
  toVersion: number;
  applied: string[];
}

const V1_SQL = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  list_version INTEGER NOT NULL DEFAULT 0 CHECK (list_version >= 0),
  fetch_state TEXT NOT NULL DEFAULT 'never_fetched'
    CHECK (fetch_state IN ('never_fetched', 'ok', 'failed_using_cache', 'failed_no_cache')),
  last_attempt_at TEXT,
  last_success_at TEXT,
  fetch_error_code TEXT,
  fetch_error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE source_lists (
  source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  list_version INTEGER NOT NULL CHECK (list_version >= 1),
  fetched_at TEXT NOT NULL,
  stored_at TEXT NOT NULL,
  node_count INTEGER NOT NULL CHECK (node_count > 0),
  sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length > 0),
  file_path TEXT NOT NULL
);

CREATE TABLE detection_tasks (
  id TEXT PRIMARY KEY,
  scope_json TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('scheduled_full', 'manual_full', 'manual_single')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed')),
  requested_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  end_reason TEXT CHECK (end_reason IS NULL OR end_reason IN ('normal', 'timeout', 'cancelled', 'engine_exit')),
  merged_request_ids_json TEXT NOT NULL,
  source_snapshots_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE probe_records (
  task_id TEXT NOT NULL REFERENCES detection_tasks(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  list_version INTEGER NOT NULL,
  node_key TEXT NOT NULL,
  node_name TEXT NOT NULL,
  web_kind TEXT CHECK (web_kind IS NULL OR web_kind IN ('accessible', 'restricted', 'unknown')),
  web_reason TEXT,
  web_observed_at TEXT,
  egress_state TEXT NOT NULL CHECK (egress_state IN ('observed', 'unverifiable', 'not_observed')),
  egress_before_ip TEXT,
  egress_after_ip TEXT,
  egress_region_code TEXT,
  latency_state TEXT NOT NULL CHECK (latency_state IN ('measured', 'failed', 'not_observed')),
  latency_ms REAL,
  eligibility_state TEXT NOT NULL CHECK (eligibility_state IN ('eligible', 'ineligible', 'unconfirmed')),
  eligibility_reason TEXT,
  non_selected_reason TEXT,
  observed_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, source_id, list_version, node_key)
);

CREATE TABLE task_candidates (
  task_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  list_version INTEGER NOT NULL,
  node_key TEXT NOT NULL,
  node_name TEXT NOT NULL,
  egress_ip TEXT NOT NULL,
  region_code TEXT NOT NULL,
  latency_ms REAL NOT NULL CHECK (latency_ms >= 0),
  confirmed_at TEXT NOT NULL,
  PRIMARY KEY (task_id, source_id, list_version, node_key),
  FOREIGN KEY (task_id, source_id, list_version, node_key)
    REFERENCES probe_records(task_id, source_id, list_version, node_key) ON DELETE CASCADE
);

CREATE INDEX task_candidates_ranking
  ON task_candidates (task_id, region_code, latency_ms, node_key);

CREATE TABLE publish_batches (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (
    decision IN ('interrupted', 'all_unknown', 'published_new', 'all_rejected', 'pruned_and_carried')
  ),
  generated_at TEXT NOT NULL,
  published_at TEXT,
  stats_json TEXT NOT NULL,
  regions_json TEXT NOT NULL,
  carry_over_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE distribution_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  active_batch_id TEXT REFERENCES publish_batches(id),
  published_at TEXT,
  suspension_json TEXT,
  running_task_id TEXT,
  updated_at TEXT NOT NULL
);

INSERT INTO distribution_state (
  id, generation, active_batch_id, published_at, suspension_json, running_task_id, updated_at
) VALUES (
  1, 0, NULL, NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

CREATE TABLE admin_credentials (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE admin_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE template_versions (
  id TEXT PRIMARY KEY,
  client TEXT NOT NULL CHECK (client IN ('clash', 'qx')),
  filename TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length > 0),
  file_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE config_subscriptions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  client TEXT NOT NULL CHECK (client IN ('clash', 'qx')),
  template_version_id TEXT NOT NULL REFERENCES template_versions(id),
  replacements_json TEXT NOT NULL,
  region_limit INTEGER NOT NULL CHECK (region_limit > 0),
  short_id TEXT NOT NULL UNIQUE,
  request_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  deleted_reason TEXT,
  deleted_request_id TEXT
);

CREATE TABLE issued_links (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (
    kind IN (
      'quick_provider',
      'quick_server_remote',
      'config_provider',
      'config_subscription',
      'shadowrocket_node'
    )
  ),
  client TEXT NOT NULL CHECK (client IN ('clash', 'qx', 'shadowrocket')),
  token TEXT NOT NULL UNIQUE,
  short_id TEXT NOT NULL UNIQUE,
  region_limit INTEGER CHECK (region_limit IS NULL OR region_limit > 0),
  source_id TEXT,
  node_key TEXT,
  config_subscription_id TEXT REFERENCES config_subscriptions(id),
  request_id TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_reason TEXT
);

CREATE INDEX issued_links_config_subscription
  ON issued_links (config_subscription_id);
CREATE INDEX issued_links_source
  ON issued_links (source_id);
CREATE INDEX issued_links_kind
  ON issued_links (kind);

CREATE TABLE revoked_tokens (
  token TEXT PRIMARY KEY,
  issued_link_id TEXT NOT NULL,
  revoked_at TEXT NOT NULL
);

CREATE TABLE revocation_records (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('issued_link', 'config_subscription')),
  resource_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  request_id TEXT,
  UNIQUE (resource_type, resource_id)
);

CREATE TABLE home_preferences (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  region_limit INTEGER NOT NULL CHECK (region_limit > 0),
  updated_at TEXT NOT NULL
);

CREATE TABLE idempotency_records (
  request_id TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (request_id, method, path)
);
`;

const V2_SQL = `
ALTER TABLE admin_sessions
  ADD COLUMN remember INTEGER NOT NULL DEFAULT 0 CHECK (remember IN (0, 1));
`;

const V3_SQL = `
CREATE TABLE task_requests (
  id TEXT PRIMARY KEY,
  scope_json TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('scheduled_full', 'manual_full', 'manual_single')),
  requested_at TEXT NOT NULL,
  targets_json TEXT NOT NULL,
  task_id TEXT REFERENCES detection_tasks(id),
  merged_into_task_id TEXT REFERENCES detection_tasks(id),
  end_reason TEXT CHECK (end_reason IS NULL OR end_reason IN ('normal', 'timeout', 'cancelled', 'engine_exit')),
  updated_at TEXT NOT NULL
);

CREATE INDEX task_requests_task ON task_requests (task_id);
CREATE INDEX task_requests_active ON task_requests (task_id, end_reason, requested_at);
`;

const PUBLISH_CANDIDATE_OUTCOMES_V4_SQL = `
CREATE TABLE publish_candidate_outcomes (
  task_id TEXT NOT NULL REFERENCES detection_tasks(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  list_version INTEGER NOT NULL CHECK (list_version >= 1),
  node_key TEXT NOT NULL,
  node_name TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (
    outcome IN (
      'published', 'duplicate_egress', 'web_restricted', 'web_unknown',
      'protocol_incompatible', 'egress_unverifiable', 'egress_changed',
      'region_unknown', 'latency_failed', 'conversion_error', 'not_probed',
      'interrupted', 'carried_over', 'withdrawn'
    )
  ),
  egress_ip TEXT,
  region_code TEXT,
  latency_ms REAL,
  confirmed_at TEXT,
  origin TEXT CHECK (origin IS NULL OR origin IN ('current_round', 'carried_over')),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (task_id, source_id, list_version, node_key)
);

CREATE INDEX publish_candidate_outcomes_task
  ON publish_candidate_outcomes (task_id, outcome);
`;

const V4_SQL = `
CREATE TABLE source_eligible_records (
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  list_version INTEGER NOT NULL CHECK (list_version >= 1),
  node_key TEXT NOT NULL,
  node_name TEXT NOT NULL,
  egress_ip TEXT NOT NULL,
  region_code TEXT NOT NULL CHECK (length(region_code) = 2),
  latency_ms REAL NOT NULL CHECK (latency_ms >= 0),
  confirmed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (source_id, node_key)
);

CREATE INDEX source_eligible_records_region
  ON source_eligible_records (region_code, latency_ms, node_key);

CREATE TABLE task_publish_completions (
  task_id TEXT PRIMARY KEY REFERENCES detection_tasks(id) ON DELETE CASCADE,
  batch_id TEXT,
  decision TEXT CHECK (
    decision IS NULL OR decision IN (
      'interrupted', 'all_unknown', 'published_new', 'all_rejected', 'pruned_and_carried'
    )
  ),
  processed_at TEXT NOT NULL
);

${PUBLISH_CANDIDATE_OUTCOMES_V4_SQL}`;

const V5_SQL = `
CREATE TABLE recovery_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  isolated INTEGER NOT NULL DEFAULT 0 CHECK (isolated IN (0, 1)),
  isolated_at TEXT,
  isolated_reason TEXT,
  last_action TEXT CHECK (last_action IS NULL OR last_action IN ('reissued', 'restored')),
  last_action_at TEXT,
  last_summary_json TEXT,
  updated_at TEXT NOT NULL
);

INSERT INTO recovery_state (id, isolated, updated_at)
VALUES (1, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
`;

const V7_SQL = `
ALTER TABLE publish_candidate_outcomes RENAME TO publish_candidate_outcomes_v6;
DROP INDEX publish_candidate_outcomes_task;
${PUBLISH_CANDIDATE_OUTCOMES_V4_SQL.replace("'latency_failed',", "'latency_failed', 'latency_over_threshold',")}
INSERT INTO publish_candidate_outcomes
  SELECT task_id, source_id, list_version, node_key, node_name, outcome,
         egress_ip, region_code, latency_ms, confirmed_at, origin, recorded_at
  FROM publish_candidate_outcomes_v6;
DROP TABLE publish_candidate_outcomes_v6;
`;

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial-storage-schema', sql: V1_SQL },
  { version: 2, name: 'admin-session-remember', sql: V2_SQL },
  { version: 3, name: 'scheduling-task-requests', sql: V3_SQL },
  { version: 4, name: 'publishing-records', sql: V4_SQL },
  { version: 5, name: 'recovery-isolation', sql: V5_SQL },
  {
    version: 6,
    name: 'probe-diagnostics',
    sql: 'ALTER TABLE probe_records ADD COLUMN diagnostics_json TEXT;',
  },
  { version: 7, name: 'latency-prefilter-outcome', sql: V7_SQL },
];

function readUserVersion(raw: DatabaseSync): number {
  const row = raw.prepare('PRAGMA user_version').get() as Row | undefined;
  const value = row?.user_version;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * 建库与升级入口：按版本顺序应用尚未执行的迁移。
 * 每个迁移在独立事务中执行；数据库版本高于程序支持版本时拒绝启动。
 */
export function migrateDatabase(raw: DatabaseSync, now: string = new Date().toISOString()): MigrationResult {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);

  const appliedRows = raw.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all() as Row[];
  const appliedVersions = new Set<number>();
  let maxApplied = 0;
  for (const row of appliedRows) {
    const version = row.version;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      throw new StorageError('STORAGE_CORRUPT', '数据库迁移记录损坏');
    }
    appliedVersions.add(version);
    if (version > maxApplied) maxApplied = version;
  }

  const userVersion = readUserVersion(raw);
  const knownVersions = new Set(MIGRATIONS.map((migration) => migration.version));
  if (maxApplied > CURRENT_SCHEMA_VERSION || userVersion > CURRENT_SCHEMA_VERSION) {
    throw new StorageError(
      'SCHEMA_TOO_NEW',
      '数据库版本高于当前程序支持的版本，请使用更新的 ProxyHub 版本启动',
    );
  }
  for (const version of appliedVersions) {
    if (!knownVersions.has(version)) {
      throw new StorageError('STORAGE_CORRUPT', '数据库包含未知的迁移版本');
    }
  }

  const fromVersion = Math.max(maxApplied, userVersion);
  const appliedNames: string[] = [];

  for (const migration of MIGRATIONS) {
    if (appliedVersions.has(migration.version)) continue;
    if (migration.version <= fromVersion) {
      // 记录缺失但版本号已推进：视为数据库损坏，避免重复执行旧迁移。
      throw new StorageError('STORAGE_CORRUPT', '数据库迁移状态不一致');
    }
    try {
      raw.exec('BEGIN IMMEDIATE');
      raw.exec(migration.sql);
      raw
        .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, now);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
      raw.exec('COMMIT');
    } catch (error) {
      try {
        raw.exec('ROLLBACK');
      } catch {
        // 忽略回滚失败。
      }
      if (error instanceof StorageError) throw error;
      throw new StorageError('STORAGE_WRITE_FAILED', '数据库升级失败，已回滚', { cause: error });
    }
    appliedNames.push(`${migration.version}:${migration.name}`);
  }

  return {
    fromVersion,
    toVersion: CURRENT_SCHEMA_VERSION,
    applied: appliedNames,
  };
}
