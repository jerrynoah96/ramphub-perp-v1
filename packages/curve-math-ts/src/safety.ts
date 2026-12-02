/**
 * Per-zone curve safety. Mirrors `crates/curve-math/src/safety.rs`; see that
 * file for the full rule. Every comparison is exact integer arithmetic.
 */

import { curveCheckpoints, type Curve } from "./curve";
import type { CurveState } from "./eval";
import { err, ok, type CurveError, type Result, type ZoneKind, type ZoneViolation } from "./errors";
import {
  BPS_SCALE,
  MAX_MULTIPLIER,
  MIN_MULTIPLIER,
  MULTIPLIER_SCALE,
  SUGGESTION_STEP,
  ceilDiv,
  releaseThreshold,
  type Side,
} from "./types";

/** u64::MAX, used for "unbounded above" to match the Rust output. */
export const UNBOUNDED_HIGH = (1n << 64n) - 1n;

export interface MarketRisk {
  /** Market maximum leverage in hundredths (`1500` = 15x). */
  maxMultiplier: number;
  /** Maintenance margin as a share of initial margin in bps (Phoenix risk_factors[0]). */
  maintenanceFactorBps: number;
}

export interface Zone {
  index: number;
  kind: ZoneKind;
  multiplier: number;
  low: bigint;
  high: bigint;
  /** Most favourable price used for sizing, `null` when unbounded. */
  sizingPrice: bigint | null;
  adverseBoundary: bigint;
}

function validateRisk(risk: MarketRisk): CurveError | null {
  if (
    risk.maxMultiplier < MIN_MULTIPLIER ||
    risk.maxMultiplier > MAX_MULTIPLIER ||
    risk.maintenanceFactorBps >= BPS_SCALE ||
    risk.maintenanceFactorBps < 0
  ) {
    return { name: "InvalidMarketRisk", code: 17 };
  }
  return null;
}

function mmr(risk: MarketRisk): [bigint, bigint] {
  const num = BigInt(MULTIPLIER_SCALE) * BigInt(risk.maintenanceFactorBps);
  const den = BigInt(BPS_SCALE) * BigInt(risk.maxMultiplier);
  return [num, den];
}

function driftedLeverage(multiplier: number, bandBps: number): [bigint, bigint] {
  const num = BigInt(multiplier) * BigInt(BPS_SCALE + bandBps);
  const den = BigInt(MULTIPLIER_SCALE) * BigInt(BPS_SCALE);
  return [num, den];
}

/** Zones from most adverse to most favourable. */
export function zones(curve: Curve): Zone[] {
  const { side } = curve;
  const out: Zone[] = [];
  const takeProfit = curve.takeProfitPrice !== 0n ? curve.takeProfitPrice : null;
  const push = (
    kind: ZoneKind,
    multiplier: number,
    near: bigint,
    farEdge: bigint | null,
    sizing: bigint | null,
  ) => {
    const [low, high] = side === "long" ? [near, farEdge ?? UNBOUNDED_HIGH] : [farEdge ?? 0n, near];
    out.push({
      index: out.length,
      kind,
      multiplier,
      low,
      high,
      sizingPrice: sizing,
      adverseBoundary: near,
    });
  };

  const adverse = curve.adverse;
  const favourable = curve.favourable;
  for (let level = adverse.length; level >= 1; level--) {
    const checkpoint = adverse[level - 1]!;
    const nextAdverse = level < adverse.length ? adverse[level]!.price : curve.stopPrice;
    const sizing = releaseThreshold(side, checkpoint.price, curve.recoveryBufferBps);
    push({ kind: "down", level }, checkpoint.multiplier, nextAdverse, checkpoint.price, sizing);
  }

  const startNear = adverse[0]?.price ?? curve.stopPrice;
  const startFar = favourable[0]?.price ?? takeProfit;
  // With no far edge, the position is at least sized where it opens (REVIEW.md H-1).
  // With no checkpoints at all the multiplier never changes, so it is sized
  // only there (D-051).
  const noMarks = adverse.length === 0 && favourable.length === 0;
  const startSizing = noMarks ? curve.entryPrice : (startFar ?? curve.entryPrice);
  push({ kind: "start" }, curve.startMultiplier, startNear, startFar, startSizing);

  for (let level = 1; level <= favourable.length; level++) {
    const checkpoint = favourable[level - 1]!;
    const far = level < favourable.length ? favourable[level]!.price : takeProfit;
    push({ kind: "up", level }, checkpoint.multiplier, checkpoint.price, far, far);
  }
  return out;
}

/** Exact safety predicate for one zone at `multiplier`. */
export function zoneSafe(
  side: Side,
  zone: Zone,
  multiplier: number,
  bandBps: number,
  marginBps: number,
  risk: MarketRisk,
): boolean {
  const [lNum, lDen] = driftedLeverage(multiplier, bandBps);
  const [mmrNum, mmrDen] = mmr(risk);
  const bps = BigInt(BPS_SCALE);
  const margin = BigInt(marginBps);
  const a = zone.adverseBoundary;
  if (side === "long") {
    if (lNum <= lDen) return true;
    const leveragePart = (lNum - lDen) * mmrDen * bps;
    const allowance = (bps - margin) * lNum * (mmrDen - mmrNum);
    if (zone.sizingPrice === null) return leveragePart <= allowance;
    return zone.sizingPrice * leveragePart <= a * allowance;
  }
  const leveragePart = (lNum + lDen) * mmrDen * bps;
  const requirement = (bps + margin) * lNum * (mmrDen + mmrNum);
  if (zone.sizingPrice === null) return leveragePart >= requirement;
  return zone.sizingPrice * leveragePart >= a * requirement;
}

/** Liquidation price at leverage `multiplier * (1 + band)`, rounded toward the position. */
export function liquidationPrice(
  side: Side,
  sizingPrice: bigint,
  multiplier: number,
  bandBps: number,
  risk: MarketRisk,
): bigint {
  const [lNum, lDen] = driftedLeverage(multiplier, bandBps);
  const [mmrNum, mmrDen] = mmr(risk);
  if (side === "long") {
    if (lNum <= lDen) return 0n;
    return ceilDiv(sizingPrice * (lNum - lDen) * mmrDen, lNum * (mmrDen - mmrNum));
  }
  return (sizingPrice * (lNum + lDen) * mmrDen) / (lNum * (mmrDen + mmrNum));
}

/** Worst allowed liquidation price for an adverse boundary. */
export function requiredBound(side: Side, adverseBoundary: bigint, marginBps: number): bigint {
  const bps = BigInt(BPS_SCALE);
  const margin = BigInt(marginBps);
  if (side === "long") return (adverseBoundary * (bps > margin ? bps - margin : 0n)) / bps;
  return ceilDiv(adverseBoundary * (bps + margin), bps);
}

/**
 * Highest multiplier, at most `multiplier`, for a position sized now at
 * `price` in the zone `state` applies, so its liquidation stays past the
 * zone's adverse boundary by the safety margin (D-051). Mirrors
 * `safe_multiplier_at`.
 */
export function safeMultiplierAt(
  curve: Curve,
  risk: MarketRisk,
  state: CurveState,
  price: bigint,
  multiplier: number,
): number {
  const zone = zones(curve).find((z) =>
    state.latchedLevel > 0
      ? z.kind.kind === "down" && z.kind.level === state.latchedLevel
      : state.upLevel > 0
        ? z.kind.kind === "up" && z.kind.level === state.upLevel
        : z.kind.kind === "start",
  );
  if (!zone) return multiplier;
  const atPrice: Zone = { ...zone, sizingPrice: price };
  const { bandBps, safetyMarginBps } = curve;
  if (zoneSafe(curve.side, atPrice, multiplier, bandBps, safetyMarginBps, risk)) return multiplier;
  const suggested = suggestMultiplier(curve.side, atPrice, bandBps, safetyMarginBps, risk);
  return Math.min(Math.max(suggested, MIN_MULTIPLIER), multiplier);
}

/** Highest multiplier in 0.1x steps that keeps `zone` safe, `0` if none. */
export function suggestMultiplier(
  side: Side,
  zone: Zone,
  bandBps: number,
  marginBps: number,
  risk: MarketRisk,
): number {
  const cap = Math.min(risk.maxMultiplier, MAX_MULTIPLIER);
  if (!zoneSafe(side, zone, MIN_MULTIPLIER, bandBps, marginBps, risk)) return 0;
  let lo = 0;
  let hi = Math.floor((cap - MIN_MULTIPLIER) / SUGGESTION_STEP);
  while (lo < hi) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    const candidate = MIN_MULTIPLIER + mid * SUGGESTION_STEP;
    if (zoneSafe(side, zone, candidate, bandBps, marginBps, risk)) lo = mid;
    else hi = mid - 1;
  }
  return MIN_MULTIPLIER + lo * SUGGESTION_STEP;
}

function violation(curve: Curve, zone: Zone, risk: MarketRisk): ZoneViolation {
  const { side } = curve;
  const bounded = zone.sizingPrice !== null;
  return {
    zoneIndex: zone.index,
    zoneKind: zone.kind,
    multiplier: zone.multiplier,
    low: zone.low,
    high: zone.high,
    sizingPrice: zone.sizingPrice ?? 0n,
    adverseBoundary: zone.adverseBoundary,
    liquidationPrice: bounded
      ? liquidationPrice(side, zone.sizingPrice!, zone.multiplier, curve.bandBps, risk)
      : 0n,
    requiredBound: bounded ? requiredBound(side, zone.adverseBoundary, curve.safetyMarginBps) : 0n,
    suggestedMultiplier: suggestMultiplier(side, zone, curve.bandBps, curve.safetyMarginBps, risk),
  };
}

function checkMarketMax(curve: Curve, risk: MarketRisk): CurveError | null {
  const max = risk.maxMultiplier;
  if (curve.startMultiplier > max) {
    return { name: "MultiplierAboveMarketMax", code: 3, role: { kind: "start" }, max };
  }
  for (const [index, checkpoint] of curveCheckpoints(curve).entries()) {
    if (checkpoint.multiplier > max) {
      return {
        name: "MultiplierAboveMarketMax",
        code: 3,
        role: { kind: "checkpoint", index },
        max,
      };
    }
  }
  if (curve.pullback && curve.pullback.multiplier > max) {
    return { name: "MultiplierAboveMarketMax", code: 3, role: { kind: "pullback" }, max };
  }
  return null;
}

/** First problem found, scanning zones from the most adverse. */
export function validateSafety(curve: Curve, risk: MarketRisk): Result<void> {
  const riskError = validateRisk(risk);
  if (riskError) return err(riskError);
  const maxError = checkMarketMax(curve, risk);
  if (maxError) return err(maxError);
  for (const zone of zones(curve)) {
    if (!zoneSafe(curve.side, zone, zone.multiplier, curve.bandBps, curve.safetyMarginBps, risk)) {
      return err({ name: "UnsafeZone", code: 19, violation: violation(curve, zone, risk) });
    }
  }
  return ok(undefined);
}

/** Every unsafe zone (for UI hints). */
export function collectViolations(curve: Curve, risk: MarketRisk): Result<ZoneViolation[]> {
  const riskError = validateRisk(risk);
  if (riskError) return err(riskError);
  const out: ZoneViolation[] = [];
  for (const zone of zones(curve)) {
    if (!zoneSafe(curve.side, zone, zone.multiplier, curve.bandBps, curve.safetyMarginBps, risk)) {
      out.push(violation(curve, zone, risk));
    }
  }
  return ok(out);
}
