import '../test/env.js';
import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { SmartReading } from '@sectorama/shared';
import { getDb, getSqlite, initDb } from '../db/index.js';
import { scanDisks, registerDrives } from './diskDiscovery.js';
import { pruneSmartHistory, recordSmartReading, type SmartHistoryPoint } from './smartHistory.js';
import type { InfluxSmartHistory } from './smartHistoryInflux.js';
import {
  firstSmartReading, readSmartHistory, summarise, windowFor, POINT_BUDGET, type DriveRef, type ReadDeps,
} from './smartHistoryReader.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

let drive: DriveRef;

function reading(ts: number, temperature: number): SmartReading {
  return {
    driveId:             drive.driveId,
    timestamp:           iso(ts),
    temperature,
    powerOnHours:        1000,
    powerCycleCount:     10,
    reallocatedSectors:  0,
    pendingSectors:      0,
    uncorrectableErrors: 0,
    healthPassed:        true,
    attributes:          [],
  };
}

const point = (ts: number, value: number, attrId = 0, rawValue = value): SmartHistoryPoint =>
  ({ timestamp: iso(ts), attrId, name: 'temperature', value, rawValue });

interface Call { method: keyof InfluxSmartHistory; start: number; stop: number; everyMs?: number }

/** A stand-in for InfluxDB holding `stored`, which records what it was asked. */
function fakeInflux(stored: SmartHistoryPoint[] = [], opts: { windowed?: SmartHistoryPoint[]; fail?: boolean } = {}) {
  const calls: Call[] = [];
  const inRange = (start: number, stop: number) =>
    stored.filter(p => { const t = Date.parse(p.timestamp); return t >= start && t < stop; });
  const guard = () => { if (opts.fail) throw new Error('connect ECONNREFUSED'); };
  const influx: InfluxSmartHistory = {
    async raw(_s, _n, start, stop) {
      calls.push({ method: 'raw', start, stop }); guard();
      return inRange(start, stop);
    },
    async windows(_s, _n, start, stop, everyMs) {
      calls.push({ method: 'windows', start, stop, everyMs }); guard();
      return opts.windowed ?? summarise(inRange(start, stop), start, stop);
    },
    async earliest(_s, _n, start, stop) {
      calls.push({ method: 'earliest', start, stop }); guard();
      const t = inRange(start, stop).map(p => Date.parse(p.timestamp));
      return t.length ? Math.min(...t) : null;
    },
  };
  return { influx, calls };
}

const deps = (influx: InfluxSmartHistory): ReadDeps => ({ influx, now: () => NOW });
const times = (points: SmartHistoryPoint[]) => points.map(p => Date.parse(p.timestamp));

before(async () => {
  initDb();
  await registerDrives(await scanDisks());   // DISK_DISCOVERY_MOCK=true → mock drives
  const d = (await getDb().query.drives.findMany())[0]!;
  drive = { driveId: d.driveId, serialNumber: d.serialNumber };
});

beforeEach(() => {
  getSqlite().exec('DELETE FROM smart_attr_history; DELETE FROM smart_reading_history;');
});

// ─── Short ranges ─────────────────────────────────────────────────────────────

describe('short ranges', () => {
  it('come from SQLite alone when it covers the whole range', async () => {
    for (let t = NOW - 3 * DAY; t < NOW; t += HOUR) recordSmartReading(drive.driveId, reading(t, 35));
    const { influx, calls } = fakeInflux([point(NOW - HOUR, 99)]);

    const points = await readSmartHistory(drive, 'temperature', '-24h', 'now()', deps(influx));
    assert.equal(points.length, 24);
    assert.ok(points.every(p => p.value === 35 && p.peak === undefined));
    assert.deepEqual(calls, []);
  });

  it('fill the part from before SQLite history began with InfluxDB readings', async () => {
    const firstLocal = NOW - 2 * DAY;
    for (let t = firstLocal; t < NOW; t += HOUR) recordSmartReading(drive.driveId, reading(t, 35));
    const older = [point(NOW - 5 * DAY, 30), point(NOW - 3 * DAY, 31), point(firstLocal, 99)];
    const { influx, calls } = fakeInflux(older);

    const points = await readSmartHistory(drive, 'temperature', '-7d', 'now()', deps(influx));
    assert.deepEqual(calls, [{ method: 'raw', start: NOW - 7 * DAY, stop: firstLocal }]);
    // The InfluxDB reading at the SQLite start is not doubled; SQLite wins from there on.
    assert.deepEqual(points.slice(0, 3).map(p => p.value), [30, 31, 35]);
    assert.equal(points.length, 2 + 48);
    assert.deepEqual(times(points), [...times(points)].sort((a, b) => a - b));
  });

  it('come entirely from InfluxDB before SQLite has any reading for the drive', async () => {
    const { influx, calls } = fakeInflux([point(NOW - 2 * HOUR, 40), point(NOW - HOUR, 41)]);
    const points = await readSmartHistory(drive, 'temperature', '-24h', 'now()', deps(influx));
    assert.deepEqual(points.map(p => p.value), [40, 41]);
    assert.deepEqual(calls, [{ method: 'raw', start: NOW - DAY, stop: NOW }]);
  });

  it('still show the SQLite part while InfluxDB is down', async () => {
    for (let t = NOW - 2 * HOUR; t < NOW; t += HOUR) recordSmartReading(drive.driveId, reading(t, 35));
    const { influx } = fakeInflux([], { fail: true });
    const points = await readSmartHistory(drive, 'temperature', '-24h', 'now()', deps(influx));
    assert.equal(points.length, 2);
  });

  it('never ask InfluxDB for the future', async () => {
    const { influx, calls } = fakeInflux();
    await readSmartHistory(drive, 'temperature', '-24h', '2030-01-01T00:00:00Z', deps(influx));
    assert.equal(calls[0]!.stop, NOW);
  });
});

// ─── Long ranges ──────────────────────────────────────────────────────────────

describe('long ranges', () => {
  it('come from InfluxDB windows sized to the data that exists', async () => {
    const first = NOW - 60 * DAY;
    const { influx, calls } = fakeInflux([point(first, 30), point(NOW - DAY, 31)], { windowed: [point(first, 30.5)] });

    const points = await readSmartHistory(drive, 'temperature', '-10y', 'now()', deps(influx));
    assert.deepEqual(points, [point(first, 30.5)]);
    assert.deepEqual(calls.map(c => c.method), ['earliest', 'windows']);
    // "All" on two months of data is split as two months, not ten years.
    assert.equal(calls[1]!.start, first);
    assert.equal(calls[1]!.everyMs, windowFor(first, NOW));
    assert.ok(Math.ceil((NOW - first) / calls[1]!.everyMs!) <= POINT_BUDGET);
  });

  it('do not read SQLite when InfluxDB answers', async () => {
    for (let t = NOW - 20 * DAY; t < NOW; t += HOUR) recordSmartReading(drive.driveId, reading(t, 99));
    const { influx } = fakeInflux([point(NOW - 20 * DAY, 35)], { windowed: [point(NOW - 20 * DAY, 35)] });
    const points = await readSmartHistory(drive, 'temperature', '-30d', 'now()', deps(influx));
    assert.deepEqual(points.map(p => p.value), [35]);
  });

  it('fall back to SQLite, summarised the same way, while InfluxDB is down', async () => {
    // 20 days of five-minute polls: 5,760 readings, one of them a spike.
    const spikeAt = NOW - 10 * DAY;
    for (let t = NOW - 20 * DAY; t < NOW; t += 5 * MIN) {
      recordSmartReading(drive.driveId, reading(t, t === spikeAt ? 58 : 35));
    }
    const { influx } = fakeInflux([], { fail: true });

    const points = await readSmartHistory(drive, 'temperature', '-30d', 'now()', deps(influx));
    assert.ok(points.length <= POINT_BUDGET && points.length > POINT_BUDGET / 2, `got ${points.length}`);
    assert.ok(points.every(p => p.peak !== undefined));
    assert.equal(Math.max(...points.map(p => p.peak!)), 58);
    assert.ok(Math.max(...points.map(p => p.value)) < 40, 'the spike is in the peak, not the average');
  });

  it('use SQLite when InfluxDB has nothing for the range', async () => {
    for (let t = NOW - 2 * DAY; t < NOW; t += HOUR) recordSmartReading(drive.driveId, reading(t, 36));
    const { influx, calls } = fakeInflux();
    const points = await readSmartHistory(drive, 'temperature', '-90d', 'now()', deps(influx));
    assert.equal(points.length, 48);
    assert.deepEqual(calls.map(c => c.method), ['earliest']);
  });
});

// ─── Where history begins ─────────────────────────────────────────────────────

describe('firstSmartReading', () => {
  it('is null when neither store has a reading', async () => {
    const { influx } = fakeInflux();
    assert.equal(await firstSmartReading(drive, 'temperature', deps(influx)), null);
  });

  it('takes the older of the SQLite and InfluxDB starts', async () => {
    recordSmartReading(drive.driveId, reading(NOW - 2 * DAY, 35));
    const { influx: older } = fakeInflux([point(NOW - 90 * DAY, 30)]);
    assert.equal(await firstSmartReading(drive, 'temperature', deps(older)), NOW - 90 * DAY);

    const { influx: none } = fakeInflux();
    assert.equal(await firstSmartReading(drive, 'temperature', deps(none)), NOW - 2 * DAY);
  });

  it('answers from SQLite alone while InfluxDB is down', async () => {
    recordSmartReading(drive.driveId, reading(NOW - DAY, 35));
    const { influx } = fakeInflux([], { fail: true });
    assert.equal(await firstSmartReading(drive, 'temperature', deps(influx)), NOW - DAY);
  });

  it('ignores polls that did not report the attribute', async () => {
    const wear = (raw: number) => ({ attrId: 177, name: 'Wear_Leveling_Count', value: 99, worst: 99, threshold: 0, rawValue: raw, failing: false });
    recordSmartReading(drive.driveId, reading(NOW - 5 * DAY, 35));                                        // no attributes yet
    recordSmartReading(drive.driveId, { ...reading(NOW - 3 * DAY, 35), attributes: [wear(1)] });
    const { influx } = fakeInflux();
    assert.equal(await firstSmartReading(drive, 'Wear_Leveling_Count', deps(influx)), NOW - 3 * DAY);
    assert.equal(await firstSmartReading(drive, 'Media_Wearout_Indicator', deps(influx)), null);
  });
});

// ─── Summarising ──────────────────────────────────────────────────────────────

describe('summarise', () => {
  it('leaves points that already fit the budget alone', () => {
    const pts = [point(NOW - 2 * HOUR, 30), point(NOW - HOUR, 31)];
    assert.equal(summarise(pts, NOW - DAY, NOW), pts);
  });

  it('averages each window, keeps its highest value as the peak and its highest raw value', () => {
    const start = NOW - 30 * DAY;
    const pts: SmartHistoryPoint[] = [];
    for (let t = start; t < NOW; t += 5 * MIN) pts.push(point(t, 30, 0, Math.floor((t - start) / DAY)));
    pts[100] = point(Date.parse(pts[100]!.timestamp), 70, 0, pts[100]!.rawValue);

    const out = summarise(pts, start, NOW);
    assert.ok(out.length <= POINT_BUDGET);
    const spike = out.find(p => p.peak === 70)!;
    assert.ok(spike.value > 30 && spike.value < 70);
    assert.equal(out.at(-1)!.rawValue, 29);   // highest raw value of the last window
  });

  it('summarises attributes sharing a name separately', () => {
    const start = NOW - 30 * DAY;
    const pts: SmartHistoryPoint[] = [];
    for (let t = start; t < NOW; t += 5 * MIN) pts.push(point(t, 10, 1), point(t, 20, 2));
    const out = summarise(pts, start, NOW);
    assert.ok(out.filter(p => p.attrId === 1).every(p => p.value === 10));
    assert.ok(out.filter(p => p.attrId === 2).every(p => p.value === 20));
  });
});

describe('windowFor', () => {
  it('splits a range into at most the point budget, in whole seconds, never under a minute', () => {
    assert.equal(windowFor(NOW - HOUR, NOW), MIN);
    const every = windowFor(NOW - 365 * DAY, NOW);
    assert.equal(every % 1000, 0);
    // InfluxDB aligns windows to fixed boundaries, so a range can touch one more
    // window than it spans: the span itself must leave room for that one.
    assert.ok(Math.ceil((365 * DAY) / every) <= POINT_BUDGET - 1);
    const fortyDays = windowFor(NOW - 40 * DAY, NOW);
    assert.ok(Math.floor((40 * DAY) / fortyDays) + 1 <= POINT_BUDGET);
  });
});

describe('history start after a clean-up', () => {
  it('is the first poll still stored, not the older attribute row kept for carry-forward', async () => {
    const wear = { attrId: 177, name: 'Wear_Leveling_Count', value: 99, worst: 99, threshold: 0, rawValue: 3, failing: false };
    // The attribute never changes, so its only row is from the first poll, 10 days ago.
    for (let d = 10; d >= 1; d--) recordSmartReading(drive.driveId, { ...reading(NOW - d * DAY, 35), attributes: [wear] });
    await pruneSmartHistory(5, NOW);
    const { influx } = fakeInflux();
    const first = await firstSmartReading(drive, 'Wear_Leveling_Count', deps(influx));
    assert.equal(first, NOW - 5 * DAY);
  });
});

// ─── InfluxDB export off ──────────────────────────────────────────────────────

describe('with the InfluxDB export off', () => {
  const off: ReadDeps = { influx: null, now: () => NOW };

  it('serve a short range from SQLite, even where it predates SQLite history, without a warning', async t => {
    const warn = t.mock.method(console, 'warn', () => {});
    for (let ts = NOW - 2 * DAY; ts < NOW; ts += HOUR) recordSmartReading(drive.driveId, reading(ts, 35));
    const points = await readSmartHistory(drive, 'temperature', '-7d', 'now()', off);
    assert.equal(points.length, 48);
    assert.equal(warn.mock.callCount(), 0);
  });

  it('summarise a long range from SQLite, keeping peaks, without a warning', async t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const spikeAt = NOW - 10 * DAY;
    for (let ts = NOW - 20 * DAY; ts < NOW; ts += 5 * MIN) {
      recordSmartReading(drive.driveId, reading(ts, ts === spikeAt ? 58 : 35));
    }
    const points = await readSmartHistory(drive, 'temperature', '-30d', 'now()', off);
    assert.ok(points.length <= POINT_BUDGET && points.length > POINT_BUDGET / 2, `got ${points.length}`);
    assert.equal(Math.max(...points.map(p => p.peak!)), 58);
    assert.equal(warn.mock.callCount(), 0);
  });

  it('take where history begins from SQLite alone', async t => {
    const warn = t.mock.method(console, 'warn', () => {});
    assert.equal(await firstSmartReading(drive, 'temperature', off), null);
    recordSmartReading(drive.driveId, reading(NOW - 3 * DAY, 35));
    assert.equal(await firstSmartReading(drive, 'temperature', off), NOW - 3 * DAY);
    assert.equal(warn.mock.callCount(), 0);
  });
});
