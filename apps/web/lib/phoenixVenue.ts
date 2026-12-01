/**
 * Phoenix venue accounts for mainnet: exchange keys from Phoenix's API,
 * checked against the on-chain global configuration, the policy's traders,
 * and the Flight builder from the program's config. Which onboarding path a
 * new trader uses is configuration (`NEXT_PUBLIC_ONBOARDING`), since it
 * depends on what Ellipsis Labs grants (BLOCKERS.md B-003).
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
import { decodeBase64, fetchJson, getRpc } from "./rpc";

let exchange: Promise<PhoenixExchangeKeys> | null = null;

async function loadExchange(): Promise<PhoenixExchangeKeys> {
  const view = await fetchJson<ExchangeKeysView>(`${config.phoenixApiUrl}/v1/view/exchange/keys`);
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

export async function phoenixVenue(input: {
  market: Market;
  authority: Address;
  funding: boolean;
  policy?: Policy;
}): Promise<VenueAccounts> {
  const [keys, traders, programConfig] = await Promise.all([
    exchangeKeys(),
    findPolicyVenueAddresses(input.authority, await exchangeKeys(), MAINNET_COLLATERAL),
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
  const onboarding =
    !input.policy && input.funding
      ? (ONBOARDING[process.env.NEXT_PUBLIC_ONBOARDING ?? ""] ?? Onboarding.None)
      : Onboarding.None;
  const tailInput = {
    funding: input.funding,
    exchange: keys,
    market: {
      symbol: input.market.symbol,
      orderbook: input.market.address,
      spline: await splineAddress(input.market.address),
    },
    traders,
    collateral: MAINNET_COLLATERAL,
    flight,
    onboarding,
  };
  return { params: venueParams(tailInput), tail: await venueTail(tailInput) };
}
