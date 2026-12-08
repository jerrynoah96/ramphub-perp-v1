import { afterEach, describe, expect, it, vi } from "vitest";

import {
  bookRows,
  clearBookCache,
  depthUsd,
  loadBook,
  midPrice,
  normaliseBook,
  spreadPct,
} from "../lib/orderbook";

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

describe("loadBook", () => {
  const sol = { symbol: "SOL", venue: "stub" } as const;
  const ok = (bid: number) =>
    new Response(JSON.stringify({ bids: [[bid, 1]], asks: [[bid + 1, 1]] }), { status: 200 });
  const limited = () => new Response("{}", { status: 429 });

  afterEach(() => {
    clearBookCache();
    vi.unstubAllGlobals();
  });

  it("shows Phoenix's live book next to the simulated market, marked as a reference", async () => {
    const fetch = vi.fn(async () => ok(100));
    vi.stubGlobal("fetch", fetch);
    const book = await loadBook(sol, () => 0);
    expect(book).toMatchObject({ reference: true, bids: [[100, 1]] });
    expect(String((fetch.mock.calls[0] as unknown[])[0])).toContain("/v1/view/orderbook/SOL");
  });

  it("shares one fetch between callers and reuses a fresh answer", async () => {
    const fetch = vi.fn(async () => ok(100));
    vi.stubGlobal("fetch", fetch);
    let t = 0;
    const now = () => t;
    await Promise.all([loadBook(sol, now), loadBook(sol, now)]);
    t = 1_000;
    await loadBook(sol, now);
    expect(fetch).toHaveBeenCalledTimes(1);
    t = 2_000;
    await loadBook(sol, now);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps the last book through a rate limit while it is recent", async () => {
    const fetch = vi.fn(async () => ok(100));
    vi.stubGlobal("fetch", fetch);
    let t = 0;
    const now = () => t;
    await loadBook(sol, now);
    fetch.mockImplementation(async () => limited());
    t = 5_000;
    expect(await loadBook(sol, now)).toMatchObject({ bids: [[100, 1]] });
    t = 40_000;
    await expect(loadBook(sol, now)).rejects.toThrow("HTTP 429");
  });
});
