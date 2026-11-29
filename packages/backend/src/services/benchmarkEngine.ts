import { eq, and, inArray } from 'drizzle-orm';
import { Point } from '@influxdata/influxdb-client';
import { getDb } from '../db';
import { drives, benchmarkRuns } from '../db/schema.js';
import { getWriteApi, deleteInfluxData } from '../db/influx.js';
import { getRunResults, storeCurvePoints, storeProfileResults } from './benchmarkResults.js';
import { broadcast } from '../ws/liveFeed.js';
import { config } from '../config.js';
import { runFioJob } from './fioRunner.js';
import {
  BENCHMARK_PROFILES,
  getCurveParams,
  mockProfileResults,
} from './benchmarkProfiles.js';
import { computeDiskRegion } from './diskRegion.js';
import { acquireBenchmarkLock, releaseBenchmarkLock } from './benchmarkLock.js';
import { getCommunitySharingEnabled, getRuntimeSettings } from './settingsService.js';
import { getSmartCacheRow, getSmartReadingFromCache } from './smartService.js';
import type { BenchmarkRunRow, DriveRow } from '../db/schema.js';
import { gatherEnvironmentInfo } from './environmentInfo.js';
import { evaluateSpeedTrend } from './notifications/notificationService.js';
import { buildCommunityReport } from './communityReport.js';
import { createUploader } from './communityUploader.js';
import type {
  BenchmarkRunDetail,
  BenchmarkPoint,
  BenchmarkSeries,
  ProfileResult,
} from '@sectorama/shared';

// Position-curve sample size and iodepth are now drive-type-aware.
// See getCurveParams() in benchmarkProfiles.ts.

/** Thrown when a delete or purge is refused because a run on the drive is still pending or running. */
export class BenchmarkBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BenchmarkBusyError';
  }
}

/**
 * Resolve the block device path suitable for fio.
 * smartctl --scan returns NVMe controller devices (e.g. /dev/nvme0), which are
 * character devices. fio must target the namespace block device (/dev/nvme0n1).
 * SATA/SAS device paths are returned unchanged.
 */
function fioDevicePath(devicePath: string): string {
  // Match /dev/nvme<N> with no suffix — append n1 for namespace 1.
  return devicePath.replace(/^(\/dev\/nvme\d+)$/, '$1n1');
}

// ─── Position curve helpers ───────────────────────────────────────────────────

// O_DIRECT requires offsets and sizes to be multiples of the device's physical
// block size. 4096 bytes satisfies both 512-byte and 4 KiB sector devices.
const SECTOR_ALIGN = 4096;

/**
 * Generate N evenly-spaced byte offsets across the disk, aligned to SECTOR_ALIGN.
 * sampleBytes is subtracted from capacity so the last sample doesn't overrun
 * the end of the device (O_DIRECT requires the read window to stay on-disk).
 */
function computeOffsets(capacity: number, numPoints: number, sampleBytes: number): number[] {
  const offsets: number[] = [];
  for (let i = 0; i < numPoints; i++) {
    const fraction   = numPoints === 1 ? 0 : i / (numPoints - 1);
    const maxOffset  = Math.max(0, capacity - sampleBytes);
    const rawOffset  = fraction * maxOffset;
    // Floor to nearest sector boundary so O_DIRECT never gets EINVAL.
    const aligned    = Math.floor(rawOffset / SECTOR_ALIGN) * SECTOR_ALIGN;
    offsets.push(aligned);
  }
  return offsets;
}

/**
 * Read sampleBytes sequentially from a specific byte offset using fio.
 * Returns bytes/second for that disk position.
 *
 * iodepth must be ≥ 32 for NVMe: at QD=1, PCIe round-trip latency caps
 * single-stream sequential throughput well below the drive's rated speed.
 * For HDD/SSD, iodepth=1 is correct (single-stream is the meaningful metric).
 */
async function measurePosition(
  devicePath:  string,
  offsetBytes: number,
  iodepth:     number,
  sampleBytes: number,
): Promise<number> {
  const result = await runFioJob({
    devicePath,
    rwMode:         'read',
    blockSizeBytes: 1_048_576,  // 1 MiB blocks
    iodepth,
    numjobs:        1,
    runtimeSecs:    0,          // one-shot: read exactly sampleBytes then stop
    rampTimeSecs:   0,
    offsetBytes,
    sizeBytes:      sampleBytes,
  });
  return result.bwBps;
}

// ─── Mock helpers ─────────────────────────────────────────────────────────────

/** Generate a synthetic speed curve for Windows dev / CI. */
function mockSpeedCurve(capacity: number, numPoints: number, driveType: string): BenchmarkPoint[] {
  const { sampleBytes } = getCurveParams(driveType);
  const offsets = computeOffsets(capacity, numPoints, sampleBytes);
  return offsets.map((position, i) => {
    const fraction = i / Math.max(numPoints - 1, 1);
    let baseMBps: number;
    if (driveType === 'SSD' || driveType === 'NVMe') {
      baseMBps = 500 + Math.random() * 50;
    } else {
      baseMBps = 160 * (1 - fraction * 0.5) + Math.random() * 10;
    }
    return { position, speedBps: baseMBps * 1e6 };
  });
}

// ─── InfluxDB mirror ──────────────────────────────────────────────────────────
// Results are stored in SQLite (benchmarkResults.ts). They are also copied to
// InfluxDB for dashboards built on it, as before. The copy is best effort: an
// InfluxDB outage never fails a benchmark or delays its completion.

function mirrorToInflux(what: string, write: () => Promise<void>): void {
  write().catch(err =>
    console.warn(`[benchmarkEngine] could not copy ${what} to InfluxDB:`, err instanceof Error ? err.message : err),
  );
}

/** Write position-curve points to the benchmark_points measurement. */
async function writeCurvePoints(
  points:     BenchmarkPoint[],
  serial:     string,
  runId:      number,
  driveType:  string,
  startTs:    number,
): Promise<void> {
  const writeApi = getWriteApi();
  for (let i = 0; i < points.length; i++) {
    const p = new Point('benchmark_points')
      .tag('serial',     serial)
      .tag('run_id',     String(runId))
      .tag('drive_type', driveType)
      .intField('position',    points[i].position)
      .floatField('speed_bps', points[i].speedBps)
      .timestamp(startTs + i);
    writeApi.writePoint(p);
  }
  await writeApi.flush();
}

/** Write fio profile results to the benchmark_profiles measurement. */
async function writeProfileResults(
  results:   ProfileResult[],
  serial:    string,
  runId:     number,
  driveType: string,
  startTs:   number,
): Promise<void> {
  const writeApi = getWriteApi();
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const p = new Point('benchmark_profiles')
      .tag('serial',     serial)
      .tag('run_id',     String(runId))
      .tag('drive_type', driveType)
      .tag('profile',    r.profile)
      .floatField('bw_bps',      r.bwBps)
      .floatField('iops',        r.iops)
      .floatField('lat_mean_ns', r.latMeanNs)
      .floatField('lat_p50_ns',  r.latP50Ns)
      .floatField('lat_p95_ns',  r.latP95Ns)
      .floatField('lat_p99_ns',  r.latP99Ns)
      .floatField('lat_p999_ns', r.latP999Ns)
      .timestamp(startTs + i);   // unique timestamp per profile
    writeApi.writePoint(p);
  }
  await writeApi.flush();
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Mark runs left in 'pending' or 'running' by a previous process as failed.
 * Call once on startup, before routes and schedulers can start new runs.
 * Without this, a restart mid-benchmark strands the run in 'running' forever —
 * and deleteRun refuses to touch running runs, so the user can't clean it up.
 */
export async function recoverOrphanedRuns(): Promise<void> {
  const db = getDb();
  const orphaned = await db.update(benchmarkRuns)
    .set({
      status:       'failed',
      errorMessage: 'Interrupted by application restart',
      completedAt:  new Date().toISOString(),
    })
    .where(inArray(benchmarkRuns.status, ['pending', 'running']))
    .returning({ runId: benchmarkRuns.runId });

  if (orphaned.length > 0) {
    console.warn(
      `[benchmarkEngine] Marked ${orphaned.length} orphaned run(s) as failed: ` +
      orphaned.map(r => r.runId).join(', '),
    );
  }
}

/** Create a new BenchmarkRun row and return its ID. */
export async function createRun(
  driveId:     number,
  numPoints:   number,
  triggerType: 'manual' | 'scheduled',
): Promise<number> {
  const db = getDb();
  const result = await db.insert(benchmarkRuns).values({
    driveId,
    startedAt:   new Date().toISOString(),
    status:      'pending',
    triggerType,
    numPoints,
    // Its results are written to the SQLite result tables, so it never needs importing.
    resultsStored: true,
  });
  return Number(result.lastInsertRowid);
}

/**
 * Execute a full benchmark run:
 *   Phase 1 — position curve: N evenly-spaced sequential reads across the disk.
 *   Phase 2 — fio profiles: seq_1m_qd1, seq_1m_qd32, rnd_4k_qd1, rnd_4k_qd32.
 *
 * All profile jobs target a fixed middle-of-disk region (see diskRegion.ts) to
 * eliminate outer-track bias on HDDs and ensure cross-device comparability.
 * Progress is streamed via WebSocket; each phase stores its results in SQLite
 * as soon as it finishes, with a best-effort copy to InfluxDB.
 */
export async function executeBenchmark(runId: number): Promise<void> {
  const db       = getDb();
  const runRow   = await db.query.benchmarkRuns.findFirst({ where: eq(benchmarkRuns.runId, runId) });
  if (!runRow) throw new Error(`BenchmarkRun ${runId} not found`);

  const driveRow = await db.query.drives.findFirst({ where: eq(drives.driveId, runRow.driveId) });
  if (!driveRow) throw new Error(`Drive ${runRow.driveId} not found`);

  // One benchmark at a time, node-wide — see benchmarkLock.ts for the rationale.
  // A refused run is marked failed immediately so it never sits in 'pending'.
  try {
    acquireBenchmarkLock(runId, runRow.driveId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await db.update(benchmarkRuns)
      .set({ status: 'failed', errorMessage: msg, completedAt: new Date().toISOString() })
      .where(eq(benchmarkRuns.runId, runId));
    broadcast({ type: 'benchmark_failed', runId, error: msg });
    throw err;
  }

  try {
    await executeBenchmarkLocked(runId, runRow, driveRow);
  } finally {
    releaseBenchmarkLock(runId);
  }
}

/** Benchmark run body. The caller (executeBenchmark) holds the global lock. */
async function executeBenchmarkLocked(
  runId:    number,
  runRow:   BenchmarkRunRow,
  driveRow: DriveRow,
): Promise<void> {
  const db = getDb();

  const numPoints = runRow.numPoints ?? getRuntimeSettings().benchmark.defaultNumPoints;

  await db.update(benchmarkRuns)
    .set({ status: 'running' })
    .where(eq(benchmarkRuns.runId, runId));

  broadcast({ type: 'benchmark_started', runId, driveId: runRow.driveId, numPoints });

  console.log(
    `[executeBenchmark] run=${runId} drive=${driveRow.serialNumber} ` +
    `capacity=${driveRow.capacity} mock=${config.disk.mock}`,
  );

  const startTs = new Date(runRow.startedAt).getTime();

  // All runs use the same uniform profile catalogue.
  const profiles = BENCHMARK_PROFILES;

  // Position-curve iodepth/sample-size are still drive-type-aware (see getCurveParams).
  const { iodepth: curveQd, sampleBytes: curveSampleBytes } = getCurveParams(driveRow.type);

  // Compute the middle-of-disk region that all profile jobs must stay within.
  // This pins the working set so results are comparable across drive capacities.
  const region = computeDiskRegion(driveRow.capacity);
  console.log(
    `[executeBenchmark] region: offset=${(region.offsetBytes / 1_073_741_824).toFixed(2)} GiB ` +
    `size=${(region.sizeBytes   / 1_073_741_824).toFixed(2)} GiB`,
  );

  try {
    // ── Phase 1: position curve ──────────────────────────────────────────────
    const curvePoints: BenchmarkPoint[] = [];

    if (config.disk.mock) {
      const mockPts = mockSpeedCurve(driveRow.capacity, numPoints, driveRow.type);
      for (let i = 0; i < mockPts.length; i++) {
        await new Promise(r => setTimeout(r, 300));
        curvePoints.push(mockPts[i]);
        broadcast({
          type:        'benchmark_progress',
          runId,
          pointIndex:  i,
          totalPoints: numPoints,
          speedBps:    mockPts[i].speedBps,
          phase:       'curve',
        });
      }
    } else {
      const blockDevice = fioDevicePath(driveRow.devicePath);
      const offsets = computeOffsets(driveRow.capacity, numPoints, curveSampleBytes);
      console.log(
        `[executeBenchmark] curve: type=${driveRow.type} iodepth=${curveQd} ` +
        `sampleMiB=${(curveSampleBytes / 1_048_576).toFixed(0)} ` +
        `offsets=[${offsets.slice(0, 4).join(', ')}${offsets.length > 4 ? ', …' : ''}]`,
      );
      for (let i = 0; i < offsets.length; i++) {
        const speedBps = await measurePosition(blockDevice, offsets[i], curveQd, curveSampleBytes);
        curvePoints.push({ position: offsets[i], speedBps });
        broadcast({
          type:        'benchmark_progress',
          runId,
          pointIndex:  i,
          totalPoints: offsets.length,
          speedBps,
          phase:       'curve',
        });
      }
    }

    // Stored now, so the curve survives even if a profile job fails afterwards.
    storeCurvePoints(runId, curvePoints);
    mirrorToInflux(`curve of run ${runId}`, () =>
      writeCurvePoints(curvePoints, driveRow.serialNumber, runId, driveRow.type, startTs));

    // ── Phase 2: fio profiles ────────────────────────────────────────────────
    const profileResults: ProfileResult[] = [];

    for (let i = 0; i < profiles.length; i++) {
      const cfg = profiles[i];

      broadcast({
        type:        'benchmark_progress',
        runId,
        pointIndex:  i,
        totalPoints: profiles.length,
        speedBps:    0,
        phase:       'profiles',
        phaseLabel:  cfg.label,
      });

      console.log(`[executeBenchmark] profile ${i + 1}/${profiles.length}: ${cfg.profile}`);

      let result: ProfileResult;

      if (config.disk.mock) {
        await new Promise(r => setTimeout(r, 800));
        result = mockProfileResults(driveRow.type)[i];
      } else {
        const fioResult = await runFioJob({
          devicePath:  fioDevicePath(driveRow.devicePath),
          ...cfg.jobParams,
          // Pin the working set to the middle-of-disk region so random and
          // sequential tests are not influenced by drive capacity or outer-track bias.
          offsetBytes: region.offsetBytes,
          sizeBytes:   region.sizeBytes,
        });
        result = {
          profile:   cfg.profile,
          bwBps:     fioResult.bwBps,
          iops:      fioResult.iops,
          latMeanNs: fioResult.latMeanNs,
          latP50Ns:  fioResult.latP50Ns,
          latP95Ns:  fioResult.latP95Ns,
          latP99Ns:  fioResult.latP99Ns,
          latP999Ns: fioResult.latP999Ns,
        };
      }

      profileResults.push(result);
      console.log(
        `[executeBenchmark]   ${cfg.profile}: ` +
        `bw=${(result.bwBps / 1e6).toFixed(0)} MB/s ` +
        `iops=${result.iops.toFixed(0)} ` +
        `p99=${(result.latP99Ns / 1e6).toFixed(2)} ms`,
      );
    }

    // Use a separate timestamp base for profile points to avoid collision.
    const profileStartTs = startTs + curvePoints.length + 1000;
    storeProfileResults(runId, profileResults);
    mirrorToInflux(`profile results of run ${runId}`, () =>
      writeProfileResults(profileResults, driveRow.serialNumber, runId, driveRow.type, profileStartTs));

    // ── Mark completed ───────────────────────────────────────────────────────
    const completedAt = new Date().toISOString();
    await db.update(benchmarkRuns)
      .set({ status: 'completed', completedAt })
      .where(eq(benchmarkRuns.runId, runId));

    broadcast({ type: 'benchmark_completed', runId, driveId: runRow.driveId });

    // Did this run confirm a slowdown, or end one? Alerts on the change only (see benchmarkTrend.ts).
    evaluateSpeedTrend(runRow.driveId)
      .catch(err => console.warn('[benchmarkEngine] speed trend check failed', err));

    // Fire-and-forget community report (only when user has opted in)
    void (async () => {
      if (!getCommunitySharingEnabled()) return;
      const [smartCacheRow, smartAttrs, env] = await Promise.all([
        Promise.resolve(getSmartCacheRow(runRow.driveId)),
        getSmartReadingFromCache(runRow.driveId).then(reading => reading?.attributes ?? []),
        gatherEnvironmentInfo(),
      ]);
      const report = buildCommunityReport(driveRow, smartCacheRow, smartAttrs, profileResults, curvePoints, env);
      await createUploader().upload(report);
    })().catch(err => console.warn('[community] report upload failed', err));

  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await db.update(benchmarkRuns)
      .set({ status: 'failed', errorMessage: msg, completedAt: new Date().toISOString() })
      .where(eq(benchmarkRuns.runId, runId));
    broadcast({ type: 'benchmark_failed', runId, error: msg });
    throw err;
  }
}

/**
 * All benchmark series for a drive: one per completed run, newest first, each
 * with its position curve and fio profile results.
 */
export async function getDriveSeries(driveId: number): Promise<BenchmarkSeries[]> {
  const db = getDb();

  const completedRuns = await db.select()
    .from(benchmarkRuns)
    .where(and(eq(benchmarkRuns.driveId, driveId), eq(benchmarkRuns.status, 'completed')));

  const series: BenchmarkSeries[] = [];
  for (const run of completedRuns) {
    const { points, profileResults } = await getRunResults(run);
    series.push({
      runId:     run.runId,
      startedAt: run.startedAt,
      points:    points.map(p => ({ spot: p.position, speed: p.speedBps })),
      profileResults,
    });
  }

  series.sort((a, b) => b.runId - a.runId);
  return series;
}

/** Fetch benchmark run detail including position-curve points and fio profile results. */
export async function getRunDetail(runId: number): Promise<BenchmarkRunDetail | null> {
  const db = getDb();
  const runRow = await db.query.benchmarkRuns.findFirst({ where: eq(benchmarkRuns.runId, runId) });
  if (!runRow) return null;

  const { points, profileResults } = await getRunResults(runRow);

  return {
    runId:          runRow.runId,
    driveId:        runRow.driveId,
    startedAt:      runRow.startedAt,
    completedAt:    runRow.completedAt ?? null,
    status:         runRow.status as import('@sectorama/shared').BenchmarkStatus,
    triggerType:    runRow.triggerType as import('@sectorama/shared').TriggerType,
    numPoints:      runRow.numPoints,
    errorMessage:   runRow.errorMessage ?? null,
    points,
    profileResults,
  };
}

/** Remove the InfluxDB copy of deleted results. Best effort, like the copy itself. */
function deleteInfluxCopy(what: string, tags: Record<string, string>): void {
  Promise.all([
    deleteInfluxData('benchmark_points',   tags),
    deleteInfluxData('benchmark_profiles', tags),
  ]).catch(err =>
    console.warn(`[benchmarkEngine] could not remove ${what} from InfluxDB:`, err instanceof Error ? err.message : err),
  );
}

/**
 * Delete a single benchmark run. The run and its results go in one SQLite
 * statement (the result tables cascade), so the delete either happens
 * completely or not at all; the InfluxDB copy is removed afterwards.
 */
export async function deleteRun(runId: number): Promise<void> {
  const db = getDb();
  const run = await db.query.benchmarkRuns.findFirst({ where: eq(benchmarkRuns.runId, runId) });
  if (!run) return;
  if (run.status === 'running' || run.status === 'pending') {
    throw new BenchmarkBusyError('Cannot delete a benchmark that is currently running');
  }

  await db.delete(benchmarkRuns).where(eq(benchmarkRuns.runId, runId));
  deleteInfluxCopy(`run ${runId}`, { run_id: String(runId) });
}

/** Delete all benchmark runs for a drive, with their results, as deleteRun does for one. */
export async function purgeAllRuns(driveId: number): Promise<void> {
  const db = getDb();
  const driveRow = await db.query.drives.findFirst({ where: eq(drives.driveId, driveId) });
  if (!driveRow) return;

  const active = await db.query.benchmarkRuns.findFirst({
    where: and(
      eq(benchmarkRuns.driveId, driveId),
      inArray(benchmarkRuns.status, ['running', 'pending']),
    ),
  });
  if (active) throw new BenchmarkBusyError('Cannot purge while a benchmark is running');

  await db.delete(benchmarkRuns).where(eq(benchmarkRuns.driveId, driveId));
  deleteInfluxCopy(`runs of drive ${driveRow.serialNumber}`, { serial: driveRow.serialNumber });
}
