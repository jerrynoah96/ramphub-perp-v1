/**
 * Candles for the chart. History comes from Phoenix's public candles (display
 * only, never trusted by the program). On the local network the simulated
 * markets follow Phoenix's live price, so their own prices (the control
 * API's history, which is what the program sees) continue Phoenix's candles
 * from the moment the cluster started. Prices seen while the app is open
 * fill any gaps.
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
  /** Traded volume in USD, when the source has it. */
  volume?: number;
}

export interface Sample {
  t: number;
  usd: number;
}

export const TIMEFRAMES = [
  { label: "1m", seconds: 60 },
  { label: "5m", seconds: 300 },
  { label: "15m", seconds: 900 },
  { label: "1h", seconds: 3_600 },
  { label: "4h", seconds: 14_400 },
  { label: "1D", seconds: 86_400 },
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
            ...(existing.volume !== undefined ? { volume: existing.volume } : {}),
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
  volumeQuote?: number;
}

const PHOENIX_TIMEFRAME: Record<number, string> = {
  60: "1m",
  300: "5m",
  900: "15m",
  3_600: "1h",
  14_400: "4h",
  86_400: "1d",
};

/** Phoenix candles change slowly next to the live price: refetch every 30 s. */
const REMOTE_TTL_MS = 30_000;
const remoteCache = new Map<string, { at: number; candles: Promise<Candle[]> }>();

export function fromPhoenix(raw: PhoenixCandle[]): Candle[] {
  return raw
    .map((c) => ({
      time: c.time > 1e12 ? Math.floor(c.time / 1000) : c.time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      ...(c.volumeQuote !== undefined ? { volume: c.volumeQuote } : {}),
    }))
    .sort((a, b) => a.time - b.time);
}

function phoenixCandles(symbol: string, seconds: number): Promise<Candle[]> {
  const timeframe = PHOENIX_TIMEFRAME[seconds];
  if (!timeframe) return Promise.resolve([]);
  const key = `${symbol}:${timeframe}`;
  const cached = remoteCache.get(key);
  if (cached && Date.now() - cached.at < REMOTE_TTL_MS) return cached.candles;
  const candles = fetchJson<PhoenixCandle[]>(
    `${config.phoenixApiUrl}/v1/candles/${symbol}?symbol=${symbol}&timeframe=${timeframe}&limit=1000`,
  ).then(fromPhoenix, () => cached?.candles ?? []);
  remoteCache.set(key, { at: Date.now(), candles });
  return candles;
}

export async function loadHistory(symbol: string): Promise<Sample[]> {
  if (!config.controlUrl) return [];
  return fetchJson<Sample[]>(`${config.controlUrl}/history?symbol=${encodeURIComponent(symbol)}`);
}

/**
 * Remote history up to the bucket where local prices begin, then local
 * candles, which take the remote volume of the same bucket (the local
 * cluster follows the live price, so that is the market's real volume).
 */
export function stitchCandles(remote: Candle[], ownPrices: Candle[]): Candle[] {
  if (ownPrices.length === 0) return remote;
  const volumes = new Map(remote.map((c) => [c.time, c.volume]));
  const local = ownPrices.map((c) => {
    const volume = volumes.get(c.time);
    return volume === undefined ? c : { ...c, volume };
  });
  const first = local[0]!;
  const before = remote.filter((c) => c.time < first.time);
  // Open the first local candle at the last remote close so they join up.
  const seam = before.at(-1);
  const joined = seam
    ? [
        {
          ...first,
          open: seam.close,
          high: Math.max(first.high, seam.close),
          low: Math.min(first.low, seam.close),
        },
        ...local.slice(1),
      ]
    : local;
  return [...before, ...joined];
}

export async function loadCandles(
  symbol: string,
  seconds: number,
  session: Sample[],
): Promise<Candle[]> {
  const local = toCandles(session, seconds);
  const remote = await phoenixCandles(symbol, seconds);
  if (config.cluster === "localnet") {
    const history = await loadHistory(symbol).catch(() => []);
    return stitchCandles(remote, mergeCandles(toCandles(history, seconds), local));
  }
  return mergeCandles(remote, local);
}

/** Change, high, low and volume over the last `windowSeconds` of candles. */
export function candleStats(candles: Candle[], windowSeconds = 86_400) {
  const last = candles.at(-1);
  if (!last) return null;
  const from = last.time - windowSeconds;
  const inWindow = candles.filter((c) => c.time >= from);
  const first = inWindow[0]!;
  const volumes = inWindow.filter((c) => c.volume !== undefined);
  return {
    changePct: ((last.close - first.open) / first.open) * 100,
    changeUsd: last.close - first.open,
    high: Math.max(...inWindow.map((c) => c.high)),
    low: Math.min(...inWindow.map((c) => c.low)),
    volume: volumes.length ? volumes.reduce((sum, c) => sum + c.volume!, 0) : null,
    sinceSeconds: last.time - first.time,
  };
}
