import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTimeBound, TIME_BOUND_PATTERN } from './timeBound.js';

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);   // 2026-06-15T12:00:00Z

describe('resolveTimeBound', () => {
  it('counts relative durations back from now', () => {
    assert.equal(resolveTimeBound('-500ms', NOW), NOW - 500);
    assert.equal(resolveTimeBound('-45s',   NOW), NOW - 45_000);
    assert.equal(resolveTimeBound('-30m',   NOW), NOW - 30 * 60_000);
    assert.equal(resolveTimeBound('-24h',   NOW), NOW - 24 * 3_600_000);
    assert.equal(resolveTimeBound('-7d',    NOW), NOW - 7 * 86_400_000);
    assert.equal(resolveTimeBound('-2w',    NOW), NOW - 14 * 86_400_000);
  });

  it('treats months and years as calendar units', () => {
    assert.equal(resolveTimeBound('-1mo', NOW), Date.UTC(2026, 4, 15, 12, 0, 0));
    assert.equal(resolveTimeBound('-18mo', NOW), Date.UTC(2024, 11, 15, 12, 0, 0));
    assert.equal(resolveTimeBound('-1y',  NOW), Date.UTC(2025, 5, 15, 12, 0, 0));
  });

  it('clamps to the last day of a shorter month instead of rolling over', () => {
    assert.equal(resolveTimeBound('-1mo', Date.UTC(2026, 2, 31, 8, 30, 0)), Date.UTC(2026, 1, 28, 8, 30, 0));
    assert.equal(resolveTimeBound('-1y',  Date.UTC(2024, 1, 29, 0, 0, 0)),  Date.UTC(2023, 1, 28, 0, 0, 0));
  });

  it('maps a bound before the representable range to the beginning of time', () => {
    assert.equal(resolveTimeBound('-999999y', NOW), 0);
  });

  it('resolves now() to the given instant', () => {
    assert.equal(resolveTimeBound('now()', NOW), NOW);
  });

  it('parses RFC 3339 timestamps, with offsets and sub-millisecond fractions', () => {
    assert.equal(resolveTimeBound('2026-01-02T03:04:05Z', NOW),               Date.UTC(2026, 0, 2, 3, 4, 5));
    assert.equal(resolveTimeBound('2026-01-02T03:04:05.123+02:00', NOW),      Date.UTC(2026, 0, 2, 1, 4, 5, 123));
    assert.equal(resolveTimeBound('2026-01-02T03:04:05.123456789Z', NOW),     Date.UTC(2026, 0, 2, 3, 4, 5, 123));
  });

  it('rejects anything that is not a duration, timestamp, or now()', () => {
    for (const bad of [
      '',
      '7d',
      '+7d',
      '-7d) |> yield()',
      'now() |> drop()',
      '2026-01-02',
      '-7d"',
      "-7d' OR 1=1",
      '2026-13-45T99:99:99Z',
    ]) {
      assert.throws(() => resolveTimeBound(bad, NOW), /Invalid time bound/, `expected rejection for ${JSON.stringify(bad)}`);
    }
  });

  it('exposes a pattern that AJV can compile under the u flag', () => {
    const re = new RegExp(TIME_BOUND_PATTERN, 'u');
    assert.ok(re.test('-90d'));
    assert.ok(re.test('now()'));
    assert.ok(!re.test('-90d; drop'));
  });
});
