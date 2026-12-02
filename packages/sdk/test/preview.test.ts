import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";

import { PolicyStatus, previewStep, rebalanceDue, type Policy } from "../src/index";

const ZERO = address("11111111111111111111111111111111");
const ticks = (usd: number) => BigInt(Math.round(usd * 100));

/** The brief's fixture curve as a freshly opened stub-market policy: $100
 * collateral at 10x, $1 per lot at $100. Same numbers as the program's
 * `stub_rebalance` tests. */
function fixturePolicy(overrides: Partial<Policy> = {}): Policy {
  return {
    owner: ZERO,
    market: ZERO,
    parentTrader: ZERO,
    childTrader: ZERO,
    policyId: 1n,
    entryPrice: ticks(100),
    stopPrice: ticks(90),
    takeProfitPrice: ticks(110),
    pullbackTriggerValue: 0n,
    peakPrice: ticks(100),
    tipLamports: 5_000n,
    stepCounter: 1n,
    lastResizeSlot: 100n,
    lastUpdateSlot: 100n,
    createdAt: 0n,
    collateralDeposited: 100_000_000n,
    positionBaseLots: 1_000n,
    lastEquity: 100_000_000n,
    lastPrice: ticks(100),
    tickSize: 100n,
    checkpoints: [
      { price: ticks(97), multiplier: 700 },
      { price: ticks(95), multiplier: 500 },
      { price: ticks(92), multiplier: 300 },
      { price: ticks(103), multiplier: 1200 },
      { price: ticks(106), multiplier: 1500 },
    ],
    startMultiplier: 1000,
    effectiveMultiplier: 1000,
    pullbackMultiplier: 0,
    assetId: 0,
    maxMultiplier: 2000,
    recoveryBufferBps: 0,
    bandBps: 0,
    safetyMarginBps: 200,
    maxSlippageBps: 100,
    maintenanceFactorBps: 0,
    version: 1,
    bump: 0,
    authorityBump: 0,
    tipVaultBump: 0,
    status: PolicyStatus.Active,
    side: 0,
    latchedLevel: 0,
    upLevel: 0,
    upMax: 0,
    armed: false,
    pullbackActive: false,
    pullbackEnabled: false,
    pullbackTriggerKind: 0,
    baseLotDecimals: 2,
    ...overrides,
  };
}

const market = (usd: number, priceSlot = 101n) => ({
  markPrice: ticks(usd),
  priceSlot,
  maxMultiplier: 2000,
});

const input = (usd: number, extra = {}) => ({
  market: market(usd),
  slot: 101n,
  maxPriceAgeSlots: 25n,
  ...extra,
});

describe("previewStep", () => {
  it("steps down to 7x at 97 with the same sizing as the program", () => {
    const preview = previewStep(fixturePolicy(), input(97));
    expect(preview.kind).toBe("resize");
    if (preview.kind !== "resize") return;
    expect(preview.evaluation.multiplier).toBe(700);
    // Equity $70 at 7x = $490 notional at $0.97 per lot = 505 lots.
    expect(preview.targetLots).toBe(505n);
    expect(preview.currentLots).toBe(1_000n);
    expect(rebalanceDue(preview)).toBe(true);
  });

  it("closes past the stop or the take-profit while the position is open", () => {
    // The fixture policy: stop 90, take-profit 110, 1000 lots.
    const pastStop = previewStep(fixturePolicy(), input(89));
    expect(pastStop).toEqual({ kind: "pastTrigger", trigger: "stop", currentLots: 1_000n });
    expect(rebalanceDue(pastStop)).toBe(true);
    const pastTp = previewStep(fixturePolicy(), input(111));
    expect(pastTp).toEqual({ kind: "pastTrigger", trigger: "takeProfit", currentLots: 1_000n });
    const sameSlot = previewStep({ ...fixturePolicy(), lastResizeSlot: input(89).slot }, input(89));
    expect(sameSlot.kind).toBe("sameSlotClose");
    expect(rebalanceDue(sameSlot)).toBe(false);
  });

  it("steps up to 12x at 103", () => {
    const preview = previewStep(fixturePolicy(), input(103));
    expect(preview.kind).toBe("resize");
    if (preview.kind === "resize") expect(preview.targetLots).toBe(1_514n);
  });

  it("never resizes between marks, however far leverage drifts (D-051)", () => {
    // 97.01: leverage about 14.3x, but no mark fired.
    for (const usd of [99.5, 98, 97.01]) {
      const preview = previewStep(fixturePolicy(), input(usd));
      expect(preview.kind).toBe("nothing");
      expect(rebalanceDue(preview)).toBe(false);
    }
  });

  it("caps a late resize far from its mark, like the program", () => {
    // Same numbers as `a_late_resize_far_from_its_mark_is_capped_to_stay_safe`:
    // one mark at 97 (7x), no take-profit, stepped down to 505 lots at 97.
    const policy = fixturePolicy({
      checkpoints: [{ price: ticks(97), multiplier: 700 }],
      takeProfitPrice: 0n,
      effectiveMultiplier: 700,
      latchedLevel: 1,
      positionBaseLots: 505n,
      peakPrice: ticks(100),
    });
    const preview = previewStep(policy, input(125, { equity: 211_400_000n }));
    expect(preview.kind).toBe("resize");
    if (preview.kind === "resize") {
      expect(preview.evaluation.multiplier).toBe(1000);
      expect(preview.targetLots).toBe(693n);
    }
  });

  it("opens a waiting limit once the mark reaches its price (D-052)", () => {
    const waiting = fixturePolicy({
      status: PolicyStatus.Pending,
      entryPrice: ticks(98),
      positionBaseLots: 0n,
    });
    expect(previewStep(waiting, input(99))).toEqual({
      kind: "limitWaiting",
      limitPrice: ticks(98),
    });
    const reached = previewStep(waiting, input(98));
    expect(reached).toEqual({ kind: "limitReached", limitPrice: ticks(98) });
    expect(rebalanceDue(reached)).toBe(true);
    expect(rebalanceDue(previewStep(waiting, input(99)))).toBe(false);
    // Gapped through the limit and the stop: it stays waiting.
    expect(previewStep(waiting, input(89)).kind).toBe("limitWaiting");
  });

  it("records a new peak without resizing", () => {
    const preview = previewStep(fixturePolicy(), input(100.5));
    expect(preview.kind).toBe("stateUpdate");
    expect(rebalanceDue(preview)).toBe(true);
  });

  it("waits for the next slot after a resize", () => {
    const preview = previewStep(fixturePolicy({ lastResizeSlot: 101n }), input(97));
    expect(preview.kind).toBe("sameSlot");
    expect(rebalanceDue(preview)).toBe(false);
  });

  it("reports stale prices, closed positions and inactive policies", () => {
    expect(previewStep(fixturePolicy(), { ...input(97), market: market(97, 50n) }).kind).toBe(
      "stale",
    );
    expect(previewStep(fixturePolicy(), input(89, { positionBaseLots: 0n })).kind).toBe("floorHit");
    expect(previewStep(fixturePolicy({ status: PolicyStatus.Closed }), input(97)).kind).toBe(
      "inactive",
    );
  });

  it("uses venue equity when given", () => {
    const preview = previewStep(fixturePolicy(), input(97, { equity: 60_000_000n }));
    expect(preview.kind).toBe("resize");
    if (preview.kind === "resize") expect(preview.targetLots).toBe(432n);
  });
});
