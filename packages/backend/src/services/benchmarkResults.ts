import type Database from 'better-sqlite3';
import { flux } from '@influxdata/influxdb-client';
import type { BenchmarkPoint, BenchmarkProfile, ProfileResult } from '@sectorama/shared';
import { getSqlite } from '../db/index.js';
import { getQueryApi } from '../db/influx.js';
import { config } from '../config.js';
import { PROFILE_ORDER } from './benchmarkProfiles.js';

/**
 * Benchmark results, stored in SQLite.
 *
 * A run's position curve lives in `benchmark_points` and its fio profile
 * results in `benchmark_profile_results`, both keyed by run and removed with
 * the run by ON DELETE CASCADE, so a run and its results can never get out of
 * step.
 *
 * Runs recorded before these tables existed kept their results only in
 * InfluxDB. They have `results_stored = 0` and are imported once, either by
 * the background import at startup or the first time they are read, whichever
 * comes first, so their charts keep working after the upgrade. Runs created
 * since have `results_stored = 1` from the start and never touch InfluxDB on
 * read.
 */

export interface RunResults {
  points:         BenchmarkPoint[];
  profileResults: ProfileResult[];
}

/** Where results of runs from before the SQLite tables come from: InfluxDB, or a stand-in in tests. */
export type LegacyResultsSource = (runId: number, startedAt: string) => Promise<RunResults>;

/** The parts of a benchmark_runs row the import needs. */
export interface RunRef {
  runId:         number;
  startedAt:     string;
  status:        string;
  resultsStored: boolean;
}

interface ProfileRow {
  run_id:      number;
  profile:     string;
  bw_bps:      number;
  iops:        number;
  lat_mean_ns: number;
  lat_p50_ns:  number;
  lat_p95_ns:  number;
  lat_p99_ns:  number;
  lat_p999_ns: number;
}

// ─── Prepared statements ──────────────────────────────────────────────────────

function prepare(db: Database.Database) {
  return {
    db,
    deletePoints:   db.prepare<[number]>('DELETE FROM benchmark_points WHERE run_id = ?'),
    insertPoint:    db.prepare<[number, number, number, number]>(
      'INSERT INTO benchmark_points (run_id, idx, position, speed_bps) VALUES (?, ?, ?, ?)',
    ),
    upsertProfile:  db.prepare(
      'INSERT OR REPLACE INTO benchmark_profile_results ' +
      '(run_id, profile, bw_bps, iops, lat_mean_ns, lat_p50_ns, lat_p95_ns, lat_p99_ns, lat_p999_ns) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    markStored:     db.prepare<[number]>('UPDATE benchmark_runs SET results_stored = 1 WHERE run_id = ?'),
    pointsForRun:   db.prepare<[number], { position: number; speed_bps: number }>(
      'SELECT position, speed_bps FROM benchmark_points WHERE run_id = ? ORDER BY idx',
    ),
    profilesForRun: db.prepare<[number], ProfileRow>(
      'SELECT * FROM benchmark_profile_results WHERE run_id = ?',
    ),
    // Runs still in progress are skipped: they were created by this version and
    // write their own results.
    pendingForDrive: db.prepare<[number], { run_id: number; started_at: string; status: string }>(
      "SELECT run_id, started_at, status FROM benchmark_runs " +
      "WHERE drive_id = ? AND results_stored = 0 AND status NOT IN ('pending', 'running') ORDER BY run_id",
    ),
    pendingImport:  db.prepare<[], { run_id: number; started_at: string }>(
      "SELECT run_id, started_at FROM benchmark_runs " +
      "WHERE results_stored = 0 AND status NOT IN ('pending', 'running') ORDER BY run_id",
    ),
  };
}

type Statements = ReturnType<typeof prepare>;
let cached: Statements | null = null;

function statements(): Statements {
  const db = getSqlite();
  if (!cached || cached.db !== db) cached = prepare(db);
  return cached;
}

// ─── Write ────────────────────────────────────────────────────────────────────

/** Store a run's position curve, replacing any stored before. */
export function storeCurvePoints(runId: number, points: BenchmarkPoint[]): void {
  const s = statements();
  s.db.transaction(() => {
    s.deletePoints.run(runId);
    points.forEach((p, i) => s.insertPoint.run(runId, i, p.position, p.speedBps));
    s.markStored.run(runId);
  })();
}

/** Store a run's fio profile results; a profile stored before is replaced. */
export function storeProfileResults(runId: number, results: ProfileResult[]): void {
  const s = statements();
  s.db.transaction(() => {
    for (const r of results) {
      s.upsertProfile.run(
        runId, r.profile, r.bwBps, r.iops,
        r.latMeanNs, r.latP50Ns, r.latP95Ns, r.latP99Ns, r.latP999Ns,
      );
    }
    s.markStored.run(runId);
  })();
}

/** Store everything imported for a run in one transaction, so a run is never half imported. */
function storeImported(runId: number, results: RunResults): void {
  const s = statements();
  s.db.transaction(() => {
    storeCurvePoints(runId, results.points);
    storeProfileResults(runId, results.profileResults);
    s.markStored.run(runId);
  })();
}

// ─── Read ─────────────────────────────────────────────────────────────────────

const profileRank = (p: string): number => {
  const i = PROFILE_ORDER.indexOf(p as BenchmarkProfile);
  return i === -1 ? PROFILE_ORDER.length : i;
};

/** A run's stored results: the curve in disk order and the profiles in catalogue order. */
export function readRunResults(runId: number): RunResults {
  const s = statements();
  const points = s.pointsForRun.all(runId).map(r => ({ position: r.position, speedBps: r.speed_bps }));
  const profileResults = s.profilesForRun.all(runId)
    .map((r): ProfileResult => ({
      profile:   r.profile as BenchmarkProfile,
      bwBps:     r.bw_bps,
      iops:      r.iops,
      latMeanNs: r.lat_mean_ns,
      latP50Ns:  r.lat_p50_ns,
      latP95Ns:  r.lat_p95_ns,
      latP99Ns:  r.lat_p99_ns,
      latP999Ns: r.lat_p999_ns,
    }))
    .sort((a, b) => profileRank(a.profile) - profileRank(b.profile));
  return { points, profileResults };
}

/**
 * After an import fails, reads stop asking InfluxDB for this long. An
 * InfluxDB that drops packets rather than refusing them makes each lookup wait
 * for its timeout, and the drive page imports one run after another: without
 * the pause, a drive with many unimported runs would take minutes to open.
 */
export const LEGACY_RETRY_COOLDOWN_MS = 60_000;
let legacyFailedAt = Number.NEGATIVE_INFINITY;

/** Forget an earlier failure, so the next read tries InfluxDB again. For tests. */
export function resetLegacyCooldown(): void {
  legacyFailedAt = Number.NEGATIVE_INFINITY;
}

/**
 * Results of one run, importing them first if the run predates the SQLite
 * tables. If that import fails because InfluxDB is unreachable, the run comes
 * back with empty results and the import is tried again later: after
 * LEGACY_RETRY_COOLDOWN_MS on a read, or at the next start.
 */
export async function getRunResults(
  run:    RunRef,
  source: LegacyResultsSource = fetchLegacyResults,
  now:    number = Date.now(),
): Promise<RunResults> {
  if (run.resultsStored || run.status === 'pending' || run.status === 'running') {
    return readRunResults(run.runId);
  }
  if (now - legacyFailedAt < LEGACY_RETRY_COOLDOWN_MS) {
    return readRunResults(run.runId);   // InfluxDB failed moments ago: do not wait on it again
  }
  try {
    const results = await source(run.runId, run.startedAt);
    storeImported(run.runId, results);
    return readRunResults(run.runId);
  } catch (err) {
    legacyFailedAt = now;
    console.warn(`[benchmarkResults] could not import results of run ${run.runId}; will retry:`, errorText(err));
    return { points: [], profileResults: [] };
  }
}

/**
 * Import one drive's runs that predate the SQLite tables, so a verdict drawn
 * from its history (the speed trend) includes them. Stops at the first failure,
 * like the startup pass.
 */
export async function importDriveRuns(
  driveId: number,
  source:  LegacyResultsSource = fetchLegacyResults,
  now:     number = Date.now(),
): Promise<void> {
  for (const run of statements().pendingForDrive.all(driveId)) {
    await getRunResults({ runId: run.run_id, startedAt: run.started_at, status: run.status, resultsStored: false }, source, now);
    if (now - legacyFailedAt < LEGACY_RETRY_COOLDOWN_MS) return;
  }
}

// ─── Import of results recorded before the SQLite tables ─────────────────────

export interface ImportSummary {
  imported: number;
  failed:   number;
}

/**
 * Import the results of every run that predates the SQLite tables, one run at
 * a time. Safe to run on every start: runs already imported are skipped, and
 * a run whose import fails stays unimported and is tried again next time. The
 * first failure ends the pass, since InfluxDB is then most likely down.
 */
export async function importLegacyBenchmarkResults(
  source: LegacyResultsSource = fetchLegacyResults,
): Promise<ImportSummary> {
  const summary: ImportSummary = { imported: 0, failed: 0 };
  const pending = statements().pendingImport.all();
  if (pending.length === 0) return summary;

  console.log(`[benchmarkResults] importing results of ${pending.length} earlier benchmark run(s) from InfluxDB`);
  for (const { run_id: runId, started_at: startedAt } of pending) {
    try {
      storeImported(runId, await source(runId, startedAt));
      summary.imported++;
    } catch (err) {
      legacyFailedAt = Date.now();
      summary.failed = pending.length - summary.imported;
      console.warn(
        `[benchmarkResults] import stopped at run ${runId} (${summary.failed} left, retried on next start):`,
        errorText(err),
      );
      break;
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  if (summary.failed === 0) console.log(`[benchmarkResults] imported ${summary.imported} benchmark run(s)`);
  return summary;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * How far past a run's start its InfluxDB results are looked for. They were
 * written within seconds of the start; an hour leaves ample margin.
 */
const LEGACY_WINDOW_SECS = 3_600;

/** Read one run's results from InfluxDB, where runs recorded before the SQLite tables kept them. */
export async function fetchLegacyResults(runId: number, startedAt: string): Promise<RunResults> {
  const queryApi  = getQueryApi();
  // Results were written with timestamps within a few seconds after the run's
  // start (start + sample index, in ms). Bounding the range on both sides keeps
  // each lookup to the shard holding that moment, instead of scanning every
  // shard from then until now on an install with months of history.
  const startMs   = new Date(startedAt).getTime();
  const startSecs = Math.floor(startMs / 1000) - 60;
  const stopSecs  = Math.floor(startMs / 1000) + LEGACY_WINDOW_SECS;
  const run       = String(runId);

  // The flux template tag renders every interpolated value as an escaped literal.
  const curveQuery = flux`
    from(bucket: ${config.influx.bucket})
      |> range(start: ${startSecs}, stop: ${stopSecs})
      |> filter(fn: (r) => r._measurement == "benchmark_points")
      |> filter(fn: (r) => r.run_id == ${run})
  `;
  const byTime = new Map<string, { position?: number; speed?: number }>();
  await queryApi.collectRows(curveQuery, (values, tableMeta) => {
    const obj   = tableMeta.toObject(values) as Record<string, unknown>;
    const ts    = String(obj['_time']  ?? '');
    const field = String(obj['_field'] ?? '');
    const val   = Number(obj['_value'] ?? 0);
    const slot  = byTime.get(ts) ?? {};
    if (field === 'position')  slot.position = val;
    if (field === 'speed_bps') slot.speed    = val;
    byTime.set(ts, slot);
    return undefined;
  });
  const points = Array.from(byTime.entries())
    // By instant, not by text: InfluxDB drops trailing zeros from fractional
    // seconds (.030Z comes back as .03Z), which sorts after .035Z as text.
    .sort(([a], [b]) => Date.parse(a) - Date.parse(b))
    .filter(([, v]) => v.speed !== undefined)
    .map(([, v]) => ({ position: v.position ?? 0, speedBps: v.speed! }));

  const profileQuery = flux`
    from(bucket: ${config.influx.bucket})
      |> range(start: ${startSecs}, stop: ${stopSecs})
      |> filter(fn: (r) => r._measurement == "benchmark_profiles")
      |> filter(fn: (r) => r.run_id == ${run})
  `;
  const byProfile = new Map<string, Partial<ProfileResult>>();
  await queryApi.collectRows(profileQuery, (values, tableMeta) => {
    const obj     = tableMeta.toObject(values) as Record<string, unknown>;
    const profile = String(obj['profile'] ?? '');
    const field   = String(obj['_field']  ?? '');
    const val     = Number(obj['_value']  ?? 0);
    const pr      = byProfile.get(profile) ?? { profile: profile as BenchmarkProfile };
    switch (field) {
      case 'bw_bps':      pr.bwBps     = val; break;
      case 'iops':        pr.iops      = val; break;
      case 'lat_mean_ns': pr.latMeanNs = val; break;
      case 'lat_p50_ns':  pr.latP50Ns  = val; break;
      case 'lat_p95_ns':  pr.latP95Ns  = val; break;
      case 'lat_p99_ns':  pr.latP99Ns  = val; break;
      case 'lat_p999_ns': pr.latP999Ns = val; break;
    }
    byProfile.set(profile, pr);
    return undefined;
  });
  // Keep only complete results, as the InfluxDB reads did before.
  const profileResults = Array.from(byProfile.values())
    .filter((pr): pr is ProfileResult =>
      pr.profile   !== undefined && pr.bwBps     !== undefined && pr.iops      !== undefined &&
      pr.latMeanNs !== undefined && pr.latP50Ns  !== undefined && pr.latP95Ns  !== undefined &&
      pr.latP99Ns  !== undefined && pr.latP999Ns !== undefined,
    );

  return { points, profileResults };
}
