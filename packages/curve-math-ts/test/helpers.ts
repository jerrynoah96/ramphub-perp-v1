/** Parsing helpers shared by the vector suites. */

import {
  adverseReached,
  evaluate,
  favourableReached,
  initialState,
  newCurve,
  safeMultiplierAt,
  simulate,
  validateSafety,
  type Checkpoint,
  type CurveError,
  type CurveParams,
  type MarketRisk,
  type PullbackConfig,
  type Result,
  type SimResult,
} from "../src/index";

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Json = any;

export const PRICE_DECIMALS = 6;
export const MULTIPLIER_DECIMALS = 2;

export function parseFixed(value: string, decimals: number): bigint {
  const negative = value.startsWith("-");
  const digits = negative ? value.slice(1) : value;
  const [whole, fraction = ""] = digits.split(".");
  if (fraction.length > decimals) throw new Error(`${value} has more than ${decimals} decimals`);
  const parsed = BigInt(`${whole}${fraction.padEnd(decimals, "0")}`);
  return negative ? -parsed : parsed;
}

export const price = (v: string) => parseFixed(v, PRICE_DECIMALS);
export const money = (v: string) => parseFixed(v, PRICE_DECIMALS);
export const multiplier = (v: string) => Number(parseFixed(v, MULTIPLIER_DECIMALS));

export function market(vectors: Json, name: string): MarketRisk {
  const spec = vectors.markets[name];
  if (!spec) throw new Error(`missing market ${name}`);
  return {
    maxMultiplier: multiplier(spec.maxLeverage),
    maintenanceFactorBps: spec.maintenanceFactorBps,
  };
}

export function curveSpec(vectors: Json, vector: Json): Json {
  const base = typeof vector.curve === "string" ? vectors.curves[vector.curve] : vector.curve;
  if (!base) throw new Error(`missing curve ${vector.curve}`);
  return { ...base, ...(vector.overrides ?? {}) };
}

export function params(spec: Json): CurveParams {
  const pullback: PullbackConfig | null = spec.pullback
    ? {
        trigger:
          spec.pullback.triggerKind === "bps"
            ? { kind: "bps", value: BigInt(spec.pullback.trigger) }
            : { kind: "absolute", value: price(spec.pullback.trigger) },
        multiplier: multiplier(spec.pullback.multiplier),
      }
    : null;
  return {
    side: spec.side,
    entryPrice: price(spec.entry),
    startMultiplier: multiplier(spec.start),
    stopPrice: price(spec.stop),
    takeProfitPrice: price(spec.takeProfit),
    checkpoints: spec.checkpoints.map((c: Json): Checkpoint => ({
      price: price(c.price),
      multiplier: multiplier(c.multiplier),
    })),
    recoveryBufferBps: spec.recoveryBufferBps,
    bandBps: spec.bandBps,
    safetyMarginBps: spec.safetyMarginBps,
    pullback,
  };
}

export function curveOf(spec: Json) {
  const result = newCurve(params(spec));
  if (!result.ok) throw new Error(`invalid curve: ${result.error.name}`);
  return result.value;
}

export function runSimulation(vectors: Json, vector: Json): SimResult {
  return simulate(
    {
      curve: curveOf(curveSpec(vectors, vector)),
      risk: market(vectors, vector.market),
      collateral: money(vector.collateral),
      feePpm: vector.feePpm,
      minOrderNotional: money(vector.minOrderNotional),
      rule: vector.resize === "marks" ? "marks" : "band",
    },
    vector.path.map(price),
  );
}

export function simulationExact(result: SimResult): Json {
  return {
    equity: result.steps.map((s) => s.equity.toString()),
    size: result.steps.map((s) => s.size.toString()),
    multiplier: result.steps.map((s) => s.multiplier),
    resized: result.steps.map((s) => s.resized),
    fee: result.steps.map((s) => s.fee.toString()),
    flags: result.steps.map((s) => s.flags),
    unprotected: result.steps.map((s) => s.unprotectedEquity.toString()),
    finalEquity: result.finalEquity.toString(),
    resizeCount: result.resizeCount,
    totalFees: result.totalFees.toString(),
    outcome: result.outcome,
  };
}

/** The resize cap (D-051) after each path price, until the stop or take-profit. */
export function resizeCaps(vectors: Json, vector: Json): number[] {
  const curve = curveOf(curveSpec(vectors, vector));
  const risk = market(vectors, vector.market);
  let state = initialState(curve, risk.maxMultiplier);
  const caps: number[] = [];
  for (const value of (vector.path as Json[]).slice(1)) {
    const at = price(value);
    const takeProfit =
      curve.takeProfitPrice !== 0n && favourableReached(curve.side, at, curve.takeProfitPrice);
    if (adverseReached(curve.side, at, curve.stopPrice) || takeProfit) break;
    const evaluation = evaluate(curve, state, at, risk.maxMultiplier);
    state = evaluation.state;
    caps.push(safeMultiplierAt(curve, risk, state, at, evaluation.multiplier));
  }
  return caps;
}

export function runSafety(vectors: Json, vector: Json): Result<void> {
  const parsed = newCurve(params(curveSpec(vectors, vector)));
  if (!parsed.ok) return parsed;
  return validateSafety(parsed.value, market(vectors, vector.market));
}

export function safetyExact(result: Result<void>): Json {
  if (result.ok) return { ok: true };
  const error: CurveError = result.error;
  if (error.name !== "UnsafeZone") return { error: error.name, code: error.code };
  const v = error.violation;
  return {
    error: "UnsafeZone",
    code: 19,
    zoneIndex: v.zoneIndex,
    zoneKind: v.zoneKind.kind,
    multiplier: v.multiplier,
    low: v.low.toString(),
    high: v.high.toString(),
    sizingPrice: v.sizingPrice.toString(),
    adverseBoundary: v.adverseBoundary.toString(),
    liquidationPrice: v.liquidationPrice.toString(),
    requiredBound: v.requiredBound.toString(),
    suggestedMultiplier: v.suggestedMultiplier,
  };
}
