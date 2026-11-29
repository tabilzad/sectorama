import type Database from 'better-sqlite3';
import type { SmartReading } from '@sectorama/shared';
import { getSqlite } from '../db/index.js';
import { resolveTimeBound } from '../utils/timeBound.js';

/**
 * SMART history, stored in SQLite.
 *
 * `smart_reading_history` holds one row per scheduled poll per drive: the poll
 * timeline, plus the handful of values every drive type reports.
 *
 * `smart_attr_history` holds the per-attribute values, but only when they
 * change. Most SMART attributes stay constant for months, so a row per poll
 * would spend nearly all of its space on repeats. Readers rebuild the full
 * series by carrying each value forward along the poll timeline, so a query
 * returns one point per poll exactly as if every poll had been stored, and a
 * poll that was skipped (drive in standby) is still a gap.
 *
 * A row whose value is NULL marks the poll at which the drive stopped
 * reporting an attribute, so a value that disappeared is not carried forward
 * forever.
 *
 * The latest state of each series is always derived from the history rows
 * themselves; there is no separate "current value" table that could drift.
 */

export interface SmartHistoryPoint {
  timestamp: string;
  attrId:    number;
  name:      string;
  value:     number;
  rawValue:  number;
  /**
   * Only on points that summarise a time window (long ranges): the highest
   * value in the window, while `value` is its average and `rawValue` its
   * highest raw value.
   */
  peak?:     number;
}

const DAY_MS = 86_400_000;

/**
 * Values stored on `smart_reading_history` for every drive type (SATA and
 * NVMe alike), keyed by the attribute name the API uses for them. Everything
 * else lives in `smart_attr_history`. The column names are fixed here and are
 * never taken from a request.
 */
export const READING_COLUMNS: ReadonlyMap<string, string> = new Map<string, string>([
  ['temperature',       'temperature'],
  ['Power_On_Hours',    'power_on_hours'],
  ['Power_Cycle_Count', 'power_cycle_count'],
]);

interface AttrRow {
  ts:        number;
  value:     number | null;
  worst:     number | null;
  threshold: number | null;
  raw_value: number | null;
  failing:   number | null;
}

// ─── Prepared statements ──────────────────────────────────────────────────────

function prepare(db: Database.Database) {
  return {
    db,
    insertReading: db.prepare(
      'INSERT OR REPLACE INTO smart_reading_history ' +
      '(drive_id, ts, temperature, power_on_hours, power_cycle_count, reallocated_sectors, pending_sectors, uncorrectable_errors, health_passed) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    insertAttr: db.prepare(
      'INSERT OR REPLACE INTO smart_attr_history (drive_id, attr_key, ts, value, worst, threshold, raw_value, failing) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    findAttrKey:   db.prepare<[number, string], { attr_key: number }>(
      'SELECT attr_key FROM smart_attr_names WHERE attr_id = ? AND name = ?',
    ),
    insertAttrKey: db.prepare('INSERT INTO smart_attr_names (attr_id, name) VALUES (?, ?)'),
    keysByName:    db.prepare<[string], { attr_key: number; attr_id: number }>(
      'SELECT attr_key, attr_id FROM smart_attr_names WHERE name = ? ORDER BY attr_id',
    ),
    // The three statements below each resolve to a single index seek on the
    // (drive_id, attr_key, ts) primary key.
    nextSeries: db.prepare<[number, number], { attr_key: number | null }>(
      'SELECT min(attr_key) AS attr_key FROM smart_attr_history WHERE drive_id = ? AND attr_key > ?',
    ),
    latestAttr: db.prepare<[number, number], AttrRow>(
      'SELECT ts, value, worst, threshold, raw_value, failing FROM smart_attr_history ' +
      'WHERE drive_id = ? AND attr_key = ? ORDER BY ts DESC LIMIT 1',
    ),
    attrBefore: db.prepare<[number, number, number], AttrRow>(
      'SELECT ts, value, worst, threshold, raw_value, failing FROM smart_attr_history ' +
      'WHERE drive_id = ? AND attr_key = ? AND ts < ? ORDER BY ts DESC LIMIT 1',
    ),
    attrRange: db.prepare<[number, number, number, number], AttrRow>(
      'SELECT ts, value, worst, threshold, raw_value, failing FROM smart_attr_history ' +
      'WHERE drive_id = ? AND attr_key = ? AND ts >= ? AND ts < ? ORDER BY ts',
    ),
    pollTimes: db.prepare<[number, number, number], number>(
      'SELECT ts FROM smart_reading_history WHERE drive_id = ? AND ts >= ? AND ts < ? ORDER BY ts',
    ).pluck(),
    driveIds: db.prepare<[], number>('SELECT drive_id FROM drives ORDER BY drive_id').pluck(),
    deleteReadingsBefore: db.prepare('DELETE FROM smart_reading_history WHERE drive_id = ? AND ts < ?'),
    newestAttrAtOrBefore: db.prepare<[number, number, number], { ts: number; value: number | null }>(
      'SELECT ts, value FROM smart_attr_history WHERE drive_id = ? AND attr_key = ? AND ts <= ? ORDER BY ts DESC LIMIT 1',
    ),
    deleteAttrBefore: db.prepare('DELETE FROM smart_attr_history WHERE drive_id = ? AND attr_key = ? AND ts < ?'),
    deleteAttrAt:     db.prepare('DELETE FROM smart_attr_history WHERE drive_id = ? AND attr_key = ? AND ts = ?'),
    earliestReading:  db.prepare<[number], { ts: number }>(
      'SELECT ts FROM smart_reading_history WHERE drive_id = ? ORDER BY ts LIMIT 1',
    ),
    // Oldest row of one attribute series that holds a value (not an end marker).
    earliestAttr:     db.prepare<[number, number], { ts: number }>(
      'SELECT ts FROM smart_attr_history WHERE drive_id = ? AND attr_key = ? AND value IS NOT NULL ORDER BY ts LIMIT 1',
    ),
  };
}

type Statements = ReturnType<typeof prepare>;

let cached: Statements | null = null;
let attrKeyCache = new Map<string, number>();

function statements(): Statements {
  const db = getSqlite();
  if (!cached || cached.db !== db) {
    cached       = prepare(db);
    attrKeyCache = new Map();
  }
  return cached;
}

/** Stable small integer for an (attribute id, name) pair. ATA and NVMe reuse the same ids for different attributes, so the id alone is not a key. */
function attrKeyFor(s: Statements, attrId: number, name: string): number {
  const cacheKey = `${attrId}\u0000${name}`;
  const known    = attrKeyCache.get(cacheKey);
  if (known !== undefined) return known;

  const key = s.findAttrKey.get(attrId, name)?.attr_key
    ?? Number(s.insertAttrKey.run(attrId, name).lastInsertRowid);
  attrKeyCache.set(cacheKey, key);
  return key;
}

/** Every attribute series the drive has, with its newest row. A handful of index seeks per series. */
function latestStates(s: Statements, driveId: number): Map<number, AttrRow> {
  const states = new Map<number, AttrRow>();
  let key = -1;
  for (;;) {
    const next = s.nextSeries.get(driveId, key)?.attr_key ?? null;
    if (next === null) break;
    key = next;
    const row = s.latestAttr.get(driveId, key);
    if (row) states.set(key, row);
  }
  return states;
}

const flag = (value: boolean | null | undefined): number | null =>
  value === null || value === undefined ? null : value ? 1 : 0;

// ─── Write ────────────────────────────────────────────────────────────────────

/**
 * Store one scheduled poll: always a reading row, plus a row for each
 * attribute that differs from its last stored state. Runs in one transaction,
 * so a poll is never half recorded.
 */
export function recordSmartReading(driveId: number, reading: SmartReading): void {
  const ts = Date.parse(reading.timestamp);
  if (Number.isNaN(ts)) throw new Error(`Invalid SMART reading timestamp: ${JSON.stringify(reading.timestamp)}`);

  const s = statements();
  try {
    writeReading(s, driveId, ts, reading);
  } catch (err) {
    // Keys created inside the rolled-back transaction were cached but no longer
    // exist; using them would fail every later write, or label another series.
    attrKeyCache = new Map();
    throw err;
  }
}

function writeReading(s: Statements, driveId: number, ts: number, reading: SmartReading): void {
  s.db.transaction(() => {
    s.insertReading.run(
      driveId, ts,
      reading.temperature         ?? null,
      reading.powerOnHours        ?? null,
      reading.powerCycleCount     ?? null,
      reading.reallocatedSectors  ?? null,
      reading.pendingSectors      ?? null,
      reading.uncorrectableErrors ?? null,
      flag(reading.healthPassed),
    );

    const previous = latestStates(s, driveId);
    const reported = new Set<number>();

    for (const attr of reading.attributes) {
      if (typeof attr.value !== 'number') continue;   // no value: treated as not reported
      const key = attrKeyFor(s, attr.attrId, attr.name);
      if (reported.has(key)) continue;                // listed twice in one reading: first wins
      reported.add(key);

      const worst     = attr.worst     ?? null;
      const threshold = attr.threshold ?? null;
      const rawValue  = attr.rawValue  ?? null;
      const failing   = attr.failing ? 1 : 0;

      const last      = previous.get(key);
      const unchanged = last !== undefined
        && last.value     === attr.value
        && last.worst     === worst
        && last.threshold === threshold
        && last.raw_value === rawValue
        && last.failing   === failing;
      if (unchanged) continue;

      s.insertAttr.run(driveId, key, ts, attr.value, worst, threshold, rawValue, failing);
    }

    // Attributes the drive reported before but not in this poll end here.
    for (const [key, last] of previous) {
      if (!reported.has(key) && last.value !== null) {
        s.insertAttr.run(driveId, key, ts, null, null, null, null, null);
      }
    }
  })();
}

// ─── Read ─────────────────────────────────────────────────────────────────────

/**
 * History of one attribute for one drive between two time bounds (start
 * inclusive, stop exclusive), one point per poll, oldest first. With no
 * attribute name the temperature is returned.
 */
export function getSmartHistory(
  driveId:  number,
  attrName: string | null,
  from:     string,
  to:       string,
): SmartHistoryPoint[] {
  const now = Date.now();
  return getSmartHistoryBetween(driveId, attrName, resolveTimeBound(from, now), resolveTimeBound(to, now));
}

/** Time of the oldest SMART reading stored for a drive (Unix ms), or null when there is none. */
export function earliestSmartReading(driveId: number): number | null {
  return statements().earliestReading.get(driveId)?.ts ?? null;
}

/**
 * Time of the oldest stored value of one attribute for a drive (Unix ms), or
 * null when SQLite holds none, e.g. the drive does not report it.
 */
export function earliestSmartValue(driveId: number, attrName: string): number | null {
  const s      = statements();
  const column = READING_COLUMNS.get(attrName);
  if (column !== undefined) {
    // The column name comes from the fixed map above, never from a request.
    return s.db
      .prepare<[number], { ts: number }>(
        `SELECT ts FROM smart_reading_history WHERE drive_id = ? AND ${column} IS NOT NULL ORDER BY ts LIMIT 1`,
      )
      .get(driveId)?.ts ?? null;
  }
  let first: number | null = null;
  for (const { attr_key: key } of s.keysByName.all(attrName)) {
    const ts = s.earliestAttr.get(driveId, key)?.ts;
    if (ts !== undefined && (first === null || ts < first)) first = ts;
  }
  if (first === null) return null;
  // Pruning keeps the attribute row in effect at the cutoff, which can be older
  // than every poll still stored. The value is first shown at the first poll.
  const firstPoll = earliestSmartReading(driveId);
  return firstPoll === null ? null : Math.max(first, firstPoll);
}

/** getSmartHistory between two instants in Unix ms (start inclusive, stop exclusive). */
export function getSmartHistoryBetween(
  driveId:  number,
  attrName: string | null,
  start:    number,
  stop:     number,
): SmartHistoryPoint[] {
  if (!(start < stop)) return [];

  const s    = statements();
  const name = attrName ?? 'temperature';

  const column = READING_COLUMNS.get(name);
  if (column !== undefined) {
    const rows = s.db
      .prepare<[number, number, number], { ts: number; v: number }>(
        `SELECT ts, ${column} AS v FROM smart_reading_history ` +
        `WHERE drive_id = ? AND ts >= ? AND ts < ? AND ${column} IS NOT NULL ORDER BY ts`,
      )
      .all(driveId, start, stop);
    return rows.map(r => ({ timestamp: new Date(r.ts).toISOString(), attrId: 0, name, value: r.v, rawValue: r.v }));
  }

  // Several attribute ids can share one name (smartctl labels every attribute
  // it does not know "Unknown_Attribute"); each id is its own series.
  const series = s.keysByName.all(name);
  if (series.length === 0) return [];

  const pollTimes = s.pollTimes.all(driveId, start, stop);
  const points: SmartHistoryPoint[] = [];

  for (const { attr_key: key, attr_id: attrId } of series) {
    const changes = s.attrRange.all(driveId, key, start, stop);
    let state     = s.attrBefore.get(driveId, key, start) ?? null;   // value in effect when the range begins
    if (state === null && changes.length === 0) continue;

    let next = 0;
    for (const t of pollTimes) {
      while (next < changes.length && changes[next]!.ts <= t) state = changes[next++]!;
      if (state !== null && state.value !== null) {
        points.push({
          timestamp: new Date(t).toISOString(),
          attrId,
          name,
          value:    state.value,
          rawValue: state.raw_value ?? 0,
        });
      }
    }
  }
  return points;
}

// ─── Retention ────────────────────────────────────────────────────────────────

export interface PruneResult {
  readings:   number;
  attributes: number;
}

/** Remove one drive's history older than `cutoff` (Unix ms). */
function pruneDrive(s: Statements, driveId: number, cutoff: number): PruneResult {
  let readings = 0, attributes = 0;
  s.db.transaction(() => {
    readings = s.deleteReadingsBefore.run(driveId, cutoff).changes;

    let key = -1;
    for (;;) {
      const nextKey = s.nextSeries.get(driveId, key)?.attr_key ?? null;
      if (nextKey === null) break;
      key = nextKey;

      // The newest row at or before the cutoff still describes the attribute
      // at the start of the retained window, so it stays; everything older goes.
      const keep = s.newestAttrAtOrBefore.get(driveId, key, cutoff);
      if (!keep) continue;
      attributes += s.deleteAttrBefore.run(driveId, key, keep.ts).changes;
      // Unless that row only says the attribute had ended: nothing to carry forward.
      if (keep.value === null) attributes += s.deleteAttrAt.run(driveId, key, keep.ts).changes;
    }
  })();
  return { readings, attributes };
}

/**
 * Delete SMART history older than `retentionDays`; 0 keeps everything. Works
 * drive by drive and yields to the event loop in between, so a large first
 * clean-up cannot stall the server.
 */
export async function pruneSmartHistory(retentionDays: number, now: number = Date.now()): Promise<PruneResult> {
  const total: PruneResult = { readings: 0, attributes: 0 };
  if (!(retentionDays > 0)) return total;

  const cutoff = now - retentionDays * DAY_MS;
  const s      = statements();
  for (const driveId of s.driveIds.all()) {
    const removed = pruneDrive(s, driveId, cutoff);
    total.readings   += removed.readings;
    total.attributes += removed.attributes;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return total;
}
