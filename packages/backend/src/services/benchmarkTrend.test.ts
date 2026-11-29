import '../test/env.js';
import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { getDb, getSqlite, initDb } from '../db/index.js';
import { scanDisks, registerDrives } from './diskDiscovery.js';
import { createRun } from './benchmarkEngine.js';
import { storeCurvePoints, storeProfileResults } from './benchmarkResults.js';
import {
  assess, summarise, speedTrend, trendAlert, currentSlowdownAlert, runSpeeds,
  CONFIRM_RUNS, MIN_BASELINE_RUNS,
} from './benchmarkTrend.js';
import { parentAlertType } from './notifications/notificationService.js';

const MB = 1e6;
const statuses = (speeds: number[]) => assess(speeds.map(s => s * MB)).map(p => p.status);

// ─── The verdict ──────────────────────────────────────────────────────────────

describe('assess', () => {
  it('needs enough earlier runs before it judges anything', () => {
    const needed = MIN_BASELINE_RUNS + CONFIRM_RUNS;
    const s = statuses([180, 182, 179, 181, 180, 178]);
    assert.deepEqual(s.slice(0, needed - 1), Array(needed - 1).fill('insufficient'));
    assert.equal(s[needed - 1], 'normal');
  });

  it('calls ordinary run-to-run noise normal', () => {
    // ±8 % around 180 MB/s, as fio results vary on a busy array.
    const s = statuses([180, 168, 192, 175, 186, 170, 190, 166, 184, 178]);
    assert.ok(s.slice(MIN_BASELINE_RUNS + CONFIRM_RUNS - 1).every(x => x === 'normal'), s.join(','));
  });

  it('ignores a single slow run, such as one during a parity check', () => {
    const s = statuses([180, 182, 179, 181, 180, 120, 181, 179]);
    assert.ok(!s.includes('slower'), s.join(','));
  });

  it('reports a slowdown once two runs in a row are more than 20 % below usual', () => {
    const s = statuses([180, 182, 179, 181, 180, 140, 138]);
    assert.deepEqual(s.slice(-2), ['normal', 'slower']);
  });

  it('does not count a 15 % drop as slower', () => {
    assert.ok(!statuses([180, 182, 179, 181, 180, 153, 152]).includes('slower'));
  });

  it('keeps reporting a drive that stays slow instead of letting the slow runs become usual', () => {
    const slow = Array(10).fill(135);
    const points = assess([180, 182, 179, 181, 180, ...slow].map(s => s * MB));
    // The first slow run alone is not a slowdown; from the second one on, every run is.
    assert.equal(points.at(-10)!.status, 'normal');
    assert.ok(points.slice(-9).every(p => p.status === 'slower'));
    assert.equal(points.at(-1)!.baseline, 180 * MB);   // still the speed from before the slowdown
  });

  it('ends a slowdown when a run is back near the usual speed, and says so once', () => {
    const points = assess([180, 182, 179, 181, 180, 140, 138, 139, 176, 180].map(s => s * MB));
    assert.deepEqual(points.slice(-5).map(p => p.status), ['normal', 'slower', 'slower', 'normal', 'normal']);
    assert.deepEqual(points.map(p => p.recovered).filter(Boolean).length, 1);
    assert.equal(points.at(-2)!.recovered, true);
  });
});

describe('summarise', () => {
  it('says how many more runs are needed', () => {
    const t = summarise([{ runId: 1, speed: 180 * MB, metric: 'curve' }, { runId: 2, speed: 181 * MB, metric: 'curve' }]);
    assert.equal(t.status, 'insufficient');
    assert.equal(t.runsNeeded, MIN_BASELINE_RUNS + CONFIRM_RUNS - 2);
  });

  it('reports the usual speed, the recent average and the drop', () => {
    const runs = [200, 200, 200, 200, 200, 150, 150].map((s, i) => ({ runId: i + 1, speed: s * MB, metric: 'curve' as const }));
    const t = summarise(runs);
    assert.equal(t.status, 'slower');
    assert.equal(t.baselineBps, 200 * MB);
    assert.equal(t.recentBps, 150 * MB);
    assert.equal(t.dropPercent, 25);
    assert.equal(t.thresholdPercent, 20);
  });
});

// ─── From stored runs to alerts ───────────────────────────────────────────────

let drive: { driveId: number; serialNumber: string; model: string };

/** A completed run whose curve averages `mbps`. */
async function run(mbps: number, opts: { curve?: boolean; status?: string } = {}): Promise<number> {
  const runId = await createRun(drive.driveId, 3, 'scheduled');
  getSqlite().prepare('UPDATE benchmark_runs SET status = ? WHERE run_id = ?').run(opts.status ?? 'completed', runId);
  if (opts.curve === false) {
    storeProfileResults(runId, [{
      profile: 'seq_1m_qd1', bwBps: mbps * MB, iops: 1, latMeanNs: 1, latP50Ns: 1, latP95Ns: 1, latP99Ns: 1, latP999Ns: 1,
    }]);
  } else {
    // Outer tracks faster than inner ones, averaging mbps.
    storeCurvePoints(runId, [1.2, 1.0, 0.8].map((f, i) => ({ position: i * 1e9, speedBps: mbps * f * MB })));
  }
  return runId;
}

before(async () => {
  initDb();
  await registerDrives(await scanDisks());
  const d = (await getDb().query.drives.findMany())[1]!;
  drive = { driveId: d.driveId, serialNumber: d.serialNumber, model: d.model };
});

beforeEach(() => { getSqlite().exec('DELETE FROM benchmark_runs;'); });

describe('trendAlert', () => {
  it('alerts on the run that confirms a slowdown, and only then', async () => {
    for (const s of [180, 182, 179, 181, 180]) await run(s);
    assert.equal(trendAlert(drive), null);
    await run(140);
    assert.equal(trendAlert(drive), null);   // one slow run is not enough

    await run(138);
    const alert = trendAlert(drive)!;
    assert.equal(alert.type, 'benchmark_regression');
    assert.equal(alert.attribute, 'Average read speed (MB/s)');
    assert.equal(alert.previousValue, 180);
    assert.equal(alert.value, 139);
    assert.match(alert.message, /23% slower than usual on its last 2 benchmark runs \(139 MB\/s against a usual 180 MB\/s\)/);

    await run(137);
    assert.equal(trendAlert(drive), null);   // still slow: already reported
  });

  it('says when the drive is back to its usual speed', async () => {
    for (const s of [180, 182, 179, 181, 180, 140, 138]) await run(s);
    await run(178);
    const alert = trendAlert(drive)!;
    assert.equal(alert.type, 'benchmark_recovered');
    assert.equal(parentAlertType(alert.type), 'benchmark_regression');   // goes wherever the slowdown went
    assert.match(alert.message, /usual speed again \(178 MB\/s, usual 180 MB\/s\)/);
  });

  it('uses the sequential read result for runs without a curve', async () => {
    for (const s of [500, 505, 498, 502, 500, 350, 340]) await run(s, { curve: false });
    const alert = trendAlert(drive)!;
    assert.equal(alert.attribute, 'Sequential read (MB/s)');
    assert.equal(speedTrend(drive.driveId).metric, 'sequential');
  });

  it('leaves out failed runs and runs whose results are not imported yet', async () => {
    await run(180);
    await run(10, { status: 'failed' });
    getSqlite().prepare(
      "INSERT INTO benchmark_runs (drive_id, started_at, status, trigger_type, num_points) VALUES (?, ?, 'completed', 'manual', 3)",
    ).run(drive.driveId, new Date().toISOString());
    assert.deepEqual(runSpeeds(drive.driveId).map(r => Math.round(r.speed / MB)), [180]);
  });

  it('tells a new subscriber about a drive that is already slow', async () => {
    for (const s of [180, 182, 179, 181, 180, 140, 138, 137, 139]) await run(s);
    assert.equal(trendAlert(drive), null);
    assert.equal(currentSlowdownAlert(drive)?.type, 'benchmark_regression');
  });
});
