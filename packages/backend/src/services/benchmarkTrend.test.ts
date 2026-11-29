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

  it('ends a slowdown after two runs in a row are back near the usual speed, and says so once', () => {
    const points = assess([180, 182, 179, 181, 180, 140, 138, 139, 176, 180, 179].map(s => s * MB));
    assert.deepEqual(points.slice(-6).map(p => p.status), ['normal', 'slower', 'slower', 'slower', 'normal', 'normal']);
    assert.equal(points.map(p => p.recovered).filter(Boolean).length, 1);
    assert.equal(points.at(-2)!.recovered, true);
  });

  it('does not end a slowdown on one good run in the middle of it', () => {
    const points = assess([180, 182, 179, 181, 180, 140, 138, 176, 137, 136].map(s => s * MB));
    assert.ok(points.slice(-4).every(p => p.status === 'slower'));
    assert.ok(!points.some(p => p.recovered));
  });

  it("never lets a slowdown's runs become the usual speed, so a second slowdown is caught", () => {
    // Slow, recovered for two runs, then slow again: the usual speed must still be about 180.
    const points = assess([180, 182, 179, 181, 180, 140, 138, 178, 181, 141, 139].map(s => s * MB));
    assert.equal(points.at(-3)!.recovered, true);
    assert.equal(points.at(-1)!.status, 'slower');
    assert.ok(points.at(-1)!.baseline! >= 178 * MB, `baseline ${points.at(-1)!.baseline! / MB}`);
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
/**
 * A completed run. By default it has only a curve averaging `mbps`; `seq` adds
 * a seq_1m_qd1 profile result, and `curve: false` leaves the curve out.
 */
async function run(mbps: number, opts: { curve?: boolean; seq?: number; status?: string } = {}): Promise<number> {
  const runId = await createRun(drive.driveId, 3, 'scheduled');
  getSqlite().prepare('UPDATE benchmark_runs SET status = ? WHERE run_id = ?').run(opts.status ?? 'completed', runId);
  const seq = opts.seq ?? (opts.curve === false ? mbps : undefined);
  if (seq !== undefined) {
    storeProfileResults(runId, [{
      profile: 'seq_1m_qd1', bwBps: seq * MB, iops: 1, latMeanNs: 1, latP50Ns: 1, latP95Ns: 1, latP99Ns: 1, latP999Ns: 1,
    }]);
  }
  if (opts.curve !== false) {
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
    assert.equal(trendAlert(drive), null);   // one good run is not a recovery yet
    await run(181);
    const alert = trendAlert(drive)!;
    assert.equal(alert.type, 'benchmark_recovered');
    assert.equal(parentAlertType(alert.type), 'benchmark_regression');   // goes wherever the slowdown went
    assert.match(alert.message, /usual speed again \(181 MB\/s, usual 180 MB\/s\)/);
  });

  it('prefers the sequential read profile, so a slow first curve sample (disk spin-up) does not count', async () => {
    // The curve average halves on the last two runs (a sleeping disk spinning up
    // inside the first sample), while the 30-second profile stays steady.
    for (const s of [180, 182, 179, 181, 180]) await run(s, { seq: 200 });
    await run(90, { seq: 199 });
    await run(90, { seq: 201 });
    assert.equal(trendAlert(drive), null);
    const trend = speedTrend(drive.driveId);
    assert.equal(trend.metric, 'sequential');
    assert.equal(trend.status, 'normal');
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

describe('alert channels for slowdowns', () => {
  it('says whether any enabled channel would be told', async () => {
    getSqlite().exec('DELETE FROM notification_channels;');
    assert.equal(speedTrend(drive.driveId).alertChannels, 0);

    const db = getSqlite();
    const add = (enabled: number) => Number(db.prepare(
      "INSERT INTO notification_channels (name, type, config, enabled, created_at) VALUES ('c', 'webhook', '{}', ?, 'now')",
    ).run(enabled).lastInsertRowid);
    const on = add(1), off = add(0);
    db.prepare("INSERT INTO notification_subscriptions (channel_id, alert_type) VALUES (?, 'benchmark_regression')").run(off);
    db.prepare("INSERT INTO notification_subscriptions (channel_id, alert_type) VALUES (?, 'smart_error')").run(on);
    assert.equal(speedTrend(drive.driveId).alertChannels, 0);   // disabled, or not subscribed

    db.prepare("INSERT INTO notification_subscriptions (channel_id, alert_type) VALUES (?, 'benchmark_regression')").run(on);
    assert.equal(speedTrend(drive.driveId).alertChannels, 1);
  });
});
