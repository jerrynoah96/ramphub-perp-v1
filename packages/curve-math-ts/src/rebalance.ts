/**
 * Rebalancing band decision. Mirrors `crates/curve-math/src/rebalance.rs`.
 */

import { BPS_SCALE, MULTIPLIER_SCALE } from "./types.js";

export type ResizeReason = "multiplierChanged" | "bandExceeded";

export interface ResizePlan {
  targetNotional: bigint;
  reason: ResizeReason;
}

export interface ResizeInputs {
  previousMultiplier: number;
  multiplier: number;
  equity: bigint;
  currentNotional: bigint;
  bandBps: number;
  minOrderNotional: bigint;
}

/** Target notional rounded down (smaller position is safer). */
export function targetNotional(equity: bigint, multiplier: number): bigint {
  if (equity <= 0n) return 0n;
  return (equity * BigInt(multiplier)) / BigInt(MULTIPLIER_SCALE);
}

/** Inclusive band check on `currentNotional / equity`. */
export function withinBand(
  equity: bigint,
  currentNotional: bigint,
  multiplier: number,
  bandBps: number,
): boolean {
  if (equity <= 0n) return false;
  const scale = BigInt(MULTIPLIER_SCALE) * BigInt(BPS_SCALE);
  const leverageScaled = currentNotional * scale;
  const target = equity * BigInt(multiplier);
  const band = BigInt(bandBps);
  const bps = BigInt(BPS_SCALE);
  const lower = target * (bps > band ? bps - band : 0n);
  const upper = target * (bps + band);
  return leverageScaled >= lower && leverageScaled <= upper;
}

export function planResize(inputs: ResizeInputs): ResizePlan | null {
  if (inputs.equity <= 0n) return null;
  const target = targetNotional(inputs.equity, inputs.multiplier);
  const difference =
    target > inputs.currentNotional
      ? target - inputs.currentNotional
      : inputs.currentNotional - target;
  if (difference === 0n || difference < inputs.minOrderNotional) return null;
  if (inputs.multiplier !== inputs.previousMultiplier) {
    return { targetNotional: target, reason: "multiplierChanged" };
  }
  if (withinBand(inputs.equity, inputs.currentNotional, inputs.multiplier, inputs.bandBps))
    return null;
  return { targetNotional: target, reason: "bandExceeded" };
}
