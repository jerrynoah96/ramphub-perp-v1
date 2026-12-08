import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";

import type { Market } from "@/lib/market";
import { deriveTrade, suggestStopUsd, whatIf, type Draft } from "@/lib/trade";

/** Phoenix SOL parameters at $120. */
const SOL: Market = {
  symbol: "SOL",
  name: "Solana",
  venue: "stub",
  address: address("11111111111111111111111111111111"),
  assetId: 0,
  tickSize: 100n,
  baseLotDecimals: 2,
  maxLeverage: 25,
  maintenanceFactorBps: 5000,
  takerFeePpm: 350,
  markPriceTicks: 12_000n,
  priceSlot: 1n,
};

const draft = (overrides: Partial<Draft> = {}): Draft => ({
  symbol: "SOL",
  side: "long",
  amount: "100",
  leverage: 1000,
  stop: "114",
  takeProfit: "",
  style: "balanced",
  custom: null,
  ...overrides,
});

describe("deriveTrade", () => {
  it("Off runs a normal trade: no levels, and the stop keeps what a normal trade keeps", () => {
    const view = deriveTrade(draft({ style: "off" }), SOL);
    expect(view.issues).toEqual([]);
    expect(view.params!.checkpoints).toEqual([]);
    expect(view.params!.pullback).toBeNull();
    expect(view.worstCaseUsd!).toBeCloseTo(view.normalAtStopUsd!, 0);
  });

  it("Off at a leverage the stop can't hold offers the highest safe one", () => {
    const issue = deriveTrade(
      draft({ style: "off", leverage: 2500, stop: "100" }),
      SOL,
    ).issues.find((i) => i.field === "leverage");
    expect(issue).toMatchObject({ field: "leverage", fix: { leverage: expect.any(Number) } });
    const fixed = deriveTrade(
      draft({
        style: "off",
        leverage: (issue as { fix: { leverage: number } }).fix.leverage,
        stop: "100",
      }),
      SOL,
    );
    expect(fixed.issues).toEqual([]);
  });

  it("builds a valid protected trade with a worst case far better than a normal perp", () => {
    const view = deriveTrade(draft(), SOL);
    expect(view.issues).toEqual([]);
    expect(view.positionUsd).toBe(1000);
    expect(view.openFeeUsd).toBeCloseTo(0.35, 5);
    expect(view.worstCaseUsd!).toBeGreaterThan(55);
    expect(view.worstCaseUsd!).toBeLessThan(100);
    // At 10x a normal perp loses about half at -5%; the curve keeps more.
    expect(view.normalAtStopUsd!).toBeLessThan(view.worstCaseUsd!);
  });

  it("explains every missing or wrong input with a fix where possible", () => {
    expect(deriveTrade(draft({ amount: "" }), SOL).issues[0]).toMatchObject({ field: "amount" });
    expect(deriveTrade(draft({ amount: "5" }), SOL).issues[0]).toMatchObject({
      field: "amount",
      message: "Put in at least $10.",
      fix: { label: "Use $10", usd: 10 },
    });
    expect(deriveTrade(draft({ takeProfit: "abc" }), SOL).issues[0]).toMatchObject({
      field: "takeProfit",
      fix: { label: "Remove it", usd: null },
    });
    const noStop = deriveTrade(draft({ stop: "" }), SOL).issues.find((i) => i.field === "stop");
    expect(noStop).toMatchObject({ fix: { label: "Suggest one" } });
    const wrongStop = deriveTrade(draft({ stop: "125" }), SOL).issues.find(
      (i) => i.field === "stop",
    );
    expect(wrongStop?.field === "stop" && wrongStop.message).toBe(
      "For a long, the stop goes below the current price.",
    );
    const tooHigh = deriveTrade(draft({ leverage: 2500, stop: "100" }), SOL).issues.find(
      (i) => i.field === "leverage",
    );
    expect(tooHigh?.field === "leverage" && tooHigh.fix!.leverage).toBeLessThan(2500);
    const farTp = deriveTrade(draft({ stop: "117.6", takeProfit: "180" }), SOL).issues.find(
      (i) => i.field === "takeProfit",
    );
    expect(farTp?.field === "takeProfit" && farTp.fix!.usd).toBeLessThan(180);
  });

  it("offers a leverage that leaves nothing to fix once applied", () => {
    // The fix is the highest leverage whose rebuilt preset passes, not just
    // the start zone of the first build (REVIEW.md H-1).
    for (const side of ["long", "short"] as const) {
      for (const style of ["conservative", "balanced", "aggressive"] as const) {
        for (const stop of side === "long" ? ["100", "108", "114"] : ["140", "132", "126"]) {
          for (const takeProfit of ["", side === "long" ? "150" : "90"]) {
            const first = deriveTrade(
              draft({ side, style, leverage: 2500, stop, takeProfit }),
              SOL,
            );
            const issue = first.issues.find((i) => i.field === "leverage");
            if (issue?.field !== "leverage" || !issue.fix) continue;
            const fixed = deriveTrade(
              draft({ side, style, leverage: issue.fix.leverage, stop, takeProfit }),
              SOL,
            );
            expect(fixed.issues, `${side} ${style} stop ${stop} tp ${takeProfit}`).toEqual([]);
          }
        }
      }
    }
  });

  it("suggests stops that pass with the default preset", () => {
    for (const leverage of [200, 500, 1000, 1500]) {
      for (const side of ["long", "short"] as const) {
        const stop = suggestStopUsd(side, SOL, leverage).toFixed(2);
        const view = deriveTrade(draft({ side, leverage, stop }), SOL);
        expect(view.issues, `${side} ${leverage}`).toEqual([]);
      }
    }
    // At 20x the stop has to sit close; if even that fails, the screen
    // offers a lower leverage instead.
    const stop = suggestStopUsd("long", SOL, 2000).toFixed(2);
    const view = deriveTrade(draft({ leverage: 2000, stop }), SOL);
    const issue = view.issues.find((i) => i.field === "leverage");
    if (issue?.field === "leverage") expect(issue.fix!.leverage).toBeLessThan(2000);
    else expect(view.issues).toEqual([]);
  });

  it("compares protected and normal outcomes at any price", () => {
    const view = deriveTrade(draft({ takeProfit: "132" }), SOL);
    const down = whatIf(view, 11_500n)!;
    expect(down.protected.leverage).toBeLessThan(1000);
    expect(down.protected.equityUsd).toBeGreaterThan(down.normal.equityUsd);
    const up = whatIf(view, 12_600n)!;
    expect(up.protected.leverage).toBeGreaterThan(1000);
    expect(up.protected.equityUsd).toBeGreaterThan(up.normal.equityUsd);
  });
});

describe("limit orders (D-052)", () => {
  it("anchor the curve, the liquidation and the worst case at the limit", () => {
    const market = deriveTrade(draft({ stop: "110" }), SOL);
    const limit = deriveTrade(draft({ stop: "110", orderType: "limit", limit: "118" }), SOL);
    expect(limit.issues).toEqual([]);
    expect(limit.entryUsd).toBeCloseTo(118, 6);
    expect(limit.limit).toBe(limit.entry);
    expect(limit.params?.entryPrice).toBe(limit.entry);
    // Opened closer to its stop, the same trade loses less on the way there
    // and its liquidation sits lower.
    expect(limit.liquidationUsd!).toBeLessThan(market.liquidationUsd!);
    expect(limit.worstCaseUsd!).toBeGreaterThan(market.worstCaseUsd!);
    // The same money buys more of the coin at the lower price.
    expect(limit.positionUnits).toBeGreaterThan(market.positionUnits);
  });

  it("explain a limit the price has already passed, or none at all", () => {
    const above = deriveTrade(draft({ orderType: "limit", limit: "125" }), SOL);
    expect(above.issues[0]).toMatchObject({ field: "limit" });
    expect(above.params).toBeNull();
    const missing = deriveTrade(draft({ orderType: "limit", limit: "" }), SOL);
    expect(missing.issues[0]).toMatchObject({ field: "limit", fix: { label: "Suggest one" } });
    const short = deriveTrade(
      draft({ side: "short", stop: "130", orderType: "limit", limit: "119" }),
      SOL,
    );
    expect(short.issues[0]).toMatchObject({ field: "limit" });
  });
});
