import { evaluate, initialState, newCurve, type CurveParams } from "@ramphub-perp/curve-math";
import { describe, expect, it } from "vitest";

import {
  planSteps,
  fundingPerDayUsd,
  liquidationUsd,
  nextMarks,
  normalPerpNow,
  tipStepsLeft,
} from "../lib/insights";

// Prices in cents (ticks); the brief's fixture curve from $100.
const t = (usd: number) => BigInt(Math.round(usd * 100));
/** Units where one tick is one cent. */
const UNITS = { tickSize: 100n, baseLotDecimals: 2 };
const FIXTURE: CurveParams = {
  side: "long",
  entryPrice: t(100),
  startMultiplier: 1000,
  stopPrice: t(90),
  takeProfitPrice: t(110),
  checkpoints: [
    { price: t(97), multiplier: 700 },
    { price: t(95), multiplier: 500 },
    { price: t(92), multiplier: 300 },
    { price: t(103), multiplier: 1200 },
    { price: t(106), multiplier: 1500 },
  ],
  recoveryBufferBps: 50,
  bandBps: 0,
  safetyMarginBps: 200,
  pullback: null,
};
const curve = (params: CurveParams = FIXTURE) => {
  const built = newCurve(params);
  if (!built.ok) throw new Error(built.error.name);
  return built.value;
};
// 25x market, maintenance at half the initial margin: 2% of notional.
const RISK = { maxLeverage: 25, maintenanceFactorBps: 5000, takerFeePpm: 0 };

describe("liquidationUsd", () => {
  it("matches the maintenance formula on both sides", () => {
    // $1,000 at 5x from $100: 50 units; long (5000 - 1000) / (50 * 0.98).
    expect(liquidationUsd("long", 5000, 1000, 100, RISK)).toBeCloseTo(81.6327, 3);
    expect(liquidationUsd("short", 5000, 1000, 100, RISK)).toBeCloseTo(117.6471, 3);
  });

  it("is absent when flat or when a long cannot be liquidated", () => {
    expect(liquidationUsd("long", 0, 1000, 100, RISK)).toBeNull();
    expect(liquidationUsd("long", 900, 1000, 100, RISK)).toBeNull();
  });
});

describe("nextMarks", () => {
  it("names the next level each way from the open", () => {
    const c = curve();
    const next = nextMarks(c, initialState(c, 2000), t(100), 2000);
    expect(next.adverse).toEqual({ price: t(97), multiplier: 700 });
    expect(next.favourable).toEqual({ price: t(103), multiplier: 1200 });
  });

  it("follows the recovery buffer after a step down", () => {
    const c = curve();
    // Stepped down at 97 and now at 96: back to 10x only from 97 * 1.005.
    const state = evaluate(c, initialState(c, 2000), t(96), 2000).state;
    const next = nextMarks(c, state, t(96), 2000);
    expect(next.adverse).toEqual({ price: t(95), multiplier: 500 });
    expect(next.favourable?.multiplier).toBe(1000);
    expect(next.favourable!.price).toBeGreaterThan(t(97));
    expect(next.favourable!.price).toBeLessThanOrEqual(t(97.49));
  });

  it("includes the pullback cap and leaves out moves past the stop", () => {
    const c = curve({
      ...FIXTURE,
      checkpoints: [{ price: t(103), multiplier: 1200 }],
      pullback: { trigger: { kind: "absolute", value: t(1) }, multiplier: 500 },
    });
    // At a new best of 105 above the boost level: a $1 dip caps it at 5x.
    let state = initialState(c, 2000);
    for (const p of [103, 105]) state = evaluate(c, state, t(p), 2000).state;
    const next = nextMarks(c, state, t(105), 2000);
    expect(next.adverse).toEqual({ price: t(104), multiplier: 500 });
    // No marks below entry: nothing until the stop.
    const flat = curve({ ...FIXTURE, checkpoints: [] });
    expect(nextMarks(flat, initialState(flat, 2000), t(100), 2000)).toEqual({
      adverse: null,
      favourable: null,
    });
  });

  it("mirrors for a short", () => {
    const short = curve({
      ...FIXTURE,
      side: "short",
      stopPrice: t(110),
      takeProfitPrice: t(90),
      checkpoints: [
        { price: t(103), multiplier: 700 },
        { price: t(97), multiplier: 1200 },
      ],
    });
    const next = nextMarks(short, initialState(short, 2000), t(100), 2000);
    expect(next.adverse).toEqual({ price: t(103), multiplier: 700 });
    expect(next.favourable).toEqual({ price: t(97), multiplier: 1200 });
  });
});

describe("planSteps", () => {
  it("lists protection steps first, then boosts, from the entry, in words", () => {
    const steps = planSteps(FIXTURE, UNITS);
    expect(steps.map((s) => `${s.tone} ${s.move} → ${s.leverage}`)).toEqual([
      "protect -3.0% → 7x",
      "protect -5.0% → 5x",
      "protect -8.0% → 3x",
      "boost +3.0% → 12x",
      "boost +6.0% → 15x",
    ]);
    expect(steps[0]!.when).toMatch(/^falls to \$97/);
    expect(steps[3]!.when).toMatch(/^rises to \$103/);
  });
});

describe("tipStepsLeft and funding", () => {
  it("counts the paid steps above the vault's rent", () => {
    expect(tipStepsLeft(890_880n + 40n * 5_000n, 5_000n)).toBe(40);
    expect(tipStepsLeft(890_880n, 5_000n)).toBe(0);
    expect(tipStepsLeft(1_000_000n, 0n)).toBe(0);
  });

  it("estimates a day of funding with the right sign", () => {
    // 0.001% an hour on $5,000: longs pay $1.20 a day, shorts receive it.
    expect(fundingPerDayUsd("long", 5000, 0.001)).toBeCloseTo(1.2, 6);
    expect(fundingPerDayUsd("short", 5000, 0.001)).toBeCloseTo(-1.2, 6);
  });
});

describe("normalPerpNow", () => {
  const base = {
    side: "long" as const,
    depositedUsd: 1000,
    entryUsd: 100,
    startLeverage: 500,
    market: RISK,
  };
  it("holds the opening size and its PnL", () => {
    expect(normalPerpNow({ ...base, priceUsd: 90, observedUsd: [95] })).toEqual({
      equityUsd: 500,
      liquidated: false,
    });
  });
  it("is liquidated if any price seen crossed its liquidation price", () => {
    expect(normalPerpNow({ ...base, priceUsd: 95, observedUsd: [81] })).toEqual({
      equityUsd: 0,
      liquidated: true,
    });
  });
});
