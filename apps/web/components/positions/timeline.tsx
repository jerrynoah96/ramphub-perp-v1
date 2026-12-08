"use client";

import { StepAction, type RecordedStep } from "@ramphub-perp/sdk";
import {
  ArrowDownRight,
  ArrowUpRight,
  ExternalLink,
  Flag,
  Lock,
  Pencil,
  Play,
  Square,
  Wallet,
} from "lucide-react";

import { explorerUrl } from "@/lib/config";
import { formatAssetAmount, formatLeverage, formatRelativeTime, formatUsd } from "@/lib/format";
import { formatTicks, lotsToUnits, quoteToUsd, ticksToUsd, type Market } from "@/lib/market";

import { cn, focusRing } from "../ui/cn";

type Tone = "protect" | "boost" | "floor" | "neutral";

const TONE_CLASS: Record<Tone, string> = {
  protect: "bg-protect-soft text-protect",
  boost: "bg-boost-soft text-boost",
  floor: "bg-floor-soft text-floor",
  neutral: "bg-muted text-muted-foreground",
};

/** One step in words, with its tone and icon. */
export function describeStep(
  step: RecordedStep,
  market: Market,
): { tone: Tone; icon: typeof Play; title: string; detail: string } {
  const price = formatTicks(step.price, market);
  const usd = ticksToUsd(step.price, market);
  const traded = lotsToUnits(step.baseLotsAfter - step.baseLotsBefore, market);
  const amount = formatAssetAmount(Math.abs(traded), market.symbol, usd);
  const size = (lots: bigint) => (lots < 0n ? -lots : lots);
  // The position changes size; the trader's money stays in the trade.
  const verb =
    size(step.baseLotsAfter) > size(step.baseLotsBefore) ? "position grew by" : "position cut by";
  const resized = traded !== 0 ? ` · ${verb} ${amount}` : "";
  const to = formatLeverage(step.multiplierAfter);
  switch (step.action) {
    case StepAction.Open:
      return {
        tone: "neutral",
        icon: Play,
        title: `Opened at ${to}`,
        detail: `${price} · ${formatAssetAmount(Math.abs(lotsToUnits(step.baseLotsAfter, market)), market.symbol, usd)}`,
      };
    case StepAction.StepDown:
      return {
        tone: "protect",
        icon: ArrowDownRight,
        title: `Stepped down to ${to}`,
        detail: `${price}${resized}`,
      };
    case StepAction.StepUp:
      return {
        tone: "boost",
        icon: ArrowUpRight,
        title: `Stepped up to ${to}`,
        detail: `${price}${resized}`,
      };
    case StepAction.PullbackCap:
      return {
        tone: "protect",
        icon: Lock,
        title: `Pullback cap: ${to}`,
        detail: `${price}${resized}`,
      };
    case StepAction.PullbackRelease:
      return {
        tone: "boost",
        icon: ArrowUpRight,
        title: `Pullback cap lifted: ${to}`,
        detail: `New best price ${price}${resized}`,
      };
    case StepAction.BandRebalance:
      return {
        tone: "neutral",
        icon: Square,
        title: `Rebalanced to ${to}`,
        detail: `${price}${resized}`,
      };
    case StepAction.PeakUpdate:
      return { tone: "neutral", icon: Flag, title: "New best price recorded", detail: price };
    case StepAction.FloorHit:
      return {
        tone: "floor",
        icon: Square,
        title: "Stop hit",
        detail: `Closed by your stop at about ${price}`,
      };
    case StepAction.TakeProfitHit:
      return {
        tone: "floor",
        icon: Flag,
        title: "Take-profit hit",
        detail: `Closed in profit at about ${price}`,
      };
    case StepAction.Close:
      return {
        tone: "neutral",
        icon: Wallet,
        title: "Closed",
        detail:
          step.equity > 0n
            ? `${formatUsd(quoteToUsd(step.equity))} returned to your wallet`
            : `At ${price}; collateral to collect`,
      };
    case StepAction.CurveUpdate:
      return {
        tone: "neutral",
        icon: Pencil,
        title: "Curve edited",
        detail: `Now ${to}${resized}`,
      };
    case StepAction.Withdraw:
      return {
        tone: "neutral",
        icon: Wallet,
        title: "Collected",
        detail: `${formatUsd(quoteToUsd(step.equity))} returned to your wallet`,
      };
    case StepAction.LimitPlaced:
      return {
        tone: "neutral",
        icon: Flag,
        title: "Limit placed",
        detail: `${formatUsd(quoteToUsd(step.equity))} in, waiting for its price (it was ${price})`,
      };
    case StepAction.PartialClose: {
      const before = size(step.baseLotsBefore);
      // Selling half of an odd number of lots rounds down: show the nearest percent.
      const share =
        before > 0n
          ? Math.round((Number(before - size(step.baseLotsAfter)) * 100) / Number(before))
          : 0;
      return {
        tone: "neutral",
        icon: Wallet,
        title: `Took out ${share}%`,
        detail: `${formatUsd(quoteToUsd(step.equity))} to your wallet${resized}`,
      };
    }
    default:
      return { tone: "neutral", icon: Square, title: "Step", detail: price };
  }
}

export function Timeline({ steps, market }: { steps: RecordedStep[]; market: Market }) {
  if (steps.length === 0) {
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">
        No steps yet. They appear here as the crank rebalances your position.
      </p>
    );
  }
  const ordered = [...steps].sort((a, b) => Number(b.stepIndex - a.stepIndex));
  return (
    <ol className="flex flex-col" aria-label="Every step of this trade, newest first">
      {ordered.map((step) => {
        const { tone, icon: Icon, title, detail } = describeStep(step, market);
        return (
          <li
            key={`${step.stepIndex}-${step.signature}`}
            className="flex items-center gap-3 border-b border-border py-2.5 last:border-0"
          >
            <span
              aria-hidden
              className={cn(
                "flex h-8 w-8 shrink-0 items-center justify-center rounded-full",
                TONE_CLASS[tone],
              )}
            >
              <Icon className="h-4 w-4" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-sm font-medium">{title}</span>
              <span className="truncate font-mono text-xs tabular-nums text-muted-foreground">
                {detail}
              </span>
            </span>
            <span className="flex flex-col items-end gap-0.5">
              <span className="text-xs text-muted-foreground">
                {formatRelativeTime(
                  step.blockTime !== null ? Number(step.blockTime) : Number(step.timestamp) || null,
                )}
              </span>
              <a
                href={explorerUrl("tx", step.signature)}
                target="_blank"
                rel="noreferrer"
                className={cn(
                  "inline-flex h-7 items-center gap-1 rounded px-1 text-xs text-protect hover:underline",
                  focusRing,
                )}
              >
                Explorer
                <ExternalLink className="h-3 w-3" aria-hidden />
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
