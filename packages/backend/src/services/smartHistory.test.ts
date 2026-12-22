import '../test/env.js';
import { describe, it, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { SmartAttribute, SmartReading } from '@sectorama/shared';
import { getDb, getSqlite, initDb } from '../db/index.js';
import { scanDisks, registerDrives } from './diskDiscovery.js';
import { getSmartHistory, pruneSmartHistory, recordSmartReading } from './smartHistory.js';
import { runSmartHistoryRetention } from './scheduler.js';
import { getRuntimeSettingsResponse, updateRuntimeSettings } from './settingsService.js';

const MIN = 60_000;
const DAY = 86_400_000;
const T0  = Date.UTC(2026, 0, 10, 0, 0, 0);   // fixed start, well away from the current time
const iso = (ms: number) => new Date(ms).toISOString();

let driveA: number;
let driveB: number;

function attr(attrId: number, name: string, rawValue: number, patch: Partial<SmartAttribute> = {}): SmartAttribute {
  return { attrId, name, value: 100, worst: 100, threshold: 10, rawValue, failing: false, ...patch };
}

function reading(driveId: number, ts: number, attributes: SmartAttribute[], patch: Partial<SmartReading> = {}): SmartReading {
  return {
    driveId,
    timestamp:           iso(ts),
    temperature:         35,
    powerOnHours:        1000,
    powerCycleCount:     10,
    reallocatedSectors:  0,
    pendingSectors:      0,
    uncorrectableErrors: 0,
    healthPassed:        true,
    attributes,
    ...patch,
  };
}

const count = (sql: string, ...args: Array<number | string>): number =>
  getSqlite().prepare<Array<number | string>, number>(sql).pluck().get(...args) ?? 0;

const attrRows = (driveId: number, name: string): number => count(
  'SELECT count(*) FROM smart_attr_history h JOIN smart_attr_names n USING (attr_key) WHERE h.drive_id = ? AND n.name = ?',
  driveId, name,
);

before(async () => {
  initDb();
  await registerDrives(await scanDisks());   // DISK_DISCOVERY_MOCK=true → mock drives
  const all = await getDb().query.drives.findMany();
  driveA = all[0]!.driveId;
  driveB = all[1]!.driveId;
});

beforeEach(() => {
  getSqlite().exec('DELETE FROM smart_attr_history; DELETE FROM smart_reading_history;');
});

// ─── Writing ──────────────────────────────────────────────────────────────────

describe('recordSmartReading', () => {
  it('stores a reading row for every poll and an attribute row only when the attribute changes', () => {
    for (let i = 0; i < 6; i++) {
      recordSmartReading(driveA, reading(driveA, T0 + i * 5 * MIN, [
        attr(5,   'Reallocated_Sector_Ct', 0),
        attr(241, 'Total_LBAs_Written',    1000 + i),
      ]));
    }
    assert.equal(count('SELECT count(*) FROM smart_reading_history WHERE drive_id = ?', driveA), 6);
    assert.equal(attrRows(driveA, 'Reallocated_Sector_Ct'), 1);
    assert.equal(attrRows(driveA, 'Total_LBAs_Written'), 6);
  });

  it('treats a change in any stored field as a change', () => {
    const variants: SmartAttribute[] = [
      attr(1, 'Raw_Read_Error_Rate', 7),
      attr(1, 'Raw_Read_Error_Rate', 7, { value: 99 }),
      attr(1, 'Raw_Read_Error_Rate', 7, { value: 99, worst: 98 }),
      attr(1, 'Raw_Read_Error_Rate', 7, { value: 99, worst: 98, threshold: 44 }),
      attr(1, 'Raw_Read_Error_Rate', 7, { value: 99, worst: 98, threshold: 44, failing: true }),
      attr(1, 'Raw_Read_Error_Rate', 8, { value: 99, worst: 98, threshold: 44, failing: true }),
    ];
    variants.forEach((a, i) => recordSmartReading(driveA, reading(driveA, T0 + i * 5 * MIN, [a])));
    assert.equal(attrRows(driveA, 'Raw_Read_Error_Rate'), variants.length);

    // ...and the same state again is not.
    recordSmartReading(driveA, reading(driveA, T0 + variants.length * 5 * MIN, [variants.at(-1)!]));
    assert.equal(attrRows(driveA, 'Raw_Read_Error_Rate'), variants.length);
  });

  it('keeps one row when the same poll is recorded twice', () => {
    const r = reading(driveA, T0, [attr(9, 'Power_On_Hours_Raw', 5)]);
    recordSmartReading(driveA, r);
    recordSmartReading(driveA, r);
    assert.equal(count('SELECT count(*) FROM smart_reading_history WHERE drive_id = ?', driveA), 1);
    assert.equal(attrRows(driveA, 'Power_On_Hours_Raw'), 1);
  });

  it('tells ATA and NVMe attributes with the same id apart by name', () => {
    recordSmartReading(driveA, reading(driveA, T0, [attr(1, 'Raw_Read_Error_Rate', 11)]));
    recordSmartReading(driveB, reading(driveB, T0, [attr(1, 'Critical Warning', 0)]));
    assert.deepEqual(getSmartHistory(driveA, 'Raw_Read_Error_Rate', iso(T0), iso(T0 + MIN)).map(p => p.rawValue), [11]);
    assert.deepEqual(getSmartHistory(driveB, 'Critical Warning',    iso(T0), iso(T0 + MIN)).map(p => p.rawValue), [0]);
    assert.deepEqual(getSmartHistory(driveB, 'Raw_Read_Error_Rate', iso(T0), iso(T0 + MIN)), []);
  });
});

// ─── Reading ──────────────────────────────────────────────────────────────────

describe('getSmartHistory', () => {
  it('returns one point per poll, carrying an unchanged value forward', () => {
    for (let i = 0; i < 6; i++) {
      recordSmartReading(driveA, reading(driveA, T0 + i * 5 * MIN, [attr(5, 'Reallocated_Sector_Ct', 3, { value: 97 })]));
    }
    const points = getSmartHistory(driveA, 'Reallocated_Sector_Ct', iso(T0), iso(T0 + 60 * MIN));
    assert.equal(points.length, 6);
    assert.deepEqual(points.map(p => p.timestamp), [0, 5, 10, 15, 20, 25].map(m => iso(T0 + m * MIN)));
    assert.deepEqual(points[0], { timestamp: iso(T0), attrId: 5, name: 'Reallocated_Sector_Ct', value: 97, rawValue: 3 });
    assert.ok(points.every(p => p.value === 97 && p.rawValue === 3));
  });

  it('follows changes from the poll at which they happened', () => {
    const raws = [10, 10, 12, 12, 12, 15];
    raws.forEach((raw, i) => recordSmartReading(driveA, reading(driveA, T0 + i * 5 * MIN, [attr(193, 'Load_Cycle_Count', raw)])));
    assert.equal(attrRows(driveA, 'Load_Cycle_Count'), 3);
    const points = getSmartHistory(driveA, 'Load_Cycle_Count', iso(T0), iso(T0 + 60 * MIN));
    assert.deepEqual(points.map(p => p.rawValue), raws);
  });

  it('uses the value that was in effect before the range starts', () => {
    for (let i = 0; i < 6; i++) {
      recordSmartReading(driveA, reading(driveA, T0 + i * 5 * MIN, [attr(5, 'Reallocated_Sector_Ct', 4)]));
    }
    // The only stored row is at T0, outside the queried range.
    const points = getSmartHistory(driveA, 'Reallocated_Sector_Ct', iso(T0 + 10 * MIN), iso(T0 + 60 * MIN));
    assert.deepEqual(points.map(p => p.timestamp), [10, 15, 20, 25].map(m => iso(T0 + m * MIN)));
    assert.ok(points.every(p => p.rawValue === 4));
  });

  it('includes the start of the range and excludes its end', () => {
    for (let i = 0; i < 4; i++) {
      recordSmartReading(driveA, reading(driveA, T0 + i * 5 * MIN, [attr(241, 'Total_LBAs_Written', i)]));
    }
    const points = getSmartHistory(driveA, 'Total_LBAs_Written', iso(T0 + 5 * MIN), iso(T0 + 15 * MIN));
    assert.deepEqual(points.map(p => p.rawValue), [1, 2]);
  });

  it('leaves a gap where a poll did not happen', () => {
    for (const m of [0, 5, 15]) {   // the poll at +10 was skipped (drive in standby)
      recordSmartReading(driveA, reading(driveA, T0 + m * MIN, [attr(5, 'Reallocated_Sector_Ct', 0)]));
    }
    const points = getSmartHistory(driveA, 'Reallocated_Sector_Ct', iso(T0), iso(T0 + 60 * MIN));
    assert.deepEqual(points.map(p => p.timestamp), [0, 5, 15].map(m => iso(T0 + m * MIN)));
  });

  it('stops when the drive no longer reports an attribute and resumes when it returns', () => {
    const kept    = attr(5,   'Reallocated_Sector_Ct', 0);
    const flaky   = attr(188, 'Command_Timeout',       2);
    const reports = [[kept, flaky], [kept, flaky], [kept], [kept], [kept, flaky]];
    reports.forEach((attributes, i) => recordSmartReading(driveA, reading(driveA, T0 + i * 5 * MIN, attributes)));

    const flakyPoints = getSmartHistory(driveA, 'Command_Timeout', iso(T0), iso(T0 + 60 * MIN));
    assert.deepEqual(flakyPoints.map(p => p.timestamp), [0, 5, 20].map(m => iso(T0 + m * MIN)));
    assert.equal(getSmartHistory(driveA, 'Reallocated_Sector_Ct', iso(T0), iso(T0 + 60 * MIN)).length, 5);

    // A range that starts while the attribute is absent has nothing to carry in.
    const later = getSmartHistory(driveA, 'Command_Timeout', iso(T0 + 10 * MIN), iso(T0 + 20 * MIN));
    assert.deepEqual(later, []);
  });

  it('keeps attributes that share a name but not an id apart', () => {
    for (let i = 0; i < 2; i++) {
      recordSmartReading(driveA, reading(driveA, T0 + i * 5 * MIN, [
        attr(170, 'Unknown_Attribute', 1),
        attr(171, 'Unknown_Attribute', 2),
      ]));
    }
    const points = getSmartHistory(driveA, 'Unknown_Attribute', iso(T0), iso(T0 + 60 * MIN));
    assert.deepEqual(points.map(p => [p.attrId, p.rawValue]), [[170, 1], [170, 1], [171, 2], [171, 2]]);
  });

  it('serves temperature, power-on hours and power cycles from the reading rows', () => {
    recordSmartReading(driveA, reading(driveA, T0,           [], { temperature: 31, powerOnHours: 500, powerCycleCount: 7 }));
    recordSmartReading(driveA, reading(driveA, T0 + 5 * MIN, [], { temperature: null, powerOnHours: 500, powerCycleCount: null }));
    recordSmartReading(driveA, reading(driveA, T0 + 10 * MIN, [], { temperature: 33, powerOnHours: 501, powerCycleCount: 8 }));
    const range = [iso(T0), iso(T0 + 60 * MIN)] as const;

    // No attribute name means temperature; a poll without a value is skipped, not reported as 0.
    assert.deepEqual(getSmartHistory(driveA, null, ...range), [
      { timestamp: iso(T0),            attrId: 0, name: 'temperature', value: 31, rawValue: 31 },
      { timestamp: iso(T0 + 10 * MIN), attrId: 0, name: 'temperature', value: 33, rawValue: 33 },
    ]);
    assert.deepEqual(getSmartHistory(driveA, 'temperature', ...range).map(p => p.value), [31, 33]);
    assert.deepEqual(getSmartHistory(driveA, 'Power_On_Hours', ...range).map(p => p.value), [500, 500, 501]);
    assert.deepEqual(getSmartHistory(driveA, 'Power_Cycle_Count', ...range).map(p => [p.name, p.value]), [
      ['Power_Cycle_Count', 7], ['Power_Cycle_Count', 8],
    ]);
  });

  it('does not mix drives', () => {
    recordSmartReading(driveA, reading(driveA, T0, [attr(5, 'Reallocated_Sector_Ct', 1)], { temperature: 30 }));
    recordSmartReading(driveB, reading(driveB, T0, [attr(5, 'Reallocated_Sector_Ct', 9)], { temperature: 40 }));
    const range = [iso(T0), iso(T0 + MIN)] as const;
    assert.deepEqual(getSmartHistory(driveA, 'Reallocated_Sector_Ct', ...range).map(p => p.rawValue), [1]);
    assert.deepEqual(getSmartHistory(driveB, 'Reallocated_Sector_Ct', ...range).map(p => p.rawValue), [9]);
    assert.deepEqual(getSmartHistory(driveB, null, ...range).map(p => p.value), [40]);
  });

  it('returns nothing for an unknown attribute, an unknown drive or an empty range', () => {
    recordSmartReading(driveA, reading(driveA, T0, [attr(5, 'Reallocated_Sector_Ct', 1)]));
    assert.deepEqual(getSmartHistory(driveA, 'No_Such_Attribute', iso(T0), iso(T0 + MIN)), []);
    assert.deepEqual(getSmartHistory(99999, 'Reallocated_Sector_Ct', iso(T0), iso(T0 + MIN)), []);
    assert.deepEqual(getSmartHistory(driveA, 'Reallocated_Sector_Ct', iso(T0 + MIN), iso(T0)), []);
    // Names that exist on Object.prototype are attribute names like any other.
    assert.deepEqual(getSmartHistory(driveA, 'constructor', iso(T0), iso(T0 + MIN)), []);
  });

  it('resolves relative bounds against the current time', () => {
    const recent = Date.now() - 10 * MIN;
    recordSmartReading(driveA, reading(driveA, recent,         [attr(5, 'Reallocated_Sector_Ct', 1)]));
    recordSmartReading(driveA, reading(driveA, T0 - 400 * DAY, [attr(5, 'Reallocated_Sector_Ct', 1)]));
    assert.deepEqual(getSmartHistory(driveA, 'Reallocated_Sector_Ct', '-7d', 'now()').map(p => p.timestamp), [iso(recent)]);
    assert.deepEqual(getSmartHistory(driveA, 'Reallocated_Sector_Ct', '-5m', 'now()'), []);
  });
});

// ─── Retention ────────────────────────────────────────────────────────────────

describe('pruneSmartHistory', () => {
  /** Ten daily polls: one attribute that never changes, one that changes daily, one that ends after day 2. */
  function tenDays(driveId: number): void {
    for (let d = 0; d < 10; d++) {
      const attributes = [
        attr(5,   'Reallocated_Sector_Ct', 0),
        attr(241, 'Total_LBAs_Written',    d),
      ];
      if (d <= 2) attributes.push(attr(188, 'Command_Timeout', 1));
      recordSmartReading(driveId, reading(driveId, T0 + d * DAY, attributes));
    }
  }
  const NOW = T0 + 10 * DAY;

  it('removes what is older than the retention and keeps what the remaining polls still need', async () => {
    tenDays(driveA);
    const removed = await pruneSmartHistory(3, NOW);   // cutoff: day 7

    assert.equal(count('SELECT count(*) FROM smart_reading_history WHERE drive_id = ?', driveA), 3);
    assert.equal(count('SELECT min(ts) FROM smart_reading_history WHERE drive_id = ?', driveA), T0 + 7 * DAY);
    assert.equal(removed.readings, 7);

    // The changing attribute keeps days 7-9; the constant one keeps its single row from day 0,
    // because that row is still the value on day 7.
    assert.equal(attrRows(driveA, 'Total_LBAs_Written'), 3);
    assert.equal(attrRows(driveA, 'Reallocated_Sector_Ct'), 1);
    assert.equal(removed.attributes, 7 + 2);   // seven Total_LBAs_Written rows, plus Command_Timeout's value and end marker

    const range = [iso(T0), iso(NOW)] as const;
    assert.deepEqual(getSmartHistory(driveA, 'Reallocated_Sector_Ct', ...range).map(p => p.timestamp), [7, 8, 9].map(d => iso(T0 + d * DAY)));
    assert.deepEqual(getSmartHistory(driveA, 'Total_LBAs_Written', ...range).map(p => p.rawValue), [7, 8, 9]);
  });

  it('drops a series that ended before the retained window', async () => {
    tenDays(driveA);
    assert.equal(attrRows(driveA, 'Command_Timeout'), 2);   // the value, and the end marker on day 3
    await pruneSmartHistory(3, NOW);
    assert.equal(attrRows(driveA, 'Command_Timeout'), 0);
  });

  it('is repeatable and leaves other drives to their own cutoff', async () => {
    tenDays(driveA);
    recordSmartReading(driveB, reading(driveB, T0 + 9 * DAY, [attr(5, 'Reallocated_Sector_Ct', 2)]));
    await pruneSmartHistory(3, NOW);
    const again = await pruneSmartHistory(3, NOW);
    assert.deepEqual(again, { readings: 0, attributes: 0 });
    assert.equal(count('SELECT count(*) FROM smart_reading_history WHERE drive_id = ?', driveB), 1);
    assert.equal(attrRows(driveB, 'Reallocated_Sector_Ct'), 1);
  });

  it('keeps everything when the retention is 0', async () => {
    tenDays(driveA);
    assert.deepEqual(await pruneSmartHistory(0, NOW), { readings: 0, attributes: 0 });
    assert.equal(count('SELECT count(*) FROM smart_reading_history WHERE drive_id = ?', driveA), 10);
    assert.equal(attrRows(driveA, 'Total_LBAs_Written'), 10);
  });

  it('keeps recording correctly after a clean-up', async () => {
    tenDays(driveA);
    await pruneSmartHistory(3, NOW);
    // Unchanged since day 0: still no new row. Changed: one new row.
    recordSmartReading(driveA, reading(driveA, NOW, [attr(5, 'Reallocated_Sector_Ct', 0), attr(241, 'Total_LBAs_Written', 10)]));
    assert.equal(attrRows(driveA, 'Reallocated_Sector_Ct'), 1);
    assert.equal(attrRows(driveA, 'Total_LBAs_Written'), 4);
  });
});

describe('scheduled SMART history clean-up', () => {
  // The clean-up measures age from the current time, so these polls do too.
  const AGES_IN_DAYS = [400, 40, 1];

  function pollsAtAges(driveId: number): void {
    const now = Date.now();
    AGES_IN_DAYS.forEach((age, i) => {
      recordSmartReading(driveId, reading(driveId, now - age * DAY, [attr(241, 'Total_LBAs_Written', i)]));
    });
  }
  const readingAges = (driveId: number): number[] => {
    const now = Date.now();
    return getSqlite()
      .prepare<[number], number>('SELECT ts FROM smart_reading_history WHERE drive_id = ? ORDER BY ts')
      .pluck()
      .all(driveId)
      .map(ts => Math.round((now - ts) / DAY));
  };

  afterEach(() => {
    delete process.env['SMART_HISTORY_RETENTION_DAYS'];
    updateRuntimeSettings({ smartHistory: { retentionDays: 0 } });
  });

  it('keeps everything by default', async () => {
    const { settings, defaults, managedByEnv } = getRuntimeSettingsResponse();
    assert.equal(defaults.smartHistory.retentionDays, 0);
    assert.equal(settings.smartHistory.retentionDays, 0);
    assert.deepEqual(managedByEnv, {});

    pollsAtAges(driveA);
    await runSmartHistoryRetention('test');
    assert.deepEqual(readingAges(driveA), AGES_IN_DAYS);
    assert.equal(attrRows(driveA, 'Total_LBAs_Written'), AGES_IN_DAYS.length);
  });

  it('still removes older history when a limit is saved', async () => {
    updateRuntimeSettings({ smartHistory: { retentionDays: 30 } });
    pollsAtAges(driveA);
    await runSmartHistoryRetention('test');
    assert.deepEqual(readingAges(driveA), [1]);
    // The 40-day-old value is still the one in effect at the cutoff, so it stays; the 400-day-old one goes.
    assert.equal(attrRows(driveA, 'Total_LBAs_Written'), 2);
  });

  it('follows a limit pinned by SMART_HISTORY_RETENTION_DAYS', async () => {
    process.env['SMART_HISTORY_RETENTION_DAYS'] = '100';
    pollsAtAges(driveA);
    await runSmartHistoryRetention('test');
    assert.deepEqual(readingAges(driveA), [40, 1]);
  });
});
