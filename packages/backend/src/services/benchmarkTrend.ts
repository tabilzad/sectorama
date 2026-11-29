import type { DriveRow } from '../db/schema.js';
import type { Alert, SpeedTrend } from '@sectorama/shared';
import { getSqlite } from '../db/index.js';

/**
 * Whether a drive is reading slower than it usually does, judged from its own
 * benchmark history. A failing drive often slows down (retries, remapped
 * sectors, a weakening head) before SMART reports anything, so this is an early
 * warning only a benchmark tool can give.
 *
 * Each completed run is reduced to one speed: the average of its position curve
 * (sequential read sampled across the whole disk, the same measurement the
 * speed curve chart shows), or its single-stream sequential read profile when a
 * run has no curve. A drive counts as slower when CONFIRM_RUNS consecutive runs
 * are each more than THRESHOLD below its usual speed: the median of the up to
 * BASELINE_RUNS runs before them. Requiring consecutive runs keeps a single
 * noisy run (a parity check or mover running at the same time) from raising an
 * alarm.
 *
 * Once a slowdown begins, the usual speed is frozen at its value from before
 * the slowdown. Otherwise the slow runs would gradually become "usual", and a
 * drive that stayed slow would be reported back to normal after a few weeks.
 * The slowdown ends only when a run is back within THRESHOLD of that frozen
 * speed.
 *
 * Everything is derived from the run history itself, so there is no state to
 * store, and the same history always gives the same verdict.
 */

/** Fraction below the usual speed that counts as slower. */
export const THRESHOLD = 0.2;
/** Consecutive slow runs needed before a slowdown is reported. */
export const CONFIRM_RUNS = 2;
/** Earlier runs whose median is the usual speed. */
export const BASELINE_RUNS = 5;
/** Fewest earlier runs a usual speed is judged from. */
export const MIN_BASELINE_RUNS = 3;

export interface RunSpeed {
  runId:  number;
  speed:  number;
  metric: SpeedTrend['metric'];
}

export interface TrendPoint {
  status:    SpeedTrend['status'];
  baseline:  number | null;
  /** This run ended a slowdown. */
  recovered: boolean;
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** The verdict after each run of a chronological list of run speeds. */
export function assess(speeds: number[]): TrendPoint[] {
  const out: TrendPoint[] = [];
  let frozen: number | null = null;

  for (let i = 0; i < speeds.length; i++) {
    if (frozen !== null) {
      if (speeds[i]! >= frozen * (1 - THRESHOLD)) {
        out.push({ status: 'normal', baseline: frozen, recovered: true });
        frozen = null;
      } else {
        out.push({ status: 'slower', baseline: frozen, recovered: false });
      }
      continue;
    }

    const recentStart = i + 1 - CONFIRM_RUNS;
    if (recentStart < MIN_BASELINE_RUNS) {
      out.push({ status: 'insufficient', baseline: null, recovered: false });
      continue;
    }
    const baseline = median(speeds.slice(Math.max(0, recentStart - BASELINE_RUNS), recentStart));
    const recent   = speeds.slice(recentStart, i + 1);
    if (recent.every(s => s < baseline * (1 - THRESHOLD))) {
      frozen = baseline;
      out.push({ status: 'slower', baseline, recovered: false });
    } else {
      out.push({ status: 'normal', baseline, recovered: false });
    }
  }
  return out;
}

// ─── Reading run speeds ───────────────────────────────────────────────────────

/**
 * One speed per completed run of a drive, oldest first. Runs whose results are
 * not in SQLite yet (earlier runs still waiting for the import) are left out.
 */
export function runSpeeds(driveId: number): RunSpeed[] {
  const rows = getSqlite()
    .prepare<[number], { run_id: number; curve: number | null; seq: number | null }>(`
      SELECT r.run_id,
             (SELECT avg(speed_bps) FROM benchmark_points p WHERE p.run_id = r.run_id) AS curve,
             (SELECT bw_bps FROM benchmark_profile_results q
               WHERE q.run_id = r.run_id AND q.profile = 'seq_1m_qd1')                   AS seq
        FROM benchmark_runs r
       WHERE r.drive_id = ? AND r.status = 'completed' AND r.results_stored = 1
       ORDER BY r.started_at, r.run_id`)
    .all(driveId);

  const out: RunSpeed[] = [];
  for (const r of rows) {
    if (r.curve !== null && r.curve > 0)  out.push({ runId: r.run_id, speed: r.curve, metric: 'curve' });
    else if (r.seq !== null && r.seq > 0) out.push({ runId: r.run_id, speed: r.seq,   metric: 'sequential' });
  }
  return out;
}

/** The current speed trend of a drive, for the drive page. */
export function speedTrend(driveId: number): SpeedTrend {
  return summarise(runSpeeds(driveId));
}

export function summarise(runs: RunSpeed[]): SpeedTrend {
  const thresholdPercent = THRESHOLD * 100;
  const metric: SpeedTrend['metric'] = runs.at(-1)?.metric ?? 'curve';
  const points = assess(runs.map(r => r.speed));
  const last   = points.at(-1);

  if (!last || last.status === 'insufficient' || last.baseline === null) {
    return {
      status: 'insufficient', metric, baselineBps: null, recentBps: null, dropPercent: null,
      runsNeeded: Math.max(0, MIN_BASELINE_RUNS + CONFIRM_RUNS - runs.length), thresholdPercent,
    };
  }
  const recent    = runs.slice(-CONFIRM_RUNS).map(r => r.speed);
  const recentBps = recent.reduce((a, b) => a + b, 0) / recent.length;
  return {
    status:      last.status,
    metric,
    baselineBps: last.baseline,
    recentBps,
    dropPercent: Math.round((1 - recentBps / last.baseline) * 1000) / 10,
    runsNeeded:  0,
    thresholdPercent,
  };
}

// ─── Alerts ───────────────────────────────────────────────────────────────────

const mbps = (bps: number): number => Math.round(bps / 1e6);

type DriveRef = Pick<DriveRow, 'driveId' | 'serialNumber' | 'model'>;

const metricLabel = (run: RunSpeed): string =>
  run.metric === 'curve' ? 'Average read speed (MB/s)' : 'Sequential read (MB/s)';

function slowdownAlert(drive: DriveRef, runs: RunSpeed[], baseline: number, now: Date): Alert {
  const label  = `${drive.model || 'Drive'} (${drive.serialNumber})`;
  const recent = runs.slice(-CONFIRM_RUNS).map(r => r.speed);
  const avg    = recent.reduce((a, b) => a + b, 0) / recent.length;
  const drop   = Math.round((1 - avg / baseline) * 100);
  return {
    type:          'benchmark_regression',
    driveId:       drive.driveId,
    driveSerial:   drive.serialNumber,
    driveModel:    drive.model,
    message:       `${label} read ${drop}% slower than usual on its last ${CONFIRM_RUNS} benchmark runs ` +
                   `(${mbps(avg)} MB/s against a usual ${mbps(baseline)} MB/s). ` +
                   'A drive that slows down can be failing before SMART reports it; check its SMART attributes and cabling.',
    attribute:     metricLabel(runs.at(-1)!),
    previousValue: mbps(baseline),
    value:         mbps(avg),
    timestamp:     now.toISOString(),
  };
}

/**
 * The alert a just-completed run calls for, if any: a slowdown that this run
 * confirms, or the end of one. Alerts fire on the change only, like every
 * other alert, so a drive that stays slow is reported once.
 */
export function trendAlert(drive: DriveRef, now = new Date()): Alert | null {
  const runs   = runSpeeds(drive.driveId);
  const points = assess(runs.map(r => r.speed));
  const last   = points.at(-1);
  const prev   = points.at(-2);
  if (!last || last.baseline === null) return null;

  if (last.status === 'slower' && prev?.status !== 'slower') {
    return slowdownAlert(drive, runs, last.baseline, now);
  }
  if (last.recovered) {
    const latest = runs.at(-1)!;
    return {
      type:          'benchmark_recovered',
      driveId:       drive.driveId,
      driveSerial:   drive.serialNumber,
      driveModel:    drive.model,
      message:       `${drive.model || 'Drive'} (${drive.serialNumber}) is reading at its usual speed again ` +
                     `(${mbps(latest.speed)} MB/s, usual ${mbps(last.baseline)} MB/s).`,
      attribute:     metricLabel(latest),
      previousValue: mbps(last.baseline),
      value:         mbps(latest.speed),
      timestamp:     now.toISOString(),
    };
  }
  return null;
}

/**
 * The slowdown alert for a drive that is slower right now, whenever it began;
 * null otherwise. Used to tell a channel that has just subscribed.
 */
export function currentSlowdownAlert(drive: DriveRef, now = new Date()): Alert | null {
  const runs = runSpeeds(drive.driveId);
  const last = assess(runs.map(r => r.speed)).at(-1);
  return last?.status === 'slower' && last.baseline !== null ? slowdownAlert(drive, runs, last.baseline, now) : null;
}
