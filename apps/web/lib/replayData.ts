/**
 * Price history for the replay page: Phoenix's public candles
 * (`/v1/candles/{symbol}`, up to 1,000 per timeframe), or, when the API does
 * not answer, the copy saved in `public/replay/` by
 * `scripts/replay-snapshot.mjs` (DECISIONS.md D-034). Display only.
 */

import { fromPhoenix, type Candle } from "./candles";
import { config } from "./config";
import { fetchJson } from "./rpc";

export const REPLAY_TIMEFRAMES = [
  { id: "1h", label: "1 hour", seconds: 3_600 },
  { id: "4h", label: "4 hours", seconds: 14_400 },
] as const;

export type ReplayTimeframe = (typeof REPLAY_TIMEFRAMES)[number]["id"];

export interface ReplayHistory {
  candles: Candle[];
  source: "live" | "saved";
  /** When the saved copy was taken (saved only). */
  savedAt: string | null;
}

interface SavedHistory {
  savedAt: string;
  candles: [time: number, open: number, high: number, low: number, close: number][];
}

export function fromSaved(saved: SavedHistory): Candle[] {
  return saved.candles.map(([time, open, high, low, close]) => ({ time, open, high, low, close }));
}

export async function loadReplayHistory(
  symbol: string,
  timeframe: ReplayTimeframe,
): Promise<ReplayHistory> {
  try {
    const raw = await fetchJson<Parameters<typeof fromPhoenix>[0]>(
      `${config.phoenixApiUrl}/v1/candles/${symbol}?symbol=${symbol}&timeframe=${timeframe}&limit=1000`,
      {},
      6_000,
    );
    const candles = fromPhoenix(raw);
    if (candles.length > 1) return { candles, source: "live", savedAt: null };
  } catch {
    // Fall back to the saved copy.
  }
  const saved = await fetchJson<SavedHistory>(`/replay/${symbol}-${timeframe}.json`);
  return { candles: fromSaved(saved), source: "saved", savedAt: saved.savedAt };
}

/**
 * Phoenix mainnet's market settings (perp-api markets view, 2026-10-03):
 * the replay sizes positions and checks safety like the program would there.
 */
export const REPLAY_MARKETS = [
  { symbol: "SOL", name: "Solana", tickSize: 100n, baseLotDecimals: 2, maxLeverage: 25 },
  { symbol: "BTC", name: "Bitcoin", tickSize: 100n, baseLotDecimals: 4, maxLeverage: 40 },
  { symbol: "ETH", name: "Ethereum", tickSize: 100n, baseLotDecimals: 3, maxLeverage: 25 },
].map((m) => ({ ...m, maintenanceFactorBps: 5_000, takerFeePpm: 350 }));
