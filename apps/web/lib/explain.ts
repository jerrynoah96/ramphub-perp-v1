/**
 * Plain language for curves and validation errors. Every sentence names the
 * market, the price and the leverage; every error says what is wrong and,
 * where it can, offers one change that fixes it.
 */

import {
  MAX_BAND_BPS,
  MAX_CHECKPOINTS,
  MAX_MULTIPLIER,
  MAX_RECOVERY_BUFFER_BPS,
  MAX_SAFETY_MARGIN_BPS,
  MIN_MULTIPLIER,
  newCurve,
  type CurveError,
  type CurveParams,
  type ZoneViolation,
} from "@ramphub-perp/curve-math";

import { formatLeverage, formatPercent } from "./format";
import { formatTicks, type Market } from "./market";
import { zoneCheckpoint } from "./presets";

export type Tone = "protect" | "boost" | "floor" | "pullback" | "neutral";

export interface Sentence {
  tone: Tone;
  text: string;
}

type Units = Pick<Market, "symbol" | "tickSize" | "baseLotDecimals">;

const price = (ticks: bigint, market: Units) => formatTicks(ticks, market);

/** "falls to" / "rises to" for a move against or with the trade. */
function move(side: CurveParams["side"], adverse: boolean): string {
  return (side === "long") === adverse ? "falls to" : "rises to";
}

/** The curve as a few short sentences, from the start outwards. */
export function describeCurve(params: CurveParams, market: Units): Sentence[] {
  const curve = newCurve(params);
  if (!curve.ok) return [];
  const c = curve.value;
  const out: Sentence[] = [
    { tone: "neutral", text: `You start at ${formatLeverage(c.startMultiplier)}.` },
  ];
  for (const level of c.adverse) {
    out.push({
      tone: "protect",
      text: `If ${market.symbol} ${move(c.side, true)} ${price(level.price, market)}, your leverage drops to ${formatLeverage(level.multiplier)}.`,
    });
  }
  if (c.adverse.length > 0 && c.recoveryBufferBps > 0) {
    out.push({
      tone: "protect",
      text: `After a drop, leverage comes back only once price recovers ${formatPercent(c.recoveryBufferBps / 100)} past that level.`,
    });
  }
  for (const level of c.favourable) {
    out.push({
      tone: "boost",
      text: `If ${market.symbol} ${move(c.side, false)} ${price(level.price, market)}, your leverage grows to ${formatLeverage(level.multiplier)}.`,
    });
  }
  if (c.pullback) {
    const trigger =
      c.pullback.trigger.kind === "bps"
        ? formatPercent(Number(c.pullback.trigger.value) / 100)
        : price(c.pullback.trigger.value, market);
    out.push({
      tone: "pullback",
      text: `After a boost, if ${market.symbol} gives back ${trigger} from its best price, leverage drops back to ${formatLeverage(c.pullback.multiplier)} until it makes a new ${c.side === "long" ? "high" : "low"}.`,
    });
  }
  out.push({
    tone: "floor",
    text: `Your stop-loss at ${price(c.stopPrice, market)} closes everything, even if nothing else runs.`,
  });
  if (c.takeProfitPrice !== 0n) {
    out.push({
      tone: "floor",
      text: `Your take-profit at ${price(c.takeProfitPrice, market)} closes everything in profit.`,
    });
  }
  return out;
}

export interface Fix {
  label: string;
  apply: (params: CurveParams) => CurveParams;
}

export interface Explanation {
  title: string;
  detail: string;
  fix: Fix | null;
}

const withoutCheckpoint = (params: CurveParams, index: number): CurveParams => ({
  ...params,
  checkpoints: params.checkpoints.filter((_, i) => i !== index),
});

/** The zone a violation describes, in words. */
export function describeZone(params: CurveParams, violation: ZoneViolation, market: Units): string {
  const lev = formatLeverage(violation.multiplier);
  const boundary = price(violation.adverseBoundary, market);
  if (violation.zoneKind.kind === "start") {
    return `your starting ${lev}`;
  }
  const checkpoint = (() => {
    const curve = newCurve(params);
    return curve.ok ? zoneCheckpoint(curve.value, params, violation) : null;
  })();
  const at = checkpoint ? price(checkpoint.price, market) : boundary;
  return violation.zoneKind.kind === "down" ? `${lev} from ${at}` : `${lev} from ${at}`;
}

/** What is wrong with `params`, in words, and a fix when there is one. */
export function explainError(error: CurveError, params: CurveParams, market: Units): Explanation {
  const side = params.side;
  switch (error.name) {
    case "UnsafeZone": {
      const v = error.violation;
      const curve = newCurve(params);
      const checkpoint = curve.ok ? zoneCheckpoint(curve.value, params, v) : null;
      const index = checkpoint ? params.checkpoints.indexOf(checkpoint) : -1;
      const where = describeZone(params, v, market);
      const fall = side === "long" ? "a drop" : "a rise";
      const detail = `With ${where}, ${fall} to ${price(v.adverseBoundary, market)} could liquidate you before the next step.`;
      if (v.suggestedMultiplier >= MIN_MULTIPLIER) {
        const safe = v.suggestedMultiplier;
        return {
          title: `${formatLeverage(v.multiplier)} is too high here`,
          detail: `${detail} The highest safe leverage there is ${formatLeverage(safe)}.`,
          fix: {
            label: `Use ${formatLeverage(safe)}`,
            apply: (p) =>
              index < 0
                ? { ...p, startMultiplier: safe }
                : {
                    ...p,
                    checkpoints: p.checkpoints.map((c, i) =>
                      i === index ? { ...c, multiplier: safe } : c,
                    ),
                  },
          },
        };
      }
      return {
        title: "This level can't be made safe",
        detail: `${detail} Even 1x is too much over that range.`,
        fix:
          index >= 0
            ? { label: "Remove this level", apply: (p) => withoutCheckpoint(p, index) }
            : null,
      };
    }
    case "MultiplierAboveMarketMax": {
      const max = error.max;
      return {
        title: `${market.symbol} allows at most ${formatLeverage(max)}`,
        detail: `Phoenix caps leverage on ${market.symbol} at ${formatLeverage(max)}.`,
        fix: {
          label: `Cap at ${formatLeverage(max)}`,
          apply: (p) => ({
            ...p,
            startMultiplier: Math.min(p.startMultiplier, max),
            checkpoints: p.checkpoints.map((c) => ({
              ...c,
              multiplier: Math.min(c.multiplier, max),
            })),
            pullback: p.pullback
              ? { ...p.pullback, multiplier: Math.min(p.pullback.multiplier, max) }
              : null,
          }),
        },
      };
    }
    case "InvalidMultiplier":
      return {
        title: "Leverage is out of range",
        detail: `Leverage must be between ${formatLeverage(MIN_MULTIPLIER)} and ${formatLeverage(MAX_MULTIPLIER)}.`,
        fix: {
          label: "Bring it into range",
          apply: (p) => {
            const clamp = (m: number) => Math.min(Math.max(m, MIN_MULTIPLIER), MAX_MULTIPLIER);
            return {
              ...p,
              startMultiplier: clamp(p.startMultiplier),
              checkpoints: p.checkpoints.map((c) => ({ ...c, multiplier: clamp(c.multiplier) })),
            };
          },
        },
      };
    case "TooManyCheckpoints":
      return {
        title: `At most ${MAX_CHECKPOINTS} levels`,
        detail: `A curve can have up to ${MAX_CHECKPOINTS} levels.`,
        fix: {
          label: "Remove the last level",
          apply: (p) => withoutCheckpoint(p, p.checkpoints.length - 1),
        },
      };
    case "InvalidCheckpointPrice":
    case "CheckpointAtEntry":
      return {
        title: "A level sits at your entry price",
        detail: "Levels need to be above or below where you enter.",
        fix: { label: "Remove it", apply: (p) => withoutCheckpoint(p, error.index) },
      };
    case "CheckpointBeyondStop":
      return {
        title: "A level is past your stop",
        detail: `Your stop at ${price(params.stopPrice, market)} closes the trade first, so that level would never apply.`,
        fix: { label: "Remove it", apply: (p) => withoutCheckpoint(p, error.index) },
      };
    case "CheckpointBeyondTakeProfit":
      return {
        title: "A level is past your take-profit",
        detail: `Your take-profit at ${price(params.takeProfitPrice, market)} closes the trade first, so that level would never apply.`,
        fix: { label: "Remove it", apply: (p) => withoutCheckpoint(p, error.index) },
      };
    case "DuplicateCheckpoint":
      return {
        title: "Two levels share a price",
        detail: "Each level needs its own price.",
        fix: {
          label: "Remove the duplicate",
          apply: (p) => ({
            ...p,
            checkpoints: p.checkpoints.filter(
              (c, i) => p.checkpoints.findIndex((d) => d.price === c.price) === i,
            ),
          }),
        },
      };
    case "StopOnWrongSide":
      return {
        title: `Your stop must be ${side === "long" ? "below" : "above"} your entry`,
        detail: `A ${side} loses money when price ${side === "long" ? "falls" : "rises"}, so the stop goes on that side.`,
        fix: null,
      };
    case "TakeProfitOnWrongSide":
      return {
        title: `Your take-profit must be ${side === "long" ? "above" : "below"} your entry`,
        detail: `A ${side} profits when price ${side === "long" ? "rises" : "falls"}.`,
        fix: { label: "Remove the take-profit", apply: (p) => ({ ...p, takeProfitPrice: 0n }) },
      };
    case "BufferTooLarge":
      return {
        title: "Recovery buffer is too large",
        detail: `It can be at most ${formatPercent(MAX_RECOVERY_BUFFER_BPS / 100)}.`,
        fix: { label: "Use the default", apply: (p) => ({ ...p, recoveryBufferBps: 50 }) },
      };
    case "BandTooLarge":
      return {
        title: "Rebalancing band is too wide",
        detail: `It can be at most ${formatPercent(MAX_BAND_BPS / 100)}.`,
        fix: { label: "Remove the band", apply: (p) => ({ ...p, bandBps: 0 }) },
      };
    case "SafetyMarginTooLarge":
      return {
        title: "Safety margin is too large",
        detail: `It can be at most ${formatPercent(MAX_SAFETY_MARGIN_BPS / 100)}.`,
        fix: { label: "Use the default", apply: (p) => ({ ...p, safetyMarginBps: 200 }) },
      };
    case "InvalidPullbackTrigger":
      return {
        title: "Pullback trigger is out of range",
        detail: "Set it between 0.01% and 50% below the best price.",
        fix: {
          label: "Use 1%",
          apply: (p) =>
            p.pullback
              ? { ...p, pullback: { ...p.pullback, trigger: { kind: "bps", value: 100n } } }
              : p,
        },
      };
    case "PullbackNeedsUpCheckpoint":
      return {
        title: "Pullback protection needs a boost level",
        detail: "It only switches on after leverage has stepped up once.",
        fix: { label: "Turn pullback off", apply: (p) => ({ ...p, pullback: null }) },
      };
    case "InvalidEntryPrice":
      return {
        title: "No price for this market yet",
        detail: "Wait for a live price and try again.",
        fix: null,
      };
    case "InvalidMarketRisk":
      return {
        title: "Market limits are unavailable",
        detail: "Refresh the market list and try again.",
        fix: null,
      };
    case "ArithmeticOverflow":
      return {
        title: "These numbers are too large",
        detail: "Use a smaller amount or leverage.",
        fix: null,
      };
  }
}
