import { describe, expect, it } from "vitest";

import { bookRows, depthUsd, midPrice, normaliseBook, spreadPct } from "../lib/orderbook";

describe("order book helpers", () => {
  const book = normaliseBook({
    bids: [
      [99, 2],
      [100, 1],
      [98, 5],
    ],
    asks: [
      [102, 3],
      [101, 1],
      [0, 4],
    ],
  });

  it("sorts best first and drops bad levels", () => {
    expect(book.bids.map(([p]) => p)).toEqual([100, 99, 98]);
    expect(book.asks.map(([p]) => p)).toEqual([101, 102]);
  });

  it("finds the mid and spread", () => {
    expect(midPrice(book)).toBe(100.5);
    expect(spreadPct(book)).toBeCloseTo((1 / 100.5) * 100, 10);
  });

  it("sums dollars within a band of the mid", () => {
    // Within 1% of 100.5: bids >= 99.495 (100), asks <= 101.505 (101).
    expect(depthUsd(book, 1)).toBe(100 * 1 + 101 * 1);
    expect(depthUsd(normaliseBook({ bids: [], asks: [[1, 1]] }))).toBeNull();
  });

  it("adds running totals", () => {
    expect(bookRows(book.bids, 2)).toEqual([
      { price: 100, size: 1, total: 1 },
      { price: 99, size: 2, total: 3 },
    ]);
  });
});
