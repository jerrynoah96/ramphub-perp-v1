import { describe, expect, it } from "vitest";

import { DEMO_SCENARIOS, demoLeverageProfile, playDemo } from "../lib/demo";

const scenario = (id: string) => DEMO_SCENARIOS.find((s) => s.id === id)!;

// The brief's fixtures: the landing demo must show the same numbers.
describe("landing demo", () => {
  it("falls to the stop like scenario A", () => {
    const frames = playDemo(scenario("fall"));
    expect(frames.map((f) => f.protectedEquity.toFixed(2))).toEqual([
      "100.00",
      "90.00",
      "80.91",
      "72.65",
      "67.41",
      "62.49",
      "59.21",
      "56.06",
      "53.04",
      "51.31",
      "49.62",
    ]);
    expect(frames.at(-1)!.normalEquity).toBe(0);
    expect(frames.at(-1)!.outcome).toBe("stop");
    expect(frames.at(-1)!.protectedLeverage).toBe(3);
  });

  it("rises to the take-profit like scenario B", () => {
    const last = playDemo(scenario("rise")).at(-1)!;
    expect(last.protectedEquity).toBeCloseTo(310.62, 2);
    expect(last.normalEquity).toBeCloseTo(200, 2);
    expect(last.outcome).toBe("takeProfit");
  });

  it("keeps most of the gain with pullback protection like scenario E", () => {
    const frames = playDemo(scenario("pullback"));
    expect(Math.max(...frames.map((f) => f.protectedEquity))).toBeCloseTo(239.74, 2);
    expect(frames.at(-1)!.protectedEquity).toBeCloseTo(146.21, 2);
    expect(frames.at(-1)!.normalEquity).toBeCloseTo(100, 2);
  });
});

describe("landing leverage profile", () => {
  it("steps down below entry while a normal perp's leverage climbs", () => {
    const profile = demoLeverageProfile();
    const at = (price: number) => profile.find((p) => p.price === price)!;
    expect(at(100)).toEqual({ price: 100, curve: 10, normal: 10 });
    expect(at(96).curve).toBe(7);
    expect(at(95).curve).toBe(5);
    expect(at(91).curve).toBe(3);
    expect(at(95).normal).toBe(19);
    expect(at(106).curve).toBe(15);
    expect(at(110).normal).toBeCloseTo(5.5, 5);
  });
});
