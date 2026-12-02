"use client";

import { PolicyStatus, estimateEquity } from "@ramphub-perp/sdk";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { formatLeverage, formatPercent, formatRelativeTime, formatUsd } from "@/lib/format";
import { formatTicks, quoteToUsd, type Market } from "@/lib/market";
import type { PolicyEntry } from "@/lib/policies";

import { cn, focusRing } from "../ui/cn";

const STATUS: Record<PolicyStatus, { label: string; className: string }> = {
  [PolicyStatus.Active]: { label: "Open", className: "text-long" },
  [PolicyStatus.Closing]: { label: "Stopped · collect", className: "text-floor" },
  [PolicyStatus.Closed]: { label: "Closed", className: "text-muted-foreground" },
  [PolicyStatus.Pending]: { label: "Limit · waiting", className: "text-protect" },
};

const th = "h-8 px-3 text-left font-normal whitespace-nowrap";
const td = "h-11 px-3 whitespace-nowrap font-mono tabular-nums";

/** A dense table of policies; each row opens the position. */
export function PositionsTable({
  items,
  markets,
  className,
}: {
  items: PolicyEntry[];
  markets: Market[];
  className?: string;
}) {
  const router = useRouter();
  return (
    <div className={cn("scroll-thin overflow-x-auto", className)}>
      <table className="w-full min-w-[760px] border-collapse text-[12px]">
        <thead className="sticky top-0 z-10 bg-card text-muted-foreground">
          <tr>
            <th className={th}>Market</th>
            <th className={cn(th, "text-right")}>Size</th>
            <th className={cn(th, "text-right")}>Leverage</th>
            <th className={cn(th, "text-right")}>Entry</th>
            <th className={cn(th, "text-right")}>Mark</th>
            <th className={cn(th, "text-right")}>Stop</th>
            <th className={cn(th, "text-right")}>Your money</th>
            <th className={cn(th, "text-right")}>PnL</th>
            <th className={th}>Status</th>
            <th className={cn(th, "text-right")}>
              <span className="sr-only">Open</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map(({ address, policy }) => {
            const market = markets.find((m) => m.address === policy.market);
            const open = policy.status === PolicyStatus.Active;
            const mark = market?.markPriceTicks ?? policy.lastPrice;
            const equity = open ? estimateEquity(policy, mark) : policy.lastEquity;
            const pnlUsd = quoteToUsd(equity - policy.collateralDeposited);
            const depositedUsd = quoteToUsd(policy.collateralDeposited);
            const lots =
              policy.positionBaseLots < 0n ? -policy.positionBaseLots : policy.positionBaseLots;
            const sizeUsd = open ? quoteToUsd(lots * mark * policy.tickSize) : 0;
            const long = policy.side === 0;
            const priceOf = (ticks: bigint) => (market ? formatTicks(ticks, market) : "--");
            const href = `/positions/${address}`;
            return (
              <tr
                key={address}
                onClick={() => router.push(href)}
                className="cursor-pointer border-t border-border/60 transition-colors duration-100 hover:bg-accent/40"
              >
                <td className="h-11 px-3 whitespace-nowrap">
                  <span className="flex items-center gap-2">
                    <span
                      aria-hidden
                      className={cn("h-6 w-0.5 rounded-full", long ? "bg-long" : "bg-short")}
                    />
                    <span className="flex flex-col leading-tight">
                      <span className="font-semibold">{market?.symbol ?? "?"}-PERP</span>
                      <span className={cn("text-[11px]", long ? "text-long" : "text-short")}>
                        {long ? "Long" : "Short"}
                        <span className="text-muted-foreground">
                          {" "}
                          · {formatRelativeTime(Number(policy.createdAt))}
                        </span>
                      </span>
                    </span>
                  </span>
                </td>
                <td className={cn(td, "text-right")}>{open ? formatUsd(sizeUsd) : "--"}</td>
                <td className={cn(td, "text-right")}>
                  {open ? (
                    <span className="rounded bg-muted px-1.5 py-0.5">
                      {formatLeverage(policy.effectiveMultiplier)}
                    </span>
                  ) : (
                    "--"
                  )}
                </td>
                <td className={cn(td, "text-right")}>{priceOf(policy.entryPrice)}</td>
                <td className={cn(td, "text-right")}>{open ? priceOf(mark) : "--"}</td>
                <td className={cn(td, "text-right text-floor")}>{priceOf(policy.stopPrice)}</td>
                <td className={cn(td, "text-right")}>{formatUsd(quoteToUsd(equity))}</td>
                <td className={cn(td, "text-right", pnlUsd >= 0 ? "text-long" : "text-short")}>
                  {formatUsd(pnlUsd, { sign: "always" })}
                  <span className="ml-1 text-[11px] opacity-80">
                    (
                    {formatPercent(depositedUsd ? (pnlUsd / depositedUsd) * 100 : 0, {
                      sign: "always",
                    })}
                    )
                  </span>
                </td>
                <td className={cn("h-11 px-3 whitespace-nowrap", STATUS[policy.status].className)}>
                  {STATUS[policy.status].label}
                </td>
                <td className="h-11 px-3 text-right">
                  <Link
                    href={href}
                    onClick={(e) => e.stopPropagation()}
                    className={cn(
                      "inline-flex h-7 items-center rounded border border-border px-2.5 text-[11px] font-medium hover:bg-accent",
                      focusRing,
                    )}
                  >
                    {policy.status === PolicyStatus.Closing
                      ? "Collect"
                      : open
                        ? "Manage"
                        : "Report"}
                  </Link>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
