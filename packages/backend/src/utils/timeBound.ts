/**
 * Time bounds accepted by the history endpoints:
 *   - a relative duration counted back from now, such as -7d, -24h or -30m
 *   - now()
 *   - an RFC 3339 timestamp such as 2026-01-02T03:04:05Z
 *
 * Exposed as a JSON Schema `pattern` string so routes reject anything else
 * with a 400 before a handler runs.
 */
export const TIME_BOUND_PATTERN =
  '^(-[0-9]{1,6}(ms|s|m|h|d|w|mo|y)|now\\(\\)|' +
  '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2}))$';

/** Thrown for a bound that is malformed or names a date that does not exist. */
export class InvalidTimeBoundError extends Error {
  constructor(value: string) {
    super(`Invalid time bound: ${JSON.stringify(value)}`);
    this.name = 'InvalidTimeBoundError';
  }
}

const TIME_BOUND_RE = new RegExp(TIME_BOUND_PATTERN);
const RELATIVE_RE   = /^-([0-9]{1,6})(ms|s|m|h|d|w|mo|y)$/;

const FIXED_UNIT_MS: Record<string, number> = {
  ms: 1,
  s:  1_000,
  m:  60_000,
  h:  3_600_000,
  d:  86_400_000,
  w:  604_800_000,
};

/**
 * `months` calendar months before `now`, keeping the time of day. A day that
 * does not exist in the target month (31 March minus one month) is clamped to
 * that month's last day instead of rolling over into the next one.
 */
function monthsBefore(now: number, months: number): number {
  const d      = new Date(now);
  const total  = d.getUTCFullYear() * 12 + d.getUTCMonth() - months;
  const year   = Math.floor(total / 12);
  const month  = total - year * 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const t = Date.UTC(
    year, month, Math.min(d.getUTCDate(), lastDay),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds(),
  );
  // Date.UTC maps years 0-99 to 1900-1999 and returns NaN outside the Date
  // range. Bounds that far back mean "from the beginning" for history queries.
  return year < 100 || Number.isNaN(t) ? 0 : t;
}

/**
 * Resolve a time bound to Unix milliseconds. `now` is injectable so both ends
 * of a range are resolved against the same instant.
 */
export function resolveTimeBound(value: string, now: number = Date.now()): number {
  if (!TIME_BOUND_RE.test(value)) throw new InvalidTimeBoundError(value);
  if (value === 'now()') return now;

  const relative = RELATIVE_RE.exec(value);
  if (relative) {
    const count = Number(relative[1]);
    const unit  = relative[2]!;
    if (unit === 'mo') return monthsBefore(now, count);
    if (unit === 'y')  return monthsBefore(now, count * 12);
    return now - count * FIXED_UNIT_MS[unit]!;
  }

  // RFC 3339. JavaScript dates carry milliseconds, so finer fractions are truncated.
  const ms = Date.parse(value.replace(/(\.[0-9]{3})[0-9]+/, '$1'));
  if (Number.isNaN(ms)) throw new InvalidTimeBoundError(value);
  return ms;
}
