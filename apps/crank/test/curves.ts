/** The brief's fixture curve: 10x long at $100, stop 90, take-profit 110. */

import type { CurveSettings } from "@ramphub-perp/sdk";

export const ticks = (usd: number) => BigInt(Math.round(usd * 100));

export const fixtureCurve: CurveSettings = {
  side: 0,
  startMultiplier: 1000,
  stopPrice: ticks(90),
  takeProfitPrice: ticks(110),
  checkpoints: [
    { price: ticks(97), multiplier: 700 },
    { price: ticks(95), multiplier: 500 },
    { price: ticks(92), multiplier: 300 },
    { price: ticks(103), multiplier: 1200 },
    { price: ticks(106), multiplier: 1500 },
  ],
  recoveryBufferBps: 0,
  bandBps: 0,
  safetyMarginBps: 200,
  pullback: null,
};
