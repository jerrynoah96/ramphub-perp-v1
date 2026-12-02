/**
 * Phoenix venue accounts: protocol addresses, the per-policy Phoenix PDAs and
 * the venue tail every instruction appends, in the exact order documented in
 * `programs/ramphub-perp/src/venue/phoenix.rs`.
 */

import {
  AccountRole,
  address,
  getProgramDerivedAddress,
  type Address,
  type Instruction,
} from "@solana/kit";
import type { AccountMeta } from "@solana/kit";

import { addressBytes, hexToBytes } from "./codec";
import { Onboarding, type VenueParams } from "./params";
import { COMPUTE_BUDGET_PROGRAM_ID } from "./computeBudget";
import { PROGRAM_ID } from "./constants";
import { findConfigAddress, findEventAuthorityAddress, findOnboarderAddress } from "./pda";

/** The Phoenix deployment's own addresses (Rise `constants.rs`). */
export interface PhoenixDeployment {
  phoenixProgram: Address;
  logAuthority: Address;
  globalConfig: Address;
  /** Ember `[phoenix_program, "state"]` and `[phoenix_program, "vault"]`. */
  emberState: Address;
  emberVault: Address;
  /** Flight `[phoenix_program, "global_state"]`. */
  flightGlobalState: Address;
  /** Flight `["trader_onboarding_authority", phoenix_program]`. */
  flightTraderOnboardingAuthority: Address;
  /** The collateral users deposit (Ember's input mint). */
  usdcMint: Address;
}

/**
 * Production, and the beta deployment Phoenix runs on mainnet with test
 * USDC. Checked against Rise in `test-vectors/program-codec.json`.
 */
export const PHOENIX_DEPLOYMENTS: Record<PhoenixEnv, PhoenixDeployment> = {
  production: {
    phoenixProgram: address("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"),
    logAuthority: address("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS"),
    globalConfig: address("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ"),
    emberState: address("6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz"),
    emberVault: address("FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq"),
    flightGlobalState: address("8nccjm9jfLCCLvwEsuWy9N6Afanv32FkCBSvryuZeQc5"),
    flightTraderOnboardingAuthority: address("7hfhMuRvj3nURyVYQU7s4vhYgYpcUuLzpNbcpZMAfyKM"),
    usdcMint: address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
  },
  beta: {
    phoenixProgram: address("phDEVv4w6BcfkLrLNeXr8HhhgQxnxziVGXpGPcaadMf"),
    logAuthority: address("8Q1zeC7qAPUhJ2ncHAW8N1TGcpMVDsSxdSBPLaE8G2ab"),
    globalConfig: address("3CkM38UaZW6nyTJku4ABE5jjS5AComQErrkd55LGTfxa"),
    emberState: address("HVpfk2HMkR85rvaXezoNjXfB5J4ds4PurSfi6n4DPm2Z"),
    emberVault: address("GtoESoG71roKfMD4SKADGcCV5s2KHNLq5RER7tMDfD8T"),
    flightGlobalState: address("BDE6ZJeapXy7rUPrZTJMfz19MKzKkMhymPmftqeZtwn"),
    flightTraderOnboardingAuthority: address("HAHPRQQd5CmC9vbYB4W2fddayV71V5oHhUBd72CLyKTf"),
    usdcMint: address("DPTSTVhvfzQhY8pAJL5EeqfZxf9aNKTmHErfG4R3Z1SE"),
  },
};

export type PhoenixEnv = "production" | "beta";

/**
 * `beta` selects Phoenix's beta deployment, as `PHOENIX_ENV` does in Rise
 * (`NEXT_PUBLIC_PHOENIX_ENV` in the web app's build); anything else is
 * production. Read once, when the SDK loads. The program must be built for
 * the same deployment (`--features phoenix-beta`, D-041).
 */
export function resolvePhoenixEnv(value: string | undefined): PhoenixEnv {
  return value?.trim().toLowerCase() === "beta" ? "beta" : "production";
}

export const PHOENIX_ENV: PhoenixEnv = resolvePhoenixEnv(
  typeof process === "undefined"
    ? undefined
    : (process.env.PHOENIX_ENV ?? process.env.NEXT_PUBLIC_PHOENIX_ENV),
);

const deployment = PHOENIX_DEPLOYMENTS[PHOENIX_ENV];

export const PHOENIX_PROGRAM_ID = deployment.phoenixProgram;
export const PHOENIX_LOG_AUTHORITY = deployment.logAuthority;
export const PHOENIX_GLOBAL_CONFIG = deployment.globalConfig;
export const HAWKEYE_PROGRAM_ID = address("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj");
export const EMBER_PROGRAM_ID = address("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
export const EMBER_STATE = deployment.emberState;
export const EMBER_VAULT = deployment.emberVault;
export const FLIGHT_PROGRAM_ID = address("F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W");
export const FLIGHT_GLOBAL_STATE = deployment.flightGlobalState;
export const FLIGHT_TRADER_ONBOARDING_AUTHORITY = deployment.flightTraderOnboardingAuthority;
export const TOKEN_PROGRAM_ID = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED_TOKEN_PROGRAM_ID = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM_PROGRAM_ID = address("11111111111111111111111111111111");
/** USDC, Ember's input mint (Phoenix's test USDC on the beta). */
export const USDC_MINT = deployment.usdcMint;

export const PARENT_SUBACCOUNT_INDEX = 0;
export const CHILD_SUBACCOUNT_INDEX = 1;
/** Highest child subaccount the program accepts (Rise's encoder limit). */
export const MAX_CHILD_SUBACCOUNT = 100;

/**
 * A random child subaccount (1 to 100) whose trader account does not exist
 * yet. Anyone can register a policy's traders, so a predictable child could
 * be taken first (REVIEW.md H-2); the program also refuses an existing child
 * that is not isolated.
 */
export async function chooseChildSubaccount(
  authority: Address,
  exists: (account: Address) => Promise<boolean>,
  random: () => number = Math.random,
): Promise<number> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const index = 1 + Math.floor(random() * MAX_CHILD_SUBACCOUNT);
    if (!(await exists(await phoenixTraderAddress(authority, index)))) return index;
  }
  throw new Error("no free child subaccount found for this policy; try another policy id");
}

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

/**
 * The policy's Phoenix accounts. `childSubaccount` is the one chosen for
 * `create_policy`; for an existing policy pass the policy's own child
 * (`policy.childTrader`) to the tail instead of deriving it.
 */
export async function findPolicyVenueAddresses(
  authority: Address,
  exchange: Pick<PhoenixExchangeKeys, "canonicalMint">,
  collateral: CollateralKeys,
  childSubaccount: number,
): Promise<PolicyVenueAddresses> {
  const [parentTrader, childTrader, authorityUsdc, authorityPhoenix] = await Promise.all([
    phoenixTraderAddress(authority, PARENT_SUBACCOUNT_INDEX),
    phoenixTraderAddress(authority, childSubaccount),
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

/** Flight `set_onboarder_signer` discriminant (checked against the Rise builder). */
export const FLIGHT_SET_ONBOARDER_SIGNER_DISCRIMINATOR = hexToBytes("2f7e9d5bb6403ade");

/**
 * Flight `set_onboarder_signer`: the builder authority lets `signer` (the
 * program's onboarder PDA) co-sign `onboard_trader` for its builder
 * (DECISIONS.md D-007).
 */
export async function setOnboarderSignerInstruction(input: {
  builderAuthority: Address;
  signer: Address;
}): Promise<Instruction> {
  const data = new Uint8Array(40);
  data.set(FLIGHT_SET_ONBOARDER_SIGNER_DISCRIMINATOR);
  data.set(addressBytes(input.signer), 8);
  return {
    programAddress: FLIGHT_PROGRAM_ID,
    accounts: [
      ro(FLIGHT_GLOBAL_STATE),
      ro(PHOENIX_PROGRAM_ID),
      { address: input.builderAuthority, role: AccountRole.READONLY_SIGNER },
      rw(await flightBuilderStateAddress(input.builderAuthority)),
    ],
    data,
  };
}

/**
 * Every account shared by the policies of a cluster: programs, Phoenix
 * exchange accounts, collateral path, the program's own PDAs, Flight and the
 * onboarding permissions, and each market's orderbook and spline. One address
 * lookup table with these fits `create_policy` and `close_policy` (30+
 * accounts) in a transaction (D-018).
 */
export async function venueLookupTableAddresses(input: {
  exchange: PhoenixExchangeKeys;
  markets: Pick<PhoenixMarketKeys, "orderbook" | "spline">[];
  collateral?: CollateralKeys;
  flight?: FlightBuilderKeys | null;
  programId?: Address;
}): Promise<Address[]> {
  const { exchange } = input;
  const collateral = input.collateral ?? MAINNET_COLLATERAL;
  const programId = input.programId ?? PROGRAM_ID;
  const [{ address: onboarder }, { address: config }, { address: eventAuthority }] =
    await Promise.all([
      findOnboarderAddress(programId),
      findConfigAddress(programId),
      findEventAuthorityAddress(programId),
    ]);
  const addresses: Address[] = [
    SYSTEM_PROGRAM_ID,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
    COMPUTE_BUDGET_PROGRAM_ID,
    programId,
    config,
    eventAuthority,
    onboarder,
    PHOENIX_PROGRAM_ID,
    HAWKEYE_PROGRAM_ID,
    PHOENIX_LOG_AUTHORITY,
    exchange.globalConfig,
    exchange.perpAssetMap,
    exchange.canonicalMint,
    exchange.globalVault,
    exchange.withdrawQueue,
    ...exchange.globalTraderIndex,
    ...exchange.activeTraderBuffer,
    EMBER_PROGRAM_ID,
    collateral.emberState,
    collateral.emberVault,
    collateral.usdcMint,
    FLIGHT_PROGRAM_ID,
    FLIGHT_GLOBAL_STATE,
    FLIGHT_TRADER_ONBOARDING_AUTHORITY,
    ...input.markets.flatMap((m) => [m.orderbook, m.spline]),
  ];
  if (exchange.riskAuthority) {
    addresses.push(
      await permissionAddress(exchange.riskAuthority, onboarder),
      await permissionAddress(exchange.riskAuthority, FLIGHT_TRADER_ONBOARDING_AUTHORITY),
    );
  }
  if (exchange.marketAuthority) {
    addresses.push(
      await permissionAddress(exchange.marketAuthority, FLIGHT_TRADER_ONBOARDING_AUTHORITY),
    );
  }
  if (input.flight) {
    addresses.push(
      input.flight.builderAuthority,
      input.flight.builderTraderAccount,
      await flightBuilderStateAddress(input.flight.builderAuthority),
    );
  }
  return [...new Set(addresses)];
}
