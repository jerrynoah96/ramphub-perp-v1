"use client";

import { PolicyStatus, estimateEquity } from "@ramphub-perp/sdk";
import { ChevronRight, LineChart } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { formatLeverage, formatRelativeTime, formatUsd } from "@/lib/format";
import { quoteToUsd } from "@/lib/market";
import { listPolicies, type PolicyEntry, type Source } from "@/lib/policies";

import { useSession, useVenue } from "../providers";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { cn, focusRing } from "../ui/cn";
import { Badge, Skeleton } from "../ui/misc";
import { WalletButton } from "../wallet-button";

const STATUS: Record<PolicyStatus, { label: string; tone: "gain" | "floor" | "neutral" }> = {
  [PolicyStatus.Active]: { label: "Open", tone: "gain" },
  [PolicyStatus.Closing]: { label: "Stopped, withdraw", tone: "floor" },
  [PolicyStatus.Closed]: { label: "Closed", tone: "neutral" },
};

export function PositionsList() {
  const { address } = useSession();
  const { venue } = useVenue();
  const [items, setItems] = useState<PolicyEntry[] | null>(null);
  const [source, setSource] = useState<Source>("indexer");
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    const load = () =>
      listPolicies(address).then(
        (result) => {
          if (cancelled) return;
          setItems(result.items);
          setSource(result.source);
          setError(null);
        },
        (reason: unknown) => !cancelled && setError((reason as Error).message),
      );
    void load();
    const timer = setInterval(load, 5_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [address, tick]);
  const retry = useCallback(() => setTick((t) => t + 1), []);

  if (!address) {
    return (
      <div className="mx-auto flex max-w-md flex-col items-center gap-4 py-16 text-center">
        <LineChart className="h-10 w-10 text-muted-foreground" aria-hidden />
        <div className="flex flex-col gap-1">
          <p className="text-lg font-semibold">Connect a wallet to see your trades</p>
          <p className="text-sm text-muted-foreground">
            Your protected trades live on chain under your wallet.
          </p>
        </div>
        <WalletButton />
      </div>
    );
  }
  if (error && !items) {
    return (
      <div
        role="alert"
        className="mx-auto flex max-w-md flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-5"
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
      <div className="flex flex-col gap-2" aria-busy="true">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-20" />
        ))}
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <div className="mx-auto flex max-w-md flex-col items-center gap-4 py-16 text-center">
        <LineChart className="h-10 w-10 text-muted-foreground" aria-hidden />
        <div className="flex flex-col gap-1">
          <p className="text-lg font-semibold">No protected trades yet</p>
          <p className="text-sm text-muted-foreground">
            Open one and it shows up here, with every step the curve takes.
          </p>
        </div>
        <Link
          href="/trade"
          className={cn(
            "inline-flex h-10 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90",
            focusRing,
          )}
        >
          Open your first trade
        </Link>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <ul className="flex flex-col gap-2" aria-label="Your trades">
        {items.map(({ address: policyAddress, policy }) => {
          const market = venue?.markets.find((m) => m.address === policy.market);
          const open = policy.status === PolicyStatus.Active;
          const equity =
            open && market ? estimateEquity(policy, market.markPriceTicks) : policy.lastEquity;
          const pnl = quoteToUsd(equity - policy.collateralDeposited);
          return (
            <li key={policyAddress}>
              <Link
                href={`/positions/${policyAddress}`}
                className={cn("block rounded-lg", focusRing)}
              >
                <Card className="flex items-center gap-4 p-4 transition-colors duration-150 hover:bg-accent/50">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="flex items-center gap-2 font-semibold">
                      {policy.side === 0 ? "Long" : "Short"} {market?.symbol ?? "market"}
                      <Badge tone={STATUS[policy.status].tone}>{STATUS[policy.status].label}</Badge>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      Opened {formatRelativeTime(Number(policy.createdAt))} ·{" "}
                      {Number(policy.stepCounter)} steps
                    </span>
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    <span className="font-mono font-semibold tabular-nums">
                      {formatUsd(quoteToUsd(equity))}
                    </span>
                    <span className="flex gap-2 font-mono text-xs tabular-nums">
                      {open && (
                        <span className="text-muted-foreground">
                          {formatLeverage(policy.effectiveMultiplier)}
                        </span>
                      )}
                      <span className={pnl >= 0 ? "text-gain" : "text-loss"}>
                        {formatUsd(pnl, { sign: "always" })}
                      </span>
                    </span>
                  </div>
                  <ChevronRight className="h-4 w-4 text-muted-foreground" aria-hidden />
                </Card>
              </Link>
            </li>
          );
        })}
      </ul>
      {source === "chain" && (
        <p className="text-xs text-muted-foreground">
          Reading straight from the chain because the indexer is unavailable; updates may be slower.
        </p>
      )}
    </div>
  );
}
