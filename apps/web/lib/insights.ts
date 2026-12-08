/**
 * Numbers perp traders expect next to a position: where it is liquidated,
 * what the curve does next, what a normal perp would hold now, funding and
 * how long the tip balance lasts. All estimates for display; the program and
 * Phoenix decide.
 */

import {
  evaluate,
  pullbackTriggerPrice,
  releaseThreshold,
  type Curve,
  type CurveParams,
  type CurveState,
} from "@ramphub-perp/curve-math";

import { formatLeverage, formatPercent } from "./format";
import { formatTicks, ticksToUsd, type Market } from "./market";

type Side = "long" | "short";
type Risk = Pick<Market, "maxLeverage" | "maintenanceFactorBps">;

/** Maintenance margin as a fraction of notional (D-010). */
function maintenanceRatio(market: Risk): number {
  return market.maintenanceFactorBps / 10_000 / market.maxLeverage;
}

/**
 * The price at which a position worth `notionalUsd` with `equityUsd` of
 * money behind it loses its maintenance margin, from `priceUsd`. `null` when
 * flat, out of money, or when it cannot be liquidated (a long at 1x or less).
 * Fees and funding still to come are not included.
 */
export function liquidationUsd(
  side: Side,
  notionalUsd: number,
  equityUsd: number,
  priceUsd: number,
  market: Risk,
): number | null {
  if (notionalUsd <= 0 || equityUsd <= 0 || priceUsd <= 0) return null;
  const units = notionalUsd / priceUsd;
  const mmr = maintenanceRatio(market);
  const price =
    side === "long"
      ? (units * priceUsd - equityUsd) / (units * (1 - mmr))
      : (equityUsd + units * priceUsd) / (units * (1 + mmr));
  return price > 0 && Number.isFinite(price) ? price : null;
}

export interface NextMark {
  /** Price in ticks where the leverage changes. */
  price: bigint;
  /** The leverage from there, hundredths. */
  multiplier: number;
}

/**
 * Where the curve next changes the leverage in each direction from `mark`,
 * given the state on record: a level, the recovery buffer or the pullback
 * cap. Found by evaluating the curve at every price where it can change, so
 * it follows the program's rules exactly. Moves past the stop or the
 * take-profit close the trade instead and are left out.
 */
export function nextMarks(
  curve: Curve,
  state: CurveState,
  mark: bigint,
  maxMultiplier: number,
): { adverse: NextMark | null; favourable: NextMark | null } {
  const side = curve.side;
  const other: Side = side === "long" ? "short" : "long";
  const candidates = new Set<bigint>();
  for (const level of [...curve.adverse, ...curve.favourable]) {
    for (const price of [
      level.price,
      releaseThreshold(side, level.price, curve.recoveryBufferBps),
      releaseThreshold(other, level.price, curve.recoveryBufferBps),
    ]) {
      candidates.add(price - 1n);
      candidates.add(price);
      candidates.add(price + 1n);
    }
  }
  if (curve.pullback) {
    const trigger = pullbackTriggerPrice(side, state.peakPrice, curve.pullback.trigger);
    candidates.add(trigger);
    candidates.add(side === "long" ? trigger - 1n : trigger + 1n);
  }
  const current = evaluate(curve, state, mark, maxMultiplier).multiplier;
  const insideTrade = (price: bigint) => {
    if (price <= 0n) return false;
    const pastStop = side === "long" ? price <= curve.stopPrice : price >= curve.stopPrice;
    const pastTarget =
      curve.takeProfitPrice !== 0n &&
      (side === "long" ? price >= curve.takeProfitPrice : price <= curve.takeProfitPrice);
    return !pastStop && !pastTarget;
  };
  const find = (direction: 1n | -1n): NextMark | null => {
    const ahead = [...candidates]
      .filter((p) => (direction > 0n ? p > mark : p < mark) && insideTrade(p))
      .sort((a, b) => (direction > 0n ? (a < b ? -1 : 1) : a > b ? -1 : 1));
    for (const price of ahead) {
      const multiplier = evaluate(curve, state, price, maxMultiplier).multiplier;
      if (multiplier !== current) return { price, multiplier };
    }
    return null;
  };
  const down = find(-1n);
  const up = find(1n);
  return side === "long" ? { adverse: down, favourable: up } : { adverse: up, favourable: down };
}

/** One level of the plan, for the ticket: "If SOL falls to $58.93 (-2.4%) → 3.5x". */
export interface PlanStep {
  tone: "protect" | "boost";
  /** The move that reaches it, e.g. "falls to $58.93". */
  when: string;
  /** The same move from the entry, e.g. "-2.4%". */
  move: string;
  /** The leverage from there, e.g. "3.5x". */
  leverage: string;
}

/** The curve's levels from the entry outwards, protection first, then boosts. */
export function planSteps(
  params: CurveParams,
  market: Pick<Market, "tickSize" | "baseLotDecimals">,
): PlanStep[] {
  const entry = Number(params.entryPrice);
  const long = params.side === "long";
  const adverse = params.checkpoints
    .filter((c) => (long ? c.price < params.entryPrice : c.price > params.entryPrice))
    .sort((a, b) => (long ? Number(b.price - a.price) : Number(a.price - b.price)));
  const favourable = params.checkpoints
    .filter((c) => (long ? c.price > params.entryPrice : c.price < params.entryPrice))
    .sort((a, b) => (long ? Number(a.price - b.price) : Number(b.price - a.price)));
  const row = (c: CurveParams["checkpoints"][number], tone: PlanStep["tone"]): PlanStep => ({
    tone,
    when: `${c.price < params.entryPrice ? "falls" : "rises"} to ${formatTicks(c.price, market)}`,
    move: formatPercent(((Number(c.price) - entry) / entry) * 100, {
      sign: "always",
      decimals: 1,
    }),
    leverage: formatLeverage(c.multiplier),
  });
  return [...adverse.map((c) => row(c, "protect")), ...favourable.map((c) => row(c, "boost"))];
}

/** The tip vault keeps this much as its rent-exempt minimum; tips never dip below it. */
export const TIP_VAULT_RENT_LAMPORTS = 890_880n;

/** How many more paid steps the tip balance covers. */
export function tipStepsLeft(balanceLamports: bigint, tipLamports: bigint): number {
  if (tipLamports <= 0n || balanceLamports <= TIP_VAULT_RENT_LAMPORTS) return 0;
  return Number((balanceLamports - TIP_VAULT_RENT_LAMPORTS) / tipLamports);
}

/**
 * Funding a position of `notionalUsd` pays per day at `ratePct` per hour
 * (Phoenix's hourly rate; positive means longs pay shorts). Positive: the
 * trader pays; negative: the trader is paid.
 */
export function fundingPerDayUsd(side: Side, notionalUsd: number, ratePct: number): number {
  const paid = notionalUsd * (ratePct / 100) * 24;
  return side === "long" ? paid : -paid;
}

/** A normal perp opened like this trade (same entry, money and starting leverage). */
export interface NormalNow {
  equityUsd: number;
  liquidated: boolean;
}

/**
 * What a normal perp opened with the same money, entry and starting leverage
 * would hold at `priceUsd`, after the same opening fee. Liquidated if any
 * price seen since the open (`observedUsd`) crossed its liquidation price.
 */
export function normalPerpNow(input: {
  side: Side;
  depositedUsd: number;
  entryUsd: number;
  startLeverage: number;
  priceUsd: number;
  observedUsd: number[];
  market: Pick<Market, "maxLeverage" | "maintenanceFactorBps" | "takerFeePpm">;
}): NormalNow {
  const notional = (input.depositedUsd * input.startLeverage) / 100;
  const equity = input.depositedUsd - notional * (input.market.takerFeePpm / 1e6);
  const liquidation = liquidationUsd(input.side, notional, equity, input.entryUsd, input.market);
  const crossed = (p: number) =>
    liquidation !== null && (input.side === "long" ? p <= liquidation : p >= liquidation);
  if ([...input.observedUsd, input.priceUsd].some(crossed)) {
    return { equityUsd: 0, liquidated: true };
  }
  const units = notional / input.entryUsd;
  const pnl = units * (input.priceUsd - input.entryUsd) * (input.side === "long" ? 1 : -1);
  return { equityUsd: equity + pnl, liquidated: false };
}

/** A level's price in dollars. */
export function markUsd(mark: NextMark, market: Pick<Market, "tickSize" | "baseLotDecimals">) {
  return ticksToUsd(mark.price, market);
}
