/**
 * Edits the curve editor makes, as pure functions on curve parameters. A
 * zone is addressed by its key: "start", "down-<level>" or "up-<level>",
 * levels counted from the entry outwards (as curve-math numbers them).
 */

import {
  MAX_CHECKPOINTS,
  MIN_MULTIPLIER,
  newCurve,
  type Checkpoint,
  type CurveParams,
} from "@ramphub-perp/curve-math";

import { snapMultiplier } from "./presets";

export type ZoneKey = "start" | `down-${number}` | `up-${number}`;

const isUp = (params: CurveParams, price: bigint) =>
  (params.side === "long") === price > params.entryPrice;

/** Checkpoints of one side, closest to the entry first, with their indexes. */
export function sideLevels(
  params: CurveParams,
  up: boolean,
): { index: number; checkpoint: Checkpoint }[] {
  const levels = params.checkpoints
    .map((checkpoint, index) => ({ index, checkpoint }))
    .filter(({ checkpoint }) => isUp(params, checkpoint.price) === up);
  const distance = (c: Checkpoint) =>
    c.price > params.entryPrice ? c.price - params.entryPrice : params.entryPrice - c.price;
  return levels.sort((a, b) => (distance(a.checkpoint) < distance(b.checkpoint) ? -1 : 1));
}

/** The checkpoint index whose zone `key` names (`null` for the start zone). */
export function zoneIndex(params: CurveParams, key: ZoneKey): number | null {
  if (key === "start") return null;
  const [kind, level] = key.split("-") as ["down" | "up", string];
  return sideLevels(params, kind === "up")[Number(level) - 1]?.index ?? null;
}

export function zoneMultiplier(params: CurveParams, key: ZoneKey): number {
  const index = zoneIndex(params, key);
  return index === null ? params.startMultiplier : (params.checkpoints[index]?.multiplier ?? 0);
}

export function setZoneMultiplier(
  params: CurveParams,
  key: ZoneKey,
  multiplier: number,
  max: number,
): CurveParams {
  const value = snapMultiplier(multiplier, max);
  const index = zoneIndex(params, key);
  if (index === null) return { ...params, startMultiplier: value };
  return {
    ...params,
    checkpoints: params.checkpoints.map((c, i) => (i === index ? { ...c, multiplier: value } : c)),
  };
}

/**
 * Move checkpoint `index` to `price`, kept strictly between the entry and
 * the stop (or take-profit) on its own side and off every other level.
 */
export function moveCheckpoint(params: CurveParams, index: number, price: bigint): CurveParams {
  const current = params.checkpoints[index];
  if (!current) return params;
  const up = isUp(params, current.price);
  const entry = params.entryPrice;
  const outer = up ? params.takeProfitPrice : params.stopPrice;
  const towardsHigher = (params.side === "long") === up;
  let lo = towardsHigher ? entry + 1n : outer !== 0n ? outer + 1n : 1n;
  let hi = towardsHigher ? (outer !== 0n ? outer - 1n : entry * 4n) : entry - 1n;
  if (lo > hi) [lo, hi] = [hi, lo];
  let next = price < lo ? lo : price > hi ? hi : price;
  const taken = new Set(params.checkpoints.filter((_, i) => i !== index).map((c) => c.price));
  while (taken.has(next)) next += next < hi ? 1n : -1n;
  return {
    ...params,
    checkpoints: params.checkpoints.map((c, i) => (i === index ? { ...c, price: next } : c)),
  };
}

export function removeCheckpoint(params: CurveParams, index: number): CurveParams {
  const checkpoints = params.checkpoints.filter((_, i) => i !== index);
  const anyUp = checkpoints.some((c) => isUp(params, c.price));
  return { ...params, checkpoints, pullback: anyUp ? params.pullback : null };
}

/**
 * Add a level in the widest gap on one side: protection between the entry
 * and the stop, boost between the entry and the take-profit (or beyond the
 * last boost level when there is none). Its leverage sits between its
 * neighbours'.
 */
export function addCheckpoint(params: CurveParams, up: boolean, max: number): CurveParams {
  if (params.checkpoints.length >= MAX_CHECKPOINTS) return params;
  const levels = sideLevels(params, up).map((l) => l.checkpoint);
  const entry = params.entryPrice;
  const distance = entry > params.stopPrice ? entry - params.stopPrice : params.stopPrice - entry;
  const outward = (params.side === "long") === up ? 1n : -1n;
  const outer = up
    ? params.takeProfitPrice !== 0n
      ? params.takeProfitPrice
      : (levels.at(-1)?.price ?? entry) + outward * (distance / 2n || 1n)
    : params.stopPrice;
  // Boundaries from entry outwards, with the leverage on each side of a gap.
  const points = [
    { price: entry, multiplier: params.startMultiplier },
    ...levels,
    { price: outer, multiplier: levels.at(-1)?.multiplier ?? params.startMultiplier },
  ];
  let best = 0;
  let width = -1n;
  for (let i = 0; i + 1 < points.length; i++) {
    const gap = points[i + 1]!.price - points[i]!.price;
    const abs = gap < 0n ? -gap : gap;
    if (abs > width) {
      width = abs;
      best = i;
    }
  }
  const a = points[best]!;
  const b = points[best + 1]!;
  const price = (a.price + b.price) / 2n;
  if (price === a.price || price === b.price) return params;
  const inner = a.multiplier;
  const outerMultiplier =
    best + 1 < points.length - 1 ? b.multiplier : up ? inner * 1.2 : inner * 0.7;
  const multiplier = snapMultiplier(Math.max(MIN_MULTIPLIER, (inner + outerMultiplier) / 2), max);
  return { ...params, checkpoints: [...params.checkpoints, { price, multiplier }] };
}

/** Whether `params` forms a curve at all (structure, not safety). */
export function structurallyValid(params: CurveParams): boolean {
  return newCurve(params).ok;
}
