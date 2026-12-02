/**
 * Readers for the Phoenix account fields the crank and frontend need, at the
 * same offsets the program uses (`venue/phoenix_layout.rs`, derived from the
 * `phoenix-rise-accounts` layouts, unchanged from 0.6.12 to 0.9.0, and tested on a mainnet
 * snapshot).
 */

import { address, type Address } from "@solana/kit";

import { ByteReader, bytesEqual, hexToBytes } from "./codec";
import type { PhoenixExchangeKeys } from "./phoenix";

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
 * Decode one perp asset map entry (`PAM_ENTRY_LEN` bytes); `null` for a
 * tombstoned slot or a spot collateral collection.
 */
export function decodePerpMarketEntry(entry: Uint8Array): PhoenixMarket | null {
  if (entry.length < PAM_ENTRY_LEN) throw new Error("perp asset map entry too short");
  const r = new ByteReader(entry);
  if (r.u8(ENTRY.tombstoned) !== 0 || r.u8(ENTRY.variant) !== 0) return null;
  return {
    symbol: readSymbol(r.bytes(ENTRY.symbol, 16)),
    assetId: r.u16(ENTRY.assetIdLower) | (r.u16(ENTRY.assetIdUpper) << 16),
    marketAccount: r.address(ENTRY.marketAccount),
    markPriceTicks: r.u64(ENTRY.markTicks),
    markPriceSlot: r.u64(ENTRY.markSlot),
    tickSize: r.u64(ENTRY.tickSize),
    baseLotDecimals: r.i8(ENTRY.baseLotDecimals),
    tier0MaxLeverage: r.u64(ENTRY.tier0MaxLeverage),
    tier0UpperBoundLots: r.u64(ENTRY.tier0UpperBound),
    maintenanceFactorBps: r.u16(ENTRY.riskFactor0),
  };
}

/**
 * Every active perp market with its slot index. Accepts the full account or
 * a prefix that covers the used slots.
 */
export function perpMarketSlots(data: Uint8Array): { slot: number; market: PhoenixMarket }[] {
  if (!bytesEqual(data.subarray(0, 8), PERP_ASSET_MAP_DISCRIMINATOR)) {
    throw new Error("not a Phoenix perp asset map");
  }
  const slots = new ByteReader(data).u32(32);
  if (slots > PAM_MAX_ASSETS) throw new Error("perp asset map slots out of range");
  const out: { slot: number; market: PhoenixMarket }[] = [];
  for (let slot = 0; slot < slots; slot++) {
    const at = perpMarketEntryOffset(slot);
    const market = decodePerpMarketEntry(data.subarray(at, at + PAM_ENTRY_LEN));
    if (market) out.push({ slot, market });
  }
  return out;
}

export function perpMarketEntryOffset(slot: number): number {
  return PAM_HEADER_LEN + slot * PAM_ENTRY_LEN;
}

/** Every active perp market in a perp asset map. */
export function decodePerpMarkets(data: Uint8Array): PhoenixMarket[] {
  return perpMarketSlots(data).map((entry) => entry.market);
}

/** Market view used by `previewStep`. */
export function marketView(market: PhoenixMarket) {
  return {
    markPrice: market.markPriceTicks,
    priceSlot: market.markPriceSlot,
    maxMultiplier: Number(market.tier0MaxLeverage) * 100,
  };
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

/** `sha256("account:trader")[..8]`. */
export const PHOENIX_TRADER_DISCRIMINATOR = hexToBytes("296149696ed67009");
const TRADER_HEADER_LEN = 224;
const TRADER_POSITION_ENTRY_LEN = 40;
/** Raw asset ids at or above this index are header extensions, not positions. */
const POSITION_ENTRY_ASSET_INDEX_BOUND = 0xff00_0000;

export interface TraderPosition {
  assetId: number;
  baseLots: bigint;
}

/** Open positions of a Phoenix trader account (the Rise `Trader::positions`). */
export function decodeTraderPositions(data: Uint8Array): TraderPosition[] {
  if (!bytesEqual(data.subarray(0, 8), PHOENIX_TRADER_DISCRIMINATOR)) {
    throw new Error("not a Phoenix trader account");
  }
  const r = new ByteReader(data);
  const len = r.u64(TRADER_HEADER_LEN);
  const capacity = r.u64(TRADER_HEADER_LEN + 8);
  if (len > capacity) throw new Error("trader position map length exceeds capacity");
  const out: TraderPosition[] = [];
  for (let i = 0; i < Number(len); i++) {
    const at = TRADER_HEADER_LEN + 16 + i * TRADER_POSITION_ENTRY_LEN;
    const index = r.u32(at); // low 32 bits of the raw asset id
    if (index >= POSITION_ENTRY_ASSET_INDEX_BOUND) continue;
    out.push({ assetId: index, baseLots: r.i64(at + 8) });
  }
  return out;
}

/** Signed position of `assetId` in base lots (0 when flat). */
export function traderBaseLots(data: Uint8Array, assetId: number): bigint {
  return decodeTraderPositions(data).find((p) => p.assetId === assetId)?.baseLots ?? 0n;
}

/** `GET /v1/view/exchange/keys` of the Phoenix API (Rise `ExchangeKeysView`). */
export interface ExchangeKeysView {
  globalConfig: string;
  currentAuthorities: { riskAuthority: string; marketAuthority: string };
  canonicalMint: string;
  globalVault: string;
  perpAssetMap: string;
  globalTraderIndex: string[];
  activeTraderBuffer: string[];
  withdrawQueue: string;
}

/**
 * `num_arenas` in a multi-arena header account: the 48-byte header, then the
 * superblock's `u32` size (Rise `multi_arena.rs`). It counts the accounts to
 * pass, the header included.
 */
const MULTI_ARENA_NUM_ARENAS = 52;

/**
 * The API's exchange-keys view rebuilt from the chain: the global
 * configuration's keys plus its two arena headers. Phoenix's beta has no
 * API, so this is how its keys are obtained (D-041). The global configuration
 * names only each arena's header, so this refuses an exchange with more than
 * one arena per header (both deployments have one).
 */
export function exchangeKeysViewFromChain(
  globalConfig: Address,
  keys: PhoenixGlobalKeys,
  headers: { globalTraderIndex: Uint8Array; activeTraderBuffer: Uint8Array },
): ExchangeKeysView {
  for (const [name, data] of Object.entries(headers)) {
    if (data.length < MULTI_ARENA_NUM_ARENAS + 2) throw new Error(`${name} header too short`);
    const arenas = new DataView(data.buffer, data.byteOffset).getUint16(
      MULTI_ARENA_NUM_ARENAS,
      true,
    );
    if (arenas !== 1) {
      throw new Error(`${name} has ${arenas} arenas; only its header is known on chain`);
    }
  }
  return {
    globalConfig,
    currentAuthorities: {
      riskAuthority: keys.riskAuthority,
      marketAuthority: keys.marketAuthority,
    },
    canonicalMint: keys.canonicalMint,
    globalVault: keys.globalVault,
    perpAssetMap: keys.perpAssetMap,
    globalTraderIndex: [keys.globalTraderIndexHeader],
    activeTraderBuffer: [keys.activeTraderBufferHeader],
    withdrawQueue: keys.withdrawQueue,
  };
}

/** Exchange keys from the Phoenix API's view (or a saved copy of it). */
export function exchangeKeysFromView(view: ExchangeKeysView): PhoenixExchangeKeys {
  return {
    globalConfig: address(view.globalConfig),
    perpAssetMap: address(view.perpAssetMap),
    globalTraderIndex: view.globalTraderIndex.map((a) => address(a)),
    activeTraderBuffer: view.activeTraderBuffer.map((a) => address(a)),
    canonicalMint: address(view.canonicalMint),
    globalVault: address(view.globalVault),
    withdrawQueue: address(view.withdrawQueue),
    riskAuthority: address(view.currentAuthorities.riskAuthority),
    marketAuthority: address(view.currentAuthorities.marketAuthority),
  };
}

/**
 * Check exchange keys from an off-chain source against the on-chain global
 * configuration. The program validates them again; this only turns a bad
 * config into a clear startup error instead of failed transactions.
 */
export function verifyExchangeKeys(keys: PhoenixExchangeKeys, globalConfigData: Uint8Array): void {
  const chain = decodeGlobalKeys(globalConfigData);
  const checks: [string, Address | undefined, Address][] = [
    ["perpAssetMap", keys.perpAssetMap, chain.perpAssetMap],
    ["canonicalMint", keys.canonicalMint, chain.canonicalMint],
    ["globalVault", keys.globalVault, chain.globalVault],
    ["withdrawQueue", keys.withdrawQueue, chain.withdrawQueue],
    ["globalTraderIndex[0]", keys.globalTraderIndex[0], chain.globalTraderIndexHeader],
    ["activeTraderBuffer[0]", keys.activeTraderBuffer[0], chain.activeTraderBufferHeader],
  ];
  if (keys.riskAuthority) checks.push(["riskAuthority", keys.riskAuthority, chain.riskAuthority]);
  if (keys.marketAuthority) {
    checks.push(["marketAuthority", keys.marketAuthority, chain.marketAuthority]);
  }
  for (const [name, configured, onChain] of checks) {
    if (configured !== onChain) {
      throw new Error(`exchange key ${name} is ${configured}, the chain says ${onChain}`);
    }
  }
}
