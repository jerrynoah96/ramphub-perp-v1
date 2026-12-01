/**
 * Order books and funding for display. On a local Phoenix exchange the book
 * comes from the control API (the mirrored live book, possibly shifted to a
 * held price); on mainnet from Phoenix's public read API
 * (`/v1/view/orderbook/{symbol}`, `/v1/funding/{symbol}/rates`, shapes from
 * the Rise SDK's `ts/src/api`). Nothing here is trusted by the program.
 * The simulated venue has neither.
 */

import { config } from "./config";
import type { Market } from "./market";
import { fetchJson } from "./rpc";

/** `[price USD, size in base units]`, best first. */
export type Level = [price: number, size: number];

export interface Book {
  bids: Level[];
  asks: Level[];
}

/** `null`: this venue has no order book to show. */
export async function loadBook(market: Pick<Market, "symbol" | "venue">): Promise<Book | null> {
  if (market.venue === "stub") return null;
  const symbol = encodeURIComponent(market.symbol);
  const raw =
    config.cluster === "localnet" && config.controlUrl
      ? await fetchJson<Book>(`${config.controlUrl}/book?symbol=${symbol}`)
      : await fetchJson<Book>(`${config.phoenixApiUrl}/v1/view/orderbook/${symbol}`);
  return normaliseBook(raw);
}

/** Drops malformed levels and sorts best first (bids high to low, asks low to high). */
export function normaliseBook(raw: Partial<Book> | null | undefined): Book {
  const clean = (levels: unknown): Level[] =>
    Array.isArray(levels)
      ? levels.filter(
          (l): l is Level =>
            Array.isArray(l) &&
            Number.isFinite(l[0]) &&
            Number.isFinite(l[1]) &&
            l[0] > 0 &&
            l[1] > 0,
        )
      : [];
  return {
    bids: clean(raw?.bids).sort((a, b) => b[0] - a[0]),
    asks: clean(raw?.asks).sort((a, b) => a[0] - b[0]),
  };
}

export function midPrice(book: Book): number | null {
  const bid = book.bids[0]?.[0];
  const ask = book.asks[0]?.[0];
  return bid !== undefined && ask !== undefined ? (bid + ask) / 2 : null;
}

/** Spread as a percentage of the mid. */
export function spreadPct(book: Book): number | null {
  const mid = midPrice(book);
  if (mid === null) return null;
  return ((book.asks[0]![0] - book.bids[0]![0]) / mid) * 100;
}

/** Dollars resting within `pct` percent of the mid, both sides together. */
export function depthUsd(book: Book, pct = 1): number | null {
  const mid = midPrice(book);
  if (mid === null) return null;
  const low = mid * (1 - pct / 100);
  const high = mid * (1 + pct / 100);
  const sum = (levels: Level[], inside: (p: number) => boolean) =>
    levels.filter(([p]) => inside(p)).reduce((total, [p, s]) => total + p * s, 0);
  return sum(book.bids, (p) => p >= low) + sum(book.asks, (p) => p <= high);
}

export interface BookRow {
  price: number;
  size: number;
  /** Running size from the best level. */
  total: number;
}

/** The best `count` levels of one side with running totals. */
export function bookRows(levels: Level[], count: number): BookRow[] {
  let total = 0;
  return levels.slice(0, count).map(([price, size]) => {
    total += size;
    return { price, size, total };
  });
}

/** The latest funding rate, percent per funding interval (`null`: none to show). */
export async function loadFundingRate(
  market: Pick<Market, "symbol" | "venue">,
): Promise<number | null> {
  if (market.venue === "stub") return 0;
  const body = await fetchJson<{
    rates?: { timestamp: number | string; fundingRatePercentage: string }[];
  }>(`${config.phoenixApiUrl}/v1/funding/${encodeURIComponent(market.symbol)}/rates?limit=1`);
  const latest = [...(body.rates ?? [])].sort(
    (a, b) => Number(b.timestamp) - Number(a.timestamp),
  )[0];
  const rate = latest ? Number(latest.fundingRatePercentage) : NaN;
  return Number.isFinite(rate) ? rate : null;
}
