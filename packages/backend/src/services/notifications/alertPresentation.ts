import type { Alert, AlertEventType, BenchmarkCompletePayload } from '@sectorama/shared';
import { redactSecretUrl } from './channelSecrets.js';

/**
 * How an alert reads in a chat or push message, shared by every channel so a
 * given alert is titled, ranked and detailed the same way everywhere.
 *
 * Severity decides how loudly a channel announces it: critical alerts are
 * meant to wake someone (ntfy "urgent", high Gotify priority, a red Discord
 * embed), recoveries and reports arrive quietly.
 */

export type Severity = 'critical' | 'warning' | 'ok' | 'info';

export interface Presented {
  title:    string;
  emoji:    string;
  severity: Severity;
  /** The alert's own sentence. */
  summary:  string;
  /** Label / value pairs, in display order. */
  details:  Array<{ label: string; value: string }>;
}

/** Keyed by every alert event type, so a new type cannot be added without deciding how it reads. */
const ALERT_STYLE: Record<AlertEventType, Pick<Presented, 'title' | 'emoji' | 'severity'>> = {
  smart_error:          { title: 'SMART health check failed',  emoji: '🚨', severity: 'critical' },
  smart_attribute:      { title: 'SMART attribute warning',    emoji: '⚠️', severity: 'warning'  },
  temperature:          { title: 'Drive temperature high',     emoji: '🌡️', severity: 'warning'  },
  temperature_recovery: { title: 'Temperature back to normal', emoji: '✅', severity: 'ok'       },
  drive_missing:        { title: 'Drive missing',              emoji: '❌', severity: 'critical' },
  drive_returned:       { title: 'Drive is back',              emoji: '✅', severity: 'ok'       },
  benchmark_regression: { title: 'Drive slower than usual',    emoji: '🐢', severity: 'warning'  },
  benchmark_recovered:  { title: 'Drive speed back to normal', emoji: '✅', severity: 'ok'       },
  benchmark_complete:   { title: 'Benchmark report',           emoji: 'ℹ️', severity: 'info'     },
};

export function presentAlert(alert: Alert): Presented {
  // A Test-button sample: say so, calmly, instead of announcing a failure.
  if (alert.test) {
    return {
      title:    'Test notification',
      emoji:    '🔔',
      severity: 'info',
      summary:  alert.message,
      details:  [{ label: 'Channel', value: 'Working' }],
    };
  }
  const style   = ALERT_STYLE[alert.type] ?? { title: 'Sectorama alert', emoji: '⚠️', severity: 'warning' as const };
  const isTemp  = alert.type === 'temperature' || alert.type === 'temperature_recovery';
  const unit    = isTemp ? ' °C' : '';
  const details: Presented['details'] = [
    { label: 'Drive',  value: alert.driveModel },
    { label: 'Serial', value: alert.driveSerial },
  ];
  if (alert.attribute !== undefined) {
    const change = alert.previousValue !== undefined && alert.value !== undefined
      ? `${alert.previousValue} → ${alert.value}`
      : alert.value !== undefined ? String(alert.value) : '';
    details.push({ label: alert.attribute, value: change || '—' });
  } else if (alert.value !== undefined) {
    details.push({ label: isTemp ? 'Temperature' : 'Value', value: `${alert.value}${unit}` });
  }
  if (alert.threshold !== undefined) {
    details.push({ label: 'Threshold', value: `${alert.threshold}${unit}` });
  }
  return { ...style, summary: alert.message, details };
}

export function presentBenchmark(payload: BenchmarkCompletePayload): Presented {
  const ok      = payload.run.status === 'completed';
  const details: Presented['details'] = [
    { label: 'Drive',    value: `${payload.drive.vendor} ${payload.drive.model}`.trim() },
    { label: 'Run',      value: `#${payload.run.id}` },
    { label: 'Duration', value: formatDuration(payload.run.durationSeconds) },
    { label: 'Points',   value: String(payload.run.numPoints) },
  ];
  if (payload.scheduleLabel) details.push({ label: 'Schedule', value: payload.scheduleLabel });
  if (!ok && payload.run.errorMessage) details.push({ label: 'Error', value: payload.run.errorMessage });
  return {
    title:    ok ? 'Benchmark complete' : 'Benchmark failed',
    emoji:    ok ? '✅' : '❌',
    severity: ok ? 'info' : 'warning',
    summary:  ok
      ? `Benchmark run #${payload.run.id} on ${payload.drive.model} finished.`
      : `Benchmark run #${payload.run.id} on ${payload.drive.model} failed.`,
    details,
  };
}

/** Details as plain lines ("Drive: WD Red"), for channels that take text. */
export function detailLines(p: Presented): string {
  return p.details.map(d => `${d.label}: ${d.value}`).join('\n');
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60), s = seconds % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

// ─── Sending ──────────────────────────────────────────────────────────────────

/**
 * A channel that does not answer within `timeoutMs` counts as a failed
 * delivery and is retried later. Mutable only so tests need not wait 15 s.
 */
export const sendOptions = { timeoutMs: 15_000 };

/**
 * POST a JSON body and fail on any non-2xx answer. Bounded by sendOptions.timeoutMs
 * so an unresponsive server cannot hold up the delivery of other alerts.
 *
 * Redirects are not followed. fetch would turn the POST into a GET on a 301 or
 * 302 (http:// to https://, a moved ntfy server), the GET would succeed, and
 * the alert would be reported sent while nothing was published. A redirect is
 * reported as a failure that names where the server points instead.
 *
 * Error messages never contain credentials from the URL, since they are stored
 * in the alert history, returned by the API and logged. Pass `secretUrl` when
 * the URL itself is the credential (Slack, Discord, webhooks): the URL, and
 * the address a redirect points to, are then shown with their secret part
 * masked as in API responses.
 */
export async function postJson(
  url:     string,
  body:    unknown,
  label:   string,
  headers: Record<string, string> = {},
  opts:    { secretUrl?: boolean } = {},
): Promise<void> {
  const show = (target: string) => (opts.secretUrl ? redactSecretUrl(target) : redactUrl(target));
  let res: Response;
  try {
    res = await fetch(url, {
      method:   'POST',
      headers:  { 'Content-Type': 'application/json', ...headers },
      body:     JSON.stringify(body),
      redirect: 'manual',
      signal:   AbortSignal.timeout(sendOptions.timeoutMs),
    });
  } catch (err) {
    // fetch names the URL in a few errors (one it cannot parse, or with credentials);
    // describeFetchError has already masked any credentials in it.
    const why = describeFetchError(err);
    throw new Error(`${label} POST failed: ${opts.secretUrl ? why.split(redactUrl(url)).join(show(url)) : why}`);
  }
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location');
    throw new Error(
      `${label} POST failed: the server redirected (${res.status})` +
      (location ? ` to ${show(new URL(location, url).toString())}; use that URL instead` : ''),
    );
  }
  if (!res.ok) {
    // A short excerpt of the answer explains most failures (bad token, unknown topic).
    const text = (await res.text().catch(() => '')).slice(0, 200).trim();
    throw new Error(`${label} POST failed: ${res.status} ${res.statusText}${text ? ` — ${text}` : ''}`);
  }
}

/**
 * Why a request never got an answer. fetch reports every network failure as
 * "fetch failed"; the cause (refused, unknown host, certificate) is what a
 * user can act on.
 */
export function describeFetchError(err: unknown): string {
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    const ms = sendOptions.timeoutMs;
    return `no answer within ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`}`;
  }
  const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
  const code  = cause && typeof cause === 'object' && 'code' in cause ? String((cause as { code: unknown }).code) : '';
  const why   = cause instanceof Error ? cause.message : '';
  const base  = err instanceof Error ? err.message : String(err);
  return redactUrl(why && why !== base ? `${base} (${code ? `${code}: ` : ''}${why})` : code ? `${base} (${code})` : base);
}

/** Replace user:password@ in any URL inside `text` with ***@. */
export function redactUrl(text: string): string {
  return text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1***@');
}

/** The server URL without trailing slashes, so paths can be appended. */
export function baseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}
