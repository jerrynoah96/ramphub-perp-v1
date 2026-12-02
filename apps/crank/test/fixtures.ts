/** A policy on the brief's fixture curve, as the program records it. */

import { address, getAddressDecoder, type Address } from "@solana/kit";
import { PolicyStatus, type MarketView, type Policy } from "@ramphub-perp/sdk";

export const ZERO = address("11111111111111111111111111111111");
export const ticks = (usd: number) => BigInt(Math.round(usd * 100));

/** $100 at 10x long from $100: 1,000 lots of $1 (stub market, tick size 100). */
export function fixturePolicy(overrides: Partial<Policy> = {}): Policy {
  return {
    owner: ZERO,
    market: ZERO,
    parentTrader: ZERO,
    childTrader: ZERO,
    policyId: 1n,
    entryPrice: ticks(100),
    stopPrice: ticks(90),
    takeProfitPrice: ticks(110),
    pullbackTriggerValue: 0n,
    peakPrice: ticks(100),
    tipLamports: 5_000n,
    stepCounter: 1n,
    lastResizeSlot: 100n,
    lastUpdateSlot: 100n,
    createdAt: 0n,
    collateralDeposited: 100_000_000n,
    positionBaseLots: 1_000n,
    lastEquity: 100_000_000n,
    lastPrice: ticks(100),
    tickSize: 100n,
    checkpoints: [
      { price: ticks(97), multiplier: 700 },
      { price: ticks(95), multiplier: 500 },
      { price: ticks(92), multiplier: 300 },
      { price: ticks(103), multiplier: 1200 },
      { price: ticks(106), multiplier: 1500 },
    ],
    startMultiplier: 1000,
    effectiveMultiplier: 1000,
    pullbackMultiplier: 0,
    assetId: 0,
    maxMultiplier: 2000,
    recoveryBufferBps: 0,
    bandBps: 1000,
    safetyMarginBps: 200,
    maxSlippageBps: 100,
    maintenanceFactorBps: 0,
    version: 1,
    bump: 0,
    authorityBump: 0,
    tipVaultBump: 0,
    status: PolicyStatus.Active,
    side: 0,
    latchedLevel: 0,
    upLevel: 0,
    upMax: 0,
    armed: false,
    pullbackActive: false,
    pullbackEnabled: false,
    pullbackTriggerKind: 0,
    baseLotDecimals: 2,
    ...overrides,
  };
}

export const view = (usd: number, priceSlot = 101n): MarketView => ({
  markPrice: ticks(usd),
  priceSlot,
  maxMultiplier: 2000,
});

/** Distinct fake addresses for policies and markets. */
export function fakeAddress(n: number): Address {
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(0, n + 1, true);
  return getAddressDecoder().decode(bytes);
}
