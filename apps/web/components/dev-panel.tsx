"use client";

import { FlaskConical, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { config } from "@/lib/config";
import { formatPrice } from "@/lib/format";
import { markPriceUsd } from "@/lib/market";
import { fetchJson } from "@/lib/rpc";

import { useSession, useVenue } from "./providers";
import { Button } from "./ui/button";
import { cn, focusRing } from "./ui/cn";

async function control(path: string, body: unknown) {
  return fetchJson(
    `${config.controlUrl}${path}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    30_000,
  );
}

/**
 * Local network only: move the simulated market and fund the wallet, so a
 * step down, a step up or a pullback can be watched end to end.
 */
export function DevPanel() {
  const { venue, refresh } = useVenue();
  const { address } = useSession();
  const [open, setOpen] = useState(false);
  const [symbol, setSymbol] = useState("SOL");
  const [busy, setBusy] = useState(false);
  if (!config.controlUrl) return null;
  const market = venue?.markets.find((m) => m.symbol === symbol) ?? venue?.markets[0];
  const price = market ? markPriceUsd(market) : 0;

  const move = async (factor: number) => {
    if (!market) return;
    setBusy(true);
    try {
      const usd = Number((price * factor).toFixed(4));
      await control("/price", { symbol: market.symbol, usd });
      refresh();
    } catch (error) {
      toast.error("Couldn't move the price", { description: (error as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const fund = async () => {
    if (!address) return;
    setBusy(true);
    try {
      await control("/fund", { wallet: address, sol: 10, usdc: 1_000 });
      toast.success("Wallet funded", { description: "10 SOL and 1,000 test USDC." });
    } catch (error) {
      toast.error("Couldn't fund the wallet", { description: (error as Error).message });
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(
          "fixed bottom-4 left-4 z-30 inline-flex h-11 items-center gap-2 rounded-full border border-border bg-card px-4 text-sm shadow-sm",
          focusRing,
        )}
      >
        <FlaskConical className="h-4 w-4" aria-hidden />
        Test controls
      </button>
    );
  }
  return (
    <section
      aria-label="Test controls"
      className="fixed bottom-4 left-4 z-30 w-[min(20rem,calc(100vw-2rem))] rounded-lg border border-border bg-card p-4 shadow-xl"
    >
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Test controls</h2>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Close test controls"
          onClick={() => setOpen(false)}
        >
          <X className="h-4 w-4" aria-hidden />
        </Button>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">
        Local network only. Moves the simulated market; the crank reacts within a few seconds.
      </p>
      <label className="mb-1 block text-xs font-medium" htmlFor="dev-market">
        Market
      </label>
      <select
        id="dev-market"
        value={market?.symbol ?? symbol}
        onChange={(e) => setSymbol(e.target.value)}
        className={cn(
          "mb-3 h-10 w-full rounded-md border border-input bg-background px-2 text-sm",
          focusRing,
        )}
      >
        {venue?.markets.map((m) => (
          <option key={m.symbol} value={m.symbol}>
            {m.symbol} {formatPrice(markPriceUsd(m), "compact")}
          </option>
        ))}
      </select>
      <div className="mb-3 grid grid-cols-4 gap-1">
        {[0.95, 0.99, 1.01, 1.05].map((factor) => (
          <Button
            key={factor}
            variant="outline"
            size="sm"
            disabled={busy || !market}
            onClick={() => move(factor)}
            aria-label={`Move ${market?.symbol ?? ""} ${factor > 1 ? "up" : "down"} ${Math.round(Math.abs(factor - 1) * 100)}%`}
            className="font-mono tabular-nums"
          >
            {factor > 1 ? "+" : "-"}
            {Math.round(Math.abs(factor - 1) * 100)}%
          </Button>
        ))}
      </div>
      <Button variant="secondary" className="w-full" disabled={busy || !address} onClick={fund}>
        {address ? "Get 1,000 test USDC + 10 SOL" : "Connect a wallet to get test funds"}
      </Button>
    </section>
  );
}
