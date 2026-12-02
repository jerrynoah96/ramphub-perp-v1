"use client";

import { collectViolations, newCurve, validate, type CurveParams } from "@ramphub-perp/curve-math";
import { AlertTriangle, HelpCircle, Minus, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";

import {
  addCheckpoint,
  moveCheckpoint,
  removeCheckpoint,
  setZoneMultiplier,
  zoneIndex,
  zoneMultiplier,
  type ZoneKey,
} from "@/lib/editor";
import { describeCurve, explainError } from "@/lib/explain";
import { formatLeverage } from "@/lib/format";
import { formatTicks, marketRisk, type Market } from "@/lib/market";
import { deriveTrade, type Draft } from "@/lib/trade";

import { CurveChart } from "../charts/curve-chart";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { EDITOR_STEPS, EDITOR_TOUR_KEY, GuidedTour, useTour } from "../terminal/guided-tour";
import { Dialog, DialogContent } from "../ui/dialog";
import { Info } from "../ui/info";
import { WhatIf } from "./what-if";

const TONE_TEXT = {
  protect: "text-protect",
  boost: "text-boost",
  floor: "text-floor",
  pullback: "text-protect",
  neutral: "text-foreground",
} as const;

function zoneTitle(params: CurveParams, key: ZoneKey, market: Market): string {
  if (key === "start") return "From your entry";
  const index = zoneIndex(params, key);
  const checkpoint = index === null ? undefined : params.checkpoints[index];
  if (!checkpoint) return "Level";
  const up = key.startsWith("up");
  const verb = (params.side === "long") === up ? "above" : "below";
  return `${up ? "Boost" : "Protection"} ${verb} ${formatTicks(checkpoint.price, market)}`;
}

function PercentInput({
  label,
  info,
  bps,
  onChange,
  max,
}: {
  label: string;
  info: string;
  bps: number;
  onChange: (bps: number) => void;
  max: number;
}) {
  const [text, setText] = useState((bps / 100).toString());
  return (
    <label className="flex flex-col gap-1 text-xs">
      <span className="flex items-center gap-1 font-medium">
        {label}
        <Info label={label}>{info}</Info>
      </span>
      <span className="flex h-10 items-center gap-1 rounded-md border border-input px-2 focus-within:ring-2 focus-within:ring-ring">
        <input
          inputMode="decimal"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            const value = Number(e.target.value);
            if (Number.isFinite(value) && value >= 0)
              onChange(Math.min(Math.round(value * 100), max));
          }}
          className="w-full bg-transparent font-mono text-sm tabular-nums outline-none"
        />
        <span className="text-muted-foreground">%</span>
      </span>
    </label>
  );
}

export interface CurveEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  draft: Draft;
  market: Market;
  /** The curve to start from (the current preset or the trader's curve). */
  initial: CurveParams;
  onApply: (params: CurveParams) => void;
}

export function CurveEditor({
  open,
  onOpenChange,
  draft,
  market,
  initial,
  onApply,
}: CurveEditorProps) {
  const [params, setParams] = useState<CurveParams>(initial);
  const [selected, setSelected] = useState<ZoneKey>("start");
  const [probe, setProbe] = useState<bigint | null>(null);
  const risk = marketRisk(market);
  // Its own short tour, the first time the editor opens.
  const tour = useTour(EDITOR_TOUR_KEY, open);

  const result = useMemo(() => validate(params, risk), [params, risk]);
  const violations = useMemo(() => {
    const curve = newCurve(params);
    if (!curve.ok) return [];
    const list = collectViolations(curve.value, risk);
    return list.ok ? list.value : [];
  }, [params, risk]);
  const explanation = result.ok ? null : explainError(result.error, params, market);
  const sentences = describeCurve(params, market);
  const view = useMemo(
    () =>
      deriveTrade(
        { ...draft, leverage: params.startMultiplier, style: "custom", custom: params },
        market,
      ),
    [draft, params, market],
  );

  const multiplier = zoneMultiplier(params, selected);
  const selectedIndex = zoneIndex(params, selected);
  const change = (delta: number) =>
    setParams((p) => setZoneMultiplier(p, selected, multiplier + delta, risk.maxMultiplier));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Leaving the editor mid-tour counts as skipping it.
        if (!next && tour.open) tour.close();
        onOpenChange(next);
      }}
    >
      <DialogContent
        wide
        title="Your leverage curve"
        description="Drag a level along the price axis, or tap a zone to change its leverage. Everything updates as you go."
      >
        <div className="grid gap-5 lg:grid-cols-[1fr_18rem]">
          <div className="flex min-w-0 flex-col gap-4">
            <div className="-mb-2 flex justify-end">
              <Button variant="ghost" size="sm" onClick={tour.replay}>
                <HelpCircle className="h-4 w-4" aria-hidden />
                How this works
              </Button>
            </div>
            <div data-tour="editor-chart">
              <CurveChart
                params={params}
                market={market}
                risk={risk}
                markPrice={market.markPriceTicks}
                probePrice={probe}
                violations={violations}
                selectedZone={selected}
                onSelectZone={setSelected}
                onMoveCheckpoint={(index, price) =>
                  setParams((p) => moveCheckpoint(p, index, price))
                }
                height={280}
              />
            </div>
            {explanation ? (
              <div
                role="alert"
                className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3"
              >
                <p className="flex items-center gap-2 text-sm font-medium text-destructive">
                  <AlertTriangle className="h-4 w-4" aria-hidden />
                  {explanation.title}
                </p>
                <p className="text-xs text-muted-foreground">{explanation.detail}</p>
                {explanation.fix && (
                  <Button
                    size="sm"
                    variant="secondary"
                    className="self-start"
                    onClick={() => setParams((p) => explanation.fix!.apply(p))}
                  >
                    {explanation.fix.label}
                  </Button>
                )}
              </div>
            ) : (
              <p className="flex items-center gap-2 text-sm text-gain">
                <ShieldCheck className="h-4 w-4" aria-hidden />
                Every zone passes the liquidation check.
              </p>
            )}
            <WhatIf view={view} market={market} price={probe} onPrice={setProbe} />
          </div>

          <div className="flex flex-col gap-4">
            <section
              aria-label="Selected zone"
              data-tour="editor-zone"
              className="rounded-lg border border-border p-3"
            >
              <p className="mb-2 text-sm font-medium">{zoneTitle(params, selected, market)}</p>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="icon"
                  aria-label="Less leverage"
                  onClick={() => change(-50)}
                >
                  <Minus className="h-4 w-4" aria-hidden />
                </Button>
                <output
                  aria-live="polite"
                  className="flex-1 text-center font-mono text-2xl font-semibold tabular-nums"
                >
                  {formatLeverage(multiplier)}
                </output>
                <Button
                  variant="outline"
                  size="icon"
                  aria-label="More leverage"
                  onClick={() => change(50)}
                >
                  <Plus className="h-4 w-4" aria-hidden />
                </Button>
              </div>
              {selectedIndex !== null && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-2 w-full"
                  onClick={() => {
                    setParams((p) => removeCheckpoint(p, selectedIndex));
                    setSelected("start");
                  }}
                >
                  <Trash2 className="h-4 w-4" aria-hidden />
                  Remove this level
                </Button>
              )}
            </section>

            <div className="grid grid-cols-2 gap-2" data-tour="editor-add">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setParams((p) => addCheckpoint(p, false, risk.maxMultiplier))}
              >
                <Plus className="h-4 w-4 text-protect" aria-hidden />
                Protection
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setParams((p) => addCheckpoint(p, true, risk.maxMultiplier))}
              >
                <Plus className="h-4 w-4 text-boost" aria-hidden />
                Boost
              </Button>
            </div>

            <ul
              className="flex flex-col gap-1.5 text-xs leading-5"
              aria-label="What this curve does"
              data-tour="editor-summary"
            >
              {sentences.map((s, i) => (
                <li key={i} className={cn(TONE_TEXT[s.tone])}>
                  {s.text}
                </li>
              ))}
            </ul>

            <details className="rounded-lg border border-border p-3 text-sm">
              <summary className="cursor-pointer font-medium">Advanced</summary>
              <div className="mt-3 grid grid-cols-2 gap-3">
                <PercentInput
                  label="Recovery buffer"
                  info="After a step down, leverage only comes back once price recovers this far past the level, so a wobble doesn't flip it back and forth."
                  bps={params.recoveryBufferBps}
                  max={2000}
                  onChange={(v) => setParams((p) => ({ ...p, recoveryBufferBps: v }))}
                />
                <PercentInput
                  label="Safety margin"
                  info="How far each zone's liquidation price must sit beyond the next level, to survive a price gap before your leverage steps down."
                  bps={params.safetyMarginBps}
                  max={5000}
                  onChange={(v) => setParams((p) => ({ ...p, safetyMarginBps: v }))}
                />
                <label className="flex items-end gap-2 pb-2 text-xs">
                  <input
                    type="checkbox"
                    className="h-5 w-5 accent-[var(--protect)]"
                    checked={params.pullback !== null}
                    onChange={(e) =>
                      setParams((p) => ({
                        ...p,
                        pullback: e.target.checked
                          ? {
                              trigger: { kind: "bps", value: 100n },
                              multiplier: Math.max(
                                100,
                                Math.round((p.startMultiplier * 0.6) / 10) * 10,
                              ),
                            }
                          : null,
                      }))
                    }
                  />
                  <span className="flex items-center gap-1 font-medium">
                    Pullback protection
                    <Info label="Pullback protection">
                      After leverage has stepped up, a drop of the trigger from the best price caps
                      leverage until price makes a new best.
                    </Info>
                  </span>
                </label>
                {params.pullback && (
                  <>
                    <PercentInput
                      label="Pullback trigger"
                      info="How far from its best price the market must fall back before the cap applies."
                      bps={Number(
                        params.pullback.trigger.kind === "bps"
                          ? params.pullback.trigger.value
                          : 100n,
                      )}
                      max={5000}
                      onChange={(v) =>
                        setParams((p) =>
                          p.pullback
                            ? {
                                ...p,
                                pullback: {
                                  ...p.pullback,
                                  trigger: { kind: "bps", value: BigInt(Math.max(1, v)) },
                                },
                              }
                            : p,
                        )
                      }
                    />
                    <label className="flex flex-col gap-1 text-xs">
                      <span className="font-medium">Cap at</span>
                      <span className="flex h-10 items-center gap-1 rounded-md border border-input px-2">
                        <input
                          inputMode="decimal"
                          defaultValue={(params.pullback.multiplier / 100).toString()}
                          onChange={(e) => {
                            const value = Math.round(Number(e.target.value) * 100);
                            if (value >= 100)
                              setParams((p) =>
                                p.pullback
                                  ? {
                                      ...p,
                                      pullback: {
                                        ...p.pullback,
                                        multiplier: Math.min(value, risk.maxMultiplier),
                                      },
                                    }
                                  : p,
                              );
                          }}
                          className="w-full bg-transparent font-mono text-sm tabular-nums outline-none"
                        />
                        <span className="text-muted-foreground">x</span>
                      </span>
                    </label>
                  </>
                )}
              </div>
            </details>

            <div className="mt-auto flex flex-col gap-2">
              <Button
                disabled={!result.ok}
                onClick={() => {
                  onApply(params);
                  onOpenChange(false);
                }}
              >
                {result.ok ? "Use this curve" : "Fix the curve to use it"}
              </Button>
              <Button variant="ghost" onClick={() => setParams(initial)}>
                Start over
              </Button>
            </div>
          </div>
        </div>
        <GuidedTour open={tour.open} onClose={tour.close} steps={EDITOR_STEPS} />
      </DialogContent>
    </Dialog>
  );
}
