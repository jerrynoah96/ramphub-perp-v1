"use client";

import { Sparkles } from "lucide-react";
import { useId, useState } from "react";

import { describeCurve, type Sentence } from "@/lib/explain";
import { priceInputValue } from "@/lib/format";
import { INTENT_EXAMPLES, intentParams, parseIntent, understoodAnything } from "@/lib/intent";
import { priceDecimals, ticksToUsd, usdToTicks, type Market } from "@/lib/market";
import { parseUsd, type TradeView } from "@/lib/trade";

import { Button } from "../ui/button";
import { cn, focusRing } from "../ui/cn";
import type { TicketInputs } from "./order-ticket";

const TONE_TEXT: Record<Sentence["tone"], string> = {
  protect: "text-protect",
  boost: "text-boost",
  floor: "text-floor",
  pullback: "text-protect",
  neutral: "text-foreground",
};

interface Outcome {
  ok: boolean;
  sentences: Sentence[];
  unread: string[];
  notes: string[];
}

/**
 * "Describe it": the trader types how leverage should move and gets an
 * ordinary custom curve, read back in plain words (D-056). The curve editor
 * stays for anyone who wants to place each level by hand.
 */
export function IntentBox({
  market,
  inputs,
  view,
  stopText,
  set,
}: {
  market: Market;
  inputs: TicketInputs;
  view: TradeView;
  stopText: string;
  set: (patch: Partial<TicketInputs>) => void;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const stopUsd = view.params ? ticksToUsd(view.params.stopPrice, market) : parseUsd(stopText);
  const decimals = priceDecimals(market);

  const build = (value: string) => {
    if (!value.trim() || stopUsd === null) return;
    const ctx = {
      symbol: market.symbol,
      side: inputs.side,
      entryUsd: view.entryUsd,
      stopUsd,
      takeProfitUsd: parseUsd(inputs.takeProfit),
      leverage: inputs.leverage / 100,
      maxLeverage: market.maxLeverage,
    };
    const intent = parseIntent(value, ctx);
    if (!understoodAnything(intent)) {
      setOutcome({ ok: false, sentences: [], unread: intent.unread, notes: [] });
      return;
    }
    const params = intentParams(intent, ctx, (usd) => usdToTicks(usd, market));
    set({
      style: "custom",
      custom: params,
      leverage: params.startMultiplier,
      // The stop the curve was built around stays put, rather than following
      // the suggested stop as the price moves.
      stop: priceInputValue(intent.stopUsd ?? stopUsd, decimals),
      ...(intent.takeProfitUsd !== null
        ? { takeProfit: priceInputValue(intent.takeProfitUsd, decimals) }
        : {}),
    });
    setOutcome({
      ok: true,
      sentences: describeCurve(params, market),
      unread: intent.unread,
      notes: intent.notes,
    });
  };

  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border bg-background p-2.5"
      data-testid="intent-box"
    >
      <label htmlFor={id} className="text-[12px] font-medium">
        Describe how your leverage should move
      </label>
      <textarea
        id={id}
        rows={3}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            build(text);
          }
        }}
        placeholder="e.g. halve my leverage every 3% it falls, add 1x every 4% up, max 10x"
        className={cn(
          "resize-none rounded-md border border-input bg-card px-2.5 py-2 text-[13px] leading-5",
          "placeholder:text-muted-foreground",
          focusRing,
        )}
      />
      <div className="flex flex-wrap gap-1" aria-label="Examples">
        {INTENT_EXAMPLES.map((example) => (
          <button
            key={example}
            type="button"
            onClick={() => {
              setText(example);
              build(example);
            }}
            className={cn(
              "rounded border border-border px-1.5 py-0.5 text-left text-[11px] text-muted-foreground hover:border-ring hover:text-foreground",
              focusRing,
            )}
          >
            {example}
          </button>
        ))}
      </div>
      <Button
        size="sm"
        className="h-8 text-[12px]"
        disabled={!text.trim() || stopUsd === null}
        onClick={() => build(text)}
      >
        <Sparkles className="h-3.5 w-3.5" aria-hidden />
        Build my curve
      </Button>
      {stopUsd === null && (
        <p className="text-[11px] text-muted-foreground">Set a stop-loss first.</p>
      )}

      <div aria-live="polite" className="flex flex-col gap-1.5">
        {outcome && !outcome.ok && (
          <p role="alert" className="text-[12px] leading-5">
            I couldn&apos;t turn that into a curve. Say when (a % move or a price) and what your
            leverage should do, like &ldquo;{INTENT_EXAMPLES[1]}&rdquo;. Tap an example to start
            from it.
          </p>
        )}
        {outcome?.ok && (
          <>
            <p className="text-[12px] font-medium">Here&apos;s your curve:</p>
            <ul
              className="flex flex-col gap-0.5 text-[11px] leading-4"
              aria-label="Your curve in words"
            >
              {outcome.sentences.map((s, i) => (
                <li key={i} className={TONE_TEXT[s.tone]}>
                  {s.text}
                </li>
              ))}
            </ul>
          </>
        )}
        {outcome?.ok && outcome.unread.length > 0 && (
          <p className="text-[11px] leading-4 text-muted-foreground">
            Not understood, so left out: {outcome.unread.map((u) => `“${u}”`).join(", ")}.
          </p>
        )}
        {outcome?.notes.map((note) => (
          <p key={note} className="text-[11px] leading-4 text-muted-foreground">
            {note}
          </p>
        ))}
      </div>
    </div>
  );
}
