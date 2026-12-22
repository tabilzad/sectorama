/** Where a FailureLog writes its lines. */
export interface FailureLogOutput {
  warn(message: string): void;
  info(message: string): void;
}

export interface FailureLogOptions {
  /** The operation as each line starts, e.g. "[smartService] copying SMART readings to InfluxDB". */
  what: string;
  /** Minimum time between two warnings while the failures continue. */
  intervalMs: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Injectable output for tests; the console by default. */
  output?: FailureLogOutput;
}

export interface FailureLog {
  /** Record a failed attempt. Logged when it starts a run of failures or the last warning is intervalMs old. */
  failed(err: unknown): void;
  /** Record a successful attempt. Logged once when it ends a run of failures. */
  succeeded(): void;
}

const consoleOutput: FailureLogOutput = {
  warn: message => console.warn(message),
  info: message => console.log(message),
};

/**
 * Log an operation that runs often and can keep failing the same way, such as
 * writes to a server that is down, without a line per attempt: the first
 * failure is logged at once, later ones at most once per interval together
 * with the number not logged since, and the recovery once. Nothing is
 * scheduled, so it never keeps a process alive; a summary waits for the next
 * failure.
 */
export function createFailureLog(opts: FailureLogOptions): FailureLog {
  const { what, intervalMs } = opts;
  const now    = opts.now    ?? Date.now;
  const output = opts.output ?? consoleOutput;

  let failures   = 0;   // in the current run of failures
  let unlogged   = 0;   // failures since the last warning
  let lastWarnAt = 0;

  return {
    failed(err) {
      failures += 1;
      const t = now();
      if (failures > 1 && t - lastWarnAt < intervalMs) {
        unlogged += 1;
        return;
      }
      const note = failures === 1
        ? `further failures are logged at most every ${Math.round(intervalMs / 60_000)} min until it succeeds again`
        : `${unlogged} more failure(s) since the last message`;
      output.warn(`${what} failed: ${err instanceof Error ? err.message : String(err)} (${note})`);
      lastWarnAt = t;
      unlogged   = 0;
    },
    succeeded() {
      if (failures === 0) return;
      output.info(`${what} succeeded again after ${failures} failure(s)`);
      failures = 0;
      unlogged = 0;
    },
  };
}
