import { influxEnabled } from '../db/influx.js';
import { resolveTimeBound } from '../utils/timeBound.js';
import { earliestSmartReading, earliestSmartValue, getSmartHistoryBetween, type SmartHistoryPoint } from './smartHistory.js';
import { influxSmartHistory, type InfluxSmartHistory } from './smartHistoryInflux.js';

/**
 * Where a SMART history chart reads from.
 *
 * Short ranges (up to LOCAL_RANGE_MAX_MS) come from SQLite at full detail: one
 * point per poll, exact values, standby gaps where they happened. Whatever part
 * of such a range is older than the drive's first SQLite reading (an install
 * upgraded from before SQLite held SMART history) is filled in from InfluxDB,
 * so charts do not go blank after an upgrade.
 *
 * Longer ranges come from InfluxDB, which averages each time window itself, so
 * a chart gets about POINT_BUDGET points whatever the range: a year of
 * five-minute polls is ~105,000 readings per drive, far more than a browser can
 * draw. Each point carries its window's average as `value` and its highest
 * value as `peak`, so a short spike is not averaged away.
 *
 * Neither store being down empties a chart that the other can draw: a long
 * range falls back to the SQLite readings it covers, summarised the same way,
 * and a short range shows the SQLite part without the InfluxDB fill-in.
 *
 * While the InfluxDB export is off, every range is read from SQLite this way,
 * without asking InfluxDB and without logging anything about it.
 */

const DAY_MS = 86_400_000;

/** Longest range served at full detail from SQLite. Above the 7-day view, with margin. */
export const LOCAL_RANGE_MAX_MS = 8 * DAY_MS;

/** Points a long-range chart is summarised into. */
export const POINT_BUDGET = 500;

/** Windows are never shorter than a minute, the shortest poll interval. */
const MIN_WINDOW_MS = 60_000;

export interface ReadDeps {
  /** InfluxDB's copy of the history, or null while the export is off. */
  influx: InfluxSmartHistory | null;
  now:    () => number;
}

function defaultDeps(): ReadDeps {
  return { influx: influxEnabled() ? influxSmartHistory : null, now: Date.now };
}

export interface DriveRef {
  driveId:      number;
  serialNumber: string;
}

/**
 * SMART history of one attribute of one drive between two time bounds (the
 * syntax of utils/timeBound.ts), oldest first. With no attribute name the
 * temperature is returned.
 */
export async function readSmartHistory(
  drive:    DriveRef,
  attrName: string | null,
  from:     string,
  to:       string,
  deps:     ReadDeps = defaultDeps(),
): Promise<SmartHistoryPoint[]> {
  const now   = deps.now();
  const start = resolveTimeBound(from, now);
  const stop  = Math.min(resolveTimeBound(to, now), now);
  if (!(start < stop)) return [];
  const name  = attrName ?? 'temperature';

  return stop - start <= LOCAL_RANGE_MAX_MS
    ? readShort(drive, name, start, stop, deps)
    : readLong(drive, name, start, stop, deps);
}

async function readShort(drive: DriveRef, name: string, start: number, stop: number, deps: ReadDeps) {
  const local    = getSmartHistoryBetween(drive.driveId, name, start, stop);
  const earliest = earliestSmartReading(drive.driveId);
  if (deps.influx === null || (earliest !== null && earliest <= start)) return local;

  // Part of the range predates SQLite's history for this drive.
  const gapStop = Math.min(earliest ?? stop, stop);
  try {
    const older = await deps.influx.raw(drive.serialNumber, name, start, gapStop);
    return [...older, ...local];
  } catch (err) {
    console.warn(`[smartHistory] InfluxDB unavailable, showing SQLite history only: ${errorText(err)}`);
    return local;
  }
}

async function readLong(drive: DriveRef, name: string, start: number, stop: number, deps: ReadDeps) {
  if (deps.influx === null) return summarise(getSmartHistoryBetween(drive.driveId, name, start, stop), start, stop);
  try {
    // Size the windows to the data that exists, so "All" or "1 year" on a
    // drive with two months of history is still ~POINT_BUDGET points.
    const first = await deps.influx.earliest(drive.serialNumber, name, start, stop);
    if (first === null) return summarise(getSmartHistoryBetween(drive.driveId, name, start, stop), start, stop);
    const from = Math.max(start, first);
    return await deps.influx.windows(drive.serialNumber, name, from, stop, windowFor(from, stop));
  } catch (err) {
    console.warn(`[smartHistory] InfluxDB unavailable, showing SQLite history only: ${errorText(err)}`);
    return summarise(getSmartHistoryBetween(drive.driveId, name, start, stop), start, stop);
  }
}

/** How far back the oldest-reading lookup searches InfluxDB. */
const FIRST_READING_LOOKBACK_MS = 3650 * DAY_MS;

/**
 * Time of the oldest reading of one attribute for a drive in either store
 * (Unix ms), or null when neither has any. Lets an empty chart say whether the
 * drive has no history at all or only none in the range shown. While InfluxDB
 * is down or the export is off, only SQLite is consulted.
 */
export async function firstSmartReading(
  drive:    DriveRef,
  attrName: string | null,
  deps:     ReadDeps = defaultDeps(),
): Promise<number | null> {
  const name  = attrName ?? 'temperature';
  const local = earliestSmartValue(drive.driveId, name);
  if (deps.influx === null) return local;
  const now   = deps.now();
  try {
    const remote = await deps.influx.earliest(drive.serialNumber, name, now - FIRST_READING_LOOKBACK_MS, now);
    if (remote === null) return local;
    return local === null ? remote : Math.min(local, remote);
  } catch (err) {
    console.warn(`[smartHistory] InfluxDB unavailable, oldest reading taken from SQLite only: ${errorText(err)}`);
    return local;
  }
}

/**
 * Window length that splits [start, stop) into at most POINT_BUDGET windows,
 * in whole seconds. InfluxDB aligns windows to fixed boundaries rather than to
 * the range start, so the range can touch one window more than it spans;
 * sizing for one fewer keeps the total within the budget.
 */
export function windowFor(start: number, stop: number): number {
  const raw = Math.ceil((stop - start) / (POINT_BUDGET - 1));
  return Math.max(MIN_WINDOW_MS, Math.ceil(raw / 1000) * 1000);
}

/**
 * Summarise points into about POINT_BUDGET windows the way InfluxDB does:
 * average as `value`, highest as `peak`, highest raw value, labelled by the
 * window's start. Each attribute id is summarised separately. Points that
 * already fit the budget are returned as they are.
 */
export function summarise(points: SmartHistoryPoint[], start: number, stop: number): SmartHistoryPoint[] {
  if (points.length === 0) return points;
  const first = Math.max(start, Date.parse(points[0]!.timestamp));
  const every = windowFor(first, stop);
  const perSeries = new Map<number, number>();
  for (const p of points) perSeries.set(p.attrId, (perSeries.get(p.attrId) ?? 0) + 1);
  if (Math.max(...perSeries.values()) <= POINT_BUDGET) return points;

  interface Acc { attrId: number; name: string; ts: number; sum: number; n: number; peak: number; raw: number }
  const windows = new Map<string, Acc>();
  for (const p of points) {
    const ts  = first + Math.floor((Date.parse(p.timestamp) - first) / every) * every;
    const key = `${p.attrId}|${ts}`;
    const acc = windows.get(key);
    if (acc) {
      acc.sum += p.value; acc.n++;
      acc.peak = Math.max(acc.peak, p.value);
      acc.raw  = Math.max(acc.raw, p.rawValue);
    } else {
      windows.set(key, { attrId: p.attrId, name: p.name, ts, sum: p.value, n: 1, peak: p.value, raw: p.rawValue });
    }
  }
  return [...windows.values()]
    .sort((a, b) => a.ts - b.ts || a.attrId - b.attrId)
    .map(w => ({
      timestamp: new Date(w.ts).toISOString(),
      attrId:    w.attrId,
      name:      w.name,
      value:     Math.round((w.sum / w.n) * 100) / 100,
      rawValue:  w.raw,
      peak:      Math.round(w.peak * 100) / 100,
    }));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
