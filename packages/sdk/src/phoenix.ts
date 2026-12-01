/**
 * Phoenix venue accounts: protocol addresses, the per-policy Phoenix PDAs and
 * the venue tail every instruction appends, in the exact order documented in
 * `programs/ramphub-perp/src/venue/phoenix.rs`.
 */

import { AccountRole, address, getProgramDerivedAddress, type Address } from "@solana/kit";
import type { AccountMeta } from "@solana/kit";

import { addressBytes } from "./codec.js";
import { Onboarding, type VenueParams } from "./params.js";
import { findOnboarderAddress } from "./pda.js";

export const PHOENIX_PROGRAM_ID = address("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
export const PHOENIX_LOG_AUTHORITY = address("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS");
export const PHOENIX_GLOBAL_CONFIG = address("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ");
export const HAWKEYE_PROGRAM_ID = address("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj");
export const EMBER_PROGRAM_ID = address("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
export const EMBER_STATE = address("6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz");
export const EMBER_VAULT = address("FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq");
export const FLIGHT_PROGRAM_ID = address("F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W");
export const FLIGHT_GLOBAL_STATE = address("8nccjm9jfLCCLvwEsuWy9N6Afanv32FkCBSvryuZeQc5");
export const FLIGHT_TRADER_ONBOARDING_AUTHORITY = address(
  "7hfhMuRvj3nURyVYQU7s4vhYgYpcUuLzpNbcpZMAfyKM",
);
export const TOKEN_PROGRAM_ID = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED_TOKEN_PROGRAM_ID = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM_PROGRAM_ID = address("11111111111111111111111111111111");
/** Mainnet USDC (Ember's input mint). */
export const USDC_MINT = address("EPjFWdd5AufqSSqeM2qFxw9kZsy3oYzVbpHg8ExZ3iFQ");

export const PARENT_SUBACCOUNT_INDEX = 0;
export const CHILD_SUBACCOUNT_INDEX = 1;

/** Exchange-wide Phoenix accounts (the Rise `ExchangeKeys` fields we use). */
export interface PhoenixExchangeKeys {
  globalConfig: Address;
  perpAssetMap: Address;
  /** Header first, then the arenas. */
  globalTraderIndex: Address[];
  /** Header first, then the arenas. */
  activeTraderBuffer: Address[];
  canonicalMint: Address;
  globalVault: Address;
  withdrawQueue: Address;
  /** Needed only for delegated onboarding. */
  riskAuthority?: Address;
  /** Needed only for Flight onboarding. */
  marketAuthority?: Address;
}

export interface PhoenixMarketKeys {
  symbol: string;
  orderbook: Address;
  spline: Address;
}

/** Ember and the USDC mint it converts from. */
export interface CollateralKeys {
  usdcMint: Address;
  emberState: Address;
  emberVault: Address;
}

export const MAINNET_COLLATERAL: CollateralKeys = {
  usdcMint: USDC_MINT,
  emberState: EMBER_STATE,
  emberVault: EMBER_VAULT,
};

export interface FlightBuilderKeys {
  builderAuthority: Address;
  builderTraderAccount: Address;
}

async function pda(programAddress: Address, seeds: (string | Uint8Array)[]): Promise<Address> {
  return (await getProgramDerivedAddress({ programAddress, seeds }))[0];
}

/** Phoenix trader `[b"trader", authority, [pda_index, subaccount_index]]`. */
export function phoenixTraderAddress(authority: Address, subaccountIndex: number) {
  return pda(PHOENIX_PROGRAM_ID, [
    "trader",
    addressBytes(authority),
    Uint8Array.from([PARENT_SUBACCOUNT_INDEX, subaccountIndex]),
  ]);
}

export function conditionalOrdersAddress(trader: Address) {
  return pda(PHOENIX_PROGRAM_ID, ["conditional_orders", addressBytes(trader)]);
}

export function splineAddress(orderbook: Address) {
  return pda(PHOENIX_PROGRAM_ID, ["spline", addressBytes(orderbook)]);
}

export function permissionAddress(authority: Address, user: Address) {
  return pda(PHOENIX_PROGRAM_ID, ["permission", addressBytes(authority), addressBytes(user)]);
}

export function associatedTokenAddress(owner: Address, mint: Address) {
  return pda(ASSOCIATED_TOKEN_PROGRAM_ID, [
    addressBytes(owner),
    addressBytes(TOKEN_PROGRAM_ID),
    addressBytes(mint),
  ]);
}

export function flightBuilderStateAddress(builderAuthority: Address) {
  return pda(FLIGHT_PROGRAM_ID, [
    addressBytes(PHOENIX_PROGRAM_ID),
    addressBytes(builderAuthority),
    "builder_state",
  ]);
}

/** Phoenix accounts owned by one policy's authority PDA. */
export interface PolicyVenueAddresses {
  parentTrader: Address;
  childTrader: Address;
  conditionalOrders: Address;
  authorityUsdc: Address;
  authorityPhoenix: Address;
}

export async function findPolicyVenueAddresses(
  authority: Address,
  exchange: Pick<PhoenixExchangeKeys, "canonicalMint">,
  collateral: CollateralKeys,
): Promise<PolicyVenueAddresses> {
  const [parentTrader, childTrader, authorityUsdc, authorityPhoenix] = await Promise.all([
    phoenixTraderAddress(authority, PARENT_SUBACCOUNT_INDEX),
    phoenixTraderAddress(authority, CHILD_SUBACCOUNT_INDEX),
    associatedTokenAddress(authority, collateral.usdcMint),
    associatedTokenAddress(authority, exchange.canonicalMint),
  ]);
  return {
    parentTrader,
    childTrader,
    conditionalOrders: await conditionalOrdersAddress(childTrader),
    authorityUsdc,
    authorityPhoenix,
  };
}

const ro = (a: Address): AccountMeta => ({ address: a, role: AccountRole.READONLY });
const rw = (a: Address): AccountMeta => ({ address: a, role: AccountRole.WRITABLE });

export interface VenueTailInput {
  /** Funding mode (create, close) adds the collateral accounts. */
  funding: boolean;
  exchange: PhoenixExchangeKeys;
  market: PhoenixMarketKeys;
  /** The authority token accounts are only needed in funding mode. */
  traders: Pick<PolicyVenueAddresses, "parentTrader" | "childTrader" | "conditionalOrders"> &
    Partial<Pick<PolicyVenueAddresses, "authorityUsdc" | "authorityPhoenix">>;
  collateral?: CollateralKeys;
  /** Route orders through this Flight builder. */
  flight?: FlightBuilderKeys | null;
  /** `create_policy` only. */
  onboarding?: Onboarding;
}

/** The venue parameters matching a tail built from `input`. */
export function venueParams(input: VenueTailInput): VenueParams {
  return {
    globalTraderIndexCount: input.exchange.globalTraderIndex.length,
    activeTraderBufferCount: input.exchange.activeTraderBuffer.length,
    flight: Boolean(input.flight),
    onboarding: input.onboarding ?? Onboarding.None,
  };
}

/** Venue tail in program order (see `venue/phoenix.rs`). */
export async function venueTail(input: VenueTailInput): Promise<AccountMeta[]> {
  const { exchange, market, traders } = input;
  const accounts: AccountMeta[] = [
    ro(PHOENIX_PROGRAM_ID),
    ro(HAWKEYE_PROGRAM_ID),
    ro(PHOENIX_LOG_AUTHORITY),
    rw(exchange.globalConfig),
    rw(exchange.perpAssetMap),
    rw(market.orderbook),
    rw(market.spline),
    rw(traders.parentTrader),
    rw(traders.childTrader),
    rw(traders.conditionalOrders),
    ro(SYSTEM_PROGRAM_ID),
  ];
  if (input.funding) {
    const collateral = input.collateral ?? MAINNET_COLLATERAL;
    if (!traders.authorityUsdc || !traders.authorityPhoenix) {
      throw new Error("funding mode needs the authority token accounts");
    }
    accounts.push(
      ro(EMBER_PROGRAM_ID),
      ro(collateral.emberState),
      rw(collateral.emberVault),
      ro(collateral.usdcMint),
      rw(exchange.canonicalMint),
      rw(traders.authorityUsdc),
      rw(traders.authorityPhoenix),
      rw(exchange.globalVault),
      rw(exchange.withdrawQueue),
      ro(ASSOCIATED_TOKEN_PROGRAM_ID),
    );
  }
  if (input.flight) {
    accounts.push(
      ro(FLIGHT_PROGRAM_ID),
      ro(FLIGHT_GLOBAL_STATE),
      ro(input.flight.builderAuthority),
      rw(input.flight.builderTraderAccount),
      rw(await flightBuilderStateAddress(input.flight.builderAuthority)),
    );
  }
  const onboarding = input.onboarding ?? Onboarding.None;
  if (onboarding !== Onboarding.None) {
    if (!input.funding) throw new Error("onboarding accounts are only valid for create_policy");
    const onboarder = (await findOnboarderAddress()).address;
    if (onboarding === Onboarding.Delegated) {
      if (!exchange.riskAuthority) throw new Error("delegated onboarding needs riskAuthority");
      accounts.push(ro(onboarder), rw(await permissionAddress(exchange.riskAuthority, onboarder)));
    } else {
      if (!input.flight) throw new Error("Flight onboarding needs the Flight builder");
      if (!exchange.riskAuthority || !exchange.marketAuthority) {
        throw new Error("Flight onboarding needs riskAuthority and marketAuthority");
      }
      const onboardingAuthority = FLIGHT_TRADER_ONBOARDING_AUTHORITY;
      accounts.push(
        ro(onboarder),
        ro(onboardingAuthority),
        rw(await permissionAddress(exchange.riskAuthority, onboardingAuthority)),
        rw(await permissionAddress(exchange.marketAuthority, onboardingAuthority)),
      );
    }
  }
  for (const arena of exchange.globalTraderIndex) accounts.push(rw(arena));
  for (const arena of exchange.activeTraderBuffer) accounts.push(rw(arena));
  return accounts;
}
