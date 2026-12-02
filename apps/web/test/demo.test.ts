import { describe, expect, it } from "vitest";

import { DEMO_SCENARIOS, demoLeverageProfile, playDemo } from "../lib/demo";

const scenario = (id: string) => DEMO_SCENARIOS.find((s) => s.id === id)!;

// The brief's fixture paths under the program's rule, resizing only at the
// owner's marks (D-051): the same numbers as the marks-only scenarios in
// test-vectors/curve-math.json.
describe("landing demo", () => {
  it("falls to the stop like scenario A", () => {
    const frames = playDemo(scenario("fall"));
    expect(frames.map((f) => f.protectedEquity.toFixed(2))).toEqual([
      "100.00",
      "90.00",
      "80.00",
      "70.00",
      "64.95",
      "59.90",
      "56.74",
      "53.59",
      "50.44",
      "48.79",
      "47.15",
    ]);
    expect(frames.at(-1)!.normalEquity).toBe(0);
    expect(frames.at(-1)!.outcome).toBe("stop");
    expect(frames.at(-1)!.protectedLeverage).toBe(3);
  });

  it("rises to the take-profit like scenario B", () => {
    const last = playDemo(scenario("rise")).at(-1)!;
    expect(last.protectedEquity).toBeCloseTo(274.74, 2);
    expect(last.normalEquity).toBeCloseTo(200, 2);
    expect(last.outcome).toBe("takeProfit");
  });

  it("keeps most of the gain with pullback protection like scenario E", () => {
    const frames = playDemo(scenario("pullback"));
    expect(Math.max(...frames.map((f) => f.protectedEquity))).toBeCloseTo(225.09, 2);
    expect(frames.at(-1)!.protectedEquity).toBeCloseTo(134.76, 2);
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
