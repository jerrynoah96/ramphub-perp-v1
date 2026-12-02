/**
 * Price-path simulator. Mirrors `crates/curve-math/src/sim.rs`.
 */

import type { Curve } from "./curve";
import { evaluate, initialState, type CurveState } from "./eval";
import { plan, targetNotional, type ResizeRule } from "./rebalance";
import { safeMultiplierAt, type MarketRisk } from "./safety";
import {
  BPS_SCALE,
  MULTIPLIER_SCALE,
  adverseReached,
  ceilDiv,
  favourableReached,
  type Side,
} from "./types";

/** Position size scale: `1_000_000_000n` = 1 base unit. */
export const SIZE_SCALE = 1_000_000_000n;
/** Fee scale: parts per million of traded notional. */
export const FEE_SCALE = 1_000_000n;

export type Outcome = "stop" | "takeProfit" | "liquidated";

export interface SimParams {
  curve: Curve;
  risk: MarketRisk;
  collateral: bigint;
  /** Taker fee in parts per million (Phoenix `takerFeeMicro`). */
  feePpm: number;
  minOrderNotional: bigint;
  /** `"marks"` for what the program does (D-051); `"band"` for the brief's fixtures. */
  rule: ResizeRule;
}

export interface SimStep {
  price: bigint;
  equity: bigint;
  size: bigint;
  multiplier: number;
  resized: boolean;
  fee: bigint;
  flags: number;
  outcome: Outcome | null;
  unprotectedEquity: bigint;
}

export interface SimResult {
  steps: SimStep[];
  finalEquity: bigint;
  resizeCount: number;
  totalFees: bigint;
  outcome: Outcome | null;
  finalState: CurveState;
}

export function feeFor(size: bigint, price: bigint, feePpm: number): bigint {
  if (feePpm === 0 || size === 0n) return 0n;
  return ceilDiv(size * price * BigInt(feePpm), SIZE_SCALE * FEE_SCALE);
}

export function sizeForNotional(notional: bigint, price: bigint): bigint {
  return (notional * SIZE_SCALE) / price;
}

export function notionalForSize(size: bigint, price: bigint): bigint {
  return (size * price) / SIZE_SCALE;
}

/** BigInt division truncates toward zero, like Rust's `i128` division. */
function pnl(side: Side, size: bigint, from: bigint, to: bigint): bigint {
  const raw = (size * (to - from)) / SIZE_SCALE;
  return side === "long" ? raw : -raw;
}

function liquidatable(equity: bigint, notional: bigint, risk: MarketRisk): boolean {
  if (equity <= 0n) return true;
  const lhs = equity * BigInt(BPS_SCALE) * BigInt(risk.maxMultiplier);
  const rhs = notional * BigInt(risk.maintenanceFactorBps) * BigInt(MULTIPLIER_SCALE);
  return lhs <= rhs;
}

const absDiff = (a: bigint, b: bigint): bigint => (a > b ? a - b : b - a);

export function simulate(params: SimParams, path: bigint[]): SimResult {
  const { curve, risk } = params;
  const { side } = curve;
  const max = risk.maxMultiplier;
  const steps: SimStep[] = [];
  let totalFees = 0n;
  let resizeCount = 0;

  const openPrice = path[0];
  if (openPrice === undefined) {
    return {
      steps,
      finalEquity: params.collateral,
      resizeCount,
      totalFees,
      outcome: null,
      finalState: initialState(curve, max),
    };
  }

  let state = initialState(curve, max);
  let equity = params.collateral;
  const openNotional = targetNotional(equity, state.effectiveMultiplier);
  let size = sizeForNotional(openNotional, openPrice);
  const openFee = feeFor(size, openPrice, params.feePpm);
  equity -= openFee;
  totalFees += openFee;

  const unprotectedSize = size;
  const unprotectedStart = equity;
  let unprotectedDead = false;

  steps.push({
    price: openPrice,
    equity,
    size,
    multiplier: state.effectiveMultiplier,
    resized: true,
    fee: openFee,
    flags: 0,
    outcome: null,
    unprotectedEquity: unprotectedStart,
  });

  let outcome: Outcome | null = null;
  let previousPrice = openPrice;
  for (const price of path.slice(1)) {
    let unprotectedEquity = 0n;
    if (!unprotectedDead) {
      const value = unprotectedStart + pnl(side, unprotectedSize, openPrice, price);
      if (liquidatable(value, notionalForSize(unprotectedSize, price), risk)) {
        unprotectedDead = true;
      } else {
        unprotectedEquity = value;
      }
    }

    equity += pnl(side, size, previousPrice, price);
    previousPrice = price;

    const stopHit = adverseReached(side, price, curve.stopPrice);
    const takeProfitHit =
      curve.takeProfitPrice !== 0n && favourableReached(side, price, curve.takeProfitPrice);
    const notionalNow = notionalForSize(size, price);
    const liquidated = !stopHit && !takeProfitHit && liquidatable(equity, notionalNow, risk);
    if (stopHit || takeProfitHit || liquidated) {
      const fee = liquidated ? 0n : feeFor(size, price, params.feePpm);
      equity -= fee;
      totalFees += fee;
      let ended: Outcome;
      if (stopHit) ended = "stop";
      else if (takeProfitHit) ended = "takeProfit";
      else {
        if (equity < 0n) equity = 0n;
        ended = "liquidated";
      }
      outcome = ended;
      steps.push({
        price,
        equity,
        size: 0n,
        multiplier: state.effectiveMultiplier,
        resized: false,
        fee,
        flags: 0,
        outcome,
        unprotectedEquity,
      });
      break;
    }

    const evaluation = evaluate(curve, state, price, max);
    const resize = plan(params.rule, {
      previousMultiplier: state.effectiveMultiplier,
      multiplier: evaluation.multiplier,
      equity,
      currentNotional: notionalNow,
      bandBps: curve.bandBps,
      minOrderNotional: params.minOrderNotional,
    });
    let fee = 0n;
    let resized = false;
    if (resize) {
      // The program's cap on a resize far from where its zone was checked (D-051).
      let target = resize.targetNotional;
      if (params.rule === "marks") {
        const safe = safeMultiplierAt(
          curve,
          params.risk,
          evaluation.state,
          price,
          evaluation.multiplier,
        );
        if (safe < evaluation.multiplier) target = targetNotional(equity, safe);
      }
      const newSize = sizeForNotional(target, price);
      fee = feeFor(absDiff(newSize, size), price, params.feePpm);
      equity -= fee;
      totalFees += fee;
      size = newSize;
      resizeCount++;
      resized = true;
    }
    state = evaluation.state;
    steps.push({
      price,
      equity,
      size,
      multiplier: evaluation.multiplier,
      resized,
      fee,
      flags: evaluation.flags,
      outcome: null,
      unprotectedEquity,
    });
  }

  return { steps, finalEquity: equity, resizeCount, totalFees, outcome, finalState: state };
}
