"use client";

import { PolicyStatus } from "@ramphub-perp/sdk";
import type { Address } from "@solana/kit";
import { useState } from "react";

import type { Market } from "@/lib/market";

import { PositionsTable } from "../positions/positions-table";
import { usePolicies } from "../positions/use-policies";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/misc";
import { Tabs } from "../ui/tabs";
import { OrderBook } from "./order-book";
import type { BookState } from "./use-market-data";

/**
 * Positions, history and the order book. The curve and the what-if
 * simulator live in the curve editor (Customize), so the plan has one home.
 */
type Tab = "positions" | "history" | "book";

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
  book,
}: {
  owner: Address | null;
  markets: Market[];
  market: Market;
  book: BookState;
}) {
  const [tab, setTab] = useState<Tab>("positions");
  const { items, error, retry, source } = usePolicies(owner);
  const open = items?.filter((i) => i.policy.status !== PolicyStatus.Closed) ?? [];
  const closed = items?.filter((i) => i.policy.status === PolicyStatus.Closed) ?? [];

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
    <section aria-label="Positions" className="flex h-full min-h-0 flex-col bg-card">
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
        {tab === "book" && <OrderBook market={market} state={book} />}
      </div>
    </section>
  );
}
