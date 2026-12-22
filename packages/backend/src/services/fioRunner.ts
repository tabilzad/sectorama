import { spawn } from 'child_process';

export type FioRwMode    = 'read' | 'randread';
export type FioIoEngine  = 'psync' | 'libaio' | 'io_uring';

export interface FioJobParams {
  /** Block device or file path (e.g. /dev/sda). */
  devicePath:     string;
  /** I/O access pattern. */
  rwMode:         FioRwMode;
  /** Block size in bytes (e.g. 4096, 1_048_576). */
  blockSizeBytes: number;
  /** Number of concurrent I/Os in flight per job. */
  iodepth:        number;
  /** Number of parallel job processes (merged via --group_reporting). */
  numjobs:        number;
  /** Seconds to run. 0 means run until sizeBytes are read (one-shot). */
  runtimeSecs:    number;
  /** Warm-up seconds before recording results (0 = none). */
  rampTimeSecs:   number;
  /** Starting byte offset on the device. Omit to start at 0. */
  offsetBytes?:   number;
  /** Bytes to read. Required when runtimeSecs is 0. */
  sizeBytes?:     number;
  /**
   * Async I/O engine. Defaults to 'libaio'.
   * IMPORTANT: 'psync' is synchronous and ignores iodepth — fio will cap
   * the queue depth to 1 regardless of the iodepth setting.
   * Use 'libaio' (Linux ≥2.5) or 'io_uring' (Linux ≥5.1) for true async.
   */
  ioEngine?:      FioIoEngine;
  /**
   * Disable fio's block-tracking map. Required for steady-state timed random
   * I/O. Without this, fio shifts toward sequential access as it exhausts
   * the finite set of blocks, distorting IOPS and latency measurements.
   */
  noRandomMap?:   boolean;
  /**
   * Spawn numjobs workers as threads instead of processes.
   * Avoids fork overhead when numjobs > 1.
   */
  thread?:        boolean;
  /**
   * Fix the random-number seed so every run with the same parameters accesses
   * the same block sequence (--randrepeat=1). Enables reproducible comparisons
   * across machines and across time.  Set to false to vary the sequence per run.
   * Defaults to false (fio default: randrepeat=1 actually, but we pass explicitly).
   */
  randRepeat?:    boolean;
}

export interface FioResult {
  bwBps:     number;   // bytes/second
  iops:      number;
  latMeanNs: number;   // nanoseconds — mean completion latency
  latP50Ns:  number;
  latP95Ns:  number;
  latP99Ns:  number;
  latP999Ns: number;   // 99.9th percentile
}

/** How a fio process ended: what its 'close' event reports, plus everything it wrote. */
export interface FioExit {
  code:   number | null;   // null when fio was killed by a signal
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

// ─── Internal: fio --output-format=json shape ─────────────────────────────────
// Every field is optional here: the report comes from another program, and a
// job that failed part-way can leave any of them out. parseFioOutput checks
// each one it uses.

interface FioJsonPercentiles {
  '50.000000'?: number;
  '95.000000'?: number;
  '99.000000'?: number;
  '99.900000'?: number;
}

interface FioJsonLatStats {
  mean?:       number;
  percentile?: FioJsonPercentiles;
}

interface FioJsonReadStats {
  io_bytes?: number;         // bytes read after ramp time
  bw?:       number;         // KiB/s
  iops?:     number;
  // fio puts percentile distributions in clat_ns (completion latency),
  // not lat_ns (total latency). lat_ns only carries mean/min/max/stddev.
  clat_ns?:  FioJsonLatStats;
}

interface FioJsonJob {
  error?: number;            // errno of the first error the job hit; 0 when it ran clean
  read?:  FioJsonReadStats;
}

interface FioJsonOutput {
  jobs?: FioJsonJob[];
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Build the fio CLI argument list from job parameters. */
export function buildFioArgs(params: FioJobParams): string[] {
  const engine = params.ioEngine ?? 'libaio';

  const args = [
    '--name=sectorama',
    `--filename=${params.devicePath}`,
    `--rw=${params.rwMode}`,
    `--bs=${params.blockSizeBytes}`,
    `--iodepth=${params.iodepth}`,
    `--numjobs=${params.numjobs}`,
    '--direct=1',           // O_DIRECT: bypass page cache, measure real device speed
    `--ioengine=${engine}`, // libaio (default): true async; psync silently caps QD to 1
    '--readonly',
    '--output-format=json',
    '--group_reporting',    // merge numjobs into one result row
  ];

  if (params.runtimeSecs > 0) {
    args.push('--time_based', `--runtime=${params.runtimeSecs}`);
  }
  if (params.rampTimeSecs > 0) {
    args.push(`--ramp_time=${params.rampTimeSecs}`);
  }
  if (params.offsetBytes !== undefined) {
    args.push(`--offset=${params.offsetBytes}`);
  }
  if (params.sizeBytes !== undefined) {
    args.push(`--size=${params.sizeBytes}`);
  }
  if (params.noRandomMap) {
    args.push('--norandommap');
  }
  if (params.thread) {
    args.push('--thread');
  }
  // Emit randrepeat only when the caller has explicitly opted in or out; do not
  // rely on fio's build-time default which can vary between distributions.
  if (params.randRepeat !== undefined) {
    args.push(`--randrepeat=${params.randRepeat ? 1 : 0}`);
  }

  return args;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** A field every completed read job reports above zero; zero or absent means no usable result. */
function requirePositive(value: unknown, field: string): number {
  if (!isFiniteNumber(value) || value <= 0) {
    throw new Error(`fio JSON ${field} must be a positive number, got ${String(value)}`);
  }
  return value;
}

/** One of the clat_ns percentiles a FioResult carries, keyed as fio writes them. */
function requirePercentile(pct: FioJsonPercentiles | undefined, key: keyof FioJsonPercentiles): number {
  const value = pct?.[key];
  if (!isFiniteNumber(value)) {
    throw new Error(`fio JSON read.clat_ns.percentile["${key}"] must be a number, got ${String(value)}`);
  }
  return value;
}

/**
 * Parse a fio JSON blob (--output-format=json) into a FioResult.
 *
 * Throws when a field the result needs is missing, zero or not a number. A job
 * that read nothing, or lost the device part-way, must not pass for a
 * measurement with zeros in it.
 */
export function parseFioOutput(raw: unknown): FioResult {
  const output = raw as FioJsonOutput | null;

  if (!Array.isArray(output?.jobs) || output.jobs.length === 0) {
    throw new Error('fio JSON output contained no job entries');
  }

  // With --group_reporting the first (and only) entry holds aggregated stats.
  const r   = output.jobs[0]?.read;
  // Percentile distributions are under clat_ns (completion latency).
  // lat_ns carries mean/min/max but no percentile breakdown.
  const pct = r?.clat_ns?.percentile;

  requirePositive(r?.io_bytes, 'read.io_bytes');

  return {
    bwBps:     requirePositive(r?.bw,            'read.bw') * 1024,   // KiB/s → bytes/s
    iops:      requirePositive(r?.iops,          'read.iops'),
    latMeanNs: requirePositive(r?.clat_ns?.mean, 'read.clat_ns.mean'),
    latP50Ns:  requirePercentile(pct, '50.000000'),
    latP95Ns:  requirePercentile(pct, '95.000000'),
    latP99Ns:  requirePercentile(pct, '99.000000'),
    latP999Ns: requirePercentile(pct, '99.900000'),
  };
}

/** Longest stretch of fio's output carried into an error message. */
const MAX_DETAIL_CHARS = 500;

/** The last MAX_DETAIL_CHARS of some fio output, on one line. */
function outputTail(text: string): string {
  const oneLine = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).join(' | ');
  return oneLine.length > MAX_DETAIL_CHARS ? `…${oneLine.slice(-MAX_DETAIL_CHARS)}` : oneLine;
}

/**
 * Turn a finished fio process into a FioResult, or throw why it cannot be one.
 * Separate from runFioJob so it can be tested without spawning fio.
 *
 * The job failed when fio exited non-zero, was killed, or reported an errno for
 * the job — even if its stdout still holds a JSON report, whose numbers then
 * cover only the I/O before the failure. The message names the device and
 * carries the end of stderr, where fio writes the failing I/O, e.g.
 * "fio: io_u error on file /dev/sdb: Input/output error: read offset=…, buflen=…".
 */
export function interpretFioExit(devicePath: string, exit: FioExit): FioResult {
  // fio sometimes writes warning/error lines to stdout before the JSON blob.
  // Find the first '{' to skip any non-JSON prefix.
  const jsonStart = exit.stdout.indexOf('{');
  const prefix    = jsonStart === -1 ? exit.stdout : exit.stdout.slice(0, jsonStart);

  let report:     unknown;
  let parseError: string | null = null;
  if (jsonStart !== -1) {
    try {
      report = JSON.parse(exit.stdout.slice(jsonStart));
    } catch (err) {
      parseError = err instanceof Error ? err.message : String(err);
    }
  }

  const jobError = (report as FioJsonOutput | undefined)?.jobs?.[0]?.error;
  const errno    = isFiniteNumber(jobError) && jobError !== 0 ? jobError : null;

  if (exit.code !== 0 || errno !== null) {
    const how = exit.code === null
      ? `killed by ${exit.signal ?? 'a signal'}`
      : `exit code ${exit.code}`;
    const detail = outputTail(exit.stderr) || outputTail(prefix);
    throw new Error(
      `fio failed on ${devicePath} (${how}${errno !== null ? `, errno ${errno}` : ''})` +
      (detail ? `: ${detail}` : ''),
    );
  }

  if (jsonStart === -1) {
    throw new Error(
      `fio exited 0 on ${devicePath} with no JSON in stdout. ` +
      `stdout: ${outputTail(exit.stdout)} | stderr: ${outputTail(exit.stderr)}`,
    );
  }
  if (parseError !== null) {
    throw new Error(
      `fio output parse failed on ${devicePath}: ${parseError}. stdout[0..200]: ${exit.stdout.slice(0, 200)}`,
    );
  }

  try {
    return parseFioOutput(report);
  } catch (err) {
    throw new Error(
      `fio on ${devicePath} produced no usable result: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ─── Watchdog timeout ─────────────────────────────────────────────────────────

/** Fixed grace on top of the expected job duration (fio startup, JSON dump, slow drives). */
const FIO_GRACE_SECS = 180;

/**
 * Minimum throughput a one-shot (size-bounded) job must sustain before we
 * declare the drive unresponsive. A drive averaging below ~4 MiB/s on a
 * sequential read is failing — its benchmark numbers would be meaningless,
 * so timing out and failing the run is the correct outcome.
 */
const MIN_ONESHOT_BPS = 4 * 1_048_576;

function computeTimeoutSecs(params: FioJobParams): number {
  if (params.runtimeSecs > 0) {
    return params.runtimeSecs + params.rampTimeSecs + FIO_GRACE_SECS;
  }
  const sizeSecs = params.sizeBytes ? Math.ceil(params.sizeBytes / MIN_ONESHOT_BPS) : 0;
  return sizeSecs + FIO_GRACE_SECS;
}

/**
 * Spawn fio, collect JSON output, return a parsed FioResult.
 *
 * A watchdog rejects the promise if fio outlives its expected duration plus
 * grace — without it, fio stuck in kernel D-state on an unresponsive drive
 * would hang the run forever and hold the global benchmark lock until restart.
 * The kill is best-effort: a D-state process can survive even SIGKILL until
 * its I/O completes, so the promise must settle regardless.
 */
export async function runFioJob(params: FioJobParams): Promise<FioResult> {
  return new Promise((resolve, reject) => {
    const args = buildFioArgs(params);
    const proc = spawn('fio', args, { stdio: ['ignore', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timeoutSecs = computeTimeoutSecs(params);
    const watchdog = setTimeout(() => {
      timedOut = true;
      reject(new Error(
        `fio timed out after ${timeoutSecs}s on ${params.devicePath} — drive may be unresponsive`,
      ));
      proc.kill('SIGTERM');
      setTimeout(() => proc.kill('SIGKILL'), 5_000).unref();
    }, timeoutSecs * 1000);

    proc.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

    proc.on('close', (code, signal) => {
      clearTimeout(watchdog);
      if (timedOut) return;   // promise already rejected by the watchdog
      try {
        resolve(interpretFioExit(params.devicePath, { code, signal, stdout, stderr }));
      } catch (err) {
        reject(err);
      }
    });

    proc.on('error', err => {
      clearTimeout(watchdog);
      if (!timedOut) reject(err);
    });
  });
}
