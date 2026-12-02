import { describe, expect, it } from "vitest";

import { shareSvg, shareText, type ShareResult } from "../components/positions/share-card";

const base: ShareResult = {
  side: "Long",
  symbol: "SOL",
  startLeverage: 500,
  protectedUsd: 671.67,
  normalUsd: 486.31,
  normalLiquidated: false,
  depositedUsd: 1000,
  steps: 2,
  closed: true,
};

describe("share card", () => {
  it("leads with the difference to a normal perp when it helped", () => {
    expect(shareText(base)).toMatch(/^\+\$185\.36 more than a normal perp on a long SOL/);
    const svg = shareSvg(base);
    expect(svg).toContain("+$185.36");
    expect(svg).toContain("$486.31");
    expect(svg).toContain("Long SOL · 5x start · Closed");
  });

  it("says so when the normal perp was liquidated", () => {
    expect(shareText({ ...base, normalUsd: 0, normalLiquidated: true })).toContain(
      "kept where a normal perp was liquidated",
    );
    expect(shareSvg({ ...base, normalUsd: 0, normalLiquidated: true })).toContain("liquidated");
  });

  it("shows the plain result when the curve didn't help", () => {
    const behind = { ...base, protectedUsd: 1100, normalUsd: 1150 };
    expect(shareText(behind)).toMatch(/^\+\$100\.00 on a protected trade/);
  });

  it("escapes text and holds no wallet address", () => {
    const svg = shareSvg({ ...base, symbol: "A<B" });
    expect(svg).toContain("A&lt;B");
    expect(svg).not.toMatch(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
  });
});
