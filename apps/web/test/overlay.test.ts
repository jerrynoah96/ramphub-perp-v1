import { describe, expect, it } from "vitest";

import { curveOverlay } from "@/lib/overlay";

const MARKET = { tickSize: 100n, baseLotDecimals: 2 };

/** The brief's fixture curve with prices in cents (1 tick = $0.01 here). */
const params = {
  side: "long" as const,
  entryPrice: 10_000n,
  startMultiplier: 1000,
  stopPrice: 9_000n,
  takeProfitPrice: 11_000n,
  checkpoints: [
    { price: 9_700n, multiplier: 700 },
    { price: 9_500n, multiplier: 500 },
    { price: 9_200n, multiplier: 300 },
    { price: 10_300n, multiplier: 1200 },
    { price: 10_600n, multiplier: 1500 },
  ],
  recoveryBufferBps: 0,
  bandBps: 0,
  safetyMarginBps: 200,
  pullback: null,
};

describe("curveOverlay", () => {
  it("draws every checkpoint, the exits and one band per zone", () => {
    const { lines, bands } = curveOverlay(params, MARKET, 10_000n);
    expect(lines.map((l) => [l.kind, l.price, l.title])).toEqual([
      ["stop", 90, "Stop"],
      ["takeProfit", 110, "TP"],
      ["protect", 97, "7x"],
      ["protect", 95, "5x"],
      ["protect", 92, "3x"],
      ["boost", 103, "12x"],
      ["boost", 106, "15x"],
    ]);
    expect(bands.map((b) => [b.low, b.high, b.tone, b.label])).toEqual([
      [90, 92, "protect", "3x"],
      [92, 95, "protect", "5x"],
      [95, 97, "protect", "7x"],
      [97, 103, "start", "10x"],
      [103, 106, "boost", "12x"],
      [106, 110, "boost", "15x"],
    ]);
    expect(bands.filter((b) => b.active).map((b) => b.label)).toEqual(["10x"]);
  });

  it("leaves the last zone open without a take-profit and marks the entry on request", () => {
    const { lines, bands } = curveOverlay({ ...params, takeProfitPrice: 0n }, MARKET, 10_700n, {
      entry: true,
    });
    expect(lines.find((l) => l.kind === "takeProfit")).toBeUndefined();
    expect(lines.find((l) => l.kind === "entry")?.price).toBe(100);
    expect(bands.at(-1)).toMatchObject({ low: 106, high: Infinity, active: true });
  });
});
