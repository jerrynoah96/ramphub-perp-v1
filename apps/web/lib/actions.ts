/**
 * Instructions for everything a trader does. Each builder only assembles
 * instructions; `useSend` simulates, asks the wallet to sign and confirms.
 */

import type { CurveParams } from "@ramphub-perp/curve-math";
import type { Address, Instruction } from "@solana/kit";
import {
  CHILD_SUBACCOUNT_INDEX,
  associatedTokenAddress,
  closePolicyInstruction,
  partialCloseInstruction,
  computeUnitLimit,
  createPolicyInstruction,
  findPolicyAddresses,
  newPolicyId,
  stubVenue,
  topUpTipsInstruction,
  updateCurveInstruction,
  withdrawTipsInstruction,
  type CurveSettings,
  type Policy,
  type VenueAccounts,
} from "@ramphub-perp/sdk";

import { config } from "./config";
import type { Market } from "./market";
import type { Collateral } from "./markets";
import { newChildSubaccount, phoenixVenue } from "./phoenixVenue";

/** Every transaction asks for this much compute (the program needs ~0.3M). */
const COMPUTE_UNITS = 1_000_000;
/** Default price protection for opening, resizing and closing. */
export const DEFAULT_SLIPPAGE_BPS = 100;
/** Lamports paid to whoever runs a rebalance (the crank). */
export const DEFAULT_TIP_LAMPORTS = 5_000n;
/** Enough tips for about 40 steps, plus the vault's rent-exempt minimum. */
export const DEFAULT_TIP_DEPOSIT = 890_880n + 40n * DEFAULT_TIP_LAMPORTS;

export function curveSettings(params: CurveParams): CurveSettings {
  return {
    side: params.side === "long" ? 0 : 1,
    startMultiplier: params.startMultiplier,
    stopPrice: params.stopPrice,
    takeProfitPrice: params.takeProfitPrice,
    checkpoints: params.checkpoints.map((c) => ({ price: c.price, multiplier: c.multiplier })),
    recoveryBufferBps: params.recoveryBufferBps,
    bandBps: params.bandBps,
    safetyMarginBps: params.safetyMarginBps,
    pullback: params.pullback
      ? {
          triggerKind: params.pullback.trigger.kind === "bps" ? 0 : 1,
          triggerValue: params.pullback.trigger.value,
          multiplier: params.pullback.multiplier,
        }
      : null,
  };
}

async function venue(
  market: Market,
  authority: Address,
  funding: boolean,
  policy?: Policy,
  childSubaccount?: number,
): Promise<VenueAccounts> {
  if (market.venue === "stub") {
    return stubVenue({
      market: market.address,
      authority,
      programId: config.programId,
      ...(funding ? { vault: market.vault! } : {}),
    });
  }
  return phoenixVenue({
    market,
    authority,
    funding,
    ...(policy ? { policy } : {}),
    ...(childSubaccount === undefined ? {} : { childSubaccount }),
  });
}

/** Entry bounds: the order may fill at most `slippageBps` from the shown price. */
export function entryBounds(markTicks: bigint, slippageBps: number): [bigint, bigint] {
  const spread = (markTicks * BigInt(slippageBps)) / 10_000n;
  return [markTicks - spread, markTicks + spread];
}

export interface OpenTrade {
  owner: Address;
  market: Market;
  collateral: Collateral;
  params: CurveParams;
  /** Collateral to deposit, in quote lots (USDC atoms). */
  amount: bigint;
  slippageBps?: number;
  tipLamports?: bigint;
  tipDeposit?: bigint;
  /** Distinct per owner and unpredictable; a random one by default. */
  policyId?: bigint;
  /** A limit entry's price in ticks (D-052); absent opens at the market. */
  limitPrice?: bigint;
}

export async function openTradeInstructions(input: OpenTrade) {
  const policyId = input.policyId ?? newPolicyId();
  const keys = await findPolicyAddresses(input.owner, policyId, config.programId);
  const slippage = input.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const [minEntryPrice, maxEntryPrice] = entryBounds(input.market.markPriceTicks, slippage);
  // A random, unused child so it cannot be registered first (REVIEW.md H-2).
  const childSubaccount =
    input.market.venue === "stub"
      ? CHILD_SUBACCOUNT_INDEX
      : await newChildSubaccount(keys.authority);
  const instruction = await createPolicyInstruction({
    owner: input.owner,
    ownerCollateral: await associatedTokenAddress(input.owner, input.collateral.mint),
    params: {
      policyId,
      collateral: input.amount,
      curve: curveSettings(input.params),
      maxSlippageBps: slippage,
      tipLamports: input.tipLamports ?? DEFAULT_TIP_LAMPORTS,
      tipDeposit: input.tipDeposit ?? DEFAULT_TIP_DEPOSIT,
      minEntryPrice,
      maxEntryPrice,
      childSubaccount,
      limitPrice: input.limitPrice ?? 0n,
    },
    venue: await venue(input.market, keys.authority, true, undefined, childSubaccount),
    programId: config.programId,
  });
  return {
    policy: keys.policy,
    authority: keys.authority,
    instructions: [computeUnitLimit(COMPUTE_UNITS), instruction],
  };
}

export interface PolicyRef {
  address: Address;
  policy: Policy;
  market: Market;
}

async function authorityOf(ref: PolicyRef) {
  const keys = await findPolicyAddresses(ref.policy.owner, ref.policy.policyId, config.programId);
  if (keys.policy !== ref.address)
    throw new Error("policy address does not match its owner and id");
  return keys;
}

export async function updateCurveInstructions(
  ref: PolicyRef,
  params: CurveParams,
  slippageBps = DEFAULT_SLIPPAGE_BPS,
): Promise<Instruction[]> {
  const keys = await authorityOf(ref);
  return [
    computeUnitLimit(COMPUTE_UNITS),
    await updateCurveInstruction({
      owner: ref.policy.owner,
      policy: ref.address,
      authority: keys.authority,
      curve: curveSettings(params),
      maxSlippageBps: slippageBps,
      tipLamports: ref.policy.tipLamports,
      venue: await venue(ref.market, keys.authority, false, ref.policy),
      programId: config.programId,
    }),
  ];
}

export async function closeInstructions(
  ref: PolicyRef,
  collateral: Collateral,
  slippageBps = DEFAULT_SLIPPAGE_BPS,
): Promise<Instruction[]> {
  const keys = await authorityOf(ref);
  return [
    computeUnitLimit(COMPUTE_UNITS),
    await closePolicyInstruction({
      owner: ref.policy.owner,
      policy: ref.address,
      authority: keys.authority,
      ownerCollateral: await associatedTokenAddress(ref.policy.owner, collateral.mint),
      maxSlippageBps: slippageBps,
      venue: await venue(ref.market, keys.authority, true, ref.policy),
      programId: config.programId,
    }),
  ];
}

/** Take out `shareBps` of an open trade: sold, and that share of the money withdrawn (D-053). */
export async function partialCloseInstructions(
  ref: PolicyRef,
  collateral: Collateral,
  shareBps: number,
  slippageBps = DEFAULT_SLIPPAGE_BPS,
): Promise<Instruction[]> {
  const keys = await authorityOf(ref);
  return [
    computeUnitLimit(COMPUTE_UNITS),
    await partialCloseInstruction({
      owner: ref.policy.owner,
      policy: ref.address,
      authority: keys.authority,
      ownerCollateral: await associatedTokenAddress(ref.policy.owner, collateral.mint),
      shareBps,
      maxSlippageBps: slippageBps,
      venue: await venue(ref.market, keys.authority, true, ref.policy),
      programId: config.programId,
    }),
  ];
}

export async function topUpTipsInstructions(
  ref: PolicyRef,
  funder: Address,
  lamports: bigint,
): Promise<Instruction[]> {
  const keys = await authorityOf(ref);
  return [
    topUpTipsInstruction({
      funder,
      policy: ref.address,
      tipVault: keys.tipVault,
      amount: lamports,
      programId: config.programId,
    }),
  ];
}

export async function withdrawTipsInstructions(ref: PolicyRef): Promise<Instruction[]> {
  const keys = await authorityOf(ref);
  return [
    withdrawTipsInstruction({
      owner: ref.policy.owner,
      policy: ref.address,
      tipVault: keys.tipVault,
      programId: config.programId,
    }),
  ];
}
