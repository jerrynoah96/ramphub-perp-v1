/**
 * Order books and funding for display. On a local Phoenix exchange the book
 * comes from the control API (the mirrored live book, possibly shifted to a
 * held price); on mainnet from Phoenix's public read API
 * (`/v1/view/orderbook/{symbol}`, `/v1/funding/{symbol}/rates`, shapes from
 * the Rise SDK's `ts/src/api`). Nothing here is trusted by the program.
 * The simulated venue (local and the devnet demo) shows Phoenix's live book
 * for reference, marked as such: its trades fill on the simulated market,
 * which follows Phoenix's price, not against this book.
 */

import { config } from "./config";
import type { Market } from "./market";
import { fetchJson } from "./rpc";

/** `[price USD, size in base units]`, best first. */
export type Level = [price: number, size: number];

export interface Book {
  bids: Level[];
  asks: Level[];
  /** Phoenix's live book shown next to the simulated market; trades don't fill against it. */
  reference?: boolean;
}

/** A book younger than this is reused rather than fetched again. */
const FRESH_MS = 1_500;
/** A failed fetch (Phoenix rate-limits with 429) falls back to a book this recent. */
const STALE_MS = 30_000;

const recent = new Map<string, { at: number; book: Book | null }>();
const inFlight = new Map<string, Promise<Book | null>>();

/**
 * `null`: this venue has no order book to show. The ticker, the panel and
 * the market menu all ask for books; one recent answer per market serves
 * them all, and a failed fetch returns the last book while it is recent.
 */
export async function loadBook(
  market: Pick<Market, "symbol" | "venue">,
  now: () => number = Date.now,
): Promise<Book | null> {
  const key = `${market.venue}:${market.symbol}`;
  const cached = recent.get(key);
  if (cached && now() - cached.at < FRESH_MS) return cached.book;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const request = fetchBook(market)
    .then(
      (book) => {
        recent.set(key, { at: now(), book });
        return book;
      },
      (error: unknown) => {
        if (cached && now() - cached.at < STALE_MS) return cached.book;
        throw error;
      },
    )
    .finally(() => inFlight.delete(key));
  inFlight.set(key, request);
  return request;
}

/** Forget cached books (tests). */
export function clearBookCache() {
  recent.clear();
  inFlight.clear();
}

async function fetchBook(market: Pick<Market, "symbol" | "venue">): Promise<Book | null> {
  const symbol = encodeURIComponent(market.symbol);
  if (market.venue === "stub") {
    const raw = await fetchJson<Book>(`${config.phoenixApiUrl}/v1/view/orderbook/${symbol}`);
    return { ...normaliseBook(raw), reference: true };
  }
  const raw = config.controlUrl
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
