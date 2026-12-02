"use client";

import { newCurve } from "@ramphub-perp/curve-math";
import { POLICY_SIZE } from "@ramphub-perp/sdk";
import { useEffect, useState } from "react";

import { DEFAULT_SLIPPAGE_BPS, DEFAULT_TIP_DEPOSIT, DEFAULT_TIP_LAMPORTS } from "@/lib/actions";
import { formatLeverage, formatPercent, formatUsd } from "@/lib/format";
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
  const lines = [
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
  }
  lines.push(`Your stop is ${formatTicks(params.stopPrice, market)}.`);
  if (view.worstCaseUsd !== null) {
    lines.push(`If it's hit, you'd leave with about ${formatUsd(view.worstCaseUsd)}.`);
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
}) {
  const rent = useRent(POLICY_SIZE);
  const summary = tradeSummary(view, market, amountUsd);
  const tipSteps = Number((DEFAULT_TIP_DEPOSIT - 890_880n) / DEFAULT_TIP_LAMPORTS);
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
            <dd className="text-right font-mono tabular-nums">{formatUsd(view.positionUsd)}</dd>
            <dt className="flex items-center gap-1 text-muted-foreground">
              Entry price
              <Info label="Entry price">
                The order fills near the current price. If price moves more than{" "}
                {formatPercent(DEFAULT_SLIPPAGE_BPS / 100)} before it lands, nothing happens and you
                can try again.
              </Info>
            </dt>
            <dd className="text-right font-mono tabular-nums">
              about {formatTicks(view.entry, market)}
            </dd>
            <dt className="flex items-center gap-1 text-muted-foreground">
              Estimated trading fee
              <Info label="Trading fee">
                The exchange's taker fee on opening. Each later resize pays the same rate on the
                amount traded.
              </Info>
            </dt>
            <dd className="text-right font-mono tabular-nums">{formatUsd(view.openFeeUsd)}</dd>
            <dt className="flex items-center gap-1 text-muted-foreground">
              Crank tip balance
              <Info label="Crank tip balance">
                Whoever runs a rebalance for you earns {sol(DEFAULT_TIP_LAMPORTS)} from this
                balance, enough for about {tipSteps} steps. What's left comes back when you close.
              </Info>
            </dt>
            <dd className="text-right font-mono tabular-nums">{sol(DEFAULT_TIP_DEPOSIT)}</dd>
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
            {connected ? "Open protected trade" : "Connect a wallet to open"}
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
