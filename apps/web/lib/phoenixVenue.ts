/**
 * Phoenix venue accounts: exchange keys from Phoenix's API on mainnet, or
 * from the local cluster's deployment for the local Phoenix exchange, either
 * way checked against the on-chain global configuration; the policy's
 * traders; and the Flight builder from the program's config. Which
 * onboarding path a new trader uses is configuration (`NEXT_PUBLIC_ONBOARDING`
 * on mainnet, since it depends on what Ellipsis Labs grants, BLOCKERS.md
 * B-003; the local deployment says which permission it holds).
 */

import type { Address, Signature, TransactionSigner } from "@solana/kit";
import {
  CHILD_SUBACCOUNT_INDEX,
  MAINNET_COLLATERAL,
  Onboarding,
  PHOENIX_GLOBAL_CONFIG,
  chooseChildSubaccount,
  conditionalOrdersAddress,
  decodeConfig,
  exchangeKeysFromView,
  findConfigAddress,
  findPolicyVenueAddresses,
  onboardThroughApi,
  phoenixTraderAddress,
  splineAddress,
  venueParams,
  venueTail,
  verifyExchangeKeys,
  type ExchangeKeysView,
  type PhoenixExchangeKeys,
  type Policy,
  type VenueAccounts,
} from "@ramphub-perp/sdk";

import { config } from "./config";
import type { Market } from "./market";
import { localCollateral, localDeployment } from "./markets";
import { decodeBase64, fetchJson, getRpc } from "./rpc";

let exchange: Promise<PhoenixExchangeKeys> | null = null;

async function loadExchange(): Promise<PhoenixExchangeKeys> {
  const view =
    config.cluster === "localnet"
      ? (await localDeployment()).exchange
      : await fetchJson<ExchangeKeysView>(`${config.phoenixApiUrl}/v1/view/exchange/keys`);
  if (!view) throw new Error("the local cluster is not running a Phoenix exchange");
  const keys = exchangeKeysFromView(view);
  const { value } = await getRpc()
    .getAccountInfo(PHOENIX_GLOBAL_CONFIG, { encoding: "base64" })
    .send();
  if (!value) throw new Error("Phoenix is not available on this cluster");
  verifyExchangeKeys(keys, decodeBase64(value.data));
  return keys;
}

function exchangeKeys(): Promise<PhoenixExchangeKeys> {
  exchange ??= loadExchange().catch((error) => {
    exchange = null;
    throw error;
  });
  return exchange;
}

/**
 * How a new policy's Phoenix trader gets its trading rights on the gated
 * exchange: `api`, Phoenix's public builder onboarding API before the open
 * (the default, needs nothing from Ellipsis Labs, DECISIONS.md D-037);
 * `delegated` or `flight`, inside the open, once Phoenix grants the program a
 * permission (BLOCKERS.md B-003); `none`, the trader is already enabled.
 */
export type OnboardingMode = "api" | "delegated" | "flight" | "none";

const ONBOARDING: Record<OnboardingMode, Onboarding> = {
  api: Onboarding.None,
  delegated: Onboarding.Delegated,
  flight: Onboarding.Flight,
  none: Onboarding.None,
};

export async function onboardingMode(): Promise<OnboardingMode> {
  const name =
    config.cluster === "localnet"
      ? (await localDeployment()).onboarding
      : process.env.NEXT_PUBLIC_ONBOARDING;
  return name === "delegated" || name === "flight" || name === "none" ? name : "api";
}

/** Where Phoenix's builder onboarding API lives on this cluster. */
async function onboardingApiUrl(): Promise<string> {
  if (config.cluster !== "localnet") return config.phoenixApiUrl;
  const url = (await localDeployment()).onboardingApiUrl ?? config.controlUrl;
  if (!url) throw new Error("the local cluster has no onboarding API");
  return url;
}

/**
 * Before opening on Phoenix in `api` mode: have Phoenix's onboarding API
 * register and enable the policy's parent trader, unless it already exists.
 * The wallet signs (but does not send) a transaction the SDK has checked.
 * Returns the onboarding signature, or `null` when nothing was needed.
 */
export async function onboardForPolicy(input: {
  market: Market;
  authority: Address;
  signer: TransactionSigner;
}): Promise<string | null> {
  if (input.market.venue !== "phoenix" || (await onboardingMode()) !== "api") return null;
  const rpc = getRpc();
  const parent = await phoenixTraderAddress(input.authority, 0);
  const existing = await rpc.getAccountInfo(parent, { encoding: "base64" }).send();
  if (existing.value) return null;
  const sent = await onboardThroughApi({
    rpc,
    apiUrl: await onboardingApiUrl(),
    traderAuthority: input.authority,
    feePayer: input.signer,
  });
  for (let i = 0; i < 150; i++) {
    const { value } = await rpc.getSignatureStatuses([sent.signature as Signature]).send();
    const status = value[0];
    if (status?.err) throw new Error("Phoenix could not set up the trading account.");
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
      return sent.signature;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error("Setting up the trading account is taking too long; try again.");
}

async function collateralKeys() {
  return config.cluster === "localnet" ? localCollateral() : MAINNET_COLLATERAL;
}

async function onboardingPath(): Promise<Onboarding> {
  return ONBOARDING[await onboardingMode()];
}

/**
 * A random child subaccount for a new policy, one with no trader account yet
 * (REVIEW.md H-2).
 */
export async function newChildSubaccount(authority: Address): Promise<number> {
  return chooseChildSubaccount(authority, async (account) => {
    const { value } = await getRpc().getAccountInfo(account, { encoding: "base64" }).send();
    return value !== null;
  });
}

export async function phoenixVenue(input: {
  market: Market;
  authority: Address;
  funding: boolean;
  /** An existing policy: its own traders are used. */
  policy?: Policy;
  /** A new policy: the child subaccount chosen for `create_policy`. */
  childSubaccount?: number;
}): Promise<VenueAccounts> {
  const collateral = await collateralKeys();
  if (!input.policy && input.childSubaccount === undefined) {
    throw new Error("a new policy needs its child subaccount");
  }
  const [keys, derived, programConfig] = await Promise.all([
    exchangeKeys(),
    findPolicyVenueAddresses(
      input.authority,
      await exchangeKeys(),
      collateral,
      input.childSubaccount ?? CHILD_SUBACCOUNT_INDEX,
    ),
    findConfigAddress(config.programId).then(async ({ address }) => {
      const { value } = await getRpc().getAccountInfo(address, { encoding: "base64" }).send();
      return value ? decodeConfig(decodeBase64(value.data)) : null;
    }),
  ]);
  const flight = programConfig?.flightEnabled
    ? {
        builderAuthority: programConfig.flightBuilderAuthority,
        builderTraderAccount: programConfig.flightBuilderTraderAccount,
      }
    : null;
  // An existing policy's child is whatever it was opened with.
  const traders = input.policy
    ? {
        ...derived,
        parentTrader: input.policy.parentTrader,
        childTrader: input.policy.childTrader,
        conditionalOrders: await conditionalOrdersAddress(input.policy.childTrader),
      }
    : derived;
  const onboarding = !input.policy && input.funding ? await onboardingPath() : Onboarding.None;
  const tailInput = {
    funding: input.funding,
    exchange: keys,
    market: {
      symbol: input.market.symbol,
      orderbook: input.market.address,
      spline: await splineAddress(input.market.address),
    },
    traders,
    collateral,
    flight,
    onboarding,
  };
  return { params: venueParams(tailInput), tail: await venueTail(tailInput) };
}
