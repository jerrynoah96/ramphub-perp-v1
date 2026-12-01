import { describe, expect, it } from "vitest";

import { backoffMs, runLoop } from "../src/runner.js";

describe("runLoop", () => {
  it("doubles the pause after failures and resets after a success", async () => {
    const outcomes = [false, false, true, false];
    const pauses: number[] = [];
    const stop = new AbortController();
    const logged: unknown[] = [];
    await runLoop(
      async () => {
        const ok = outcomes.shift();
        if (ok === undefined) {
          stop.abort();
          return;
        }
        if (!ok) throw new Error("rpc down");
      },
      {
        intervalMs: 1_000,
        maxBackoffMs: 3_000,
        signal: stop.signal,
        log: (entry) => logged.push(entry),
        sleep: async (ms) => {
          pauses.push(ms);
        },
      },
    );
    expect(pauses).toEqual([2_000, 3_000, 1_000, 2_000, 1_000]);
    expect(logged).toEqual([
      { event: "tick_error", failures: 1, message: "rpc down" },
      { event: "tick_error", failures: 2, message: "rpc down" },
      { event: "tick_error", failures: 1, message: "rpc down" },
    ]);
  });

  it("runs once and reports a failure", async () => {
    let calls = 0;
    const failures = await runLoop(
      async () => {
        calls++;
        throw new Error("boom");
      },
      { intervalMs: 1, once: true },
    );
    expect(calls).toBe(1);
    expect(failures).toBe(1);
  });

  it("caps the backoff", () => {
    expect(backoffMs(2_000, 0, 60_000)).toBe(2_000);
    expect(backoffMs(2_000, 3, 60_000)).toBe(16_000);
    expect(backoffMs(2_000, 50, 60_000)).toBe(60_000);
  });
});
