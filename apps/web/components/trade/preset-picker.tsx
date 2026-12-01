"use client";

import { SlidersHorizontal } from "lucide-react";

import { marketRisk, type Market } from "@/lib/market";
import {
  PRESET_LABELS,
  PRESET_SHAPES,
  PRESET_STYLES,
  buildPreset,
  type PresetStyle,
  type TradeInputs,
} from "@/lib/presets";

import { CurveChart } from "../charts/curve-chart";
import { Button } from "../ui/button";
import { cn, focusRing } from "../ui/cn";

export function PresetPicker({
  inputs,
  market,
  value,
  onChange,
  onCustomize,
}: {
  inputs: TradeInputs | null;
  market: Market;
  value: PresetStyle | "custom";
  onChange: (style: PresetStyle) => void;
  onCustomize: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div role="radiogroup" aria-label="Protection style" className="grid gap-2 sm:grid-cols-3">
        {PRESET_STYLES.map((style) => {
          const selected = value === style;
          const preset = inputs ? buildPreset(style, inputs) : null;
          return (
            <button
              key={style}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(style)}
              className={cn(
                "flex flex-col gap-2 rounded-lg border p-3 text-left transition-colors duration-150",
                focusRing,
                selected ? "border-ring bg-accent" : "border-border hover:bg-accent/60",
              )}
            >
              <span className="flex items-center justify-between text-sm font-semibold">
                {PRESET_LABELS[style]}
                <span
                  aria-hidden
                  className={cn(
                    "h-4 w-4 rounded-full border-2",
                    selected
                      ? "border-ring bg-ring shadow-[inset_0_0_0_2px_var(--background)]"
                      : "border-input",
                  )}
                />
              </span>
              {preset ? (
                <CurveChart
                  compact
                  params={preset.params}
                  market={market}
                  risk={marketRisk(market)}
                  height={56}
                  label={`${PRESET_LABELS[style]} curve`}
                />
              ) : (
                <div className="h-14 rounded bg-muted" aria-hidden />
              )}
              <span className="text-xs leading-5 text-muted-foreground">
                {PRESET_SHAPES[style].summary}
              </span>
            </button>
          );
        })}
      </div>
      <Button
        variant={value === "custom" ? "secondary" : "ghost"}
        onClick={onCustomize}
        className="self-start"
      >
        <SlidersHorizontal className="h-4 w-4" aria-hidden />
        {value === "custom" ? "Edit your curve" : "Customize"}
      </Button>
    </div>
  );
}
