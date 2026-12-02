/**
 * Decoders for the program's accounts and step events (`#[repr(C)]` layouts in
 * `programs/ramphub-perp/src/state` and `events.rs`).
 */

import type { Address } from "@solana/kit";

import { ByteReader, bytesEqual } from "./codec";
import {
  ACCOUNT_DISCRIMINATORS,
  CONFIG_SIZE,
  MAX_CHECKPOINTS,
  POLICY_SIZE,
  PolicyStatus,
  STEP_EVENT_SIZE,
  type StepAction,
} from "./constants";

export interface PolicyCheckpoint {
  price: bigint;
  multiplier: number;
}

export interface Policy {
  owner: Address;
  /** Phoenix orderbook. */
  market: Address;
  parentTrader: Address;
  childTrader: Address;
  policyId: bigint;
  entryPrice: bigint;
  stopPrice: bigint;
  takeProfitPrice: bigint;
  pullbackTriggerValue: bigint;
  peakPrice: bigint;
  tipLamports: bigint;
  stepCounter: bigint;
  lastResizeSlot: bigint;
  lastUpdateSlot: bigint;
  createdAt: bigint;
  collateralDeposited: bigint;
  positionBaseLots: bigint;
  lastEquity: bigint;
  lastPrice: bigint;
  tickSize: bigint;
  checkpoints: PolicyCheckpoint[];
  startMultiplier: number;
  effectiveMultiplier: number;
  pullbackMultiplier: number;
  assetId: number;
  maxMultiplier: number;
  recoveryBufferBps: number;
  bandBps: number;
  safetyMarginBps: number;
  maxSlippageBps: number;
  maintenanceFactorBps: number;
  version: number;
  bump: number;
  authorityBump: number;
  tipVaultBump: number;
  status: PolicyStatus;
  /** `0` long, `1` short. */
  side: number;
  latchedLevel: number;
  armed: boolean;
  pullbackActive: boolean;
  pullbackEnabled: boolean;
  pullbackTriggerKind: number;
  baseLotDecimals: number;
  /** Up checkpoints currently applied. */
  upLevel: number;
  /** Highest up level applied since entry or the last curve edit (REVIEW.md M-2). */
  upMax: number;
}

export interface Config {
  admin: Address;
  flightBuilderAuthority: Address;
  flightBuilderTraderAccount: Address;
  maxPriceAgeSlots: bigint;
  flightFeeBps: number;
  version: number;
  bump: number;
  newPoliciesPaused: boolean;
  flightEnabled: boolean;
  eventAuthorityBump: number;
}

export interface StepEvent {
  policy: Address;
  stepIndex: bigint;
  /** Mark price used, in ticks. */
  price: bigint;
  notionalBefore: bigint;
  notionalAfter: bigint;
  baseLotsBefore: bigint;
  baseLotsAfter: bigint;
  /** Equity after the step, in quote lots. */
  equity: bigint;
  slot: bigint;
  timestamp: bigint;
  tipPaid: bigint;
  multiplierBefore: number;
  multiplierAfter: number;
  flags: number;
  action: StepAction;
}

/** Field offsets, checked against the Rust layout in the shared vectors. */
export const POLICY_OFFSETS = {
  discriminator: 0,
  owner: 8,
  market: 40,
  parent_trader: 72,
  child_trader: 104,
  policy_id: 136,
  entry_price: 144,
  stop_price: 152,
  take_profit_price: 160,
  pullback_trigger_value: 168,
  peak_price: 176,
  tip_lamports: 184,
  step_counter: 192,
  last_resize_slot: 200,
  last_update_slot: 208,
  created_at: 216,
  collateral_deposited: 224,
  position_base_lots: 232,
  last_equity: 240,
  last_price: 248,
  tick_size: 256,
  checkpoints: 264,
  start_multiplier: 520,
  effective_multiplier: 524,
  pullback_multiplier: 528,
  asset_id: 532,
  max_multiplier: 536,
  recovery_buffer_bps: 540,
  band_bps: 542,
  safety_margin_bps: 544,
  max_slippage_bps: 546,
  maintenance_factor_bps: 548,
  version: 550,
  bump: 551,
  authority_bump: 552,
  tip_vault_bump: 553,
  status: 554,
  side: 555,
  checkpoint_count: 556,
  latched_level: 557,
  armed: 558,
  pullback_active: 559,
  pullback_enabled: 560,
  pullback_trigger_kind: 561,
  base_lot_decimals: 562,
  up_level: 563,
  up_max: 564,
} as const;

export const CONFIG_OFFSETS = {
  discriminator: 0,
  admin: 8,
  flight_builder_authority: 40,
  flight_builder_trader_account: 72,
  max_price_age_slots: 168,
  flight_fee_bps: 176,
  version: 178,
  bump: 179,
  new_policies_paused: 180,
  flight_enabled: 181,
  event_authority_bump: 182,
} as const;

export const STEP_EVENT_OFFSETS = {
  policy: 0,
  step_index: 32,
  price: 40,
  notional_before: 48,
  notional_after: 56,
  base_lots_before: 64,
  base_lots_after: 72,
  equity: 80,
  slot: 88,
  timestamp: 96,
  tip_paid: 104,
  multiplier_before: 112,
  multiplier_after: 116,
  flags: 120,
  action: 122,
} as const;

const CHECKPOINT_RECORD_SIZE = 16;

function checkAccount(data: Uint8Array, size: number, discriminator: Uint8Array, name: string) {
  if (data.length !== size) throw new Error(`${name}: expected ${size} bytes, got ${data.length}`);
  if (!bytesEqual(data.subarray(0, 8), discriminator)) {
    throw new Error(`${name}: discriminator mismatch`);
  }
}

export function isPolicyAccount(data: Uint8Array): boolean {
  return (
    data.length === POLICY_SIZE && bytesEqual(data.subarray(0, 8), ACCOUNT_DISCRIMINATORS.policy)
  );
}

export function decodePolicy(data: Uint8Array): Policy {
  checkAccount(data, POLICY_SIZE, ACCOUNT_DISCRIMINATORS.policy, "Policy");
  const r = new ByteReader(data);
  const o = POLICY_OFFSETS;
  const count = Math.min(r.u8(o.checkpoint_count), MAX_CHECKPOINTS);
  const checkpoints: PolicyCheckpoint[] = [];
  for (let i = 0; i < count; i++) {
    const at = o.checkpoints + i * CHECKPOINT_RECORD_SIZE;
    checkpoints.push({ price: r.u64(at), multiplier: r.u32(at + 8) });
  }
  return {
    owner: r.address(o.owner),
    market: r.address(o.market),
    parentTrader: r.address(o.parent_trader),
    childTrader: r.address(o.child_trader),
    policyId: r.u64(o.policy_id),
    entryPrice: r.u64(o.entry_price),
    stopPrice: r.u64(o.stop_price),
    takeProfitPrice: r.u64(o.take_profit_price),
    pullbackTriggerValue: r.u64(o.pullback_trigger_value),
    peakPrice: r.u64(o.peak_price),
    tipLamports: r.u64(o.tip_lamports),
    stepCounter: r.u64(o.step_counter),
    lastResizeSlot: r.u64(o.last_resize_slot),
    lastUpdateSlot: r.u64(o.last_update_slot),
    createdAt: r.i64(o.created_at),
    collateralDeposited: r.u64(o.collateral_deposited),
    positionBaseLots: r.i64(o.position_base_lots),
    lastEquity: r.i64(o.last_equity),
    lastPrice: r.u64(o.last_price),
    tickSize: r.u64(o.tick_size),
    checkpoints,
    startMultiplier: r.u32(o.start_multiplier),
    effectiveMultiplier: r.u32(o.effective_multiplier),
    pullbackMultiplier: r.u32(o.pullback_multiplier),
    assetId: r.u32(o.asset_id),
    maxMultiplier: r.u32(o.max_multiplier),
    recoveryBufferBps: r.u16(o.recovery_buffer_bps),
    bandBps: r.u16(o.band_bps),
    safetyMarginBps: r.u16(o.safety_margin_bps),
    maxSlippageBps: r.u16(o.max_slippage_bps),
    maintenanceFactorBps: r.u16(o.maintenance_factor_bps),
    version: r.u8(o.version),
    bump: r.u8(o.bump),
    authorityBump: r.u8(o.authority_bump),
    tipVaultBump: r.u8(o.tip_vault_bump),
    status: r.u8(o.status) as PolicyStatus,
    side: r.u8(o.side),
    latchedLevel: r.u8(o.latched_level),
    armed: r.u8(o.armed) !== 0,
    pullbackActive: r.u8(o.pullback_active) !== 0,
    pullbackEnabled: r.u8(o.pullback_enabled) !== 0,
    pullbackTriggerKind: r.u8(o.pullback_trigger_kind),
    baseLotDecimals: r.i8(o.base_lot_decimals),
    upLevel: r.u8(o.up_level),
    upMax: r.u8(o.up_max),
  };
}

export function decodeConfig(data: Uint8Array): Config {
  checkAccount(data, CONFIG_SIZE, ACCOUNT_DISCRIMINATORS.config, "Config");
  const r = new ByteReader(data);
  const o = CONFIG_OFFSETS;
  return {
    admin: r.address(o.admin),
    flightBuilderAuthority: r.address(o.flight_builder_authority),
    flightBuilderTraderAccount: r.address(o.flight_builder_trader_account),
    maxPriceAgeSlots: r.u64(o.max_price_age_slots),
    flightFeeBps: r.u16(o.flight_fee_bps),
    version: r.u8(o.version),
    bump: r.u8(o.bump),
    newPoliciesPaused: r.u8(o.new_policies_paused) !== 0,
    flightEnabled: r.u8(o.flight_enabled) !== 0,
    eventAuthorityBump: r.u8(o.event_authority_bump),
  };
}

export function decodeStepEvent(data: Uint8Array): StepEvent {
  if (data.length !== STEP_EVENT_SIZE) {
    throw new Error(`StepEvent: expected ${STEP_EVENT_SIZE} bytes, got ${data.length}`);
  }
  const r = new ByteReader(data);
  const o = STEP_EVENT_OFFSETS;
  return {
    policy: r.address(o.policy),
    stepIndex: r.u64(o.step_index),
    price: r.u64(o.price),
    notionalBefore: r.u64(o.notional_before),
    notionalAfter: r.u64(o.notional_after),
    baseLotsBefore: r.i64(o.base_lots_before),
    baseLotsAfter: r.i64(o.base_lots_after),
    equity: r.i64(o.equity),
    slot: r.u64(o.slot),
    timestamp: r.i64(o.timestamp),
    tipPaid: r.u64(o.tip_paid),
    multiplierBefore: r.u32(o.multiplier_before),
    multiplierAfter: r.u32(o.multiplier_after),
    flags: r.u16(o.flags),
    action: r.u8(o.action) as StepAction,
  };
}
