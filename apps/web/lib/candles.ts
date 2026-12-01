/**
 * Candles for the chart. Local network: the control API's price history,
 * aggregated here. Mainnet: Phoenix's public candles (display only). Either
 * way, prices seen while the app is open fill the gaps.
 */

import { config } from "./config";
import { fetchJson } from "./rpc";

export interface Candle {
  /** Seconds since the epoch, start of the bucket. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface Sample {
  t: number;
  usd: number;
}

export const TIMEFRAMES = [
  { label: "15s", seconds: 15 },
  { label: "1m", seconds: 60 },
  { label: "5m", seconds: 300 },
  { label: "15m", seconds: 900 },
] as const;

/** Bucket samples (ms timestamps) into OHLC candles of `seconds`. */
export function toCandles(samples: Sample[], seconds: number): Candle[] {
  const out: Candle[] = [];
  for (const { t, usd } of [...samples].sort((a, b) => a.t - b.t)) {
    if (!(usd > 0)) continue;
    const time = Math.floor(t / 1000 / seconds) * seconds;
    const last = out.at(-1);
    if (last && last.time === time) {
      last.high = Math.max(last.high, usd);
      last.low = Math.min(last.low, usd);
      last.close = usd;
    } else {
      // Open at the previous close so candles join up.
      const open = last ? last.close : usd;
      out.push({ time, open, high: Math.max(open, usd), low: Math.min(open, usd), close: usd });
    }
  }
  return out;
}

/** Merge newer candles over older ones (same bucket: newer wins). */
export function mergeCandles(base: Candle[], newer: Candle[]): Candle[] {
  const map = new Map(base.map((c) => [c.time, c]));
  for (const c of newer) {
    const existing = map.get(c.time);
    map.set(
      c.time,
      existing
        ? {
            time: c.time,
            open: existing.open,
            high: Math.max(existing.high, c.high),
            low: Math.min(existing.low, c.low),
            close: c.close,
          }
        : c,
    );
  }
  return [...map.values()].sort((a, b) => a.time - b.time);
}

interface PhoenixCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

const PHOENIX_TIMEFRAME: Record<number, string> = { 60: "1m", 300: "5m", 900: "15m" };

export async function loadHistory(symbol: string): Promise<Sample[]> {
  if (!config.controlUrl) return [];
  return fetchJson<Sample[]>(`${config.controlUrl}/history?symbol=${encodeURIComponent(symbol)}`);
}

export async function loadCandles(
  symbol: string,
  seconds: number,
  session: Sample[],
): Promise<Candle[]> {
  const local = toCandles(session, seconds);
  if (config.cluster === "localnet") {
    const history = await loadHistory(symbol).catch(() => []);
    return mergeCandles(toCandles(history, seconds), local);
  }
  const timeframe = PHOENIX_TIMEFRAME[seconds];
  if (!timeframe) return local;
  try {
    const raw = await fetchJson<PhoenixCandle[]>(
      `${config.phoenixApiUrl}/v1/candles/${symbol}?symbol=${symbol}&timeframe=${timeframe}&limit=500`,
    );
    const remote = raw.map((c) => ({
      time: c.time > 1e12 ? Math.floor(c.time / 1000) : c.time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));
    return mergeCandles(remote, local);
  } catch {
    return local;
  }
}

/** Change, high and low over the candles shown. */
export function candleStats(candles: Candle[]) {
  if (candles.length === 0) return null;
  const first = candles[0]!;
  const last = candles.at(-1)!;
  return {
    changePct: ((last.close - first.open) / first.open) * 100,
    high: Math.max(...candles.map((c) => c.high)),
    low: Math.min(...candles.map((c) => c.low)),
    sinceSeconds: last.time - first.time,
  };
}
