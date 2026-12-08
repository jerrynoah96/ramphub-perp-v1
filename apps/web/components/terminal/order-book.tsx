"use client";

import { formatPercent, formatPrice, formatUsd } from "@/lib/format";
import { markPriceUsd, priceDecimals, type Market } from "@/lib/market";
import { bookRows, depthUsd, midPrice, spreadPct, type BookRow } from "@/lib/orderbook";

import { cn } from "../ui/cn";
import { Skeleton } from "../ui/misc";
import type { BookState } from "./use-market-data";

const LEVELS = 8;

function Rows({
  rows,
  side,
  max,
  decimals,
}: {
  rows: BookRow[];
  side: "bid" | "ask";
  max: number;
  decimals: number;
}) {
  return (
    <>
      {rows.map((row) => {
        const color = side === "bid" ? "var(--long)" : "var(--short)";
        const pct = (row.total / max) * 100;
        return (
          <tr
            key={`${side}-${row.price}`}
            className="h-5"
            style={{
              backgroundImage: `linear-gradient(to left, color-mix(in oklch, ${color} 14%, transparent) ${pct}%, transparent ${pct}%)`,
            }}
          >
            <td className={cn("px-3 text-left", side === "bid" ? "text-long" : "text-short")}>
              {row.price.toFixed(decimals)}
            </td>
            <td className="px-3 text-right">
              {row.size.toLocaleString("en-US", { maximumFractionDigits: 4 })}
            </td>
            <td className="px-3 text-right text-muted-foreground">
              {row.total.toLocaleString("en-US", { maximumFractionDigits: 4 })}
            </td>
          </tr>
        );
      })}
    </>
  );
}

/** Phoenix's book for `market`: asks above, bids below, with running totals. */
export function OrderBook({ market, state }: { market: Market; state: BookState }) {
  if (state.none) {
    return (
      <p className="flex h-full min-h-28 items-center justify-center p-4 text-center text-[12px] text-muted-foreground">
        The simulated market has no order book. On Phoenix, live depth shows here.
      </p>
    );
  }
  if (!state.book) {
    return state.error ? (
      <p
        role="status"
        className="flex h-full min-h-28 items-center justify-center p-4 text-center text-[12px] text-muted-foreground"
      >
        Phoenix's order book isn't reachable right now. Prices and your trade are unaffected.
      </p>
    ) : (
      <div className="flex flex-col gap-1 p-3" aria-busy="true">
        <Skeleton className="h-5" />
        <Skeleton className="h-5" />
        <Skeleton className="h-5" />
      </div>
    );
  }
  const { book } = state;
  const decimals = priceDecimals(market);
  const asks = bookRows(book.asks, LEVELS);
  const bids = bookRows(book.bids, LEVELS);
  const max = Math.max(asks.at(-1)?.total ?? 0, bids.at(-1)?.total ?? 0, 1e-12);
  const mid = midPrice(book) ?? markPriceUsd(market);
  const spread = spreadPct(book);
  const depth = depthUsd(book, 1);
  return (
    <div className="grid gap-4 p-1 md:grid-cols-[minmax(0,1fr)_14rem]">
      <table
        className="w-full font-mono text-[11px] tabular-nums"
        aria-label={`${market.symbol} order book`}
      >
        <thead className="text-muted-foreground">
          <tr className="h-6">
            <th className="px-3 text-left font-normal">Price</th>
            <th className="px-3 text-right font-normal">Size ({market.symbol})</th>
            <th className="px-3 text-right font-normal">Total</th>
          </tr>
        </thead>
        <tbody>
          <Rows rows={[...asks].reverse()} side="ask" max={max} decimals={decimals} />
          <tr className="h-6 border-y border-border">
            <td className="px-3 font-semibold">{formatPrice(mid)}</td>
            <td colSpan={2} className="px-3 text-right text-muted-foreground">
              Spread {spread === null ? "--" : formatPercent(spread, { decimals: 3 })}
            </td>
          </tr>
          <Rows rows={bids} side="bid" max={max} decimals={decimals} />
        </tbody>
      </table>
      <dl className="flex flex-col gap-2 px-3 py-2 text-[12px]">
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">Depth within 1%</dt>
          <dd className="font-mono tabular-nums">
            {depth === null ? "--" : formatUsd(depth, { context: "compact" })}
          </dd>
        </div>
        {book.reference ? (
          <p className="text-[11px] leading-4 text-muted-foreground" data-testid="book-reference">
            Phoenix&apos;s live {market.symbol} book. This demo trades on a simulated market that
            follows Phoenix&apos;s price, so its fills don&apos;t come from this book. On Phoenix,
            your opening order and every resize trade against it.
          </p>
        ) : (
          <p className="text-[11px] leading-4 text-muted-foreground">
            Your opening order and every resize trade against this book, each with a price limit so
            a thin book can&apos;t fill you far from the price.
          </p>
        )}
      </dl>
    </div>
  );
}
