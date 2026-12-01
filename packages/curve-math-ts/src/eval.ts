/**
 * Effective multiplier evaluation. Mirrors `crates/curve-math/src/eval.rs`.
 */

import type { Curve, PullbackTrigger } from "./curve.js";
import {
  BPS_SCALE,
  adverseReached,
  ceilDiv,
  favourableReached,
  releaseThreshold,
  strictlyBetter,
  type Side,
} from "./types.js";

export interface CurveState {
  /** Number of down checkpoints currently latched (0 = none). */
  latchedLevel: number;
  armed: boolean;
  pullbackActive: boolean;
  /** Best price seen since entry. */
  peakPrice: bigint;
  effectiveMultiplier: number;
}

export const FLAGS = {
  CHECKPOINT_DOWN: 1 << 0,
  BUFFER_RELEASE: 1 << 1,
  PULLBACK_CAP: 1 << 2,
  PULLBACK_RELEASE: 1 << 3,
  PEAK_UPDATE: 1 << 4,
  ARMED: 1 << 5,
  MULTIPLIER_CHANGED: 1 << 6,
  MARKET_CAP: 1 << 7,
} as const;

export interface Evaluation {
  state: CurveState;
  multiplier: number;
  curveMultiplier: number;
  flags: number;
}

export function statesEqual(a: CurveState, b: CurveState): boolean {
  return (
    a.latchedLevel === b.latchedLevel &&
    a.armed === b.armed &&
    a.pullbackActive === b.pullbackActive &&
    a.peakPrice === b.peakPrice &&
    a.effectiveMultiplier === b.effectiveMultiplier
  );
}

export function adverseLevel(curve: Curve, price: bigint): number {
  let level = 0;
  for (const checkpoint of curve.adverse) {
    if (adverseReached(curve.side, price, checkpoint.price)) level++;
    else break;
  }
  return level;
}

export function favourableLevel(curve: Curve, price: bigint): number {
  let level = 0;
  for (const checkpoint of curve.favourable) {
    if (favourableReached(curve.side, price, checkpoint.price)) level++;
    else break;
  }
  return level;
}

/** Plain zone lookup without latch or pullback. */
export function curveMultiplier(curve: Curve, price: bigint): number {
  const down = adverseLevel(curve, price);
  if (down > 0) return curve.adverse[down - 1]!.multiplier;
  const up = favourableLevel(curve, price);
  if (up > 0) return curve.favourable[up - 1]!.multiplier;
  return curve.startMultiplier;
}

/** Price at or beyond which the pullback cap applies for a given peak. */
export function pullbackTriggerPrice(side: Side, peak: bigint, trigger: PullbackTrigger): bigint {
  const scale = BigInt(BPS_SCALE);
  if (side === "long") {
    if (trigger.kind === "bps") {
      const keep = scale > trigger.value ? scale - trigger.value : 0n;
      return ceilDiv(peak * keep, scale);
    }
    return peak > trigger.value ? peak - trigger.value : 0n;
  }
  if (trigger.kind === "bps") return (peak * (scale + trigger.value)) / scale;
  return peak + trigger.value;
}

export function evaluate(
  curve: Curve,
  state: CurveState,
  price: bigint,
  marketMaxMultiplier: number,
): Evaluation {
  const { side } = curve;
  const next: CurveState = { ...state };
  let reason = 0;

  // 1. Peak tracking.
  if (next.peakPrice === 0n || strictlyBetter(side, price, next.peakPrice)) {
    next.peakPrice = price;
    reason |= FLAGS.PEAK_UPDATE;
    if (next.pullbackActive) {
      next.pullbackActive = false;
      reason |= FLAGS.PULLBACK_RELEASE;
    }
  }

  // 2. Arming.
  if (curve.pullback && !next.armed && favourableLevel(curve, price) > 0) {
    next.armed = true;
    reason |= FLAGS.ARMED;
  }

  // 3. Recovery-buffer latch: release first, then latch deeper levels.
  const reached = adverseLevel(curve, price);
  let latched = Math.min(next.latchedLevel, curve.adverse.length);
  while (latched > 0) {
    const checkpoint = curve.adverse[latched - 1]!;
    const threshold = releaseThreshold(side, checkpoint.price, curve.recoveryBufferBps);
    if (favourableReached(side, price, threshold)) latched--;
    else break;
  }
  if (latched < next.latchedLevel) reason |= FLAGS.BUFFER_RELEASE;
  if (reached > latched) {
    if (reached > next.latchedLevel) reason |= FLAGS.CHECKPOINT_DOWN;
    latched = reached;
  }
  next.latchedLevel = latched;

  // 4. Curve lookup.
  const lookup = curveMultiplier(curve, price);
  let multiplier = lookup;
  if (latched > 0) multiplier = Math.min(multiplier, curve.adverse[latched - 1]!.multiplier);

  // 5. Pullback cap.
  if (curve.pullback) {
    if (next.armed && !next.pullbackActive) {
      const trigger = pullbackTriggerPrice(side, next.peakPrice, curve.pullback.trigger);
      if (adverseReached(side, price, trigger)) {
        next.pullbackActive = true;
        reason |= FLAGS.PULLBACK_CAP;
      }
    }
    if (next.pullbackActive) multiplier = Math.min(multiplier, curve.pullback.multiplier);
  }

  // 6. Market maximum.
  if (marketMaxMultiplier > 0 && multiplier > marketMaxMultiplier) {
    multiplier = marketMaxMultiplier;
    reason |= FLAGS.MARKET_CAP;
  }

  if (multiplier !== state.effectiveMultiplier) reason |= FLAGS.MULTIPLIER_CHANGED;
  next.effectiveMultiplier = multiplier;

  return { state: next, multiplier, curveMultiplier: lookup, flags: reason };
}

/** Initial state for a freshly opened position at the entry price. */
export function initialState(curve: Curve, marketMaxMultiplier: number): CurveState {
  const seed: CurveState = {
    latchedLevel: 0,
    armed: false,
    pullbackActive: false,
    peakPrice: curve.entryPrice,
    effectiveMultiplier: 0,
  };
  return evaluate(curve, seed, curve.entryPrice, marketMaxMultiplier).state;
}
