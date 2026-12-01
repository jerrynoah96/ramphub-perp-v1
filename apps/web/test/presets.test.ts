import { validate, type MarketRisk } from "@ramphub-perp/curve-math";
import { describe, expect, it } from "vitest";

import {
  PRESET_STYLES,
  buildPreset,
  makeSafe,
  maxSafeStart,
  type TradeInputs,
} from "@/lib/presets";

/** Phoenix SOL: 25x, maintenance half of initial margin. Prices in cents. */
const SOL: MarketRisk = { maxMultiplier: 2500, maintenanceFactorBps: 5000 };
const ticks = (usd: number) => BigInt(Math.round(usd * 100));

const inputs = (overrides: Partial<TradeInputs> = {}): TradeInputs => ({
  side: "long",
  entry: ticks(120),
  stop: ticks(114),
  takeProfit: 0n,
  startMultiplier: 1000,
  risk: SOL,
  ...overrides,
});

describe("presets", () => {
  const cases: [string, Partial<TradeInputs>][] = [
    ["long 10x, stop -5%", {}],
    ["long 10x with take-profit +10%", { takeProfit: ticks(132) }],
    ["long 5x, stop -10%", { startMultiplier: 500, stop: ticks(108) }],
    ["short 10x, stop +5%", { side: "short", stop: ticks(126) }],
    [
      "short 8x with take-profit -12%",
      { side: "short", stop: ticks(126), takeProfit: ticks(105.6), startMultiplier: 800 },
    ],
    ["long 3x, wide stop -25%", { startMultiplier: 300, stop: ticks(90) }],
  ];
  for (const [name, overrides] of cases) {
    it(`every style passes the program's validation: ${name}`, () => {
      for (const style of PRESET_STYLES) {
        const preset = buildPreset(style, inputs(overrides));
        expect(preset.safeStartMultiplier, `${style} start`).toBeNull();
        const result = validate(preset.params, SOL);
        expect(
          result.ok,
          `${style}: ${JSON.stringify(!result.ok && result.error, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`,
        ).toBe(true);
        const { side, entryPrice, startMultiplier } = preset.params;
        for (const c of preset.params.checkpoints) {
          const up = (side === "long") === c.price > entryPrice;
          if (up) expect(c.multiplier).toBeGreaterThan(startMultiplier);
          else expect(c.multiplier).toBeLessThanOrEqual(startMultiplier);
          expect(c.multiplier % 10).toBe(0);
        }
      }
    });
  }

  it("styles differ in how hard they protect and boost", () => {
    const c = buildPreset("conservative", inputs()).params;
    const a = buildPreset("aggressive", inputs()).params;
    const downs = (p: typeof c) => p.checkpoints.filter((x) => x.price < p.entryPrice);
    const ups = (p: typeof c) => p.checkpoints.filter((x) => x.price > p.entryPrice);
    expect(downs(c).length).toBeGreaterThan(downs(a).length);
    expect(Math.max(...ups(a).map((x) => x.multiplier))).toBeGreaterThan(
      Math.max(...ups(c).map((x) => x.multiplier)),
    );
    expect(c.pullback).not.toBeNull();
    expect(a.pullback).toBeNull();
  });

  it("reports a start leverage that no curve can make safe", () => {
    const preset = buildPreset("balanced", inputs({ startMultiplier: 2500, stop: ticks(100) }));
    expect(preset.safeStartMultiplier).not.toBeNull();
    expect(preset.safeStartMultiplier!).toBeLessThan(2500);
    const best = maxSafeStart("balanced", inputs({ stop: ticks(100) }));
    expect(best).toBeGreaterThanOrEqual(100);
    const ok = buildPreset("balanced", inputs({ startMultiplier: best, stop: ticks(100) }));
    expect(ok.safeStartMultiplier).toBeNull();
  });

  it("makeSafe lowers an unsafe zone to the suggested multiplier", () => {
    const params = buildPreset("balanced", inputs()).params;
    const unsafe = {
      ...params,
      checkpoints: params.checkpoints.map((c) =>
        c.price > params.entryPrice ? { ...c, multiplier: 2500 } : c,
      ),
    };
    expect(validate(unsafe, SOL).ok).toBe(false);
    const fixed = makeSafe(unsafe, SOL);
    expect(validate(fixed, SOL).ok).toBe(true);
  });

  it("prints a sample", () => {
    const p = buildPreset("balanced", inputs({ takeProfit: ticks(132) })).params;
    console.log(
      p.checkpoints.map((c) => `$${Number(c.price) / 100}: ${c.multiplier / 100}x`).join(", "),
      p.pullback,
    );
  });
});

describe("presets across many inputs", () => {
  it("always pass validation unless they report the start leverage", () => {
    let checked = 0;
    for (const side of ["long", "short"] as const) {
      for (const start of [200, 500, 1000, 1500, 2500]) {
        for (const stopPct of [2, 5, 10, 20]) {
          for (const tpPct of [0, 5, 15, 40]) {
            const stop =
              side === "long" ? ticks(120 * (1 - stopPct / 100)) : ticks(120 * (1 + stopPct / 100));
            const takeProfit =
              tpPct === 0
                ? 0n
                : side === "long"
                  ? ticks(120 * (1 + tpPct / 100))
                  : ticks(120 * (1 - tpPct / 100));
            for (const style of PRESET_STYLES) {
              const preset = buildPreset(
                style,
                inputs({ side, startMultiplier: start, stop, takeProfit }),
              );
              if (preset.reachableTakeProfit !== null) {
                // Farther than the boost ladder reaches: the reported take-profit works.
                const moved = buildPreset(
                  style,
                  inputs({
                    side,
                    startMultiplier: start,
                    stop,
                    takeProfit: preset.reachableTakeProfit,
                  }),
                );
                expect(moved.reachableTakeProfit).toBeNull();
                if (moved.safeStartMultiplier === null)
                  expect(validate(moved.params, SOL).ok).toBe(true);
                continue;
              }
              if (preset.safeStartMultiplier !== null) {
                expect(preset.safeStartMultiplier).toBeLessThan(start);
                continue;
              }
              const result = validate(preset.params, SOL);
              expect(
                result.ok,
                `${style} ${side} ${start} stop ${stopPct}% tp ${tpPct}%: ${JSON.stringify(
                  !result.ok && result.error,
                  (_, v) => (typeof v === "bigint" ? v.toString() : v),
                )} ${JSON.stringify(preset.params.checkpoints, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`,
              ).toBe(true);
              checked++;
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(100);
  });
});
