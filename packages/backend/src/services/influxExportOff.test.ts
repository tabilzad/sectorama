import '../test/env.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { InfluxDB, type ClientOptions } from '@influxdata/influxdb-client';
import type { RuntimeSettingsResponse, SmartReading } from '@sectorama/shared';
import { buildApp } from '../app.js';
import { getDb, getSqlite, initDb } from '../db/index.js';
import { overrideInfluxForTests } from '../db/influx.js';
import { scanDisks, registerDrives } from './diskDiscovery.js';
import { createRun, deleteRun, executeBenchmark, getRunDetail, purgeAllRuns } from './benchmarkEngine.js';
import { getRunResults, importLegacyBenchmarkResults } from './benchmarkResults.js';
import { recordSmartReading } from './smartHistory.js';
import { pollAllSmart, scheduledSmartPoll, setSmartInfluxWriter } from './smartService.js';

/**
 * Sectorama with the InfluxDB export off (INFLUXDB_URL or INFLUXDB_TOKEN not
 * set): every path that used to reach InfluxDB runs on SQLite alone, never
 * creates a client, never calls fetch and logs no InfluxDB failure.
 */
let app: FastifyInstance;
let driveId: number;
let restore: () => void;
const clientsCreated: ClientOptions[] = [];

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function reading(ts: number, temperature: number): SmartReading {
  return {
    driveId,
    timestamp:           new Date(ts).toISOString(),
    temperature,
    powerOnHours:        100,
    powerCycleCount:     5,
    reallocatedSectors:  0,
    pendingSectors:      0,
    uncorrectableErrors: 0,
    healthPassed:        true,
    attributes:          [],
  };
}

const influxLines = (calls: { arguments: unknown[] }[]) =>
  calls.map(c => c.arguments.map(String).join(' ')).filter(line => /influx/i.test(line));

before(async () => {
  initDb();
  await registerDrives(await scanDisks());   // DISK_DISCOVERY_MOCK=true → mock drives
  driveId = (await getDb().query.drives.findFirst())!.driveId;
  restore = overrideInfluxForTests({
    enabled:      false,
    createClient: options => { clientsCreated.push(options); return new InfluxDB(options); },
  });
  app = await buildApp({ logger: false });
  await app.ready();
});

after(async () => {
  restore();
  await app.close();
});

describe('with the InfluxDB export off', () => {
  it('a scheduled SMART poll records its history and copies nothing', async t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const copies: string[] = [];
    const previous = setSmartInfluxWriter(async (_drive, r) => { copies.push(r.timestamp); return true; });
    try {
      const polled = await scheduledSmartPoll(driveId);
      assert.ok(polled);
      await new Promise(resolve => setImmediate(resolve));
      const rows = getSqlite()
        .prepare<[number, number], number>('SELECT count(*) FROM smart_reading_history WHERE drive_id = ? AND ts = ?')
        .pluck().get(driveId, Date.parse(polled.timestamp));
      assert.equal(rows, 1);
    } finally {
      setSmartInfluxWriter(previous);
    }
    assert.deepEqual(copies, []);
    assert.deepEqual(influxLines(warn.mock.calls), []);
  });

  it('a poll of every drive reports no failures and no InfluxDB warnings', async t => {
    const log  = t.mock.method(console, 'log',   () => {});
    const warn = t.mock.method(console, 'warn',  () => {});
    const err  = t.mock.method(console, 'error', () => {});
    await pollAllSmart();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(log.mock.calls.some(c => /SMART poll: \d+ polled, 0 in standby \(skipped\), 0 failed/.test(String(c.arguments[0]))));
    assert.deepEqual(influxLines(warn.mock.calls), []);
    assert.equal(err.mock.callCount(), 0);
  });

  it('a benchmark completes with its results in SQLite, and deleting runs contacts nothing', { timeout: 20_000 }, async t => {
    t.mock.method(console, 'log', () => {});
    const warn  = t.mock.method(console, 'warn', () => {});
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));

    const runId = await createRun(driveId, 2, 'manual');
    await executeBenchmark(runId);
    const detail = await getRunDetail(runId);
    assert.equal(detail?.status, 'completed');
    assert.equal(detail?.points.length, 2);
    assert.equal(detail?.profileResults.length, 4);

    await deleteRun(runId);
    await purgeAllRuns(driveId);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetch.mock.callCount(), 0, 'no InfluxDB delete request');
    assert.deepEqual(influxLines(warn.mock.calls), []);
  });

  it('serves SMART history for short and 30-day ranges, and where it begins, from SQLite without warnings', async t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const now  = Date.now();
    // Ten days of five-minute polls with one spike: more than a 30-day chart's point budget.
    const spikeAt = now - 5 * DAY;
    for (let ts = now - 10 * DAY; ts < now - 5 * MIN; ts += 5 * MIN) {
      recordSmartReading(driveId, reading(ts, ts === spikeAt ? 61 : 35));
    }
    const history = async (query: string) => {
      const res = await app.inject({ method: 'GET', url: `/api/v1/disks/${driveId}/smart/history${query}` });
      assert.equal(res.statusCode, 200, res.body);
      return JSON.parse(res.body) as { timestamp: string; value: number; peak?: number }[];
    };

    const day = await history('?from=-24h');
    assert.ok(day.length >= 280 && day.every(p => p.peak === undefined), `24 h: ${day.length} points at full detail`);

    const month = await history('?from=-30d');
    assert.ok(month.length > 0 && month.length <= 500, `30 d: ${month.length} points`);
    assert.equal(Math.max(...month.map(p => p.peak ?? p.value)), 61, 'the spike survives as a peak');

    const res = await app.inject({ method: 'GET', url: `/api/v1/disks/${driveId}/smart/history/first` });
    assert.equal(res.statusCode, 200);
    const { firstReadingAt } = JSON.parse(res.body) as { firstReadingAt: string | null };
    assert.ok(firstReadingAt !== null && Date.parse(firstReadingAt) <= now - 10 * DAY + 5 * MIN);
    assert.deepEqual(influxLines(warn.mock.calls), []);
  });

  it('leaves benchmark runs from before SQLite held results unimported, without asking InfluxDB', async t => {
    t.mock.method(console, 'log', () => {});
    const info = getSqlite()
      .prepare("INSERT INTO benchmark_runs (drive_id, started_at, status, trigger_type, num_points) VALUES (?, ?, 'completed', 'manual', 11)")
      .run(driveId, '2025-06-01T00:00:00.000Z');
    const runId = Number(info.lastInsertRowid);

    assert.deepEqual(await importLegacyBenchmarkResults(), { imported: 0, empty: 0, failed: 0 });
    const run = { runId, startedAt: '2025-06-01T00:00:00.000Z', status: 'completed', resultsStored: false };
    assert.deepEqual(await getRunResults(run), { points: [], profileResults: [] });
    const stored = getSqlite()
      .prepare<[number], number>('SELECT results_stored FROM benchmark_runs WHERE run_id = ?').pluck().get(runId);
    assert.equal(stored, 0);
  });

  it('tells the Settings page that the export is off', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/settings/runtime' });
    assert.equal((JSON.parse(res.body) as RuntimeSettingsResponse).influxExport, false);
  });

  it('never created an InfluxDB client along the way', () => {
    assert.deepEqual(clientsCreated, []);
  });
});

describe('with the InfluxDB export on', () => {
  it('tells the Settings page so', async () => {
    restore();
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/settings/runtime' });
      assert.equal((JSON.parse(res.body) as RuntimeSettingsResponse).influxExport, true);
    } finally {
      restore = overrideInfluxForTests({ enabled: false });
    }
  });
});
