"use client";

import * as Popover from "@radix-ui/react-popover";
import { ChevronDown, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { candleStats, type Candle } from "@/lib/candles";
import { formatPercent, formatUsd, formatPrice } from "@/lib/format";
import { markPriceUsd, priceDecimals, type Market } from "@/lib/market";

import { MarketIcon } from "../trade/market-picker";
import { cn, focusRing } from "../ui/cn";
import { Info } from "../ui/info";

function Stat({
  label,
  children,
  info,
}: {
  label: string;
  children: React.ReactNode;
  info?: string;
}) {
  return (
    <div className="flex shrink-0 flex-col justify-center gap-0.5">
      <span className="flex items-center gap-1 text-[11px] leading-none text-muted-foreground">
        {label}
        {info && <Info label={label}>{info}</Info>}
      </span>
      <span className="font-mono text-[12px] leading-none tabular-nums">{children}</span>
    </div>
  );
}

/** The mark price, briefly tinted green or red when it ticks. */
function LivePrice({ market }: { market: Market }) {
  const usd = markPriceUsd(market);
  const previous = useRef(usd);
  const [direction, setDirection] = useState<"up" | "down" | null>(null);
  useEffect(() => {
    if (usd === previous.current) return;
    const next = usd > previous.current ? "up" : "down";
    previous.current = usd;
    const start = setTimeout(() => setDirection(next), 0);
    const end = setTimeout(() => setDirection(null), 700);
    return () => {
      clearTimeout(start);
      clearTimeout(end);
    };
  }, [usd]);
  const decimals = priceDecimals(market);
  return (
    <span
      className={cn(
        "font-mono text-lg font-semibold tabular-nums transition-colors duration-150",
        direction === "up" && "text-long",
        direction === "down" && "text-short",
      )}
      aria-live="off"
    >
      {usd.toLocaleString("en-US", {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      })}
    </span>
  );
}

function MarketMenu({
  markets,
  value,
  onChange,
}: {
  markets: Market[];
  value: Market;
  onChange: (symbol: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? markets.filter((m) => `${m.symbol} ${m.name}`.toLowerCase().includes(q)) : markets;
  }, [markets, query]);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        className={cn(
          "flex h-10 shrink-0 items-center gap-2 rounded-md px-2 hover:bg-accent",
          focusRing,
        )}
        aria-label={`Market ${value.symbol}-PERP. Change market`}
      >
        <MarketIcon market={value} />
        <span className="text-[15px] font-semibold">{value.symbol}-PERP</span>
        <span className="rounded bg-accent px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          {value.maxLeverage}x
        </span>
        <ChevronDown className="h-4 w-4 text-muted-foreground" aria-hidden />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          className="z-50 w-[min(26rem,calc(100vw-1rem))] rounded-lg border border-border bg-popover p-2 shadow-xl"
        >
          <label className="mb-2 flex h-9 items-center gap-2 rounded-md border border-input px-2 focus-within:ring-2 focus-within:ring-ring">
            <Search className="h-4 w-4 text-muted-foreground" aria-hidden />
            <span className="sr-only">Search markets</span>
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search"
              autoComplete="off"
              className="h-full flex-1 bg-transparent text-[13px] outline-none"
            />
          </label>
          <table className="w-full text-[12px]">
            <thead>
              <tr className="text-left text-[11px] text-muted-foreground">
                <th className="px-2 py-1 font-normal">Market</th>
                <th className="px-2 py-1 text-right font-normal">Price</th>
                <th className="px-2 py-1 text-right font-normal">Max</th>
              </tr>
            </thead>
            <tbody>
              {list.map((m) => (
                <tr
                  key={m.symbol}
                  className={cn(
                    "cursor-pointer hover:bg-accent",
                    m.symbol === value.symbol && "bg-accent/60",
                  )}
                >
                  <td className="p-0" colSpan={3}>
                    <button
                      type="button"
                      onClick={() => {
                        onChange(m.symbol);
                        setOpen(false);
                        setQuery("");
                      }}
                      className={cn(
                        "grid h-10 w-full grid-cols-[1fr_auto_3rem] items-center gap-2 rounded px-2 text-left",
                        focusRing,
                      )}
                    >
                      <span className="flex items-center gap-2">
                        <span className="font-semibold">{m.symbol}-PERP</span>
                        <span className="text-muted-foreground">{m.name}</span>
                      </span>
                      <span className="text-right font-mono tabular-nums">
                        {formatPrice(markPriceUsd(m))}
                      </span>
                      <span className="text-right font-mono tabular-nums text-muted-foreground">
                        {m.maxLeverage}x
                      </span>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {list.length === 0 && (
            <p className="py-4 text-center text-[12px] text-muted-foreground">No market matches.</p>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function TickerBar({
  markets,
  market,
  onMarket,
  candles,
}: {
  markets: Market[];
  market: Market;
  onMarket?: (symbol: string) => void;
  candles: Candle[];
}) {
  // Hourly candles: the last 24 of them, or as many as there are.
  const stats = candleStats(candles);
  const window =
    stats && stats.sinceSeconds < 82_800
      ? `${Math.max(1, Math.round(stats.sinceSeconds / 3600))}h`
      : "24h";
  const tone = stats && stats.changePct >= 0 ? "text-long" : "text-short";
  return (
    <div className="scroll-thin flex h-14 items-center gap-6 overflow-x-auto border-b border-border bg-card px-2 md:px-3">
      {onMarket ? (
        <MarketMenu markets={markets} value={market} onChange={onMarket} />
      ) : (
        <span className="flex shrink-0 items-center gap-2 px-2">
          <MarketIcon market={market} />
          <span className="text-[15px] font-semibold">{market.symbol}-PERP</span>
        </span>
      )}
      <LivePrice market={market} />
      <Stat label={`${window} change`}>
        {stats ? (
          <span className={tone}>
            {formatUsd(stats.changeUsd, { sign: "always" })} (
            {formatPercent(stats.changePct, { sign: "always" })})
          </span>
        ) : (
          "--"
        )}
      </Stat>
      <Stat label={`${window} high`}>{stats ? formatPrice(stats.high) : "--"}</Stat>
      <Stat label={`${window} low`}>{stats ? formatPrice(stats.low) : "--"}</Stat>
      {stats?.volume != null && (
        <Stat label={`${window} volume`} info="Traded on Phoenix's market (display only).">
          {formatUsd(stats.volume, { context: "compact" })}
        </Stat>
      )}
      <Stat
        label="Max leverage"
        info="Phoenix's cap on this market. Your curve can never go above it."
      >
        {market.maxLeverage}x
      </Stat>
      <Stat label="Taker fee" info="Paid on every order, including each resize your curve makes.">
        {formatPercent(market.takerFeePpm / 10_000, { decimals: 3 })}
      </Stat>
      <Stat
        label="Funding"
        info={
          market.venue === "stub"
            ? "The simulated market charges no funding."
            : "Settled hourly into your position's equity on Phoenix."
        }
      >
        {market.venue === "stub" ? "0.0000%" : "Hourly"}
      </Stat>
      <Stat label="Venue">{market.venue === "stub" ? "Simulated" : "Phoenix"}</Stat>
    </div>
  );
}
