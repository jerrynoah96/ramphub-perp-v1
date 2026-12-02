import { validate } from "@ramphub-perp/curve-math";
import { describe, expect, it } from "vitest";

import { MAX_SMOKE_USD, checkSmokeLimits, smokeCurves } from "../src/smoke.js";

describe("smoke test limits", () => {
  it("never puts in more than $20", () => {
    expect(MAX_SMOKE_USD).toBe(20);
    expect(() =>
      checkSmokeLimits({ cluster: "localnet", usd: 20.01, send: true, approvedUsd: null }),
    ).toThrow(/at most \$20/);
    expect(() =>
      checkSmokeLimits({ cluster: "localnet", usd: 0, send: false, approvedUsd: null }),
    ).toThrow();
    expect(() =>
      checkSmokeLimits({ cluster: "localnet", usd: 15, send: true, approvedUsd: null }),
    ).not.toThrow();
  });

  it("sends on mainnet only with an approval of the same amount", () => {
    const base = { cluster: "mainnet-beta", usd: 15 };
    expect(() => checkSmokeLimits({ ...base, send: false, approvedUsd: null })).not.toThrow();
    expect(() => checkSmokeLimits({ ...base, send: true, approvedUsd: null })).toThrow(
      /--approve-usd 15/,
    );
    expect(() => checkSmokeLimits({ ...base, send: true, approvedUsd: 20 })).toThrow();
    expect(() => checkSmokeLimits({ ...base, send: true, approvedUsd: 15 })).not.toThrow();
  });

  it("uses safe low-leverage curves on Phoenix's SOL market", () => {
    // SOL at $120: $0.01 ticks, 25x, 50% maintenance.
    const curves = smokeCurves(12_000n);
    const risk = { maxMultiplier: 2_500, maintenanceFactorBps: 5_000 };
    expect(curves.open.startMultiplier).toBe(200);
    expect(curves.down.startMultiplier).toBe(150);
    expect(curves.up.startMultiplier).toBe(250);
    expect(curves.open.stopPrice).toBe(11_040n);
    for (const params of Object.values(curves)) {
      expect(validate(params, risk).ok).toBe(true);
      expect(Math.max(...params.checkpoints.map((c) => c.multiplier))).toBeLessThanOrEqual(300);
    }
  });
});
