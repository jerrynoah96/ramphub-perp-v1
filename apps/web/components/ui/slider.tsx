"use client";

import * as RadixSlider from "@radix-ui/react-slider";

import { cn } from "./cn";

export function Slider({
  label,
  value,
  min,
  max,
  step,
  onChange,
  valueText,
  className,
  trackClassName,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  valueText?: string;
  className?: string;
  trackClassName?: string;
}) {
  return (
    <RadixSlider.Root
      className={cn("relative flex h-10 w-full touch-none select-none items-center", className)}
      value={[value]}
      min={min}
      max={max}
      step={step}
      onValueChange={([v]) => v !== undefined && onChange(v)}
    >
      <RadixSlider.Track
        className={cn("relative h-1.5 grow rounded-full bg-muted", trackClassName)}
      >
        <RadixSlider.Range className="absolute h-full rounded-full bg-primary" />
      </RadixSlider.Track>
      <RadixSlider.Thumb
        aria-label={label}
        aria-valuetext={valueText}
        className="block h-6 w-6 rounded-full border-2 border-primary bg-background shadow-sm transition-transform duration-150 hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      />
    </RadixSlider.Root>
  );
}
