import {
  InfluxDB,
  setLogger,
  type ClientOptions,
  type Logger,
  type QueryApi,
  type WriteApi,
} from '@influxdata/influxdb-client';
import { config } from '../config.js';
import { deletePredicate } from './flux.js';

/**
 * The optional InfluxDB export. It is on only when INFLUXDB_URL and
 * INFLUXDB_TOKEN are both set (see parseInfluxConfig in config.ts). While it
 * is off no client is created, so nothing ever connects to InfluxDB: callers
 * check influxEnabled() and skip their copy, delete or read, and
 * getWriteApi/getQueryApi refuse as a last line of defence.
 */

/** Tags the write API adds to every point. Part of what dashboards built on the export rely on. */
export const DEFAULT_TAGS: Readonly<Record<string, string>> = { app: 'sectorama' };

/** Thrown when InfluxDB is asked for while the export is off. */
export class InfluxDisabledError extends Error {
  constructor() {
    super('the InfluxDB export is off (INFLUXDB_URL or INFLUXDB_TOKEN is not set)');
    this.name = 'InfluxDisabledError';
  }
}

type ClientFactory = (options: ClientOptions) => InfluxDB;

let enabled: boolean          = config.influx.enabled;
let createClient: ClientFactory = options => new InfluxDB(options);

let _client: InfluxDB | null = null;
let _writeApi: WriteApi | null = null;
let _queryApi: QueryApi | null = null;

/** Whether the export is on. When false, nothing is written to, deleted from or read from InfluxDB. */
export function influxEnabled(): boolean {
  return enabled;
}

/**
 * The client library reports every failed write attempt, retries included,
 * as a warning carrying the error's whole stack: with InfluxDB down, several
 * multi-line entries per SMART poll. The code that asked for the write gets
 * the same error and reports it itself (the SMART copy through a throttled
 * log, the benchmark copy with one line per curve or profile copy), so those
 * lines are dropped here.
 * Anything else the library reports is kept, on one line.
 */
export const influxClientLogger: Logger = {
  error(message, err) {
    if (!isWriteAttempt(message)) console.error(clientLine(message, err));
  },
  warn(message, err) {
    if (!isWriteAttempt(message)) console.warn(clientLine(message, err));
  },
};

function isWriteAttempt(message: string): boolean {
  return message.startsWith('Write to InfluxDB failed');
}

function clientLine(message: string, err: unknown): string {
  if (err === undefined || err === null || err === '') return `[influx] ${message}`;
  return `[influx] ${message} ${err instanceof Error ? err.message : String(err)}`;
}

function getClient(): InfluxDB {
  if (!enabled) throw new InfluxDisabledError();
  if (!_client) {
    setLogger(influxClientLogger);
    _client = createClient({ url: config.influx.url, token: config.influx.token });
  }
  return _client;
}

export function getWriteApi(): WriteApi {
  if (!_writeApi) {
    _writeApi = getClient().getWriteApi(config.influx.org, config.influx.bucket, 'ms');
    _writeApi.useDefaultTags({ ...DEFAULT_TAGS });
  }
  return _writeApi;
}

export function getQueryApi(): QueryApi {
  if (!_queryApi) {
    _queryApi = getClient().getQueryApi(config.influx.org);
  }
  return _queryApi;
}

/** Flush pending writes */
export async function flushInflux(): Promise<void> {
  if (_writeApi) {
    await _writeApi.flush();
  }
}

/**
 * Turn the export on or off and replace how the client is created, in place
 * of what the environment says. Drops any client created so far. Returns a
 * function that restores the previous state. For tests.
 */
export function overrideInfluxForTests(opts: { enabled?: boolean; createClient?: ClientFactory }): () => void {
  const previous = { enabled, createClient };
  const reset = () => {
    _writeApi?.dispose();
    _client = _writeApi = _queryApi = null;
  };
  reset();
  if (opts.enabled !== undefined) enabled = opts.enabled;
  if (opts.createClient)          createClient = opts.createClient;
  return () => {
    reset();
    ({ enabled, createClient } = previous);
  };
}

/**
 * Delete every point of one measurement whose tags exactly match `tags`.
 * Uses the InfluxDB 2.x /api/v2/delete REST endpoint (no extra SDK package needed).
 * Examples:
 *   deleteInfluxData('benchmark_points', { run_id: '7' })
 *   deleteInfluxData('benchmark_points', { serial: 'MOCK-SSD-001' })
 */
export async function deleteInfluxData(measurement: string, tags: Record<string, string>): Promise<void> {
  if (!enabled) throw new InfluxDisabledError();
  const url = `${config.influx.url}/api/v2/delete` +
    `?org=${encodeURIComponent(config.influx.org)}` +
    `&bucket=${encodeURIComponent(config.influx.bucket)}`;

  const res = await fetch(url, {
    method:  'POST',
    headers: {
      'Authorization': `Token ${config.influx.token}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({
      start:     '1970-01-01T00:00:00Z',
      stop:      '2099-12-31T00:00:00Z',
      predicate: deletePredicate(measurement, tags),
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`InfluxDB delete failed (HTTP ${res.status}): ${text}`);
  }
}
