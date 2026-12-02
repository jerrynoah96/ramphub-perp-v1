import { validate } from "@ramphub-perp/curve-math";
import { describe, expect, it } from "vitest";

import {
  INTENT_EXAMPLES,
  intentParams,
  parseIntent,
  understoodAnything,
  type IntentContext,
} from "@/lib/intent";

const long: IntentContext = {
  symbol: "SOL",
  side: "long",
  entryUsd: 100,
  stopUsd: 90,
  takeProfitUsd: null,
  leverage: 5,
  maxLeverage: 25,
};
const short: IntentContext = { ...long, side: "short", stopUsd: 110 };

const levels = (text: string, ctx = long) =>
  parseIntent(text, ctx).levels.map((l) => [Number(l.priceUsd.toFixed(4)), l.leverage]);

describe("parseIntent", () => {
  it("reads a single step down, either way round", () => {
    expect(levels("Drop to 2x if it falls 5%")).toEqual([[95, 2]]);
    expect(levels("If it falls 5%, drop to 2x")).toEqual([[95, 2]]);
    expect(levels("when SOL is down 5% use 2x")).toEqual([[95, 2]]);
    expect(levels("after a 5% drop go to 2x")).toEqual([[95, 2]]);
  });

  it("reads signed moves", () => {
    expect(levels("halve at -3%")).toEqual([[97, 2.5]]);
    expect(levels("go to 3x at -4% and 8x at +6%")).toEqual([
      [96, 3],
      [106, 8],
    ]);
  });

  it("never takes a misread move as the starting leverage", () => {
    const intent = parseIntent("go 7x at around 5%", long);
    expect(intent.leverage).toBeNull();
    expect(intent.unread).toEqual(["go 7x at around 5%"]);
  });

  it("reads a dollar price", () => {
    expect(levels("below $95 go to 2x")).toEqual([[95, 2]]);
    expect(levels("if it rises to $110 use 8x")).toEqual([[110, 8]]);
  });

  it("repeats a step every N% down until the stop", () => {
    expect(levels("Halve my leverage every 3% it falls")).toEqual([
      [97, 2.5],
      [94, 1.3],
    ]);
    expect(levels("every 2% down, 1x less")).toEqual([
      [98, 4],
      [96, 3],
      [94, 2],
      [92, 1],
    ]);
  });

  it("repeats a step every N% up until a cap given in its own clause", () => {
    expect(levels("Add 1x every 4% up, max 10x")).toEqual([
      [104, 6],
      [108, 7],
      [112, 8],
      [116, 9],
      [120, 10],
    ]);
  });

  it("builds relative steps on the step before", () => {
    expect(levels("if it falls 3% halve it, if it falls 6% halve it again")).toEqual([
      [97, 2.5],
      [94, 1.3],
    ]);
    expect(levels("cut leverage by 40% if it drops 5%")).toEqual([[95, 3]]);
    expect(levels("if SOL is up 10% add 2x")).toEqual([[110, 7]]);
  });

  it("reads 'against me' and 'my way' relative to a short", () => {
    expect(levels("if it moves against me 4% go to 2x", short)).toEqual([[104, 2]]);
    expect(levels("drop to 2x if price rises 4%", short)).toEqual([[104, 2]]);
    expect(levels("if it goes my way 5% go to 8x", short)).toEqual([[95, 8]]);
  });

  it("reads a pullback and needs a boost for it", () => {
    const intent = parseIntent(
      "Add 1x every 5% up. If it gives back 2% from the top, go back to my starting leverage",
      long,
    );
    expect(intent.pullback).toEqual({ bps: 200, leverage: 5 });
    const alone = parseIntent("If it pulls back 2% from the high, 3x", long);
    expect(alone.pullback).toBeNull();
    expect(alone.notes.join(" ")).toMatch(/boost step/);
  });

  it("sets the stop, take-profit and starting leverage", () => {
    expect(parseIntent("stop at 8% down", long).stopUsd).toBeCloseTo(92);
    expect(parseIntent("close if it falls 8%", long).stopUsd).toBeCloseTo(92);
    expect(parseIntent("take profit at $120", long).takeProfitUsd).toBe(120);
    expect(parseIntent("take profit at 20%", long).takeProfitUsd).toBeCloseTo(120);
    expect(parseIntent("start at 10x", long).leverage).toBe(10);
  });

  it("checks new steps against a stop set in the same text", () => {
    expect(levels("stop at 6% down, drop to 2x if it falls 8%")).toEqual([]);
    expect(levels("stop at 12% down, drop to 2x if it falls 8%")).toEqual([[92, 2]]);
  });

  it("explains what it left out or changed", () => {
    const past = parseIntent("drop to 2x if it falls 15%", long);
    expect(past.levels).toEqual([]);
    expect(past.notes[0]).toMatch(/past your stop/);
    const high = parseIntent("if it rises 10% go to 50x", long);
    expect(high.levels).toEqual([{ priceUsd: 110.00000000000001, leverage: 25 }]);
    expect(high.notes[0]).toMatch(/maximum, 25x/);
  });

  it("hands back what it can't read", () => {
    const intent = parseIntent("make me rich, drop to 2x if it falls 5%", long);
    expect(intent.unread).toEqual(["make me rich"]);
    expect(intent.levels).toHaveLength(1);
    expect(understoodAnything(parseIntent("make me rich", long))).toBe(false);
  });

  it("keeps a trade flat when asked", () => {
    const intent = parseIntent("keep it the same", long);
    expect(intent.flat).toBe(true);
    expect(understoodAnything(intent)).toBe(true);
  });

  it("understands every example it offers", () => {
    for (const example of INTENT_EXAMPLES) {
      const intent = parseIntent(`Add 1x every 5% up. ${example}`, long);
      expect(intent.unread, example).toEqual([]);
      expect(understoodAnything(intent), example).toBe(true);
    }
  });
});

describe("intentParams", () => {
  const toTicks = (usd: number) => BigInt(Math.round(usd * 1000));
  const risk = { maxMultiplier: 2500, maintenanceFactorBps: 5000 };

  it("turns the intent into a curve that passes the program's checks", () => {
    const intent = parseIntent(
      "drop to 2x if it falls 5%. add 1x every 4% up, max 8x. if it gives back 2% from the top go back to my starting leverage",
      long,
    );
    const params = intentParams(intent, long, toTicks);
    expect(params.entryPrice).toBe(100_000n);
    expect(params.stopPrice).toBe(90_000n);
    expect(params.startMultiplier).toBe(500);
    expect(params.checkpoints).toContainEqual({ price: 95_000n, multiplier: 200 });
    expect(params.checkpoints).toContainEqual({ price: 112_000n, multiplier: 800 });
    expect(params.pullback).toEqual({ trigger: { kind: "bps", value: 200n }, multiplier: 500 });
    expect(validate(params, risk).ok).toBe(true);
  });

  it("uses the new starting leverage and stop", () => {
    const intent = parseIntent("start at 3x, stop at 5% down", long);
    const params = intentParams(intent, long, toTicks);
    expect(params.startMultiplier).toBe(300);
    expect(params.stopPrice).toBe(95_000n);
    expect(params.checkpoints).toEqual([]);
  });
});
