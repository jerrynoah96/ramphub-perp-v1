import { address, type Signature } from "@solana/kit";
import { PolicyStatus, StepAction, type Policy, type RecordedStep } from "@ramphub-perp/sdk";
import { describe, expect, it } from "vitest";

import type { Market } from "@/lib/market";
import { liquidationPriceFor, savingsReport } from "@/lib/report";

const ZERO = address("11111111111111111111111111111111");
/** The brief's fixture world: $1 lots at $100 (price in cents), no fees. */
const FIXTURE: Market = {
  symbol: "FIX",
  name: "Fixture",
  venue: "stub",
  address: ZERO,
  assetId: 0,
  tickSize: 100n,
  baseLotDecimals: 2,
  maxLeverage: 20,
  maintenanceFactorBps: 0,
  takerFeePpm: 0,
  markPriceTicks: 10_000n,
  priceSlot: 0n,
};
const USDC = 1_000_000n;

const policy = {
  side: 0,
  collateralDeposited: 100n * USDC,
  status: PolicyStatus.Closed,
} as unknown as Policy;

function step(
  index: number,
  action: StepAction,
  price: number,
  before: bigint,
  after: bigint,
  equity = 0n,
): RecordedStep {
  return {
    policy: ZERO,
    stepIndex: BigInt(index),
    price: BigInt(price * 100),
    notionalBefore: 0n,
    notionalAfter: 0n,
    baseLotsBefore: before,
    baseLotsAfter: after,
    equity,
    slot: BigInt(index),
    timestamp: 0n,
    tipPaid: 0n,
    multiplierBefore: 0,
    multiplierAfter: 0,
    flags: 0,
    action,
    signature: "1" as Signature,
    blockTime: null,
  };
}

describe("savings report", () => {
  it("scenario A: protected ends with $49.62 where a normal 10x perp is liquidated", () => {
    // 10x long of $100 at $100: 1,000 lots of $1; stepped down to the stop at $90.
    const steps = [
      step(1, StepAction.Open, 100, 0n, 1000n),
      step(2, StepAction.StepDown, 97, 1000n, 700n),
      // The venue had already closed it: the receipt shows no lots either side.
      step(3, StepAction.FloorHit, 90, 0n, 0n),
      step(4, StepAction.Close, 90, 0n, 0n, 49_620_000n),
    ];
    const report = savingsReport(policy, steps, FIXTURE)!;
    expect(report.returnedUsd).toBeCloseTo(49.62, 2);
    expect(report.normalLiquidated).toBe(true);
    expect(report.normalUsd).toBe(0);
    expect(report.differenceUsd).toBeCloseTo(49.62, 2);
    expect(report.startLeverage).toBe(1000);
    expect(report.resizes).toBe(1);
    expect(report.normalLiquidationPrice).toBe(9_000n);
  });

  it("a normal perp that survives keeps its fixed size to the exit", () => {
    const steps = [
      step(1, StepAction.Open, 100, 0n, 1000n),
      step(2, StepAction.Close, 104, 1000n, 0n, 140_000_000n),
    ];
    const report = savingsReport(policy, steps, FIXTURE)!;
    expect(report.normalLiquidated).toBe(false);
    expect(report.normalUsd).toBeCloseTo(140, 6);
    expect(report.differenceUsd).toBeCloseTo(0, 6);
  });

  it("counts fees on every traded lot", () => {
    const withFees = { ...FIXTURE, takerFeePpm: 350 };
    const steps = [
      step(1, StepAction.Open, 100, 0n, 1000n),
      step(2, StepAction.StepDown, 97, 1000n, 700n),
      step(3, StepAction.Close, 97, 700n, 0n, 70_000_000n),
    ];
    const report = savingsReport(policy, steps, withFees)!;
    // (1000 x $1 + 300 x $0.97 + 700 x $0.97) x 3.5 bps
    expect(report.feesUsd).toBeCloseTo((1000 + 300 * 0.97 + 700 * 0.97) * 0.00035, 9);
  });

  it("needs an open and a close", () => {
    expect(savingsReport(policy, [step(1, StepAction.Open, 100, 0n, 1000n)], FIXTURE)).toBeNull();
  });

  it("liquidation prices follow the margin model", () => {
    expect(liquidationPriceFor("long", 10_000n, 1000, FIXTURE)).toBe(9_000n);
    expect(liquidationPriceFor("short", 10_000n, 1000, FIXTURE)).toBe(11_000n);
    // SOL: 25x max, maintenance half the initial margin (2% of notional).
    const sol = { maxLeverage: 25, maintenanceFactorBps: 5000 };
    expect(Number(liquidationPriceFor("long", 10_000n, 1000, sol))).toBeCloseTo(9_184, -1);
  });
});
