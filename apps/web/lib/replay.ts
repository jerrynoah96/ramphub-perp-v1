/**
 * Replay: a stretch of real price history played through the same curve math
 * the program runs, for three accounts opened together with the same money
 * and leverage: a normal perp, Ramphub Perp with pullback protection off,
 * and with it on.
 *
 * Each candle is walked open, adverse extreme, favourable extreme, close (the
 * pessimistic order: a long sees the low before the high), landing exactly on
 * every checkpoint, release price, stop and take-profit crossed on the way, as
 * the crank and the native floor would act on them. Phoenix's taker fee is
 * paid on the opening and on every resize; funding is not modelled.
 */

import {
  SIZE_SCALE,
  newCurve,
  notionalForSize,
  simulate,
  type Curve,
  type CurveParams,
  type MarketRisk,
  type Side,
} from "@ramphub-perp/curve-math";

import type { Candle } from "./candles";
import { lotNotional, marketRisk, quoteToUsd, usdToQuote, usdToTicks, ticksToUsd } from "./market";
import type { Market } from "./market";
import {
  buildPreset,
  maxSafeStart,
  snapMultiplier,
  type PresetStyle,
  type TradeInputs as PresetInputs,
} from "./presets";
import { liquidatable, pathBetween } from "./projection";

export type ReplayMarket = Pick<
  Market,
  "symbol" | "tickSize" | "baseLotDecimals" | "maxLeverage" | "maintenanceFactorBps" | "takerFeePpm"
>;

export interface ReplaySettings {
  side: Side;
  /** Starting leverage, hundredths. */
  leverage: number;
  style: PresetStyle;
  /** Stop distance from entry, as a fraction (0.08 = 8%). */
  stopPct: number;
  /** Take-profit distance as a fraction, or `null` for none. */
  takeProfitPct: number | null;
  collateralUsd: number;
  /** The trader's own curve instead of `style`'s preset, built at the entry. */
  custom?: (inputs: PresetInputs) => CurveParams;
}

export type AccountId = "normal" | "protected" | "pullback";

export interface AccountFrame {
  /** Dollars. */
  equity: number;
  /** Leverage multiple (0 once closed). */
  leverage: number;
  /** Set from the candle where the account ended. */
  outcome: "stop" | "takeProfit" | "liquidated" | null;
}

export interface ReplayFrame {
  /** Candle time, seconds. */
  time: number;
  /** Close, dollars. */
  price: number;
  accounts: Record<AccountId, AccountFrame>;
}

export interface AccountSummary {
  finalUsd: number;
  /** Largest fall from a running high, as a fraction. */
  maxDrawdown: number;
  /** Resizes after the opening. */
  resizes: number;
  feesUsd: number;
  outcome: AccountFrame["outcome"];
}

export interface ReplayRun {
  frames: ReplayFrame[];
  /** The curve both protected accounts use (pullback set on the second). */
  params: CurveParams;
  pullbackParams: CurveParams;
  /** Leverage actually used (lowered when the preset was unsafe at the ask). */
  leverage: number;
  entryUsd: number;
  summaries: Record<AccountId, AccountSummary>;
}

/** Fallback pullback protection when the preset has none: 1% off the peak, 60% of start. */
const DEFAULT_PULLBACK_BPS = 100n;
const DEFAULT_PULLBACK_SHARE = 0.6;

/** The candle's prices in the order it is walked, ending on the close. */
export function candleLegs(candle: Candle, side: Side): number[] {
  return side === "long"
    ? [candle.low, candle.high, candle.close]
    : [candle.high, candle.low, candle.close];
}

function curveFor(params: CurveParams): Curve {
  const built = newCurve(params);
  if (!built.ok) throw new Error(`replay curve rejected: ${built.error.name}`);
  return built.value;
}

/** The two protected curves for `settings` at `entry` (ticks). */
export function replayCurves(
  settings: ReplaySettings,
  market: ReplayMarket,
  entry: bigint,
): { params: CurveParams; pullbackParams: CurveParams; leverage: number } {
  const risk: MarketRisk = marketRisk(market);
  const entryUsd = ticksToUsd(entry, market);
  const sign = settings.side === "long" ? -1 : 1;
  const stop = usdToTicks(entryUsd * (1 + sign * settings.stopPct), market);
  const takeProfit =
    settings.takeProfitPct === null
      ? 0n
      : usdToTicks(entryUsd * (1 - sign * settings.takeProfitPct), market);
  const inputs = {
    side: settings.side,
    entry,
    stop,
    takeProfit,
    startMultiplier: Math.min(settings.leverage, risk.maxMultiplier),
    risk,
  };
  let preset = settings.custom
    ? { params: settings.custom(inputs), safeStartMultiplier: null }
    : buildPreset(settings.style, inputs);
  if (!settings.custom && preset.safeStartMultiplier !== null) {
    const safe = maxSafeStart(settings.style, inputs);
    preset = buildPreset(settings.style, {
      ...inputs,
      startMultiplier: safe > 0 ? safe : preset.safeStartMultiplier,
    });
  }
  const params: CurveParams = { ...preset.params, pullback: null };
  // Pullback protection arms at an up level; a curve without one keeps none.
  const sideOfEntry = (price: bigint) => (settings.side === "long" ? price > entry : price < entry);
  const hasUp = preset.params.checkpoints.some((c) => sideOfEntry(c.price));
  const pullbackParams: CurveParams = {
    ...preset.params,
    pullback: !hasUp
      ? null
      : (preset.params.pullback ?? {
          trigger: { kind: "bps", value: DEFAULT_PULLBACK_BPS },
          multiplier: snapMultiplier(
            preset.params.startMultiplier * DEFAULT_PULLBACK_SHARE,
            risk.maxMultiplier,
          ),
        }),
  };
  return { params, pullbackParams, leverage: preset.params.startMultiplier };
}

function summarise(frames: ReplayFrame[], id: AccountId, resizes: number, feesUsd: number) {
  let high = 0;
  let maxDrawdown = 0;
  for (const frame of frames) {
    const equity = frame.accounts[id].equity;
    high = Math.max(high, equity);
    if (high > 0) maxDrawdown = Math.max(maxDrawdown, (high - equity) / high);
  }
  const last = frames.at(-1)!.accounts[id];
  return { finalUsd: last.equity, maxDrawdown, resizes, feesUsd, outcome: last.outcome };
}

/** Play `candles` from `start` (entry at that candle's close) to the end. */
export function runReplay(
  candles: Candle[],
  start: number,
  market: ReplayMarket,
  settings: ReplaySettings,
): ReplayRun {
  const entryCandle = candles[start];
  if (!entryCandle) throw new Error("no candle to start from");
  const entry = usdToTicks(entryCandle.close, market);
  const { params, pullbackParams, leverage } = replayCurves(settings, market, entry);
  const curves = { protected: curveFor(params), pullback: curveFor(pullbackParams) };
  const risk = marketRisk(market);

  // One path for everyone; `closeAt[i]` is the index of candle i's close.
  const path: bigint[] = [entry];
  const closeAt: number[] = [0];
  let previous = entry;
  for (const candle of candles.slice(start + 1)) {
    for (const leg of candleLegs(candle, settings.side)) {
      const target = usdToTicks(leg, market);
      // Land on every level either protected curve acts on.
      const points = new Set<bigint>([
        ...pathBetween(curves.protected, previous, target, 1),
        ...pathBetween(curves.pullback, previous, target, 1),
      ]);
      const ordered = [...points].sort((a, b) =>
        previous < target ? (a < b ? -1 : 1) : a > b ? -1 : 1,
      );
      path.push(...ordered);
      previous = target;
    }
    closeAt.push(path.length - 1);
  }

  const collateral = usdToQuote(settings.collateralUsd);
  const sim = (curve: Curve) =>
    simulate(
      {
        curve,
        risk,
        collateral,
        feePpm: market.takerFeePpm,
        minOrderNotional: lotNotional(entry, market),
        rule: "marks",
      },
      path,
    );
  const runs = { protected: sim(curves.protected), pullback: sim(curves.pullback) };

  // The normal perp: opened like the others, never resized, no stop.
  const open = runs.protected.steps[0]!;
  const normalSize = open.size;
  const normalStart = collateral - open.fee;
  const pnl = (price: bigint) => {
    const raw = (normalSize * (price - entry)) / SIZE_SCALE;
    return settings.side === "long" ? raw : -raw;
  };
  let normalDeadAt = Infinity;
  path.forEach((price, i) => {
    if (normalDeadAt !== Infinity) return;
    if (liquidatable(normalStart + pnl(price), notionalForSize(normalSize, price), risk)) {
      normalDeadAt = i;
    }
  });

  const account = (run: ReturnType<typeof sim>, index: number): AccountFrame => {
    // A finished run holds its last step.
    const step = run.steps[Math.min(index, run.steps.length - 1)]!;
    const ended = index >= run.steps.length - 1 && run.outcome !== null;
    const equityUsd = quoteToUsd(step.equity);
    return {
      equity: equityUsd,
      leverage: ended || step.equity <= 0n ? 0 : step.multiplier / 100,
      outcome: ended ? run.outcome : null,
    };
  };

  const frames: ReplayFrame[] = closeAt.map((index, i) => {
    const candle = candles[start + i]!;
    const price = path[index]!;
    const dead = index >= normalDeadAt;
    const normalEquity = dead ? 0 : quoteToUsd(normalStart + pnl(price));
    const normalNotional = quoteToUsd(notionalForSize(normalSize, price));
    return {
      time: candle.time,
      price: candle.close,
      accounts: {
        normal: {
          equity: normalEquity,
          leverage: dead || normalEquity <= 0 ? 0 : normalNotional / normalEquity,
          outcome: dead ? "liquidated" : null,
        },
        protected: account(runs.protected, index),
        pullback: account(runs.pullback, index),
      },
    };
  });

  return {
    frames,
    params,
    pullbackParams,
    leverage,
    entryUsd: entryCandle.close,
    summaries: {
      normal: summarise(frames, "normal", 0, quoteToUsd(open.fee)),
      protected: summarise(
        frames,
        "protected",
        runs.protected.resizeCount,
        quoteToUsd(runs.protected.totalFees),
      ),
      pullback: summarise(
        frames,
        "pullback",
        runs.pullback.resizeCount,
        quoteToUsd(runs.pullback.totalFees),
      ),
    },
  };
}
