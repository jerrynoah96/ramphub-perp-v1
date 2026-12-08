"use client";

import { useEffect, useState } from "react";

import type { Market } from "@/lib/market";
import { loadBook, loadFundingRate, type Book } from "@/lib/orderbook";

export interface BookState {
  book: Book | null;
  /** The venue has no order book (the simulated market). */
  none: boolean;
  error: string | null;
}

/** The order book of `market`, refreshed every two seconds while `enabled` (five for a reference book). */
export function useOrderBook(
  market: Pick<Market, "symbol" | "venue"> | undefined,
  enabled = true,
): BookState {
  const [state, setState] = useState<BookState & { key: string }>({
    key: "",
    book: null,
    none: false,
    error: null,
  });
  const key = market ? `${market.venue}:${market.symbol}` : "";
  useEffect(() => {
    if (!market || !enabled) return;
    let cancelled = false;
    const load = () =>
      loadBook(market).then(
        (book) => !cancelled && setState({ key, book, none: book === null, error: null }),
        (error: unknown) =>
          !cancelled &&
          setState((s) => ({ ...s, key, error: (error as Error).message || "unavailable" })),
      );
    void load();
    // Phoenix's book next to the simulated market is for reference only, so
    // it refreshes less often and stays well inside Phoenix's rate limit.
    const every = market.venue === "stub" ? 5_000 : 2_000;
    const timer = setInterval(() => document.visibilityState === "visible" && void load(), every);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // `key` identifies the market.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);
  return state.key === key ? state : { book: null, none: false, error: null };
}

/** The latest funding rate of `market` (percent per interval), refreshed every minute. */
export function useFundingRate(market: Pick<Market, "symbol" | "venue"> | undefined) {
  const [state, setState] = useState<{ key: string; rate: number | null }>({
    key: "",
    rate: null,
  });
  const key = market ? `${market.venue}:${market.symbol}` : "";
  useEffect(() => {
    if (!market) return;
    let cancelled = false;
    const load = () =>
      loadFundingRate(market).then(
        (rate) => !cancelled && setState({ key, rate }),
        () => !cancelled && setState({ key, rate: null }),
      );
    void load();
    const timer = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state.key === key ? state.rate : null;
}
