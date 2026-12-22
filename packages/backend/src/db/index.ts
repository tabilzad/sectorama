import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { sql } from 'drizzle-orm';
import { config } from '../config.js';
import * as schema from './schema.js';

let _sqlite: Database.Database | null = null;
let _db: ReturnType<typeof drizzle<typeof schema>> | null = null;

export function getSqlite(): Database.Database {
  if (!_sqlite) {
    _sqlite = new Database(config.sqlite.path);
    _sqlite.pragma('journal_mode = WAL');
    _sqlite.pragma('foreign_keys = ON');
  }
  return _sqlite;
}

export function getDb() {
  if (!_db) {
    _db = drizzle(getSqlite(), { schema });
  }
  return _db;
}

export type Db = ReturnType<typeof getDb>;

/** Create tables if they don't exist (simple inline migration) */
export function initDb(): void {
  const sqlite = getSqlite();
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS drives (
      drive_id            INTEGER PRIMARY KEY AUTOINCREMENT,
      serial_number       TEXT    NOT NULL UNIQUE,
      device_path         TEXT    NOT NULL,
      vendor              TEXT    NOT NULL DEFAULT '',
      model               TEXT    NOT NULL DEFAULT '',
      firmware_revision   TEXT    NOT NULL DEFAULT '',
      capacity            INTEGER NOT NULL DEFAULT 0,
      type                TEXT    NOT NULL DEFAULT 'Unknown',
      rpm                 INTEGER,
      interface_type      TEXT,
      logical_sector_size INTEGER,
      physical_sector_size INTEGER,
      first_seen          TEXT    NOT NULL,
      last_seen           TEXT    NOT NULL,
      is_connected        INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS benchmark_runs (
      run_id        INTEGER PRIMARY KEY AUTOINCREMENT,
      drive_id      INTEGER NOT NULL REFERENCES drives(drive_id),
      started_at    TEXT    NOT NULL,
      completed_at  TEXT,
      status        TEXT    NOT NULL DEFAULT 'pending',
      trigger_type  TEXT    NOT NULL DEFAULT 'manual',
      num_points    INTEGER NOT NULL DEFAULT 11,
      error_message TEXT
    );

    CREATE TABLE IF NOT EXISTS benchmark_schedules (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      drive_id        INTEGER,
      cron_expression TEXT    NOT NULL,
      enabled         INTEGER NOT NULL DEFAULT 1,
      num_points      INTEGER NOT NULL DEFAULT 11,
      last_run        TEXT,
      next_run        TEXT,
      created_at      TEXT    NOT NULL,
      label           TEXT
    );

    CREATE TABLE IF NOT EXISTS smart_cache (
      drive_id              INTEGER PRIMARY KEY REFERENCES drives(drive_id),
      polled_at             TEXT    NOT NULL,
      temperature           REAL,
      power_on_hours        INTEGER,
      power_cycle_count     INTEGER,
      reallocated_sectors   INTEGER,
      pending_sectors       INTEGER,
      uncorrectable_errors  INTEGER,
      health_passed         INTEGER
    );

    CREATE TABLE IF NOT EXISTS notification_channels (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT    NOT NULL,
      type        TEXT    NOT NULL,
      config      TEXT    NOT NULL DEFAULT '{}',
      enabled     INTEGER NOT NULL DEFAULT 1,
      created_at  TEXT    NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notification_subscriptions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id  INTEGER NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
      alert_type  TEXT    NOT NULL,
      UNIQUE(channel_id, alert_type)
    );

    CREATE TABLE IF NOT EXISTS drive_alert_thresholds (
      drive_id                        INTEGER PRIMARY KEY REFERENCES drives(drive_id) ON DELETE CASCADE,
      temperature_threshold_celsius   INTEGER NOT NULL,
      temp_normal_celsius             INTEGER,
      temp_warm_celsius               INTEGER,
      temp_too_hot_celsius            INTEGER
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint   TEXT    NOT NULL UNIQUE,
      p256dh     TEXT    NOT NULL,
      auth       TEXT    NOT NULL,
      created_at TEXT    NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS drive_display_prefs (
      drive_id      INTEGER PRIMARY KEY REFERENCES drives(drive_id) ON DELETE CASCADE,
      custom_label  TEXT,
      display_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS alert_events (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      type           TEXT    NOT NULL,
      drive_id       INTEGER REFERENCES drives(drive_id) ON DELETE SET NULL,
      drive_serial   TEXT    NOT NULL,
      drive_model    TEXT    NOT NULL,
      message        TEXT    NOT NULL,
      value          REAL,
      threshold      REAL,
      attribute      TEXT,
      previous_value REAL,
      created_at     TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_alert_events_created ON alert_events(created_at);

    CREATE TABLE IF NOT EXISTS alert_deliveries (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      alert_id        INTEGER NOT NULL REFERENCES alert_events(id) ON DELETE CASCADE,
      channel_id      INTEGER NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
      status          TEXT    NOT NULL DEFAULT 'pending',
      attempts        INTEGER NOT NULL DEFAULT 0,
      last_error      TEXT,
      next_attempt_at TEXT,
      sent_at         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_alert_deliveries_due ON alert_deliveries(status, next_attempt_at);

    -- SMART history (see services/smartHistory.ts). ts is Unix time in milliseconds.
    -- One row per scheduled poll per drive:
    CREATE TABLE IF NOT EXISTS smart_reading_history (
      drive_id             INTEGER NOT NULL REFERENCES drives(drive_id) ON DELETE CASCADE,
      ts                   INTEGER NOT NULL,
      temperature          REAL,
      power_on_hours       INTEGER,
      power_cycle_count    INTEGER,
      reallocated_sectors  INTEGER,
      pending_sectors      INTEGER,
      uncorrectable_errors INTEGER,
      health_passed        INTEGER,
      PRIMARY KEY (drive_id, ts)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS smart_attr_names (
      attr_key INTEGER PRIMARY KEY,
      attr_id  INTEGER NOT NULL,
      name     TEXT    NOT NULL,
      UNIQUE (attr_id, name)
    );

    -- One row per change of an attribute; a NULL value marks the poll at which
    -- the drive stopped reporting it:
    CREATE TABLE IF NOT EXISTS smart_attr_history (
      drive_id  INTEGER NOT NULL REFERENCES drives(drive_id) ON DELETE CASCADE,
      attr_key  INTEGER NOT NULL REFERENCES smart_attr_names(attr_key),
      ts        INTEGER NOT NULL,
      value     INTEGER,
      worst     INTEGER,
      threshold INTEGER,
      raw_value INTEGER,
      failing   INTEGER,
      PRIMARY KEY (drive_id, attr_key, ts)
    ) WITHOUT ROWID;

    -- Benchmark results (see services/benchmarkResults.ts). Deleting a run
    -- deletes its results with it.
    -- Position curve, one row per sample in disk order:
    CREATE TABLE IF NOT EXISTS benchmark_points (
      run_id    INTEGER NOT NULL REFERENCES benchmark_runs(run_id) ON DELETE CASCADE,
      idx       INTEGER NOT NULL,
      position  INTEGER NOT NULL,
      speed_bps REAL    NOT NULL,
      PRIMARY KEY (run_id, idx)
    ) WITHOUT ROWID;

    -- fio profile results, one row per profile:
    CREATE TABLE IF NOT EXISTS benchmark_profile_results (
      run_id      INTEGER NOT NULL REFERENCES benchmark_runs(run_id) ON DELETE CASCADE,
      profile     TEXT    NOT NULL,
      bw_bps      REAL    NOT NULL,
      iops        REAL    NOT NULL,
      lat_mean_ns REAL    NOT NULL,
      lat_p50_ns  REAL    NOT NULL,
      lat_p95_ns  REAL    NOT NULL,
      lat_p99_ns  REAL    NOT NULL,
      lat_p999_ns REAL    NOT NULL,
      PRIMARY KEY (run_id, profile)
    ) WITHOUT ROWID;
  `);

  // Additive migration: add zone columns to pre-existing databases.
  // SQLite does not support ALTER TABLE … ADD COLUMN IF NOT EXISTS, so we
  // attempt each ALTER and swallow the error when the column already exists.
  for (const col of [
    'ALTER TABLE drive_alert_thresholds ADD COLUMN temp_normal_celsius INTEGER',
    'ALTER TABLE drive_alert_thresholds ADD COLUMN temp_warm_celsius INTEGER',
    'ALTER TABLE drive_alert_thresholds ADD COLUMN temp_too_hot_celsius INTEGER',
    'ALTER TABLE benchmark_schedules ADD COLUMN label TEXT',
    'ALTER TABLE smart_cache ADD COLUMN attributes_json TEXT',
    // 1 once a run's results live in the benchmark result tables. Runs recorded
    // before those tables existed stay 0 until their results are imported.
    'ALTER TABLE benchmark_runs ADD COLUMN results_stored INTEGER NOT NULL DEFAULT 0',
    // When (Unix ms) InfluxDB first had nothing for an unimported run; see
    // services/benchmarkResults.ts for how long such a run is still asked for.
    'ALTER TABLE benchmark_runs ADD COLUMN legacy_empty_since INTEGER',
  ]) {
    try { sqlite.exec(col); } catch { /* column already exists — safe to ignore */ }
  }
}

/** Verify DB is readable */
export function testConnection(): void {
  const db = getDb();
  db.run(sql`SELECT 1`);
}
