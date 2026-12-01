/**
 * Readers for the Phoenix account fields the crank and frontend need, at the
 * same offsets the program uses (`venue/phoenix_layout.rs`, derived from the
 * `phoenix-rise-accounts` 0.6.12 layouts and tested on a mainnet snapshot).
 */

import type { Address } from "@solana/kit";

import { ByteReader, bytesEqual, hexToBytes } from "./codec.js";

/** `sha256("account:global_configuration")[..8]`. */
export const GLOBAL_CONFIG_DISCRIMINATOR = hexToBytes("2592d4d22f886f14");
/** `sha256("account:perp_asset_map")[..8]`. */
export const PERP_ASSET_MAP_DISCRIMINATOR = hexToBytes("8e3673df7cef6c26");

export const PAM_HEADER_LEN = 48;
export const PAM_ENTRY_LEN = 1_584;
export const PAM_MAX_ASSETS = 1_024;

const GC = {
  rootAuthority: 40,
  riskAuthority: 72,
  marketAuthority: 104,
  canonicalMint: 296,
  globalVault: 328,
  perpAssetMap: 360,
  globalTraderIndexHeader: 392,
  activeTraderBufferHeader: 424,
  withdrawQueue: 472,
} as const;

const ENTRY = {
  symbol: 0,
  markSlot: 32,
  markTicks: 40,
  marketAccount: 920,
  tickSize: 952,
  assetIdLower: 960,
  baseLotDecimals: 962,
  assetIdUpper: 964,
  tier0UpperBound: 1_032,
  tier0MaxLeverage: 1_040,
  riskFactor0: 1_208,
  tombstoned: 1_466,
  variant: PAM_ENTRY_LEN - 1,
} as const;

export interface PhoenixGlobalKeys {
  rootAuthority: Address;
  riskAuthority: Address;
  marketAuthority: Address;
  canonicalMint: Address;
  globalVault: Address;
  perpAssetMap: Address;
  globalTraderIndexHeader: Address;
  activeTraderBufferHeader: Address;
  withdrawQueue: Address;
}

export function decodeGlobalKeys(data: Uint8Array): PhoenixGlobalKeys {
  if (data.length < GC.withdrawQueue + 32) throw new Error("global config too short");
  if (!bytesEqual(data.subarray(0, 8), GLOBAL_CONFIG_DISCRIMINATOR)) {
    throw new Error("not a Phoenix global configuration");
  }
  const r = new ByteReader(data);
  return {
    rootAuthority: r.address(GC.rootAuthority),
    riskAuthority: r.address(GC.riskAuthority),
    marketAuthority: r.address(GC.marketAuthority),
    canonicalMint: r.address(GC.canonicalMint),
    globalVault: r.address(GC.globalVault),
    perpAssetMap: r.address(GC.perpAssetMap),
    globalTraderIndexHeader: r.address(GC.globalTraderIndexHeader),
    activeTraderBufferHeader: r.address(GC.activeTraderBufferHeader),
    withdrawQueue: r.address(GC.withdrawQueue),
  };
}

export interface PhoenixMarket {
  symbol: string;
  assetId: number;
  /** Orderbook account. */
  marketAccount: Address;
  markPriceTicks: bigint;
  markPriceSlot: bigint;
  /** Quote lots per base lot per tick. */
  tickSize: bigint;
  baseLotDecimals: number;
  /** Integer leverage of the first leverage tier. */
  tier0MaxLeverage: bigint;
  tier0UpperBoundLots: bigint;
  /** Maintenance margin as a share of initial margin (bps). */
  maintenanceFactorBps: number;
}

function readSymbol(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(end === -1 ? bytes : bytes.subarray(0, end));
}

/**
 * Every active perp market in a perp asset map. Accepts the full account or a
 * prefix that covers the used slots.
 */
export function decodePerpMarkets(data: Uint8Array): PhoenixMarket[] {
  if (!bytesEqual(data.subarray(0, 8), PERP_ASSET_MAP_DISCRIMINATOR)) {
    throw new Error("not a Phoenix perp asset map");
  }
  const r = new ByteReader(data);
  const slots = r.u32(32);
  if (slots > PAM_MAX_ASSETS) throw new Error("perp asset map slots out of range");
  const markets: PhoenixMarket[] = [];
  for (let slot = 0; slot < slots; slot++) {
    const at = PAM_HEADER_LEN + slot * PAM_ENTRY_LEN;
    if (r.u8(at + ENTRY.tombstoned) !== 0 || r.u8(at + ENTRY.variant) !== 0) continue;
    markets.push({
      symbol: readSymbol(r.bytes(at + ENTRY.symbol, 16)),
      assetId: r.u16(at + ENTRY.assetIdLower) | (r.u16(at + ENTRY.assetIdUpper) << 16),
      marketAccount: r.address(at + ENTRY.marketAccount),
      markPriceTicks: r.u64(at + ENTRY.markTicks),
      markPriceSlot: r.u64(at + ENTRY.markSlot),
      tickSize: r.u64(at + ENTRY.tickSize),
      baseLotDecimals: r.i8(at + ENTRY.baseLotDecimals),
      tier0MaxLeverage: r.u64(at + ENTRY.tier0MaxLeverage),
      tier0UpperBoundLots: r.u64(at + ENTRY.tier0UpperBound),
      maintenanceFactorBps: r.u16(at + ENTRY.riskFactor0),
    });
  }
  return markets;
}

/** USD value of one tick for one whole base unit, as the Phoenix docs define it. */
export function ticksToUsd(
  ticks: bigint,
  market: Pick<PhoenixMarket, "tickSize" | "baseLotDecimals">,
) {
  // price (quote atoms per base unit) = ticks * tick_size * 10^base_lot_decimals
  const scale = 10 ** market.baseLotDecimals;
  return (Number(ticks) * Number(market.tickSize) * scale) / 1_000_000;
}

export function usdToTicks(
  usd: number,
  market: Pick<PhoenixMarket, "tickSize" | "baseLotDecimals">,
) {
  const scale = 10 ** market.baseLotDecimals;
  return BigInt(Math.round((usd * 1_000_000) / (Number(market.tickSize) * scale)));
}
