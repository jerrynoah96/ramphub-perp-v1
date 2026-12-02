/**
 * Markets the app can trade. On the local cluster: the deployment from the
 * control API and live prices from the stub market accounts. On mainnet:
 * Phoenix's public market API, for display only (the program reads prices
 * from Phoenix's own accounts).
 */

import { address, type Address } from "@solana/kit";
import {
  USDC_MINT,
  decodePerpMarkets,
  decodeStubMarket,
  type CollateralKeys,
  type ExchangeKeysView,
} from "@ramphub-perp/sdk";

import { config } from "./config";
import type { Market } from "./market";
import { decodeBase64, fetchJson, getRpc } from "./rpc";

const NAMES: Record<string, string> = {
  SOL: "Solana",
  BTC: "Bitcoin",
  ETH: "Ethereum",
};

export interface Collateral {
  mint: Address;
  decimals: number;
  symbol: string;
}

export interface Venue {
  markets: Market[];
  collateral: Collateral;
  /** Slots after which the program rejects a price. */
  maxPriceAgeSlots: bigint;
}

/** `.localnet/deployment.json`, as the control API serves it. */
export interface LocalDeployment {
  /** `stub`: the simulated venue; `phoenix`: a local Phoenix exchange. */
  venue: "stub" | "phoenix";
  programId: string;
  usdcMint: string;
  usdcDecimals: number;
  maxPriceAgeSlots: string;
  /** Local Phoenix only. */
  exchange?: ExchangeKeysView;
  collateral?: { usdcMint: string; emberState: string; emberVault: string };
  onboarding?: "api" | "delegated" | "flight" | "none";
  /** Phoenix's builder onboarding API, played by the control API. */
  onboardingApiUrl?: string | null;
  lookupTable?: string | null;
  markets: {
    symbol: string;
    assetId: number;
    address: string;
    /** Stub markets' payout vault. */
    vault?: string;
    tickSize: string;
    baseLotDecimals: number;
    maxLeverage: number;
    maintenanceFactorBps: number;
    takerFeePpm: number;
  }[];
}

let deployment: Promise<LocalDeployment> | null = null;

export function localDeployment(): Promise<LocalDeployment> {
  if (!config.controlUrl) throw new Error("no local cluster configured");
  deployment ??= fetchJson<LocalDeployment>(`${config.controlUrl}/deployment`).catch((error) => {
    deployment = null;
    throw error;
  });
  return deployment;
}

/** The local Phoenix exchange's collateral accounts. */
export async function localCollateral(): Promise<CollateralKeys> {
  const d = await localDeployment();
  if (!d.collateral) throw new Error("the local cluster is not running a Phoenix exchange");
  return {
    usdcMint: address(d.collateral.usdcMint),
    emberState: address(d.collateral.emberState),
    emberVault: address(d.collateral.emberVault),
  };
}

/** Local Phoenix: settings from the deployment, mark prices from the chain. */
async function localPhoenixVenue(d: LocalDeployment): Promise<Venue> {
  const { value } = await getRpc()
    .getAccountInfo(address(d.exchange!.perpAssetMap), {
      encoding: "base64",
      commitment: "confirmed",
    })
    .send();
  const onChain = value ? decodePerpMarkets(decodeBase64(value.data)) : [];
  const markets = d.markets.map((m): Market => {
    const chain = onChain.find((c) => c.marketAccount === m.address);
    return {
      symbol: m.symbol,
      name: NAMES[m.symbol] ?? m.symbol,
      venue: "phoenix",
      address: address(m.address),
      assetId: m.assetId,
      tickSize: BigInt(m.tickSize),
      baseLotDecimals: m.baseLotDecimals,
      maxLeverage: m.maxLeverage,
      maintenanceFactorBps: m.maintenanceFactorBps,
      takerFeePpm: m.takerFeePpm,
      markPriceTicks: chain?.markPriceTicks ?? 0n,
      priceSlot: chain?.markPriceSlot ?? 0n,
    };
  });
  return {
    markets,
    collateral: { mint: address(d.usdcMint), decimals: d.usdcDecimals, symbol: "USDC" },
    maxPriceAgeSlots: BigInt(d.maxPriceAgeSlots),
  };
}

async function localVenue(): Promise<Venue> {
  const d = await localDeployment();
  if (d.venue === "phoenix") return localPhoenixVenue(d);
  const addresses = d.markets.map((m) => address(m.address));
  const { value } = await getRpc()
    .getMultipleAccounts(addresses, { encoding: "base64", commitment: "confirmed" })
    .send();
  const markets = d.markets.map((m, i): Market => {
    const account = value[i];
    const stub = account ? decodeStubMarket(decodeBase64(account.data)) : null;
    return {
      symbol: m.symbol,
      name: NAMES[m.symbol] ?? m.symbol,
      venue: "stub",
      address: addresses[i]!,
      assetId: m.assetId,
      tickSize: BigInt(m.tickSize),
      baseLotDecimals: m.baseLotDecimals,
      maxLeverage: m.maxLeverage,
      maintenanceFactorBps: m.maintenanceFactorBps,
      takerFeePpm: m.takerFeePpm,
      markPriceTicks: stub?.markPrice ?? 0n,
      priceSlot: stub?.priceSlot ?? 0n,
      vault: address(m.vault!),
    };
  });
  return {
    markets,
    collateral: { mint: address(d.usdcMint), decimals: d.usdcDecimals, symbol: "USDC" },
    maxPriceAgeSlots: BigInt(d.maxPriceAgeSlots),
  };
}

interface PhoenixMarketView {
  symbol: string;
  assetId: number;
  marketStatus: string;
  marketPubkey: string;
  tickSize: number;
  baseLotsDecimals: number;
  takerFee: number;
  leverageTiers: { maxLeverage: number }[];
  riskFactors: { maintenanceBps: number };
  metadata?: { name?: string; logoUri?: string };
}

async function phoenixVenue(): Promise<Venue> {
  const views = await fetchJson<PhoenixMarketView[]>(
    `${config.phoenixApiUrl}/v1/view/exchange/markets`,
  );
  const wanted = views.filter(
    (v) => v.marketStatus === "active" && ["SOL", "BTC", "ETH"].includes(v.symbol),
  );
  const prices = await Promise.all(
    wanted.map((v) =>
      fetchJson<{ markPrice: { price: number; slot: number } }>(
        `${config.phoenixApiUrl}/v1/market/${v.symbol}/mark-price`,
      ).catch(() => null),
    ),
  );
  const markets = wanted.map((v, i): Market => {
    const tickSize = BigInt(v.tickSize);
    const usdPerTick = (v.tickSize * 10 ** v.baseLotsDecimals) / 1_000_000;
    const price = prices[i]?.markPrice;
    return {
      symbol: v.symbol,
      name: v.metadata?.name ?? NAMES[v.symbol] ?? v.symbol,
      venue: "phoenix",
      address: address(v.marketPubkey),
      assetId: v.assetId,
      tickSize,
      baseLotDecimals: v.baseLotsDecimals,
      maxLeverage: Math.floor(v.leverageTiers[0]?.maxLeverage ?? 1),
      maintenanceFactorBps: v.riskFactors.maintenanceBps,
      takerFeePpm: Math.round(v.takerFee * 1_000_000),
      markPriceTicks: price ? BigInt(Math.round(price.price / usdPerTick)) : 0n,
      priceSlot: price ? BigInt(price.slot) : 0n,
      logoUri: v.metadata?.logoUri ?? null,
    };
  });
  return {
    markets,
    collateral: { mint: USDC_MINT, decimals: 6, symbol: "USDC" },
    maxPriceAgeSlots: 25n,
  };
}

export function loadVenue(): Promise<Venue> {
  // The local cluster and the devnet demo both describe themselves through
  // their control API (simulated venue or local Phoenix exchange).
  return config.cluster === "mainnet" ? phoenixVenue() : localVenue();
}
