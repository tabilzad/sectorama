import '../test/env.js';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { InfluxDB, Point, createTextDecoderCombiner, type ClientOptions, type Transport } from '@influxdata/influxdb-client';
import {
  InfluxDisabledError,
  deleteInfluxData,
  getQueryApi,
  getWriteApi,
  influxClientLogger,
  influxEnabled,
  overrideInfluxForTests,
} from './influx.js';

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

/** A client constructor that records every client it is asked for. */
function recordingFactory(transport?: Transport) {
  const created: ClientOptions[] = [];
  const createClient = (options: ClientOptions) => {
    created.push(options);
    return new InfluxDB(transport ? { ...options, transport } : options);
  };
  return { created, createClient };
}

describe('InfluxDB client with the export off', () => {
  it('is never created: writes, reads and deletes are refused before anything connects', async t => {
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
    const factory = recordingFactory();
    restore = overrideInfluxForTests({ enabled: false, createClient: factory.createClient });

    assert.equal(influxEnabled(), false);
    assert.throws(() => getWriteApi(), InfluxDisabledError);
    assert.throws(() => getQueryApi(), InfluxDisabledError);
    await assert.rejects(deleteInfluxData('benchmark_points', { run_id: '1' }), InfluxDisabledError);
    assert.deepEqual(factory.created, []);
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it('is created with the configured URL and token once the export is on', () => {
    const factory = recordingFactory();
    restore = overrideInfluxForTests({ enabled: true, createClient: factory.createClient });
    getWriteApi();
    getQueryApi();
    assert.deepEqual(factory.created, [{ url: 'http://127.0.0.1:9', token: 'test-token' }]);
  });
});

describe('InfluxDB client logging', () => {
  it('drops the per-attempt write failures and keeps anything else on one line', t => {
    const warn  = t.mock.method(console, 'warn',  () => {});
    const error = t.mock.method(console, 'error', () => {});
    const failure = new Error('connect ECONNREFUSED 127.0.0.1:8086');

    influxClientLogger.warn('Write to InfluxDB failed (attempt: 1).', failure);
    influxClientLogger.error('Write to InfluxDB failed (attempt: 6).', new Error('Max retry time exceeded.'));
    influxClientLogger.error('Write to InfluxDB failed.', failure);
    assert.equal(warn.mock.callCount() + error.mock.callCount(), 0);

    influxClientLogger.error('Retry buffer closed with 3 items that were not written to InfluxDB!', null);
    influxClientLogger.warn("Please remove '/api/v2' context path from InfluxDB base url");
    assert.deepEqual(error.mock.calls.map(c => c.arguments), [
      ['[influx] Retry buffer closed with 3 items that were not written to InfluxDB!'],
    ]);
    assert.deepEqual(warn.mock.calls.map(c => c.arguments), [
      ["[influx] Please remove '/api/v2' context path from InfluxDB base url"],
    ]);
  });

  it('leaves a failed write to the caller: the flush rejects and the client logs nothing itself', async t => {
    const warn  = t.mock.method(console, 'warn',  () => {});
    const error = t.mock.method(console, 'error', () => {});
    const refusing: Transport = {
      send(_path, _body, _options, callbacks) {
        callbacks?.error?.(new Error('connect ECONNREFUSED 127.0.0.1:9'));
      },
      request:       async () => { throw new Error('not used'); },
      iterate:       () => { throw new Error('not used'); },
      chunkCombiner: createTextDecoderCombiner(),
    };
    restore = overrideInfluxForTests({ enabled: true, createClient: recordingFactory(refusing).createClient });

    const writeApi = getWriteApi();
    writeApi.writePoint(new Point('smart_readings').tag('serial', 'S1').floatField('temperature', 35));
    await assert.rejects(writeApi.flush(), /ECONNREFUSED/);
    assert.equal(warn.mock.callCount() + error.mock.callCount(), 0, 'no per-attempt warning or stack trace');
    // restore() disposes of the write API, which cancels the retry the client scheduled.
  });
});
