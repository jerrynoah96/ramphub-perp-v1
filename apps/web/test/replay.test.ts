import { validate } from "@ramphub-perp/curve-math";
import { describe, expect, it } from "vitest";

import type { Candle } from "@/lib/candles";
import { candleLegs, runReplay, type ReplayMarket, type ReplaySettings } from "@/lib/replay";

/** Phoenix's SOL market shape: $0.01 ticks, 0.01 SOL lots, 25x. */
const SOL: ReplayMarket = {
  symbol: "SOL",
  tickSize: 100n,
  baseLotDecimals: 2,
  maxLeverage: 25,
  maintenanceFactorBps: 5000,
  takerFeePpm: 350,
};

const settings = (overrides: Partial<ReplaySettings> = {}): ReplaySettings => ({
  side: "long",
  leverage: 1000,
  style: "balanced",
  stopPct: 0.08,
  takeProfitPct: null,
  collateralUsd: 100,
  ...overrides,
});

/** One candle per price, with no range inside it. */
const flat = (prices: number[]): Candle[] =>
  prices.map((p, i) => ({ time: i * 3600, open: p, high: p, low: p, close: p }));

describe("replay", () => {
  it("walks each candle adverse extreme first", () => {
    const candle = { time: 0, open: 100, high: 104, low: 97, close: 101 };
    expect(candleLegs(candle, "long")).toEqual([97, 104, 101]);
    expect(candleLegs(candle, "short")).toEqual([104, 97, 101]);
  });

  it("costs only the opening fee on a flat market, the same for all three accounts", () => {
    const run = runReplay(flat([100, 100, 100, 100]), 0, SOL, settings());
    expect(run.frames).toHaveLength(4);
    const last = run.frames.at(-1)!.accounts;
    // The preset opens at the highest leverage that is safe with an 8% stop
    // at a 50% maintenance factor, at most 10x; the opening pays 3.5 bps of
    // that notional.
    const leverage = run.leverage / 100;
    expect(leverage).toBeLessThanOrEqual(10);
    const afterFee = 100 - 100 * leverage * 0.00035;
    for (const id of ["normal", "protected", "pullback"] as const) {
      expect(last[id].equity).toBeCloseTo(afterFee, 1);
      expect(last[id].outcome).toBeNull();
    }
    expect(last.normal.leverage).toBeCloseTo(leverage, 1);
    expect(last.protected.leverage).toBe(leverage);
    expect(run.summaries.protected.resizes).toBe(0);
  });

  it("stops out with money left where a normal perp is liquidated", () => {
    // A slide to -7% then a crash candle through the stop.
    const prices = [100, 99, 98, 97, 96, 95, 94, 93];
    const candles = flat(prices);
    candles.push({ time: 8 * 3600, open: 93, high: 93, low: 85, close: 86 });
    const run = runReplay(candles, 0, SOL, settings());
    const last = run.frames.at(-1)!.accounts;
    expect(last.normal.outcome).toBe("liquidated");
    expect(last.normal.equity).toBe(0);
    expect(last.protected.outcome).toBe("stop");
    expect(last.protected.equity).toBeGreaterThan(20);
    expect(last.protected.leverage).toBe(0);
    // Leverage stepped down at its marks on the way, and nowhere else
    // (D-051).
    expect(run.summaries.protected.resizes).toBeGreaterThan(0);
    expect(run.frames[6]!.accounts.protected.leverage).toBeLessThan(10);
  });

  it("keeps more of a run-up with pullback protection on", () => {
    const up = [100, 101, 102, 103, 104, 105, 106, 107, 108];
    const run = runReplay(flat([...up, 107, 106, 105, 104, 103, 102]), 0, SOL, settings());
    const last = run.frames.at(-1)!.accounts;
    expect(last.pullback.equity).toBeGreaterThan(last.protected.equity);
    expect(run.pullbackParams.pullback).not.toBeNull();
    expect(run.params.pullback).toBeNull();
    // Both protected accounts had stepped up past the normal perp at the top.
    const top = run.frames[8]!.accounts;
    expect(top.protected.equity).toBeGreaterThan(top.normal.equity);
  });

  it("lowers leverage the curve cannot hold safely and reports it", () => {
    const run = runReplay(flat([100, 101]), 0, SOL, settings({ leverage: 2500, stopPct: 0.1 }));
    expect(run.leverage).toBeLessThan(2500);
    expect(run.frames[0]!.accounts.protected.leverage).toBe(run.leverage / 100);
    // The lowered curve is safe: the position opened at entry survives to its
    // first adverse boundary, the stop included (REVIEW.md H-1).
    const risk = { maxMultiplier: 2500, maintenanceFactorBps: 5000 };
    expect(validate(run.params, risk).ok).toBe(true);
    expect(validate(run.pullbackParams, risk).ok).toBe(true);
    // Pullback protection is set only when an up level can arm it.
    const entry = run.params.entryPrice;
    const hasUp = run.pullbackParams.checkpoints.some((c) => c.price > entry);
    expect(run.pullbackParams.pullback !== null).toBe(hasUp);
  });

  it("mirrors everything for a short", () => {
    const run = runReplay(
      flat([100, 101, 102, 103, 104, 105]),
      0,
      SOL,
      settings({ side: "short" }),
    );
    const last = run.frames.at(-1)!.accounts;
    expect(last.normal.equity).toBeLessThan(100);
    expect(last.protected.equity).toBeGreaterThan(last.normal.equity);
  });
});
