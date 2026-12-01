"use client";

import { useEffect, useRef, useState } from "react";

import { loadCandles, type Candle } from "@/lib/candles";
import { usePriceHistory } from "@/lib/history";

/** Candles for `symbol`, refreshed every two seconds. */
export function useCandles(symbol: string | undefined, seconds: number): Candle[] {
  const session = usePriceHistory(symbol);
  // Read the latest session history on each poll without restarting it.
  const sessionRef = useRef(session);
  useEffect(() => {
    sessionRef.current = session;
  }, [session]);
  const [candles, setCandles] = useState<Candle[]>([]);
  useEffect(() => {
    if (!symbol) return;
    let cancelled = false;
    const load = () =>
      loadCandles(symbol, seconds, sessionRef.current).then(
        (next) => !cancelled && setCandles(next),
      );
    void load();
    const timer = setInterval(() => document.visibilityState === "visible" && void load(), 2_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [symbol, seconds]);
  return candles;
}
