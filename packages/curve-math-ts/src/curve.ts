/**
 * Curve definition and structural validation. Mirrors
 * `crates/curve-math/src/curve.rs`, including the order in which problems are
 * reported.
 */

import { err, ok, type CurveError, type MultiplierRole, type Result } from "./errors.js";
import {
  MAX_CHECKPOINTS,
  MAX_MULTIPLIER,
  MAX_PRICE,
  MIN_MULTIPLIER,
  strictlyAdverse,
  type Side,
} from "./types.js";

export const MAX_RECOVERY_BUFFER_BPS = 2_000;
export const MAX_BAND_BPS = 5_000;
export const MAX_SAFETY_MARGIN_BPS = 5_000;
export const MAX_PULLBACK_TRIGGER_BPS = 5_000n;

export const DEFAULT_RECOVERY_BUFFER_BPS = 50;
export const DEFAULT_BAND_BPS = 1_000;
export const DEFAULT_SAFETY_MARGIN_BPS = 200;
export const DEFAULT_PULLBACK_TRIGGER_BPS = 100n;
export const DEFAULT_PULLBACK_MULTIPLIER = 500;

export interface Checkpoint {
  price: bigint;
  /** Hundredths of leverage. */
  multiplier: number;
}

export type PullbackTrigger = { kind: "bps"; value: bigint } | { kind: "absolute"; value: bigint };

export interface PullbackConfig {
  trigger: PullbackTrigger;
  multiplier: number;
}

export interface CurveParams {
  side: Side;
  entryPrice: bigint;
  startMultiplier: number;
  stopPrice: bigint;
  /** `0n` means no take-profit. */
  takeProfitPrice: bigint;
  checkpoints: Checkpoint[];
  recoveryBufferBps: number;
  bandBps: number;
  safetyMarginBps: number;
  pullback: PullbackConfig | null;
}

/** A structurally valid curve with checkpoints ordered from entry outward. */
export interface Curve {
  side: Side;
  entryPrice: bigint;
  startMultiplier: number;
  stopPrice: bigint;
  takeProfitPrice: bigint;
  /** Down checkpoints, closest to entry first. */
  adverse: Checkpoint[];
  /** Up checkpoints, closest to entry first. */
  favourable: Checkpoint[];
  recoveryBufferBps: number;
  bandBps: number;
  safetyMarginBps: number;
  pullback: PullbackConfig | null;
}

function checkMultiplier(multiplier: number, role: MultiplierRole): CurveError | null {
  if (!Number.isInteger(multiplier) || multiplier < MIN_MULTIPLIER || multiplier > MAX_MULTIPLIER) {
    return { name: "InvalidMultiplier", code: 2, role };
  }
  return null;
}

function sortOutward(side: Side, items: Checkpoint[], adverse: boolean): Checkpoint[] {
  const descending = (side === "long" && adverse) || (side === "short" && !adverse);
  // Stable insertion sort, same as the Rust implementation.
  const out = items.slice();
  for (let i = 1; i < out.length; i++) {
    let j = i;
    while (j > 0) {
      const a = out[j - 1]!;
      const b = out[j]!;
      const outOfOrder = descending ? a.price < b.price : a.price > b.price;
      if (!outOfOrder) break;
      out[j - 1] = b;
      out[j] = a;
      j--;
    }
  }
  return out;
}

/** Validate the structure of `params` and order the checkpoints. */
export function newCurve(params: CurveParams): Result<Curve> {
  const { side } = params;
  const entry = params.entryPrice;
  if (entry <= 0n || entry >= MAX_PRICE) return err({ name: "InvalidEntryPrice", code: 1 });
  const startError = checkMultiplier(params.startMultiplier, { kind: "start" });
  if (startError) return err(startError);
  if (params.checkpoints.length > MAX_CHECKPOINTS) {
    return err({ name: "TooManyCheckpoints", code: 4 });
  }

  const stop = params.stopPrice;
  if (stop <= 0n || stop >= MAX_PRICE || !strictlyAdverse(side, stop, entry)) {
    return err({ name: "StopOnWrongSide", code: 10 });
  }
  const takeProfit = params.takeProfitPrice;
  if (takeProfit !== 0n && (takeProfit >= MAX_PRICE || !strictlyAdverse(side, entry, takeProfit))) {
    return err({ name: "TakeProfitOnWrongSide", code: 11 });
  }
  if (params.recoveryBufferBps > MAX_RECOVERY_BUFFER_BPS) {
    return err({ name: "BufferTooLarge", code: 12 });
  }
  if (params.bandBps > MAX_BAND_BPS) return err({ name: "BandTooLarge", code: 13 });
  if (params.safetyMarginBps > MAX_SAFETY_MARGIN_BPS) {
    return err({ name: "SafetyMarginTooLarge", code: 14 });
  }

  const adverse: Checkpoint[] = [];
  const favourable: Checkpoint[] = [];
  for (const [index, checkpoint] of params.checkpoints.entries()) {
    const { price } = checkpoint;
    if (price <= 0n || price >= MAX_PRICE) {
      return err({ name: "InvalidCheckpointPrice", code: 5, index });
    }
    const multiplierError = checkMultiplier(checkpoint.multiplier, { kind: "checkpoint", index });
    if (multiplierError) return err(multiplierError);
    if (price === entry) return err({ name: "CheckpointAtEntry", code: 6, index });
    if (strictlyAdverse(side, price, entry)) {
      if (!strictlyAdverse(side, stop, price)) {
        return err({ name: "CheckpointBeyondStop", code: 7, index });
      }
      adverse.push({ ...checkpoint });
    } else {
      if (takeProfit !== 0n && !strictlyAdverse(side, price, takeProfit)) {
        return err({ name: "CheckpointBeyondTakeProfit", code: 8, index });
      }
      favourable.push({ ...checkpoint });
    }
  }

  const sortedAdverse = sortOutward(side, adverse, true);
  const sortedFavourable = sortOutward(side, favourable, false);
  for (const list of [sortedAdverse, sortedFavourable]) {
    for (let i = 1; i < list.length; i++) {
      if (list[i - 1]!.price === list[i]!.price) {
        return err({ name: "DuplicateCheckpoint", code: 9 });
      }
    }
  }

  if (params.pullback) {
    const pullbackError = checkMultiplier(params.pullback.multiplier, { kind: "pullback" });
    if (pullbackError) return err(pullbackError);
    const { trigger } = params.pullback;
    if (trigger.kind === "bps") {
      if (trigger.value <= 0n || trigger.value > MAX_PULLBACK_TRIGGER_BPS) {
        return err({ name: "InvalidPullbackTrigger", code: 15 });
      }
    } else if (trigger.value <= 0n || trigger.value >= MAX_PRICE) {
      return err({ name: "InvalidPullbackTrigger", code: 15 });
    }
    if (sortedFavourable.length === 0) {
      return err({ name: "PullbackNeedsUpCheckpoint", code: 16 });
    }
  }

  return ok({
    side,
    entryPrice: entry,
    startMultiplier: params.startMultiplier,
    stopPrice: stop,
    takeProfitPrice: takeProfit,
    adverse: sortedAdverse,
    favourable: sortedFavourable,
    recoveryBufferBps: params.recoveryBufferBps,
    bandBps: params.bandBps,
    safetyMarginBps: params.safetyMarginBps,
    pullback: params.pullback
      ? { trigger: { ...params.pullback.trigger }, multiplier: params.pullback.multiplier }
      : null,
  });
}

/** Every multiplier the curve can produce. */
export function maxConfiguredMultiplier(curve: Curve): number {
  let max = curve.startMultiplier;
  for (const checkpoint of [...curve.adverse, ...curve.favourable]) {
    max = Math.max(max, checkpoint.multiplier);
  }
  if (curve.pullback) max = Math.max(max, curve.pullback.multiplier);
  return max;
}

/** Flattened checkpoints (adverse then favourable), as stored on-chain. */
export function curveCheckpoints(curve: Curve): Checkpoint[] {
  return [...curve.adverse, ...curve.favourable];
}
