import { config, describeInfluxConfig } from './config.js';
import { initDb } from './db';
import { strandedDatabaseWarning } from './db/strandedDatabase.js';
import { buildApp } from './app.js';
import { initVapid } from './services/pushService.js';
import { initSmartReplay } from './ws/liveFeed.js';
import { initScheduler, initSmartPoller, initSmartHistoryRetention } from './services/scheduler.js';
import { scanDisks } from './services/diskDiscovery.js';
import { reconcileDrives } from './services/drivePresence.js';
import { recoverOrphanedRuns } from './services/benchmarkEngine.js';
import { importLegacyBenchmarkResults } from './services/benchmarkResults.js';
import { refreshAllSmart, getAllCachedSmartEvents } from './services/smartService.js';
import { startDeliveryWorker } from './services/notifications/notificationService.js';
import { appVersion } from './services/environmentInfo.js';

async function main() {
  // ── Initialize SQLite ──────────────────────────────────────────────────────
  // Checked before initDb, which creates the configured file: without it, a
  // database left at the default location would be passed over silently in
  // favour of a new, empty one.
  const stranded = strandedDatabaseWarning(config.sqlite.path);
  if (stranded) console.warn(stranded);

  console.log(`[sectorama] Initializing SQLite at ${config.sqlite.path}...`);
  initDb();
  console.log('[sectorama] SQLite ready');

  // ── InfluxDB export (optional) ─────────────────────────────────────────────
  const influx = describeInfluxConfig(config.influx);
  console.log(influx.status);
  if (influx.warning) console.warn(influx.warning);

  // Fail any runs stranded in 'pending'/'running' by a previous process —
  // must happen before routes and schedulers can start new runs.
  await recoverOrphanedRuns();

  // ── Initialize VAPID keys for Web Push ────────────────────────────────────
  initVapid();

  // ── Build Fastify app ──────────────────────────────────────────────────────
  const app = await buildApp();

  // ── Initial disk scan ──────────────────────────────────────────────────────
  // Reconciled rather than just registered: a drive that disappeared while the
  // service was down is reported now instead of being silently marked offline.
  console.log('[sectorama] Scanning for disks...');
  try {
    const discovered = await scanDisks();
    const changes    = await reconcileDrives(discovered);
    console.log(
      `[sectorama] Found ${discovered.length} disk(s)` +
      (changes.removed.length ? `, ${changes.removed.length} missing since last run` : ''),
    );
  } catch (err) {
    console.warn('[sectorama] Initial disk scan failed (non-fatal):', err);
  }

  // ── Start server ──────────────────────────────────────────────────────────
  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`[sectorama] Server running on http://0.0.0.0:${config.port} (version ${appVersion()})`);

  // ── Start schedulers ──────────────────────────────────────────────────────
  await initScheduler();
  initSmartPoller();
  initSmartHistoryRetention();
  startDeliveryWorker();   // retries alert deliveries that failed, including ones left over by a previous run

  // Copy results of benchmarks recorded before SQLite held them out of InfluxDB.
  // Background and non-fatal: runs not imported yet are imported when first
  // opened, and anything left is retried on the next start. With the export
  // off it only reports how many runs are waiting.
  importLegacyBenchmarkResults()
    .catch(err => console.warn('[sectorama] benchmark results import failed (non-fatal):', err));

  // ── Initial SMART cache warm-up (non-blocking, runs in background) ────────
  // After warm-up, seed the WS replay map so clients connecting before the first
  // scheduled poll receive the last-known readings without an HTTP round-trip.
  refreshAllSmart()
    .then(() => getAllCachedSmartEvents())
    .then(events => initSmartReplay(events))
    .catch(err => console.warn('[sectorama] SMART cache warm-up failed (non-fatal):', err));
}

main().catch(err => {
  console.error('[sectorama] Fatal error:', err);
  process.exit(1);
});
