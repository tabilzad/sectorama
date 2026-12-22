import '../test/env.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFailureLog } from './failureLog.js';

const MIN = 60_000;

/** A failure log on a hand-driven clock that records what it would print. */
function harness() {
  let clock = 1_000_000;
  const lines: string[] = [];
  const log = createFailureLog({
    what:       'copying to the store',
    intervalMs: 10 * MIN,
    now:        () => clock,
    output:     { warn: m => lines.push(`warn ${m}`), info: m => lines.push(`info ${m}`) },
  });
  return { log, lines, advance: (ms: number) => { clock += ms; } };
}

describe('createFailureLog', () => {
  it('logs the first failure at once and stays quiet for the rest of the interval', () => {
    const { log, lines, advance } = harness();
    log.failed(new Error('connect ECONNREFUSED'));
    for (let i = 0; i < 20; i++) {
      advance(29_000);
      log.failed(new Error('connect ECONNREFUSED'));
    }
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^warn copying to the store failed: connect ECONNREFUSED \(further failures are logged at most every 10 min/);
  });

  it('logs one summary per interval with the number of failures it did not log', () => {
    const { log, lines, advance } = harness();
    log.failed(new Error('down'));
    for (let i = 0; i < 4; i++) { advance(MIN); log.failed(new Error('down')); }
    advance(6 * MIN);
    log.failed(new Error('still down'));
    assert.deepEqual(lines.slice(1), ['warn copying to the store failed: still down (4 more failure(s) since the last message)']);

    // The interval restarts from the summary.
    advance(9 * MIN);
    log.failed(new Error('still down'));
    assert.equal(lines.length, 2);
    advance(MIN);
    log.failed(new Error('still down'));
    assert.equal(lines.at(-1), 'warn copying to the store failed: still down (1 more failure(s) since the last message)');
  });

  it('logs the recovery once and treats the next failure as a new first failure', () => {
    const { log, lines, advance } = harness();
    log.succeeded();
    assert.deepEqual(lines, [], 'success without earlier failures is silent');

    log.failed(new Error('down'));
    log.failed(new Error('down'));
    log.failed(new Error('down'));
    log.succeeded();
    log.succeeded();
    assert.deepEqual(lines.slice(1), ['info copying to the store succeeded again after 3 failure(s)']);

    advance(MIN);   // well inside the interval of the earlier warning
    log.failed('unauthorized');
    assert.equal(lines.length, 3);
    assert.match(lines[2]!, /^warn copying to the store failed: unauthorized \(further failures/);
  });
});
