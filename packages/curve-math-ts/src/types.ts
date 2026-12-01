/**
 * Shared units and helpers. Mirrors `crates/curve-math/src/types.rs`.
 *
 * Prices and money are `bigint` in a caller-chosen integer unit (Phoenix ticks
 * and quote lots on-chain, micro-USD in the test vectors). Multipliers are
 * hundredths of leverage (`1000` = 10.00x) and rates are basis points.
 */

/** Multiplier scale: `100` = 1.00x. */
export const MULTIPLIER_SCALE = 100;
/** Basis-point scale: `10_000` = 100%. */
export const BPS_SCALE = 10_000;
/** Maximum number of user checkpoints in one curve. */
export const MAX_CHECKPOINTS = 16;
/** Lowest allowed multiplier (1.00x). */
export const MIN_MULTIPLIER = 100;
/** Highest multiplier the math accepts (100.00x). */
export const MAX_MULTIPLIER = 10_000;
/** Prices must be below 2^48 so intermediate products stay bounded. */
export const MAX_PRICE = 1n << 48n;
/** Granularity of suggested multipliers (0.10x). */
export const SUGGESTION_STEP = 10;

export type Side = "long" | "short";

/** At or beyond `level` in the adverse direction. */
export function adverseReached(side: Side, price: bigint, level: bigint): boolean {
  return side === "long" ? price <= level : price >= level;
}

/** At or beyond `level` in the favourable direction. */
export function favourableReached(side: Side, price: bigint, level: bigint): boolean {
  return side === "long" ? price >= level : price <= level;
}

/** Strictly better for the position than `reference`. */
export function strictlyBetter(side: Side, price: bigint, reference: bigint): boolean {
  return side === "long" ? price > reference : price < reference;
}

/** `a` lies strictly on the adverse side of `b`. */
export function strictlyAdverse(side: Side, a: bigint, b: bigint): boolean {
  return side === "long" ? a < b : a > b;
}

/** `ceil(a / b)` for non-negative bigints. */
export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new Error("ceilDiv by non-positive divisor");
  return a === 0n ? 0n : (a + b - 1n) / b;
}

export function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/**
 * Price at which a buffered step-down releases, rounded away from the
 * checkpoint so release is never earlier than the exact threshold.
 */
export function releaseThreshold(side: Side, checkpoint: bigint, bufferBps: number): bigint {
  const scale = BigInt(BPS_SCALE);
  const buffer = BigInt(bufferBps);
  if (side === "long") return ceilDiv(checkpoint * (scale + buffer), scale);
  const keep = scale > buffer ? scale - buffer : 0n;
  return (checkpoint * keep) / scale;
}
