/**
 * The frontend's view of a market and the unit conversions around it. On
 * chain, prices are ticks, sizes base lots and money quote lots (USDC atoms);
 * people see dollars and units of the asset.
 */

import type { MarketRisk } from "@ramphub-perp/curve-math";
import type { Address } from "@solana/kit";

export type Venue = "stub" | "phoenix";

export interface Market {
  symbol: string;
  name: string;
  venue: Venue;
  /** Stub market account or Phoenix orderbook. */
  address: Address;
  assetId: number;
  /** Quote lots per base lot per tick. */
  tickSize: bigint;
  baseLotDecimals: number;
  /** Integer leverage cap of the first tier. */
  maxLeverage: number;
  /** Maintenance margin as a share of initial margin (bps). */
  maintenanceFactorBps: number;
  /** Taker fee in parts per million. */
  takerFeePpm: number;
  markPriceTicks: bigint;
  priceSlot: bigint;
  /** Payout vault (stub venue only). */
  vault?: Address;
  /** Display hints from the public market API, when available. */
  logoUri?: string | null;
  openInterestUsd?: number | null;
}

/** Quote lots (USDC atoms) per dollar. */
export const QUOTE_LOTS_PER_USD = 1_000_000;

/** Dollars per tick for one whole unit of the asset. */
export function usdPerTick(market: Pick<Market, "tickSize" | "baseLotDecimals">): number {
  return (Number(market.tickSize) * 10 ** market.baseLotDecimals) / QUOTE_LOTS_PER_USD;
}

export function ticksToUsd(ticks: bigint, market: Pick<Market, "tickSize" | "baseLotDecimals">) {
  return Number(ticks) * usdPerTick(market);
}

export function usdToTicks(usd: number, market: Pick<Market, "tickSize" | "baseLotDecimals">) {
  return BigInt(Math.max(0, Math.round(usd / usdPerTick(market))));
}

/** Decimals that show one tick of price exactly. */
export function priceDecimals(market: Pick<Market, "tickSize" | "baseLotDecimals">): number {
  const step = usdPerTick(market);
  return step >= 1 ? 0 : Math.min(8, Math.ceil(-Math.log10(step) - 1e-9));
}

export function lotsToUnits(lots: bigint, market: Pick<Market, "baseLotDecimals">): number {
  return Number(lots) / 10 ** market.baseLotDecimals;
}

export function quoteToUsd(quoteLots: bigint): number {
  return Number(quoteLots) / QUOTE_LOTS_PER_USD;
}

export function usdToQuote(usd: number): bigint {
  return BigInt(Math.round(usd * QUOTE_LOTS_PER_USD));
}

/** Quote lots for one base lot at `ticks` (the smallest order's notional). */
export function lotNotional(ticks: bigint, market: Pick<Market, "tickSize">): bigint {
  return ticks * market.tickSize;
}

export function marketRisk(
  market: Pick<Market, "maxLeverage" | "maintenanceFactorBps">,
): MarketRisk {
  return {
    maxMultiplier: market.maxLeverage * 100,
    maintenanceFactorBps: market.maintenanceFactorBps,
  };
}

export function markPriceUsd(market: Market): number {
  return ticksToUsd(market.markPriceTicks, market);
}

/** A price in ticks as dollars at the market's tick precision (`$97.00`). */
export function formatTicks(ticks: bigint, market: Pick<Market, "tickSize" | "baseLotDecimals">) {
  const usd = ticksToUsd(ticks, market);
  const decimals = priceDecimals(market);
  return `$${usd.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
}
