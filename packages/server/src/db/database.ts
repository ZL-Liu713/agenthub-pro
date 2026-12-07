import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type { PlatformSettings } from '@agenthub/shared';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

export const DEFAULT_DATA_DIR = path.join(os.homedir(), '.agenthub-pro');
export const DEFAULT_DB_PATH = path.join(DEFAULT_DATA_DIR, 'agenthub.db');

export const DEFAULT_SETTINGS: PlatformSettings = {
  killSwitch: false,
  watchdogIntervalSec: 60,
  slaCheckIntervalSec: 300,
  stalledSessionThresholdMin: 15,
  defaultSlaTimeoutMin: 60,
  maxL1RetriesPerHour: 3,
  dndEnabled: true,
  dndStartHour: 23,
  dndEndHour: 8,
  p0BypassDnd: false,
  cooldownMinP0: 120,
  cooldownMinP1: 240,
  cooldownMinP2: 1440,
  notifyMacOs: true,
  notifyBotmuxFeishu: true,
  notifyOnSessionComplete: true,
  notifyOnWaitingInput: true,
  notifyOnDaemonDown: true,
  notifyOnTokenSpike: true,
  tokenSpikeThreshold10m: 8_000_000,
  dailyDigestEnabled: true,
  dailyDigestHour: 20,
  dailyDigestMinute: 30,
  botmuxBotName: '',
  feishuReceiveId: '',
  feishuReceiveIdType: 'email',
  radarScheduleCron: '0 21 * * 0',
  radarTopics: [
    'Multimodal VLM Safety & Guardrails',
    'AgenticRL & Multi-Agent Orchestration',
    'Efficient Reasoning & Test-Time Compute',
    'GitHub MCP / CLI / Agent Skills Tools',
  ],
  dailyLlmBudgetCalls: 20,
};

export interface AppDatabase {
  db: DatabaseSyncType;
  dbPath: string;
  close: () => void;
  getSettings: () => PlatformSettings;
  updateSettings: (patch: Partial<PlatformSettings>) => PlatformSettings;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runtimes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  health TEXT NOT NULL,
  pid INTEGER,
  pids_json TEXT NOT NULL DEFAULT '[]',
  uptime_sec INTEGER,
  cpu_percent REAL,
  memory_mb REAL,
  active_sessions INTEGER NOT NULL DEFAULT 0,
  recent_errors_1h INTEGER NOT NULL DEFAULT 0,
  default_model TEXT,
  version TEXT,
  last_heartbeat_at TEXT,
  summary TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  checked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  runtime TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  preview TEXT NOT NULL DEFAULT '',
  workspace_path TEXT,
  status TEXT NOT NULL,
  model TEXT,
  git_branch TEXT,
  step_count INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  last_activity_at TEXT NOT NULL,
  last_user_input_at TEXT,
  linked_task_id TEXT,
  source_meta_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_runtime ON sessions(runtime);
CREATE INDEX IF NOT EXISTS idx_sessions_activity ON sessions(last_activity_at DESC);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'P1',
  status TEXT NOT NULL DEFAULT 'Backlog',
  category TEXT NOT NULL DEFAULT '工作开发',
  source TEXT NOT NULL DEFAULT 'manual',
  source_key TEXT UNIQUE,
  owner_agent TEXT,
  linked_session_id TEXT,
  workspace_path TEXT,
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  sla_timeout_min INTEGER NOT NULL DEFAULT 60,
  deadline_at TEXT,
  remind_enabled INTEGER NOT NULL DEFAULT 0,
  remind_at TEXT,
  remind_interval_min INTEGER NOT NULL DEFAULT 0,
  auto_heal_level TEXT NOT NULL DEFAULT 'L1',
  escalation_policy TEXT NOT NULL DEFAULT 'auto',
  external_links_json TEXT NOT NULL DEFAULT '[]',
  colleague_draft TEXT,
  last_progress_at TEXT NOT NULL,
  last_checked_at TEXT,
  last_escalated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_priority ON tasks(priority);

CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  message TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS skills_inventory (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,
  plugin_name TEXT,
  file_path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  modified_at TEXT NOT NULL,
  usage_count_30d INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  has_conflict INTEGER NOT NULL DEFAULT 0,
  conflict_count INTEGER NOT NULL DEFAULT 0,
  scanned_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skills_name ON skills_inventory(name);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  command TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'configured',
  scanned_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS heal_actions (
  id TEXT PRIMARY KEY,
  incident_type TEXT NOT NULL,
  level TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_name TEXT NOT NULL,
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  action_kind TEXT NOT NULL,
  proposed_command TEXT,
  status TEXT NOT NULL,
  result_message TEXT,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_heal_actions_created ON heal_actions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_heal_actions_target ON heal_actions(target_id, created_at DESC);

CREATE TABLE IF NOT EXISTS notification_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedup_key TEXT NOT NULL,
  channel TEXT NOT NULL,
  priority TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  error_message TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notification_dedup ON notification_log(dedup_key, created_at DESC);

CREATE TABLE IF NOT EXISTS radar_reports (
  id TEXT PRIMARY KEY,
  week_key TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  source_status_json TEXT NOT NULL DEFAULT '{}',
  item_count INTEGER NOT NULL DEFAULT 0,
  pushed_to_feishu_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_radar_reports_gen ON radar_reports(generated_at DESC);

CREATE TABLE IF NOT EXISTS radar_items (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL,
  category TEXT NOT NULL,
  external_key TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  why_relevant TEXT NOT NULL DEFAULT '',
  pain_point_solved TEXT,
  adoption_cost TEXT NOT NULL DEFAULT 'medium',
  score REAL NOT NULL DEFAULT 0,
  metrics_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'new',
  converted_task_id TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (report_id) REFERENCES radar_reports(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_radar_items_report ON radar_items(report_id, score DESC);

CREATE TABLE IF NOT EXISTS radar_blacklist (
  external_key TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT 'ignored',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  task_title TEXT NOT NULL,
  runtime TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  permission_mode TEXT NOT NULL DEFAULT 'read-only',
  prompt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  pid INTEGER,
  exit_code INTEGER,
  output_summary TEXT NOT NULL DEFAULT '',
  log_tail TEXT NOT NULL DEFAULT '',
  notify_on_complete INTEGER NOT NULL DEFAULT 1,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_runs_created ON task_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS inbox_acks (
  item_key TEXT PRIMARY KEY,
  action TEXT NOT NULL DEFAULT 'ack',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS state_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS history_session_days (
  date TEXT NOT NULL,
  host_id TEXT NOT NULL,
  host_label TEXT NOT NULL,
  runtime TEXT NOT NULL,
  session_id TEXT NOT NULL,
  title TEXT NOT NULL,
  workspace_path TEXT,
  model TEXT,
  is_new INTEGER NOT NULL DEFAULT 0,
  is_final_day INTEGER NOT NULL DEFAULT 0,
  turns_completed INTEGER NOT NULL DEFAULT 0,
  turns_failed INTEGER NOT NULL DEFAULT 0,
  tokens_total INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  sample_prompt TEXT,
  last_conclusion TEXT,
  last_activity_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (date, host_id, runtime, session_id)
);
CREATE INDEX IF NOT EXISTS idx_hsd_date ON history_session_days(date DESC);
CREATE INDEX IF NOT EXISTS idx_hsd_host_date ON history_session_days(host_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_hsd_runtime_date ON history_session_days(runtime, date DESC);

CREATE TABLE IF NOT EXISTS history_hourly_turns (
  date TEXT NOT NULL,
  host_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  hour INTEGER NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, host_id, runtime, hour)
);
CREATE INDEX IF NOT EXISTS idx_hht_date ON history_hourly_turns(date DESC);

CREATE TABLE IF NOT EXISTS history_git_commits (
  date TEXT NOT NULL,
  host_id TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  commit_hash TEXT NOT NULL,
  subject TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  author TEXT,
  PRIMARY KEY (date, host_id, repo_name, commit_hash)
);
CREATE INDEX IF NOT EXISTS idx_hgc_date ON history_git_commits(date DESC, host_id);
`;

export function createDatabase(dbPath: string = DEFAULT_DB_PATH): AppDatabase {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA_SQL);

  // Additive migrations for existing databases
  const taskCols = (
    db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!taskCols.includes('remind_enabled')) {
    db.exec('ALTER TABLE tasks ADD COLUMN remind_enabled INTEGER NOT NULL DEFAULT 0;');
  }
  if (!taskCols.includes('remind_at')) {
    db.exec('ALTER TABLE tasks ADD COLUMN remind_at TEXT;');
  }
  if (!taskCols.includes('remind_interval_min')) {
    db.exec('ALTER TABLE tasks ADD COLUMN remind_interval_min INTEGER NOT NULL DEFAULT 0;');
  }

  const getSettings = (): PlatformSettings => {
    const row = db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('platform') as { value_json: string } | undefined;
    if (!row) {
      return { ...DEFAULT_SETTINGS };
    }
    try {
      const parsed = JSON.parse(row.value_json) as Partial<PlatformSettings>;
      return { ...DEFAULT_SETTINGS, ...parsed };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  };

  const updateSettings = (patch: Partial<PlatformSettings>): PlatformSettings => {
    const current = getSettings();
    const merged: PlatformSettings = { ...current, ...patch };
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO settings (key, value_json, updated_at)
       VALUES ('platform', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    ).run(JSON.stringify(merged), now);
    return merged;
  };

  // Seed default settings row if absent
  const existing = db.prepare('SELECT 1 FROM settings WHERE key = ?').get('platform');
  if (!existing) {
    updateSettings(DEFAULT_SETTINGS);
  }

  return {
    db,
    dbPath,
    close: () => db.close(),
    getSettings,
    updateSettings,
  };
}

export function openReadOnlySqlite(filePath: string): DatabaseSyncType | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const ro = new DatabaseSync(filePath, { readOnly: true });
    ro.exec('PRAGMA busy_timeout = 2000;');
    return ro;
  } catch {
    return null;
  }
}
