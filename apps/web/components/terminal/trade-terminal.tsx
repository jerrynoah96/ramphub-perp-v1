"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { DEFAULT_SLIPPAGE_BPS, openTradeInstructions } from "@/lib/actions";
import { TIMEFRAMES } from "@/lib/candles";
import { formatLeverage, formatUsd, priceInputValue } from "@/lib/format";
import { priceDecimals } from "@/lib/market";
import { onboardForPolicy, onboardingMode } from "@/lib/phoenixVenue";
import { isRejection } from "@/lib/send";
import { curveOverlay } from "@/lib/overlay";
import { deriveTrade, parseUsd, suggestStopUsd, type Draft } from "@/lib/trade";

import { useSession, useVenue } from "../providers";
import { ConfirmDialog } from "../trade/confirm-dialog";
import { CurveEditor } from "../trade/curve-editor";
import { useAction } from "../use-action";
import { useBalances } from "../use-balances";
import { Button } from "../ui/button";
import { cn, focusRing } from "../ui/cn";
import { Skeleton } from "../ui/misc";
import { BottomPanel } from "./bottom-panel";
import { CandleChart, type ChartLine } from "./candle-chart";
import { GuidedTour, useTour } from "./guided-tour";
import { useFundingRate, useOrderBook } from "./use-market-data";
import { OrderTicket, type TicketInputs } from "./order-ticket";
import { TickerBar } from "./ticker-bar";
import { useCandles } from "./use-candles";

const GRID =
  "grid gap-px bg-border pb-12 lg:pb-0 lg:h-[calc(100dvh-3rem)] lg:grid-cols-[minmax(0,1fr)_340px] lg:grid-rows-[auto_minmax(0,1fr)_224px]";

export function TradeTerminal() {
  const router = useRouter();
  const { venue, error, refresh } = useVenue();
  const { address, signer } = useSession();
  const balances = useBalances(address, venue?.collateral.mint);
  const { run, pending } = useAction();
  const [settingUp, setSettingUp] = useState(false);
  const [apiOnboarding, setApiOnboarding] = useState(false);
  useEffect(() => {
    let cancelled = false;
    onboardingMode().then(
      (mode) => !cancelled && setApiOnboarding(mode === "api"),
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, []);
  const busy = pending || settingUp;

  const [inputs, setInputs] = useState<TicketInputs>({
    symbol: "SOL",
    side: "long",
    amount: "",
    leverage: 500,
    stop: null,
    takeProfit: "",
    style: "balanced",
    custom: null,
    slippageBps: DEFAULT_SLIPPAGE_BPS,
    orderType: "market",
    limit: "",
  });
  const [timeframe, setTimeframe] = useState<number>(3_600);
  const [editorOpen, setEditorOpen] = useState(0);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [probe, setProbe] = useState<bigint | null>(null);
  // Phones show the ticket or the chart, ticket first; larger screens show both.
  const [mobileView, setMobileView] = useState<"trade" | "chart">("trade");
  const tour = useTour();

  const market = venue?.markets.find((m) => m.symbol === inputs.symbol) ?? venue?.markets[0];
  const candles = useCandles(market?.symbol, timeframe);
  const hourly = useCandles(market?.symbol, 3_600);
  const book = useOrderBook(market);
  const fundingRate = useFundingRate(market);
  const set = (patch: Partial<TicketInputs>) => setInputs((current) => ({ ...current, ...patch }));

  // The React compiler memoises these.
  const suggestedStop =
    market && market.markPriceTicks > 0n
      ? suggestStopUsd(inputs.side, market, inputs.leverage)
      : null;
  const decimals = market ? priceDecimals(market) : 2;
  const stopText = inputs.stop ?? (suggestedStop ? priceInputValue(suggestedStop, decimals) : "");
  const draft: Draft = { ...inputs, stop: stopText };
  const view = market ? deriveTrade(draft, market) : null;
  const overlay =
    market && view?.params ? curveOverlay(view.params, market, market.markPriceTicks) : null;

  if (error && !venue) {
    return (
      <div
        role="alert"
        className="mx-auto mt-10 flex max-w-lg flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-5"
      >
        <p className="font-medium">Markets aren't loading</p>
        <p className="text-sm text-muted-foreground">{error}</p>
        <Button variant="secondary" className="self-start" onClick={refresh}>
          Try again
        </Button>
      </div>
    );
  }
  if (!venue || !market || !view) {
    return (
      <div className={GRID} aria-busy="true">
        <Skeleton className="h-14 rounded-none lg:col-start-1" />
        <Skeleton className="h-80 rounded-none lg:col-start-1 lg:h-auto" />
        <Skeleton className="h-40 rounded-none lg:col-start-1 lg:h-auto" />
        <Skeleton className="h-[32rem] rounded-none lg:col-start-2 lg:row-span-3 lg:row-start-1 lg:h-auto" />
      </div>
    );
  }

  const amountUsd = parseUsd(inputs.amount) ?? 0;

  // Stop and take-profit are draggable; checkpoints follow the curve.
  const drag: Partial<Record<string, (price: number) => void>> = {
    stop: (usd) => set({ stop: priceInputValue(usd, decimals) }),
    takeProfit: (usd) => set({ takeProfit: priceInputValue(usd, decimals) }),
  };
  let lines: ChartLine[];
  if (overlay) {
    lines = overlay.lines.map((l) => ({ ...l, onDrag: drag[l.id] }));
    if (view.limit !== null) {
      lines.push({
        id: "limit",
        price: view.entryUsd,
        kind: "entry",
        title: "Limit",
        onDrag: (usd) => set({ limit: priceInputValue(usd, decimals), stop: null }),
      });
    }
  } else {
    lines = [];
    const stopUsd = parseUsd(stopText);
    const tpUsd = parseUsd(inputs.takeProfit);
    if (stopUsd)
      lines.push({ id: "stop", price: stopUsd, kind: "stop", title: "Stop", onDrag: drag.stop });
    if (tpUsd)
      lines.push({
        id: "takeProfit",
        price: tpUsd,
        kind: "takeProfit",
        title: "TP",
        onDrag: drag.takeProfit,
      });
  }

  const openTrade = async () => {
    if (!address || !view.params) return;
    const built = await openTradeInstructions({
      owner: address,
      market,
      collateral: venue.collateral,
      params: view.params,
      amount: view.collateral,
      slippageBps: inputs.slippageBps,
      ...(view.limit !== null ? { limitPrice: view.limit } : {}),
    });
    // Phoenix's onboarding API sets up this trade's own trading account first
    // (the simulated venue needs none).
    if (signer && market.venue === "phoenix") {
      setSettingUp(true);
      const id = toast.loading("Setting up your Phoenix trading account", {
        description: "Confirm in your wallet.",
      });
      try {
        const signature = await onboardForPolicy({ market, authority: built.authority, signer });
        if (signature) toast.success("Trading account ready", { id, description: "Now opening." });
        else toast.dismiss(id);
      } catch (error) {
        if (isRejection(error)) {
          toast.message("Cancelled", { id, description: "Nothing was sent." });
        } else {
          toast.error("Couldn't set up your Phoenix trading account", {
            id,
            description: error instanceof Error ? error.message : String(error),
            duration: 12_000,
          });
        }
        return;
      } finally {
        setSettingUp(false);
      }
    }
    const sent = await run(async () => built.instructions, {
      pending: "Opening your protected trade",
      success: "Trade opened",
      failure: "Couldn't open the trade",
    });
    if (sent) {
      setReviewOpen(false);
      balances.refresh();
      router.push(`/positions/${built.policy}`);
    }
  };

  return (
    <div className={GRID}>
      <div className="min-w-0 lg:col-start-1 lg:row-start-1">
        <TickerBar
          markets={venue.markets}
          market={market}
          candles={hourly}
          book={book}
          onMarket={(symbol) =>
            set({
              symbol,
              stop: null,
              takeProfit: "",
              custom: null,
              style: inputs.style === "custom" ? "balanced" : inputs.style,
            })
          }
        />
      </div>

      <div
        role="tablist"
        aria-label="Show"
        className="grid grid-cols-2 gap-1 bg-card p-1.5 lg:hidden"
      >
        {(["trade", "chart"] as const).map((v) => (
          <button
            key={v}
            type="button"
            role="tab"
            aria-selected={mobileView === v}
            onClick={() => setMobileView(v)}
            className={cn(
              "h-9 rounded text-[13px] font-medium",
              focusRing,
              mobileView === v
                ? "bg-accent text-foreground shadow-[inset_0_0_0_1px_var(--border)]"
                : "text-muted-foreground",
            )}
          >
            {v === "trade" ? "Trade" : "Chart"}
          </button>
        ))}
      </div>

      <section
        aria-label={`${market.symbol} chart`}
        className={cn(
          "h-[340px] min-h-0 min-w-0 bg-card lg:col-start-1 lg:row-start-2 lg:block lg:h-auto",
          mobileView === "chart" ? "block" : "hidden",
        )}
      >
        <CandleChart
          candles={candles}
          lines={lines}
          bands={overlay?.bands ?? []}
          precision={decimals}
          timeframes={TIMEFRAMES}
          timeframe={timeframe}
          onTimeframe={setTimeframe}
          label={`${market.symbol} price with your stop, take-profit and leverage zones`}
          className="h-full"
          fitZones
        />
      </section>

      <aside
        aria-label="Order ticket"
        className={cn(
          "scroll-thin min-w-0 overflow-y-auto bg-card lg:col-start-2 lg:row-span-3 lg:row-start-1 lg:block",
          mobileView === "trade" ? "block" : "hidden",
        )}
      >
        <OrderTicket
          market={market}
          inputs={inputs}
          set={set}
          view={view}
          stopText={stopText}
          usdcBalance={balances.usdc}
          connected={Boolean(address)}
          busy={busy}
          onCustomize={() => setEditorOpen((n) => n + 1)}
          onReview={() => setReviewOpen(true)}
          onTour={tour.replay}
          fundingRate={fundingRate}
        />
      </aside>

      <div
        className={cn(
          "h-[300px] min-h-0 min-w-0 lg:col-start-1 lg:row-start-3 lg:block lg:h-auto",
          mobileView === "chart" ? "block" : "hidden",
        )}
      >
        <BottomPanel
          owner={address}
          markets={venue.markets}
          market={market}
          view={view}
          probe={probe}
          onProbe={setProbe}
          book={book}
        />
      </div>

      {editorOpen > 0 && view.params && (
        <CurveEditor
          key={editorOpen}
          open
          onOpenChange={(o) => !o && setEditorOpen(0)}
          draft={draft}
          market={market}
          initial={view.params}
          onApply={(custom) => set({ style: "custom", custom, leverage: custom.startMultiplier })}
        />
      )}
      <ConfirmDialog
        open={reviewOpen}
        onOpenChange={setReviewOpen}
        view={view}
        market={market}
        amountUsd={amountUsd}
        connected={Boolean(address)}
        busy={busy}
        onConfirm={openTrade}
        slippageBps={inputs.slippageBps}
        setsUpAccount={apiOnboarding && market.venue === "phoenix"}
      />
      {/* Phones: the worst case stays in view while scrolling the chart and ticket. */}
      <div
        data-testid="mobile-summary"
        className="fixed inset-x-0 bottom-0 z-20 flex h-12 items-center justify-between gap-3 border-t border-border bg-card/95 px-3 text-[12px] backdrop-blur lg:hidden"
      >
        <span className="font-mono tabular-nums text-muted-foreground">
          {inputs.side === "long" ? "Long" : "Short"} {formatLeverage(inputs.leverage)}
          {stopText ? ` · Stop $${stopText}` : ""}
        </span>
        <span className="flex items-center gap-1.5">
          <span className="text-muted-foreground">If your stop hits</span>
          <span className="font-mono font-semibold tabular-nums text-floor">
            {view.worstCaseUsd !== null ? `≈ ${formatUsd(view.worstCaseUsd)}` : "--"}
          </span>
        </span>
      </div>
      <GuidedTour open={tour.open && !reviewOpen && editorOpen === 0} onClose={tour.close} />
      <span className="sr-only" aria-live="polite">
        {view.worstCaseUsd !== null
          ? `If your stop hits, you leave with about ${formatUsd(view.worstCaseUsd)}.`
          : ""}
      </span>
    </div>
  );
}
