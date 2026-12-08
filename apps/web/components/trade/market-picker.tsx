"use client";

import { ChevronDown, Search } from "lucide-react";
import { useMemo, useState } from "react";

import { formatPrice, formatUsd } from "@/lib/format";
import { markPriceUsd, type Market } from "@/lib/market";

import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog";
import { cn, focusRing } from "../ui/cn";

function liquidity(market: Market): string {
  if (market.venue === "stub") return "Simulated liquidity";
  if (market.openInterestUsd)
    return `${formatUsd(market.openInterestUsd, { context: "compact" })} open interest`;
  return "Phoenix order book";
}

export function MarketPicker({
  markets,
  value,
  onChange,
}: {
  markets: Market[];
  value: Market | undefined;
  onChange: (symbol: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q
      ? markets.filter(
          (m) => m.symbol.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
        )
      : markets;
  }, [markets, query]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        className={cn(
          "flex h-14 w-full items-center gap-3 rounded-md border border-input bg-background px-3 text-left transition-colors duration-150 hover:bg-accent",
          focusRing,
        )}
        aria-label={value ? `Market: ${value.symbol}. Change market` : "Choose a market"}
      >
        <MarketIcon market={value} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm font-semibold">
            {value ? `${value.symbol}-PERP` : "Choose a market"}
          </span>
          <span className="text-xs text-muted-foreground">
            {value ? `${value.name} · up to ${value.maxLeverage}x` : "Search by name"}
          </span>
        </span>
        {value && (
          <span className="font-mono text-sm tabular-nums">{formatPrice(markPriceUsd(value))}</span>
        )}
        <ChevronDown className="h-4 w-4 text-muted-foreground" aria-hidden />
      </DialogTrigger>
      <DialogContent title="Choose a market" description="Prices update live.">
        <label className="mb-3 flex h-11 items-center gap-2 rounded-md border border-input px-3 focus-within:ring-2 focus-within:ring-ring">
          <Search className="h-4 w-4 text-muted-foreground" aria-hidden />
          <span className="sr-only">Search markets</span>
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="SOL, Bitcoin..."
            className="h-full flex-1 bg-transparent text-sm outline-none"
            autoComplete="off"
          />
        </label>
        {filtered.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            No market matches "{query}".
          </p>
        ) : (
          <ul className="flex flex-col gap-1" aria-label="Markets">
            {filtered.map((market) => (
              <li key={market.symbol}>
                <button
                  type="button"
                  onClick={() => {
                    onChange(market.symbol);
                    setOpen(false);
                    setQuery("");
                  }}
                  aria-current={market.symbol === value?.symbol ? "true" : undefined}
                  className={cn(
                    "flex min-h-14 w-full items-center gap-3 rounded-md px-3 py-2 text-left transition-colors duration-150 hover:bg-accent",
                    market.symbol === value?.symbol && "bg-accent",
                    focusRing,
                  )}
                >
                  <MarketIcon market={market} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-sm font-semibold">{market.symbol}-PERP</span>
                    <span className="text-xs text-muted-foreground">
                      {market.name} · {liquidity(market)}
                    </span>
                  </span>
                  <span className="flex flex-col items-end">
                    <span className="font-mono text-sm tabular-nums">
                      {formatPrice(markPriceUsd(market))}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      up to {market.maxLeverage}x
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Logos shipped with the app (public/tokens), so every cluster has them. */
const BUNDLED_LOGOS: Record<string, string> = {
  SOL: "/tokens/sol.svg",
  BTC: "/tokens/btc.svg",
  ETH: "/tokens/eth.svg",
};

export function MarketIcon({
  market,
  size = "md",
}: {
  market: Market | undefined;
  size?: "sm" | "md";
}) {
  const box = size === "sm" ? "h-5 w-5" : "h-8 w-8";
  const logo = (market && BUNDLED_LOGOS[market.symbol]) ?? market?.logoUri;
  if (logo) {
    return <img src={logo} alt="" className={cn(box, "shrink-0 rounded-full")} />;
  }
  return (
    <span
      aria-hidden
      className={cn(
        box,
        "flex shrink-0 items-center justify-center rounded-full bg-muted font-mono font-semibold",
        size === "sm" ? "text-[0.5rem]" : "text-xs",
      )}
    >
      {market?.symbol.slice(0, 3) ?? "?"}
    </span>
  );
}
