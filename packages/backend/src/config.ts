import path from 'path';
import { config as dotenvConfig } from 'dotenv';

// Load root .env in development (no-op in production where env vars are injected)
dotenvConfig({ path: path.resolve(__dirname, '../../../.env') });

function env(key: string, fallback: string): string {
  return process.env[key] ?? fallback;
}

// ─── InfluxDB export ─────────────────────────────────────────────────────────

/**
 * Connection to the optional InfluxDB export. SQLite holds everything the app
 * needs; InfluxDB receives a copy of SMART readings and benchmark results for
 * dashboards built on it, and serves long-range SMART charts while it is on.
 */
export interface InfluxConfig {
  /** True only when both a URL and a token are set. When false, InfluxDB is never contacted. */
  enabled: boolean;
  url:     string;
  token:   string;
  org:     string;
  bucket:  string;
}

/**
 * Read the InfluxDB settings from the environment. Blank counts as unset,
 * because compose files pass an unset variable through as an empty string:
 * the export is on only when INFLUXDB_URL and INFLUXDB_TOKEN both have a value.
 */
export function parseInfluxConfig(source: NodeJS.ProcessEnv): InfluxConfig {
  const value = (key: string): string => (source[key] ?? '').trim();
  const url   = value('INFLUXDB_URL').replace(/\/+$/, '');
  const token = value('INFLUXDB_TOKEN');
  return {
    enabled: url !== '' && token !== '',
    url,
    token,
    org:     value('INFLUXDB_ORG')    || 'sectorama',
    bucket:  value('INFLUXDB_BUCKET') || 'sectorama',
  };
}

/** A URL as it may be logged: any user name and password in it removed. */
function loggableUrl(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1');
}

/**
 * What to log at startup about the export: one line saying whether it is on,
 * and a warning when only one of URL and token is set, which is almost always
 * a mistake. The token is never part of either.
 */
export function describeInfluxConfig(influx: InfluxConfig): { status: string; warning: string | null } {
  const status = influx.enabled
    ? `[influx] InfluxDB export on: copying SMART readings and benchmark results to bucket "${influx.bucket}" ` +
      `(org "${influx.org}") at ${loggableUrl(influx.url)}`
    : '[influx] InfluxDB export off: SMART history and benchmark results are kept in SQLite only ' +
      '(set INFLUXDB_URL and INFLUXDB_TOKEN to copy them to InfluxDB)';

  let warning: string | null = null;
  if (influx.url !== '' && influx.token === '') {
    // The usual cause is a compose stack started without a token, whose bundled
    // InfluxDB then set itself up with a token of its own choosing: any other
    // value would only be refused.
    warning = '[influx] INFLUXDB_URL is set but INFLUXDB_TOKEN is empty, so the InfluxDB export is off. ' +
      'To turn it on, set INFLUXDB_TOKEN to the token the InfluxDB server was set up with ' +
      '(see "InfluxDB export" in the README); or unset INFLUXDB_URL to run without InfluxDB.';
  } else if (influx.url === '' && influx.token !== '') {
    warning = '[influx] INFLUXDB_TOKEN is set but INFLUXDB_URL is empty, so the InfluxDB export is off. ' +
      'Set INFLUXDB_URL to turn it on, or unset INFLUXDB_TOKEN to run without InfluxDB.';
  }
  return { status, warning };
}

// ─── Configuration ───────────────────────────────────────────────────────────

export const config = {
  port:         parseInt(env('PORT', '8888'), 10),
  nodeEnv:      env('NODE_ENV', 'development'),
  isProduction: env('NODE_ENV', 'development') === 'production',

  sqlite: {
    path: env('SQLITE_PATH', path.resolve(process.cwd(), 'sectorama.db')),
  },

  /** Optional export: off unless INFLUXDB_URL and INFLUXDB_TOKEN are both set. */
  influx: parseInfluxConfig(process.env),

  // SMART_POLL_INTERVAL_MINUTES, SMART_POLL_CONCURRENCY, BENCHMARK_NUM_POINTS and
  // TEMPERATURE_ALERT_THRESHOLD_CELSIUS are runtime settings: see
  // services/settingsService.ts, which reads them lazily so the Settings page
  // can report which values the environment has pinned.

  disk: {
    mock: env('DISK_DISCOVERY_MOCK', 'false') === 'true',
  },

  storage: {
    /** Filesystems mounted under this path are measured for the dashboard's used/free figures. */
    mountRoot:       env('STORAGE_MOUNT_ROOT', '/mnt'),
    /** Directory holding Unraid's disks.ini; when readable it replaces mount scanning. */
    unraidEmhttpDir: env('UNRAID_EMHTTP_DIR', '/var/local/emhttp'),
  },

  paths: {
    /** Built React SPA — served as static files by Fastify */
    public: env('PUBLIC_PATH', path.resolve(process.cwd(), 'public')),
  },
} as const;
