import { flux, fluxDuration, type ParameterizedQuery } from '@influxdata/influxdb-client';
import { getQueryApi } from '../db/influx.js';
import { config } from '../config.js';
import { READING_COLUMNS, type SmartHistoryPoint } from './smartHistory.js';

/**
 * SMART history read from InfluxDB, which keeps every scheduled reading for as
 * long as its bucket's retention (180 days by default). Used, only while the
 * InfluxDB export is on, for long ranges, which InfluxDB averages into time
 * windows itself, and for the stretch of a short range from before SQLite held
 * SMART history.
 *
 * Readings are in two measurements (see smartReadingPoints in db/influxPoints.ts):
 *   smart_readings    temperature, power_on_hours, power_cycle_count, … tagged by serial
 *   smart_attributes  value, raw_value, … tagged by serial, attr_id and attr_name
 */
export interface InfluxSmartHistory {
  /** Every reading in [start, stop), one point per poll, oldest first. */
  raw(serial: string, attrName: string, start: number, stop: number): Promise<SmartHistoryPoint[]>;
  /** Readings in [start, stop) summarised per window of `everyMs`, oldest first, with `peak` set. */
  windows(serial: string, attrName: string, start: number, stop: number, everyMs: number): Promise<SmartHistoryPoint[]>;
  /** Time of the oldest reading in [start, stop) (Unix ms), or null when there is none. */
  earliest(serial: string, attrName: string, start: number, stop: number): Promise<number | null>;
}

const secs     = (ms: number): number => Math.floor(ms / 1000);
const secsUp   = (ms: number): number => Math.ceil(ms / 1000);
const round2   = (n: number): number => Math.round(n * 100) / 100;

/** The filter stages selecting one attribute of one drive. Every value is an escaped literal. */
function select(serial: string, attrName: string): ParameterizedQuery {
  const field = READING_COLUMNS.get(attrName);
  return field !== undefined
    ? flux`
      |> filter(fn: (r) => r._measurement == "smart_readings" and r.serial == ${serial})
      |> filter(fn: (r) => r._field == ${field})`
    : flux`
      |> filter(fn: (r) => r._measurement == "smart_attributes" and r.serial == ${serial})
      |> filter(fn: (r) => r.attr_name == ${attrName})
      |> filter(fn: (r) => r._field == "value" or r._field == "raw_value")`;
}

function from(start: number, stop: number): ParameterizedQuery {
  return flux`from(bucket: ${config.influx.bucket}) |> range(start: ${secs(start)}, stop: ${secsUp(stop)})`;
}

interface Row {
  time:     string;
  attrId:   number;
  value?:   number;
  rawValue?: number;
}

/**
 * Run a query and gather rows into one per (attribute id, time). A reading's
 * single field becomes both value and raw value, as the SQLite history does.
 */
async function collect(query: ParameterizedQuery, isReading: boolean): Promise<Row[]> {
  const rows = new Map<string, Row>();
  await getQueryApi().collectRows(query, (values, meta) => {
    const o      = meta.toObject(values) as Record<string, unknown>;
    const time   = String(o['_time'] ?? '');
    const attrId = isReading ? 0 : Number(o['attr_id'] ?? 0);
    const field  = String(o['_field'] ?? '');
    const v      = Number(o['_value']);
    if (!time || !Number.isFinite(v)) return undefined;

    const key = `${attrId}|${time}`;
    const row = rows.get(key) ?? { time, attrId };
    if (isReading)                 { row.value = v; row.rawValue = v; }
    else if (field === 'value')     row.value = v;
    else if (field === 'raw_value') row.rawValue = v;
    rows.set(key, row);
    return undefined;
  });
  return [...rows.values()]
    .filter(r => r.value !== undefined)
    // By instant, not by text: InfluxDB drops trailing zeros from fractional
    // seconds (.030Z comes back as .03Z), which sorts after .035Z as text.
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.attrId - b.attrId);
}

export const influxSmartHistory: InfluxSmartHistory = {
  async raw(serial, attrName, start, stop) {
    if (!(start < stop)) return [];
    const isReading = READING_COLUMNS.has(attrName);
    const rows = await collect(flux`${from(start, stop)} ${select(serial, attrName)}`, isReading);
    return rows
      // range() works in whole seconds; trim back to the exact bounds asked for.
      .filter(r => { const t = Date.parse(r.time); return t >= start && t < stop; })
      .map(r => ({
        timestamp: new Date(r.time).toISOString(),
        attrId:    r.attrId,
        name:      attrName,
        value:     r.value!,
        rawValue:  r.rawValue ?? 0,
      }));
  },

  async windows(serial, attrName, start, stop, everyMs) {
    if (!(start < stop)) return [];
    const isReading = READING_COLUMNS.has(attrName);
    const every     = fluxDuration(`${Math.max(1, Math.round(everyMs / 1000))}s`);
    const base      = flux`${from(start, stop)} ${select(serial, attrName)}`;
    // Windows are labelled by their start; empty ones (drive in standby, app down) are left out.
    const [means, peaks] = await Promise.all([
      collect(flux`${base} |> aggregateWindow(every: ${every}, fn: mean, createEmpty: false, timeSrc: "_start")`, isReading),
      collect(flux`${base} |> aggregateWindow(every: ${every}, fn: max,  createEmpty: false, timeSrc: "_start")`, isReading),
    ]);
    const peakOf = new Map(peaks.map(p => [`${p.attrId}|${p.time}`, p]));
    return means.map(m => {
      const p = peakOf.get(`${m.attrId}|${m.time}`);
      return {
        timestamp: new Date(m.time).toISOString(),
        attrId:    m.attrId,
        name:      attrName,
        value:     round2(m.value!),
        // Raw values are mostly counters, so the window's highest is the one that matters.
        rawValue:  p?.rawValue ?? m.rawValue ?? 0,
        peak:      round2(p?.value ?? m.value!),
      };
    });
  },

  async earliest(serial, attrName, start, stop) {
    if (!(start < stop)) return null;
    let first: number | null = null;
    await getQueryApi().collectRows(
      flux`${from(start, stop)} ${select(serial, attrName)} |> first() |> keep(columns: ["_time"])`,
      (values, meta) => {
        const t = Date.parse(String((meta.toObject(values) as Record<string, unknown>)['_time'] ?? ''));
        if (Number.isFinite(t) && (first === null || t < first)) first = t;
        return undefined;
      },
    );
    return first;
  },
};
