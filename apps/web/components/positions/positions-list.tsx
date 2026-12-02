"use client";

import { PolicyStatus, estimateEquity } from "@ramphub-perp/sdk";
import { ChevronRight, LineChart } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { formatLeverage, formatRelativeTime, formatUsd } from "@/lib/format";
import { quoteToUsd, type Market } from "@/lib/market";
import type { PolicyEntry } from "@/lib/policies";

import { useSession, useVenue } from "../providers";
import { Button } from "../ui/button";
import { cn, focusRing } from "../ui/cn";
import { Skeleton } from "../ui/misc";
import { Tabs } from "../ui/tabs";
import { WalletButton } from "../wallet-button";
import { PositionsTable } from "./positions-table";
import { usePolicies } from "./use-policies";

const STATUS: Record<PolicyStatus, { label: string; className: string }> = {
  [PolicyStatus.Active]: { label: "Open", className: "text-long" },
  [PolicyStatus.Closing]: { label: "Stopped · collect", className: "text-floor" },
  [PolicyStatus.Closed]: { label: "Closed", className: "text-muted-foreground" },
  [PolicyStatus.Pending]: { label: "Limit · waiting", className: "text-protect" },
};

function equityOf({ policy }: PolicyEntry, markets: Market[]): bigint {
  const market = markets.find((m) => m.address === policy.market);
  return policy.status === PolicyStatus.Active && market
    ? estimateEquity(policy, market.markPriceTicks)
    : policy.lastEquity;
}

function Message({
  title,
  children,
  action,
}: {
  title: string;
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-4 px-4 py-16 text-center">
      <LineChart className="h-10 w-10 text-muted-foreground" aria-hidden />
      <div className="flex flex-col gap-1">
        <p className="text-lg font-semibold">{title}</p>
        <p className="text-sm text-muted-foreground">{children}</p>
      </div>
      {action}
    </div>
  );
}

const newTradeClass = cn(
  "inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-[13px] font-medium text-primary-foreground hover:bg-primary/90",
  focusRing,
);

/** Phones: one compact row per trade instead of the wide table. */
function CompactRows({ items, markets }: { items: PolicyEntry[]; markets: Market[] }) {
  return (
    <ul className="flex flex-col md:hidden" aria-label="Your trades">
      {items.map((item) => {
        const { address, policy } = item;
        const market = markets.find((m) => m.address === policy.market);
        const open = policy.status === PolicyStatus.Active;
        const equity = equityOf(item, markets);
        const pnl = quoteToUsd(equity - policy.collateralDeposited);
        const long = policy.side === 0;
        return (
          <li key={address} className="border-b border-border">
            <Link
              href={`/positions/${address}`}
              className={cn("flex items-center gap-3 px-3 py-3 hover:bg-accent/40", focusRing)}
            >
              <span
                aria-hidden
                className={cn("h-8 w-0.5 rounded-full", long ? "bg-long" : "bg-short")}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-[13px] font-semibold">
                  {long ? "Long" : "Short"} {market?.symbol ?? "market"}
                  <span
                    className={cn("ml-2 text-[11px] font-medium", STATUS[policy.status].className)}
                  >
                    {STATUS[policy.status].label}
                  </span>
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {formatRelativeTime(Number(policy.createdAt))} · {Number(policy.stepCounter)}{" "}
                  {Number(policy.stepCounter) === 1 ? "step" : "steps"}
                </span>
              </span>
              <span className="flex flex-col items-end gap-0.5 font-mono tabular-nums">
                <span className="text-[13px] font-semibold">{formatUsd(quoteToUsd(equity))}</span>
                <span className="flex gap-2 text-[11px]">
                  {open && (
                    <span className="text-muted-foreground">
                      {formatLeverage(policy.effectiveMultiplier)}
                    </span>
                  )}
                  <span className={pnl >= 0 ? "text-gain" : "text-loss"}>
                    {formatUsd(pnl, { sign: "always" })}
                  </span>
                </span>
              </span>
              <ChevronRight className="h-4 w-4 text-muted-foreground" aria-hidden />
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

export function PositionsList() {
  const { address } = useSession();
  const { venue } = useVenue();
  const markets = venue?.markets ?? [];
  const { items, error, retry, source } = usePolicies(address);
  const [tab, setTab] = useState<"open" | "closed">("open");

  if (!address) {
    return (
      <Message title="Connect a wallet to see your trades" action={<WalletButton />}>
        Your protected trades live on chain under your wallet.
      </Message>
    );
  }
  if (error && !items) {
    return (
      <div
        role="alert"
        className="mx-auto mt-10 flex max-w-md flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-5"
      >
        <p className="font-medium">Couldn't load your trades</p>
        <p className="text-sm text-muted-foreground">{error}</p>
        <Button variant="secondary" className="self-start" onClick={retry}>
          Try again
        </Button>
      </div>
    );
  }
  if (!items) {
    return (
      <div className="flex flex-col gap-px" aria-busy="true">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-12 rounded-none" />
        ))}
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <Message
        title="No protected trades yet"
        action={
          <Link href="/trade" className={newTradeClass}>
            Open your first trade
          </Link>
        }
      >
        Open one and it shows up here, with every step the curve takes.
      </Message>
    );
  }

  const open = items.filter((i) => i.policy.status !== PolicyStatus.Closed);
  const closed = items.filter((i) => i.policy.status === PolicyStatus.Closed);
  const list = tab === "open" ? open : closed;
  const openMoney = open.reduce((sum, i) => sum + quoteToUsd(equityOf(i, markets)), 0);
  const openPnl = open.reduce(
    (sum, i) => sum + quoteToUsd(equityOf(i, markets) - i.policy.collateralDeposited),
    0,
  );

  return (
    <div className="flex flex-col">
      <dl className="flex flex-wrap gap-x-8 gap-y-2 border-b border-border bg-card px-3 py-3 md:px-4">
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] text-muted-foreground">Open trades</dt>
          <dd className="font-mono text-[15px] font-semibold tabular-nums">{open.length}</dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] text-muted-foreground">Your money in them</dt>
          <dd className="font-mono text-[15px] font-semibold tabular-nums">
            {formatUsd(openMoney)}
          </dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] text-muted-foreground">Open profit or loss</dt>
          <dd
            className={cn(
              "font-mono text-[15px] font-semibold tabular-nums",
              openPnl >= 0 ? "text-gain" : "text-loss",
            )}
          >
            {formatUsd(openPnl, { sign: "always" })}
          </dd>
        </div>
      </dl>
      <div className="bg-card">
        <Tabs
          label="Trades"
          value={tab}
          onChange={setTab}
          items={[
            {
              value: "open",
              label: (
                <>
                  Open
                  <span className="rounded bg-muted px-1 font-mono text-[10px] tabular-nums">
                    {open.length}
                  </span>
                </>
              ),
            },
            {
              value: "closed",
              label: (
                <>
                  Closed
                  <span className="rounded bg-muted px-1 font-mono text-[10px] tabular-nums">
                    {closed.length}
                  </span>
                </>
              ),
            },
          ]}
          end={
            source === "chain" ? (
              <span className="text-[11px] text-muted-foreground">
                Indexer offline · reading chain
              </span>
            ) : null
          }
        />
        {list.length === 0 ? (
          <p className="px-4 py-12 text-center text-[13px] text-muted-foreground">
            {tab === "open"
              ? "No open trades. Closed ones and their savings reports are in Closed."
              : "Closed trades and their savings reports show up here."}
          </p>
        ) : (
          <>
            <PositionsTable items={list} markets={markets} className="hidden md:block" />
            <CompactRows items={list} markets={markets} />
          </>
        )}
      </div>
    </div>
  );
}
