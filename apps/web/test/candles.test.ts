import { describe, expect, it } from "vitest";

import { candleStats, fromPhoenix, mergeCandles, stitchCandles, toCandles } from "@/lib/candles";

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

  it("reads Phoenix candles in milliseconds with their USD volume", () => {
    expect(
      fromPhoenix([
        { time: 1_791_007_200_000, open: 2, high: 3, low: 1, close: 2, volumeQuote: 50 },
        { time: 1_791_003_600_000, open: 1, high: 2, low: 1, close: 2 },
      ]),
    ).toEqual([
      { time: 1_791_003_600, open: 1, high: 2, low: 1, close: 2 },
      { time: 1_791_007_200, open: 2, high: 3, low: 1, close: 2, volume: 50 },
    ]);
  });

  it("continues remote history with local candles from where they begin", () => {
    const remote = [
      { time: 0, open: 100, high: 101, low: 99, close: 100, volume: 5 },
      { time: 60, open: 100, high: 102, low: 100, close: 101, volume: 7 },
      { time: 120, open: 101, high: 103, low: 101, close: 103, volume: 9 },
    ];
    const local = [
      { time: 120, open: 104, high: 104, low: 104, close: 104 },
      { time: 180, open: 104, high: 105, low: 104, close: 105 },
    ];
    expect(stitchCandles(remote, local)).toEqual([
      remote[0],
      remote[1],
      { time: 120, open: 101, high: 104, low: 101, close: 104, volume: 9 },
      local[1],
    ]);
    expect(stitchCandles(remote, [])).toBe(remote);
  });

  it("measures the last day only and sums volume", () => {
    const day = [
      { time: 0, open: 50, high: 50, low: 50, close: 50, volume: 1 },
      { time: 3_600, open: 100, high: 110, low: 95, close: 105, volume: 2 },
      { time: 90_000, open: 105, high: 106, low: 100, close: 102, volume: 3 },
    ];
    expect(candleStats(day)).toMatchObject({
      changePct: 2,
      changeUsd: 2,
      high: 110,
      low: 95,
      volume: 5,
    });
  });
});
