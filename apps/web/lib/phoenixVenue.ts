/**
 * Phoenix venue accounts: exchange keys from Phoenix's API on mainnet, or
 * from the local cluster's deployment for the local Phoenix exchange, either
 * way checked against the on-chain global configuration; the policy's
 * traders; and the Flight builder from the program's config. Which
 * onboarding path a new trader uses is configuration (`NEXT_PUBLIC_ONBOARDING`
 * on mainnet, since it depends on what Ellipsis Labs grants, BLOCKERS.md
 * B-003; the local deployment says which permission it holds).
 */

import type { Address } from "@solana/kit";
import {
  MAINNET_COLLATERAL,
  Onboarding,
  PHOENIX_GLOBAL_CONFIG,
  decodeConfig,
  exchangeKeysFromView,
  findConfigAddress,
  findPolicyVenueAddresses,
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

const ONBOARDING: Record<string, Onboarding> = {
  delegated: Onboarding.Delegated,
  flight: Onboarding.Flight,
};

async function collateralKeys() {
  return config.cluster === "localnet" ? localCollateral() : MAINNET_COLLATERAL;
}

async function onboardingPath(): Promise<Onboarding> {
  const name =
    config.cluster === "localnet"
      ? (await localDeployment()).onboarding
      : process.env.NEXT_PUBLIC_ONBOARDING;
  return ONBOARDING[name ?? ""] ?? Onboarding.None;
}

export async function phoenixVenue(input: {
  market: Market;
  authority: Address;
  funding: boolean;
  policy?: Policy;
}): Promise<VenueAccounts> {
  const collateral = await collateralKeys();
  const [keys, traders, programConfig] = await Promise.all([
    exchangeKeys(),
    findPolicyVenueAddresses(input.authority, await exchangeKeys(), collateral),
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
