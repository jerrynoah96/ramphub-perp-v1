/**
 * Instruction parameters, Borsh-encoded exactly like `programs/ramphub-perp/src/params.rs`.
 * Prices are Phoenix ticks, money is quote lots (USDC atoms), multipliers are
 * hundredths of leverage, rates are basis points.
 */

import type { Address } from "@solana/kit";

import { BorshWriter } from "./codec";

export interface CheckpointParam {
  price: bigint;
  multiplier: number;
}

export interface PullbackParam {
  /** `0` = basis points of the peak, `1` = absolute price distance. */
  triggerKind: 0 | 1;
  triggerValue: bigint;
  multiplier: number;
}

export interface CurveSettings {
  /** `0` = long, `1` = short. */
  side: 0 | 1;
  startMultiplier: number;
  stopPrice: bigint;
  /** `0n` = no take-profit. */
  takeProfitPrice: bigint;
  checkpoints: CheckpointParam[];
  recoveryBufferBps: number;
  bandBps: number;
  safetyMarginBps: number;
  pullback: PullbackParam | null;
}

/** How `create_policy` onboards a missing Phoenix parent trader. */
export enum Onboarding {
  None = 0,
  Delegated = 1,
  Flight = 2,
}

/** Phoenix venue parameters (`venue::phoenix::VenueParams`). */
export interface VenueParams {
  globalTraderIndexCount: number;
  activeTraderBufferCount: number;
  flight: boolean;
  onboarding: Onboarding;
}

export interface CreatePolicyParams {
  policyId: bigint;
  collateral: bigint;
  curve: CurveSettings;
  maxSlippageBps: number;
  tipLamports: bigint;
  tipDeposit: bigint;
  minEntryPrice: bigint;
  /** `0n` = no upper bound. */
  maxEntryPrice: bigint;
  venue: VenueParams;
  /**
   * The isolated child trader's subaccount, 1 to 100. Choose it at random
   * (`chooseChildSubaccount`) so the child's address is not known before the
   * transaction lands (REVIEW.md H-2). Ignored by the simulated venue.
   */
  childSubaccount: number;
  /**
   * A limit entry's price in ticks: below the mark for a long, above it for a
   * short. The trade opens once the mark reaches it (D-052). `0n` or absent:
   * open now at the market.
   */
  limitPrice?: bigint;
}

export interface RebalanceParams {
  venue: VenueParams;
  /**
   * Record the peak, arming, latch and pullback state without trading, for
   * when Phoenix refuses the resize (REVIEW.md L-4). The multiplier on record
   * is kept, so the resize stays due. No tip.
   */
  recordOnly?: boolean;
}

export interface UpdateCurveParams {
  curve: CurveSettings;
  maxSlippageBps: number;
  tipLamports: bigint;
  venue: VenueParams;
}

export interface ClosePolicyParams {
  maxSlippageBps: number;
  venue: VenueParams;
}

export interface TopUpTipsParams {
  amount: bigint;
}

export interface InitializeConfigParams {
  maxPriceAgeSlots: bigint;
  flightFeeBps: number;
  flightEnabled: boolean;
  flightBuilderAuthority: Address;
  flightBuilderTraderAccount: Address;
}

export interface UpdateConfigParams extends InitializeConfigParams {
  newPoliciesPaused: boolean;
}

function writeCurve(writer: BorshWriter, curve: CurveSettings): void {
  writer
    .u8(curve.side)
    .u32(curve.startMultiplier)
    .u64(curve.stopPrice)
    .u64(curve.takeProfitPrice)
    .vec(curve.checkpoints, (w, c) => w.u64(c.price).u32(c.multiplier))
    .u16(curve.recoveryBufferBps)
    .u16(curve.bandBps)
    .u16(curve.safetyMarginBps)
    .option(curve.pullback, (w, p) => w.u8(p.triggerKind).u64(p.triggerValue).u32(p.multiplier));
}

/** The stub venue has no parameters; pass `null` for it. */
function writeVenue(writer: BorshWriter, venue: VenueParams | null): void {
  if (venue === null) return;
  writer
    .u8(venue.globalTraderIndexCount)
    .u8(venue.activeTraderBufferCount)
    .bool(venue.flight)
    .u8(venue.onboarding);
}

export function encodeCreatePolicy(
  params: Omit<CreatePolicyParams, "venue"> & { venue: VenueParams | null },
): Uint8Array {
  const writer = new BorshWriter().u64(params.policyId).u64(params.collateral);
  writeCurve(writer, params.curve);
  writer
    .u16(params.maxSlippageBps)
    .u64(params.tipLamports)
    .u64(params.tipDeposit)
    .u64(params.minEntryPrice)
    .u64(params.maxEntryPrice);
  writeVenue(writer, params.venue);
  writer.u8(params.childSubaccount);
  writer.u64(params.limitPrice ?? 0n);
  return writer.toBytes();
}

export function encodeRebalance(params: {
  venue: VenueParams | null;
  recordOnly?: boolean;
}): Uint8Array {
  const writer = new BorshWriter();
  writeVenue(writer, params.venue);
  writer.bool(params.recordOnly ?? false);
  return writer.toBytes();
}

export function encodeUpdateCurve(
  params: Omit<UpdateCurveParams, "venue"> & { venue: VenueParams | null },
): Uint8Array {
  const writer = new BorshWriter();
  writeCurve(writer, params.curve);
  writer.u16(params.maxSlippageBps).u64(params.tipLamports);
  writeVenue(writer, params.venue);
  return writer.toBytes();
}

export function encodeClosePolicy(params: {
  maxSlippageBps: number;
  venue: VenueParams | null;
}): Uint8Array {
  const writer = new BorshWriter().u16(params.maxSlippageBps);
  writeVenue(writer, params.venue);
  return writer.toBytes();
}

/** `partial_close`: sell `shareBps` of the position and withdraw that share of the money (D-053). */
export function encodePartialClose(params: {
  shareBps: number;
  maxSlippageBps: number;
  venue: VenueParams | null;
}): Uint8Array {
  const writer = new BorshWriter().u16(params.shareBps).u16(params.maxSlippageBps);
  writeVenue(writer, params.venue);
  return writer.toBytes();
}

export function encodeTopUpTips(params: TopUpTipsParams): Uint8Array {
  return new BorshWriter().u64(params.amount).toBytes();
}

export function encodeInitializeConfig(params: InitializeConfigParams): Uint8Array {
  return new BorshWriter()
    .u64(params.maxPriceAgeSlots)
    .u16(params.flightFeeBps)
    .bool(params.flightEnabled)
    .address(params.flightBuilderAuthority)
    .address(params.flightBuilderTraderAccount)
    .toBytes();
}

export function encodeUpdateConfig(params: UpdateConfigParams): Uint8Array {
  return new BorshWriter()
    .u64(params.maxPriceAgeSlots)
    .u16(params.flightFeeBps)
    .bool(params.flightEnabled)
    .address(params.flightBuilderAuthority)
    .address(params.flightBuilderTraderAccount)
    .bool(params.newPoliciesPaused)
    .toBytes();
}
