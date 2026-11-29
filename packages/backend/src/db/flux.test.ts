import '../test/env.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { flux } from '@influxdata/influxdb-client';
import { deletePredicate } from './flux.js';

describe('flux template tag (library guarantee this code relies on)', () => {
  it('escapes double quotes and backslashes in interpolated strings', () => {
    const q = flux`|> filter(fn: (r) => r.serial == ${'AB"C\\D'})`;
    assert.equal(q.toString(), '|> filter(fn: (r) => r.serial == "AB\\"C\\\\D")');
  });

  it('inserts numbers as numeric literals', () => {
    assert.equal(flux`range(start: ${1700000000})`.toString(), 'range(start: 1700000000)');
  });
});

describe('deletePredicate', () => {
  it('builds an exact-match predicate', () => {
    assert.equal(
      deletePredicate('benchmark_points', { run_id: '7' }),
      '_measurement="benchmark_points" AND run_id="7"',
    );
  });

  it('escapes quotes and backslashes in tag values', () => {
    assert.equal(
      deletePredicate('benchmark_points', { serial: 'S"N\\1' }),
      '_measurement="benchmark_points" AND serial="S\\"N\\\\1"',
    );
  });

  it('rejects tag keys that are not identifiers', () => {
    assert.throws(() => deletePredicate('m', { 'run_id" OR 1=1 OR x': '1' }), /Invalid tag key/);
  });

  it('rejects control characters in values', () => {
    assert.throws(() => deletePredicate('m', { serial: 'a\nb' }), /control characters/);
  });
});
