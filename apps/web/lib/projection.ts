/**
 * What a policy would do along a price path: the program's step rules
 * (evaluate, then resize only when one of the owner's marks changed the
 * multiplier, capped where a resize would not survive to the zone's next
 * boundary, paying the taker fee; D-051) applied from any starting state. Mirrors `simulate` in
 * curve-math, which only starts from an open; a test keeps the two equal.
 */

import {
  SIZE_SCALE,
  adverseReached,
  evaluate,
  favourableReached,
  feeFor,
  initialState,
  notionalForSize,
  planResizeAtMarks,
  releaseThreshold,
  safeMultiplierAt,
  sizeForNotional,
  targetNotional,
  type Curve,
  type CurveState,
  type MarketRisk,
} from "@ramphub-perp/curve-math";

export type Outcome = "stop" | "takeProfit" | "liquidated";

export interface Position {
  /** Price in ticks. */
  price: bigint;
  /** Quote lots. */
  equity: bigint;
  /** `SIZE_SCALE` units of the asset (always positive; the side is the curve's). */
  size: bigint;
  state: CurveState;
}

export interface ProjectionStep extends Position {
  multiplier: number;
  resized: boolean;
  fee: bigint;
  flags: number;
  outcome: Outcome | null;
}

export interface ProjectionInput {
  curve: Curve;
  risk: MarketRisk;
  feePpm: number;
  /** Notional of the smallest order (one lot), in quote lots. */
  minOrderNotional: bigint;
}

const absDiff = (a: bigint, b: bigint) => (a > b ? a - b : b - a);

function pnl(curve: Curve, size: bigint, from: bigint, to: bigint): bigint {
  const raw = (size * (to - from)) / SIZE_SCALE;
  return curve.side === "long" ? raw : -raw;
}

/** Maintenance check, as in curve-math's simulator. */
export function liquidatable(equity: bigint, notional: bigint, risk: MarketRisk): boolean {
  if (equity <= 0n) return true;
  return (
    equity * 10_000n * BigInt(risk.maxMultiplier) <=
    notional * BigInt(risk.maintenanceFactorBps) * 100n
  );
}

/** The position right after opening at `price` with `collateral` (fee paid). */
export function opening(input: ProjectionInput, price: bigint, collateral: bigint): ProjectionStep {
  const state = initialState(input.curve, input.risk.maxMultiplier);
  const size = sizeForNotional(targetNotional(collateral, state.effectiveMultiplier), price);
  const fee = feeFor(size, price, input.feePpm);
  return {
    price,
    equity: collateral - fee,
    size,
    state,
    multiplier: state.effectiveMultiplier,
    resized: true,
    fee,
    flags: 0,
    outcome: null,
  };
}

/** Walk `path` from `start`; stops at the floor, take-profit or liquidation. */
export function project(input: ProjectionInput, start: Position, path: bigint[]): ProjectionStep[] {
  const { curve, risk } = input;
  const steps: ProjectionStep[] = [];
  let { equity, size, state } = start;
  let previous = start.price;
  for (const price of path) {
    equity += pnl(curve, size, previous, price);
    previous = price;
    const stopHit = adverseReached(curve.side, price, curve.stopPrice);
    const takeProfitHit =
      curve.takeProfitPrice !== 0n && favourableReached(curve.side, price, curve.takeProfitPrice);
    const notional = notionalForSize(size, price);
    const liquidated = !stopHit && !takeProfitHit && liquidatable(equity, notional, risk);
    if (stopHit || takeProfitHit || liquidated) {
      const fee = liquidated ? 0n : feeFor(size, price, input.feePpm);
      equity -= fee;
      if (liquidated && equity < 0n) equity = 0n;
      steps.push({
        price,
        equity,
        size: 0n,
        state,
        multiplier: state.effectiveMultiplier,
        resized: false,
        fee,
        flags: 0,
        outcome: stopHit ? "stop" : takeProfitHit ? "takeProfit" : "liquidated",
      });
      break;
    }
    const evaluation = evaluate(curve, state, price, risk.maxMultiplier);
    const plan = planResizeAtMarks({
      previousMultiplier: state.effectiveMultiplier,
      multiplier: evaluation.multiplier,
      equity,
      currentNotional: notional,
      bandBps: curve.bandBps,
      minOrderNotional: input.minOrderNotional,
    });
    let fee = 0n;
    if (plan) {
      const safe = safeMultiplierAt(curve, risk, evaluation.state, price, evaluation.multiplier);
      const target =
        safe < evaluation.multiplier ? targetNotional(equity, safe) : plan.targetNotional;
      const next = sizeForNotional(target, price);
      fee = feeFor(absDiff(next, size), price, input.feePpm);
      equity -= fee;
      size = next;
    }
    state = evaluation.state;
    steps.push({
      price,
      equity,
      size,
      state,
      multiplier: evaluation.multiplier,
      resized: plan !== null,
      fee,
      flags: evaluation.flags,
      outcome: null,
    });
  }
  return steps;
}

/**
 * A path from `from` to `to` in small steps that also lands exactly on every
 * checkpoint and release price in between, so steps fire where the crank
 * would fire them.
 */
export function pathBetween(curve: Curve, from: bigint, to: bigint, steps = 200): bigint[] {
  if (from === to) return [to];
  const marks = new Set<bigint>();
  const between = (p: bigint) => (from < to ? p > from && p < to : p < from && p > to);
  for (const c of [...curve.adverse, ...curve.favourable]) {
    if (between(c.price)) marks.add(c.price);
    const release = releaseThreshold(curve.side, c.price, curve.recoveryBufferBps);
    if (between(release)) marks.add(release);
  }
  for (const level of [curve.stopPrice, curve.takeProfitPrice]) {
    if (level !== 0n && between(level)) marks.add(level);
  }
  const span = to - from;
  for (let i = 1; i < steps; i++) marks.add(from + (span * BigInt(i)) / BigInt(steps));
  marks.add(to);
  return [...marks].sort((a, b) => (from < to ? (a < b ? -1 : 1) : a > b ? -1 : 1));
}

/** A normal perp with the same opening and no rebalancing. */
export interface NormalPerp {
  equity: bigint;
  /** Hundredths of leverage at the price (0 once liquidated). */
  leverage: number;
  notional: bigint;
  liquidated: boolean;
}

export function normalPerp(
  input: ProjectionInput,
  open: ProjectionStep,
  price: bigint,
): NormalPerp {
  const { curve, risk } = input;
  // Walk the same path so a liquidation on the way is not missed.
  let liquidated = false;
  for (const p of pathBetween(curve, open.price, price)) {
    const value = open.equity + pnl(curve, open.size, open.price, p);
    if (liquidatable(value, notionalForSize(open.size, p), risk)) {
      liquidated = true;
      break;
    }
  }
  if (liquidated) return { equity: 0n, leverage: 0, notional: 0n, liquidated };
  const equity = open.equity + pnl(curve, open.size, open.price, price);
  const notional = notionalForSize(open.size, price);
  return {
    equity,
    notional,
    leverage: equity > 0n ? Number((notional * 100n) / equity) : 0,
    liquidated,
  };
}
