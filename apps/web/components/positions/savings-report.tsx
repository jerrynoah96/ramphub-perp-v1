"use client";

import { ShieldCheck, TrendingDown } from "lucide-react";

import { formatLeverage, formatUsd } from "@/lib/format";
import { formatTicks, type Market } from "@/lib/market";
import type { SavingsReport as Report } from "@/lib/report";

import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { cn } from "../ui/cn";
import { Info } from "../ui/info";

function Column({
  title,
  amount,
  note,
  highlight,
}: {
  title: string;
  amount: string;
  note: string;
  highlight?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex flex-1 flex-col gap-1 rounded-lg p-4",
        highlight ? "bg-protect-soft" : "bg-muted",
      )}
    >
      <span className="text-xs font-medium text-muted-foreground">{title}</span>
      <span className="font-mono text-2xl font-semibold tabular-nums">{amount}</span>
      <span className="text-xs text-muted-foreground">{note}</span>
    </div>
  );
}

export function SavingsReport({
  report,
  market,
  bare = false,
}: {
  report: Report;
  market: Market;
  /** Without the card (inside a panel). */
  bare?: boolean;
}) {
  const helped = report.differenceUsd >= 0;
  const intro = (
    <p className="text-sm text-muted-foreground">
      Compared with a normal {formatLeverage(report.startLeverage)} perp opened at the same time
      with the same {formatUsd(report.depositedUsd)}.
    </p>
  );
  const body = (
    <>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Column
          title="You put in"
          amount={formatUsd(report.depositedUsd)}
          note={`at ${formatTicks(report.entryPrice, market)}`}
        />
        <Column
          title="Ramphub Perp returned"
          amount={formatUsd(report.returnedUsd)}
          note={`${formatUsd(report.protectedPnlUsd, { sign: "always" })} · ${report.resizes} step${report.resizes === 1 ? "" : "s"}`}
          highlight
        />
        <Column
          title="A normal perp"
          amount={report.normalLiquidated ? formatUsd(0) : formatUsd(report.normalUsd)}
          note={
            report.normalLiquidated
              ? `liquidated near ${formatTicks(report.normalLiquidationPrice, market)}`
              : `closed at ${formatTicks(report.exitPrice, market)}`
          }
        />
      </div>
      <p
        className={cn(
          "flex items-center gap-2 text-sm font-medium",
          helped ? "text-gain" : "text-loss",
        )}
      >
        {helped ? (
          <ShieldCheck className="h-4 w-4" aria-hidden />
        ) : (
          <TrendingDown className="h-4 w-4" aria-hidden />
        )}
        {helped
          ? `The curve left you ${formatUsd(report.differenceUsd)} better off.`
          : `A normal perp would have done ${formatUsd(-report.differenceUsd)} better this time.`}
      </p>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
        <dt className="flex items-center gap-1 text-muted-foreground">
          Trading fees paid
          <Info label="Trading fees">
            Estimated from every resize at the market's taker fee. They are already inside the
            amount returned.
          </Info>
        </dt>
        <dd className="text-right font-mono tabular-nums">{formatUsd(report.feesUsd)}</dd>
        <dt className="flex items-center gap-1 text-muted-foreground">
          Funding
          <Info label="Funding">
            {report.fundingKnown
              ? "Phoenix settles funding into your equity, so it is included in the amount returned."
              : "The simulated market charges no funding."}
          </Info>
        </dt>
        <dd className="text-right font-mono tabular-nums">
          {report.fundingKnown ? "Included" : formatUsd(0)}
        </dd>
      </dl>
    </>
  );
  if (bare) {
    return (
      <section aria-label="Savings report" className="flex flex-col gap-4 p-3 md:p-4">
        {intro}
        {body}
      </section>
    );
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>How the curve did</CardTitle>
        {intro}
      </CardHeader>
      <CardBody className="flex flex-col gap-4">{body}</CardBody>
    </Card>
  );
}
