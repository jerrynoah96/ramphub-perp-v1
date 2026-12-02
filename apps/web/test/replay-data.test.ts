import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { REPLAY_MARKETS, REPLAY_TIMEFRAMES, fromSaved } from "@/lib/replayData";

describe("saved replay history", () => {
  for (const { symbol } of REPLAY_MARKETS) {
    for (const { id, seconds } of REPLAY_TIMEFRAMES) {
      it(`${symbol} ${id} is ordered, evenly spaced OHLC`, () => {
        const file = join(__dirname, "../public/replay", `${symbol}-${id}.json`);
        const saved = JSON.parse(readFileSync(file, "utf8"));
        expect(saved.symbol).toBe(symbol);
        expect(saved.source).toContain(`/v1/candles/${symbol}`);
        const candles = fromSaved(saved);
        expect(candles.length).toBeGreaterThan(500);
        for (const [i, c] of candles.entries()) {
          expect(c.low).toBeLessThanOrEqual(Math.min(c.open, c.close));
          expect(c.high).toBeGreaterThanOrEqual(Math.max(c.open, c.close));
          if (i > 0) expect((c.time - candles[i - 1]!.time) % seconds).toBe(0);
        }
      });
    }
  }
});
