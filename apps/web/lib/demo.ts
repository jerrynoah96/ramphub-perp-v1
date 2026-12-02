/**
 * The landing page's demo: the brief's fixture curve (long, $100 at 10x
 * from $100, stop $90, take-profit $110) played along a few price paths
 * through the same curve math the program runs, next to a normal 10x perp.
 * Frictionless like the fixtures: no fees, no funding, a resize every $1.
 */

import {
  curveMultiplier,
  newCurve,
  simulate,
  type CurveParams,
  type SimStep,
} from "@ramphub-perp/curve-math";

/** The fixtures' price unit: micro-USD. */
const USD = 1_000_000n;
const usd = (dollars: number) => BigInt(Math.round(dollars * 1_000_000));

export const DEMO_PARAMS: CurveParams = {
  side: "long",
  entryPrice: usd(100),
  startMultiplier: 1000,
  stopPrice: usd(90),
  takeProfitPrice: usd(110),
  checkpoints: [
    { price: usd(97), multiplier: 700 },
    { price: usd(95), multiplier: 500 },
    { price: usd(92), multiplier: 300 },
    { price: usd(103), multiplier: 1200 },
    { price: usd(106), multiplier: 1500 },
  ],
  recoveryBufferBps: 0,
  bandBps: 0,
  safetyMarginBps: 200,
  pullback: null,
};

const PULLBACK: CurveParams["pullback"] = {
  trigger: { kind: "absolute", value: usd(1) },
  multiplier: 500,
};

const range = (from: number, to: number) => {
  const out: number[] = [];
  const step = from <= to ? 1 : -1;
  for (let p = from; p !== to + step; p += step) out.push(p);
  return out;
};

export interface DemoScenario {
  id: "fall" | "rise" | "pullback";
  label: string;
  /** One line on what happens. */
  summary: string;
  path: number[];
  pullback: boolean;
}

export const DEMO_SCENARIOS: DemoScenario[] = [
  {
    id: "fall",
    label: "Price falls",
    summary: "SOL slides from $100 to the $90 stop. Leverage steps down on the way.",
    path: range(100, 90),
    pullback: false,
  },
  {
    id: "rise",
    label: "Price rises",
    summary:
      "SOL climbs from $100 to the $110 take-profit. Leverage steps up as you're proven right.",
    path: range(100, 110),
    pullback: false,
  },
  {
    id: "pullback",
    label: "Up and back",
    summary: "SOL runs to $108 and falls back to $100. Pullback protection keeps most of the gain.",
    path: [...range(100, 108), ...range(107, 100)],
    pullback: true,
  },
];

export interface DemoFrame {
  price: number;
  /** Dollars. */
  protectedEquity: number;
  normalEquity: number;
  /** Leverage multiple, e.g. 7 for 7x. */
  protectedLeverage: number;
  normalLeverage: number;
  /** "stop" / "takeProfit" when the trade ended at this price. */
  outcome: SimStep["outcome"];
}

const dollars = (micro: bigint) => Number(micro) / Number(USD);

/** Every price of `scenario` with both accounts' money and leverage. */
export function playDemo(scenario: DemoScenario): DemoFrame[] {
  const built = newCurve({ ...DEMO_PARAMS, pullback: scenario.pullback ? PULLBACK : null });
  if (!built.ok) throw new Error(`demo curve rejected: ${built.error.name}`);
  const result = simulate(
    {
      curve: built.value,
      risk: { maxMultiplier: 2000, maintenanceFactorBps: 0 },
      collateral: usd(100),
      feePpm: 0,
      minOrderNotional: 0n,
      rule: "marks",
    },
    scenario.path.map(usd),
  );
  // A normal 10x long: 10 x $100 bought at $100, never resized.
  const units = 10;
  return result.steps.map((step) => {
    const price = dollars(step.price);
    const normalEquity = Math.max(0, dollars(step.unprotectedEquity));
    const protectedEquity = dollars(step.equity);
    return {
      price,
      protectedEquity,
      normalEquity,
      protectedLeverage: step.multiplier / 100,
      normalLeverage: normalEquity > 0 ? (units * price) / normalEquity : Infinity,
      outcome: step.outcome,
    };
  });
}

/**
 * Leverage at each whole-dollar price from the stop to the take-profit:
 * the curve's zone multiple, and a normal 10x long's (its leverage climbs as
 * price falls toward liquidation at $90).
 */
export function demoLeverageProfile(): { price: number; curve: number; normal: number }[] {
  const built = newCurve(DEMO_PARAMS);
  if (!built.ok) throw new Error(`demo curve rejected: ${built.error.name}`);
  return range(90, 110).map((price) => {
    const equity = 100 + 10 * (price - 100);
    return {
      price,
      curve: curveMultiplier(built.value, usd(price)) / 100,
      normal: equity > 0 ? (10 * price) / equity : Infinity,
    };
  });
}
