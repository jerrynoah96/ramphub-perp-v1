/** The crank's main loop: tick, pause, back off after errors. */

export type Log = (entry: Record<string, unknown>) => void;

/** One JSON object per line on stdout; bigints become strings. */
export const jsonLog: Log = (entry) => {
  process.stdout.write(
    `${JSON.stringify({ ts: new Date().toISOString(), ...entry }, (_, v) =>
      typeof v === "bigint" ? v.toString() : v,
    )}\n`,
  );
};

export interface LoopOptions {
  intervalMs: number;
  /** Longest pause after repeated failures. */
  maxBackoffMs?: number;
  once?: boolean;
  signal?: AbortSignal;
  log?: Log;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Pause after `failures` consecutive failed passes: doubling, capped. */
export function backoffMs(intervalMs: number, failures: number, maxMs: number): number {
  if (failures === 0) return intervalMs;
  return Math.min(intervalMs * 2 ** Math.min(failures, 16), maxMs);
}

/**
 * Run `tick` until aborted (or once). A thrown error is logged and the next
 * pass waits longer; one success resets the pause. Returns the number of
 * passes that failed in a row when it stopped.
 */
export async function runLoop(tick: () => Promise<void>, options: LoopOptions): Promise<number> {
  const sleep = options.sleep ?? abortableSleep;
  const maxBackoff = options.maxBackoffMs ?? 60_000;
  let failures = 0;
  while (!options.signal?.aborted) {
    try {
      await tick();
      failures = 0;
    } catch (error) {
      failures++;
      options.log?.({
        event: "tick_error",
        failures,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    if (options.once) break;
    await sleep(backoffMs(options.intervalMs, failures, maxBackoff), options.signal);
  }
  return failures;
}
