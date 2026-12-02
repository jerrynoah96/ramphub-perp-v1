/**
 * What a `rebalance` would do right now, computed off-chain with the same
 * curve math and sizing rules as `programs/ramphub-perp/src/engine.rs`.
 * The crank uses it to skip calls that would fail with `NothingToDo`; the
 * frontend uses it for the live position view. The program is always the
 * authority: equity here is estimated from the last recorded state unless
 * the caller passes the venue's value.
 */

import {
  adverseReached,
  evaluate,
  favourableReached,
  newCurve,
  planResizeAtMarks,
  safeMultiplierAt,
  statesEqual,
  targetNotional,
  type Curve,
  type CurveParams,
  type CurveState,
  type Evaluation,
  type Result,
} from "@ramphub-perp/curve-math";

import type { Policy } from "./accounts";
import { PolicyStatus } from "./constants";

export function policyCurveParams(policy: Policy): CurveParams {
  return {
    side: policy.side === 0 ? "long" : "short",
    entryPrice: policy.entryPrice,
    startMultiplier: policy.startMultiplier,
    stopPrice: policy.stopPrice,
    takeProfitPrice: policy.takeProfitPrice,
    checkpoints: policy.checkpoints.map((c) => ({ price: c.price, multiplier: c.multiplier })),
    recoveryBufferBps: policy.recoveryBufferBps,
    bandBps: policy.bandBps,
    safetyMarginBps: policy.safetyMarginBps,
    pullback: policy.pullbackEnabled
      ? {
          trigger: {
            kind: policy.pullbackTriggerKind === 1 ? "absolute" : "bps",
            value: policy.pullbackTriggerValue,
          },
          multiplier: policy.pullbackMultiplier,
        }
      : null,
  };
}

export function policyCurve(policy: Policy): Result<Curve> {
  return newCurve(policyCurveParams(policy));
}

export function policyState(policy: Policy): CurveState {
  return {
    latchedLevel: policy.latchedLevel,
    upLevel: policy.upLevel,
    upMax: policy.upMax,
    armed: policy.armed,
    pullbackActive: policy.pullbackActive,
    peakPrice: policy.peakPrice,
    effectiveMultiplier: policy.effectiveMultiplier,
  };
}

export interface MarketView {
  markPrice: bigint;
  priceSlot: bigint;
  /** Market maximum leverage in hundredths. */
  maxMultiplier: number;
}

export interface PreviewInput {
  market: MarketView;
  slot: bigint;
  maxPriceAgeSlots: bigint;
  /** Venue position in base lots; defaults to the recorded one. */
  positionBaseLots?: bigint;
  /** Venue equity in quote lots; defaults to an estimate from the last step. */
  equity?: bigint;
}

export type StepPreview =
  | { kind: "inactive" }
  | { kind: "stale" }
  | { kind: "invalidCurve" }
  | { kind: "floorHit" }
  /**
   * At or past the stop or the take-profit with the position still open: the
   * program closes it (D-028, REVIEW.md L-5).
   */
  | { kind: "pastTrigger"; trigger: "stop" | "takeProfit"; currentLots: bigint }
  /** Past a trigger, but this policy already resized in this slot. */
  | { kind: "sameSlotClose" }
  | { kind: "nothing"; evaluation: Evaluation }
  | { kind: "stateUpdate"; evaluation: Evaluation }
  | { kind: "sameSlot"; evaluation: Evaluation; targetLots: bigint }
  /** A limit entry whose price the mark has reached: `rebalance` opens it (D-052). */
  | { kind: "limitReached"; limitPrice: bigint }
  /** A limit entry still waiting for its price (or gapped past its stop). */
  | { kind: "limitWaiting"; limitPrice: bigint }
  | { kind: "resize"; evaluation: Evaluation; targetLots: bigint; currentLots: bigint };

const abs = (v: bigint) => (v < 0n ? -v : v);

/** Equity marked from the last recorded step to `markPrice`. */
export function estimateEquity(policy: Policy, markPrice: bigint): bigint {
  const move = (markPrice - policy.lastPrice) * policy.tickSize;
  return policy.lastEquity + policy.positionBaseLots * move;
}

export function previewStep(policy: Policy, input: PreviewInput): StepPreview {
  const pending = policy.status === PolicyStatus.Pending;
  if (policy.status !== PolicyStatus.Active && !pending) return { kind: "inactive" };
  const { market } = input;
  if (market.markPrice === 0n || input.slot - market.priceSlot > input.maxPriceAgeSlots) {
    return { kind: "stale" };
  }
  if (pending) {
    // The program opens it once the mark is at or through the limit, unless
    // it has gapped past the stop too.
    const side = policy.side === 0 ? "long" : "short";
    const limitPrice = policy.entryPrice;
    const reached =
      side === "long" ? market.markPrice <= limitPrice : market.markPrice >= limitPrice;
    const pastStop = adverseReached(side, market.markPrice, policy.stopPrice);
    return { kind: reached && !pastStop ? "limitReached" : "limitWaiting", limitPrice };
  }
  const lots = input.positionBaseLots ?? policy.positionBaseLots;
  if (lots === 0n) return { kind: "floorHit" };
  const side = policy.side === 0 ? "long" : "short";
  if (adverseReached(side, market.markPrice, policy.stopPrice)) {
    if (policy.lastResizeSlot === input.slot) return { kind: "sameSlotClose" };
    return { kind: "pastTrigger", trigger: "stop", currentLots: abs(lots) };
  }
  if (
    policy.takeProfitPrice !== 0n &&
    favourableReached(side, market.markPrice, policy.takeProfitPrice)
  ) {
    if (policy.lastResizeSlot === input.slot) return { kind: "sameSlotClose" };
    return { kind: "pastTrigger", trigger: "takeProfit", currentLots: abs(lots) };
  }
  const curve = policyCurve(policy);
  if (!curve.ok) return { kind: "invalidCurve" };

  const mark = market.markPrice;
  const pricePerLot = mark * policy.tickSize;
  const state = policyState(policy);
  const maxMultiplier = Math.min(market.maxMultiplier, policy.maxMultiplier);
  const evaluation = evaluate(curve.value, state, mark, maxMultiplier);
  const equity = input.equity ?? estimateEquity(policy, mark);
  const currentLots = abs(lots);
  // Only the owner's marks change the position (D-051), capped where a
  // resize far from its zone's check would not survive to the next boundary.
  const plan = planResizeAtMarks({
    previousMultiplier: state.effectiveMultiplier,
    multiplier: evaluation.multiplier,
    equity,
    currentNotional: currentLots * pricePerLot,
    bandBps: policy.bandBps,
    minOrderNotional: pricePerLot,
  });
  if (plan) {
    const risk = {
      maxMultiplier: policy.maxMultiplier,
      maintenanceFactorBps: policy.maintenanceFactorBps,
    };
    const safe = safeMultiplierAt(curve.value, risk, evaluation.state, mark, evaluation.multiplier);
    const target =
      safe < evaluation.multiplier ? targetNotional(equity, safe) : plan.targetNotional;
    const targetLots = target / pricePerLot;
    if (targetLots !== currentLots) {
      if (policy.lastResizeSlot === input.slot) {
        return { kind: "sameSlot", evaluation, targetLots };
      }
      return { kind: "resize", evaluation, targetLots, currentLots };
    }
  }
  if (statesEqual(evaluation.state, state)) return { kind: "nothing", evaluation };
  return { kind: "stateUpdate", evaluation };
}

/** Whether a permissionless `rebalance` is expected to succeed. */
export function rebalanceDue(preview: StepPreview): boolean {
  return (
    preview.kind === "resize" ||
    preview.kind === "stateUpdate" ||
    preview.kind === "floorHit" ||
    preview.kind === "pastTrigger" ||
    preview.kind === "limitReached"
  );
}
