// Helpers for the InfluxDB calls that still build request text by hand.
// Time bounds for history queries live in utils/timeBound.ts.

// ─── Delete predicates ────────────────────────────────────────────────────────

const TAG_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Quote a value for the double-quoted string syntax of the /api/v2/delete predicate. */
function quotePredicateValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(value)) {
    throw new Error('Predicate values must not contain control characters');
  }
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Build an InfluxDB delete predicate from a measurement and exact tag matches,
 * e.g. `_measurement="benchmark_points" AND run_id="7"`. Tag keys are
 * restricted to identifier characters; values are escaped.
 */
export function deletePredicate(measurement: string, tags: Record<string, string>): string {
  const clauses = [`_measurement=${quotePredicateValue(measurement)}`];
  for (const [key, value] of Object.entries(tags)) {
    if (!TAG_KEY_RE.test(key)) {
      throw new Error(`Invalid tag key: ${JSON.stringify(key)}`);
    }
    clauses.push(`${key}=${quotePredicateValue(value)}`);
  }
  return clauses.join(' AND ');
}
