import { validate, type CurveParams, type MarketRisk } from "@ramphub-perp/curve-math";
import { describe, expect, it } from "vitest";

import { describeCurve, explainError } from "@/lib/explain";
import { buildPreset } from "@/lib/presets";

const SOL: MarketRisk = { maxMultiplier: 2500, maintenanceFactorBps: 5000 };
/** Prices in cents: tick size 100 quote lots per lot with 2 lot decimals. */
const market = { symbol: "SOL", tickSize: 100n, baseLotDecimals: 2 };
const ticks = (usd: number) => BigInt(Math.round(usd * 100));

const base: CurveParams = buildPreset("balanced", {
  side: "long",
  entry: ticks(100),
  stop: ticks(95),
  takeProfit: 0n,
  startMultiplier: 1000,
  risk: SOL,
}).params;

it("the base curve is valid", () => {
  expect(validate(base, SOL).ok).toBe(true);
});

describe("describeCurve", () => {
  it("says what happens where, in plain words", () => {
    const text = describeCurve(base, market).map((s) => `${s.tone}: ${s.text}`);
    expect(text[0]).toBe("neutral: You start at 10x.");
    expect(text).toContain("protect: If SOL falls to $98.50, your leverage drops to 7x.");
    expect(
      text.some((t) =>
        /^boost: If SOL rises to \$\d+\.\d{2}, your leverage grows to \d+(\.\d+)?x\.$/.test(t),
      ),
    ).toBe(true);
    expect(text.at(-1)).toBe(
      "floor: Your stop-loss at $95.00 closes everything, even if nothing else runs.",
    );
  });

  it("mirrors the wording for shorts", () => {
    const short = buildPreset("conservative", {
      side: "short",
      entry: ticks(100),
      stop: ticks(110),
      takeProfit: ticks(80),
      startMultiplier: 500,
      risk: SOL,
    }).params;
    const text = describeCurve(short, market).map((s) => s.text);
    expect(text.some((t) => t.startsWith("If SOL rises to") && t.includes("drops to"))).toBe(true);
    expect(text.some((t) => t.startsWith("If SOL falls to") && t.includes("grows to"))).toBe(true);
    expect(text.some((t) => t.includes("new low"))).toBe(true);
  });
});

describe("explainError", () => {
  it("names an unsafe zone and offers the highest safe leverage", () => {
    const unsafe: CurveParams = {
      ...base,
      checkpoints: base.checkpoints.map((c) =>
        c.price > base.entryPrice ? { ...c, multiplier: 2500 } : c,
      ),
    };
    const result = validate(unsafe, SOL);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const explanation = explainError(result.error, unsafe, market);
    expect(explanation.title).toBe("25x is too high here");
    expect(explanation.detail).toMatch(
      /could liquidate you before the next step\. The highest safe leverage there is \d+(\.\d+)?x\./,
    );
    const fixed = explanation.fix!.apply(unsafe);
    const again = validate(fixed, SOL);
    // One fix repairs one zone; repeated fixes converge.
    let current = fixed;
    let next = again;
    for (let i = 0; i < 16 && !next.ok; i++) {
      current = explainError(next.error, current, market).fix!.apply(current);
      next = validate(current, SOL);
    }
    expect(next.ok).toBe(true);
  });

  it("explains every structural error with a fix where one exists", () => {
    const cases: [CurveParams, string][] = [
      [{ ...base, takeProfitPrice: ticks(95) }, "Your take-profit must be above your entry"],
      [
        { ...base, checkpoints: [...base.checkpoints, { price: ticks(85), multiplier: 300 }] },
        "A level is past your stop",
      ],
      [{ ...base, startMultiplier: 3000 }, "SOL allows at most 25x"],
      [
        { ...base, checkpoints: base.checkpoints.filter((c) => c.price < base.entryPrice) },
        "Pullback protection needs a boost level",
      ],
    ];
    for (const [params, title] of cases) {
      const result = validate(params, SOL);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      const explanation = explainError(result.error, params, market);
      expect(explanation.title).toBe(title);
      expect(explanation.fix).not.toBeNull();
      const repaired = validate(explanation.fix!.apply(params), SOL);
      expect(repaired.ok || repaired.error.name !== result.error.name).toBe(true);
    }
  });
});
