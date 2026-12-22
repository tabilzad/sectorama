import '../test/env.js';
import { describe, it, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { BenchmarkPoint, ProfileResult, BenchmarkProfile } from '@sectorama/shared';
import { getDb, getSqlite, initDb } from '../db/index.js';
import { scanDisks, registerDrives } from './diskDiscovery.js';
import { overrideInfluxForTests } from '../db/influx.js';
import {
  getRunResults,
  importDriveRuns,
  importLegacyBenchmarkResults,
  LEGACY_EMPTY_GIVE_UP_MS,
  LEGACY_RETRY_COOLDOWN_MS,
  resetLegacyCooldown,
  readRunResults,
  storeCurvePoints,
  storeProfileResults,
  type LegacyResultsSource,
  type RunResults,
} from './benchmarkResults.js';
import { createRun, deleteRun, getDriveSeries, getRunDetail, purgeAllRuns } from './benchmarkEngine.js';

let driveA: number;
let driveB: number;

const STARTED = '2026-01-10T00:00:00.000Z';

function profile(name: BenchmarkProfile, bw: number): ProfileResult {
  return {
    profile: name, bwBps: bw, iops: bw / 4096,
    latMeanNs: 100, latP50Ns: 90, latP95Ns: 150, latP99Ns: 200, latP999Ns: 400,
  };
}

const CURVE: BenchmarkPoint[] = [
  { position: 0,         speedBps: 250e6 },
  { position: 1_000_000, speedBps: 200e6 },
  { position: 2_000_000, speedBps: 120e6 },
];

// Deliberately out of catalogue order, to check the order results come back in.
const PROFILES: ProfileResult[] = [
  profile('rnd_4k_qd32', 4e8),
  profile('seq_1m_qd1',  2e8),
  profile('rnd_4k_qd1',  1e6),
  profile('seq_1m_qd32', 3e8),
];
const CATALOGUE_ORDER = ['seq_1m_qd1', 'seq_1m_qd32', 'rnd_4k_qd1', 'rnd_4k_qd32'];

/** A run as an earlier version recorded it: no results_stored value, results only in InfluxDB. */
function legacyRun(driveId: number, status = 'completed'): number {
  const info = getSqlite()
    .prepare('INSERT INTO benchmark_runs (drive_id, started_at, status, trigger_type, num_points) VALUES (?, ?, ?, ?, ?)')
    .run(driveId, STARTED, status, 'manual', CURVE.length);
  return Number(info.lastInsertRowid);
}

async function completedRun(driveId: number): Promise<number> {
  const runId = await createRun(driveId, CURVE.length, 'manual');
  getSqlite().prepare("UPDATE benchmark_runs SET status = 'completed' WHERE run_id = ?").run(runId);
  return runId;
}

function runRow(runId: number) {
  return getSqlite()
    .prepare<[number], {
      run_id: number; started_at: string; status: string; results_stored: number; legacy_empty_since: number | null;
    }>('SELECT * FROM benchmark_runs WHERE run_id = ?')
    .get(runId)!;
}

const ref = (runId: number) => {
  const r = runRow(runId);
  return {
    runId: r.run_id, startedAt: r.started_at, status: r.status,
    resultsStored: r.results_stored === 1, legacyEmptySince: r.legacy_empty_since,
  };
};

const count = (sql: string, ...args: number[]): number =>
  getSqlite().prepare<number[], number>(sql).pluck().get(...args) ?? 0;

/** A stand-in for InfluxDB that records which runs were asked for. */
function fakeInflux(results: RunResults = { points: CURVE, profileResults: PROFILES }) {
  const asked: number[] = [];
  const source: LegacyResultsSource = async runId => { asked.push(runId); return results; };
  return { asked, source };
}

const failingInflux: LegacyResultsSource = async () => { throw new Error('connect ECONNREFUSED'); };

const NOTHING: RunResults = { points: [], profileResults: [] };

before(async () => {
  initDb();
  await registerDrives(await scanDisks());   // DISK_DISCOVERY_MOCK=true → mock drives
  const all = await getDb().query.drives.findMany();
  driveA = all[0]!.driveId;
  driveB = all[1]!.driveId;
});

beforeEach(() => {
  getSqlite().exec('DELETE FROM benchmark_runs;');   // result rows cascade
  resetLegacyCooldown();
});

// ─── Storing and reading ──────────────────────────────────────────────────────

describe('stored benchmark results', () => {
  it('returns the curve in disk order and the profiles in catalogue order', async () => {
    const runId = await completedRun(driveA);
    storeCurvePoints(runId, CURVE);
    storeProfileResults(runId, PROFILES);

    const { points, profileResults } = readRunResults(runId);
    assert.deepEqual(points, CURVE);
    assert.deepEqual(profileResults.map(p => p.profile), CATALOGUE_ORDER);
    assert.deepEqual(profileResults.find(p => p.profile === 'rnd_4k_qd32'), profile('rnd_4k_qd32', 4e8));
  });

  it('replaces a curve that is stored again instead of appending to it', async () => {
    const runId = await completedRun(driveA);
    storeCurvePoints(runId, CURVE);
    storeCurvePoints(runId, CURVE.slice(0, 2));
    assert.deepEqual(readRunResults(runId).points, CURVE.slice(0, 2));
  });

  it('marks new runs as stored from the start, so reading them never asks InfluxDB', async () => {
    const runId = await completedRun(driveA);
    assert.equal(runRow(runId).results_stored, 1);

    const influx = fakeInflux();
    const results = await getRunResults(ref(runId), influx.source);
    assert.deepEqual(results, { points: [], profileResults: [] });
    assert.deepEqual(influx.asked, []);
  });

  it('serves run detail and drive series from SQLite, newest run first', async () => {
    const older = await completedRun(driveA);
    const newer = await completedRun(driveA);
    storeCurvePoints(older, CURVE);
    storeCurvePoints(newer, CURVE.slice(0, 1));
    storeProfileResults(newer, PROFILES);

    const detail = await getRunDetail(newer);
    assert.deepEqual(detail?.points, CURVE.slice(0, 1));
    assert.equal(detail?.profileResults.length, 4);

    const series = await getDriveSeries(driveA);
    assert.deepEqual(series.map(s => s.runId), [newer, older]);
    assert.deepEqual(series[1]!.points, CURVE.map(p => ({ spot: p.position, speed: p.speedBps })));
  });
});

// ─── Deleting ─────────────────────────────────────────────────────────────────

describe('deleting runs', () => {
  it('removes a run together with all of its results', async () => {
    const keep = await completedRun(driveA);
    const drop = await completedRun(driveA);
    for (const id of [keep, drop]) { storeCurvePoints(id, CURVE); storeProfileResults(id, PROFILES); }

    await deleteRun(drop);   // the InfluxDB copy is removed in the background; unreachable in tests

    assert.equal(count('SELECT count(*) FROM benchmark_runs WHERE run_id = ?', drop), 0);
    assert.equal(count('SELECT count(*) FROM benchmark_points WHERE run_id = ?', drop), 0);
    assert.equal(count('SELECT count(*) FROM benchmark_profile_results WHERE run_id = ?', drop), 0);
    assert.deepEqual(readRunResults(keep).points, CURVE);
  });

  it('purges every run of one drive and leaves other drives alone', async () => {
    const a1 = await completedRun(driveA);
    const a2 = await completedRun(driveA);
    const b1 = await completedRun(driveB);
    for (const id of [a1, a2, b1]) storeCurvePoints(id, CURVE);

    await purgeAllRuns(driveA);

    assert.equal(count('SELECT count(*) FROM benchmark_points WHERE run_id IN (?, ?)', a1, a2), 0);
    assert.deepEqual(readRunResults(b1).points, CURVE);
  });
});

// ─── Runs recorded before the SQLite tables ───────────────────────────────────

describe('results of earlier runs', () => {
  it('start unimported', () => {
    assert.equal(runRow(legacyRun(driveA)).results_stored, 0);
  });

  it('are imported the first time they are read, and never fetched again', async () => {
    const runId  = legacyRun(driveA);
    const influx = fakeInflux();

    const first = await getRunResults(ref(runId), influx.source);
    assert.deepEqual(first.points, CURVE);
    assert.deepEqual(first.profileResults.map(p => p.profile), CATALOGUE_ORDER);
    assert.equal(runRow(runId).results_stored, 1);

    const second = await getRunResults(ref(runId), influx.source);
    assert.deepEqual(second, first);
    assert.deepEqual(influx.asked, [runId]);
  });

  it('come back empty while InfluxDB is unreachable and are imported once it is back', async () => {
    const runId = legacyRun(driveA);
    const t0    = 1_000_000;

    assert.deepEqual(await getRunResults(ref(runId), failingInflux, t0), { points: [], profileResults: [] });
    assert.equal(runRow(runId).results_stored, 0);

    const influx = fakeInflux();
    assert.deepEqual((await getRunResults(ref(runId), influx.source, t0 + LEGACY_RETRY_COOLDOWN_MS)).points, CURVE);
    assert.equal(runRow(runId).results_stored, 1);
  });

  it('do not make every read wait on an InfluxDB that just failed', async () => {
    const [r1, r2, r3] = [legacyRun(driveA), legacyRun(driveA), legacyRun(driveA)];
    const t0 = 2_000_000;
    let asked = 0;
    const timingOut: LegacyResultsSource = async () => { asked++; throw new Error('request timed out'); };

    // The drive page reads run after run: only the first one waits on InfluxDB.
    for (const id of [r1, r2, r3]) await getRunResults(ref(id), timingOut, t0 + 1);
    assert.equal(asked, 1);

    // A minute later it is asked again.
    const influx = fakeInflux();
    await getRunResults(ref(r2), influx.source, t0 + 1 + LEGACY_RETRY_COOLDOWN_MS);
    assert.deepEqual(influx.asked, [r2]);
  });

  it("are imported per drive before the drive's history is judged", async () => {
    const a1 = legacyRun(driveA);
    const a2 = legacyRun(driveA, 'failed');
    const b1 = legacyRun(driveB);
    const influx = fakeInflux();

    await importDriveRuns(driveA, influx.source);
    assert.deepEqual(influx.asked, [a1, a2]);
    assert.equal(runRow(b1).results_stored, 0);
  });

  it('are not marked imported when InfluxDB has nothing for them, and reads do not ask again', async () => {
    const runId  = legacyRun(driveA, 'failed');
    const influx = fakeInflux(NOTHING);
    const t0     = 3_000_000;

    assert.deepEqual(await getRunResults(ref(runId), influx.source, t0), NOTHING);
    assert.equal(runRow(runId).results_stored, 0, 'an empty answer is not an import');
    assert.equal(runRow(runId).legacy_empty_since, t0);

    await getRunResults(ref(runId), influx.source, t0 + LEGACY_RETRY_COOLDOWN_MS);
    await importDriveRuns(driveA, influx.source, t0 + LEGACY_RETRY_COOLDOWN_MS);
    assert.deepEqual(influx.asked, [runId], 'the drive page is not slowed by asking again');
  });

  it('that InfluxDB had nothing for are imported by a later start once it has them', async () => {
    const runId = legacyRun(driveA);
    const t0    = 4_000_000;

    assert.deepEqual(await importLegacyBenchmarkResults(fakeInflux(NOTHING).source, t0), { imported: 0, empty: 1, failed: 0 });
    assert.equal(runRow(runId).results_stored, 0);

    // A second empty answer keeps the time of the first.
    await importLegacyBenchmarkResults(fakeInflux(NOTHING).source, t0 + 1000);
    assert.equal(runRow(runId).legacy_empty_since, t0);

    // E.g. INFLUXDB_URL pointed at the wrong server, and has been put right.
    const influx = fakeInflux();
    assert.deepEqual(await importLegacyBenchmarkResults(influx.source, t0 + 7 * 86_400_000), { imported: 1, empty: 0, failed: 0 });
    assert.equal(runRow(runId).results_stored, 1);
    assert.deepEqual(readRunResults(runId).points, CURVE);
  });

  it('stop being asked for once InfluxDB has had nothing for them for the give-up period', async () => {
    const runId = legacyRun(driveA);
    const t0    = 5_000_000;
    await importLegacyBenchmarkResults(fakeInflux(NOTHING).source, t0);

    const justBefore = fakeInflux(NOTHING);
    await importLegacyBenchmarkResults(justBefore.source, t0 + LEGACY_EMPTY_GIVE_UP_MS - 1);
    assert.deepEqual(justBefore.asked, [runId]);

    const after = fakeInflux();
    assert.deepEqual(await importLegacyBenchmarkResults(after.source, t0 + LEGACY_EMPTY_GIVE_UP_MS), { imported: 0, empty: 0, failed: 0 });
    assert.deepEqual(after.asked, []);
    assert.equal(runRow(runId).results_stored, 0, 'still not counted as imported');
  });

  it('are all imported by the startup pass, skipping imported and in-progress runs', async () => {
    const old1    = legacyRun(driveA);
    const old2    = legacyRun(driveB, 'failed');
    const running = legacyRun(driveA, 'running');
    const fresh   = await completedRun(driveA);
    const influx  = fakeInflux();

    assert.deepEqual(await importLegacyBenchmarkResults(influx.source), { imported: 2, empty: 0, failed: 0 });
    assert.deepEqual(influx.asked, [old1, old2]);
    assert.deepEqual(readRunResults(old2).points, CURVE);
    assert.equal(runRow(running).results_stored, 0);
    assert.equal(runRow(fresh).results_stored, 1);

    // A second start has nothing left to do.
    assert.deepEqual(await importLegacyBenchmarkResults(influx.source), { imported: 0, empty: 0, failed: 0 });
  });

  it('stop the startup pass at the first failure and pick up where it left off next time', async () => {
    const r1 = legacyRun(driveA);
    const r2 = legacyRun(driveA);
    const r3 = legacyRun(driveA);

    let calls = 0;
    const flaky: LegacyResultsSource = async () => {
      if (++calls === 2) throw new Error('connect ECONNREFUSED');
      return { points: CURVE, profileResults: PROFILES };
    };
    assert.deepEqual(await importLegacyBenchmarkResults(flaky), { imported: 1, empty: 0, failed: 2 });
    assert.deepEqual([r1, r2, r3].map(id => runRow(id).results_stored), [1, 0, 0]);

    const influx = fakeInflux();
    assert.deepEqual(await importLegacyBenchmarkResults(influx.source), { imported: 2, empty: 0, failed: 0 });
    assert.deepEqual(influx.asked, [r2, r3]);
  });
});

// ─── With the InfluxDB export off ─────────────────────────────────────────────

describe('results of earlier runs with the InfluxDB export off', () => {
  let restore: (() => void) | null = null;
  beforeEach(() => { restore = overrideInfluxForTests({ enabled: false }); });
  afterEach(() => { restore?.(); restore = null; });

  it('are not asked for or marked at startup; one line says how many are waiting', async t => {
    const log  = t.mock.method(console, 'log',  () => {});
    const warn = t.mock.method(console, 'warn', () => {});
    const runs = [legacyRun(driveA), legacyRun(driveB, 'failed')];
    const influx = fakeInflux();

    assert.deepEqual(await importLegacyBenchmarkResults(influx.source), { imported: 0, empty: 0, failed: 0 });
    assert.deepEqual(influx.asked, []);
    assert.deepEqual(runs.map(id => runRow(id).results_stored), [0, 0]);
    assert.deepEqual(runs.map(id => runRow(id).legacy_empty_since), [null, null]);
    assert.deepEqual(log.mock.calls.map(c => String(c.arguments[0])), [
      '[benchmarkResults] 2 earlier benchmark run(s) are not imported from InfluxDB yet; ' +
      'any results they have there are imported once INFLUXDB_URL and INFLUXDB_TOKEN are set',
    ]);
    assert.equal(warn.mock.callCount(), 0);
  });

  it('come back empty on a read without asking, and are imported once the export is on again', async t => {
    const warn   = t.mock.method(console, 'warn', () => {});
    const runId  = legacyRun(driveA);
    const influx = fakeInflux();

    assert.deepEqual(await getRunResults(ref(runId), influx.source), NOTHING);
    await importDriveRuns(driveA, influx.source);
    assert.deepEqual(influx.asked, []);
    assert.equal(runRow(runId).results_stored, 0);
    assert.equal(warn.mock.callCount(), 0);

    restore?.();
    restore = null;
    assert.deepEqual((await getRunResults(ref(runId), influx.source)).points, CURVE);
    assert.equal(runRow(runId).results_stored, 1);
  });

  it('say nothing when no run is waiting', async t => {
    const log = t.mock.method(console, 'log', () => {});
    await completedRun(driveA);
    await importLegacyBenchmarkResults(fakeInflux().source);
    assert.equal(log.mock.callCount(), 0);
  });
});
