import { PolicyStatus, previewStep, type MarketView, type Policy } from "@ramphub-perp/sdk";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_PLANNER_OPTIONS,
  TIP_VAULT_RENT_MINIMUM,
  expectedTip,
  planTick,
  type PlanInput,
  type PolicyEntry,
} from "../src/planner.js";
import { fakeAddress, fixturePolicy, ticks, view } from "./fixtures.js";

const MARKET = fakeAddress(1000);
const SLOT = 101n;
const FUNDED = TIP_VAULT_RENT_MINIMUM + 1_000_000n;

function entry(n: number, overrides: Partial<Policy> = {}): PolicyEntry {
  return { address: fakeAddress(n), policy: fixturePolicy({ market: MARKET, ...overrides }) };
}

function plan(entries: PolicyEntry[], price: number, overrides: Partial<PlanInput> = {}) {
  return planTick({
    policies: entries,
    views: new Map([[MARKET, view(price)]]),
    tipVaultBalances: new Map(entries.map((e) => [e.address, FUNDED])),
    slot: SLOT,
    maxPriceAgeSlots: 25n,
    ...overrides,
  });
}

/** Pullback as in fixture E: $1 below the peak caps leverage at 5x. */
const PULLBACK: Partial<Policy> = {
  pullbackEnabled: true,
  pullbackMultiplier: 500,
  pullbackTriggerKind: 1,
  pullbackTriggerValue: ticks(1),
};

const kindAt = (policy: Policy, market: MarketView) =>
  previewStep(policy, { market, slot: SLOT, maxPriceAgeSlots: 25n }).kind;

describe("expectedTip", () => {
  it("pays the configured tip when the vault holds it above rent", () => {
    expect(expectedTip(fixturePolicy(), FUNDED)).toBe(5_000n);
  });

  it("caps the tip at what the vault holds above rent", () => {
    expect(expectedTip(fixturePolicy(), TIP_VAULT_RENT_MINIMUM + 1_234n)).toBe(1_234n);
    expect(expectedTip(fixturePolicy(), TIP_VAULT_RENT_MINIMUM - 1n)).toBe(0n);
  });

  it("assumes the configured tip when the vault balance is unknown", () => {
    expect(expectedTip(fixturePolicy(), undefined)).toBe(5_000n);
  });
});

describe("planTick", () => {
  it("leaves policies alone while the price is unchanged", () => {
    const { due, skipped } = plan([entry(1)], 100);
    expect(due).toEqual([]);
    expect(skipped).toEqual([{ address: fakeAddress(1), reason: "nothing" }]);
  });

  it("schedules a step down with its tip", () => {
    const { due } = plan([entry(1)], 97);
    expect(due).toHaveLength(1);
    expect(due[0]!.preview.kind).toBe("resize");
    expect(due[0]!.expectedTip).toBe(5_000n);
  });

  it("closes past the stop first, whatever the tip", () => {
    const { due } = plan([entry(1), entry(2)], 89, {
      tipVaultBalances: new Map([[fakeAddress(1), TIP_VAULT_RENT_MINIMUM + 10n]]),
    });
    expect(due.map((c) => c.preview.kind)).toEqual(["pastTrigger", "pastTrigger"]);
    expect(due.find((c) => c.address === fakeAddress(1))!.expectedTip).toBe(10n);
  });

  it("skips resizes whose tip is below the minimum", () => {
    const { due, skipped } = plan([entry(1)], 97, {
      tipVaultBalances: new Map([[fakeAddress(1), TIP_VAULT_RENT_MINIMUM + 4_999n]]),
    });
    expect(due).toEqual([]);
    expect(skipped).toEqual([{ address: fakeAddress(1), reason: "tip 4999 below minimum" }]);

    const generous = plan([entry(1)], 97, {
      tipVaultBalances: new Map([[fakeAddress(1), TIP_VAULT_RENT_MINIMUM + 4_999n]]),
      options: { ...DEFAULT_PLANNER_OPTIONS, minTipLamports: 0n },
    });
    expect(generous.due.map((c) => c.expectedTip)).toEqual([4_999n]);
  });

  it("opens a waiting limit at its price, paid like a resize", () => {
    const waiting = entry(7, {
      status: PolicyStatus.Pending,
      entryPrice: ticks(101),
      positionBaseLots: 0n,
    });
    const { due, skipped } = plan([waiting], 101);
    expect(due.map((c) => [c.address, c.preview.kind])).toEqual([
      [waiting.address, "limitReached"],
    ]);
    expect(due[0]!.expectedTip).toBe(5_000n);
    expect(skipped).toEqual([]);
    expect(plan([waiting], 102).due).toEqual([]);
  });

  it("runs floor hits first, then step downs, step ups and state updates", () => {
    // 4: a pullback policy at a new peak inside the band (state only).
    const peak = entry(4, PULLBACK);
    // Every policy sees one market, so each is set up to behave differently
    // at $101: 1 has been closed by its native floor (venue flat), 2 had
    // stepped up and the price is back below that mark (step down), 3 had
    // stepped down at 97 and the price is back above that mark (step up).
    // Only marks resize (D-051).
    const floor = entry(1);
    const down = entry(2, {
      effectiveMultiplier: 1200,
      upLevel: 1,
      upMax: 1,
      positionBaseLots: 1_600n,
      lastPrice: ticks(101),
    });
    const up = entry(3, {
      effectiveMultiplier: 700,
      latchedLevel: 1,
      positionBaseLots: 700n,
      lastEquity: 100_000_000n,
      lastPrice: ticks(101),
    });
    expect(kindAt(peak.policy, view(101))).toBe("stateUpdate");

    const { due } = plan([peak, up, down, floor], 101, {
      positions: new Map([[floor.address, 0n]]),
    });
    expect(due.map((c) => [c.address, c.preview.kind])).toEqual([
      [floor.address, "floorHit"],
      [down.address, "resize"],
      [up.address, "resize"],
      [peak.address, "stateUpdate"],
    ]);
    expect(due.map((c) => c.priority)).toEqual([0, 1, 2, 3]);
    // Floor hits and state updates pay no tip.
    expect(due[0]!.expectedTip).toBe(0n);
    expect(due[3]!.expectedTip).toBe(0n);
  });

  it("records state-only updates according to the mode", () => {
    const withPullback = entry(1, PULLBACK);
    const without = entry(2);
    expect(kindAt(withPullback.policy, view(101))).toBe("stateUpdate");
    expect(kindAt(without.policy, view(101))).toBe("stateUpdate");

    const mode = (stateUpdates: "all" | "pullback" | "none") =>
      plan([withPullback, without], 101, {
        options: { ...DEFAULT_PLANNER_OPTIONS, stateUpdates },
      }).due.map((c) => c.address);
    expect(mode("all")).toEqual([withPullback.address, without.address]);
    expect(mode("pullback")).toEqual([withPullback.address]);
    expect(mode("none")).toEqual([]);
  });

  it("can leave native floor fills unrecorded", () => {
    const floor = entry(1);
    const { due, skipped } = plan([floor], 89, {
      positions: new Map([[floor.address, 0n]]),
      options: { ...DEFAULT_PLANNER_OPTIONS, recordFloorHits: false },
    });
    expect(due).toEqual([]);
    expect(skipped[0]!.reason).toBe("floor hit recording disabled");
  });

  it("skips stale prices and markets without a price", () => {
    const stale = plan([entry(1)], 97, {
      views: new Map([[MARKET, view(97, SLOT - 26n)]]),
    });
    expect(stale.skipped).toEqual([{ address: fakeAddress(1), reason: "stale" }]);
    const missing = plan([entry(1)], 97, { views: new Map() });
    expect(missing.skipped).toEqual([{ address: fakeAddress(1), reason: "no market price" }]);
  });

  it("waits a slot after a resize in the same slot", () => {
    const { due, skipped } = plan([entry(1, { lastResizeSlot: SLOT })], 97);
    expect(due).toEqual([]);
    expect(skipped[0]!.reason).toBe("sameSlot");
  });

  it("keeps the most urgent policies when there are more than fit in a pass", () => {
    const entries = [1, 2, 3, 4].map((n) => entry(n));
    const floor = entry(5);
    const { due } = plan([...entries, floor], 97, {
      positions: new Map([[floor.address, 0n]]),
      options: { ...DEFAULT_PLANNER_OPTIONS, maxPerTick: 2 },
    });
    expect(due).toHaveLength(2);
    expect(due[0]!.address).toBe(floor.address);
  });
});
