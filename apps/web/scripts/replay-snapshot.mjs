#!/usr/bin/env node
/**
 * Save Phoenix's public candles for the replay page's offline fallback:
 * `public/replay/<SYMBOL>-<timeframe>.json`, OHLC only.
 *
 *   node scripts/replay-snapshot.mjs            # SOL, BTC and ETH, 1h and 4h
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API = process.env.PHOENIX_API_URL ?? "https://perp-api.phoenix.trade";
const OUT = join(dirname(fileURLToPath(import.meta.url)), "../public/replay");
const SYMBOLS = ["SOL", "BTC", "ETH"];
const TIMEFRAMES = ["1h", "4h"];
/** Phoenix sends float noise (98.88078943506969); 8 digits is far finer than a tick. */
const round = (x) => Number(x.toPrecision(8));

await mkdir(OUT, { recursive: true });
for (const symbol of SYMBOLS) {
  for (const timeframe of TIMEFRAMES) {
    const url = `${API}/v1/candles/${symbol}?symbol=${symbol}&timeframe=${timeframe}&limit=1000`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    const raw = await response.json();
    const candles = raw
      .map((c) => [
        Math.floor(c.time > 1e12 ? c.time / 1000 : c.time),
        round(c.open),
        round(c.high),
        round(c.low),
        round(c.close),
      ])
      .sort((a, b) => a[0] - b[0]);
    const body = {
      symbol,
      timeframe,
      source: `${API}/v1/candles/${symbol}`,
      savedAt: new Date().toISOString(),
      candles,
    };
    const file = join(OUT, `${symbol}-${timeframe}.json`);
    await writeFile(file, `${JSON.stringify(body)}\n`);
    console.log(`${file}: ${candles.length} candles`);
  }
}
