import '../test/env.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { eq } from 'drizzle-orm';
import type { LiveFeedEvent, SmartUpdatedEvent } from '@sectorama/shared';
import { getDb, getSqlite, initDb } from '../db/index.js';
import { drives } from '../db/schema.js';
import { registerLiveFeed } from '../ws/liveFeed.js';
import { scanDisks, registerDrives } from './diskDiscovery.js';
import { scheduledSmartPoll, setSmartInfluxWriter, type SmartInfluxWriter } from './smartService.js';

/**
 * InfluxDB only receives a copy of each scheduled reading. The writer is
 * replaced with ones that fail the way an unreachable or unauthorised server
 * does (the real client would retry on timers and keep this process alive),
 * and the live feed is checked through an in-process WebSocket.
 */
let app: FastifyInstance;
let driveId: number;
let serial: string;
let realWriter: SmartInfluxWriter;

const refused: SmartInfluxWriter = async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:8086'); };
const working: SmartInfluxWriter = async () => true;

/** Run a scheduled poll, then let the copy it started settle. */
async function pollAndSettle(): Promise<void> {
  await scheduledSmartPoll(driveId);
  await new Promise(resolve => setImmediate(resolve));
}

/**
 * The smart_updated event the live feed sends a client that connects now:
 * broadcast() keeps the last one per drive and replays it on connect.
 */
function replayedSmartUpdate(): Promise<SmartUpdatedEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no smart_updated event within 2 s')), 2000);
    app.injectWS('/ws/live-feed', {}, {
      onInit: socket => socket.on('message', (data: unknown) => {
        const event = JSON.parse(String(data)) as LiveFeedEvent;
        if (event.type === 'smart_updated' && event.driveId === driveId) {
          clearTimeout(timer);
          socket.terminate();
          resolve(event);
        }
      }),
    }).catch(reject);
  });
}

const historyRows = (timestamp: string): number => getSqlite()
  .prepare<[number, number], number>('SELECT count(*) FROM smart_reading_history WHERE drive_id = ? AND ts = ?')
  .pluck()
  .get(driveId, Date.parse(timestamp)) ?? 0;

before(async () => {
  initDb();
  await registerDrives(await scanDisks());   // DISK_DISCOVERY_MOCK=true → mock drives
  const drive = await getDb().query.drives.findFirst({ where: eq(drives.devicePath, '/dev/mock0') });
  assert.ok(drive, 'mock drive registered');
  driveId = drive.driveId;
  serial  = drive.serialNumber;
  realWriter = setSmartInfluxWriter(refused);

  app = Fastify();
  await app.register(websocket);
  registerLiveFeed(app);
  await app.ready();
});

after(async () => {
  setSmartInfluxWriter(realWriter);
  await app.close();
});

describe('scheduled SMART poll with InfluxDB failing', () => {
  it('resolves with the reading, records the history row and updates the live feed', async t => {
    t.mock.method(console, 'warn', () => {});
    const copies: string[] = [];
    setSmartInfluxWriter(async (driveRow, reading) => {
      copies.push(`${driveRow.serialNumber} ${reading.timestamp}`);
      throw new Error('unauthorized access');
    });

    const reading = await scheduledSmartPoll(driveId);
    assert.ok(reading, 'the poll resolves with the reading');
    assert.equal(historyRows(reading.timestamp), 1, 'SQLite history row written');

    const event = await replayedSmartUpdate();
    assert.equal(event.reading.timestamp, reading.timestamp);
    assert.equal(event.temperature, reading.temperature);
    assert.deepEqual(copies, [`${serial} ${reading.timestamp}`], 'the copy was still attempted');
  });

  it('does not wait for the copy to finish', { timeout: 5000 }, async t => {
    t.mock.method(console, 'log', () => {});
    let finish!: (wrote: boolean) => void;
    setSmartInfluxWriter(() => new Promise<boolean>(resolve => { finish = resolve; }));

    const reading = await scheduledSmartPoll(driveId);   // would never resolve if the poll awaited the copy
    assert.ok(reading);
    assert.equal((await replayedSmartUpdate()).reading.timestamp, reading.timestamp);
    finish(true);
    await new Promise(resolve => setImmediate(resolve));
  });

  it('never leaves a rejection unhandled, even from a writer that throws synchronously', async t => {
    t.mock.method(console, 'warn', () => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      setSmartInfluxWriter(() => Promise.reject(new Error('rejected')));
      await pollAndSettle();
      setSmartInfluxWriter(() => { throw new Error('thrown'); });
      await pollAndSettle();
      setSmartInfluxWriter(refused);
      await pollAndSettle();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  });

  it('logs the first failure, stays quiet while InfluxDB stays down, and logs the recovery once', async t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const info = t.mock.method(console, 'log',  () => {});
    const influxLines = (calls: typeof warn.mock.calls) =>
      calls.map(c => String(c.arguments[0])).filter(line => line.includes('SMART readings to InfluxDB'));

    // Start from a working InfluxDB so failures from the tests above do not count.
    setSmartInfluxWriter(working);
    await pollAndSettle();
    warn.mock.resetCalls();
    info.mock.resetCalls();

    setSmartInfluxWriter(refused);
    for (let i = 0; i < 5; i++) await pollAndSettle();
    const warnings = influxLines(warn.mock.calls);
    assert.equal(warnings.length, 1, 'one warning for five failed copies');
    assert.match(warnings[0]!, /failed: connect ECONNREFUSED 127\.0\.0\.1:8086 \(further failures are logged at most every 10 min/);

    // A reading with nothing to send proves nothing about InfluxDB: still down.
    setSmartInfluxWriter(async () => false);
    await pollAndSettle();
    assert.deepEqual(influxLines(info.mock.calls), []);

    setSmartInfluxWriter(working);
    await pollAndSettle();
    await pollAndSettle();
    assert.deepEqual(influxLines(info.mock.calls), [
      '[smartService] copying SMART readings to InfluxDB succeeded again after 5 failure(s)',
    ]);
    assert.equal(influxLines(warn.mock.calls).length, 1);
  });

  it('reports a reading without values as nothing sent, without contacting InfluxDB', async () => {
    const drive = await getDb().query.drives.findFirst({ where: eq(drives.driveId, driveId) });
    assert.ok(drive);
    const wrote = await realWriter(drive, {
      driveId,
      timestamp:           new Date().toISOString(),
      temperature:         null,
      powerOnHours:        null,
      powerCycleCount:     null,
      reallocatedSectors:  null,
      pendingSectors:      null,
      uncorrectableErrors: null,
      healthPassed:        null,
      attributes:          [],
    });
    assert.equal(wrote, false);
  });
});
