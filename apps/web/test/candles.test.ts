import { describe, expect, it } from "vitest";

import { candleStats, mergeCandles, toCandles } from "@/lib/candles";

describe("candles", () => {
  it("buckets samples into joined OHLC candles", () => {
    const candles = toCandles(
      [
        { t: 60_000, usd: 100 },
        { t: 70_000, usd: 102 },
        { t: 80_000, usd: 99 },
        { t: 125_000, usd: 101 },
      ],
      60,
    );
    expect(candles).toEqual([
      { time: 60, open: 100, high: 102, low: 99, close: 99 },
      { time: 120, open: 99, high: 101, low: 99, close: 101 },
    ]);
  });

  it("merges newer candles over older ones", () => {
    const merged = mergeCandles(
      [{ time: 60, open: 100, high: 101, low: 99, close: 100 }],
      [
        { time: 60, open: 100, high: 103, low: 100, close: 102 },
        { time: 120, open: 102, high: 102, low: 102, close: 102 },
      ],
    );
    expect(merged).toEqual([
      { time: 60, open: 100, high: 103, low: 99, close: 102 },
      { time: 120, open: 102, high: 102, low: 102, close: 102 },
    ]);
    expect(candleStats(merged)).toMatchObject({
      changePct: 2,
      high: 103,
      low: 99,
      sinceSeconds: 60,
    });
    expect(candleStats([])).toBeNull();
  });
});
