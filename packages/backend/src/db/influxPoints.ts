import { Point } from '@influxdata/influxdb-client';
import type { BenchmarkPoint, ProfileResult, SmartReading } from '@sectorama/shared';
import type { DriveRow } from './schema.js';

/**
 * The points the InfluxDB export writes. Dashboards built on the export
 * (Grafana and the like) query these measurement, tag and field names, so
 * they are a contract: influxPoints.test.ts pins them, and renaming one breaks
 * every dashboard that uses it. Each point also carries the write API's
 * default tag, app=sectorama (DEFAULT_TAGS in influx.ts).
 *
 *   smart_readings      tags serial, vendor, model, device
 *                       fields temperature, power_on_hours, power_cycle_count, reallocated_sectors,
 *                              pending_sectors, uncorrectable_errors, health_passed
 *   smart_attributes    tags serial, attr_id, attr_name
 *                       fields value, worst, threshold, raw_value, failing
 *   benchmark_points    tags serial, run_id, drive_type
 *                       fields position, speed_bps
 *   benchmark_profiles  tags serial, run_id, drive_type, profile
 *                       fields bw_bps, iops, lat_mean_ns, lat_p50_ns, lat_p95_ns, lat_p99_ns, lat_p999_ns
 *
 * Timestamps are Unix milliseconds (the write API uses 'ms' precision).
 */

/** The drive fields a SMART point is tagged with. */
export type SmartPointDrive = Pick<DriveRow, 'serialNumber' | 'vendor' | 'model' | 'devicePath'>;

/** The run a benchmark point belongs to. */
export interface BenchmarkPointRun {
  serial:    string;
  runId:     number;
  driveType: string;
}

/**
 * One SMART reading as points: a smart_readings point with the values the
 * reading has (none when it has none) and one smart_attributes point per
 * attribute. Empty when there is nothing to send.
 */
export function smartReadingPoints(drive: SmartPointDrive, reading: SmartReading): Point[] {
  const ts = new Date(reading.timestamp).getTime();
  const points: Point[] = [];

  const health = new Point('smart_readings')
    .tag('serial', drive.serialNumber)
    .tag('vendor', drive.vendor)
    .tag('model',  drive.model)
    .tag('device', drive.devicePath)
    .timestamp(ts);

  if (reading.temperature        !== null) health.floatField('temperature',         reading.temperature);
  if (reading.powerOnHours       !== null) health.intField('power_on_hours',        reading.powerOnHours);
  if (reading.powerCycleCount    !== null) health.intField('power_cycle_count',     reading.powerCycleCount);
  if (reading.reallocatedSectors !== null) health.intField('reallocated_sectors',   reading.reallocatedSectors);
  if (reading.pendingSectors     !== null) health.intField('pending_sectors',       reading.pendingSectors);
  if (reading.uncorrectableErrors !== null) health.intField('uncorrectable_errors', reading.uncorrectableErrors);
  if (reading.healthPassed       !== null) health.booleanField('health_passed',     reading.healthPassed);

  // A point without fields would be dropped by the client anyway.
  if (Object.keys(health.fields).length > 0) points.push(health);

  for (const attr of reading.attributes) {
    points.push(new Point('smart_attributes')
      .tag('serial',    drive.serialNumber)
      .tag('attr_id',   String(attr.attrId))
      .tag('attr_name', attr.name)
      .intField('value',       attr.value)
      .intField('worst',       attr.worst)
      .intField('threshold',   attr.threshold)
      .intField('raw_value',   attr.rawValue)
      .booleanField('failing', attr.failing)
      .timestamp(ts));
  }
  return points;
}

/** A run's position curve as benchmark_points, one per sample, a millisecond apart from startTs. */
export function benchmarkCurvePoints(points: BenchmarkPoint[], run: BenchmarkPointRun, startTs: number): Point[] {
  return points.map((p, i) => new Point('benchmark_points')
    .tag('serial',     run.serial)
    .tag('run_id',     String(run.runId))
    .tag('drive_type', run.driveType)
    .intField('position',    p.position)
    .floatField('speed_bps', p.speedBps)
    .timestamp(startTs + i));
}

/** A run's fio profile results as benchmark_profiles, one per profile, a millisecond apart from startTs. */
export function benchmarkProfilePoints(results: ProfileResult[], run: BenchmarkPointRun, startTs: number): Point[] {
  return results.map((r, i) => new Point('benchmark_profiles')
    .tag('serial',     run.serial)
    .tag('run_id',     String(run.runId))
    .tag('drive_type', run.driveType)
    .tag('profile',    r.profile)
    .floatField('bw_bps',      r.bwBps)
    .floatField('iops',        r.iops)
    .floatField('lat_mean_ns', r.latMeanNs)
    .floatField('lat_p50_ns',  r.latP50Ns)
    .floatField('lat_p95_ns',  r.latP95Ns)
    .floatField('lat_p99_ns',  r.latP99Ns)
    .floatField('lat_p999_ns', r.latP999Ns)
    .timestamp(startTs + i));   // unique timestamp per profile
}
