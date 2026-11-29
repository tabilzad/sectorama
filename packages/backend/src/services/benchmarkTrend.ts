import type { DriveRow } from '../db/schema.js';
import type { Alert, SpeedTrend } from '@sectorama/shared';
import { getSqlite } from '../db/index.js';

/**
 * Whether a drive is reading slower than it usually does, judged from its own
 * benchmark history. A failing drive often slows down (retries, remapped
 * sectors, a weakening head) before SMART reports anything, so this is an early
 * warning only a benchmark tool can give.
 *
 * Each completed run is reduced to one speed: its single-stream sequential read
 * profile (seq_1m_qd1), a 30-second read of a fixed middle-of-disk region after
 * a 5-second ramp. That makes runs comparable regardless of how many curve
 * points they sampled, and keeps the spin-up of a sleeping disk out of the
 * number. Drives whose runs have no profile results fall back to the average
 * of the position curve.
 *
 * A drive counts as slower when CONFIRM_RUNS consecutive runs are each more
 * than THRESHOLD below its usual speed: the median of the up to BASELINE_RUNS
 * earlier runs that were not slow themselves. Requiring consecutive runs keeps
 * a single noisy run (a parity check or mover running at the same time) from
 * raising an alarm.
 *
 * Once a slowdown begins, the usual speed is frozen at its value from before
 * the slowdown, and the slow runs never become part of the usual speed, even
 * after the drive recovers. Otherwise a drive that stayed or turned slow again
 * would gradually be reported normal. The slowdown ends only when CONFIRM_RUNS
 * consecutive runs are back within THRESHOLD of the frozen speed, so one good
 * run in the middle of a slowdown does not end it.
 *
 * Everything is derived from the run history itself, so there is no state to
 * store, and the same history always gives the same verdict.
 */

/** Fraction below the usual speed that counts as slower. */
export const THRESHOLD = 0.2;
/** Consecutive slow runs needed before a slowdown is reported, and good runs before it ends. */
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
  /** Runs that count towards the usual speed: never ones judged slow. */
  const usual: Array<{ i: number; speed: number }> = [];
  let frozen: number | null = null;
  let goodStreak = 0;

  for (let i = 0; i < speeds.length; i++) {
    const speed = speeds[i]!;

    if (frozen !== null) {
      if (speed < frozen * (1 - THRESHOLD)) {
        goodStreak = 0;
        out.push({ status: 'slower', baseline: frozen, recovered: false });
        continue;
      }
      goodStreak++;
      if (goodStreak < CONFIRM_RUNS) {
        out.push({ status: 'slower', baseline: frozen, recovered: false });
        continue;
      }
      // Back to normal: the good runs that ended the slowdown count as usual again.
      for (let j = i + 1 - goodStreak; j <= i; j++) usual.push({ i: j, speed: speeds[j]! });
      out.push({ status: 'normal', baseline: frozen, recovered: true });
      frozen = null;
      goodStreak = 0;
      continue;
    }

    const recentStart = i + 1 - CONFIRM_RUNS;
    const pool        = usual.filter(u => u.i < recentStart).slice(-BASELINE_RUNS).map(u => u.speed);
    if (recentStart < 0 || pool.length < MIN_BASELINE_RUNS) {
      usual.push({ i, speed });
      out.push({ status: 'insufficient', baseline: null, recovered: false });
      continue;
    }
    const baseline = median(pool);
    const recent   = speeds.slice(recentStart, i + 1);
    if (recent.every(s => s < baseline * (1 - THRESHOLD))) {
      frozen     = baseline;
      goodStreak = 0;
      // The run before this one was the slowdown's first: it does not count as usual either.
      for (let k = usual.length - 1; k >= 0 && usual[k]!.i >= recentStart; k--) usual.pop();
      out.push({ status: 'slower', baseline, recovered: false });
    } else {
      usual.push({ i, speed });
      out.push({ status: 'normal', baseline, recovered: false });
    }
  }
  return out;
}

// ─── Reading run speeds ───────────────────────────────────────────────────────

/**
 * One speed per completed run of a drive, oldest first, all of the same kind:
 * the sequential read profile when the drive's latest run has one, otherwise
 * the curve average, so two different measurements are never compared. Runs
 * whose results are not in SQLite yet (earlier runs still waiting for the
 * import) are left out.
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

  const has = (v: number | null): v is number => v !== null && v > 0;
  const last = [...rows].reverse().find(r => has(r.seq) || has(r.curve));
  if (!last) return [];
  const metric: SpeedTrend['metric'] = has(last.seq) ? 'sequential' : 'curve';
  const out: RunSpeed[] = [];
  for (const r of rows) {
    const speed = metric === 'sequential' ? r.seq : r.curve;
    if (has(speed)) out.push({ runId: r.run_id, speed, metric });
  }
  return out;
}

/** The current speed trend of a drive, for the drive page. */
export function speedTrend(driveId: number): SpeedTrend {
  return summarise(runSpeeds(driveId), alertChannelCount());
}

/** Enabled channels subscribed to slowdown alerts, so the drive page can say whether anyone is told. */
function alertChannelCount(): number {
  return getSqlite()
    .prepare<[], number>(
      'SELECT count(*) FROM notification_channels c JOIN notification_subscriptions s ON s.channel_id = c.id ' +
      "WHERE c.enabled = 1 AND s.alert_type = 'benchmark_regression'",
    )
    .pluck()
    .get() ?? 0;
}

export function summarise(runs: RunSpeed[], alertChannels = 0): SpeedTrend {
  const thresholdPercent = THRESHOLD * 100;
  const metric: SpeedTrend['metric'] = runs.at(-1)?.metric ?? 'curve';
  const points = assess(runs.map(r => r.speed));
  const last   = points.at(-1);

  if (!last || last.status === 'insufficient' || last.baseline === null) {
    return {
      status: 'insufficient', metric, baselineBps: null, recentBps: null, dropPercent: null,
      runsNeeded: Math.max(0, MIN_BASELINE_RUNS + CONFIRM_RUNS - runs.length), thresholdPercent, alertChannels,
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
    alertChannels,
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
