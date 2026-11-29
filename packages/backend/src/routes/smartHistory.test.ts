import '../test/env.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { SmartAttribute, SmartReading } from '@sectorama/shared';
import { buildApp } from '../app.js';
import { getDb, initDb } from '../db/index.js';
import { scanDisks, registerDrives } from '../services/diskDiscovery.js';
import { recordSmartReading } from '../services/smartHistory.js';

/**
 * The SMART history endpoint is served from SQLite. The test environment
 * points InfluxDB at an unroutable address, so these requests also show that
 * the endpoint does not depend on it.
 */
let app: FastifyInstance;
let driveId: number;

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

function reading(ts: number, temperature: number, attributes: SmartAttribute[] = []): SmartReading {
  return {
    driveId,
    timestamp:           iso(ts),
    temperature,
    powerOnHours:        100,
    powerCycleCount:     5,
    reallocatedSectors:  0,
    pendingSectors:      0,
    uncorrectableErrors: 0,
    healthPassed:        true,
    attributes,
  };
}

const wear = (rawValue: number): SmartAttribute =>
  ({ attrId: 177, name: 'Wear_Leveling_Count', value: 99, worst: 99, threshold: 0, rawValue, failing: false });

type Point = { timestamp: string; attrId: number; name: string; value: number; rawValue: number };

async function history(query: string): Promise<Point[]> {
  const res = await app.inject({ method: 'GET', url: `/api/v1/disks/${driveId}/smart/history${query}` });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as Point[];
}

before(async () => {
  initDb();
  await registerDrives(await scanDisks());   // DISK_DISCOVERY_MOCK=true → mock drives
  driveId = (await getDb().query.drives.findFirst())!.driveId;
  app = await buildApp({ logger: false });
  await app.ready();
});

after(async () => {
  await app.close();
});

describe('GET /api/v1/disks/:driveId/smart/history', () => {
  it('returns the temperature of the last seven days by default', async () => {
    const now = Date.now();
    recordSmartReading(driveId, reading(now - 9 * 24 * 60 * MIN, 30));   // older than the default range
    recordSmartReading(driveId, reading(now - 20 * MIN, 36));
    recordSmartReading(driveId, reading(now - 10 * MIN, 37));

    assert.deepEqual(await history(''), [
      { timestamp: iso(now - 20 * MIN), attrId: 0, name: 'temperature', value: 36, rawValue: 36 },
      { timestamp: iso(now - 10 * MIN), attrId: 0, name: 'temperature', value: 37, rawValue: 37 },
    ]);
    assert.equal((await history('?from=-30d')).length, 3);
  });

  it('returns an attribute as one point per poll between explicit bounds', async () => {
    const t0 = Date.UTC(2026, 1, 1, 0, 0, 0);
    [4, 4, 4, 5].forEach((raw, i) => recordSmartReading(driveId, reading(t0 + i * 5 * MIN, 35, [wear(raw)])));

    const qs = `?attr=Wear_Leveling_Count&from=${encodeURIComponent(iso(t0 + 5 * MIN))}&to=${encodeURIComponent(iso(t0 + 60 * MIN))}`;
    assert.deepEqual(await history(qs), [
      { timestamp: iso(t0 + 5 * MIN),  attrId: 177, name: 'Wear_Leveling_Count', value: 99, rawValue: 4 },
      { timestamp: iso(t0 + 10 * MIN), attrId: 177, name: 'Wear_Leveling_Count', value: 99, rawValue: 4 },
      { timestamp: iso(t0 + 15 * MIN), attrId: 177, name: 'Wear_Leveling_Count', value: 99, rawValue: 5 },
    ]);
  });

  it('answers 400 for a well-formed bound that is not a real date', async () => {
    const res = await app.inject({
      method: 'GET',
      url:    `/api/v1/disks/${driveId}/smart/history?from=${encodeURIComponent('2026-13-45T99:99:99Z')}`,
    });
    assert.equal(res.statusCode, 400);
    assert.match((JSON.parse(res.body) as { error: string }).error, /Invalid time bound/);
  });

  it('returns an empty list for an attribute the drive never reported', async () => {
    assert.deepEqual(await history('?attr=Never_Reported'), []);
  });
});

describe('GET /api/v1/disks/:driveId/smart/history/first', () => {
  const first = async (query: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/disks/${driveId}/smart/history/first${query}` });
    assert.equal(res.statusCode, 200, res.body);
    return JSON.parse(res.body) as { firstReadingAt: string | null };
  };

  it('says when the drive\'s history of an attribute begins, from SQLite while InfluxDB is unreachable', async () => {
    const { firstReadingAt } = await first('?attr=Wear_Leveling_Count');
    assert.ok(firstReadingAt !== null && !Number.isNaN(Date.parse(firstReadingAt)));
  });

  it('answers null for an attribute the drive never reported', async () => {
    assert.deepEqual(await first('?attr=Never_Reported'), { firstReadingAt: null });
  });

  it('answers 404 for an unknown drive', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/disks/999999/smart/history/first' });
    assert.equal(res.statusCode, 404);
  });
});
