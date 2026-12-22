import '../test/env.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { InfluxDB, createTextDecoderCombiner, type Point, type Transport } from '@influxdata/influxdb-client';
import type { ProfileResult, SmartReading } from '@sectorama/shared';
import type { DriveRow } from './schema.js';
import { getSqlite, initDb } from './index.js';
import { DEFAULT_TAGS, overrideInfluxForTests } from './influx.js';
import { benchmarkCurvePoints, benchmarkProfilePoints, smartReadingPoints } from './influxPoints.js';
import { setSmartInfluxWriter } from '../services/smartService.js';
import { registerDrives, scanDisks } from '../services/diskDiscovery.js';
import { createRun, executeBenchmark } from '../services/benchmarkEngine.js';

/**
 * The InfluxDB export's contract with dashboards built on it: measurement
 * names, tag keys and field keys (with their types). A failure here means a
 * change would break existing Grafana panels and queries. Change these
 * expectations only together with a release note telling users to update
 * their dashboards.
 */

type FieldType = 'float' | 'integer' | 'boolean' | 'string';

interface Shape {
  measurement: string;
  tags:        Record<string, string>;
  fields:      Record<string, FieldType>;
  timestamp:   string | undefined;
}

/** Split on a separator that is not escaped with a backslash. */
function splitUnescaped(text: string, separator: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\' && i + 1 < text.length) { current += c + text[i + 1]; i++; continue; }
    if (c === separator) { parts.push(current); current = ''; continue; }
    current += c;
  }
  parts.push(current);
  return parts;
}

const unescape = (text: string) => text.replace(/\\(.)/g, '$1');

function fieldType(value: string): FieldType {
  if (/^-?\d+i$/.test(value))          return 'integer';
  if (/^(T|F|true|false)$/.test(value)) return 'boolean';
  if (value.startsWith('"'))           return 'string';
  return 'float';
}

/** Parse one line of line protocol (the app writes no string fields, so no quoted spaces). */
function parseLine(line: string): Shape {
  const [head, fieldPart, timestamp] = splitUnescaped(line, ' ');
  const [measurement, ...tagPairs] = splitUnescaped(head!, ',');
  const tags: Record<string, string> = {};
  for (const pair of tagPairs) {
    const [key, value] = splitUnescaped(pair, '=');
    tags[unescape(key!)] = unescape(value!);
  }
  const fields: Record<string, FieldType> = {};
  for (const pair of splitUnescaped(fieldPart!, ',')) {
    const [key, value] = splitUnescaped(pair, '=');
    fields[unescape(key!)] = fieldType(value!);
  }
  return { measurement: unescape(measurement!), tags, fields, timestamp };
}

/** The points as the write API serialises them: with its default tags, timestamps in milliseconds. */
const written = (points: Point[]): Shape[] =>
  points.map(p => parseLine(p.toLineProtocol({ defaultTags: { ...DEFAULT_TAGS }, convertTime: t => String(t) })!));

const DRIVE: Pick<DriveRow, 'serialNumber' | 'vendor' | 'model' | 'devicePath'> = {
  serialNumber: 'WD-WX12345678', vendor: 'Western Digital Red', model: 'WDC WD40EFRX-68N32N0', devicePath: '/dev/sdb',
};

const TS = Date.UTC(2026, 11, 1, 12, 0, 0);

const READING: SmartReading = {
  driveId:             1,
  timestamp:           new Date(TS).toISOString(),
  temperature:         36,
  powerOnHours:        8760,
  powerCycleCount:     120,
  reallocatedSectors:  0,
  pendingSectors:      0,
  uncorrectableErrors: 0,
  healthPassed:        true,
  attributes: [
    { attrId: 5, name: 'Reallocated_Sector_Ct', value: 200, worst: 200, threshold: 140, rawValue: 0, failing: false },
  ],
};

const SMART_READINGS: Omit<Shape, 'timestamp'> = {
  measurement: 'smart_readings',
  tags: {
    app: 'sectorama', serial: 'WD-WX12345678', vendor: 'Western Digital Red', model: 'WDC WD40EFRX-68N32N0', device: '/dev/sdb',
  },
  fields: {
    temperature:          'float',
    power_on_hours:       'integer',
    power_cycle_count:    'integer',
    reallocated_sectors:  'integer',
    pending_sectors:      'integer',
    uncorrectable_errors: 'integer',
    health_passed:        'boolean',
  },
};

const SMART_ATTRIBUTES: Omit<Shape, 'timestamp'> = {
  measurement: 'smart_attributes',
  tags:   { app: 'sectorama', serial: 'WD-WX12345678', attr_id: '5', attr_name: 'Reallocated_Sector_Ct' },
  fields: { value: 'integer', worst: 'integer', threshold: 'integer', raw_value: 'integer', failing: 'boolean' },
};

const withoutTimestamp = ({ timestamp: _t, ...rest }: Shape) => rest;

describe('InfluxDB export contract', () => {
  it('writes a SMART reading as smart_readings and its attributes as smart_attributes', () => {
    const shapes = written(smartReadingPoints(DRIVE, READING));
    assert.deepEqual(shapes.map(withoutTimestamp), [SMART_READINGS, SMART_ATTRIBUTES]);
    assert.deepEqual(shapes.map(s => s.timestamp), [String(TS), String(TS)]);
  });

  it('leaves out values a reading does not have, and sends nothing for a reading without any', () => {
    const partial = written(smartReadingPoints(DRIVE, { ...READING, temperature: null, healthPassed: null, attributes: [] }));
    assert.deepEqual(Object.keys(partial[0]!.fields).sort(),
      ['pending_sectors', 'power_cycle_count', 'power_on_hours', 'reallocated_sectors', 'uncorrectable_errors']);

    const empty = smartReadingPoints(DRIVE, {
      ...READING, temperature: null, powerOnHours: null, powerCycleCount: null, reallocatedSectors: null,
      pendingSectors: null, uncorrectableErrors: null, healthPassed: null, attributes: [],
    });
    assert.deepEqual(empty, []);
  });

  it('writes a position curve as benchmark_points, a millisecond apart', () => {
    const run = { serial: 'S3Z1NB0K123456', runId: 42, driveType: 'SSD' };
    const shapes = written(benchmarkCurvePoints(
      [{ position: 0, speedBps: 550e6 }, { position: 4096, speedBps: 540.5e6 }], run, TS));
    for (const shape of shapes) {
      assert.deepEqual(withoutTimestamp(shape), {
        measurement: 'benchmark_points',
        tags:   { app: 'sectorama', serial: 'S3Z1NB0K123456', run_id: '42', drive_type: 'SSD' },
        fields: { position: 'integer', speed_bps: 'float' },
      });
    }
    assert.deepEqual(shapes.map(s => s.timestamp), [String(TS), String(TS + 1)]);
  });

  it('writes fio profile results as benchmark_profiles, one per profile', () => {
    const result: ProfileResult = {
      profile: 'rnd_4k_qd32', bwBps: 4e8, iops: 97656, latMeanNs: 320000,
      latP50Ns: 300000, latP95Ns: 450000, latP99Ns: 600000, latP999Ns: 900000,
    };
    const shapes = written(benchmarkProfilePoints([result, { ...result, profile: 'seq_1m_qd1' }],
      { serial: 'S3Z1NB0K123456', runId: 42, driveType: 'NVMe' }, TS));
    assert.deepEqual(shapes.map(s => s.tags['profile']), ['rnd_4k_qd32', 'seq_1m_qd1']);
    assert.deepEqual(withoutTimestamp(shapes[0]!), {
      measurement: 'benchmark_profiles',
      tags:   { app: 'sectorama', serial: 'S3Z1NB0K123456', run_id: '42', drive_type: 'NVMe', profile: 'rnd_4k_qd32' },
      fields: {
        bw_bps: 'float', iops: 'float', lat_mean_ns: 'float',
        lat_p50_ns: 'float', lat_p95_ns: 'float', lat_p99_ns: 'float', lat_p999_ns: 'float',
      },
    });
    assert.deepEqual(shapes.map(s => s.timestamp), [String(TS), String(TS + 1)]);
  });
});

/** Turn the export on with a client whose writes are recorded and answered 204 instead of being sent. */
function recordWrites(): { sent: { path: string; body: string }[]; restore: () => void } {
  const sent: { path: string; body: string }[] = [];
  const transport: Transport = {
    send(path, body, _options, callbacks) {
      sent.push({ path, body });
      callbacks?.responseStarted?.({}, 204);
      callbacks?.complete?.();
    },
    request:       async () => { throw new Error('not used'); },
    iterate:       () => { throw new Error('not used'); },
    chunkCombiner: createTextDecoderCombiner(),
  };
  const restore = overrideInfluxForTests({ enabled: true, createClient: options => new InfluxDB({ ...options, transport }) });
  return { sent, restore };
}

const WRITE_PATH = '/api/v2/write?org=sectorama&bucket=sectorama&precision=ms';

describe('the SMART copy as sent by the client', () => {
  let restore: (() => void) | null = null;
  after(() => restore?.());

  it('goes to the configured bucket at millisecond precision, with the same points and the app tag', async () => {
    const recorder = recordWrites();
    const sent = recorder.sent;
    restore = recorder.restore;

    // setSmartInfluxWriter hands back the writer in use, which is the real one here.
    const realWriter = setSmartInfluxWriter(async () => true);
    setSmartInfluxWriter(realWriter);
    assert.equal(await realWriter(DRIVE as DriveRow, READING), true);

    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.path, WRITE_PATH);
    const shapes = sent[0]!.body.split('\n').map(parseLine);
    assert.deepEqual(shapes.map(withoutTimestamp), [SMART_READINGS, SMART_ATTRIBUTES]);
    assert.deepEqual(shapes.map(s => s.timestamp), [String(TS), String(TS)]);
  });
});

describe('the benchmark copy as sent by the client', () => {
  let restore: (() => void) | null = null;
  after(() => restore?.());

  it('sends the curve and the profile results of a run as the points above, with the app tag', { timeout: 20_000 }, async t => {
    t.mock.method(console, 'log', () => {});
    initDb();
    await registerDrives(await scanDisks());   // DISK_DISCOVERY_MOCK=true → mock drives
    const drive = getSqlite()
      .prepare<[], { drive_id: number; serial_number: string; type: string }>(
        'SELECT drive_id, serial_number, type FROM drives ORDER BY drive_id LIMIT 1')
      .get()!;
    const recorder = recordWrites();
    restore = recorder.restore;

    const runId = await createRun(drive.drive_id, 2, 'manual');
    const startTs = Date.parse(getSqlite()
      .prepare<[number], string>('SELECT started_at FROM benchmark_runs WHERE run_id = ?').pluck().get(runId)!);
    await executeBenchmark(runId);
    // The copies are not awaited by the run: give the last one a moment to be sent.
    for (let i = 0; i < 100 && recorder.sent.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));

    assert.deepEqual(recorder.sent.map(s => s.path), [WRITE_PATH, WRITE_PATH]);
    const [curve, profiles] = recorder.sent.map(s => s.body.split('\n').map(parseLine));
    const runTags = { app: 'sectorama', serial: drive.serial_number, run_id: String(runId), drive_type: drive.type };

    assert.deepEqual(curve!.map(withoutTimestamp), Array(2).fill({
      measurement: 'benchmark_points',
      tags:        runTags,
      fields:      { position: 'integer', speed_bps: 'float' },
    }));
    assert.deepEqual(curve!.map(s => s.timestamp), [String(startTs), String(startTs + 1)]);

    assert.equal(profiles!.length, 4);
    for (const shape of profiles!) {
      assert.deepEqual(withoutTimestamp(shape), {
        measurement: 'benchmark_profiles',
        tags:        { ...runTags, profile: shape.tags['profile']! },
        fields:      {
          bw_bps: 'float', iops: 'float', lat_mean_ns: 'float',
          lat_p50_ns: 'float', lat_p95_ns: 'float', lat_p99_ns: 'float', lat_p999_ns: 'float',
        },
      });
    }
    assert.deepEqual(profiles!.map(s => s.tags['profile']), ['seq_1m_qd1', 'seq_1m_qd32', 'rnd_4k_qd1', 'rnd_4k_qd32']);
    // Profile points start a second past the curve's, one millisecond apart.
    assert.deepEqual(profiles!.map(s => s.timestamp), [0, 1, 2, 3].map(i => String(startTs + 2 + 1000 + i)));
  });
});
