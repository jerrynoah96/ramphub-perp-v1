"use client";

import { formatLeverage, formatUsd } from "@/lib/format";
import { formatTicks, quoteToUsd, type Market } from "@/lib/market";
import { whatIf, type TradeView } from "@/lib/trade";

import { Info } from "../ui/info";
import { Slider } from "../ui/slider";
import { cn } from "../ui/cn";

/** The range a probe can explore: from just past the stop to the far side. */
export function probeRange(view: TradeView): [bigint, bigint] | null {
  const params = view.params;
  if (!params) return null;
  const { entryPrice: entry, stopPrice: stop, takeProfitPrice: tp, side } = params;
  const distance = entry > stop ? entry - stop : stop - entry;
  const far = tp !== 0n ? tp : side === "long" ? entry + distance * 2n : entry - distance * 2n;
  const pad = distance / 10n;
  const lo = side === "long" ? stop - pad : far - pad;
  const hi = side === "long" ? far + pad : stop + pad;
  return [lo > 0n ? lo : 1n, hi];
}

function Row({
  label,
  a,
  b,
  info,
}: {
  label: string;
  a: React.ReactNode;
  b: React.ReactNode;
  info?: string;
}) {
  return (
    <div className="grid grid-cols-[1fr_auto_auto] items-baseline gap-x-4 py-1.5">
      <dt className="flex items-center gap-1 text-xs text-muted-foreground">
        {label}
        {info && <Info label={label}>{info}</Info>}
      </dt>
      <dd className="text-right font-mono text-sm font-semibold tabular-nums">
        <span className="sr-only">Ramphub: </span>
        {a}
      </dd>
      <dd className="w-24 text-right font-mono text-sm tabular-nums text-muted-foreground">
        <span className="sr-only">Normal perp: </span>
        {b}
      </dd>
    </div>
  );
}

export function WhatIf({
  view,
  market,
  price,
  onPrice,
}: {
  view: TradeView;
  market: Market;
  price: bigint | null;
  onPrice: (price: bigint) => void;
}) {
  const range = probeRange(view);
  if (!range || !view.input) return null;
  const probe = price ?? view.entry;
  const result = whatIf(view, probe);
  if (!result) return null;
  const collateralUsd = quoteToUsd(view.collateral);
  const change = (usd: number) => formatUsd(usd - collateralUsd, { sign: "always" });
  const moved = ((Number(probe) - Number(view.entry)) / Number(view.entry)) * 100;

  return (
    <section aria-labelledby="whatif-title" className="rounded-lg border border-border p-4">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 id="whatif-title" className="text-sm font-semibold">
          What if {market.symbol} goes to{" "}
          <span className="font-mono tabular-nums">{formatTicks(probe, market)}</span>?
        </h3>
        <span
          className={cn("font-mono text-xs tabular-nums", moved >= 0 ? "text-gain" : "text-loss")}
        >
          {moved >= 0 ? "+" : ""}
          {moved.toFixed(1)}%
        </span>
      </div>
      <Slider
        label={`Hypothetical ${market.symbol} price`}
        value={Number(probe)}
        min={Number(range[0])}
        max={Number(range[1])}
        step={Math.max(1, Math.round(Number(range[1] - range[0]) / 400))}
        valueText={formatTicks(probe, market)}
        onChange={(v) => onPrice(BigInt(Math.round(v)))}
      />
      <div
        className="mt-2 grid grid-cols-[1fr_auto_auto] gap-x-4 pb-1 text-xs font-medium"
        aria-hidden
      >
        <span />
        <span className="text-right">Ramphub</span>
        <span className="w-24 text-right text-muted-foreground">Normal perp</span>
      </div>
      <dl>
        <Row
          label="Leverage"
          a={result.protected.outcome ? "Closed" : formatLeverage(result.protected.leverage)}
          b={result.normal.liquidated ? "--" : formatLeverage(result.normal.leverage)}
          info="How many times your money the position is worth. Ramphub resets it at your price marks and lets it move with the price in between; a normal perp's only moves with the price."
        />
        <Row
          label="Position size"
          a={formatUsd(result.protected.notionalUsd, { context: "compact" })}
          b={formatUsd(result.normal.notionalUsd, { context: "compact" })}
        />
        <Row
          label="Your money"
          a={formatUsd(result.protected.equityUsd)}
          b={result.normal.liquidated ? "Liquidated" : formatUsd(result.normal.equityUsd)}
          info="Collateral plus unrealised profit or loss, after estimated trading fees."
        />
        <Row
          label="Change"
          a={
            <span
              className={result.protected.equityUsd >= collateralUsd ? "text-gain" : "text-loss"}
            >
              {change(result.protected.equityUsd)}
            </span>
          }
          b={change(result.normal.liquidated ? 0 : result.normal.equityUsd)}
        />
      </dl>
      {result.protected.outcome === "stop" && (
        <p className="mt-2 text-xs text-floor">Your stop closes the trade at this price.</p>
      )}
      {result.protected.outcome === "takeProfit" && (
        <p className="mt-2 text-xs text-floor">Your take-profit closes the trade at this price.</p>
      )}
    </section>
  );
}
