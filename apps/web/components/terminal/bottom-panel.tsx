"use client";

import { PolicyStatus } from "@ramphub-perp/sdk";
import type { Address } from "@solana/kit";
import { useState } from "react";

import { marketRisk, type Market } from "@/lib/market";
import type { TradeView } from "@/lib/trade";

import { CurveChart } from "../charts/curve-chart";
import { PositionsTable } from "../positions/positions-table";
import { usePolicies } from "../positions/use-policies";
import { WhatIf } from "../trade/what-if";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/misc";
import { Tabs } from "../ui/tabs";
import { OrderBook } from "./order-book";
import type { BookState } from "./use-market-data";

type Tab = "positions" | "history" | "curve" | "whatif" | "book";

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full min-h-28 items-center justify-center p-4 text-center text-[12px] text-muted-foreground">
      {children}
    </div>
  );
}

export function BottomPanel({
  owner,
  markets,
  market,
  view,
  probe,
  onProbe,
  book,
}: {
  owner: Address | null;
  markets: Market[];
  market: Market;
  view: TradeView;
  probe: bigint | null;
  onProbe: (price: bigint) => void;
  book: BookState;
}) {
  const [tab, setTab] = useState<Tab>("positions");
  const { items, error, retry, source } = usePolicies(owner);
  const open = items?.filter((i) => i.policy.status !== PolicyStatus.Closed) ?? [];
  const closed = items?.filter((i) => i.policy.status === PolicyStatus.Closed) ?? [];
  const curveIssue = view.issues.find((i) => i.field === "curve");

  const list = tab === "history" ? closed : open;
  let positions: React.ReactNode;
  if (!owner) positions = <Empty>Connect a wallet to see your positions.</Empty>;
  else if (error && !items)
    positions = (
      <Empty>
        <span className="flex items-center gap-3">
          Couldn't load your positions.
          <Button size="sm" variant="secondary" className="h-7" onClick={retry}>
            Retry
          </Button>
        </span>
      </Empty>
    );
  else if (!items)
    positions = (
      <div className="flex flex-col gap-1 p-3" aria-busy="true">
        <Skeleton className="h-8" />
        <Skeleton className="h-8" />
      </div>
    );
  else if (list.length === 0)
    positions = (
      <Empty>
        {tab === "history"
          ? "Closed trades and their savings reports show up here."
          : "No open positions. Your protected trades show up here."}
      </Empty>
    );
  else positions = <PositionsTable items={list} markets={markets} />;

  return (
    <section aria-label="Positions and curve" className="flex h-full min-h-0 flex-col bg-card">
      <Tabs
        label="Panel"
        value={tab}
        onChange={setTab}
        items={[
          {
            value: "positions",
            label: (
              <>
                Positions
                {open.length > 0 && (
                  <span className="rounded bg-muted px-1 font-mono text-[10px] tabular-nums">
                    {open.length}
                  </span>
                )}
              </>
            ),
          },
          { value: "history", label: "History" },
          { value: "curve", label: "Leverage curve" },
          { value: "whatif", label: "What if" },
          { value: "book", label: "Order book" },
        ]}
        end={
          source === "chain" && (tab === "positions" || tab === "history") && items ? (
            <span className="text-[11px] text-muted-foreground">
              Indexer offline · reading chain
            </span>
          ) : null
        }
      />
      <div role="tabpanel" aria-label={tab} className="scroll-thin min-h-0 flex-1 overflow-auto">
        {(tab === "positions" || tab === "history") && positions}
        {tab === "curve" &&
          (view.params ? (
            <div className="px-3 pt-2">
              <CurveChart
                params={view.params}
                market={market}
                risk={marketRisk(market)}
                markPrice={market.markPriceTicks}
                probePrice={probe}
                height={190}
                violations={
                  curveIssue?.field === "curve" && curveIssue.error.name === "UnsafeZone"
                    ? [curveIssue.error.violation]
                    : []
                }
              />
            </div>
          ) : (
            <Empty>Enter a size and stop to see your leverage at every price.</Empty>
          ))}
        {tab === "book" && <OrderBook market={market} state={book} />}
        {tab === "whatif" &&
          (view.params && view.input ? (
            <div className="mx-auto max-w-2xl p-3 [&>section]:border-0 [&>section]:p-0">
              <WhatIf view={view} market={market} price={probe} onPrice={onProbe} />
            </div>
          ) : (
            <Empty>Enter a size and stop, then drag a price to compare with a normal perp.</Empty>
          ))}
      </div>
    </section>
  );
}
