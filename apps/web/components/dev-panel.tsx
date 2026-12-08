"use client";

import { ExternalLink, FlaskConical, X } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";

import { config, DEVNET_SOL_FAUCET_URL } from "@/lib/config";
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

type Modes = Record<string, "live" | "manual">;

/**
 * Local network only. The simulated markets follow Phoenix's live price;
 * moving one here holds it at that price (manual) until it is handed back,
 * so a step down, a step up or a pullback can be forced and watched end to
 * end. Also funds the wallet.
 */
/**
 * `?demo` hides the panel in this tab (remembered until the tab closes), for
 * recording a demo: drive prices from another tab instead.
 */
function readDemo(): boolean {
  try {
    if (new URLSearchParams(window.location.search).has("demo")) {
      sessionStorage.setItem("bp-demo", "1");
    }
    return sessionStorage.getItem("bp-demo") === "1";
  } catch {
    // Storage blocked: show the panel.
    return false;
  }
}

const noSubscription = () => () => undefined;

function useDemoMode(): boolean {
  return useSyncExternalStore(noSubscription, readDemo, () => false);
}

export function DevPanel() {
  const { venue, refresh } = useVenue();
  const { address } = useSession();
  const demo = useDemoMode();
  const [open, setOpen] = useState(false);
  const [symbol, setSymbol] = useState("SOL");
  const [busy, setBusy] = useState(false);
  const [modes, setModes] = useState<Modes>({});
  useEffect(() => {
    if (!open || !config.controlUrl) return;
    let cancelled = false;
    const load = () =>
      fetchJson<Modes>(`${config.controlUrl}/modes`).then(
        (next) => !cancelled && setModes(next),
        () => undefined,
      );
    void load();
    const timer = setInterval(load, 3_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [open]);
  if (!config.controlUrl || demo) return null;
  const market = venue?.markets.find((m) => m.symbol === symbol) ?? venue?.markets[0];
  const price = market ? markPriceUsd(market) : 0;

  const move = async (factor: number) => {
    if (!market) return;
    setBusy(true);
    try {
      const usd = Number((price * factor).toFixed(4));
      await control("/price", { symbol: market.symbol, usd });
      setModes((m) => ({ ...m, [market.symbol]: "manual" }));
      refresh();
    } catch (error) {
      toast.error("Couldn't move the price", { description: (error as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const followLive = async () => {
    if (!market) return;
    setBusy(true);
    try {
      setModes((await control("/live", { symbol: market.symbol })) as Modes);
      refresh();
    } catch (error) {
      toast.error("Couldn't switch back to the live price", {
        description: (error as Error).message,
      });
    } finally {
      setBusy(false);
    }
  };
  const mode = market ? modes[market.symbol] : undefined;
  const devnet = config.cluster === "devnet";

  const fund = async () => {
    if (!address) return;
    setBusy(true);
    try {
      // The devnet demo's faucet mints test USDC only; SOL comes from
      // Solana's devnet faucet (D-065).
      const sent = (await control(
        "/fund",
        devnet ? { wallet: address, usdc: 1_000 } : { wallet: address, sol: 10, usdc: 1_000 },
      )) as { sol?: number; usdc?: number };
      const usdc = `${(sent.usdc ?? 0).toLocaleString("en-US")} test USDC`;
      toast.success("Wallet funded", {
        description: sent.sol ? `${sent.sol.toLocaleString("en-US")} SOL and ${usdc}.` : `${usdc}.`,
      });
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
          "fixed bottom-16 left-4 z-30 inline-flex lg:bottom-4 h-11 items-center gap-2 rounded-full border border-border bg-card px-4 text-sm shadow-sm",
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
      className="fixed bottom-16 left-4 z-30 lg:bottom-4 w-[min(20rem,calc(100vw-2rem))] rounded-lg border border-border bg-card p-4 shadow-xl"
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
        {config.cluster === "devnet"
          ? "Devnet demo: test money, simulated exchange. Markets follow Phoenix's live price; a move here holds the market at your price for everyone, for up to 10 minutes or until you switch it back. The crank reacts within a few seconds."
          : "Local network only. Markets follow Phoenix's live price; a move here holds the market at your price until you switch it back. The crank reacts within a few seconds."}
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
      {mode && (
        <div className="mb-3 flex items-center justify-between gap-2 text-xs">
          <span className="flex items-center gap-1.5">
            <span
              aria-hidden
              className={cn("h-1.5 w-1.5 rounded-full", mode === "live" ? "bg-long" : "bg-floor")}
            />
            {mode === "live" ? "Following the live price" : "Held at your price"}
          </span>
          {mode === "manual" && (
            <Button variant="ghost" size="sm" className="h-7" disabled={busy} onClick={followLive}>
              Back to live
            </Button>
          )}
        </div>
      )}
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
        {!address
          ? "Connect a wallet to get test funds"
          : devnet
            ? "Get 1,000 test USDC"
            : "Get 1,000 test USDC + 10 SOL"}
      </Button>
      {devnet && (
        <p className="mt-2 text-xs text-muted-foreground">
          You also need a little devnet SOL for fees (0.05 is enough).{" "}
          <a
            href={DEVNET_SOL_FAUCET_URL}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(
              "inline-flex items-center gap-1 text-foreground underline underline-offset-2",
              focusRing,
            )}
          >
            Get it free from Solana&apos;s faucet
            <ExternalLink className="h-3 w-3" aria-hidden />
          </a>
        </p>
      )}
    </section>
  );
}
