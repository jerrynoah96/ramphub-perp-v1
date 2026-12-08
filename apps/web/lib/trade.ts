/**
 * Everything the new-trade screen derives from the trader's choices: the
 * curve (a preset or their own), whether it passes the program's checks,
 * position size, fees and the worst case if the stop is hit.
 */

import {
  newCurve,
  validate,
  type Curve,
  type CurveError,
  type CurveParams,
  type Side,
} from "@ramphub-perp/curve-math";

import {
  lotNotional,
  marketRisk,
  quoteToUsd,
  ticksToUsd,
  usdToQuote,
  usdToTicks,
  type Market,
} from "./market";
import { liquidationUsd } from "./insights";
import {
  buildPreset,
  maxSafeStart,
  plainParams,
  type Preset,
  type ProtectionStyle,
} from "./presets";
import { normalPerp, opening, pathBetween, project, type ProjectionInput } from "./projection";

export interface Draft {
  symbol: string;
  side: Side;
  /** Collateral in dollars, as typed. */
  amount: string;
  /** Hundredths of leverage. */
  leverage: number;
  stop: string;
  takeProfit: string;
  style: ProtectionStyle | "custom";
  /** The trader's own curve once they customise. */
  custom: CurveParams | null;
  /** `limit`: wait for `limit` (D-052); the curve is anchored there. */
  orderType?: "market" | "limit";
  /** The limit price as typed, for a limit order. */
  limit?: string;
}

export const MIN_COLLATERAL_USD = 10;

/** A first stop: about 40% of the margin away, never more than 10%. */
export function defaultStopUsd(side: Side, priceUsd: number, leverage: number): number {
  const distance = Math.min(0.1, 0.4 / (leverage / 100));
  return side === "long" ? priceUsd * (1 - distance) : priceUsd * (1 + distance);
}

/**
 * The widest stop, from `defaultStopUsd` inwards, with which the Balanced
 * preset passes at this leverage; `defaultStopUsd` when none does (the
 * leverage itself then needs to come down, which the screen offers).
 */
export function suggestStopUsd(side: Side, market: Market, leverage: number): number {
  const priceUsd = ticksToUsd(market.markPriceTicks, market);
  const widest = Math.min(0.1, 0.4 / (leverage / 100));
  for (const share of [1, 0.8, 0.6, 0.45, 0.35, 0.25]) {
    const distance = widest * share;
    const usd = side === "long" ? priceUsd * (1 - distance) : priceUsd * (1 + distance);
    const preset = buildPreset("balanced", {
      side,
      entry: market.markPriceTicks,
      stop: usdToTicks(usd, market),
      takeProfit: 0n,
      startMultiplier: leverage,
      risk: marketRisk(market),
    });
    if (preset.safeStartMultiplier === null && validate(preset.params, marketRisk(market)).ok) {
      return usd;
    }
  }
  return defaultStopUsd(side, priceUsd, leverage);
}

export function parseUsd(text: string): number | null {
  const cleaned = text.replace(/[$,\s]/g, "");
  if (cleaned === "") return null;
  const value = Number(cleaned);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export type DraftIssue =
  | { field: "amount"; message: string; fix?: { label: string; usd: number } }
  | { field: "limit"; message: string; fix?: { label: string; usd: number } }
  | { field: "stop"; message: string; fix?: { label: string; usd: number } }
  | { field: "takeProfit"; message: string; fix?: { label: string; usd: number | null } }
  | { field: "leverage"; message: string; fix?: { label: string; leverage: number } }
  | { field: "curve"; error: CurveError };

export interface TradeView {
  /** Where the trade opens: the mark, or the limit for a limit order. */
  entry: bigint;
  entryUsd: number;
  /** The limit price in ticks, for a limit order that is valid. */
  limit: bigint | null;
  collateral: bigint;
  params: CurveParams | null;
  curve: Curve | null;
  preset: Preset | null;
  issues: DraftIssue[];
  /** Notional at the start, in dollars. */
  positionUsd: number;
  /** The same in the market's asset. */
  positionUnits: number;
  openFeeUsd: number;
  /** Where the opening position would be liquidated (the stop comes first). */
  liquidationUsd: number | null;
  /** What the trader would get back if price went straight to the stop. */
  worstCaseUsd: number | null;
  /** A normal perp with the same opening at the stop: 0 when liquidated first. */
  normalAtStopUsd: number | null;
  input: ProjectionInput | null;
}

function curveIssues(params: CurveParams, market: Market): DraftIssue[] {
  const result = validate(params, marketRisk(market));
  return result.ok ? [] : [{ field: "curve", error: result.error }];
}

/** A limit a little better than the price now: 1% below for a long, above for a short. */
export function suggestLimitUsd(side: Side, market: Market): number {
  const priceUsd = ticksToUsd(market.markPriceTicks, market);
  return side === "long" ? priceUsd * 0.99 : priceUsd * 1.01;
}

export function deriveTrade(draft: Draft, market: Market): TradeView {
  const risk = marketRisk(market);
  const markUsd = ticksToUsd(market.markPriceTicks, market);
  // A limit order opens at its price, so everything is measured from there.
  const limitIssues: DraftIssue[] = [];
  let limit: bigint | null = null;
  if (draft.orderType === "limit" && market.markPriceTicks > 0n) {
    const limitUsd = parseUsd(draft.limit ?? "");
    const suggestion = suggestLimitUsd(draft.side, market);
    if (limitUsd === null) {
      limitIssues.push({
        field: "limit",
        message: "Enter the price to open at.",
        fix: { label: "Suggest one", usd: suggestion },
      });
    } else if (draft.side === "long" ? limitUsd >= markUsd : limitUsd <= markUsd) {
      limitIssues.push({
        field: "limit",
        message: `A limit ${draft.side} waits for a ${draft.side === "long" ? "lower" : "higher"} price; at this price it would open now. Use a market order, or move it.`,
        fix: { label: "Suggest one", usd: suggestion },
      });
    } else {
      limit = usdToTicks(limitUsd, market);
    }
  }
  const entry = limit ?? market.markPriceTicks;
  const entryUsd = ticksToUsd(entry, market);
  const amount = parseUsd(draft.amount);
  const collateral = amount ? usdToQuote(amount) : 0n;
  const issues: DraftIssue[] = [...limitIssues];
  const positionUsd = amount ? (amount * draft.leverage) / 100 : 0;
  const openFeeUsd = positionUsd * (market.takerFeePpm / 1e6);
  const base: TradeView = {
    entry,
    entryUsd,
    limit,
    collateral,
    params: null,
    curve: null,
    preset: null,
    issues,
    positionUsd,
    positionUnits: entryUsd > 0 ? positionUsd / entryUsd : 0,
    openFeeUsd,
    liquidationUsd: amount
      ? liquidationUsd(draft.side, positionUsd, amount - openFeeUsd, entryUsd, market)
      : null,
    worstCaseUsd: null,
    normalAtStopUsd: null,
    input: null,
  };

  if (amount === null) issues.push({ field: "amount", message: "Enter how much USDC to put in." });
  else if (amount < MIN_COLLATERAL_USD) {
    issues.push({
      field: "amount",
      message: `Put in at least $${MIN_COLLATERAL_USD}.`,
      fix: { label: `Use $${MIN_COLLATERAL_USD}`, usd: MIN_COLLATERAL_USD },
    });
  }
  if (draft.leverage > risk.maxMultiplier) {
    issues.push({
      field: "leverage",
      message: `${market.symbol} allows at most ${market.maxLeverage}x.`,
      fix: { label: `Use ${market.maxLeverage}x`, leverage: risk.maxMultiplier },
    });
  }
  if (entry === 0n || limitIssues.length > 0) return base;

  const stopUsd = parseUsd(draft.stop);
  const suggestion = suggestStopUsd(
    draft.side,
    { ...market, markPriceTicks: entry },
    draft.leverage,
  );
  if (stopUsd === null) {
    issues.push({
      field: "stop",
      message: "A stop is required: it closes the trade even if nothing else runs.",
      fix: { label: "Suggest one", usd: suggestion },
    });
    return base;
  }
  const wrongSide = draft.side === "long" ? stopUsd >= entryUsd : stopUsd <= entryUsd;
  if (wrongSide) {
    issues.push({
      field: "stop",
      message: `For a ${draft.side}, the stop goes ${draft.side === "long" ? "below" : "above"} ${limit ? "the limit" : "the current"} price.`,
      fix: { label: "Suggest one", usd: suggestion },
    });
    return base;
  }
  const takeProfitUsd = parseUsd(draft.takeProfit);
  if (draft.takeProfit.trim() !== "" && takeProfitUsd === null) {
    issues.push({
      field: "takeProfit",
      message: "That isn't a price. Enter one, or leave it empty for no take-profit.",
      fix: { label: "Remove it", usd: null },
    });
    return base;
  }
  if (takeProfitUsd !== null) {
    const wrong = draft.side === "long" ? takeProfitUsd <= entryUsd : takeProfitUsd >= entryUsd;
    if (wrong) {
      issues.push({
        field: "takeProfit",
        message: `For a ${draft.side}, the take-profit goes ${draft.side === "long" ? "above" : "below"} ${limit ? "the limit" : "the current"} price.`,
        fix: { label: "Remove it", usd: null },
      });
      return base;
    }
  }

  const stop = usdToTicks(stopUsd, market);
  const takeProfit = takeProfitUsd === null ? 0n : usdToTicks(takeProfitUsd, market);
  let params: CurveParams;
  let preset: Preset | null = null;
  if (draft.style === "custom" && draft.custom) {
    // The trader's own levels, with today's trade settings around them.
    params = {
      ...draft.custom,
      side: draft.side,
      entryPrice: entry,
      startMultiplier: draft.leverage,
      stopPrice: stop,
      takeProfitPrice: takeProfit,
    };
  } else if (draft.style === "off") {
    // No levels: leverage stays put, like a normal trade with its stop.
    const inputs = {
      side: draft.side,
      entry,
      stop,
      takeProfit,
      startMultiplier: draft.leverage,
      risk,
    };
    params = plainParams(inputs);
    if (!validate(params, risk).ok) {
      const safe = maxSafeStart("off", inputs);
      issues.push({
        field: "leverage",
        message: `With this stop, ${(draft.leverage / 100).toFixed(1)}x could be liquidated before your stop.`,
        ...(safe > 0 ? { fix: { label: `Use ${(safe / 100).toFixed(1)}x`, leverage: safe } } : {}),
      });
    }
  } else {
    const style = draft.style === "custom" ? "balanced" : draft.style;
    const inputs = {
      side: draft.side,
      entry,
      stop,
      takeProfit,
      startMultiplier: draft.leverage,
      risk,
    };
    preset = buildPreset(style, inputs);
    params = preset.params;
    if (preset.reachableTakeProfit !== null) {
      issues.push({
        field: "takeProfit",
        message: "This take-profit is farther than the boost levels can safely reach.",
        fix: {
          label: `Move it to ${ticksToUsd(preset.reachableTakeProfit, market).toFixed(2)}`,
          usd: ticksToUsd(preset.reachableTakeProfit, market),
        },
      });
    } else if (preset.safeStartMultiplier !== null) {
      // The highest leverage whose rebuilt preset passes: the preset's own
      // hint only fixes the start zone of this build, and a lower leverage
      // can add boost levels that widen it.
      const safe = maxSafeStart(style, inputs);
      issues.push({
        field: "leverage",
        message: `With this stop, ${(draft.leverage / 100).toFixed(1)}x could be liquidated before your first step down.`,
        ...(safe > 0 ? { fix: { label: `Use ${(safe / 100).toFixed(1)}x`, leverage: safe } } : {}),
      });
    }
  }
  if (!issues.some((i) => i.field === "leverage" || i.field === "takeProfit")) {
    issues.push(...curveIssues(params, market));
  }
  const curve = newCurve(params);
  const view: TradeView = { ...base, params, preset, curve: curve.ok ? curve.value : null };
  if (!curve.ok || collateral === 0n) return view;

  const input: ProjectionInput = {
    curve: curve.value,
    risk,
    feePpm: market.takerFeePpm,
    minOrderNotional: lotNotional(entry, market),
  };
  const open = opening(input, entry, collateral);
  const toStop = project(input, open, pathBetween(curve.value, entry, stop));
  const last = toStop.at(-1);
  const normal = normalPerp(input, open, stop);
  return {
    ...view,
    input,
    worstCaseUsd: last ? quoteToUsd(last.equity) : null,
    normalAtStopUsd: quoteToUsd(normal.equity),
  };
}

/** Protected and normal positions at a hypothetical price. */
export function whatIf(view: TradeView, price: bigint) {
  if (!view.input || !view.curve) return null;
  const open = opening(view.input, view.entry, view.collateral);
  const steps = project(view.input, open, pathBetween(view.curve, view.entry, price));
  const last = steps.at(-1) ?? open;
  const notional = (last.size * price) / 1_000_000_000n;
  const normal = normalPerp(view.input, open, price);
  return {
    protected: {
      equityUsd: quoteToUsd(last.equity),
      leverage: last.outcome ? 0 : last.multiplier,
      notionalUsd: last.outcome ? 0 : quoteToUsd(notional),
      outcome: last.outcome,
    },
    normal: {
      equityUsd: quoteToUsd(normal.equity),
      leverage: normal.leverage,
      notionalUsd: quoteToUsd(normal.notional),
      liquidated: normal.liquidated,
    },
  };
}
