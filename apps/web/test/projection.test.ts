import { newCurve, simulate, type MarketRisk } from "@ramphub-perp/curve-math";
import { describe, expect, it } from "vitest";

import { buildPreset, PRESET_STYLES } from "@/lib/presets";
import { normalPerp, opening, pathBetween, project, type ProjectionInput } from "@/lib/projection";

const SOL: MarketRisk = { maxMultiplier: 2500, maintenanceFactorBps: 5000 };
const ticks = (usd: number) => BigInt(Math.round(usd * 100));
const COLLATERAL = 100_000_000n;

function setup(style: (typeof PRESET_STYLES)[number], takeProfit = ticks(132)) {
  const preset = buildPreset(style, {
    side: "long",
    entry: ticks(120),
    stop: ticks(114),
    takeProfit,
    startMultiplier: 1000,
    risk: SOL,
  });
  const curve = newCurve(preset.params);
  if (!curve.ok) throw new Error("preset invalid");
  const input: ProjectionInput = {
    curve: curve.value,
    risk: SOL,
    feePpm: 350,
    minOrderNotional: ticks(120) * 100n,
  };
  return input;
}

/** Up 8%, down to the stop, in uneven moves. */
const PATH = [
  120, 121.3, 123.9, 126.2, 129.4, 127.1, 124, 122.5, 119.8, 117.2, 116, 115.1, 113.5,
].map(ticks);

describe("projection", () => {
  for (const style of PRESET_STYLES) {
    it(`matches curve-math's simulator from an open (${style})`, () => {
      const input = setup(style);
      const sim = simulate(
        {
          curve: input.curve,
          risk: SOL,
          collateral: COLLATERAL,
          feePpm: 350,
          minOrderNotional: input.minOrderNotional,
          rule: "marks",
        },
        PATH,
      );
      const open = opening(input, PATH[0]!, COLLATERAL);
      const steps = [open, ...project(input, open, PATH.slice(1))];
      expect(steps.map((s) => [s.price, s.equity, s.size, s.multiplier, s.outcome])).toEqual(
        sim.steps.map((s) => [s.price, s.equity, s.size, s.multiplier, s.outcome]),
      );
    });
  }

  it("resumes from a mid-path state exactly", () => {
    const input = setup("balanced");
    const open = opening(input, PATH[0]!, COLLATERAL);
    const all = project(input, open, PATH.slice(1));
    const middle = all[4]!;
    const resumed = project(input, middle, PATH.slice(6));
    expect(resumed).toEqual(all.slice(5));
  });

  it("paths land on every checkpoint between two prices", () => {
    const input = setup("conservative");
    const path = pathBetween(input.curve, ticks(120), ticks(114), 10);
    for (const c of input.curve.adverse) expect(path).toContain(c.price);
    expect(path.at(-1)).toBe(ticks(114));
    expect(path.every((p, i) => i === 0 || p < path[i - 1]!)).toBe(true);
  });

  it("a normal perp at 10x is liquidated by a 10% fall; the curve is not", () => {
    const input = setup("balanced", 0n);
    const open = opening(input, ticks(120), COLLATERAL);
    const normal = normalPerp(input, open, ticks(108));
    expect(normal.liquidated).toBe(true);
    expect(normal.equity).toBe(0n);
    const protectedPath = project(input, open, pathBetween(input.curve, ticks(120), ticks(108)));
    const last = protectedPath.at(-1)!;
    expect(last.outcome).toBe("stop");
    expect(last.equity).toBeGreaterThan(30_000_000n);
  });
});
