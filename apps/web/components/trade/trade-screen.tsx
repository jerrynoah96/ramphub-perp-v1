"use client";

import type { CurveParams, Side } from "@ramphub-perp/curve-math";
import { Check, ChevronLeft, ShieldAlert } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";

import { openTradeInstructions } from "@/lib/actions";
import { explainError } from "@/lib/explain";
import { formatLeverage, formatPrice, formatUsd, priceInputValue } from "@/lib/format";
import { usePriceHistory } from "@/lib/history";
import { marketRisk, markPriceUsd, priceDecimals, type Market } from "@/lib/market";
import { PRESET_LABELS, type PresetStyle } from "@/lib/presets";
import { deriveTrade, parseUsd, suggestStopUsd, type Draft, type DraftIssue } from "@/lib/trade";

import { CurveChart } from "../charts/curve-chart";
import { PriceChart, type PriceLine } from "../charts/price-chart";
import { useSession, useVenue } from "../providers";
import { useAction } from "../use-action";
import { useBalances } from "../use-balances";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { cn, focusRing } from "../ui/cn";
import { Field } from "../ui/field";
import { Info } from "../ui/info";
import { Skeleton } from "../ui/misc";
import { Segmented } from "../ui/segmented";
import { Slider } from "../ui/slider";
import { ConfirmDialog } from "./confirm-dialog";
import { CurveEditor } from "./curve-editor";
import { MarketPicker } from "./market-picker";
import { PresetPicker } from "./preset-picker";
import { WhatIf } from "./what-if";

type Step = 1 | 2 | 3;

const STEPS: { step: Step; label: string }[] = [
  { step: 1, label: "Market and size" },
  { step: 2, label: "Exits" },
  { step: 3, label: "Protection" },
];

/** The stop/take-profit text as typed, or `null` while it follows the suggestion. */
interface Inputs {
  symbol: string;
  side: Side;
  amount: string;
  leverage: number;
  stop: string | null;
  takeProfit: string;
  style: PresetStyle | "custom";
  custom: CurveParams | null;
}

function issueFor(issues: DraftIssue[], field: DraftIssue["field"]) {
  return issues.find((i) => i.field === field);
}

export function TradeScreen() {
  const router = useRouter();
  const { venue, error, refresh } = useVenue();
  const { address } = useSession();
  const balances = useBalances(address, venue?.collateral.mint);
  const { run, pending } = useAction();

  const [inputs, setInputs] = useState<Inputs>({
    symbol: "SOL",
    side: "long",
    amount: "",
    leverage: 500,
    stop: null,
    takeProfit: "",
    style: "balanced",
    custom: null,
  });
  const [step, setStep] = useState<Step>(1);
  const [editorOpen, setEditorOpen] = useState(0);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [probe, setProbe] = useState<bigint | null>(null);

  const market = venue?.markets.find((m) => m.symbol === inputs.symbol) ?? venue?.markets[0];
  const history = usePriceHistory(market?.symbol);
  const set = (patch: Partial<Inputs>) => setInputs((current) => ({ ...current, ...patch }));

  const suggestedStop = useMemo(
    () =>
      market && market.markPriceTicks > 0n
        ? suggestStopUsd(inputs.side, market, inputs.leverage)
        : null,
    [market, inputs.side, inputs.leverage],
  );
  const decimals = market ? priceDecimals(market) : 2;
  const stopText = inputs.stop ?? (suggestedStop ? priceInputValue(suggestedStop, decimals) : "");
  const draft = useMemo(
    (): Draft => ({
      symbol: inputs.symbol,
      side: inputs.side,
      amount: inputs.amount,
      leverage: inputs.leverage,
      stop: stopText,
      takeProfit: inputs.takeProfit,
      style: inputs.style,
      custom: inputs.custom,
    }),
    [inputs, stopText],
  );
  const view = useMemo(() => (market ? deriveTrade(draft, market) : null), [market, draft]);

  if (error && !venue) {
    return (
      <div
        role="alert"
        className="mx-auto flex max-w-lg flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-5"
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
      <div className="grid gap-6 lg:grid-cols-[1fr_24rem]" aria-busy="true">
        <Skeleton className="h-80" />
        <Skeleton className="h-[28rem]" />
      </div>
    );
  }

  const issues = view.issues;
  const amountIssue = issueFor(issues, "amount");
  const leverageIssue = issueFor(issues, "leverage");
  const stopIssue = issueFor(issues, "stop");
  const tpIssue = issueFor(issues, "takeProfit");
  const curveIssue = issueFor(issues, "curve");
  const amountUsd = parseUsd(inputs.amount) ?? 0;
  const priceUsd = markPriceUsd(market);
  const usdcShort = balances.usdc !== null && amountUsd > balances.usdc;

  const stepReady: Record<Step, boolean> = {
    1: !amountIssue && !(leverageIssue && step < 2) && !usdcShort,
    2: !stopIssue && !tpIssue && !leverageIssue,
    3: !curveIssue && !leverageIssue && view.params !== null,
  };

  const open = async () => {
    if (!address || !view.params) return;
    const built = await openTradeInstructions({
      owner: address,
      market,
      collateral: venue.collateral,
      params: view.params,
      amount: view.collateral,
    });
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

  // Lines and bands for the price chart.
  const lines: PriceLine[] = [];
  const stopUsd = parseUsd(stopText);
  const tpUsd = parseUsd(inputs.takeProfit);
  if (step >= 2 && stopUsd) {
    lines.push({
      usd: stopUsd,
      kind: "stop",
      label: "Stop",
      onMove: step === 2 ? (usd) => set({ stop: priceInputValue(usd, decimals) }) : undefined,
    });
  }
  if (step >= 2 && tpUsd) {
    lines.push({
      usd: tpUsd,
      kind: "takeProfit",
      label: "Take-profit",
      onMove: step === 2 ? (usd) => set({ takeProfit: priceInputValue(usd, decimals) }) : undefined,
    });
  }

  const worstCase = view.worstCaseUsd;
  const points = history.length ? history : [{ t: 0, usd: priceUsd }];

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_24rem]">
      {/* Visual: price on steps 1-2, the curve on step 3. */}
      <section aria-label="Preview" className="order-2 flex min-w-0 flex-col gap-4 lg:order-1">
        <Card className="p-4">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h1 className="text-xl font-semibold">
              {market.symbol}-PERP{" "}
              <span className="font-mono text-base font-normal tabular-nums text-muted-foreground">
                {formatPrice(priceUsd)}
              </span>
            </h1>
            <span className="text-xs text-muted-foreground">
              {step === 3
                ? "Leverage at each price"
                : step === 2
                  ? "Drag the lines or type below"
                  : "Live price"}
            </span>
          </div>
          {step === 3 && view.params ? (
            <CurveChart
              params={view.params}
              market={market}
              risk={marketRisk(market)}
              markPrice={market.markPriceTicks}
              probePrice={probe}
              violations={
                curveIssue?.field === "curve" && curveIssue.error.name === "UnsafeZone"
                  ? [curveIssue.error.violation]
                  : []
              }
            />
          ) : (
            <PriceChart
              points={points}
              lines={lines}
              height={260}
              label={`${market.symbol} price${step === 2 ? " with your stop and take-profit" : ""}`}
            />
          )}
        </Card>
        {step === 3 && view.params && (
          <WhatIf view={view} market={market} price={probe} onPrice={setProbe} />
        )}
      </section>

      {/* Ticket */}
      <Card className="order-1 flex flex-col lg:order-2">
        <ol className="flex border-b border-border text-xs" aria-label="Steps">
          {STEPS.map(({ step: s, label }) => {
            const reachable = s < step || (s === step + 1 && stepReady[step]);
            return (
              <li key={s} className="flex-1">
                <button
                  type="button"
                  disabled={!reachable && s !== step}
                  aria-current={s === step ? "step" : undefined}
                  onClick={() => setStep(s)}
                  className={cn(
                    "flex h-12 w-full items-center justify-center gap-1.5 px-1 transition-colors duration-150",
                    focusRing,
                    s === step
                      ? "font-semibold text-foreground shadow-[inset_0_-2px_0_var(--foreground)]"
                      : "text-muted-foreground",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "flex h-5 w-5 items-center justify-center rounded-full text-[10px]",
                      s < step
                        ? "bg-gain text-background"
                        : s === step
                          ? "bg-foreground text-background"
                          : "bg-muted",
                    )}
                  >
                    {s < step ? <Check className="h-3 w-3" /> : s}
                  </span>
                  <span className="hidden sm:inline">{label}</span>
                </button>
              </li>
            );
          })}
        </ol>

        <div className="flex flex-1 flex-col gap-5 p-4 md:p-5">
          {step === 1 && (
            <>
              <MarketPicker
                markets={venue.markets}
                value={market}
                onChange={(symbol) =>
                  set({
                    symbol,
                    stop: null,
                    takeProfit: "",
                    custom: null,
                    style: inputs.style === "custom" ? "balanced" : inputs.style,
                  })
                }
              />
              <Segmented
                label="Direction"
                value={inputs.side}
                onChange={(side) => set({ side, stop: null, takeProfit: "", custom: null })}
                options={[
                  { value: "long", label: "Long", activeClassName: "text-gain" },
                  { value: "short", label: "Short", activeClassName: "text-loss" },
                ]}
              />
              <Field
                label="Amount"
                prefix="$"
                suffix="USDC"
                inputMode="decimal"
                autoComplete="off"
                placeholder="100"
                value={inputs.amount}
                onChange={(e) => set({ amount: e.target.value })}
                error={
                  inputs.amount && amountIssue?.field === "amount"
                    ? amountIssue.message
                    : usdcShort
                      ? "More than your balance."
                      : undefined
                }
                hint={
                  balances.usdc !== null
                    ? `Balance: ${balances.usdc.toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC`
                    : "Your collateral stays in the trade until you close."
                }
                labelAction={
                  balances.usdc ? (
                    <button
                      type="button"
                      className={cn("rounded px-1 text-xs font-medium text-protect", focusRing)}
                      onClick={() => set({ amount: String(Math.floor(balances.usdc!)) })}
                    >
                      Max
                    </button>
                  ) : undefined
                }
              />
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1 text-sm font-medium">
                    Starting leverage
                    <Info label="Starting leverage">
                      How many times your money the position is worth when it opens. Your curve then
                      moves it down as price goes against you and up as it goes your way.
                    </Info>
                  </span>
                  <span className="font-mono text-lg font-semibold tabular-nums">
                    {formatLeverage(inputs.leverage)}
                  </span>
                </div>
                <Slider
                  label="Starting leverage"
                  value={inputs.leverage}
                  min={100}
                  max={market.maxLeverage * 100}
                  step={50}
                  valueText={formatLeverage(inputs.leverage)}
                  onChange={(leverage) => set({ leverage })}
                />
                <p className="text-xs text-muted-foreground">
                  {amountUsd > 0
                    ? `A ${formatUsd(view.positionUsd)} position.`
                    : `Up to ${market.maxLeverage}x on ${market.symbol}.`}
                </p>
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <Field
                label={
                  <span className="flex items-center gap-1">
                    Stop-loss
                    <Info label="Stop-loss">
                      Rests on the exchange and closes everything at this price, even if no one ever
                      rebalances your position.
                    </Info>
                  </span>
                }
                prefix="$"
                inputMode="decimal"
                autoComplete="off"
                value={stopText}
                onChange={(e) => set({ stop: e.target.value })}
                error={stopIssue?.field === "stop" ? stopIssue.message : undefined}
                hint={
                  inputs.stop === null
                    ? "Suggested for your leverage. Change it if you like."
                    : undefined
                }
                labelAction={
                  stopIssue?.field === "stop" && stopIssue.fix ? (
                    <button
                      type="button"
                      className={cn("rounded px-1 text-xs font-medium text-protect", focusRing)}
                      onClick={() => set({ stop: null })}
                    >
                      {stopIssue.fix.label}
                    </button>
                  ) : undefined
                }
              />
              <Field
                label={
                  <span className="flex items-center gap-1">
                    Take-profit{" "}
                    <span className="font-normal text-muted-foreground">(optional)</span>
                  </span>
                }
                prefix="$"
                inputMode="decimal"
                autoComplete="off"
                placeholder="None"
                value={inputs.takeProfit}
                onChange={(e) => set({ takeProfit: e.target.value })}
                error={tpIssue?.field === "takeProfit" ? tpIssue.message : undefined}
                labelAction={
                  tpIssue?.field === "takeProfit" && tpIssue.fix ? (
                    <button
                      type="button"
                      className={cn("rounded px-1 text-xs font-medium text-protect", focusRing)}
                      onClick={() =>
                        set({
                          takeProfit:
                            tpIssue.fix!.usd === null
                              ? ""
                              : priceInputValue(tpIssue.fix!.usd, decimals),
                        })
                      }
                    >
                      {tpIssue.fix.label}
                    </button>
                  ) : undefined
                }
              />
            </>
          )}

          {step === 3 && (
            <PresetPicker
              inputs={
                view.params
                  ? {
                      side: inputs.side,
                      entry: view.entry,
                      stop: view.params.stopPrice,
                      takeProfit: view.params.takeProfitPrice,
                      startMultiplier: inputs.leverage,
                      risk: marketRisk(market),
                    }
                  : null
              }
              market={market}
              value={inputs.style}
              onChange={(style) => set({ style, custom: null })}
              onCustomize={() => setEditorOpen((n) => n + 1)}
            />
          )}

          {leverageIssue?.field === "leverage" && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm"
            >
              <p className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
                {leverageIssue.message}
              </p>
              {leverageIssue.fix && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="self-start"
                  onClick={() => set({ leverage: leverageIssue.fix!.leverage })}
                >
                  {leverageIssue.fix.label}
                </Button>
              )}
            </div>
          )}
          {step === 3 && curveIssue?.field === "curve" && view.params && (
            <CurveProblem
              error={curveIssue.error}
              params={view.params}
              market={market}
              onFix={(custom) => set({ style: "custom", custom })}
            />
          )}

          {/* Always visible: the worst case. */}
          <div className="mt-auto flex flex-col gap-3 border-t border-border pt-4">
            <div className="flex items-baseline justify-between gap-2" data-testid="worst-case">
              <span className="flex items-center gap-1 text-sm text-muted-foreground">
                If your stop hits
                <Info label="If your stop hits">
                  What you'd get back if price went straight to your stop, stepping down along your
                  curve on the way, after estimated fees.
                </Info>
              </span>
              <span className="font-mono text-xl font-semibold tabular-nums">
                {worstCase !== null ? `≈ ${formatUsd(worstCase)}` : "--"}
              </span>
            </div>
            {worstCase !== null && view.normalAtStopUsd !== null && (
              <p className="text-xs text-muted-foreground">
                A normal {formatLeverage(inputs.leverage)} perp would leave{" "}
                {view.normalAtStopUsd <= 0
                  ? "nothing (liquidated)"
                  : `about ${formatUsd(view.normalAtStopUsd)}`}
                .
              </p>
            )}
            <div className="flex gap-2">
              {step > 1 && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Back"
                  onClick={() => setStep((s) => (s - 1) as Step)}
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden />
                </Button>
              )}
              {step < 3 ? (
                <Button
                  className="flex-1"
                  size="lg"
                  disabled={!stepReady[step]}
                  onClick={() => setStep((s) => (s + 1) as Step)}
                >
                  Continue
                </Button>
              ) : (
                <Button
                  className="flex-1"
                  size="lg"
                  disabled={!stepReady[3] || !stepReady[1]}
                  onClick={() => setReviewOpen(true)}
                >
                  Review {inputs.style === "custom" ? "your curve" : PRESET_LABELS[inputs.style]}
                </Button>
              )}
            </div>
          </div>
        </div>
      </Card>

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
        busy={pending}
        onConfirm={open}
      />
      <span className="sr-only" aria-live="polite">
        {worstCase !== null
          ? `If your stop hits, you leave with about ${formatUsd(worstCase)}.`
          : ""}
      </span>
    </div>
  );
}

function CurveProblem({
  error,
  params,
  market,
  onFix,
}: {
  error: Parameters<typeof explainError>[0];
  params: CurveParams;
  market: Market;
  onFix: (params: CurveParams) => void;
}) {
  const explanation = explainError(error, params, market);
  return (
    <div
      role="alert"
      className="flex flex-col gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm"
    >
      <p className="font-medium">{explanation.title}</p>
      <p className="text-xs text-muted-foreground">{explanation.detail}</p>
      {explanation.fix && (
        <Button
          size="sm"
          variant="secondary"
          className="self-start"
          onClick={() => onFix(explanation.fix!.apply(params))}
        >
          {explanation.fix.label}
        </Button>
      )}
    </div>
  );
}
