"use client";

import { newCurve } from "@ramphub-perp/curve-math";
import { POLICY_SIZE } from "@ramphub-perp/sdk";
import { useEffect, useState } from "react";

import { DEFAULT_SLIPPAGE_BPS, DEFAULT_TIP_DEPOSIT, DEFAULT_TIP_LAMPORTS } from "@/lib/actions";
import { tipStepsLeft } from "@/lib/insights";
import {
  formatAssetAmount,
  formatLeverage,
  formatPercent,
  formatPrice,
  formatUsd,
} from "@/lib/format";
import { formatTicks, type Market } from "@/lib/market";
import { getRpc } from "@/lib/rpc";
import type { TradeView } from "@/lib/trade";

import { Button } from "../ui/button";
import { Dialog, DialogContent } from "../ui/dialog";
import { Info } from "../ui/info";

/** The trade in a few plain sentences. */
export function tradeSummary(view: TradeView, market: Market, amountUsd: number): string[] {
  const params = view.params;
  if (!params) return [];
  const curve = newCurve(params);
  const side = params.side;
  const lines =
    view.limit !== null
      ? [
          `You're placing a limit ${side} on ${market.symbol} with ${formatUsd(amountUsd)} at ${formatLeverage(params.startMultiplier)}.`,
          `It waits until ${market.symbol} ${side === "long" ? "falls" : "rises"} to ${formatTicks(view.limit, market)}, then opens. Cancel any time before that for all your money back.`,
        ]
      : [
          `You're going ${side} ${market.symbol} with ${formatUsd(amountUsd)} at ${formatLeverage(params.startMultiplier)}.`,
        ];
  if (curve.ok) {
    const first = curve.value.adverse[0];
    if (first) {
      lines.push(
        `If ${market.symbol} ${side === "long" ? "falls" : "rises"} to ${formatTicks(first.price, market)}, your leverage drops to ${formatLeverage(first.multiplier)}.`,
      );
    }
    const boost = curve.value.favourable[0];
    if (boost) {
      lines.push(
        `If it ${side === "long" ? "rises" : "falls"} to ${formatTicks(boost.price, market)}, it grows to ${formatLeverage(boost.multiplier)}.`,
      );
    }
    if (!first && !boost) {
      lines.push(
        `Your leverage stays at ${formatLeverage(params.startMultiplier)} until you close, like a normal trade.`,
      );
    }
  }
  lines.push(`Your stop-loss is ${formatTicks(params.stopPrice, market)}.`);
  if (view.worstCaseUsd !== null) {
    const protectedTrade = params.checkpoints.length > 0 && view.normalAtStopUsd !== null;
    const normal =
      view.normalAtStopUsd !== null && view.normalAtStopUsd <= 0
        ? "a normal trade would be liquidated"
        : `a normal trade would keep about ${formatUsd(view.normalAtStopUsd ?? 0)}`;
    lines.push(
      `If it's hit, you'd keep about ${formatUsd(view.worstCaseUsd)}${protectedTrade ? `; ${normal}` : ""}.`,
    );
  }
  return lines;
}

function useRent(bytes: number) {
  const [lamports, setLamports] = useState<bigint | null>(null);
  useEffect(() => {
    let cancelled = false;
    getRpc()
      .getMinimumBalanceForRentExemption(BigInt(bytes))
      .send()
      .then((v) => !cancelled && setLamports(v))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bytes]);
  return lamports;
}

const sol = (lamports: bigint | number) => `${(Number(lamports) / 1e9).toFixed(4)} SOL`;

export function ConfirmDialog({
  open,
  onOpenChange,
  view,
  market,
  amountUsd,
  connected,
  busy,
  onConfirm,
  setsUpAccount = false,
  slippageBps = DEFAULT_SLIPPAGE_BPS,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: TradeView;
  market: Market;
  amountUsd: number;
  connected: boolean;
  busy: boolean;
  onConfirm: () => void;
  /** Phoenix sets up a trading account for this trade first (API onboarding). */
  setsUpAccount?: boolean;
  slippageBps?: number;
}) {
  const rent = useRent(POLICY_SIZE);
  const summary = tradeSummary(view, market, amountUsd);
  const tipSteps = tipStepsLeft(DEFAULT_TIP_DEPOSIT, DEFAULT_TIP_LAMPORTS);
  const slippage = formatPercent(slippageBps / 100, { decimals: 1 });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Review your protected trade">
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5 rounded-lg bg-muted p-4 text-sm leading-6">
            {summary.map((line, i) => (
              <p
                key={i}
                className={
                  i === summary.length - 1 && view.worstCaseUsd !== null
                    ? "font-semibold"
                    : undefined
                }
              >
                {line}
              </p>
            ))}
          </div>
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 text-sm">
            <dt className="text-muted-foreground">Position size</dt>
            <dd className="text-right font-mono tabular-nums">
              {formatUsd(view.positionUsd)} ·{" "}
              {formatAssetAmount(view.positionUnits, market.symbol, view.entryUsd, "compact")}
            </dd>
            <dt className="flex items-center gap-1 text-muted-foreground">
              {view.limit !== null ? "Opens at" : "Entry price"}
              <Info label="Entry price">
                {view.limit !== null
                  ? "Your limit price: it opens no worse than this, once someone trades at it."
                  : `The order fills near the current price. If price moves more than ${slippage} before it lands, nothing happens and you can try again.`}
              </Info>
            </dt>
            <dd className="text-right font-mono tabular-nums">
              {view.limit !== null ? "" : "about "}
              {formatTicks(view.entry, market)}
            </dd>
            <dt className="flex items-center gap-1 text-muted-foreground">
              Liquidation
              <Info label="Liquidation">
                Where the exchange would close the opening position. Your stop always sits before
                it, and every step down moves it further away.
              </Info>
            </dt>
            <dd className="text-right font-mono tabular-nums">
              {view.liquidationUsd !== null ? `about ${formatPrice(view.liquidationUsd)}` : "--"}
            </dd>
            <dt className="flex items-center gap-1 text-muted-foreground">
              Slippage limit
              <Info label="Slippage limit">
                The furthest from the price the opening and each later step may fill. Change it in
                the ticket (at most 3%).
              </Info>
            </dt>
            <dd className="text-right font-mono tabular-nums">{slippage}</dd>
            <dt className="flex items-center gap-1 text-muted-foreground">
              Estimated trading fee
              <Info label="Trading fee">
                The exchange's taker fee on opening. Each later resize pays the same rate on the
                amount traded.
              </Info>
            </dt>
            <dd className="text-right font-mono tabular-nums">{formatUsd(view.openFeeUsd)}</dd>
            <dt className="flex items-center gap-1 text-muted-foreground">
              Automation fees, prepaid
              <Info label="Automation fees">
                Each time your leverage steps, a bot sends the transaction and is paid{" "}
                {sol(DEFAULT_TIP_LAMPORTS)} from this balance. What&apos;s left comes back when you
                close. Your stop-loss works without it.
              </Info>
            </dt>
            <dd className="text-right font-mono tabular-nums">
              {sol(DEFAULT_TIP_DEPOSIT)} · about {tipSteps} steps
            </dd>
            <dt className="flex items-center gap-1 text-muted-foreground">
              Account rent
              <Info label="Account rent">
                Solana's deposit for storing your trade's settings on chain.
              </Info>
            </dt>
            <dd className="text-right font-mono tabular-nums">
              {rent === null ? "--" : sol(rent)}
            </dd>
          </dl>
          <Button size="lg" onClick={onConfirm} loading={busy} disabled={!connected || busy}>
            {!connected
              ? "Connect a wallet to open"
              : view.limit !== null
                ? "Place limit order"
                : "Open protected trade"}
          </Button>
          <p className="text-center text-xs text-muted-foreground">
            {setsUpAccount
              ? "Your wallet will ask twice: once so Phoenix can set up this trade's own trading account, then to open the trade. "
              : "Your wallet will ask you to approve. "}
            Your collateral only ever goes back to this wallet.
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
