"use client";

import { Pause, Play, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { formatLeverage, formatPercent, formatPrice, formatUsd } from "@/lib/format";
import { priceDecimals, usdToTicks } from "@/lib/market";
import { curveOverlay } from "@/lib/overlay";
import { PRESET_LABELS, PRESET_STYLES, type PresetStyle } from "@/lib/presets";
import { runReplay, type AccountFrame, type AccountSummary, type ReplayRun } from "@/lib/replay";
import {
  REPLAY_MARKETS,
  REPLAY_TIMEFRAMES,
  loadReplayHistory,
  type ReplayHistory,
  type ReplayTimeframe,
} from "@/lib/replayData";

import { CandleChart, type ChartLine } from "../terminal/candle-chart";
import { Button } from "../ui/button";
import { cn, focusRing } from "../ui/cn";
import { Info } from "../ui/info";
import { Skeleton } from "../ui/misc";
import { Segmented } from "../ui/segmented";
import { Slider } from "../ui/slider";
import { ACCOUNTS, EquityChart } from "./equity-chart";

/** Candles played per second at each speed. */
const SPEEDS = [
  { label: "1x", perSecond: 4 },
  { label: "4x", perSecond: 16 },
  { label: "16x", perSecond: 64 },
] as const;

/** How far back the trade opens by default, in candles. */
const DEFAULT_LOOKBACK = 300;

const OUTCOME: Record<NonNullable<AccountFrame["outcome"]>, string> = {
  stop: "Stopped out",
  takeProfit: "Took profit",
  liquidated: "Liquidated",
};

function Field({
  label,
  info,
  children,
}: {
  label: string;
  info?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="flex items-center gap-1 text-[12px] text-muted-foreground">
        {label}
        {info && <Info label={label}>{info}</Info>}
      </span>
      {children}
    </div>
  );
}

function PercentInput({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <label className="flex h-10 items-center gap-2 rounded-md border border-input bg-background px-2.5 focus-within:border-ring">
      <span className="sr-only">{label}</span>
      <input
        inputMode="decimal"
        autoComplete="off"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="h-full min-w-0 flex-1 bg-transparent text-right font-mono text-[14px] tabular-nums outline-none placeholder:text-muted-foreground/60"
      />
      <span className="text-[12px] text-muted-foreground">%</span>
    </label>
  );
}

function AccountCard({
  label,
  text,
  frame,
  summary,
  startUsd,
  finished,
}: {
  label: string;
  text: string;
  frame: AccountFrame;
  summary: AccountSummary;
  startUsd: number;
  finished: boolean;
}) {
  const change = ((frame.equity - startUsd) / startUsd) * 100;
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border bg-background p-3">
      <div className="flex items-center justify-between gap-2">
        <span className={cn("flex items-center gap-1.5 text-[12px] font-medium", text)}>
          <span aria-hidden className="h-2 w-2 rounded-full bg-current" />
          {label}
        </span>
        <span className="text-[11px] text-muted-foreground">
          {frame.outcome ? OUTCOME[frame.outcome] : `${formatLeverage(frame.leverage * 100)} now`}
        </span>
      </div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-mono text-lg font-semibold tabular-nums">
          {formatUsd(frame.equity)}
        </span>
        <span
          className={cn(
            "font-mono text-[12px] tabular-nums",
            change >= 0 ? "text-long" : "text-short",
          )}
        >
          {formatPercent(change, { sign: "always" })}
        </span>
      </div>
      {finished && (
        <dl className="mt-1 grid grid-cols-3 gap-1 border-t border-border pt-1.5 text-[11px]">
          <div>
            <dt className="text-muted-foreground">Worst dip</dt>
            <dd className="font-mono tabular-nums">{formatPercent(-summary.maxDrawdown * 100)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Resizes</dt>
            <dd className="font-mono tabular-nums">{summary.resizes}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Fees</dt>
            <dd className="font-mono tabular-nums">{formatUsd(summary.feesUsd)}</dd>
          </div>
        </dl>
      )}
    </div>
  );
}

export function ReplayScreen() {
  const [symbol, setSymbol] = useState("SOL");
  const [timeframe, setTimeframe] = useState<ReplayTimeframe>("1h");
  const [history, setHistory] = useState<ReplayHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [side, setSide] = useState<"long" | "short">("long");
  const [leverage, setLeverage] = useState(500);
  const [style, setStyle] = useState<PresetStyle>("balanced");
  const [stop, setStop] = useState("8");
  const [takeProfit, setTakeProfit] = useState("");
  const [start, setStart] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(0);
  const [attempt, setAttempt] = useState(0);

  const market = REPLAY_MARKETS.find((m) => m.symbol === symbol)!;

  useEffect(() => {
    let cancelled = false;
    loadReplayHistory(symbol, timeframe).then(
      (next) => {
        if (cancelled) return;
        setHistory(next);
        setError(null);
        setStart(Math.max(0, next.candles.length - DEFAULT_LOOKBACK));
        setIndex(0);
        setPlaying(false);
      },
      (reason: unknown) => !cancelled && setError((reason as Error).message),
    );
    return () => {
      cancelled = true;
    };
  }, [symbol, timeframe, attempt]);

  const stopPct = Number(stop) / 100;
  const tpPct = takeProfit.trim() === "" ? null : Number(takeProfit) / 100;
  const settingsValid =
    stopPct > 0.002 && stopPct < 0.5 && (tpPct === null || (tpPct > 0.002 && tpPct < 2));

  const run: ReplayRun | null = useMemo(() => {
    if (!history || start === null || !settingsValid) return null;
    if (start >= history.candles.length - 1) return null;
    try {
      return runReplay(history.candles, start, market, {
        side,
        leverage,
        style,
        stopPct,
        takeProfitPct: tpPct,
        collateralUsd: 100,
      });
    } catch {
      return null;
    }
  }, [history, start, market, side, leverage, style, stopPct, tpPct, settingsValid]);

  const frames = run?.frames ?? [];
  const last = Math.max(0, frames.length - 1);
  const at = Math.min(index, last);
  const finished = frames.length > 0 && at === last;

  // Restart the playback whenever the run changes (state adjusted during
  // render, as React recommends over an effect).
  const [shownRun, setShownRun] = useState(run);
  if (run !== shownRun) {
    setShownRun(run);
    setIndex(0);
    setPlaying(false);
  }

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(
      () =>
        setIndex((i) => {
          if (i >= last) {
            setPlaying(false);
            return last;
          }
          return i + 1;
        }),
      1000 / SPEEDS[speed]!.perSecond,
    );
    return () => clearInterval(timer);
  }, [playing, speed, last]);

  if (error && !history) {
    return (
      <div
        role="alert"
        className="mx-auto mt-10 flex max-w-lg flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-5"
      >
        <p className="font-medium">Price history isn't loading</p>
        <p className="text-sm text-muted-foreground">{error}</p>
        <Button variant="secondary" className="self-start" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </Button>
      </div>
    );
  }

  const candles = history?.candles ?? [];
  const decimals = priceDecimals(market);
  const shownCandles = start === null ? [] : candles.slice(0, start + at + 1);
  const frame = frames[at];
  const lines: ChartLine[] = run
    ? curveOverlay(run.pullbackParams, market, frame ? usdToTicks(frame.price, market) : null, {
        entry: true,
      }).lines
    : [];
  const bands = run
    ? curveOverlay(run.params, market, frame ? usdToTicks(frame.price, market) : null).bands
    : [];
  const markers =
    run && frame
      ? [{ time: frames[0]!.time, tone: "neutral" as const, text: "Open", above: false }]
      : [];
  const sourceNote = history
    ? history.source === "live"
      ? `Phoenix ${symbol}-PERP ${timeframe} candles from perp-api.phoenix.trade`
      : `Saved Phoenix ${symbol}-PERP ${timeframe} candles (${new Date(history.savedAt!).toLocaleDateString("en-US", { dateStyle: "medium" })}); the live API didn't answer`
    : "";
  const leverageCut = run && run.leverage < leverage;

  return (
    <div className="grid gap-px bg-border lg:h-[calc(100dvh-3rem)] lg:grid-cols-[minmax(0,1fr)_360px] lg:grid-rows-[auto_minmax(0,1fr)_auto]">
      <header className="flex flex-wrap items-center gap-x-6 gap-y-2 bg-card px-3 py-2.5 lg:col-start-1 lg:row-start-1">
        <div className="flex flex-col">
          <h1 className="text-[15px] font-semibold">Replay</h1>
          <p className="text-[12px] text-muted-foreground">
            Real price history, three accounts, the same $100 and leverage.
          </p>
        </div>
        <Segmented
          label="Market"
          value={symbol}
          onChange={(value) => setSymbol(value)}
          options={REPLAY_MARKETS.map((m) => ({ value: m.symbol, label: m.symbol }))}
          className="w-44"
        />
        <Segmented
          label="Candle size"
          value={timeframe}
          onChange={(value) => setTimeframe(value)}
          options={REPLAY_TIMEFRAMES.map((t) => ({ value: t.id, label: t.id }))}
          className="w-28"
        />
        <p className="ml-auto max-w-sm text-[11px] text-muted-foreground">{sourceNote}</p>
      </header>

      <section
        aria-label="Price replay"
        className="h-[340px] min-h-0 min-w-0 bg-card lg:col-start-1 lg:row-start-2 lg:h-auto"
      >
        {history ? (
          <CandleChart
            key={`${symbol}-${timeframe}`}
            candles={shownCandles}
            lines={lines}
            bands={bands}
            markers={markers}
            precision={decimals}
            label={`${symbol} price replay with the curve's stop, levels and zones`}
            className="h-full"
          />
        ) : (
          <Skeleton className="h-full rounded-none" />
        )}
      </section>

      <section
        aria-label="Money in each account"
        className="min-w-0 bg-card px-3 pb-2 pt-3 lg:col-start-1 lg:row-start-3"
      >
        <div className="mb-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px]">
          {ACCOUNTS.map((a) => (
            <span key={a.id} className={cn("flex items-center gap-1.5", a.text)}>
              <span aria-hidden className="h-0.5 w-4 rounded bg-current" />
              {a.label}
            </span>
          ))}
        </div>
        {run ? (
          <EquityChart frames={frames} index={at} startUsd={100} />
        ) : (
          <div className="flex h-[200px] items-center justify-center text-[12px] text-muted-foreground">
            {settingsValid ? "Loading the replay..." : "Enter a stop between 0.2% and 50%."}
          </div>
        )}
      </section>

      <aside
        aria-label="Replay settings"
        className="scroll-thin flex min-w-0 flex-col gap-4 overflow-y-auto bg-card p-3 lg:col-start-2 lg:row-span-3 lg:row-start-1"
      >
        <Segmented
          label="Direction"
          value={side}
          onChange={setSide}
          options={[
            { value: "long", label: "Long", activeClassName: "text-long" },
            { value: "short", label: "Short", activeClassName: "text-short" },
          ]}
        />
        <Field
          label={`Leverage ${formatLeverage(leverage)}`}
          info="Where all three accounts start. Ramphub then moves it along the curve; the normal perp keeps its size."
        >
          <Slider
            label="Starting leverage"
            value={leverage}
            min={100}
            max={market.maxLeverage * 100}
            step={50}
            valueText={formatLeverage(leverage)}
            onChange={setLeverage}
            className="h-8"
          />
          {leverageCut && (
            <p className="text-[11px] text-floor">
              {formatLeverage(run!.leverage)} is the most this curve holds safely with that stop;
              the replay opens there.
            </p>
          )}
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Stop" info="Distance from the entry. Both Ramphub accounts close there.">
            <PercentInput label="Stop distance" value={stop} onChange={setStop} />
          </Field>
          <Field label="Take-profit" info="Optional distance from the entry.">
            <PercentInput
              label="Take-profit distance"
              value={takeProfit}
              onChange={setTakeProfit}
              placeholder="None"
            />
          </Field>
        </div>
        <Field label="Protection" info="The same presets as the trade ticket.">
          <Segmented
            label="Protection style"
            value={style}
            onChange={setStyle}
            options={PRESET_STYLES.map((s) => ({ value: s, label: PRESET_LABELS[s] }))}
          />
        </Field>
        {history && start !== null && candles.length > 2 && (
          <Field
            label={`Open on ${new Date(candles[start]!.time * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}`}
            info="The trade opens at this candle's close and runs to the latest candle."
          >
            <Slider
              label="Opening candle"
              value={start}
              min={0}
              max={candles.length - 2}
              step={1}
              valueText={new Date(candles[start]!.time * 1000).toLocaleString("en-US")}
              onChange={setStart}
              className="h-8"
            />
          </Field>
        )}

        <div className="flex flex-col gap-2 rounded-md border border-border p-3">
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              className="h-9 w-24"
              disabled={!run}
              onClick={() => {
                if (finished) setIndex(0);
                setPlaying((p) => !p || finished);
              }}
            >
              {playing ? (
                <Pause className="h-4 w-4" aria-hidden />
              ) : (
                <Play className="h-4 w-4" aria-hidden />
              )}
              {playing ? "Pause" : finished ? "Replay" : "Play"}
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="h-9 w-9"
              aria-label="Back to the opening"
              disabled={!run}
              onClick={() => {
                setPlaying(false);
                setIndex(0);
              }}
            >
              <RotateCcw className="h-4 w-4" aria-hidden />
            </Button>
            <div role="radiogroup" aria-label="Speed" className="ml-auto flex gap-0.5">
              {SPEEDS.map((s, i) => (
                <button
                  key={s.label}
                  type="button"
                  role="radio"
                  aria-checked={speed === i}
                  onClick={() => setSpeed(i)}
                  className={cn(
                    "h-8 rounded px-2 font-mono text-[11px]",
                    focusRing,
                    speed === i
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>
          {run && (
            <>
              <Slider
                label="Replay position"
                value={at}
                min={0}
                max={last}
                step={1}
                valueText={frame ? new Date(frame.time * 1000).toLocaleString("en-US") : ""}
                onChange={(value) => {
                  setPlaying(false);
                  setIndex(value);
                }}
                className="h-8"
              />
              <p className="flex justify-between font-mono text-[11px] tabular-nums text-muted-foreground">
                <span>
                  {frame &&
                    new Date(frame.time * 1000).toLocaleString("en-US", {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                </span>
                <span>{frame && formatPrice(frame.price)}</span>
              </p>
            </>
          )}
        </div>

        {run && frame ? (
          <div className="flex flex-col gap-2" aria-live="polite">
            {ACCOUNTS.map((a) => (
              <AccountCard
                key={a.id}
                label={a.label}
                text={a.text}
                frame={frame.accounts[a.id]}
                summary={run.summaries[a.id]}
                startUsd={100}
                finished={finished}
              />
            ))}
            <p className="text-[11px] leading-4 text-muted-foreground">
              Opened at {formatPrice(run.entryUsd)} with $100 at {formatLeverage(run.leverage)}.
              Each candle is played low before high for a long (high before low for a short),
              landing on every level crossed; the taker fee (0.035%) is paid on every resize;
              funding is not included.
            </p>
          </div>
        ) : (
          <Skeleton className="h-64" />
        )}
      </aside>
    </div>
  );
}
