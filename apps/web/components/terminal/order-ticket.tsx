"use client";

import type { CurveParams } from "@ramphub-perp/curve-math";
import { MessageSquareText, RotateCcw, ShieldAlert, SlidersHorizontal } from "lucide-react";
import { useId, useState } from "react";

import { explainError } from "@/lib/explain";
import {
  formatAssetAmount,
  formatLeverage,
  formatPercent,
  formatPrice,
  formatUsd,
  priceInputValue,
} from "@/lib/format";
import { curveSteps, fundingPerDayUsd } from "@/lib/insights";
import { marketRisk, markPriceUsd, priceDecimals, type Market } from "@/lib/market";
import { PRESET_LABELS, PRESET_SHAPES, PRESET_STYLES, type PresetStyle } from "@/lib/presets";
import { parseUsd, suggestLimitUsd, type DraftIssue, type TradeView } from "@/lib/trade";

import { CurveChart } from "../charts/curve-chart";
import { WalletButton } from "../wallet-button";
import { Button } from "../ui/button";
import { cn, focusRing } from "../ui/cn";
import { Info } from "../ui/info";
import { Slider } from "../ui/slider";
import { IntentBox } from "./intent-box";

export interface TicketInputs {
  symbol: string;
  side: "long" | "short";
  amount: string;
  leverage: number;
  /** `null` while the stop follows the suggestion. */
  stop: string | null;
  takeProfit: string;
  style: PresetStyle | "custom";
  custom: CurveParams | null;
  /** Price protection on the opening and every resize, in bps (at most 3%). */
  slippageBps: number;
  /** `limit`: wait for a better price (D-052). */
  orderType: "market" | "limit";
  /** The limit price as typed. */
  limit: string;
}

/** The slippage choices; the program caps a trade's at 3% (D-049). */
export const SLIPPAGE_CHOICES = [50, 100, 200, 300] as const;

const linkButton = cn(
  "rounded px-1 text-[11px] font-medium text-protect hover:underline",
  focusRing,
);

function TicketField({
  label,
  info,
  value,
  onChange,
  suffix,
  hint,
  error,
  action,
  placeholder,
  fix,
}: {
  label: string;
  info?: string;
  value: string;
  onChange: (value: string) => void;
  suffix?: React.ReactNode;
  hint?: React.ReactNode;
  error?: string;
  action?: React.ReactNode;
  placeholder?: string;
  /** A one-click fix shown with the error. */
  fix?: { label: string; apply: () => void };
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1">
          <label htmlFor={id} className="text-[12px] text-muted-foreground">
            {label}
          </label>
          {info && <Info label={label}>{info}</Info>}
        </span>
        {action}
      </div>
      <div
        className={cn(
          "flex h-10 items-center gap-2 rounded-md border bg-background px-2.5 focus-within:border-ring",
          error ? "border-destructive" : "border-input",
        )}
      >
        <input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          value={value}
          placeholder={placeholder}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-e` : hint ? `${id}-h` : undefined}
          onChange={(e) => onChange(e.target.value)}
          className="h-full min-w-0 flex-1 bg-transparent text-right font-mono text-[14px] tabular-nums outline-none placeholder:text-muted-foreground/60"
        />
        {suffix && <span className="shrink-0 text-[12px] text-muted-foreground">{suffix}</span>}
      </div>
      {error ? (
        <div className="flex flex-col items-start gap-1">
          <p id={`${id}-e`} role="alert" className="text-[11px] leading-4 text-destructive">
            {error}
          </p>
          {fix && (
            <button type="button" className={linkButton} onClick={fix.apply}>
              {fix.label}
            </button>
          )}
        </div>
      ) : hint ? (
        <p id={`${id}-h`} className="text-[11px] text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

function Row({
  label,
  value,
  info,
  tone,
}: {
  label: string;
  value: React.ReactNode;
  info?: string;
  tone?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-2 py-0.5 text-[12px]">
      <span className="flex items-center gap-1 text-muted-foreground">
        {label}
        {info && <Info label={label}>{info}</Info>}
      </span>
      <span className={cn("font-mono tabular-nums", tone)}>{value}</span>
    </div>
  );
}

export function OrderTicket({
  market,
  inputs,
  set,
  view,
  stopText,
  usdcBalance,
  connected,
  busy,
  onCustomize,
  onReview,
  onTour,
  fundingRate = null,
}: {
  market: Market;
  inputs: TicketInputs;
  set: (patch: Partial<TicketInputs>) => void;
  view: TradeView;
  stopText: string;
  usdcBalance: number | null;
  connected: boolean;
  busy: boolean;
  /** Phoenix's latest hourly funding rate, percent. */
  fundingRate?: number | null;
  onCustomize: () => void;
  onReview: () => void;
  /** Shows the guided tour again. */
  onTour?: () => void;
}) {
  const long = inputs.side === "long";
  const [describing, setDescribing] = useState(false);
  const issue = (field: DraftIssue["field"]) => view.issues.find((i) => i.field === field);
  const amountIssue = issue("amount");
  const stopIssue = issue("stop");
  const tpIssue = issue("takeProfit");
  const leverageIssue = issue("leverage");
  const curveIssue = issue("curve");
  const limitIssue = issue("limit");
  const isLimit = inputs.orderType === "limit";
  const limitDistance = isLimit
    ? ((view.entryUsd - markPriceUsd(market)) / markPriceUsd(market)) * 100
    : null;
  const amountUsd = parseUsd(inputs.amount) ?? 0;
  const priceUsd = markPriceUsd(market);
  const decimals = priceDecimals(market);
  const short = usdcBalance !== null && amountUsd > usdcBalance;
  const distance = (text: string) => {
    const usd = parseUsd(text);
    if (!usd) return null;
    return ((usd - priceUsd) / priceUsd) * 100;
  };
  const stopDistance = distance(stopText);
  const tpDistance = distance(inputs.takeProfit);
  const ready = connected && view.issues.length === 0 && !short && view.params !== null;
  const blocker = !connected
    ? null
    : amountIssue?.field === "amount"
      ? amountIssue.message
      : short
        ? "More than your USDC balance"
        : (limitIssue?.field === "limit" && limitIssue.message) ||
          (stopIssue?.field === "stop" && stopIssue.message) ||
          (tpIssue?.field === "takeProfit" && tpIssue.message) ||
          (leverageIssue?.field === "leverage" && leverageIssue.message) ||
          (curveIssue?.field === "curve" &&
            view.params &&
            explainError(curveIssue.error, view.params, market).title) ||
          null;
  const marks = [1, 5, 10, 15, 20, 25, 30, 40].filter((m) => m <= market.maxLeverage);
  if (marks.at(-1) !== market.maxLeverage) marks.push(market.maxLeverage);

  return (
    <div className="flex flex-col gap-3 p-3">
      <div
        role="radiogroup"
        aria-label="Direction"
        className="grid grid-cols-2 gap-1 rounded-md bg-background p-1"
      >
        {(["long", "short"] as const).map((side) => (
          <button
            key={side}
            type="button"
            role="radio"
            aria-checked={inputs.side === side}
            onClick={() =>
              set({
                side,
                stop: null,
                takeProfit: "",
                limit:
                  inputs.orderType === "limit"
                    ? priceInputValue(suggestLimitUsd(side, market), decimals)
                    : "",
                custom: null,
                style: inputs.style === "custom" ? "balanced" : inputs.style,
              })
            }
            className={cn(
              "h-9 rounded text-[13px] font-semibold transition-colors duration-150",
              focusRing,
              inputs.side === side
                ? side === "long"
                  ? "bg-long text-background"
                  : "bg-short text-background"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {side === "long" ? "Long" : "Short"}
          </button>
        ))}
      </div>

      <div
        role="radiogroup"
        aria-label="Order type"
        className="grid grid-cols-2 gap-1 rounded-md bg-background p-1"
      >
        {(["market", "limit"] as const).map((type) => (
          <button
            key={type}
            type="button"
            role="radio"
            aria-checked={inputs.orderType === type}
            onClick={() =>
              set({
                orderType: type,
                stop: null,
                // A first limit 1% better than the price now.
                ...(type === "limit" && !inputs.limit
                  ? { limit: priceInputValue(suggestLimitUsd(inputs.side, market), decimals) }
                  : {}),
              })
            }
            className={cn(
              "h-8 rounded text-[12px] font-medium transition-colors duration-150",
              focusRing,
              inputs.orderType === type
                ? "bg-accent text-foreground shadow-[inset_0_0_0_1px_var(--border)]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {type === "market" ? "Market" : "Limit"}
          </button>
        ))}
      </div>

      {isLimit && (
        <TicketField
          label="Limit price"
          info={`The trade waits until ${market.symbol} ${long ? "falls" : "rises"} to this price, then opens with your curve, never at a worse price. Your money goes in now; cancel any time to get it back.`}
          value={inputs.limit}
          onChange={(limit) => set({ limit, stop: null })}
          placeholder="Price"
          hint={
            limitDistance !== null && view.limit !== null ? (
              <span className="text-muted-foreground">
                {formatPercent(limitDistance, { sign: "always" })} from now
              </span>
            ) : undefined
          }
          error={inputs.limit && limitIssue?.field === "limit" ? limitIssue.message : undefined}
          fix={
            limitIssue?.field === "limit" && limitIssue.fix
              ? {
                  label: `Use ${formatPrice(limitIssue.fix.usd)}`,
                  apply: () =>
                    set({ limit: priceInputValue(limitIssue.fix!.usd, decimals), stop: null }),
                }
              : undefined
          }
        />
      )}

      <Row
        label="Available"
        value={
          usdcBalance === null
            ? "--"
            : `${usdcBalance.toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC`
        }
      />

      <TicketField
        label="Amount"
        info="USDC you put in. It stays in the trade as collateral until you close."
        value={inputs.amount}
        onChange={(amount) => set({ amount })}
        suffix="USDC"
        placeholder="0.00"
        error={
          inputs.amount && amountIssue?.field === "amount"
            ? amountIssue.message
            : short
              ? `More than your ${formatUsd(usdcBalance!)} balance. Lower it, or use all of it.`
              : undefined
        }
        fix={
          inputs.amount && amountIssue?.field === "amount" && amountIssue.fix
            ? {
                label: amountIssue.fix.label,
                apply: () => set({ amount: String(amountIssue.fix!.usd) }),
              }
            : short
              ? {
                  label: `Use ${formatUsd(usdcBalance!)}`,
                  apply: () => set({ amount: String(Math.floor(usdcBalance! * 100) / 100) }),
                }
              : undefined
        }
      />
      {usdcBalance ? (
        <div className="grid grid-cols-4 gap-1" aria-label="Share of balance">
          {[25, 50, 75, 100].map((pct) => (
            <button
              key={pct}
              type="button"
              onClick={() =>
                set({ amount: String(Math.floor(((usdcBalance * pct) / 100) * 100) / 100) })
              }
              className={cn(
                "h-7 rounded border border-border font-mono text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground",
                focusRing,
              )}
            >
              {pct === 100 ? "Max" : `${pct}%`}
            </button>
          ))}
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1 text-[12px] text-muted-foreground">
            Leverage
            <Info label="Leverage">
              Starting leverage. Your curve moves it down as price goes against you and up as it
              goes your way.
            </Info>
          </span>
          <span className="rounded border border-border px-2 py-0.5 font-mono text-[13px] font-semibold tabular-nums">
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
          className="h-8"
        />
        <div className="relative h-4 font-mono text-[10px] text-muted-foreground" aria-hidden>
          {marks.map((m) => (
            <button
              key={m}
              type="button"
              tabIndex={-1}
              onClick={() => set({ leverage: m * 100 })}
              className={cn(
                "absolute hover:text-foreground",
                m === 1 ? "" : m === marks.at(-1) ? "-translate-x-full" : "-translate-x-1/2",
              )}
              style={{ left: `${((m - 1) / (market.maxLeverage - 1)) * 100}%` }}
            >
              {m}x
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2" data-tour="floor">
        <TicketField
          label="Stop-loss"
          info="Rests on the exchange and closes everything at this price, even if no one ever rebalances."
          value={stopText}
          onChange={(stop) => set({ stop })}
          hint={
            stopDistance !== null ? (
              <span className="text-floor">{formatPercent(stopDistance, { sign: "always" })}</span>
            ) : undefined
          }
          error={stopIssue?.field === "stop" ? stopIssue.message : undefined}
          fix={
            stopIssue?.field === "stop" && stopIssue.fix
              ? {
                  label: `Use ${formatPrice(stopIssue.fix.usd)}`,
                  apply: () => set({ stop: priceInputValue(stopIssue.fix!.usd, decimals) }),
                }
              : undefined
          }
          action={
            inputs.stop !== null ? (
              <button
                type="button"
                className={linkButton}
                onClick={() => set({ stop: null })}
                aria-label="Use the suggested stop"
              >
                <RotateCcw className="h-3 w-3" aria-hidden />
              </button>
            ) : undefined
          }
        />
        <TicketField
          label="Take-profit"
          info="Optional. Closes everything in profit at this price."
          value={inputs.takeProfit}
          onChange={(takeProfit) => set({ takeProfit })}
          placeholder="None"
          hint={
            tpDistance !== null ? (
              <span className="text-floor">{formatPercent(tpDistance, { sign: "always" })}</span>
            ) : undefined
          }
          error={tpIssue?.field === "takeProfit" ? tpIssue.message : undefined}
          fix={
            tpIssue?.field === "takeProfit" && tpIssue.fix
              ? {
                  label: tpIssue.fix.label,
                  apply: () =>
                    set({
                      takeProfit:
                        tpIssue.fix!.usd === null
                          ? ""
                          : priceInputValue(tpIssue.fix!.usd, decimals),
                    }),
                }
              : undefined
          }
        />
      </div>

      <div className="flex flex-col gap-1.5" data-tour="curve">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1 text-[12px] text-muted-foreground">
            Protection
            <Info label="Protection">
              How hard your leverage steps down on the way to your stop, and up as you're proven
              right.
            </Info>
          </span>
          <span className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setDescribing((d) => !d)}
              aria-expanded={describing}
              className={cn(linkButton, "inline-flex items-center gap-1")}
            >
              <MessageSquareText className="h-3 w-3" aria-hidden />
              Describe it
            </button>
            <button
              type="button"
              onClick={onCustomize}
              data-tour="customize"
              className={cn(linkButton, "inline-flex items-center gap-1")}
            >
              <SlidersHorizontal className="h-3 w-3" aria-hidden />
              {inputs.style === "custom" ? "Edit curve" : "Customize"}
            </button>
          </span>
        </div>
        {describing && (
          <IntentBox market={market} inputs={inputs} view={view} stopText={stopText} set={set} />
        )}
        <div
          role="radiogroup"
          aria-label="Protection style"
          className="grid grid-cols-3 gap-1 rounded-md bg-background p-1"
        >
          {PRESET_STYLES.map((style) => (
            <button
              key={style}
              type="button"
              role="radio"
              aria-checked={inputs.style === style}
              title={PRESET_SHAPES[style].summary}
              onClick={() => set({ style, custom: null })}
              className={cn(
                "h-8 rounded text-[12px] font-medium transition-colors duration-150",
                focusRing,
                inputs.style === style
                  ? "bg-accent text-foreground shadow-[inset_0_0_0_1px_var(--border)]"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {PRESET_LABELS[style]}
            </button>
          ))}
        </div>
        {view.params && (
          <button
            type="button"
            onClick={onCustomize}
            aria-label="Open the curve editor"
            className={cn(
              "rounded-md border border-border bg-background px-1 pt-1 hover:border-ring",
              focusRing,
            )}
          >
            <CurveChart
              compact
              params={view.params}
              market={market}
              risk={marketRisk(market)}
              markPrice={market.markPriceTicks}
              height={64}
              label="Your leverage curve"
            />
          </button>
        )}
        {view.params && curveSteps(view.params).length > 0 ? (
          <ul aria-label="Your curve's steps" className="flex flex-wrap gap-1">
            {curveSteps(view.params).map((step) => (
              <li
                key={step}
                className={cn(
                  "rounded border px-1.5 py-0.5 font-mono text-[11px] tabular-nums",
                  step.startsWith("-") === long
                    ? "border-protect/30 text-protect"
                    : "border-boost/30 text-boost",
                )}
              >
                {step}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[11px] leading-4 text-muted-foreground">
            No steps: your leverage stays as it is until you close, like a normal trade.
          </p>
        )}
      </div>

      {(leverageIssue?.field === "leverage" || curveIssue?.field === "curve") && (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-[12px]"
        >
          <p className="flex items-start gap-1.5">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden />
            {leverageIssue?.field === "leverage"
              ? leverageIssue.message
              : curveIssue?.field === "curve" && view.params
                ? explainError(curveIssue.error, view.params, market).detail
                : null}
          </p>
          {leverageIssue?.field === "leverage" && leverageIssue.fix && (
            <Button
              size="sm"
              variant="secondary"
              className="h-7 self-start text-[12px]"
              onClick={() => set({ leverage: leverageIssue.fix!.leverage })}
            >
              {leverageIssue.fix.label}
            </Button>
          )}
          {curveIssue?.field === "curve" &&
            view.params &&
            explainError(curveIssue.error, view.params, market).fix && (
              <Button
                size="sm"
                variant="secondary"
                className="h-7 self-start text-[12px]"
                onClick={() =>
                  set({
                    style: "custom",
                    custom: explainError(curveIssue.error, view.params!, market).fix!.apply(
                      view.params!,
                    ),
                  })
                }
              >
                {explainError(curveIssue.error, view.params, market).fix!.label}
              </Button>
            )}
        </div>
      )}

      <div className="flex flex-col border-t border-border pt-2">
        <Row
          label="Position size"
          value={
            amountUsd
              ? `${formatUsd(view.positionUsd)} · ${formatAssetAmount(view.positionUnits, market.symbol, priceUsd, "compact")}`
              : "--"
          }
        />
        <Row
          label={isLimit ? "Opens at" : "Entry"}
          value={
            isLimit
              ? view.limit !== null
                ? formatUsd(view.entryUsd)
                : "--"
              : `≈ ${formatUsd(priceUsd)}`
          }
          info={
            isLimit
              ? "Your limit price. It opens no worse than this, and only when someone sells (or buys, for a short) at it."
              : `Fills near the current price, or not at all if price moves more than ${formatPercent(inputs.slippageBps / 100, { decimals: 1 })} first.`
          }
        />
        <Row
          label="Liquidation"
          value={view.liquidationUsd !== null ? `≈ ${formatPrice(view.liquidationUsd)}` : "--"}
          info="Where the exchange would close the opening position. Your stop always sits before it, and stepping down moves it further away."
        />
        <div data-testid="worst-case" data-tour="worst-case">
          <Row
            label="If your stop hits"
            value={view.worstCaseUsd !== null ? `≈ ${formatUsd(view.worstCaseUsd)}` : "--"}
            tone="text-floor font-semibold"
            info="What you'd get back if price went straight to your stop, stepping down along your curve, after estimated fees."
          />
        </div>
        <Row
          label="Normal perp at stop"
          value={
            view.normalAtStopUsd === null
              ? "--"
              : view.normalAtStopUsd <= 0
                ? "Liquidated"
                : `≈ ${formatUsd(view.normalAtStopUsd)}`
          }
          tone="text-muted-foreground"
          info="The same trade with fixed leverage and no curve."
        />
        <Row
          label="Fee"
          value={amountUsd ? formatUsd(view.openFeeUsd) : "--"}
          info="Taker fee on opening."
        />
        <Row
          label="Funding"
          value={
            !amountUsd || fundingRate === null
              ? "--"
              : (() => {
                  const perDay = fundingPerDayUsd(inputs.side, view.positionUsd, fundingRate);
                  return perDay === 0
                    ? "None"
                    : `${perDay > 0 ? "pay" : "earn"} ≈ ${formatUsd(Math.abs(perDay))}/day`;
                })()
          }
          info="At the latest hourly rate, if it stayed the same for a day. Funding changes every hour and is settled into your money."
        />
        <div className="flex items-center justify-between gap-2 py-0.5 text-[12px]">
          <span className="flex items-center gap-1 text-muted-foreground">
            Slippage
            <Info label="Slippage">
              The furthest from the price an order may fill, on the opening and on every step.
              Tighter protects the price; wider fills more reliably in fast markets.
            </Info>
          </span>
          <div role="radiogroup" aria-label="Slippage" className="flex gap-0.5">
            {SLIPPAGE_CHOICES.map((bps) => (
              <button
                key={bps}
                type="button"
                role="radio"
                aria-checked={inputs.slippageBps === bps}
                onClick={() => set({ slippageBps: bps })}
                className={cn(
                  "h-6 rounded px-1.5 font-mono text-[11px] tabular-nums",
                  focusRing,
                  inputs.slippageBps === bps
                    ? "bg-accent text-foreground shadow-[inset_0_0_0_1px_var(--border)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {formatPercent(bps / 100, { decimals: 1 })}
              </button>
            ))}
          </div>
        </div>
      </div>

      {connected ? (
        <Button
          size="lg"
          disabled={!ready || busy}
          loading={busy}
          onClick={onReview}
          className={cn(
            "h-11 w-full text-[14px] font-semibold",
            long
              ? "bg-long text-background hover:bg-long/90"
              : "bg-short text-background hover:bg-short/90",
          )}
        >
          {!inputs.amount
            ? "Enter a size"
            : isLimit
              ? `Place limit ${long ? "long" : "short"}`
              : `${long ? "Long" : "Short"} ${market.symbol}`}
        </Button>
      ) : (
        <WalletButton className="h-11 w-full text-[14px]" />
      )}
      {blocker && inputs.amount && (
        <p className="-mt-1 text-center text-[11px] text-destructive">{blocker}</p>
      )}
      {onTour && (
        <button
          type="button"
          onClick={onTour}
          className={cn(linkButton, "self-center text-[11px]")}
        >
          New here? Take the tour
        </button>
      )}
    </div>
  );
}
