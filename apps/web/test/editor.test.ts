import { newCurve, type CurveParams, type MarketRisk } from "@ramphub-perp/curve-math";
import { describe, expect, it } from "vitest";

import {
  addCheckpoint,
  moveCheckpoint,
  removeCheckpoint,
  setZoneMultiplier,
  sideLevels,
  zoneIndex,
  zoneMultiplier,
} from "@/lib/editor";
import { buildPreset } from "@/lib/presets";

const SOL: MarketRisk = { maxMultiplier: 2500, maintenanceFactorBps: 5000 };
const ticks = (usd: number) => BigInt(Math.round(usd * 100));
const base = buildPreset("balanced", {
  side: "long",
  entry: ticks(100),
  stop: ticks(95),
  takeProfit: ticks(110),
  startMultiplier: 1000,
  risk: SOL,
}).params;

describe("curve editor edits", () => {
  it("addresses zones by level from the entry outwards", () => {
    const downs = sideLevels(base, false);
    expect(zoneIndex(base, "down-1")).toBe(downs[0]!.index);
    expect(zoneIndex(base, "start")).toBeNull();
    expect(zoneMultiplier(base, "start")).toBe(1000);
    const up = setZoneMultiplier(base, "up-1", 1234, 2500);
    expect(zoneMultiplier(up, "up-1")).toBe(1230);
    expect(setZoneMultiplier(base, "start", 9000, 2500).startMultiplier).toBe(2500);
  });

  it("keeps a moved level between entry and stop and off other levels", () => {
    const index = sideLevels(base, false)[0]!.index;
    expect(moveCheckpoint(base, index, ticks(80)).checkpoints[index]!.price).toBe(ticks(95) + 1n);
    expect(moveCheckpoint(base, index, ticks(120)).checkpoints[index]!.price).toBe(ticks(100) - 1n);
    const other = sideLevels(base, false)[1]!.checkpoint.price;
    const moved = moveCheckpoint(base, index, other).checkpoints[index]!.price;
    expect(moved).not.toBe(other);
    expect(newCurve(moveCheckpoint(base, index, ticks(96))).ok).toBe(true);
  });

  it("adds levels in the widest gap and removes them", () => {
    const more = addCheckpoint(base, false, 2500);
    expect(more.checkpoints.length).toBe(base.checkpoints.length + 1);
    expect(newCurve(more).ok).toBe(true);
    const added = more.checkpoints.at(-1)!;
    expect(added.price).toBeLessThan(ticks(100));
    expect(added.multiplier).toBeLessThanOrEqual(1000);
    const boost = addCheckpoint(base, true, 2500);
    expect(newCurve(boost).ok).toBe(true);
    expect(boost.checkpoints.at(-1)!.price).toBeGreaterThan(ticks(100));
    const fewer = removeCheckpoint(more, more.checkpoints.length - 1);
    expect(fewer.checkpoints).toEqual(base.checkpoints);
  });

  it("turns pullback off when the last boost level goes", () => {
    let params: CurveParams = {
      ...base,
      pullback: { trigger: { kind: "bps", value: 100n }, multiplier: 800 },
    };
    for (const { index } of sideLevels(params, true).reverse())
      params = removeCheckpoint(params, index);
    expect(params.pullback).toBeNull();
  });
});
